import { runAgyPromptTurn } from "./agy-runner.ts";
import type {
  AgyPromptProcessRunner,
  AgyPromptTurnFailure,
} from "./agy-runner.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import {
  fetchGitHubIssueContext,
  formatGitHubIssuePreamble,
} from "./github-issue-preamble.ts";
import type {
  FetchGitHubIssueContextFailure,
  FetchGitHubIssueContextOptions,
  FetchGitHubIssueContextResult,
  GitHubIssueContext,
} from "./github-issue-preamble.ts";
import type { GhGraphqlProcessRunner } from "./github-issues.ts";
import type { GitHubFetch, GitHubOriginRepo } from "./github-validation.ts";
import type { Pipeline } from "./hopper-config-schema.ts";
import {
  assertPositiveIntegerIssueNumber,
  resolvePromptText,
} from "./template.ts";

export type GitHubIssueContextFetcher = (
  options: FetchGitHubIssueContextOptions
) => Promise<FetchGitHubIssueContextResult>;

export interface CompletedPromptStepResult {
  stepName: string;
  type: "prompt";
  conversationId: string;
  response: string;
  stderr: string;
  includedPreamble: boolean;
}

export interface RunPipelineOptions {
  pipeline: Pipeline;
  issueNumber: number;
  repo: GitHubOriginRepo;
  auth: ResolvedGitHubAuth;
  projectRoot: string;
  promptSnapshot: ReadonlyMap<string, string>;
  env?: NodeJS.ProcessEnv;
  fetch?: GitHubFetch;
  runGhProcess?: GhGraphqlProcessRunner;
  fetchIssueContext?: GitHubIssueContextFetcher;
  runAgyProcess?: AgyPromptProcessRunner;
  onAgyStderr?: (stderr: string, context: { stepName: string }) => void;
}

export type RunPipelineSuccess =
  | {
      ok: true;
      conversation: "isolated";
      issueContext: GitHubIssueContext;
      steps: CompletedPromptStepResult[];
    }
  | {
      ok: true;
      conversation: "shared";
      sharedConversationId: string | null;
      issueContext: GitHubIssueContext;
      steps: CompletedPromptStepResult[];
    };

export type RunPipelineFailure =
  | {
      ok: false;
      kind: "issue-fetch-failed";
      message: string;
      failure: FetchGitHubIssueContextFailure;
      completedSteps: CompletedPromptStepResult[];
    }
  | {
      ok: false;
      kind: "prompt-step-failed";
      stepName: string;
      message: string;
      failure: AgyPromptTurnFailure;
      completedSteps: CompletedPromptStepResult[];
    }
  | {
      ok: false;
      kind: "unsupported-step";
      stepName: string;
      message: string;
      completedSteps: CompletedPromptStepResult[];
    };

export type RunPipelineResult = RunPipelineSuccess | RunPipelineFailure;

const assemblePromptPayload = (
  preamble: string,
  promptText: string,
  includePreamble: boolean
): string => (includePreamble ? `${preamble}\n\n${promptText}` : promptText);

export const runPipeline = async (
  options: RunPipelineOptions
): Promise<RunPipelineResult> => {
  assertPositiveIntegerIssueNumber(options.issueNumber);

  const fetchContext = options.fetchIssueContext ?? fetchGitHubIssueContext;

  const issueContextResult = await fetchContext({
    repo: options.repo,
    issueNumber: options.issueNumber,
    auth: options.auth,
    fetch: options.fetch,
    runGhProcess: options.runGhProcess,
    env: options.env,
  });

  if (!issueContextResult.ok) {
    return {
      ok: false,
      kind: "issue-fetch-failed",
      message: issueContextResult.message,
      failure: issueContextResult,
      completedSteps: [],
    };
  }

  const issuePreamble = formatGitHubIssuePreamble(issueContextResult.context);
  const completedSteps: CompletedPromptStepResult[] = [];
  let sharedConversationId: string | null = null;

  for (const step of options.pipeline.steps) {
    if (step.type !== "prompt") {
      return {
        ok: false,
        kind: "unsupported-step",
        stepName: step.name,
        message: `Command step ${JSON.stringify(step.name)} execution is not yet supported.`,
        completedSteps,
      };
    }

    const promptText = resolvePromptText(
      step.prompt,
      options.promptSnapshot,
      options.issueNumber
    );

    const isShared = options.pipeline.conversation === "shared";
    const includePreamble = !isShared || sharedConversationId === null;

    const conversationId =
      isShared && sharedConversationId !== null
        ? sharedConversationId
        : undefined;

    const stdin = assemblePromptPayload(
      issuePreamble,
      promptText,
      includePreamble
    );

    // oxlint-disable-next-line no-await-in-loop -- Pipeline steps execute strictly sequentially in declared order.
    const turnResult = await runAgyPromptTurn({
      model: step.model,
      permissions: step.permissions,
      timeoutSeconds: step.timeoutSeconds,
      conversationId,
      stdin,
      cwd: options.projectRoot,
      auth: options.auth,
      env: options.env,
      runProcess: options.runAgyProcess,
      onStderr:
        options.onAgyStderr === undefined
          ? undefined
          : (stderr) => {
              options.onAgyStderr?.(stderr, { stepName: step.name });
            },
    });

    if (!turnResult.ok) {
      return {
        ok: false,
        kind: "prompt-step-failed",
        stepName: step.name,
        message: `Step ${JSON.stringify(step.name)} failed: ${turnResult.message}`,
        failure: turnResult,
        completedSteps,
      };
    }

    if (isShared && sharedConversationId === null) {
      sharedConversationId = turnResult.conversationId;
    }

    completedSteps.push({
      stepName: step.name,
      type: "prompt",
      conversationId: turnResult.conversationId,
      response: turnResult.response,
      stderr: turnResult.stderr,
      includedPreamble: includePreamble,
    });
  }

  if (options.pipeline.conversation === "shared") {
    return {
      ok: true,
      conversation: "shared",
      sharedConversationId,
      issueContext: issueContextResult.context,
      steps: completedSteps,
    };
  }

  return {
    ok: true,
    conversation: "isolated",
    issueContext: issueContextResult.context,
    steps: completedSteps,
  };
};
