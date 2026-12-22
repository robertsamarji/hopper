import { runAgyPromptTurn } from "./agy-runner.ts";
import type {
  AgyPromptProcessRunner,
  AgyPromptTurnFailure,
  AgyPromptTurnResult,
} from "./agy-runner.ts";
import { formatTriggerCommandXml, runShellCommand } from "./command-runner.ts";
import type {
  CommandExecutionResult,
  ShellCommandProcessRunner,
} from "./command-runner.ts";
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
import type {
  CommandStep,
  IsolatedPromptStep,
  OnFailHandler,
  OnFailThen,
  OnSuccessHandler,
  OnSuccessThen,
  Pipeline,
  PromptPermissions,
  PromptSource,
  SharedPromptStep,
} from "./hopper-config-schema.ts";
import {
  assertPositiveIntegerIssueNumber,
  resolvePromptText,
  substituteIssueNumberTemplate,
} from "./template.ts";

export type GitHubIssueContextFetcher = (
  options: FetchGitHubIssueContextOptions
) => Promise<FetchGitHubIssueContextResult>;

export type OutcomeHandlerBranch = "onSuccess" | "onFail";

export interface CompletedPromptStepResult {
  stepName: string;
  type: "prompt";
  conversationId: string;
  response: string;
  stderr: string;
  includedPreamble: boolean;
}

export interface CompletedCommandStepResult {
  stepName: string;
  type: "command";
  attempts: number;
  result: CommandExecutionResult;
}

export type CompletedStepResult =
  | CompletedPromptStepResult
  | CompletedCommandStepResult;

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
  runCommandProcess?: ShellCommandProcessRunner;
  onAgyStderr?: (stderr: string, context: { stepName: string }) => void;
}

export type RunPipelineSuccess =
  | {
      ok: true;
      conversation: "isolated";
      issueContext: GitHubIssueContext;
      steps: CompletedStepResult[];
    }
  | {
      ok: true;
      conversation: "shared";
      sharedConversationId: string | null;
      issueContext: GitHubIssueContext;
      steps: CompletedStepResult[];
    };

export type RunPipelineFailure =
  | {
      ok: false;
      kind: "issue-fetch-failed";
      message: string;
      failure: FetchGitHubIssueContextFailure;
      completedSteps: CompletedStepResult[];
    }
  | {
      ok: false;
      kind: "prompt-step-failed";
      stepName: string;
      message: string;
      failure: AgyPromptTurnFailure;
      completedSteps: CompletedStepResult[];
    }
  | {
      ok: false;
      kind: "command-step-stopped";
      stepName: string;
      branch: OutcomeHandlerBranch;
      attempts: number;
      commandResult: CommandExecutionResult;
      message: string;
      completedSteps: CompletedStepResult[];
    }
  | {
      ok: false;
      kind: "retry-exhausted";
      stepName: string;
      attempts: number;
      maxRetries: number;
      commandResult: CommandExecutionResult;
      message: string;
      completedSteps: CompletedStepResult[];
    }
  | {
      ok: false;
      kind: "jump-limit-exceeded";
      stepName: string;
      branch: OutcomeHandlerBranch;
      target: string;
      maxJumps: number;
      message: string;
      completedSteps: CompletedStepResult[];
    }
  | {
      ok: false;
      kind: "invalid-jump-target";
      stepName: string;
      branch: OutcomeHandlerBranch;
      target: string;
      message: string;
      completedSteps: CompletedStepResult[];
    }
  | {
      ok: false;
      kind: "outcome-handler-failed";
      stepName: string;
      branch: OutcomeHandlerBranch;
      handlerAction: "command";
      commandResult: CommandExecutionResult;
      message: string;
      completedSteps: CompletedStepResult[];
    }
  | {
      ok: false;
      kind: "outcome-handler-failed";
      stepName: string;
      branch: OutcomeHandlerBranch;
      handlerAction: "prompt";
      failure: AgyPromptTurnFailure;
      message: string;
      completedSteps: CompletedStepResult[];
    };

export type RunPipelineResult = RunPipelineSuccess | RunPipelineFailure;

interface PipelineExecutionContext {
  options: RunPipelineOptions;
  issuePreamble: string;
  sharedConversationId: string | null;
  jumpCounts: Map<string, number>;
  completedSteps: CompletedStepResult[];
}

