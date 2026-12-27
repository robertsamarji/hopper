import { promptAgentQuestions } from "./agent-question-prompt.ts";
import type {
  PromptAgentQuestionsOptions,
  PromptAgentQuestionsResult,
} from "./agent-question-prompt.ts";
import { runAgyAcpTurn } from "./agy-acp.ts";
import type {
  AgyAcpAgentQuestionDecision,
  AgyAcpAgentQuestionRequest,
  AgyAcpProcessSpawner,
  AgyAcpTurnFailure,
  AgyAcpTurnResult,
  AgyAcpTurnSuccess,
  RunAgyAcpTurnOptions,
} from "./agy-acp.ts";
import { runAgySummarizationTurn } from "./agy-runner.ts";
import type {
  AgyPromptProcessRunner,
  AgyPromptTurnFailure,
  AgyPromptTurnResult,
  AgyPromptTurnSuccess,
} from "./agy-runner.ts";
import type {
  AskQuestionAnswerInput,
  ParsedAskQuestion,
} from "./ask-question.ts";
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
import type { PauseableTimerClock } from "./pauseable-timer.ts";
import { isAnySignalAborted } from "./process-group.ts";
import { createFallbackSecretRedactor } from "./redaction.ts";
import type { SecretRedactor } from "./redaction.ts";
import {
  assemblePromptStdinPayload,
  createCommandRunContextEntry,
  createPromptRunContextEntry,
} from "./run-context.ts";
import type { RunContextEntry } from "./run-context.ts";
import { truncateTail } from "./run-store.ts";
import type { RunAgentQuestionRound } from "./run-store.ts";
import {
  assertPositiveIntegerIssueNumber,
  resolvePromptText,
  substituteIssueNumberTemplate,
} from "./template.ts";

export type GitHubIssueContextFetcher = (
  options: FetchGitHubIssueContextOptions
) => Promise<FetchGitHubIssueContextResult>;

export type AgyAcpTurnRunner = (
  options: RunAgyAcpTurnOptions
) => Promise<AgyAcpTurnResult>;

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

export type PipelineAgentQuestionTarget =
  | { kind: "prompt-step" }
  | {
      kind: "outcome-handler";
      attempt: number;
      maxAttempts: number;
      branch: OutcomeHandlerBranch;
    };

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
      failure: AgyPromptTurnFailure;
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

export type PipelineEvent =
  | {
      type: "step-started";
      at: string;
      sequence: number;
      stepName: string;
      visit: number;
      stepType: "prompt";
      model: string;
      permissions: PromptPermissions;
      promptSource: PipelinePromptSourceRef;
    }
  | {
      type: "step-started";
      at: string;
      sequence: number;
      stepName: string;
      visit: number;
      stepType: "command";
      maxRetries: number;
    }
  | {
      type: "shared-conversation-established";
      at: string;
      conversationId: string;
    }
  | {
      type: "prompt-session-established";
      at: string;
      sequence: number;
      stepName: string;
      visit: number;
      target: PipelineAgentQuestionTarget;
      conversationId: string;
    }
  | {
      type: "agent-question-asked";
      at: string;
      sequence: number;
      stepName: string;
      visit: number;
      target: PipelineAgentQuestionTarget;
      attended: boolean;
      round: Extract<RunAgentQuestionRound, { outcome: "waiting" }>;
    }
  | {
      type: "agent-question-resolved";
      at: string;
      sequence: number;
      stepName: string;
      visit: number;
      target: PipelineAgentQuestionTarget;
      round: Exclude<RunAgentQuestionRound, { outcome: "waiting" }>;
    }
  | {
      type: "prompt-summarization-started";
      at: string;
      sequence: number;
      stepName: string;
      visit: number;
      model: string;
      mainTurn: PipelinePromptMainTurn;
    }
  | {
      type: "command-attempt-started";
      at: string;
      sequence: number;
      stepName: string;
      visit: number;
      attempt: number;
      maxAttempts: number;
      command: string;
    }
  | {
      type: "command-attempt-finished";
      at: string;
      sequence: number;
      stepName: string;
      visit: number;
      attempt: number;
      result: CommandExecutionResult;
      durationMs: number;
    }
  | {
      type: "outcome-handler-started";
      at: string;
      sequence: number;
      stepName: string;
      visit: number;
      attempt: number;
      branch: OutcomeHandlerBranch;
      handlerAction: "command";
      command: string;
    }
  | {
      type: "outcome-handler-started";
      at: string;
      sequence: number;
      stepName: string;
      visit: number;
      attempt: number;
      branch: OutcomeHandlerBranch;
      handlerAction: "prompt";
      model: string;
      permissions: PromptPermissions;
      promptSource: PipelinePromptSourceRef;
    }
  | {
      type: "outcome-handler-finished";
      at: string;
      sequence: number;
      stepName: string;
      visit: number;
      attempt: number;
      branch: OutcomeHandlerBranch;
      handlerAction: "command";
      result: CommandExecutionResult;
      durationMs: number;
      nextAction?: OnSuccessThen | OnFailThen;
    }
  | {
      type: "outcome-handler-finished";
      at: string;
      sequence: number;
      stepName: string;
      visit: number;
      attempt: number;
      branch: OutcomeHandlerBranch;
      handlerAction: "prompt";
      result: AgyPromptTurnResult;
      includedPreamble: boolean;
      durationMs: number;
      humanWaitMs: number;
      activeExecutionMs: number;
      nextAction?: OnSuccessThen | OnFailThen;
    }
  | {
      type: "step-finished";
      at: string;
      sequence: number;
      stepName: string;
      visit: number;
      stepType: "prompt";
      status: PipelineStepStatus;
      durationMs: number;
      humanWaitMs: number;
      activeExecutionMs: number;
      includedPreamble: boolean;
      mainTurn: PipelinePromptMainTurn | null;
      failure: AgyPromptTurnFailure | null;
      summarization: PipelinePromptSummarizationResult | null;
    }
  | {
      type: "step-finished";
      at: string;
      sequence: number;
      stepName: string;
      visit: number;
      stepType: "command";
      status: PipelineStepStatus;
      durationMs: number;
      attempts: number;
      transition: PipelineCommandStepTransition;
    };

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

