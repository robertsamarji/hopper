import type {
  AgyPromptTurnResult,
  AgyTurnFailure,
} from "./agy-turn-transport.ts";
import type { CommandExecutionResult } from "./command-runner.ts";
import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import type {
  OnFailThen,
  OnSuccessThen,
  PromptPermissions,
} from "./hopper-config-schema.ts";
import type {
  OutcomeHandlerBranch,
  PipelineCommandStepTransition,
  PipelinePromptMainTurn,
  PipelinePromptSourceRef,
  PipelinePromptSummarizationResult,
  PipelineStepStatus,
  RunPipelineResult,
} from "./pipeline-runner.ts";
import type { SecretRedactor } from "./redaction.ts";
import {
  createRunProgressView,
  mapCommandResultToStepStatus,
} from "./run-progress-view.ts";
import type {
  RenderAgentQuestionTarget,
  RunProgressMode,
  RunProgressSpinnerFactory,
} from "./run-progress-view.ts";
import {
  createRunStore,
  RunStoreError,
  truncateHead,
  truncateTail,
} from "./run-store.ts";
import type {
  CapturedText,
  CreateRunStoreOptions,
  RunAgentQuestionAnswer,
  RunAgentQuestionRound,
  RunAgentQuestionSelectionMode,
  RunCommandAttempt,
  RunCommandOutcome,
  RunCommandStepDetail,
  RunConversationMode,
  RunFailure,
  RunIssueSnapshot,
  RunOutcomeHandler,
  RunPromptFailure,
  RunPromptStepDetail,
  RunPromptSummarization,
  RunResumedFromInput,
  RunStepStatus,
  RunStore,
  RunTrigger,
  RunTriggerInput,
  RunWorkspaceCreateInput,
  RunWorkspaceMetadataInput,
  UpsertRunStepInput,
} from "./run-store.ts";

interface RunAgentQuestionItemBase {
  prompt: string;
  selectionMode: RunAgentQuestionSelectionMode;
  options: string[];
  allowOther: boolean;
}

export interface RunAgentQuestionUnansweredItem extends RunAgentQuestionItemBase {
  answer: Extract<RunAgentQuestionAnswer, { status: "unanswered" }>;
}

export interface RunAgentQuestionSkippedItem extends RunAgentQuestionItemBase {
  answer: Extract<RunAgentQuestionAnswer, { status: "skipped" }>;
}

export interface RunAgentQuestionResolvedItem extends RunAgentQuestionItemBase {
  answer: Extract<RunAgentQuestionAnswer, { status: "answered" | "skipped" }>;
}

export interface StartPromptStepInput {
  stepName: string;
  visit: number;
  conversation?: RunConversationMode;
  model: string;
  permissions: PromptPermissions;
  promptSource: PipelinePromptSourceRef;
  slashCommands?: readonly string[];
}

export interface FinishPromptStepInput {
  status: PipelineStepStatus;
  includedPreamble: boolean;
  humanWaitMs: number;
  activeExecutionMs: number;
  mainTurn: PipelinePromptMainTurn | null;
  failure: AgyTurnFailure | null;
  summarization: PipelinePromptSummarizationResult | null;
}

export interface StartCommandStepInput {
  stepName: string;
  visit: number;
  maxRetries: number;
}

export interface FinishCommandStepInput {
  status: PipelineStepStatus;
  transition: PipelineCommandStepTransition;
}

export interface StartPromptSummarizationInput {
  model: string;
  mainTurn: PipelinePromptMainTurn;
}

export interface StartCommandAttemptInput {
  attempt: number;
  maxAttempts: number;
  command: string;
}

export interface FinishCommandAttemptInput {
  result: CommandExecutionResult;
}

export type StartOutcomeHandlerInput =
  | {
      handlerAction: "command";
      branch: OutcomeHandlerBranch;
      command: string;
    }
  | {
      handlerAction: "prompt";
      branch: OutcomeHandlerBranch;
      model: string;
      permissions: PromptPermissions;
      promptSource: PipelinePromptSourceRef;
      slashCommands?: readonly string[];
    };

export type FinishOutcomeHandlerInput =
  | {
      handlerAction: "command";
      result: CommandExecutionResult;
      nextAction?: OnSuccessThen | OnFailThen;
    }
  | {
      handlerAction: "prompt";
      result: AgyPromptTurnResult;
      includedPreamble: boolean;
      humanWaitMs: number;
      activeExecutionMs: number;
      nextAction?: OnSuccessThen | OnFailThen;
    };

export interface AskAgentQuestionInput {
  round: number;
  attended: boolean;
  precedingContext: string | null;
  questions: readonly RunAgentQuestionUnansweredItem[];
}

export type ResolveAgentQuestionInput =
  | {
      outcome: "answered";
      questions: readonly RunAgentQuestionResolvedItem[];
    }
  | {
      outcome: "declined";
      questions: readonly RunAgentQuestionSkippedItem[];
    }
  | {
      outcome: "unattended-rejected";
      questions: readonly RunAgentQuestionUnansweredItem[];
    }
  | {
      outcome: "interrupted";
      questions: readonly RunAgentQuestionUnansweredItem[];
    };

export interface RunLifecycleObserver {
  readonly startPromptStep: (input: StartPromptStepInput) => void;
  readonly finishPromptStep: (input: FinishPromptStepInput) => void;
  readonly startCommandStep: (input: StartCommandStepInput) => void;
  readonly finishCommandStep: (input: FinishCommandStepInput) => void;
  readonly recordSharedConversation: (conversationId: string) => void;
  readonly recordPromptSession: (conversationId: string) => void;
  readonly startPromptSummarization: (
    input: StartPromptSummarizationInput
  ) => void;
  readonly startCommandAttempt: (input: StartCommandAttemptInput) => void;
  readonly finishCommandAttempt: (input: FinishCommandAttemptInput) => void;
  readonly startOutcomeHandler: (input: StartOutcomeHandlerInput) => void;
  readonly finishOutcomeHandler: (input: FinishOutcomeHandlerInput) => void;
  readonly askAgentQuestion: (input: AskAgentQuestionInput) => void;
  readonly resolveAgentQuestion: (input: ResolveAgentQuestionInput) => void;
}

export interface CompleteRunLifecycleResult {
  durationMs: number;
  runId: string | null;
  isDegraded: boolean;
}