interface PipelinePromptTurnInput {
  stepName: string;
  model: string;
  permissions: PromptPermissions;
  timeoutSeconds: number;
  prompt: PromptSource;
  triggerCommandXml?: string;
}

type CommandStepVisitResolution =
  | { kind: "continue"; completed: CompletedCommandStepResult }
  | { kind: "stop-success"; completed: CompletedCommandStepResult }
  | {
      kind: "jump";
      target: string;
      maxJumps: number;
      branch: OutcomeHandlerBranch;
      completed: CompletedCommandStepResult;
    }
  | { kind: "failure"; failure: RunPipelineFailure };

type ResolvedOutcomeAction =
  | { ok: true; nextAction: OnSuccessThen | OnFailThen }
  | { ok: false; failure: RunPipelineFailure };

const assemblePromptPayload = (
  preamble: string,
  promptText: string,
  includePreamble: boolean,
  triggerCommandXml?: string
): string => {
  const parts: string[] = [];

  if (includePreamble) {
    parts.push(preamble);
  }

  if (triggerCommandXml !== undefined) {
    parts.push(triggerCommandXml);
  }

  parts.push(promptText);

  return parts.join("\n\n");
};

const formatCommandFailureSummary = (
  result: CommandExecutionResult
): string => {
  if (result.status === "succeeded") {
    return "exited with code 0";
  }

  if (result.status === "timed_out") {
    return `timed out after ${result.timeoutSeconds}s`;
  }

  if (result.status === "error") {
    return result.errorMessage;
  }

  if (result.signal !== null) {
    return `terminated by signal ${result.signal}`;
  }

  return `exited with code ${String(result.exitCode)}`;
};

const getRetryBudgetFromOnFail = (handler: OnFailHandler): number | null => {
  if (handler.action === "retry") {
    return handler.maxRetries;
  }

  if (
    (handler.action === "prompt" || handler.action === "command") &&
    handler.then.action === "retry"
  ) {
    return handler.then.maxRetries;
  }

  return null;
};

const makeJumpEdgeKey = (
  stepName: string,
  branch: OutcomeHandlerBranch,
  target: string
): string => `${stepName}\0${branch}\0${target}`;

const buildSuccessResult = (
  ctx: PipelineExecutionContext,
  issueContext: GitHubIssueContext
): RunPipelineSuccess => {
  if (ctx.options.pipeline.conversation === "shared") {
    return {
      ok: true,
      conversation: "shared",
      sharedConversationId: ctx.sharedConversationId,
      issueContext,
      steps: ctx.completedSteps,
    };
  }

  return {
    ok: true,
    conversation: "isolated",
    issueContext,
    steps: ctx.completedSteps,
  };
};

const runPipelineShellCommand = async (
  ctx: PipelineExecutionContext,
  commandTemplate: string,
  timeoutSeconds: number
): Promise<CommandExecutionResult> => {
  const command = substituteIssueNumberTemplate(
    commandTemplate,
    ctx.options.issueNumber
  );

  return await runShellCommand({
    command,
    cwd: ctx.options.projectRoot,
    auth: ctx.options.auth,
    timeoutSeconds,
    env: ctx.options.env,
    runProcess: ctx.options.runCommandProcess,
  });
};

const runPipelinePromptTurn = async (
  ctx: PipelineExecutionContext,
  input: PipelinePromptTurnInput
): Promise<{ result: AgyPromptTurnResult; includedPreamble: boolean }> => {
  const promptText = resolvePromptText(
    input.prompt,
    ctx.options.promptSnapshot,
    ctx.options.issueNumber
  );

  const isShared = ctx.options.pipeline.conversation === "shared";
  const includePreamble = !isShared || ctx.sharedConversationId === null;

  const conversationId =
    isShared && ctx.sharedConversationId !== null
      ? ctx.sharedConversationId
      : undefined;

  const stdin = assemblePromptPayload(
    ctx.issuePreamble,
    promptText,
    includePreamble,
    input.triggerCommandXml
  );

  const result = await runAgyPromptTurn({
    model: input.model,
    permissions: input.permissions,
    timeoutSeconds: input.timeoutSeconds,
    conversationId,
    stdin,
    cwd: ctx.options.projectRoot,
    auth: ctx.options.auth,
    env: ctx.options.env,
    runProcess: ctx.options.runAgyProcess,
    onStderr:
      ctx.options.onAgyStderr === undefined
        ? undefined
        : (stderr) => {
            ctx.options.onAgyStderr?.(stderr, { stepName: input.stepName });
          },
  });

  if (result.ok && isShared && ctx.sharedConversationId === null) {
    ctx.sharedConversationId = result.conversationId;
  }

  return { result, includedPreamble: includePreamble };
};