export interface RunPipelineOptions {
  pipeline: Pipeline;
  issueNumber: number;
  repo: GitHubOriginRepo;
  auth: ResolvedGitHubAuth;
  projectRoot: string;
  promptSnapshot: ReadonlyMap<string, string>;
  issueContext?: GitHubIssueContext;
  redactor?: SecretRedactor;
  signal?: AbortSignal;
  forceKillSignal?: AbortSignal;
  cancelGracePeriodMs?: number;
  env?: NodeJS.ProcessEnv;
  fetch?: GitHubFetch;
  runGhProcess?: GhGraphqlProcessRunner;
  fetchIssueContext?: GitHubIssueContextFetcher;
  runAgyProcess?: AgyPromptProcessRunner;
  runAgyAcpTurn?: AgyAcpTurnRunner;
  spawnAcpProcess?: AgyAcpProcessSpawner;
  clock?: PauseableTimerClock;
  agentQuestionPolicy?: AgentQuestionPolicy;
  runCommandProcess?: ShellCommandProcessRunner;
  onAgyStderr?: (stderr: string, context: { stepName: string }) => void;
  onNonAskQuestionDeclined?: (
    warning: string,
    context: { stepName: string }
  ) => void;
  onEvent?: (event: PipelineEvent) => void;
  now?: () => Date;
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
      failure: AgyPromptTurnFailure;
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
      failure: AgyPromptTurnFailure;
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
      failure: AgyPromptTurnFailure;
      message: string;
      issueContext: GitHubIssueContext;
      sharedConversationId: string | null;
      completedSteps: CompletedStepResult[];
      runContext: RunContextEntry[];
    };

export type RunPipelineResult = RunPipelineSuccess | RunPipelineFailure;

interface PipelineExecutionContext {
  options: RunPipelineOptions;
  redactor: SecretRedactor;
  now: () => Date;
  issueContext: GitHubIssueContext;
  issuePreamble: string;
  sharedConversationId: string | null;
  sequenceCounter: number;
  jumpCounts: Map<string, number>;
  stepVisitCounts: Map<string, number>;
  runContext: RunContextEntry[];
  sharedDeliveredCursor: number;
  completedSteps: CompletedStepResult[];
}

interface PipelinePromptTurnInput {
  sequence: number;
  stepName: string;
  visit: number;
  target: PipelineAgentQuestionTarget;
  model: string;
  permissions: PromptPermissions;
  timeoutSeconds: number;
  prompt: PromptSource;
  triggerCommandXml?: string;
}

interface PipelinePromptTurnExecutionResult {
  result: AgyPromptTurnResult;
  includedPreamble: boolean;
  resolvedRounds: RunAgentQuestionRound[];
  humanWaitMs: number;
  activeExecutionMs: number;
}