export interface RunLifecycle extends RunLifecycleObserver {
  readonly runId: string | null;
  readonly recordWorkspaceMetadata: (
    metadata: RunWorkspaceMetadataInput
  ) => void;
  readonly complete: (result: RunPipelineResult) => CompleteRunLifecycleResult;
  readonly failUnexpected: (error: Error) => void;
  readonly [Symbol.dispose]: () => void;
}

export interface BeginRunLifecycleInput {
  issueContext: GitHubIssueContext;
  progressMode?: RunProgressMode;
  signal?: AbortSignal;
  resumedFrom?: RunResumedFromInput;
  workspace?: RunWorkspaceCreateInput;
}

interface CreateRunLifecycleSessionBaseOptions {
  repo: string;
  projectRoot: string;
  pipelineName: string;
  conversation: RunConversationMode;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  stdoutIsTTY: boolean;
  spinnerFactory?: RunProgressSpinnerFactory;
  redactor?: SecretRedactor;
  now?: () => Date;
  runStore?: RunStore;
  openRunStore?: (options: CreateRunStoreOptions) => RunStore;
}

export type CreateRunLifecycleSessionOptions =
  CreateRunLifecycleSessionBaseOptions & RunTriggerInput;

export interface RunLifecycleSession {
  readonly beginRun: (input: BeginRunLifecycleInput) => RunLifecycle;
  readonly isDegraded: () => boolean;
  readonly persistedRunCount: number;
  readonly close: () => void;
  readonly [Symbol.dispose]: () => void;
}

type RunCompletionOutcome =
  | { status: "succeeded" | "interrupted" }
  | { status: "failed"; failure: RunFailure };

interface ReconciledPromptTimings {
  humanWaitMs: number;
  activeExecutionMs: number;
}

interface ActiveOutcomeHandlerState {
  handlerAction: "command" | "prompt";
  startedAtMs: number;
}

interface ActiveCommandAttemptState {
  record: RunCommandAttempt;
  startedAtMs: number;
  finished: boolean;
  activeHandler: ActiveOutcomeHandlerState | null;
}

interface ActiveStepStateBase {
  sequence: number;
  stepName: string;
  visit: number;
  status: RunStepStatus;
  startedAt: string;
  startedAtMs: number;
  finishedAt: string | null;
  durationMs: number | null;
}

interface ActivePromptStepState extends ActiveStepStateBase {
  stepType: "prompt";
  summarizationStartedAt: string | null;
  detail: RunPromptStepDetail;
}

interface ActiveCommandStepState extends ActiveStepStateBase {
  stepType: "command";
  currentAttempt: ActiveCommandAttemptState | null;
  detail: RunCommandStepDetail;
}

type ActiveStepState = ActivePromptStepState | ActiveCommandStepState;

interface ActiveAgentQuestionState {
  round: number;
  roundIndex: number;
  askedAt: string;
  askedAtMs: number;
  precedingContext: CapturedText | null;
}

interface ActivePromptTarget {
  conversationId: string | null;
  humanWaitMs: number;
  agentQuestions: RunAgentQuestionRound[];
  renderTarget: RenderAgentQuestionTarget;
}

interface ActivePromptTargetResolution {
  step: ActiveStepState;
  target: ActivePromptTarget;
}

interface ResolvedAgentQuestionRoundResult {
  round: Exclude<RunAgentQuestionRound, { outcome: "waiting" }>;
  effectiveWaitMs: number;
}

const FALLBACK_UNEXPECTED_ERROR_MESSAGE =
  "Run ended unexpectedly before completion.";

const defaultNow = (): Date => new Date();

const formatUnexpectedErrorMessage = (
  error: Error,
  redactor?: SecretRedactor
): string => {
  const rawMessage =
    error.message.trim().length > 0
      ? error.message
      : error.name || FALLBACK_UNEXPECTED_ERROR_MESSAGE;

  return redactor === undefined ? rawMessage : redactor.redact(rawMessage);
};

const noop = (): void => undefined;

export const createNoopRunLifecycleObserver = (): RunLifecycleObserver => ({
  startPromptStep: noop,
  finishPromptStep: noop,
  startCommandStep: noop,
  finishCommandStep: noop,
  recordSharedConversation: noop,
  recordPromptSession: noop,
  startPromptSummarization: noop,
  startCommandAttempt: noop,
  finishCommandAttempt: noop,
  startOutcomeHandler: noop,
  finishOutcomeHandler: noop,
  askAgentQuestion: noop,
  resolveAgentQuestion: noop,
});

const createRunIssueSnapshot = (
  issueContext: GitHubIssueContext
): RunIssueSnapshot => ({
  number: issueContext.issue.number,
  title: issueContext.issue.title,
  url: issueContext.issue.url,
  labels: [...issueContext.issue.labels],
  issueType: issueContext.issue.issueType,
  parentNumber: issueContext.parent?.number ?? null,
});

const formatRunStoreDegradationWarning = (
  trigger: RunTrigger,
  error: RunStoreError
): string => {
  const scopeLabel = trigger === "flow" ? "Flow" : "Run";

  return `Run Store persistence disabled for this ${scopeLabel} (${error.reason}): ${error.message}`;
};

type UnexpectedTerminalStatus = "failed" | "interrupted";

interface UnexpectedFinalizationContext {
  terminalStatus: UnexpectedTerminalStatus;
  finishedAt: string;
  finishedAtMs: number;
  message: string;
}

const buildUnexpectedPromptFailure = (
  context: Pick<UnexpectedFinalizationContext, "terminalStatus" | "message">
): RunPromptFailure => ({
  kind: context.terminalStatus === "interrupted" ? "interrupted" : "agy-error",
  message: context.message,
  exitCode: null,
  status: null,
  finishedReason: null,
  agyError: null,
  deniedActions: [],
  stdout: truncateTail(""),
  stderr: truncateTail(""),
});

const buildUnexpectedCommandOutcome = (
  context: Pick<UnexpectedFinalizationContext, "terminalStatus" | "message">
): RunCommandOutcome => {
  if (context.terminalStatus === "interrupted") {
    return {
      status: "interrupted",
      stdout: truncateTail(""),
      stderr: truncateTail(""),
    };
  }

  return {
    status: "error",
    errorMessage: context.message,
    stdout: truncateTail(""),
    stderr: truncateTail(""),
  };
};