const executePromptStep = async (
  ctx: PipelineExecutionContext,
  step: IsolatedPromptStep | SharedPromptStep
): Promise<RunPipelineFailure | null> => {
  const { result: turnResult, includedPreamble } = await runPipelinePromptTurn(
    ctx,
    {
      stepName: step.name,
      model: step.model,
      permissions: step.permissions,
      timeoutSeconds: step.timeoutSeconds,
      prompt: step.prompt,
    }
  );

  if (!turnResult.ok) {
    return {
      ok: false,
      kind: "prompt-step-failed",
      stepName: step.name,
      message: `Step ${JSON.stringify(step.name)} failed: ${turnResult.message}`,
      failure: turnResult,
      completedSteps: ctx.completedSteps,
    };
  }

  ctx.completedSteps.push({
    stepName: step.name,
    type: "prompt",
    conversationId: turnResult.conversationId,
    response: turnResult.response,
    stderr: turnResult.stderr,
    includedPreamble,
  });

  return null;
};

const resolveOutcomeHandler = async (
  ctx: PipelineExecutionContext,
  step: CommandStep,
  branch: OutcomeHandlerBranch,
  handler: OnSuccessHandler | OnFailHandler,
  commandResult: CommandExecutionResult
): Promise<ResolvedOutcomeAction> => {
  if (handler.action === "command") {
    const handlerResult = await runPipelineShellCommand(
      ctx,
      handler.command,
      handler.timeoutSeconds
    );

    if (!handlerResult.ok) {
      return {
        ok: false,
        failure: {
          ok: false,
          kind: "outcome-handler-failed",
          stepName: step.name,
          branch,
          handlerAction: "command",
          commandResult: handlerResult,
          message: `Command Outcome Handler on step ${JSON.stringify(step.name)} (${branch}) failed: ${formatCommandFailureSummary(handlerResult)}.`,
          completedSteps: ctx.completedSteps,
        },
      };
    }

    return { ok: true, nextAction: handler.then };
  }

  if (handler.action === "prompt") {
    const triggerCommandXml = formatTriggerCommandXml(
      commandResult,
      handler.maxOutputChars
    );

    const { result: turnResult } = await runPipelinePromptTurn(ctx, {
      stepName: step.name,
      model: handler.model,
      permissions: handler.permissions,
      timeoutSeconds: handler.timeoutSeconds,
      prompt: handler.prompt,
      triggerCommandXml,
    });

    if (!turnResult.ok) {
      return {
        ok: false,
        failure: {
          ok: false,
          kind: "outcome-handler-failed",
          stepName: step.name,
          branch,
          handlerAction: "prompt",
          failure: turnResult,
          message: `Prompt Outcome Handler on step ${JSON.stringify(step.name)} (${branch}) failed: ${turnResult.message}`,
          completedSteps: ctx.completedSteps,
        },
      };
    }

    return { ok: true, nextAction: handler.then };
  }

  return { ok: true, nextAction: handler };
};