type CommandStepVisitResolution =
  | { kind: "continue"; completed: CompletedCommandStepResult }
  | { kind: "stop-success"; completed: CompletedCommandStepResult }
  | {
      kind: "jump";
      sequence: number;
      visit: number;
      startedAtMs: number;
      attempts: number;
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

const defaultNow = (): Date => new Date();

const toPromptSourceRef = (prompt: PromptSource): PipelinePromptSourceRef =>
  prompt.source === "file"
    ? { source: "file", path: prompt.path }
    : { source: "inline" };

const toPromptMainTurn = (
  result: AgyPromptTurnSuccess,
  humanWaitMs: number,
  activeExecutionMs: number
): PipelinePromptMainTurn => ({
  conversationId: result.conversationId,
  response: result.response,
  stderr: result.stderr,
  humanWaitMs,
  activeExecutionMs,
});

const mapAcpFailureToPromptTurnFailure = (
  failure: AgyAcpTurnFailure
): AgyPromptTurnFailure => ({
  ok: false,
  kind: failure.kind,
  message: failure.message,
  exitCode: failure.exitCode,
  status: failure.status,
  finishedReason: failure.finishedReason,
  agyError: failure.agyError,
  deniedActions: failure.deniedActions,
  stdout: failure.stdout ?? "",
  stderr: failure.stderr ?? "",
});

const mapAcpSuccessToPromptTurnSuccess = (
  success: AgyAcpTurnSuccess
): AgyPromptTurnSuccess => ({
  ok: true,
  conversationId: success.conversationId,
  response: success.response,
  stderr: success.stderr,
});

const buildRedactedQuestionBase = (
  question: ParsedAskQuestion,
  redactor: SecretRedactor
) => ({
  prompt: redactor.redact(question.prompt),
  selectionMode: question.selectionMode,
  options: question.options.map((option) => redactor.redact(option.title)),
  allowOther: question.otherKey !== null,
});

const buildRedactedUnansweredQuestionItems = (
  questions: readonly ParsedAskQuestion[],
  redactor: SecretRedactor
) =>
  questions.map((question) => ({
    ...buildRedactedQuestionBase(question, redactor),
    answer: { status: "unanswered" as const },
  }));

const buildRedactedSkippedQuestionItems = (
  questions: readonly ParsedAskQuestion[],
  redactor: SecretRedactor
) =>
  questions.map((question) => ({
    ...buildRedactedQuestionBase(question, redactor),
    answer: { status: "skipped" as const },
  }));

const buildRedactedResolvedQuestionItems = (
  questions: readonly ParsedAskQuestion[],
  answers: readonly AskQuestionAnswerInput[],
  redactor: SecretRedactor
) => {
  const answerByIndex = new Map<number, AskQuestionAnswerInput>();

  for (const answer of answers) {
    answerByIndex.set(answer.question.index, answer);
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

    const titleByConst = new Map(
      question.options.map((option) => [option.constValue, option.title])
    );

    const selectedOptions = recorded.selectedConstValues.map((constValue) =>
      redactor.redact(titleByConst.get(constValue) ?? constValue)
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
  questions: readonly ParsedAskQuestion[];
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

const elapsedMsSince = (
  ctx: PipelineExecutionContext,
  startMs: number
): number => Math.max(0, ctx.now().getTime() - startMs);

const emitEvent = (
  ctx: PipelineExecutionContext,
  event: PipelineEvent
): void => {
  ctx.options.onEvent?.(event);
};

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

const buildAgyExecutionOptions = (
  ctx: PipelineExecutionContext,
  stepName: string
) => ({
  cwd: ctx.options.projectRoot,
  auth: ctx.options.auth,
  env: ctx.options.env,
  signal: ctx.options.signal,
  forceKillSignal: ctx.options.forceKillSignal,
  cancelGracePeriodMs: ctx.options.cancelGracePeriodMs,
  redactor: ctx.redactor,
  runProcess: ctx.options.runAgyProcess,
  onStderr:
    ctx.options.onAgyStderr === undefined
      ? undefined
      : (stderr: string) => {
          ctx.options.onAgyStderr?.(stderr, { stepName });
        },
});

const nextStepSequence = (ctx: PipelineExecutionContext): number => {
  ctx.sequenceCounter += 1;

  return ctx.sequenceCounter;
};

const nextStepVisit = (
  ctx: PipelineExecutionContext,
  stepName: string
): number => {
  const visit = (ctx.stepVisitCounts.get(stepName) ?? 0) + 1;
  ctx.stepVisitCounts.set(stepName, visit);

  return visit;
};

const selectRunContextEntriesForPromptTurn = (
  ctx: PipelineExecutionContext
): readonly RunContextEntry[] => {
  if (ctx.options.pipeline.conversation === "shared") {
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
    cwd: ctx.options.projectRoot,
    auth: ctx.options.auth,
    timeoutSeconds,
    env: ctx.options.env,
    signal: ctx.options.signal,
    forceKillSignal: ctx.options.forceKillSignal,
    cancelGracePeriodMs: ctx.options.cancelGracePeriodMs,
    redactor: ctx.redactor,
    runProcess: ctx.options.runCommandProcess,
  });

const emitPromptSessionEstablished = (
  ctx: PipelineExecutionContext,
  input: PipelinePromptTurnInput,
  isShared: boolean,
  establishedSessionId: string
): void => {
  if (isShared && ctx.sharedConversationId === null) {
    ctx.sharedConversationId = establishedSessionId;
    emitEvent(ctx, {
      type: "shared-conversation-established",
      at: ctx.now().toISOString(),
      conversationId: establishedSessionId,
    });
  }

  emitEvent(ctx, {
    type: "prompt-session-established",
    at: ctx.now().toISOString(),
    sequence: input.sequence,
    stepName: input.stepName,
    visit: input.visit,
    target: input.target,
    conversationId: establishedSessionId,
  });
};

const createAskQuestionHandler = (params: {
  ctx: PipelineExecutionContext;
  input: PipelinePromptTurnInput;
  policy: AgentQuestionPolicy;
  resolvedRounds: RunAgentQuestionRound[];
}) => {
  const { ctx, input, policy, resolvedRounds } = params;

  const emitResolvedRound = (
    resolvedAt: string,
    round: Exclude<RunAgentQuestionRound, { outcome: "waiting" }>
  ): void => {
    emitEvent(ctx, {
      type: "agent-question-resolved",
      at: resolvedAt,
      sequence: input.sequence,
      stepName: input.stepName,
      visit: input.visit,
      target: input.target,
      round,
    });
  };

  return async (
    request: AgyAcpAgentQuestionRequest
  ): Promise<AgyAcpAgentQuestionDecision> => {
    const askedAtDate = ctx.now();
    const askedAt = askedAtDate.toISOString();
    const askedAtMs = askedAtDate.getTime();
    const redactedContext = ctx.redactor.redact(request.precedingContext);

    const precedingContext =
      redactedContext.length > 0 ? truncateTail(redactedContext) : null;

    const unansweredQuestions = buildRedactedUnansweredQuestionItems(
      request.questions,
      ctx.redactor
    );

    emitEvent(ctx, {
      type: "agent-question-asked",
      at: askedAt,
      sequence: input.sequence,
      stepName: input.stepName,
      visit: input.visit,
      target: input.target,
      attended: policy.mode === "attended",
      round: {
        round: request.round,
        askedAt,
        precedingContext,
        outcome: "waiting",
        questions: unansweredQuestions,
      },
    });

    if (policy.mode === "unattended") {
      const resolvedAt = ctx.now().toISOString();

      emitResolvedRound(resolvedAt, {
        round: request.round,
        askedAt,
        resolvedAt,
        precedingContext,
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
      signal: ctx.options.signal,
      redactor: ctx.redactor,
    });

    const resolvedDate = ctx.now();
    const resolvedAt = resolvedDate.toISOString();
    const waitMs = Math.max(0, resolvedDate.getTime() - askedAtMs);

    if (promptOutcome.status === "cancelled") {
      if (
        promptOutcome.reason === "ctrl-c" &&
        ctx.options.signal?.aborted !== true
      ) {
        policy.onRawCtrlC?.();
      }

      emitResolvedRound(resolvedAt, {
        round: request.round,
        askedAt,
        resolvedAt,
        waitMs,
        precedingContext,
        outcome: "interrupted",
        questions: unansweredQuestions,
      });

      return { kind: "cancel" };
    }

    const resolvedRound: Exclude<
      RunAgentQuestionRound,
      { outcome: "waiting" }
    > =
      promptOutcome.wireResponse.action === "decline"
        ? {
            round: request.round,
            askedAt,
            resolvedAt,
            waitMs,
            precedingContext,
            outcome: "declined",
            questions: buildRedactedSkippedQuestionItems(
              request.questions,
              ctx.redactor
            ),
          }
        : {
            round: request.round,
            askedAt,
            resolvedAt,
            waitMs,
            precedingContext,
            outcome: "answered",
            questions: buildRedactedResolvedQuestionItems(
              request.questions,
              promptOutcome.answers,
              ctx.redactor
            ),
          };

    resolvedRounds.push(resolvedRound);
    emitResolvedRound(resolvedAt, resolvedRound);

    return { kind: "respond", response: promptOutcome.wireResponse };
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

  const isShared = ctx.options.pipeline.conversation === "shared";
  const includePreamble = !isShared || ctx.sharedConversationId === null;

  const conversationId =
    isShared && ctx.sharedConversationId !== null
      ? ctx.sharedConversationId
      : undefined;

  const assembledPrompt = assemblePromptStdinPayload({
    issuePreamble: includePreamble ? ctx.issuePreamble : undefined,
    runContextEntries: selectRunContextEntriesForPromptTurn(ctx),
    triggerCommandXml: input.triggerCommandXml,
    promptText,
  });

  const acpTurnRunner = ctx.options.runAgyAcpTurn ?? runAgyAcpTurn;

  const policy: AgentQuestionPolicy = ctx.options.agentQuestionPolicy ?? {
    mode: "unattended",
    context: "non-tty",
  };

  const resolvedRounds: RunAgentQuestionRound[] = [];
  let sessionEstablishedEmitted = false;

  const acpResult = await acpTurnRunner({
    model: input.model,
    permissions: input.permissions,
    timeoutSeconds: input.timeoutSeconds,
    promptText: assembledPrompt,
    conversationId,
    cwd: ctx.options.projectRoot,
    auth: ctx.options.auth,
    env: ctx.options.env,
    signal: ctx.options.signal,
    forceKillSignal: ctx.options.forceKillSignal,
    cancelGracePeriodMs: ctx.options.cancelGracePeriodMs,
    clock: ctx.options.clock,
    redactor: ctx.redactor,
    spawnAcpProcess: ctx.options.spawnAcpProcess,
    onSessionEstablished: (establishedSessionId) => {
      sessionEstablishedEmitted = true;
      emitPromptSessionEstablished(ctx, input, isShared, establishedSessionId);
    },
    onAskQuestion: createAskQuestionHandler({
      ctx,
      input,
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

  if (acpResult.ok) {
    if (!sessionEstablishedEmitted) {
      emitPromptSessionEstablished(
        ctx,
        input,
        isShared,
        acpResult.conversationId
      );
    }

    if (isShared) {
      ctx.sharedDeliveredCursor = ctx.runContext.length;
    }

    return {
      result: mapAcpSuccessToPromptTurnSuccess(acpResult),
      includedPreamble: includePreamble,
      resolvedRounds,
      humanWaitMs: acpResult.humanWaitMs,
      activeExecutionMs: acpResult.activeExecutionMs,
    };
  }

  return {
    result: mapAcpFailureToPromptTurnFailure(acpResult),
    includedPreamble: includePreamble,
    resolvedRounds,
    humanWaitMs: acpResult.humanWaitMs,
    activeExecutionMs: acpResult.activeExecutionMs,
  };
};

const emitPromptStepFinished = (
  ctx: PipelineExecutionContext,
  details: {
    sequence: number;
    stepName: string;
    visit: number;
    startedAtMs: number;
    humanWaitMs: number;
    activeExecutionMs: number;
    status: PipelineStepStatus;
    includedPreamble: boolean;
    mainTurn: PipelinePromptMainTurn | null;
    failure: AgyPromptTurnFailure | null;
    summarization: PipelinePromptSummarizationResult | null;
  }
): void => {
  emitEvent(ctx, {
    type: "step-finished",
    at: ctx.now().toISOString(),
    sequence: details.sequence,
    stepName: details.stepName,
    visit: details.visit,
    stepType: "prompt",
    status: details.status,
    durationMs: elapsedMsSince(ctx, details.startedAtMs),
    humanWaitMs: details.humanWaitMs,
    activeExecutionMs: details.activeExecutionMs,
    includedPreamble: details.includedPreamble,
    mainTurn: details.mainTurn,
    failure: details.failure,
    summarization: details.summarization,
  });
};

const executePromptStep = async (
  ctx: PipelineExecutionContext,
  step: IsolatedPromptStep | SharedPromptStep
): Promise<RunPipelineFailure | null> => {
  const sequence = nextStepSequence(ctx);
  const visit = nextStepVisit(ctx, step.name);
  const startedAt = ctx.now();
  const startedAtMs = startedAt.getTime();

  emitEvent(ctx, {
    type: "step-started",
    at: startedAt.toISOString(),
    sequence,
    stepName: step.name,
    visit,
    stepType: "prompt",
    model: step.model,
    permissions: step.permissions,
    promptSource: toPromptSourceRef(step.prompt),
  });

  const {
    result: turnResult,
    includedPreamble,
    resolvedRounds,
    humanWaitMs,
    activeExecutionMs,
  } = await runPipelinePromptTurn(ctx, {
    sequence,
    stepName: step.name,
    visit,
    target: { kind: "prompt-step" },
    model: step.model,
    permissions: step.permissions,
    timeoutSeconds: step.timeoutSeconds,
    prompt: step.prompt,
  });

  if (!turnResult.ok) {
    const status: PipelineStepStatus =
      turnResult.kind === "interrupted" || isCancelled(ctx)
        ? "interrupted"
        : "failed";

    emitPromptStepFinished(ctx, {
      sequence,
      stepName: step.name,
      visit,
      startedAtMs,
      humanWaitMs,
      activeExecutionMs,
      status,
      includedPreamble,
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

  const mainTurn = toPromptMainTurn(turnResult, humanWaitMs, activeExecutionMs);
  let summary: string | undefined;
  let summarizationResult: PipelinePromptSummarizationResult | null = null;

  if ("addToContext" in step && step.addToContext.mode === "summarize") {
    if (isCancelled(ctx)) {
      emitPromptStepFinished(ctx, {
        sequence,
        stepName: step.name,
        visit,
        startedAtMs,
        humanWaitMs,
        activeExecutionMs,
        status: "interrupted",
        includedPreamble,
        mainTurn,
        failure: null,
        summarization: null,
      });

      return buildInterruptedResult(ctx, step.name);
    }

    emitEvent(ctx, {
      type: "prompt-summarization-started",
      at: ctx.now().toISOString(),
      sequence,
      stepName: step.name,
      visit,
      model: step.addToContext.model,
      mainTurn,
    });

    const summaryResult = await runAgySummarizationTurn({
      conversationId: turnResult.conversationId,
      model: step.addToContext.model,
      timeoutSeconds: step.addToContext.timeoutSeconds,
      ...buildAgyExecutionOptions(ctx, step.name),
    });

    if (!summaryResult.ok) {
      const status: PipelineStepStatus =
        summaryResult.kind === "interrupted" || isCancelled(ctx)
          ? "interrupted"
          : "failed";

      summarizationResult = {
        status,
        model: step.addToContext.model,
        failure: summaryResult,
      };

      emitPromptStepFinished(ctx, {
        sequence,
        stepName: step.name,
        visit,
        startedAtMs,
        humanWaitMs,
        activeExecutionMs,
        status,
        includedPreamble,
        mainTurn,
        failure: null,
        summarization: summarizationResult,
      });

      if (status === "interrupted") {
        return buildInterruptedResult(ctx, step.name);
      }

      return {
        ok: false,
        kind: "prompt-summarization-failed",
        stepName: step.name,
        conversationId: turnResult.conversationId,
        mainTurn,
        message: ctx.redactor.redact(
          `Summarization for step ${JSON.stringify(step.name)} failed: ${summaryResult.message}`
        ),
        failure: summaryResult,
        issueContext: ctx.issueContext,
        sharedConversationId: ctx.sharedConversationId,
        completedSteps: ctx.completedSteps,
        runContext: ctx.runContext,
      };
    }

    summary = summaryResult.response;
    summarizationResult = {
      status: "succeeded",
      model: step.addToContext.model,
      summary,
      stderr: summaryResult.stderr,
      durationSeconds: summaryResult.durationSeconds ?? null,
      numTurns: summaryResult.numTurns ?? null,
    };

    ctx.runContext.push(
      createPromptRunContextEntry({
        stepName: step.name,
        visit,
        summary,
        agentQuestions: resolvedRounds,
        redactor: ctx.redactor,
      })
    );
  }

  const completedStep: CompletedPromptStepResult = {
    stepName: step.name,
    type: "prompt",
    conversationId: turnResult.conversationId,
    response: turnResult.response,
    stderr: turnResult.stderr,
    includedPreamble,
  };

  if (summary !== undefined) {
    completedStep.summary = summary;
  }

  ctx.completedSteps.push(completedStep);

  emitPromptStepFinished(ctx, {
    sequence,
    stepName: step.name,
    visit,
    startedAtMs,
    humanWaitMs,
    activeExecutionMs,
    status: "succeeded",
    includedPreamble,
    mainTurn,
    failure: null,
    summarization: summarizationResult,
  });

  return null;
};

const resolveOutcomeHandler = async (
  ctx: PipelineExecutionContext,
  step: CommandStep,
  sequence: number,
  visit: number,
  attempt: number,
  maxAttempts: number,
  branch: OutcomeHandlerBranch,
  handler: OnSuccessHandler | OnFailHandler,
  commandResult: CommandExecutionResult
): Promise<ResolvedOutcomeAction> => {
  if (handler.action === "command") {
    const rawCommand = substituteIssueNumberTemplate(
      handler.command,
      ctx.options.issueNumber
    );

    const handlerStartedAt = ctx.now();
    const handlerStartedAtMs = handlerStartedAt.getTime();

    emitEvent(ctx, {
      type: "outcome-handler-started",
      at: handlerStartedAt.toISOString(),
      sequence,
      stepName: step.name,
      visit,
      attempt,
      branch,
      handlerAction: "command",
      command: ctx.redactor.redact(rawCommand),
    });

    const handlerResult = await runPipelineShellCommand(
      ctx,
      rawCommand,
      handler.timeoutSeconds
    );

    const durationMs = elapsedMsSince(ctx, handlerStartedAtMs);

    if (!handlerResult.ok) {
      const interrupted =
        handlerResult.status === "interrupted" || isCancelled(ctx);

      emitEvent(ctx, {
        type: "outcome-handler-finished",
        at: ctx.now().toISOString(),
        sequence,
        stepName: step.name,
        visit,
        attempt,
        branch,
        handlerAction: "command",
        result: handlerResult,
        durationMs,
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

    emitEvent(ctx, {
      type: "outcome-handler-finished",
      at: ctx.now().toISOString(),
      sequence,
      stepName: step.name,
      visit,
      attempt,
      branch,
      handlerAction: "command",
      result: handlerResult,
      durationMs,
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

    const handlerStartedAt = ctx.now();
    const handlerStartedAtMs = handlerStartedAt.getTime();

    emitEvent(ctx, {
      type: "outcome-handler-started",
      at: handlerStartedAt.toISOString(),
      sequence,
      stepName: step.name,
      visit,
      attempt,
      branch,
      handlerAction: "prompt",
      model: handler.model,
      permissions: handler.permissions,
      promptSource: toPromptSourceRef(handler.prompt),
    });

    const {
      result: turnResult,
      includedPreamble,
      humanWaitMs,
      activeExecutionMs,
    } = await runPipelinePromptTurn(ctx, {
      sequence,
      stepName: step.name,
      visit,
      target: {
        kind: "outcome-handler",
        attempt,
        maxAttempts,
        branch,
      },
      model: handler.model,
      permissions: handler.permissions,
      timeoutSeconds: handler.timeoutSeconds,
      prompt: handler.prompt,
      triggerCommandXml,
    });

    const durationMs = elapsedMsSince(ctx, handlerStartedAtMs);

    if (!turnResult.ok) {
      const interrupted = turnResult.kind === "interrupted" || isCancelled(ctx);

      emitEvent(ctx, {
        type: "outcome-handler-finished",
        at: ctx.now().toISOString(),
        sequence,
        stepName: step.name,
        visit,
        attempt,
        branch,
        handlerAction: "prompt",
        result: turnResult,
        includedPreamble,
        durationMs,
        humanWaitMs,
        activeExecutionMs,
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

    emitEvent(ctx, {
      type: "outcome-handler-finished",
      at: ctx.now().toISOString(),
      sequence,
      stepName: step.name,
      visit,
      attempt,
      branch,
      handlerAction: "prompt",
      result: turnResult,
      includedPreamble,
      durationMs,
      humanWaitMs,
      activeExecutionMs,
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

const emitCommandStepFinished = (
  ctx: PipelineExecutionContext,
  details: {
    sequence: number;
    stepName: string;
    visit: number;
    startedAtMs: number;
    status: PipelineStepStatus;
    attempts: number;
    transition: PipelineCommandStepTransition;
  }
): void => {
  emitEvent(ctx, {
    type: "step-finished",
    at: ctx.now().toISOString(),
    sequence: details.sequence,
    stepName: details.stepName,
    visit: details.visit,
    stepType: "command",
    status: details.status,
    durationMs: elapsedMsSince(ctx, details.startedAtMs),
    attempts: details.attempts,
    transition: details.transition,
  });
};

const executeCommandStepVisit = async (
  ctx: PipelineExecutionContext,
  step: CommandStep
): Promise<CommandStepVisitResolution> => {
  const sequence = nextStepSequence(ctx);
  const visit = nextStepVisit(ctx, step.name);
  const retryBudget = getRetryBudgetFromOnFail(step.onFail);
  const maxRetries = retryBudget ?? 0;
  const maxAttempts = maxRetries + 1;
  const startedAt = ctx.now();
  const startedAtMs = startedAt.getTime();

  emitEvent(ctx, {
    type: "step-started",
    at: startedAt.toISOString(),
    sequence,
    stepName: step.name,
    visit,
    stepType: "command",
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
      emitCommandStepFinished(ctx, {
        sequence,
        stepName: step.name,
        visit,
        startedAtMs,
        status: "interrupted",
        attempts: retriesUsed,
        transition: { action: "interrupted" },
      });

      return {
        kind: "failure",
        failure: buildInterruptedResult(ctx, step.name),
      };
    }

    const attempts = retriesUsed + 1;
    const attemptStartedAt = ctx.now();
    const attemptStartedAtMs = attemptStartedAt.getTime();

    emitEvent(ctx, {
      type: "command-attempt-started",
      at: attemptStartedAt.toISOString(),
      sequence,
      stepName: step.name,
      visit,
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

    emitEvent(ctx, {
      type: "command-attempt-finished",
      at: ctx.now().toISOString(),
      sequence,
      stepName: step.name,
      visit,
      attempt: attempts,
      result: commandResult,
      durationMs: elapsedMsSince(ctx, attemptStartedAtMs),
    });

    if (commandResult.status === "interrupted" || isCancelled(ctx)) {
      emitCommandStepFinished(ctx, {
        sequence,
        stepName: step.name,
        visit,
        startedAtMs,
        status: "interrupted",
        attempts,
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
      emitCommandStepFinished(ctx, {
        sequence,
        stepName: step.name,
        visit,
        startedAtMs,
        status: "failed",
        attempts,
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
      sequence,
      visit,
      attempts,
      maxAttempts,
      branch,
      handler,
      commandResult
    );

    if (!resolved.ok) {
      emitCommandStepFinished(ctx, {
        sequence,
        stepName: step.name,
        visit,
        startedAtMs,
        status: resolved.interrupted ? "interrupted" : "failed",
        attempts,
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
      emitCommandStepFinished(ctx, {
        sequence,
        stepName: step.name,
        visit,
        startedAtMs,
        status: "succeeded",
        attempts,
        transition: { action: "continue", branch },
      });

      return { kind: "continue", completed };
    }

    if (nextAction.action === "jump") {
      return {
        kind: "jump",
        sequence,
        visit,
        startedAtMs,
        attempts,
        target: nextAction.target,
        maxJumps: nextAction.maxJumps,
        branch,
        completed,
      };
    }

    if (nextAction.outcome === "success") {
      emitCommandStepFinished(ctx, {
        sequence,
        stepName: step.name,
        visit,
        startedAtMs,
        status: "succeeded",
        attempts,
        transition: { action: "stop", outcome: "success", branch },
      });

      return { kind: "stop-success", completed };
    }

    emitCommandStepFinished(ctx, {
      sequence,
      stepName: step.name,
      visit,
      startedAtMs,
      status: "failed",
      attempts,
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

export const runPipeline = async (
  options: RunPipelineOptions
): Promise<RunPipelineResult> => {
  assertPositiveIntegerIssueNumber(options.issueNumber);

  const redactor =
    options.redactor ?? createFallbackSecretRedactor(options.auth, options.env);

  const now = options.now ?? defaultNow;

  const { issueContext: preloadedIssueContext } = options;
  let issueContext: GitHubIssueContext;

  if (preloadedIssueContext === undefined) {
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

  const ctx: PipelineExecutionContext = {
    options,
    redactor,
    now,
    issueContext,
    issuePreamble: formatGitHubIssuePreamble(issueContext),
    sharedConversationId: null,
    sequenceCounter: 0,
    jumpCounts: new Map<string, number>(),
    stepVisitCounts: new Map<string, number>(),
    runContext: [],
    sharedDeliveredCursor: 0,
    completedSteps: [],
  };

  let currentIndex = 0;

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

      emitCommandStepFinished(ctx, {
        sequence: visitResult.sequence,
        stepName: step.name,
        visit: visitResult.visit,
        startedAtMs: visitResult.startedAtMs,
        status: "failed",
        attempts: visitResult.attempts,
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

      emitCommandStepFinished(ctx, {
        sequence: visitResult.sequence,
        stepName: step.name,
        visit: visitResult.visit,
        startedAtMs: visitResult.startedAtMs,
        status: "failed",
        attempts: visitResult.attempts,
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

    emitCommandStepFinished(ctx, {
      sequence: visitResult.sequence,
      stepName: step.name,
      visit: visitResult.visit,
      startedAtMs: visitResult.startedAtMs,
      status: "succeeded",
      attempts: visitResult.attempts,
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
