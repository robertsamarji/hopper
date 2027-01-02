import { promptAgentQuestions } from "./agent-question-prompt.ts";
import type {
  PromptAgentQuestionsOptions,
  PromptAgentQuestionsResult,
} from "./agent-question-prompt.ts";
import { createAgyTurnTransport } from "./agy-turn-transport.ts";
import type {
  AgentQuestion,
  AgentQuestionAnswer,
  AgyPromptTurnResult,
  AgyPromptTurnSuccess,
  AgyTurnAgentQuestionDecision,
  AgyTurnAgentQuestionRequest,
  AgyTurnFailure,
  AgyTurnTransport,
} from "./agy-turn-transport.ts";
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
import type { GitHubOriginRepo } from "./github-validation.ts";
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
import { isAnySignalAborted } from "./process-group.ts";
import { createFallbackSecretRedactor } from "./redaction.ts";
import type { SecretRedactor } from "./redaction.ts";
import {
  assemblePromptStdinPayload,
  createCommandRunContextEntry,
  createPromptRunContextEntry,
} from "./run-context.ts";
import type {
  PromptRunContextAgentQuestionRoundInput,
  RunContextEntry,
} from "./run-context.ts";
import { createNoopRunLifecycleObserver } from "./run-lifecycle.ts";
import type { RunLifecycleObserver } from "./run-lifecycle.ts";

export type GitHubIssueContextFetcher = (
  options: FetchGitHubIssueContextOptions
) => Promise<FetchGitHubIssueContextResult>;

export type AgentQuestionPromptDriver = (
  options: PromptAgentQuestionsOptions
) => Promise<PromptAgentQuestionsResult>;

export type UnattendedAgentQuestionContext = "non-tty" | "ci" | "flow";

export type AgentQuestionPolicy =
  | {
      mode: "attended";
      promptQuestions?: AgentQuestionPromptDriver;
      onRawCtrlC?: () => void;
    }
  | {
      mode: "unattended";
      context: UnattendedAgentQuestionContext;
    };

export type OutcomeHandlerBranch = "onSuccess" | "onFail";

export type PipelinePromptSourceRef =
  | { source: "inline" }
  | { source: "file"; path: string };

export interface PipelinePromptMainTurn {
  conversationId: string;
  response: string;
  stderr: string;
  humanWaitMs: number;
  activeExecutionMs: number;
}

export type PipelinePromptSummarizationResult =
  | {
      status: "succeeded";
      model: string;
      summary: string;
      stderr: string;
      durationSeconds: number | null;
      numTurns: number | null;
    }
  | {
      status: "failed" | "interrupted";
      model: string;
      failure: AgyTurnFailure;
    };

export type PipelineCommandStepTransition =
  | { action: "continue"; branch: OutcomeHandlerBranch }
  | {
      action: "stop";
      outcome: "success" | "fail";
      branch: OutcomeHandlerBranch;
    }
  | {
      action: "jump";
      target: string;
      maxJumps: number;
      branch: OutcomeHandlerBranch;
    }
  | { action: "retry-exhausted"; maxRetries: number }
  | {
      action: "outcome-handler-failed";
      branch: OutcomeHandlerBranch;
      handlerAction: "command" | "prompt";
    }
  | {
      action: "jump-limit-exceeded";
      target: string;
      maxJumps: number;
      branch: OutcomeHandlerBranch;
    }
  | {
      action: "invalid-jump-target";
      target: string;
      branch: OutcomeHandlerBranch;
    }
  | { action: "interrupted" };

export type PipelineStepStatus = "succeeded" | "failed" | "interrupted";