const executeCommandStepVisit = async (
  ctx: PipelineExecutionContext,
  step: CommandStep
): Promise<CommandStepVisitResolution> => {
  let retriesUsed = 0;

  while (true) {
    // oxlint-disable-next-line no-await-in-loop -- Command step retries execute sequentially within a visit.
    const commandResult = await runPipelineShellCommand(
      ctx,
      step.command,
      step.timeoutSeconds
    );

    const attempts = retriesUsed + 1;

    if (!commandResult.ok) {
      const retryBudget = getRetryBudgetFromOnFail(step.onFail);

      if (retryBudget !== null && retriesUsed >= retryBudget) {
        return {
          kind: "failure",
          failure: {
            ok: false,
            kind: "retry-exhausted",
            stepName: step.name,
            attempts,
            maxRetries: retryBudget,
            commandResult,
            message: `Step ${JSON.stringify(step.name)} failed after ${attempts} attempt(s) (maxRetries=${retryBudget}): ${formatCommandFailureSummary(commandResult)}.`,
            completedSteps: ctx.completedSteps,
          },
        };
      }
    }

    const branch: OutcomeHandlerBranch = commandResult.ok
      ? "onSuccess"
      : "onFail";

    const handler = commandResult.ok ? step.onSuccess : step.onFail;

    // oxlint-disable-next-line no-await-in-loop -- Outcome handler executes sequentially after each command attempt.
    const resolved = await resolveOutcomeHandler(
      ctx,
      step,
      branch,
      handler,
      commandResult
    );

    if (!resolved.ok) {
      return { kind: "failure", failure: resolved.failure };
    }

    const { nextAction } = resolved;

    if (nextAction.action === "retry") {
      retriesUsed += 1;
      continue;
    }

    const completed: CompletedCommandStepResult = {
      stepName: step.name,
      type: "command",
      attempts,
      result: commandResult,
    };

    if (nextAction.action === "continue") {
      return { kind: "continue", completed };
    }

    if (nextAction.action === "jump") {
      return {
        kind: "jump",
        target: nextAction.target,
        maxJumps: nextAction.maxJumps,
        branch,
        completed,
      };
    }

    if (nextAction.outcome === "success") {
      return { kind: "stop-success", completed };
    }

    return {
      kind: "failure",
      failure: {
        ok: false,
        kind: "command-step-stopped",
        stepName: step.name,
        branch,
        attempts,
        commandResult,
        message: `Step ${JSON.stringify(step.name)} stopped the Pipeline with outcome "fail" (${branch}): ${formatCommandFailureSummary(commandResult)}.`,
        completedSteps: ctx.completedSteps,
      },
    };
  }
};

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

  const stepIndexByName = new Map<string, number>();

  for (const [index, step] of options.pipeline.steps.entries()) {
    stepIndexByName.set(step.name, index);
  }

  const ctx: PipelineExecutionContext = {
    options,
    issuePreamble: formatGitHubIssuePreamble(issueContextResult.context),
    sharedConversationId: null,
    jumpCounts: new Map<string, number>(),
    completedSteps: [],
  };

  let currentIndex = 0;

  while (currentIndex < options.pipeline.steps.length) {
    const step = options.pipeline.steps[currentIndex];

    if (step === undefined) {
      break;
    }

    if (step.type === "prompt") {
      // oxlint-disable-next-line no-await-in-loop -- Pipeline steps execute strictly sequentially in declared order.
      const promptFailure = await executePromptStep(ctx, step);

      if (promptFailure !== null) {
        return promptFailure;
      }

      currentIndex += 1;
      continue;
    }

    // oxlint-disable-next-line no-await-in-loop -- Pipeline steps execute strictly sequentially in declared order.
    const visitResult = await executeCommandStepVisit(ctx, step);

    if (visitResult.kind === "failure") {
      return visitResult.failure;
    }

    ctx.completedSteps.push(visitResult.completed);

    if (visitResult.kind === "stop-success") {
      return buildSuccessResult(ctx, issueContextResult.context);
    }

    if (visitResult.kind === "continue") {
      currentIndex += 1;
      continue;
    }

    const edgeKey = makeJumpEdgeKey(
      step.name,
      visitResult.branch,
      visitResult.target
    );

    const usedJumps = ctx.jumpCounts.get(edgeKey) ?? 0;

    if (usedJumps >= visitResult.maxJumps) {
      return {
        ok: false,
        kind: "jump-limit-exceeded",
        stepName: step.name,
        branch: visitResult.branch,
        target: visitResult.target,
        maxJumps: visitResult.maxJumps,
        message: `Jump from step ${JSON.stringify(step.name)} (${visitResult.branch}) to ${JSON.stringify(visitResult.target)} exceeded maxJumps (${visitResult.maxJumps}).`,
        completedSteps: ctx.completedSteps,
      };
    }

    const targetIndex = stepIndexByName.get(visitResult.target);

    if (targetIndex === undefined) {
      return {
        ok: false,
        kind: "invalid-jump-target",
        stepName: step.name,
        branch: visitResult.branch,
        target: visitResult.target,
        message: `Jump target ${JSON.stringify(visitResult.target)} from step ${JSON.stringify(step.name)} (${visitResult.branch}) does not exist in the Pipeline.`,
        completedSteps: ctx.completedSteps,
      };
    }

    ctx.jumpCounts.set(edgeKey, usedJumps + 1);
    currentIndex = targetIndex;
  }

  return buildSuccessResult(ctx, issueContextResult.context);
};