const finalizeActiveCommandStepUnexpectedly = (
  state: ActiveCommandStepState,
  context: UnexpectedFinalizationContext
): void => {
  const { currentAttempt } = state;

  if (currentAttempt !== null && !currentAttempt.finished) {
    currentAttempt.record.finishedAt = context.finishedAt;
    currentAttempt.record.durationMs = Math.max(
      0,
      context.finishedAtMs - currentAttempt.startedAtMs
    );
    currentAttempt.record.outcome = buildUnexpectedCommandOutcome(context);
    currentAttempt.finished = true;
  }

  if (currentAttempt !== null && currentAttempt.activeHandler !== null) {
    const { activeHandler } = currentAttempt;
    const existing = currentAttempt.record.outcomeHandler;

    const handlerDurationMs = Math.max(
      0,
      context.finishedAtMs - activeHandler.startedAtMs
    );

    if (existing?.handlerAction === "command") {
      currentAttempt.record.outcomeHandler = {
        ...existing,
        finishedAt: context.finishedAt,
        durationMs: handlerDurationMs,
        outcome: buildUnexpectedCommandOutcome(context),
      };
    } else if (existing?.handlerAction === "prompt") {
      currentAttempt.record.outcomeHandler = {
        ...existing,
        finishedAt: context.finishedAt,
        durationMs: handlerDurationMs,
        status: context.terminalStatus,
        activeExecutionMs: Math.max(
          0,
          handlerDurationMs - existing.humanWaitMs
        ),
      };
    }

    currentAttempt.activeHandler = null;
  }

  state.status = context.terminalStatus;
  state.finishedAt = context.finishedAt;
  state.durationMs = Math.max(0, context.finishedAtMs - state.startedAtMs);
};

const mapPromptFailure = (failure: AgyTurnFailure): RunPromptFailure => ({
  kind: failure.kind,
  message: failure.message,
  exitCode: failure.exitCode,
  status: failure.status,
  finishedReason: failure.finishedReason,
  agyError: failure.agyError,
  deniedActions: failure.deniedActions,
  stdout: truncateTail(failure.stdout),
  stderr: truncateTail(failure.stderr),
});

const mapCommandOutcome = (
  result: CommandExecutionResult
): RunCommandOutcome => {
  if (result.status === "succeeded") {
    return {
      status: "succeeded",
      exitCode: 0,
      stdout: truncateTail(result.stdout),
      stderr: truncateTail(result.stderr),
    };
  }

  if (result.status === "failed") {
    return {
      status: "failed",
      exitCode: result.exitCode,
      signal: result.signal,
      stdout: truncateTail(result.stdout),
      stderr: truncateTail(result.stderr),
    };
  }

  if (result.status === "timed_out") {
    return {
      status: "timed_out",
      timeoutSeconds: result.timeoutSeconds,
      stdout: truncateTail(result.stdout),
      stderr: truncateTail(result.stderr),
    };
  }

  if (result.status === "interrupted") {
    return {
      status: "interrupted",
      stdout: truncateTail(result.stdout),
      stderr: truncateTail(result.stderr),
    };
  }

  return {
    status: "error",
    errorMessage: result.errorMessage,
    stdout: truncateTail(result.stdout),
    stderr: truncateTail(result.stderr),
  };
};

const applyMainTurnToPromptDetail = (
  detail: RunPromptStepDetail,
  mainTurn: PipelinePromptMainTurn
): void => {
  detail.conversationId = mainTurn.conversationId;
  detail.response = truncateHead(mainTurn.response);
  detail.stderr = truncateTail(mainTurn.stderr);
};

const mapSummarizationResult = (
  summarization: PipelinePromptSummarizationResult,
  startedAt: string,
  finishedAt: string
): RunPromptSummarization => {
  if (summarization.status === "succeeded") {
    return {
      status: "succeeded",
      model: summarization.model,
      startedAt,
      finishedAt,
      summary: truncateHead(summarization.summary),
      stderr: truncateTail(summarization.stderr),
      durationSeconds: summarization.durationSeconds,
      numTurns: summarization.numTurns,
    };
  }

  return {
    status: summarization.status,
    model: summarization.model,
    startedAt,
    finishedAt,
    failure: mapPromptFailure(summarization.failure),
  };
};

const toUpsertStepInput = (state: ActiveStepState): UpsertRunStepInput => ({
  sequence: state.sequence,
  stepName: state.stepName,
  stepType: state.stepType,
  visit: state.visit,
  status: state.status,
  startedAt: state.startedAt,
  finishedAt: state.finishedAt,
  durationMs: state.durationMs,
  detail: state.detail,
});

const resolveRunCompletionOutcome = (
  result: RunPipelineResult
): RunCompletionOutcome => {
  if (result.ok) {
    return { status: "succeeded" };
  }

  if (result.kind === "interrupted") {
    return { status: "interrupted" };
  }

  return {
    status: "failed",
    failure: {
      kind: result.kind,
      stepName: "stepName" in result ? result.stepName : null,
      message: result.message,
    },
  };
};

const reconcilePromptTimings = (params: {
  existingHumanWaitMs: number;
  eventHumanWaitMs: number;
  eventActiveExecutionMs: number;
  eventDurationMs: number;
}): ReconciledPromptTimings => {
  const humanWaitMs = Math.max(
    params.existingHumanWaitMs,
    params.eventHumanWaitMs
  );

  const activeExecutionMs =
    params.eventActiveExecutionMs > 0 || params.eventHumanWaitMs > 0
      ? params.eventActiveExecutionMs
      : Math.max(0, params.eventDurationMs - humanWaitMs);

  return { humanWaitMs, activeExecutionMs };
};

const buildResolvedAgentQuestionRound = (
  activeQuestion: ActiveAgentQuestionState,
  input: ResolveAgentQuestionInput,
  resolvedAt: string,
  waitMs: number
): ResolvedAgentQuestionRoundResult => {
  const baseFields = {
    round: activeQuestion.round,
    askedAt: activeQuestion.askedAt,
    resolvedAt,
    precedingContext: activeQuestion.precedingContext,
  };

  if (input.outcome === "unattended-rejected") {
    return {
      round: {
        ...baseFields,
        outcome: "unattended-rejected",
        questions: [...input.questions],
      },
      effectiveWaitMs: 0,
    };
  }

  if (input.outcome === "answered") {
    return {
      round: {
        ...baseFields,
        outcome: "answered",
        waitMs,
        questions: [...input.questions],
      },
      effectiveWaitMs: waitMs,
    };
  }

  if (input.outcome === "declined") {
    return {
      round: {
        ...baseFields,
        outcome: "declined",
        waitMs,
        questions: [...input.questions],
      },
      effectiveWaitMs: waitMs,
    };
  }

  return {
    round: {
      ...baseFields,
      outcome: "interrupted",
      waitMs,
      questions: [...input.questions],
    },
    effectiveWaitMs: waitMs,
  };
};