export interface CompletedPromptStepResult {
  stepName: string;
  type: "prompt";
  conversationId: string;
  response: string;
  stderr: string;
  includedPreamble: boolean;
  summary?: string;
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

export interface ResumeSummarizationOnlyState {
  stepName: string;
  conversationId: string;
  response: string;
  stderr: string;
  includedPreamble: boolean;
  humanWaitMs: number;
  activeExecutionMs: number;
  resolvedRounds: readonly PromptRunContextAgentQuestionRoundInput[];
}

export interface PipelineInitialState {
  startStepName: string;
  runContext: readonly RunContextEntry[];
  sharedConversationId: string | null;
  sharedDeliveredCursor: number;
  stepVisitCounts: ReadonlyMap<string, number>;
  resumeSummarizationOnly?: ResumeSummarizationOnlyState;
}

export interface RunPipelineOptions {
  pipeline: Pipeline;
  issueNumber: number;
  repo: GitHubOriginRepo;
  auth: ResolvedGitHubAuth;
  projectRoot: string;
  executionCwd?: string;
  agyAddDirs?: readonly string[];
  promptSnapshot: ReadonlyMap<string, string>;
  issueContext?: GitHubIssueContext;
  initialState?: PipelineInitialState;
  redactor?: SecretRedactor;
  signal?: AbortSignal;
  forceKillSignal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  fetchIssueContext?: GitHubIssueContextFetcher;
  agyTransport?: AgyTurnTransport;
  agentQuestionPolicy?: AgentQuestionPolicy;
  runCommandProcess?: ShellCommandProcessRunner;
  onAgyStderr?: (stderr: string, context: { stepName: string }) => void;
  onNonAskQuestionDeclined?: (
    warning: string,
    context: { stepName: string }
  ) => void;
  lifecycle?: RunLifecycleObserver;
}

export type RunPipelineSuccess =
  | {
      ok: true;
      conversation: "isolated";
      issueContext: GitHubIssueContext;
      steps: CompletedStepResult[];
      runContext: RunContextEntry[];
    }
  | {
      ok: true;
      conversation: "shared";
      sharedConversationId: string | null;
      issueContext: GitHubIssueContext;
      steps: CompletedStepResult[];
      runContext: RunContextEntry[];
    };

export type RunPipelineFailure =
  | {
      ok: false;
      kind: "issue-fetch-failed";
      message: string;
      failure: FetchGitHubIssueContextFailure;
      completedSteps: CompletedStepResult[];
      runContext: RunContextEntry[];
    }
  | {
      ok: false;
      kind: "interrupted";
      stepName: string | null;
      message: string;
      issueContext: GitHubIssueContext;
      sharedConversationId: string | null;
      completedSteps: CompletedStepResult[];
      runContext: RunContextEntry[];
    }
  | {
      ok: false;
      kind: "prompt-step-failed";
      stepName: string;
      message: string;
      failure: AgyTurnFailure;
      issueContext: GitHubIssueContext;
      sharedConversationId: string | null;
      completedSteps: CompletedStepResult[];
      runContext: RunContextEntry[];
    }
  | {
      ok: false;
      kind: "prompt-summarization-failed";
      stepName: string;
      conversationId: string;
      mainTurn: PipelinePromptMainTurn;
      message: string;
      failure: AgyTurnFailure;
      issueContext: GitHubIssueContext;
      sharedConversationId: string | null;
      completedSteps: CompletedStepResult[];
      runContext: RunContextEntry[];
    }
  | {
      ok: false;
      kind: "command-step-stopped";
      stepName: string;
      branch: OutcomeHandlerBranch;
      attempts: number;
      commandResult: CommandExecutionResult;
      message: string;
      issueContext: GitHubIssueContext;
      sharedConversationId: string | null;
      completedSteps: CompletedStepResult[];
      runContext: RunContextEntry[];
    }
  | {
      ok: false;
      kind: "retry-exhausted";
      stepName: string;
      attempts: number;
      maxRetries: number;
      commandResult: CommandExecutionResult;
      message: string;
      issueContext: GitHubIssueContext;
      sharedConversationId: string | null;
      completedSteps: CompletedStepResult[];
      runContext: RunContextEntry[];
    }
  | {
      ok: false;
      kind: "jump-limit-exceeded";
      stepName: string;
      branch: OutcomeHandlerBranch;
      target: string;
      maxJumps: number;
      message: string;
      issueContext: GitHubIssueContext;
      sharedConversationId: string | null;
      completedSteps: CompletedStepResult[];
      runContext: RunContextEntry[];
    }
  | {
      ok: false;
      kind: "invalid-jump-target";
      stepName: string;
      branch: OutcomeHandlerBranch;
      target: string;
      message: string;
      issueContext: GitHubIssueContext;
      sharedConversationId: string | null;
      completedSteps: CompletedStepResult[];
      runContext: RunContextEntry[];
    }
  | {
      ok: false;
      kind: "workspace-failed";
      message: string;
      excerpt?: string;
      issueContext: GitHubIssueContext;
      sharedConversationId: string | null;
      completedSteps: CompletedStepResult[];
      runContext: RunContextEntry[];
    }
  | {
      ok: false;
      kind: "outcome-handler-failed";
      stepName: string;
      branch: OutcomeHandlerBranch;
      handlerAction: "command";
      commandResult: CommandExecutionResult;
      message: string;
      issueContext: GitHubIssueContext;
      sharedConversationId: string | null;
      completedSteps: CompletedStepResult[];
      runContext: RunContextEntry[];
    }
  | {
      ok: false;
      kind: "outcome-handler-failed";
      stepName: string;
      branch: OutcomeHandlerBranch;
      handlerAction: "prompt";
      failure: AgyTurnFailure;
      message: string;
      issueContext: GitHubIssueContext;
      sharedConversationId: string | null;
      completedSteps: CompletedStepResult[];
      runContext: RunContextEntry[];
    };

export type RunPipelineResult = RunPipelineSuccess | RunPipelineFailure;

const ISSUE_NUMBER_TEMPLATE_TOKEN = "{{issue.number}}";

const assertPositiveIntegerIssueNumber = (issueNumber: number): void => {
  if (!Number.isInteger(issueNumber) || issueNumber < 1) {
    throw new RangeError(
      `Issue number must be a positive integer (>= 1); received ${String(issueNumber)}.`
    );
  }
};

const substituteIssueNumberTemplate = (
  template: string,
  issueNumber: number
): string => {
  assertPositiveIntegerIssueNumber(issueNumber);

  return template.replaceAll(ISSUE_NUMBER_TEMPLATE_TOKEN, String(issueNumber));
};

const resolvePromptText = (
  prompt: PromptSource,
  promptSnapshot: ReadonlyMap<string, string>,
  issueNumber: number
): string => {
  if (prompt.source === "inline") {
    return substituteIssueNumberTemplate(prompt.text, issueNumber);
  }

  const fileContent = promptSnapshot.get(prompt.path);

  if (fileContent === undefined) {
    throw new Error(
      `Prompt file ${JSON.stringify(prompt.path)} was not found in the preloaded prompt snapshot.`
    );
  }

  return substituteIssueNumberTemplate(fileContent, issueNumber);
};

interface PipelineExecutionContext {
  options: RunPipelineOptions;
  agyTransport: AgyTurnTransport;
  redactor: SecretRedactor;
  lifecycle: RunLifecycleObserver;
  issueContext: GitHubIssueContext;
  issuePreamble: string;
  sharedConversationId: string | null;
  jumpCounts: Map<string, number>;
  stepVisitCounts: Map<string, number>;
  runContext: RunContextEntry[];
  sharedDeliveredCursor: number;
  resumeSummarizationOnly: ResumeSummarizationOnlyState | null;
  completedSteps: CompletedStepResult[];
}

interface PipelinePromptTurnInput {
  stepName: string;
  conversation: Pipeline["conversation"];
  model: string;
  permissions: PromptPermissions;
  timeoutSeconds: number;
  slashCommands?: readonly string[];
  prompt: PromptSource;
  triggerCommandXml?: string;
}

interface PipelinePromptTurnExecutionResult {
  result: AgyPromptTurnResult;
  includedPreamble: boolean;
  resolvedRounds: PromptRunContextAgentQuestionRoundInput[];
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
  | {
      ok: true;
      nextAction: OnSuccessThen | OnFailThen;
      triggerCommandDeliveredToShared: boolean;
    }
  | {
      ok: false;
      interrupted: boolean;
      handlerAction: "command" | "prompt";
      failure: RunPipelineFailure;
    };

const toPromptSourceRef = (prompt: PromptSource): PipelinePromptSourceRef =>
  prompt.source === "file"
    ? { source: "file", path: prompt.path }
    : { source: "inline" };

const toPromptMainTurn = (
  result: AgyPromptTurnSuccess
): PipelinePromptMainTurn => ({
  conversationId: result.conversationId,
  response: result.response,
  stderr: result.stderr,
  humanWaitMs: result.humanWaitMs,
  activeExecutionMs: result.activeExecutionMs,
});

const buildRedactedQuestionBase = (
  question: AgentQuestion,
  redactor: SecretRedactor
) => ({
  prompt: redactor.redact(question.prompt),
  selectionMode: question.selectionMode,
  options: question.options.map((option) => redactor.redact(option.title)),
  allowOther: question.allowOther,
});

const buildRedactedUnansweredQuestionItems = (
  questions: readonly AgentQuestion[],
  redactor: SecretRedactor
) =>
  questions.map((question) => ({
    ...buildRedactedQuestionBase(question, redactor),
    answer: { status: "unanswered" as const },
  }));

const buildRedactedSkippedQuestionItems = (
  questions: readonly AgentQuestion[],
  redactor: SecretRedactor
) =>
  questions.map((question) => ({
    ...buildRedactedQuestionBase(question, redactor),
    answer: { status: "skipped" as const },
  }));

const buildRedactedResolvedQuestionItems = (
  questions: readonly AgentQuestion[],
  answers: readonly AgentQuestionAnswer[],
  redactor: SecretRedactor
) => {
  const answerByIndex = new Map<number, AgentQuestionAnswer>();

  for (const answer of answers) {
    answerByIndex.set(answer.questionIndex, answer);
  }

  return questions.map((question) => {
    const base = buildRedactedQuestionBase(question, redactor);
    const recorded = answerByIndex.get(question.index);

    if (recorded === undefined || recorded.status === "skipped") {
      return {
        ...base,
        answer: { status: "skipped" as const },
      };
    }

    const titleByValue = new Map(
      question.options.map((option) => [option.value, option.title])
    );

    const selectedOptions = recorded.selectedValues.map((value) =>
      redactor.redact(titleByValue.get(value) ?? value)
    );

    const otherText =
      recorded.otherText === null ? null : redactor.redact(recorded.otherText);

    return {
      ...base,
      answer: {
        status: "answered" as const,
        selectedOptions,
        otherText,
      },
    };
  });
};

const formatUnattendedAgentQuestionMessage = (params: {
  context: UnattendedAgentQuestionContext;
  issueNumber: number;
  questions: readonly AgentQuestion[];
  redactor: SecretRedactor;
}): string => {
  const questionSummary = params.questions
    .map(
      (question, index) =>
        `Q${index + 1}: ${params.redactor.redact(question.prompt)}`
    )
    .join(" | ");

  let remediation: string;

  if (params.context === "flow") {
    remediation = `\`hopper flow\` runs unattended by default. Run \`hopper issue ${params.issueNumber}\` in an interactive terminal to answer this Agent Question.`;
  } else if (params.context === "ci") {
    remediation = `\`hopper issue\` is running in a CI environment (unattended). Re-run \`hopper issue ${params.issueNumber}\` in an interactive terminal to answer this Agent Question.`;
  } else {
    remediation = `\`hopper issue\` is running in a non-interactive terminal (non-TTY). Re-run \`hopper issue ${params.issueNumber}\` in an interactive terminal to answer this Agent Question.`;
  }

  return params.redactor.redact(
    `Agent asked a question during an unattended Run (${questionSummary}). ${remediation}`
  );
};

const isCancelled = (ctx: PipelineExecutionContext): boolean =>
  isAnySignalAborted(ctx.options.signal, ctx.options.forceKillSignal);

const buildInterruptedResult = (
  ctx: PipelineExecutionContext,
  stepName: string | null
): RunPipelineFailure => ({
  ok: false,
  kind: "interrupted",
  stepName,
  message:
    stepName === null
      ? "Pipeline Run was interrupted."
      : `Pipeline Run was interrupted during step ${JSON.stringify(stepName)}.`,
  issueContext: ctx.issueContext,
  sharedConversationId: ctx.sharedConversationId,
  completedSteps: ctx.completedSteps,
  runContext: ctx.runContext,
});

const nextStepVisit = (
  ctx: PipelineExecutionContext,
  stepName: string
): number => {
  const visit = (ctx.stepVisitCounts.get(stepName) ?? 0) + 1;
  ctx.stepVisitCounts.set(stepName, visit);

  return visit;
};

const resolvePromptStepConversationMode = (
  pipelineConversation: Pipeline["conversation"],
  step: IsolatedPromptStep | SharedPromptStep
): Pipeline["conversation"] => {
  if (pipelineConversation === "isolated") {
    return "isolated";
  }

  return "conversation" in step && step.conversation === "isolated"
    ? "isolated"
    : "shared";
};

const selectRunContextEntriesForPromptTurn = (
  ctx: PipelineExecutionContext,
  isShared: boolean
): readonly RunContextEntry[] => {
  if (isShared) {
    return ctx.runContext.slice(ctx.sharedDeliveredCursor);
  }

  return ctx.runContext;
};

const commitCommandStepVisitToRunContext = (
  ctx: PipelineExecutionContext,
  step: CommandStep,
  visit: number,
  attempts: number,
  commandResult: CommandExecutionResult,
  markTriggerCommandDeliveredInShared: boolean
): void => {
  const entry = createCommandRunContextEntry({
    stepName: step.name,
    visit,
    attempts,
    addToContext: step.addToContext,
    result: commandResult,
    redactor: ctx.redactor,
  });

  if (entry === null) {
    return;
  }

  ctx.runContext.push(entry);

  if (
    markTriggerCommandDeliveredInShared &&
    ctx.options.pipeline.conversation === "shared"
  ) {
    ctx.sharedDeliveredCursor = ctx.runContext.length;
  }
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

  if (result.status === "interrupted") {
    return "interrupted";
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
  ctx: PipelineExecutionContext
): RunPipelineSuccess => {
  if (ctx.options.pipeline.conversation === "shared") {
    return {
      ok: true,
      conversation: "shared",
      sharedConversationId: ctx.sharedConversationId,
      issueContext: ctx.issueContext,
      steps: ctx.completedSteps,
      runContext: ctx.runContext,
    };
  }

  return {
    ok: true,
    conversation: "isolated",
    issueContext: ctx.issueContext,
    steps: ctx.completedSteps,
    runContext: ctx.runContext,
  };
};

const runPipelineShellCommand = async (
  ctx: PipelineExecutionContext,
  command: string,
  timeoutSeconds: number
): Promise<CommandExecutionResult> =>
  await runShellCommand({
    command,
    cwd: ctx.options.executionCwd ?? ctx.options.projectRoot,
    auth: ctx.options.auth,
    timeoutSeconds,
    env: ctx.options.env,
    signal: ctx.options.signal,
    forceKillSignal: ctx.options.forceKillSignal,
    redactor: ctx.redactor,
    runProcess: ctx.options.runCommandProcess,
  });

const recordPromptSessionEstablished = (
  ctx: PipelineExecutionContext,
  isShared: boolean,
  establishedSessionId: string
): void => {
  if (isShared && ctx.sharedConversationId === null) {
    ctx.sharedConversationId = establishedSessionId;
    ctx.lifecycle.recordSharedConversation(establishedSessionId);
  }

  ctx.lifecycle.recordPromptSession(establishedSessionId);
};

const createAgentQuestionHandler = (params: {
  ctx: PipelineExecutionContext;
  policy: AgentQuestionPolicy;
  resolvedRounds: PromptRunContextAgentQuestionRoundInput[];
}) => {
  const { ctx, policy, resolvedRounds } = params;

  return async (
    request: AgyTurnAgentQuestionRequest
  ): Promise<AgyTurnAgentQuestionDecision> => {
    const redactedContext = ctx.redactor.redact(request.precedingContext);

    const precedingContext =
      redactedContext.length > 0 ? redactedContext : null;

    const unansweredQuestions = buildRedactedUnansweredQuestionItems(
      request.questions,
      ctx.redactor
    );

    ctx.lifecycle.askAgentQuestion({
      round: request.round,
      attended: policy.mode === "attended",
      precedingContext,
      questions: unansweredQuestions,
    });

    if (policy.mode === "unattended") {
      ctx.lifecycle.resolveAgentQuestion({
        outcome: "unattended-rejected",
        questions: unansweredQuestions,
      });

      return {
        kind: "unattended-reject",
        message: formatUnattendedAgentQuestionMessage({
          context: policy.context,
          issueNumber: ctx.options.issueNumber,
          questions: request.questions,
          redactor: ctx.redactor,
        }),
      };
    }

    const promptDriver = policy.promptQuestions ?? promptAgentQuestions;

    const promptOutcome = await promptDriver({
      questions: request.questions,
      signal: request.signal,
      redactor: ctx.redactor,
    });

    if (promptOutcome.status === "cancelled") {
      if (
        promptOutcome.reason === "ctrl-c" &&
        ctx.options.signal?.aborted !== true
      ) {
        policy.onRawCtrlC?.();
      }

      ctx.lifecycle.resolveAgentQuestion({
        outcome: "interrupted",
        questions: unansweredQuestions,
      });

      return { kind: "cancel" };
    }

    const hasAnyAnswered = promptOutcome.answers.some(
      (answer) => answer.status === "answered"
    );

    if (hasAnyAnswered) {
      const resolvedQuestions = buildRedactedResolvedQuestionItems(
        request.questions,
        promptOutcome.answers,
        ctx.redactor
      );

      resolvedRounds.push({
        round: request.round,
        questions: resolvedQuestions,
      });

      ctx.lifecycle.resolveAgentQuestion({
        outcome: "answered",
        questions: resolvedQuestions,
      });
    } else {
      const skippedQuestions = buildRedactedSkippedQuestionItems(
        request.questions,
        ctx.redactor
      );

      resolvedRounds.push({
        round: request.round,
        questions: skippedQuestions,
      });

      ctx.lifecycle.resolveAgentQuestion({
        outcome: "declined",
        questions: skippedQuestions,
      });
    }

    return { kind: "answer", answers: promptOutcome.answers };
  };
};

const runPipelinePromptTurn = async (
  ctx: PipelineExecutionContext,
  input: PipelinePromptTurnInput
): Promise<PipelinePromptTurnExecutionResult> => {
  const promptText = resolvePromptText(
    input.prompt,
    ctx.options.promptSnapshot,
    ctx.options.issueNumber
  );

  const isShared = input.conversation === "shared";
  const includePreamble = !isShared || ctx.sharedConversationId === null;

  const conversationId =
    isShared && ctx.sharedConversationId !== null
      ? ctx.sharedConversationId
      : undefined;

  const assembledPrompt = assemblePromptStdinPayload({
    issuePreamble: includePreamble ? ctx.issuePreamble : undefined,
    runContextEntries: selectRunContextEntriesForPromptTurn(ctx, isShared),
    triggerCommandXml: input.triggerCommandXml,
    promptText,
  });

  const policy: AgentQuestionPolicy = ctx.options.agentQuestionPolicy ?? {
    mode: "unattended",
    context: "non-tty",
  };

  const resolvedRounds: PromptRunContextAgentQuestionRoundInput[] = [];
  let sessionEstablishedEmitted = false;

  const turnResult = await ctx.agyTransport.promptTurn({
    model: input.model,
    permissions: input.permissions,
    timeoutSeconds: input.timeoutSeconds,
    slashCommands: input.slashCommands,
    promptText: assembledPrompt,
    conversationId,
    cwd: ctx.options.executionCwd ?? ctx.options.projectRoot,
    addDirs: input.permissions === "auto" ? ctx.options.agyAddDirs : undefined,
    auth: ctx.options.auth,
    env: ctx.options.env,
    signal: ctx.options.signal,
    forceKillSignal: ctx.options.forceKillSignal,
    redactor: ctx.redactor,
    onSessionEstablished: (establishedSessionId) => {
      sessionEstablishedEmitted = true;
      recordPromptSessionEstablished(ctx, isShared, establishedSessionId);
    },
    onAgentQuestion: createAgentQuestionHandler({
      ctx,
      policy,
      resolvedRounds,
    }),
    onNonAskQuestionDeclined:
      ctx.options.onNonAskQuestionDeclined === undefined
        ? undefined
        : (warning: string) => {
            ctx.options.onNonAskQuestionDeclined?.(warning, {
              stepName: input.stepName,
            });
          },
    onStderr:
      ctx.options.onAgyStderr === undefined
        ? undefined
        : (stderr: string) => {
            ctx.options.onAgyStderr?.(stderr, { stepName: input.stepName });
          },
  });

  if (turnResult.ok) {
    if (!sessionEstablishedEmitted) {
      recordPromptSessionEstablished(ctx, isShared, turnResult.conversationId);
    }

    if (isShared) {
      ctx.sharedDeliveredCursor = ctx.runContext.length;
    }
  }

  return {
    result: turnResult,
    includedPreamble: includePreamble,
    resolvedRounds,
  };
};

type PromptAddToContextOutcome =
  | {
      ok: true;
      summary?: string;
      summarizationResult: PipelinePromptSummarizationResult | null;
    }
  | {
      ok: false;
      failure: RunPipelineFailure;
    };

const applyPromptStepAddToContext = async (params: {
  ctx: PipelineExecutionContext;
  step: IsolatedPromptStep | SharedPromptStep;
  effectiveConversation: Pipeline["conversation"];
  visit: number;
  mainTurn: PipelinePromptMainTurn;
  includedPreamble: boolean;
  resolvedRounds: readonly PromptRunContextAgentQuestionRoundInput[];
}): Promise<PromptAddToContextOutcome> => {
  const {
    ctx,
    step,
    effectiveConversation,
    visit,
    mainTurn,
    includedPreamble,
    resolvedRounds,
  } = params;

  if (step.addToContext?.mode === "response") {
    ctx.runContext.push(
      createPromptRunContextEntry({
        stepName: step.name,
        visit,
        summary: mainTurn.response,
        maxChars: step.addToContext.maxChars,
        agentQuestions: resolvedRounds,
        redactor: ctx.redactor,
      })
    );

    if (effectiveConversation === "shared") {
      ctx.sharedDeliveredCursor = ctx.runContext.length;
    }

    return { ok: true, summarizationResult: null };
  }

  if (step.addToContext?.mode !== "summarize") {
    return { ok: true, summarizationResult: null };
  }

  if (isCancelled(ctx)) {
    ctx.lifecycle.finishPromptStep({
      status: "interrupted",
      includedPreamble,
      humanWaitMs: mainTurn.humanWaitMs,
      activeExecutionMs: mainTurn.activeExecutionMs,
      mainTurn,
      failure: null,
      summarization: null,
    });

    return { ok: false, failure: buildInterruptedResult(ctx, step.name) };
  }

  ctx.lifecycle.startPromptSummarization({
    model: step.addToContext.model,
    mainTurn,
  });

  const summaryResult = await ctx.agyTransport.summarizeTurn({
    conversationId: mainTurn.conversationId,
    model: step.addToContext.model,
    timeoutSeconds: step.addToContext.timeoutSeconds,
    cwd: ctx.options.executionCwd ?? ctx.options.projectRoot,
    auth: ctx.options.auth,
    env: ctx.options.env,
    signal: ctx.options.signal,
    forceKillSignal: ctx.options.forceKillSignal,
    redactor: ctx.redactor,
    onStderr:
      ctx.options.onAgyStderr === undefined
        ? undefined
        : (stderr: string) => {
            ctx.options.onAgyStderr?.(stderr, { stepName: step.name });
          },
  });

  if (!summaryResult.ok) {
    const status: PipelineStepStatus =
      summaryResult.kind === "interrupted" || isCancelled(ctx)
        ? "interrupted"
        : "failed";

    const summarizationResult: PipelinePromptSummarizationResult = {
      status,
      model: step.addToContext.model,
      failure: summaryResult,
    };

    ctx.lifecycle.finishPromptStep({
      status,
      includedPreamble,
      humanWaitMs: mainTurn.humanWaitMs,
      activeExecutionMs: mainTurn.activeExecutionMs,
      mainTurn,
      failure: null,
      summarization: summarizationResult,
    });

    if (status === "interrupted") {
      return { ok: false, failure: buildInterruptedResult(ctx, step.name) };
    }

    return {
      ok: false,
      failure: {
        ok: false,
        kind: "prompt-summarization-failed",
        stepName: step.name,
        conversationId: mainTurn.conversationId,
        mainTurn,
        message: ctx.redactor.redact(
          `Summarization for step ${JSON.stringify(step.name)} failed: ${summaryResult.message}`
        ),
        failure: summaryResult,
        issueContext: ctx.issueContext,
        sharedConversationId: ctx.sharedConversationId,
        completedSteps: ctx.completedSteps,
        runContext: ctx.runContext,
      },
    };
  }

  const { summary } = summaryResult;

  ctx.runContext.push(
    createPromptRunContextEntry({
      stepName: step.name,
      visit,
      summary,
      agentQuestions: resolvedRounds,
      redactor: ctx.redactor,
    })
  );

  return {
    ok: true,
    summary,
    summarizationResult: {
      status: "succeeded",
      model: step.addToContext.model,
      summary,
      stderr: summaryResult.stderr,
      durationSeconds: summaryResult.durationSeconds,
      numTurns: summaryResult.numTurns,
    },
  };
};

const executePromptStep = async (
  ctx: PipelineExecutionContext,
  step: IsolatedPromptStep | SharedPromptStep
): Promise<RunPipelineFailure | null> => {
  const visit = nextStepVisit(ctx, step.name);

  const effectiveConversation = resolvePromptStepConversationMode(
    ctx.options.pipeline.conversation,
    step
  );

  ctx.lifecycle.startPromptStep({
    stepName: step.name,
    visit,
    conversation: effectiveConversation,
    model: step.model,
    permissions: step.permissions,
    promptSource: toPromptSourceRef(step.prompt),
    slashCommands: step.slashCommands,
  });

  let mainTurn: PipelinePromptMainTurn;
  let includedPreamble: boolean;
  let resolvedRounds: readonly PromptRunContextAgentQuestionRoundInput[];

  const resumeSummarization =
    ctx.resumeSummarizationOnly !== null &&
    ctx.resumeSummarizationOnly.stepName === step.name &&
    step.addToContext?.mode === "summarize"
      ? ctx.resumeSummarizationOnly
      : null;

  if (resumeSummarization === null) {
    const turnExecution = await runPipelinePromptTurn(ctx, {
      stepName: step.name,
      conversation: effectiveConversation,
      model: step.model,
      permissions: step.permissions,
      timeoutSeconds: step.timeoutSeconds,
      slashCommands: step.slashCommands,
      prompt: step.prompt,
    });

    const { result: turnResult } = turnExecution;
    ({ includedPreamble, resolvedRounds } = turnExecution);

    if (!turnResult.ok) {
      const status: PipelineStepStatus =
        turnResult.kind === "interrupted" || isCancelled(ctx)
          ? "interrupted"
          : "failed";

      ctx.lifecycle.finishPromptStep({
        status,
        includedPreamble,
        humanWaitMs: turnResult.humanWaitMs,
        activeExecutionMs: turnResult.activeExecutionMs,
        mainTurn: null,
        failure: turnResult,
        summarization: null,
      });

      if (status === "interrupted") {
        return buildInterruptedResult(ctx, step.name);
      }

      return {
        ok: false,
        kind: "prompt-step-failed",
        stepName: step.name,
        message: ctx.redactor.redact(
          `Step ${JSON.stringify(step.name)} failed: ${turnResult.message}`
        ),
        failure: turnResult,
        issueContext: ctx.issueContext,
        sharedConversationId: ctx.sharedConversationId,
        completedSteps: ctx.completedSteps,
        runContext: ctx.runContext,
      };
    }

    mainTurn = toPromptMainTurn(turnResult);
  } else {
    ctx.resumeSummarizationOnly = null;
    ctx.lifecycle.recordPromptSession(resumeSummarization.conversationId);
    mainTurn = {
      conversationId: resumeSummarization.conversationId,
      response: resumeSummarization.response,
      stderr: resumeSummarization.stderr,
      humanWaitMs: resumeSummarization.humanWaitMs,
      activeExecutionMs: resumeSummarization.activeExecutionMs,
    };
    ({ includedPreamble, resolvedRounds } = resumeSummarization);
  }

  const addToContextOutcome = await applyPromptStepAddToContext({
    ctx,
    step,
    effectiveConversation,
    visit,
    mainTurn,
    includedPreamble,
    resolvedRounds,
  });

  if (!addToContextOutcome.ok) {
    return addToContextOutcome.failure;
  }

  const { summary, summarizationResult } = addToContextOutcome;

  const completedStep: CompletedPromptStepResult = {
    stepName: step.name,
    type: "prompt",
    conversationId: mainTurn.conversationId,
    response: mainTurn.response,
    stderr: mainTurn.stderr,
    includedPreamble,
  };

  if (summary !== undefined) {
    completedStep.summary = summary;
  }

  ctx.completedSteps.push(completedStep);

  ctx.lifecycle.finishPromptStep({
    status: "succeeded",
    includedPreamble,
    humanWaitMs: mainTurn.humanWaitMs,
    activeExecutionMs: mainTurn.activeExecutionMs,
    mainTurn,
    failure: null,
    summarization: summarizationResult,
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
    const rawCommand = substituteIssueNumberTemplate(
      handler.command,
      ctx.options.issueNumber
    );

    ctx.lifecycle.startOutcomeHandler({
      handlerAction: "command",
      branch,
      command: ctx.redactor.redact(rawCommand),
    });

    const handlerResult = await runPipelineShellCommand(
      ctx,
      rawCommand,
      handler.timeoutSeconds
    );

    if (!handlerResult.ok) {
      const interrupted =
        handlerResult.status === "interrupted" || isCancelled(ctx);

      ctx.lifecycle.finishOutcomeHandler({
        handlerAction: "command",
        result: handlerResult,
      });

      if (interrupted) {
        return {
          ok: false,
          interrupted: true,
          handlerAction: "command",
          failure: buildInterruptedResult(ctx, step.name),
        };
      }

      return {
        ok: false,
        interrupted: false,
        handlerAction: "command",
        failure: {
          ok: false,
          kind: "outcome-handler-failed",
          stepName: step.name,
          branch,
          handlerAction: "command",
          commandResult: handlerResult,
          message: ctx.redactor.redact(
            `Command Outcome Handler on step ${JSON.stringify(step.name)} (${branch}) failed: ${formatCommandFailureSummary(handlerResult)}.`
          ),
          issueContext: ctx.issueContext,
          sharedConversationId: ctx.sharedConversationId,
          completedSteps: ctx.completedSteps,
          runContext: ctx.runContext,
        },
      };
    }

    ctx.lifecycle.finishOutcomeHandler({
      handlerAction: "command",
      result: handlerResult,
      nextAction: handler.then,
    });

    return {
      ok: true,
      nextAction: handler.then,
      triggerCommandDeliveredToShared: false,
    };
  }

  if (handler.action === "prompt") {
    const triggerCommandXml = formatTriggerCommandXml(
      commandResult,
      handler.maxOutputChars
    );

    ctx.lifecycle.startOutcomeHandler({
      handlerAction: "prompt",
      branch,
      model: handler.model,
      permissions: handler.permissions,
      promptSource: toPromptSourceRef(handler.prompt),
      slashCommands: handler.slashCommands,
    });

    const { result: turnResult, includedPreamble } =
      await runPipelinePromptTurn(ctx, {
        stepName: step.name,
        conversation: ctx.options.pipeline.conversation,
        model: handler.model,
        permissions: handler.permissions,
        timeoutSeconds: handler.timeoutSeconds,
        slashCommands: handler.slashCommands,
        prompt: handler.prompt,
        triggerCommandXml,
      });

    if (!turnResult.ok) {
      const interrupted = turnResult.kind === "interrupted" || isCancelled(ctx);

      ctx.lifecycle.finishOutcomeHandler({
        handlerAction: "prompt",
        result: turnResult,
        includedPreamble,
        humanWaitMs: turnResult.humanWaitMs,
        activeExecutionMs: turnResult.activeExecutionMs,
      });

      if (interrupted) {
        return {
          ok: false,
          interrupted: true,
          handlerAction: "prompt",
          failure: buildInterruptedResult(ctx, step.name),
        };
      }

      return {
        ok: false,
        interrupted: false,
        handlerAction: "prompt",
        failure: {
          ok: false,
          kind: "outcome-handler-failed",
          stepName: step.name,
          branch,
          handlerAction: "prompt",
          failure: turnResult,
          message: ctx.redactor.redact(
            `Prompt Outcome Handler on step ${JSON.stringify(step.name)} (${branch}) failed: ${turnResult.message}`
          ),
          issueContext: ctx.issueContext,
          sharedConversationId: ctx.sharedConversationId,
          completedSteps: ctx.completedSteps,
          runContext: ctx.runContext,
        },
      };
    }

    ctx.lifecycle.finishOutcomeHandler({
      handlerAction: "prompt",
      result: turnResult,
      includedPreamble,
      humanWaitMs: turnResult.humanWaitMs,
      activeExecutionMs: turnResult.activeExecutionMs,
      nextAction: handler.then,
    });

    return {
      ok: true,
      nextAction: handler.then,
      triggerCommandDeliveredToShared:
        ctx.options.pipeline.conversation === "shared",
    };
  }

  return {
    ok: true,
    nextAction: handler,
    triggerCommandDeliveredToShared: false,
  };
};

const executeCommandStepVisit = async (
  ctx: PipelineExecutionContext,
  step: CommandStep
): Promise<CommandStepVisitResolution> => {
  const visit = nextStepVisit(ctx, step.name);
  const retryBudget = getRetryBudgetFromOnFail(step.onFail);
  const maxRetries = retryBudget ?? 0;
  const maxAttempts = maxRetries + 1;

  ctx.lifecycle.startCommandStep({
    stepName: step.name,
    visit,
    maxRetries,
  });

  const rawCommand = substituteIssueNumberTemplate(
    step.command,
    ctx.options.issueNumber
  );

  const redactedCommand = ctx.redactor.redact(rawCommand);

  let retriesUsed = 0;

  while (true) {
    if (isCancelled(ctx)) {
      ctx.lifecycle.finishCommandStep({
        status: "interrupted",
        transition: { action: "interrupted" },
      });

      return {
        kind: "failure",
        failure: buildInterruptedResult(ctx, step.name),
      };
    }

    const attempts = retriesUsed + 1;

    ctx.lifecycle.startCommandAttempt({
      attempt: attempts,
      maxAttempts,
      command: redactedCommand,
    });

    // oxlint-disable-next-line no-await-in-loop -- Command step retries execute sequentially within a visit.
    const commandResult = await runPipelineShellCommand(
      ctx,
      rawCommand,
      step.timeoutSeconds
    );

    ctx.lifecycle.finishCommandAttempt({
      result: commandResult,
    });

    if (commandResult.status === "interrupted" || isCancelled(ctx)) {
      ctx.lifecycle.finishCommandStep({
        status: "interrupted",
        transition: { action: "interrupted" },
      });

      return {
        kind: "failure",
        failure: buildInterruptedResult(ctx, step.name),
      };
    }

    if (
      !commandResult.ok &&
      retryBudget !== null &&
      retriesUsed >= retryBudget
    ) {
      ctx.lifecycle.finishCommandStep({
        status: "failed",
        transition: { action: "retry-exhausted", maxRetries: retryBudget },
      });

      return {
        kind: "failure",
        failure: {
          ok: false,
          kind: "retry-exhausted",
          stepName: step.name,
          attempts,
          maxRetries: retryBudget,
          commandResult,
          message: ctx.redactor.redact(
            `Step ${JSON.stringify(step.name)} failed after ${attempts} attempt(s) (maxRetries=${retryBudget}): ${formatCommandFailureSummary(commandResult)}.`
          ),
          issueContext: ctx.issueContext,
          sharedConversationId: ctx.sharedConversationId,
          completedSteps: ctx.completedSteps,
          runContext: ctx.runContext,
        },
      };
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
      ctx.lifecycle.finishCommandStep({
        status: resolved.interrupted ? "interrupted" : "failed",
        transition: resolved.interrupted
          ? { action: "interrupted" }
          : {
              action: "outcome-handler-failed",
              branch,
              handlerAction: resolved.handlerAction,
            },
      });

      return { kind: "failure", failure: resolved.failure };
    }

    const { nextAction, triggerCommandDeliveredToShared } = resolved;

    if (nextAction.action === "retry") {
      retriesUsed += 1;
      continue;
    }

    const markTriggerCommandDeliveredInShared =
      triggerCommandDeliveredToShared &&
      (nextAction.action === "continue" || nextAction.action === "jump");

    commitCommandStepVisitToRunContext(
      ctx,
      step,
      visit,
      attempts,
      commandResult,
      markTriggerCommandDeliveredInShared
    );

    const completed: CompletedCommandStepResult = {
      stepName: step.name,
      type: "command",
      attempts,
      result: commandResult,
    };

    if (nextAction.action === "continue") {
      ctx.lifecycle.finishCommandStep({
        status: "succeeded",
        transition: { action: "continue", branch },
      });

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
      ctx.lifecycle.finishCommandStep({
        status: "succeeded",
        transition: { action: "stop", outcome: "success", branch },
      });

      return { kind: "stop-success", completed };
    }

    ctx.lifecycle.finishCommandStep({
      status: "failed",
      transition: { action: "stop", outcome: "fail", branch },
    });

    return {
      kind: "failure",
      failure: {
        ok: false,
        kind: "command-step-stopped",
        stepName: step.name,
        branch,
        attempts,
        commandResult,
        message: ctx.redactor.redact(
          `Step ${JSON.stringify(step.name)} stopped the Pipeline with outcome "fail" (${branch}): ${formatCommandFailureSummary(commandResult)}.`
        ),
        issueContext: ctx.issueContext,
        sharedConversationId: ctx.sharedConversationId,
        completedSteps: ctx.completedSteps,
        runContext: ctx.runContext,
      },
    };
  }
};

interface ResolvedInitialPipelineExecution {
  startIndex: number;
  sharedConversationId: string | null;
  sharedDeliveredCursor: number;
  stepVisitCounts: Map<string, number>;
  runContext: RunContextEntry[];
  resumeSummarizationOnly: ResumeSummarizationOnlyState | null;
}

const resolveInitialPipelineExecution = (
  options: RunPipelineOptions,
  stepIndexByName: ReadonlyMap<string, number>
): ResolvedInitialPipelineExecution => {
  const { initialState } = options;

  if (initialState === undefined) {
    return {
      startIndex: 0,
      sharedConversationId: null,
      sharedDeliveredCursor: 0,
      stepVisitCounts: new Map<string, number>(),
      runContext: [],
      resumeSummarizationOnly: null,
    };
  }

  const startIndex = stepIndexByName.get(initialState.startStepName);

  if (startIndex === undefined) {
    throw new Error(
      `Resume start step ${JSON.stringify(initialState.startStepName)} does not exist in pipeline.`
    );
  }

  const isShared = options.pipeline.conversation === "shared";

  return {
    startIndex,
    sharedConversationId: isShared ? initialState.sharedConversationId : null,
    sharedDeliveredCursor: isShared ? initialState.sharedDeliveredCursor : 0,
    stepVisitCounts: new Map<string, number>(initialState.stepVisitCounts),
    runContext: [...initialState.runContext],
    resumeSummarizationOnly: initialState.resumeSummarizationOnly ?? null,
  };
};

export const runPipeline = async (
  options: RunPipelineOptions
): Promise<RunPipelineResult> => {
  assertPositiveIntegerIssueNumber(options.issueNumber);

  const redactor =
    options.redactor ?? createFallbackSecretRedactor(options.auth, options.env);

  const lifecycle = options.lifecycle ?? createNoopRunLifecycleObserver();

  const { issueContext: preloadedIssueContext } = options;
  let issueContext: GitHubIssueContext;

  if (preloadedIssueContext === undefined) {
    const fetchContext = options.fetchIssueContext ?? fetchGitHubIssueContext;

    const issueContextResult = await fetchContext({
      repo: options.repo,
      issueNumber: options.issueNumber,
      auth: options.auth,
      env: options.env,
    });

    if (!issueContextResult.ok) {
      return {
        ok: false,
        kind: "issue-fetch-failed",
        message: redactor.redact(issueContextResult.message),
        failure: issueContextResult,
        completedSteps: [],
        runContext: [],
      };
    }

    issueContext = issueContextResult.context;
  } else {
    issueContext = preloadedIssueContext;
  }

  const stepIndexByName = new Map<string, number>();

  for (const [index, step] of options.pipeline.steps.entries()) {
    stepIndexByName.set(step.name, index);
  }

  const agyTransport = options.agyTransport ?? createAgyTurnTransport();
  const initial = resolveInitialPipelineExecution(options, stepIndexByName);

  const ctx: PipelineExecutionContext = {
    options,
    agyTransport,
    redactor,
    lifecycle,
    issueContext,
    issuePreamble: formatGitHubIssuePreamble(issueContext),
    sharedConversationId: initial.sharedConversationId,
    jumpCounts: new Map<string, number>(),
    stepVisitCounts: initial.stepVisitCounts,
    runContext: initial.runContext,
    sharedDeliveredCursor: initial.sharedDeliveredCursor,
    resumeSummarizationOnly: initial.resumeSummarizationOnly,
    completedSteps: [],
  };

  if (ctx.sharedConversationId !== null) {
    ctx.lifecycle.recordSharedConversation(ctx.sharedConversationId);
  }

  let currentIndex = initial.startIndex;

  while (currentIndex < options.pipeline.steps.length) {
    if (isCancelled(ctx)) {
      return buildInterruptedResult(ctx, null);
    }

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

    if (visitResult.kind === "stop-success") {
      ctx.completedSteps.push(visitResult.completed);

      return buildSuccessResult(ctx);
    }

    if (visitResult.kind === "continue") {
      ctx.completedSteps.push(visitResult.completed);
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
      ctx.completedSteps.push(visitResult.completed);

      ctx.lifecycle.finishCommandStep({
        status: "failed",
        transition: {
          action: "jump-limit-exceeded",
          target: visitResult.target,
          maxJumps: visitResult.maxJumps,
          branch: visitResult.branch,
        },
      });

      return {
        ok: false,
        kind: "jump-limit-exceeded",
        stepName: step.name,
        branch: visitResult.branch,
        target: visitResult.target,
        maxJumps: visitResult.maxJumps,
        message: ctx.redactor.redact(
          `Jump from step ${JSON.stringify(step.name)} (${visitResult.branch}) to ${JSON.stringify(visitResult.target)} exceeded maxJumps (${visitResult.maxJumps}).`
        ),
        issueContext: ctx.issueContext,
        sharedConversationId: ctx.sharedConversationId,
        completedSteps: ctx.completedSteps,
        runContext: ctx.runContext,
      };
    }

    const targetIndex = stepIndexByName.get(visitResult.target);

    if (targetIndex === undefined) {
      ctx.completedSteps.push(visitResult.completed);

      ctx.lifecycle.finishCommandStep({
        status: "failed",
        transition: {
          action: "invalid-jump-target",
          target: visitResult.target,
          branch: visitResult.branch,
        },
      });

      return {
        ok: false,
        kind: "invalid-jump-target",
        stepName: step.name,
        branch: visitResult.branch,
        target: visitResult.target,
        message: ctx.redactor.redact(
          `Jump target ${JSON.stringify(visitResult.target)} from step ${JSON.stringify(step.name)} (${visitResult.branch}) does not exist in the Pipeline.`
        ),
        issueContext: ctx.issueContext,
        sharedConversationId: ctx.sharedConversationId,
        completedSteps: ctx.completedSteps,
        runContext: ctx.runContext,
      };
    }

    ctx.completedSteps.push(visitResult.completed);

    ctx.lifecycle.finishCommandStep({
      status: "succeeded",
      transition: {
        action: "jump",
        target: visitResult.target,
        maxJumps: visitResult.maxJumps,
        branch: visitResult.branch,
      },
    });

    ctx.jumpCounts.set(edgeKey, usedJumps + 1);
    currentIndex = targetIndex;
  }

  return buildSuccessResult(ctx);
};