const assertCommandAttemptIdle = (
  state: ActiveCommandStepState,
  operation: string
): void => {
  if (state.currentAttempt === null) {
    return;
  }

  if (!state.currentAttempt.finished) {
    throw new Error(
      `Cannot call ${operation}: attempt ${state.currentAttempt.record.attempt} of "${state.stepName}" is still running.`
    );
  }

  if (state.currentAttempt.activeHandler !== null) {
    throw new Error(
      `Cannot call ${operation}: outcome handler on "${state.stepName}" is still active.`
    );
  }
};

export const createRunLifecycleSession = (
  options: CreateRunLifecycleSessionOptions
): RunLifecycleSession => {
  const now = options.now ?? defaultNow;

  const triggerInput: RunTriggerInput =
    options.trigger === "flow"
      ? { trigger: "flow", flowId: options.flowId }
      : { trigger: "issue" };

  let ownedStore: RunStore | null = null;
  let activeStore: RunStore | null = null;
  let degraded = false;
  let persistedRunCount = 0;

  const enterDegradedMode = (error: RunStoreError): void => {
    if (degraded) {
      return;
    }

    degraded = true;
    options.stderr(formatRunStoreDegradationWarning(options.trigger, error));
  };

  const runStoreWrite = (
    runId: string | null,
    action: (store: RunStore, activeRunId: string) => void
  ): void => {
    if (degraded || activeStore === null || runId === null) {
      return;
    }

    try {
      action(activeStore, runId);
    } catch (error) {
      if (error instanceof RunStoreError) {
        enterDegradedMode(error);

        return;
      }

      throw error;
    }
  };

  if (options.runStore === undefined) {
    const openStore = options.openRunStore ?? createRunStore;

    try {
      ownedStore = openStore({
        env: options.env,
        homeDir: options.homeDir,
        now,
      });
      activeStore = ownedStore;
    } catch (error) {
      if (error instanceof RunStoreError) {
        enterDegradedMode(error);
      } else {
        throw error;
      }
    }
  } else {
    activeStore = options.runStore;
  }

  const beginRun = (input: BeginRunLifecycleInput): RunLifecycle => {
    const runStartedDate = now();
    const runStartedAtMs = runStartedDate.getTime();

    let runId: string | null = null;

    if (!degraded && activeStore !== null) {
      try {
        const header = activeStore.createRun({
          repo: options.repo,
          projectRoot: options.projectRoot,
          pipelineName: options.pipelineName,
          conversation: options.conversation,
          ...triggerInput,
          issue: createRunIssueSnapshot(input.issueContext),
          startedAt: runStartedDate.toISOString(),
          resumedFrom: input.resumedFrom,
          workspace: input.workspace,
        });

        runId = header.id;
        persistedRunCount += 1;
      } catch (error) {
        if (error instanceof RunStoreError) {
          enterDegradedMode(error);
        } else {
          throw error;
        }
      }
    }

    const view = createRunProgressView({
      stdout: options.stdout,
      isTTY: options.stdoutIsTTY,
      spinner: options.spinnerFactory,
      redactor: options.redactor,
      mode: input.progressMode,
    });

    view.renderStartHeader({
      issueNumber: input.issueContext.issue.number,
      issueTitle: input.issueContext.issue.title,
      issueUrl: input.issueContext.issue.url,
      parentNumber: input.issueContext.parent?.number ?? null,
      parentTitle: input.issueContext.parent?.title ?? null,
      pipelineName: options.pipelineName,
      conversation: options.conversation,
      runId,
    });

    let completed = false;
    let sequence = 0;
    let activeStep: ActiveStepState | null = null;
    let activeQuestion: ActiveAgentQuestionState | null = null;
    let activeSpinnerText: string | null = null;
    let totalHumanWaitMs = 0;

    const assertNotCompleted = (operation: string): void => {
      if (completed) {
        throw new Error(
          `Cannot call ${operation}: Run lifecycle has already completed.`
        );
      }
    };

    const assertNoActiveStep = (operation: string): void => {
      if (activeStep !== null) {
        throw new Error(
          `Cannot call ${operation}: step "${activeStep.stepName}" is already active.`
        );
      }
    };

    const assertNoWaitingQuestion = (operation: string): void => {
      if (activeQuestion !== null) {
        throw new Error(
          `Cannot call ${operation}: Agent Question round ${activeQuestion.round} is still waiting.`
        );
      }
    };

    const requireActivePromptStep = (
      operation: string
    ): ActivePromptStepState => {
      if (activeStep === null || activeStep.stepType !== "prompt") {
        throw new Error(`Cannot call ${operation}: no active prompt step.`);
      }

      return activeStep;
    };

    const requireActiveCommandStep = (
      operation: string
    ): ActiveCommandStepState => {
      if (activeStep === null || activeStep.stepType !== "command") {
        throw new Error(`Cannot call ${operation}: no active command step.`);
      }

      return activeStep;
    };

    const requireActivePromptTarget = (
      operation: string
    ): ActivePromptTargetResolution => {
      if (activeStep === null) {
        throw new Error(
          `Cannot call ${operation}: no active prompt step or prompt outcome handler.`
        );
      }

      if (activeStep.stepType === "prompt") {
        const promptStep = activeStep;

        return {
          step: promptStep,
          target: {
            get conversationId() {
              return promptStep.detail.conversationId;
            },
            set conversationId(value: string | null) {
              promptStep.detail.conversationId = value;
            },
            get humanWaitMs() {
              return promptStep.detail.humanWaitMs;
            },
            set humanWaitMs(value: number) {
              promptStep.detail.humanWaitMs = value;
            },
            agentQuestions: promptStep.detail.agentQuestions,
            renderTarget: { kind: "prompt-step" },
          },
        };
      }

      const attempt = activeStep.currentAttempt;
      const handler = attempt?.record.outcomeHandler;

      if (
        attempt === null ||
        attempt.activeHandler === null ||
        handler === null ||
        handler === undefined ||
        handler.handlerAction !== "prompt"
      ) {
        throw new Error(
          `Cannot call ${operation}: no active prompt outcome handler on command step "${activeStep.stepName}".`
        );
      }

      return {
        step: activeStep,
        target: {
          get conversationId() {
            return handler.conversationId;
          },
          set conversationId(value: string | null) {
            handler.conversationId = value;
          },
          get humanWaitMs() {
            return handler.humanWaitMs;
          },
          set humanWaitMs(value: number) {
            handler.humanWaitMs = value;
          },
          agentQuestions: handler.agentQuestions,
          renderTarget: {
            kind: "outcome-handler",
            attempt: attempt.record.attempt,
            maxAttempts: attempt.record.maxAttempts,
            branch: handler.branch,
          },
        },
      };
    };

    const persistStep = (state: ActiveStepState): void => {
      runStoreWrite(runId, (store, activeRunId) => {
        store.upsertRunStep(activeRunId, toUpsertStepInput(state));
      });
    };

    const adjustTotalHumanWaitMs = (deltaMs: number): void => {
      if (deltaMs === 0) {
        return;
      }

      totalHumanWaitMs = Math.max(0, totalHumanWaitMs + deltaMs);
      runStoreWrite(runId, (store, activeRunId) => {
        store.setHumanWaitMs(activeRunId, totalHumanWaitMs);
      });
    };

    const startPromptStep = (stepInput: StartPromptStepInput): void => {
      assertNotCompleted("startPromptStep");
      assertNoActiveStep("startPromptStep");

      const startedDate = now();
      sequence += 1;

      const state: ActivePromptStepState = {
        stepType: "prompt",
        sequence,
        stepName: stepInput.stepName,
        visit: stepInput.visit,
        status: "running",
        startedAt: startedDate.toISOString(),
        startedAtMs: startedDate.getTime(),
        finishedAt: null,
        durationMs: null,
        summarizationStartedAt: null,
        detail: {
          stepType: "prompt",
          conversation: stepInput.conversation ?? options.conversation,
          model: stepInput.model,
          permissions: stepInput.permissions,
          promptSource: stepInput.promptSource,
          slashCommands: [...(stepInput.slashCommands ?? [])],
          includedPreamble: null,
          conversationId: null,
          response: null,
          stderr: null,
          humanWaitMs: 0,
          activeExecutionMs: null,
          agentQuestions: [],
          failure: null,
          summarization: null,
        },
      };

      activeStep = state;
      persistStep(state);
      activeSpinnerText = view.renderStepStarted({
        stepType: "prompt",
        stepName: stepInput.stepName,
        visit: stepInput.visit,
        model: stepInput.model,
        slashCommands: state.detail.slashCommands,
      });
    };

    const finishPromptStep = (stepInput: FinishPromptStepInput): void => {
      assertNotCompleted("finishPromptStep");
      const state = requireActivePromptStep("finishPromptStep");
      assertNoWaitingQuestion("finishPromptStep");

      const finishedDate = now();
      const finishedAt = finishedDate.toISOString();

      const durationMs = Math.max(
        0,
        finishedDate.getTime() - state.startedAtMs
      );

      state.status = stepInput.status;
      state.finishedAt = finishedAt;
      state.durationMs = durationMs;
      state.detail.includedPreamble = stepInput.includedPreamble;

      const previousHumanWaitMs = state.detail.humanWaitMs;

      const { humanWaitMs, activeExecutionMs } = reconcilePromptTimings({
        existingHumanWaitMs: previousHumanWaitMs,
        eventHumanWaitMs: stepInput.humanWaitMs,
        eventActiveExecutionMs: stepInput.activeExecutionMs,
        eventDurationMs: durationMs,
      });

      state.detail.humanWaitMs = humanWaitMs;
      state.detail.activeExecutionMs = activeExecutionMs;

      if (stepInput.mainTurn !== null) {
        applyMainTurnToPromptDetail(state.detail, stepInput.mainTurn);
      }

      state.detail.failure =
        stepInput.failure === null ? null : mapPromptFailure(stepInput.failure);

      if (stepInput.summarization !== null) {
        state.detail.summarization = mapSummarizationResult(
          stepInput.summarization,
          state.summarizationStartedAt ?? finishedAt,
          finishedAt
        );
      }

      persistStep(state);

      if (humanWaitMs > previousHumanWaitMs) {
        adjustTotalHumanWaitMs(humanWaitMs - previousHumanWaitMs);
      }

      activeStep = null;
      activeSpinnerText = null;

      view.renderStepFinished({
        stepType: "prompt",
        stepName: state.stepName,
        visit: state.visit,
        model: state.detail.model,
        slashCommands: state.detail.slashCommands,
        status: stepInput.status,
        durationMs,
        humanWaitMs,
        summarization:
          stepInput.summarization === null
            ? null
            : {
                status: stepInput.summarization.status,
                model: stepInput.summarization.model,
              },
      });
    };

    const startCommandStep = (stepInput: StartCommandStepInput): void => {
      assertNotCompleted("startCommandStep");
      assertNoActiveStep("startCommandStep");

      const startedDate = now();
      sequence += 1;

      const state: ActiveCommandStepState = {
        stepType: "command",
        sequence,
        stepName: stepInput.stepName,
        visit: stepInput.visit,
        status: "running",
        startedAt: startedDate.toISOString(),
        startedAtMs: startedDate.getTime(),
        finishedAt: null,
        durationMs: null,
        currentAttempt: null,
        detail: {
          stepType: "command",
          maxRetries: stepInput.maxRetries,
          attempts: [],
          transition: null,
        },
      };

      activeStep = state;
      persistStep(state);
      activeSpinnerText = view.renderStepStarted({
        stepType: "command",
        stepName: stepInput.stepName,
        visit: stepInput.visit,
      });
    };

    const finishCommandStep = (stepInput: FinishCommandStepInput): void => {
      assertNotCompleted("finishCommandStep");
      const state = requireActiveCommandStep("finishCommandStep");
      assertNoWaitingQuestion("finishCommandStep");
      assertCommandAttemptIdle(state, "finishCommandStep");

      const finishedDate = now();

      const durationMs = Math.max(
        0,
        finishedDate.getTime() - state.startedAtMs
      );

      state.status = stepInput.status;
      state.finishedAt = finishedDate.toISOString();
      state.durationMs = durationMs;
      state.detail.transition = stepInput.transition;

      persistStep(state);

      activeStep = null;
      activeSpinnerText = null;

      view.renderStepFinished({
        stepType: "command",
        stepName: state.stepName,
        visit: state.visit,
        status: stepInput.status,
        durationMs,
        transition: stepInput.transition,
      });
    };

    const recordSharedConversation = (conversationId: string): void => {
      assertNotCompleted("recordSharedConversation");
      runStoreWrite(runId, (store, activeRunId) => {
        store.setSharedConversationId(activeRunId, conversationId);
      });
    };

    const recordPromptSession = (conversationId: string): void => {
      assertNotCompleted("recordPromptSession");
      const { step, target } = requireActivePromptTarget("recordPromptSession");
      target.conversationId = conversationId;
      persistStep(step);
    };

    const startPromptSummarization = (
      sumInput: StartPromptSummarizationInput
    ): void => {
      assertNotCompleted("startPromptSummarization");
      const state = requireActivePromptStep("startPromptSummarization");
      assertNoWaitingQuestion("startPromptSummarization");

      if (state.summarizationStartedAt !== null) {
        throw new Error(
          `Cannot call startPromptSummarization: summarization already started for "${state.stepName}".`
        );
      }

      const startedAt = now().toISOString();
      state.summarizationStartedAt = startedAt;
      applyMainTurnToPromptDetail(state.detail, sumInput.mainTurn);
      state.detail.summarization = {
        status: "running",
        model: sumInput.model,
        startedAt,
      };
      persistStep(state);

      activeSpinnerText = view.renderPromptSummarizationStarted({
        stepName: state.stepName,
        visit: state.visit,
        model: sumInput.model,
      });
    };

    const startCommandAttempt = (
      attemptInput: StartCommandAttemptInput
    ): void => {
      assertNotCompleted("startCommandAttempt");
      const state = requireActiveCommandStep("startCommandAttempt");
      assertCommandAttemptIdle(state, "startCommandAttempt");

      const startedDate = now();

      const record: RunCommandAttempt = {
        attempt: attemptInput.attempt,
        maxAttempts: attemptInput.maxAttempts,
        command: attemptInput.command,
        startedAt: startedDate.toISOString(),
        finishedAt: null,
        durationMs: null,
        outcome: { status: "running" },
        outcomeHandler: null,
      };

      state.detail.attempts.push(record);
      state.currentAttempt = {
        record,
        startedAtMs: startedDate.getTime(),
        finished: false,
        activeHandler: null,
      };
      persistStep(state);

      activeSpinnerText = view.renderCommandAttemptStarted({
        stepName: state.stepName,
        visit: state.visit,
        attempt: attemptInput.attempt,
        maxAttempts: attemptInput.maxAttempts,
        command: attemptInput.command,
      });
    };

    const finishCommandAttempt = (
      attemptInput: FinishCommandAttemptInput
    ): void => {
      assertNotCompleted("finishCommandAttempt");
      const state = requireActiveCommandStep("finishCommandAttempt");
      const current = state.currentAttempt;

      if (current === null || current.finished) {
        throw new Error(
          `Cannot call finishCommandAttempt: no running command attempt on "${state.stepName}".`
        );
      }

      const finishedDate = now();

      const durationMs = Math.max(
        0,
        finishedDate.getTime() - current.startedAtMs
      );

      current.record.finishedAt = finishedDate.toISOString();
      current.record.durationMs = durationMs;
      current.record.outcome = mapCommandOutcome(attemptInput.result);
      current.finished = true;
      persistStep(state);

      view.renderCommandAttemptFinished({
        attempt: current.record.attempt,
        maxAttempts: current.record.maxAttempts,
        result: attemptInput.result,
        durationMs,
      });
    };

    const startOutcomeHandler = (
      handlerInput: StartOutcomeHandlerInput
    ): void => {
      assertNotCompleted("startOutcomeHandler");
      const state = requireActiveCommandStep("startOutcomeHandler");
      const current = state.currentAttempt;

      if (current === null || !current.finished) {
        throw new Error(
          `Cannot call startOutcomeHandler: command attempt on "${state.stepName}" must be finished first.`
        );
      }

      if (
        current.activeHandler !== null ||
        current.record.outcomeHandler !== null
      ) {
        throw new Error(
          `Cannot call startOutcomeHandler: attempt ${current.record.attempt} of "${state.stepName}" already has an outcome handler.`
        );
      }

      const startedDate = now();
      const startedAt = startedDate.toISOString();

      current.record.outcomeHandler =
        handlerInput.handlerAction === "command"
          ? {
              handlerAction: "command",
              branch: handlerInput.branch,
              command: handlerInput.command,
              startedAt,
              finishedAt: null,
              durationMs: null,
              outcome: { status: "running" },
              nextAction: null,
            }
          : {
              handlerAction: "prompt",
              branch: handlerInput.branch,
              model: handlerInput.model,
              permissions: handlerInput.permissions,
              promptSource: handlerInput.promptSource,
              slashCommands: [...(handlerInput.slashCommands ?? [])],
              startedAt,
              finishedAt: null,
              durationMs: null,
              status: "running",
              includedPreamble: null,
              conversationId: null,
              response: null,
              stderr: null,
              humanWaitMs: 0,
              activeExecutionMs: null,
              agentQuestions: [],
              failure: null,
              nextAction: null,
            };

      current.activeHandler = {
        handlerAction: handlerInput.handlerAction,
        startedAtMs: startedDate.getTime(),
      };
      persistStep(state);

      activeSpinnerText =
        handlerInput.handlerAction === "prompt"
          ? view.renderOutcomeHandlerStarted({
              handlerAction: "prompt",
              stepName: state.stepName,
              visit: state.visit,
              branch: handlerInput.branch,
              model: handlerInput.model,
              slashCommands: handlerInput.slashCommands,
            })
          : view.renderOutcomeHandlerStarted({
              handlerAction: "command",
              stepName: state.stepName,
              visit: state.visit,
              branch: handlerInput.branch,
            });
    };

    const finishOutcomeHandler = (
      handlerInput: FinishOutcomeHandlerInput
    ): void => {
      assertNotCompleted("finishOutcomeHandler");
      const state = requireActiveCommandStep("finishOutcomeHandler");
      assertNoWaitingQuestion("finishOutcomeHandler");

      const current = state.currentAttempt;
      const activeHandler = current?.activeHandler;
      const existing = current?.record.outcomeHandler;

      if (
        current === null ||
        activeHandler === null ||
        activeHandler === undefined ||
        existing === null ||
        existing === undefined
      ) {
        throw new Error(
          `Cannot call finishOutcomeHandler: no active outcome handler on "${state.stepName}".`
        );
      }

      if (activeHandler.handlerAction !== handlerInput.handlerAction) {
        throw new Error(
          `Cannot call finishOutcomeHandler with "${handlerInput.handlerAction}": active outcome handler on "${state.stepName}" is "${activeHandler.handlerAction}".`
        );
      }

      const finishedDate = now();
      const finishedAt = finishedDate.toISOString();

      const durationMs = Math.max(
        0,
        finishedDate.getTime() - activeHandler.startedAtMs
      );

      if (
        handlerInput.handlerAction === "command" &&
        existing.handlerAction === "command"
      ) {
        const updatedHandler: RunOutcomeHandler = {
          ...existing,
          finishedAt,
          durationMs,
          outcome: mapCommandOutcome(handlerInput.result),
          nextAction: handlerInput.nextAction ?? null,
        };

        current.record.outcomeHandler = updatedHandler;
        current.activeHandler = null;
        activeSpinnerText = null;
        persistStep(state);

        view.renderOutcomeHandlerFinished({
          handlerAction: "command",
          branch: existing.branch,
          status: mapCommandResultToStepStatus(handlerInput.result),
          durationMs,
        });

        return;
      }

      if (
        handlerInput.handlerAction === "prompt" &&
        existing.handlerAction === "prompt"
      ) {
        const previousHumanWaitMs = existing.humanWaitMs;

        const { humanWaitMs, activeExecutionMs } = reconcilePromptTimings({
          existingHumanWaitMs: previousHumanWaitMs,
          eventHumanWaitMs: handlerInput.humanWaitMs,
          eventActiveExecutionMs: handlerInput.activeExecutionMs,
          eventDurationMs: durationMs,
        });

        let handlerStatus: PipelineStepStatus = "succeeded";

        if (handlerInput.result.ok) {
          current.record.outcomeHandler = {
            ...existing,
            finishedAt,
            durationMs,
            status: "succeeded",
            includedPreamble: handlerInput.includedPreamble,
            conversationId: handlerInput.result.conversationId,
            response: truncateHead(handlerInput.result.response),
            stderr: truncateTail(handlerInput.result.stderr),
            humanWaitMs,
            activeExecutionMs,
            failure: null,
            nextAction: handlerInput.nextAction ?? null,
          };
        } else {
          handlerStatus =
            handlerInput.result.kind === "interrupted"
              ? "interrupted"
              : "failed";

          current.record.outcomeHandler = {
            ...existing,
            finishedAt,
            durationMs,
            status: handlerStatus,
            includedPreamble: handlerInput.includedPreamble,
            humanWaitMs,
            activeExecutionMs,
            failure: mapPromptFailure(handlerInput.result),
            nextAction: handlerInput.nextAction ?? null,
          };
        }

        current.activeHandler = null;
        activeSpinnerText = null;
        persistStep(state);

        if (humanWaitMs > previousHumanWaitMs) {
          adjustTotalHumanWaitMs(humanWaitMs - previousHumanWaitMs);
        }

        view.renderOutcomeHandlerFinished({
          handlerAction: "prompt",
          branch: existing.branch,
          model: existing.model,
          slashCommands: existing.slashCommands,
          status: handlerStatus,
          durationMs,
          humanWaitMs,
        });
      }
    };

    const askAgentQuestion = (questionInput: AskAgentQuestionInput): void => {
      assertNotCompleted("askAgentQuestion");
      assertNoWaitingQuestion("askAgentQuestion");

      const { step, target } = requireActivePromptTarget("askAgentQuestion");

      if (step.stepType === "prompt" && step.summarizationStartedAt !== null) {
        throw new Error(
          `Cannot call askAgentQuestion: prompt step "${step.stepName}" is already summarizing.`
        );
      }

      const askedDate = now();
      const askedAt = askedDate.toISOString();

      const cappedPrecedingContext: CapturedText | null =
        questionInput.precedingContext !== null &&
        questionInput.precedingContext.length > 0
          ? truncateTail(questionInput.precedingContext)
          : null;

      const waitingRound: RunAgentQuestionRound = {
        round: questionInput.round,
        askedAt,
        precedingContext: cappedPrecedingContext,
        outcome: "waiting",
        questions: [...questionInput.questions],
      };

      const roundIndex = target.agentQuestions.length;
      target.agentQuestions.push(waitingRound);
      activeQuestion = {
        round: questionInput.round,
        roundIndex,
        askedAt,
        askedAtMs: askedDate.getTime(),
        precedingContext: cappedPrecedingContext,
      };
      persistStep(step);

      if (questionInput.attended) {
        view.pauseSpinner();
        view.renderAgentQuestionAsked({
          target: target.renderTarget,
          stepName: step.stepName,
          visit: step.visit,
          round: questionInput.round,
          questionCount: questionInput.questions.length,
          precedingContext:
            cappedPrecedingContext === null
              ? null
              : cappedPrecedingContext.text,
        });
      }
    };

    const resolveAgentQuestion = (
      resolveInput: ResolveAgentQuestionInput
    ): void => {
      assertNotCompleted("resolveAgentQuestion");

      if (activeQuestion === null) {
        throw new Error(
          "Cannot call resolveAgentQuestion: no Agent Question round is waiting."
        );
      }

      const { step, target } = requireActivePromptTarget(
        "resolveAgentQuestion"
      );

      const resolvedDate = now();
      const resolvedAt = resolvedDate.toISOString();

      const waitMs = Math.max(
        0,
        resolvedDate.getTime() - activeQuestion.askedAtMs
      );

      const { round, effectiveWaitMs } = buildResolvedAgentQuestionRound(
        activeQuestion,
        resolveInput,
        resolvedAt,
        waitMs
      );

      target.agentQuestions[activeQuestion.roundIndex] = round;
      activeQuestion = null;

      if (effectiveWaitMs > 0) {
        target.humanWaitMs = Math.max(0, target.humanWaitMs + effectiveWaitMs);
      }

      persistStep(step);

      if (effectiveWaitMs > 0) {
        adjustTotalHumanWaitMs(effectiveWaitMs);
      }

      if (
        (resolveInput.outcome === "answered" ||
          resolveInput.outcome === "declined") &&
        activeSpinnerText !== null
      ) {
        view.resumeSpinner(activeSpinnerText);
      }
    };

    const complete = (
      result: RunPipelineResult
    ): CompleteRunLifecycleResult => {
      assertNotCompleted("complete");
      completed = true;
      activeSpinnerText = null;

      const finishedDate = now();
      const durationMs = Math.max(0, finishedDate.getTime() - runStartedAtMs);
      const finishedAt = finishedDate.toISOString();
      const outcome = resolveRunCompletionOutcome(result);

      runStoreWrite(runId, (store, activeRunId) => {
        if (outcome.status === "failed") {
          store.completeRun(activeRunId, {
            status: "failed",
            finishedAt,
            durationMs,
            humanWaitMs: totalHumanWaitMs,
            failure: outcome.failure,
          });

          return;
        }

        store.completeRun(activeRunId, {
          status: outcome.status,
          finishedAt,
          durationMs,
          humanWaitMs: totalHumanWaitMs,
        });
      });

      view.renderCompletionFooter(result, {
        totalDurationMs: durationMs,
        runId,
        isDegraded: degraded,
      });

      return {
        durationMs,
        runId,
        isDegraded: degraded,
      };
    };

    const resolveActiveQuestionUnexpectedly = (
      context: Pick<
        UnexpectedFinalizationContext,
        "finishedAt" | "finishedAtMs"
      >
    ): void => {
      if (activeQuestion === null) {
        return;
      }

      const { target } = requireActivePromptTarget("finalizeUnexpected");
      const existingRound = target.agentQuestions[activeQuestion.roundIndex];

      const unansweredQuestions =
        existingRound?.outcome === "waiting"
          ? [...existingRound.questions]
          : [];

      const waitMs = Math.max(
        0,
        context.finishedAtMs - activeQuestion.askedAtMs
      );

      target.agentQuestions[activeQuestion.roundIndex] = {
        round: activeQuestion.round,
        askedAt: activeQuestion.askedAt,
        resolvedAt: context.finishedAt,
        precedingContext: activeQuestion.precedingContext,
        outcome: "interrupted",
        waitMs,
        questions: unansweredQuestions,
      };

      activeQuestion = null;

      if (waitMs > 0) {
        target.humanWaitMs = Math.max(0, target.humanWaitMs + waitMs);
        totalHumanWaitMs = Math.max(0, totalHumanWaitMs + waitMs);
      }
    };

    const finalizeUnexpected = (message: string): void => {
      if (completed) {
        return;
      }

      completed = true;
      activeSpinnerText = null;

      try {
        view.stopSpinner();
      } catch {
        // Ensure spinner cleanup errors never block Run Store finalization.
      }

      const finishedDate = now();
      const finishedAtMs = finishedDate.getTime();
      const finishedAt = finishedDate.toISOString();
      const durationMs = Math.max(0, finishedAtMs - runStartedAtMs);
      const isInterrupted = input.signal?.aborted === true;

      const context: UnexpectedFinalizationContext = {
        terminalStatus: isInterrupted ? "interrupted" : "failed",
        finishedAt,
        finishedAtMs,
        message,
      };

      const activeStepName = activeStep?.stepName ?? null;

      if (activeStep !== null) {
        resolveActiveQuestionUnexpectedly(context);

        if (activeStep.stepType === "prompt") {
          const stepDurationMs = Math.max(
            0,
            context.finishedAtMs - activeStep.startedAtMs
          );

          if (activeStep.detail.summarization?.status === "running") {
            activeStep.detail.summarization = {
              status: context.terminalStatus,
              model: activeStep.detail.summarization.model,
              startedAt: activeStep.detail.summarization.startedAt,
              finishedAt: context.finishedAt,
              failure: buildUnexpectedPromptFailure(context),
            };
          }

          activeStep.status = context.terminalStatus;
          activeStep.finishedAt = context.finishedAt;
          activeStep.durationMs = stepDurationMs;
          activeStep.detail.activeExecutionMs = Math.max(
            0,
            stepDurationMs - activeStep.detail.humanWaitMs
          );
        } else {
          finalizeActiveCommandStepUnexpectedly(activeStep, context);
        }

        persistStep(activeStep);
      }

      activeStep = null;
      activeQuestion = null;

      runStoreWrite(runId, (store, activeRunId) => {
        if (isInterrupted) {
          store.completeRun(activeRunId, {
            status: "interrupted",
            finishedAt: context.finishedAt,
            durationMs,
            humanWaitMs: totalHumanWaitMs,
          });

          return;
        }

        store.completeRun(activeRunId, {
          status: "failed",
          finishedAt: context.finishedAt,
          durationMs,
          humanWaitMs: totalHumanWaitMs,
          failure: {
            kind: "unexpected-error",
            stepName: activeStepName,
            message: context.message,
          },
        });
      });
    };

    const failUnexpected = (error: Error): void => {
      finalizeUnexpected(formatUnexpectedErrorMessage(error, options.redactor));
    };

    const disposeRun = (): void => {
      try {
        if (!completed) {
          finalizeUnexpected(FALLBACK_UNEXPECTED_ERROR_MESSAGE);

          return;
        }

        activeSpinnerText = null;
        view.stopSpinner();
      } catch {
        // Swallow secondary cleanup errors during disposal so stack unwinding
        // never replaces the original exception with a SuppressedError.
      }
    };

    const recordWorkspaceMetadata = (
      metadata: RunWorkspaceMetadataInput
    ): void => {
      assertNotCompleted("recordWorkspaceMetadata");
      runStoreWrite(runId, (store, activeRunId) => {
        store.setWorkspaceMetadata(activeRunId, metadata);
      });
    };

    return {
      get runId(): string | null {
        return runId;
      },
      recordWorkspaceMetadata,
      startPromptStep,
      finishPromptStep,
      startCommandStep,
      finishCommandStep,
      recordSharedConversation,
      recordPromptSession,
      startPromptSummarization,
      startCommandAttempt,
      finishCommandAttempt,
      startOutcomeHandler,
      finishOutcomeHandler,
      askAgentQuestion,
      resolveAgentQuestion,
      complete,
      failUnexpected,
      [Symbol.dispose]: disposeRun,
    };
  };

  const close = (): void => {
    if (ownedStore !== null) {
      ownedStore.close();
      ownedStore = null;
      activeStore = null;
    }
  };

  return {
    beginRun,
    isDegraded: () => degraded,
    get persistedRunCount(): number {
      return persistedRunCount;
    },
    close,
    [Symbol.dispose]: close,
  };
};
