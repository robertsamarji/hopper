import type { AgyPromptTurnFailure } from "./agy-runner.ts";
import type { CommandExecutionResult } from "./command-runner.ts";
import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import type {
  PipelineAgentQuestionTarget,
  PipelineEvent,
  PipelinePromptMainTurn,
  PipelinePromptSummarizationResult,
  RunPipelineResult,
} from "./pipeline-runner.ts";
import {
  RUN_CAPTURE_MAX_CHARS,
  RunStoreError,
  truncateHead,
  truncateTail,
} from "./run-store.ts";
import type {
  CapturedText,
  RunAgentQuestionRound,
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
  RunStepStatus,
  RunStore,
  RunTrigger,
  RunTriggerInput,
  UpsertRunStepInput,
} from "./run-store.ts";

export {
  RUN_CAPTURE_MAX_CHARS,
  truncateHead,
  truncateTail,
} from "./run-store.ts";

type RunCompletionOutcome =
  | { status: "succeeded" | "interrupted" }
  | { status: "failed"; failure: RunFailure };

interface CreateRunRecorderBaseOptions {
  store: RunStore;
  repo: string;
  projectRoot: string;
  pipelineName: string;
  conversation: RunConversationMode;
  issueContext: GitHubIssueContext;
  now?: () => Date;
  onWarning?: (message: string) => void;
}

export type CreateRunRecorderOptions = CreateRunRecorderBaseOptions &
  RunTriggerInput;

export interface RunRecorder {
  readonly runId: string | null;
  readonly onEvent: (event: PipelineEvent) => void;
  readonly complete: (result: RunPipelineResult) => void;
  readonly isDegraded: () => boolean;
}

interface ActiveStepStateBase {
  sequence: number;
  stepName: string;
  visit: number;
  status: RunStepStatus;
  startedAt: string;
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
  detail: RunCommandStepDetail;
}

type ActiveStepState = ActivePromptStepState | ActiveCommandStepState;

const defaultNow = (): Date => new Date();

export const createRunIssueSnapshot = (
  issueContext: GitHubIssueContext
): RunIssueSnapshot => ({
  number: issueContext.issue.number,
  title: issueContext.issue.title,
  url: issueContext.issue.url,
  labels: [...issueContext.issue.labels],
  issueType: issueContext.issue.issueType,
  parentNumber: issueContext.parent?.number ?? null,
});

const mapPromptFailure = (failure: AgyPromptTurnFailure): RunPromptFailure => ({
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

const findCommandAttempt = (
  state: ActiveCommandStepState,
  attemptNumber: number
): RunCommandAttempt | undefined =>
  state.detail.attempts.find((entry) => entry.attempt === attemptNumber);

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

interface ReconciledPromptTimings {
  humanWaitMs: number;
  activeExecutionMs: number;
}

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

interface MutablePromptTarget {
  conversationId: string | null;
  humanWaitMs: number;
  agentQuestions: RunAgentQuestionRound[];
}

const resolveMutablePromptTarget = (
  state: ActiveStepState,
  target: PipelineAgentQuestionTarget
): MutablePromptTarget | null => {
  if (target.kind === "prompt-step" && state.stepType === "prompt") {
    return state.detail;
  }

  if (target.kind === "outcome-handler" && state.stepType === "command") {
    const attempt = findCommandAttempt(state, target.attempt);

    if (attempt?.outcomeHandler?.handlerAction === "prompt") {
      return attempt.outcomeHandler;
    }
  }

  return null;
};

const updateOutcomeHandlerFinished = (
  existing: RunOutcomeHandler,
  event: Extract<PipelineEvent, { type: "outcome-handler-finished" }>
): RunOutcomeHandler => {
  if (
    event.handlerAction === "command" &&
    existing.handlerAction === "command"
  ) {
    return {
      ...existing,
      finishedAt: event.at,
      durationMs: event.durationMs,
      outcome: mapCommandOutcome(event.result),
      nextAction: event.nextAction ?? null,
    };
  }

  if (event.handlerAction === "prompt" && existing.handlerAction === "prompt") {
    const { humanWaitMs, activeExecutionMs } = reconcilePromptTimings({
      existingHumanWaitMs: existing.humanWaitMs,
      eventHumanWaitMs: event.humanWaitMs,
      eventActiveExecutionMs: event.activeExecutionMs,
      eventDurationMs: event.durationMs,
    });

    if (event.result.ok) {
      return {
        ...existing,
        finishedAt: event.at,
        durationMs: event.durationMs,
        status: "succeeded",
        includedPreamble: event.includedPreamble,
        conversationId: event.result.conversationId,
        response: truncateHead(event.result.response),
        stderr: truncateTail(event.result.stderr),
        humanWaitMs,
        activeExecutionMs,
        failure: null,
        nextAction: event.nextAction ?? null,
      };
    }

    const status: RunStepStatus =
      event.result.kind === "interrupted" ? "interrupted" : "failed";

    return {
      ...existing,
      finishedAt: event.at,
      durationMs: event.durationMs,
      status,
      includedPreamble: event.includedPreamble,
      humanWaitMs,
      activeExecutionMs,
      failure: mapPromptFailure(event.result),
      nextAction: event.nextAction ?? null,
    };
  }

  return existing;
};

export const formatRunStoreDegradationWarning = (
  trigger: RunTrigger,
  error: RunStoreError
): string => {
  const scopeLabel = trigger === "flow" ? "Flow" : "Run";

  return `Run Store persistence disabled for this ${scopeLabel} (${error.reason}): ${error.message}`;
};

const capPrecedingContext = (
  precedingContext: CapturedText | null
): CapturedText | null => {
  if (
    precedingContext === null ||
    precedingContext.text.length <= RUN_CAPTURE_MAX_CHARS
  ) {
    return precedingContext;
  }

  const capped = truncateTail(precedingContext.text);

  return {
    text: capped.text,
    truncated: true,
    omittedChars: capped.omittedChars + precedingContext.omittedChars,
  };
};

const capAgentQuestionRound = (
  round: RunAgentQuestionRound
): RunAgentQuestionRound => ({
  ...round,
  precedingContext: capPrecedingContext(round.precedingContext),
});

const getRoundWaitMs = (round: RunAgentQuestionRound): number =>
  "waitMs" in round ? round.waitMs : 0;

interface UpsertAgentQuestionRoundResult {
  previousWaitMs: number;
}

const upsertAgentQuestionRound = (
  rounds: RunAgentQuestionRound[],
  round: RunAgentQuestionRound
): UpsertAgentQuestionRoundResult => {
  const cappedRound = capAgentQuestionRound(round);

  const existingIndex = rounds.findIndex(
    (entry) => entry.round === cappedRound.round
  );

  if (existingIndex === -1) {
    rounds.push(cappedRound);

    return { previousWaitMs: 0 };
  }

  const existing = rounds[existingIndex];
  const previousWaitMs = existing === undefined ? 0 : getRoundWaitMs(existing);
  rounds[existingIndex] = cappedRound;

  return { previousWaitMs };
};

export const createRunRecorder = (
  options: CreateRunRecorderOptions
): RunRecorder => {
  const now = options.now ?? defaultNow;
  const startedDate = now();
  const startedAtMs = startedDate.getTime();
  const stepsBySequence = new Map<number, ActiveStepState>();

  let degraded = false;
  let runId: string | null = null;
  let totalHumanWaitMs = 0;

  const enterDegradedMode = (error: RunStoreError): void => {
    if (degraded) {
      return;
    }

    degraded = true;
    options.onWarning?.(
      formatRunStoreDegradationWarning(options.trigger, error)
    );
  };

  const runStoreWrite = (action: (activeRunId: string) => void): void => {
    if (degraded || runId === null) {
      return;
    }

    try {
      action(runId);
    } catch (error) {
      if (error instanceof RunStoreError) {
        enterDegradedMode(error);

        return;
      }

      throw error;
    }
  };

  const triggerInput: RunTriggerInput =
    options.trigger === "flow"
      ? { trigger: "flow", flowId: options.flowId }
      : { trigger: "issue" };

  try {
    const header = options.store.createRun({
      repo: options.repo,
      projectRoot: options.projectRoot,
      pipelineName: options.pipelineName,
      conversation: options.conversation,
      ...triggerInput,
      issue: createRunIssueSnapshot(options.issueContext),
      startedAt: startedDate.toISOString(),
    });

    runId = header.id;
  } catch (error) {
    if (error instanceof RunStoreError) {
      enterDegradedMode(error);
    } else {
      throw error;
    }
  }

  const persistStep = (state: ActiveStepState): void => {
    runStoreWrite((activeRunId) => {
      options.store.upsertRunStep(activeRunId, toUpsertStepInput(state));
    });
  };

  const adjustTotalHumanWaitMs = (deltaMs: number): void => {
    if (deltaMs === 0) {
      return;
    }

    totalHumanWaitMs = Math.max(0, totalHumanWaitMs + deltaMs);
    runStoreWrite((activeRunId) => {
      options.store.setHumanWaitMs(activeRunId, totalHumanWaitMs);
    });
  };

  const handleStepStarted = (
    event: Extract<PipelineEvent, { type: "step-started" }>
  ): void => {
    if (event.stepType === "prompt") {
      const state: ActivePromptStepState = {
        stepType: "prompt",
        sequence: event.sequence,
        stepName: event.stepName,
        visit: event.visit,
        status: "running",
        startedAt: event.at,
        finishedAt: null,
        durationMs: null,
        summarizationStartedAt: null,
        detail: {
          stepType: "prompt",
          model: event.model,
          permissions: event.permissions,
          promptSource: event.promptSource,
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

      stepsBySequence.set(event.sequence, state);
      persistStep(state);

      return;
    }

    const state: ActiveCommandStepState = {
      stepType: "command",
      sequence: event.sequence,
      stepName: event.stepName,
      visit: event.visit,
      status: "running",
      startedAt: event.at,
      finishedAt: null,
      durationMs: null,
      detail: {
        stepType: "command",
        maxRetries: event.maxRetries,
        attempts: [],
        transition: null,
      },
    };

    stepsBySequence.set(event.sequence, state);
    persistStep(state);
  };

  const handlePromptSummarizationStarted = (
    event: Extract<PipelineEvent, { type: "prompt-summarization-started" }>
  ): void => {
    const state = stepsBySequence.get(event.sequence);

    if (state === undefined || state.stepType !== "prompt") {
      return;
    }

    state.summarizationStartedAt = event.at;
    applyMainTurnToPromptDetail(state.detail, event.mainTurn);
    state.detail.summarization = {
      status: "running",
      model: event.model,
      startedAt: event.at,
    };
    persistStep(state);
  };

  const handleCommandAttemptStarted = (
    event: Extract<PipelineEvent, { type: "command-attempt-started" }>
  ): void => {
    const state = stepsBySequence.get(event.sequence);

    if (state === undefined || state.stepType !== "command") {
      return;
    }

    state.detail.attempts.push({
      attempt: event.attempt,
      maxAttempts: event.maxAttempts,
      command: event.command,
      startedAt: event.at,
      finishedAt: null,
      durationMs: null,
      outcome: { status: "running" },
      outcomeHandler: null,
    });
    persistStep(state);
  };

  const handleCommandAttemptFinished = (
    event: Extract<PipelineEvent, { type: "command-attempt-finished" }>
  ): void => {
    const state = stepsBySequence.get(event.sequence);

    if (state === undefined || state.stepType !== "command") {
      return;
    }

    const attempt = findCommandAttempt(state, event.attempt);

    if (attempt === undefined) {
      return;
    }

    attempt.finishedAt = event.at;
    attempt.durationMs = event.durationMs;
    attempt.outcome = mapCommandOutcome(event.result);
    persistStep(state);
  };

  const handleOutcomeHandlerStarted = (
    event: Extract<PipelineEvent, { type: "outcome-handler-started" }>
  ): void => {
    const state = stepsBySequence.get(event.sequence);

    if (state === undefined || state.stepType !== "command") {
      return;
    }

    const attempt = findCommandAttempt(state, event.attempt);

    if (attempt === undefined) {
      return;
    }

    attempt.outcomeHandler =
      event.handlerAction === "command"
        ? {
            handlerAction: "command",
            branch: event.branch,
            command: event.command,
            startedAt: event.at,
            finishedAt: null,
            durationMs: null,
            outcome: { status: "running" },
            nextAction: null,
          }
        : {
            handlerAction: "prompt",
            branch: event.branch,
            model: event.model,
            permissions: event.permissions,
            promptSource: event.promptSource,
            startedAt: event.at,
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

    persistStep(state);
  };

  const handleOutcomeHandlerFinished = (
    event: Extract<PipelineEvent, { type: "outcome-handler-finished" }>
  ): void => {
    const state = stepsBySequence.get(event.sequence);

    if (state === undefined || state.stepType !== "command") {
      return;
    }

    const attempt = findCommandAttempt(state, event.attempt);

    if (attempt === undefined || attempt.outcomeHandler === null) {
      return;
    }

    const previousHandler = attempt.outcomeHandler;

    const previousHumanWaitMs =
      previousHandler.handlerAction === "prompt"
        ? previousHandler.humanWaitMs
        : 0;

    attempt.outcomeHandler = updateOutcomeHandlerFinished(
      previousHandler,
      event
    );
    persistStep(state);

    if (
      attempt.outcomeHandler.handlerAction === "prompt" &&
      attempt.outcomeHandler.humanWaitMs > previousHumanWaitMs
    ) {
      adjustTotalHumanWaitMs(
        attempt.outcomeHandler.humanWaitMs - previousHumanWaitMs
      );
    }
  };

  const handlePromptSessionEstablished = (
    event: Extract<PipelineEvent, { type: "prompt-session-established" }>
  ): void => {
    const state = stepsBySequence.get(event.sequence);

    if (state === undefined) {
      return;
    }

    const promptTarget = resolveMutablePromptTarget(state, event.target);

    if (promptTarget !== null) {
      promptTarget.conversationId = event.conversationId;
      persistStep(state);
    }
  };

  const handleAgentQuestionAsked = (
    event: Extract<PipelineEvent, { type: "agent-question-asked" }>
  ): void => {
    const state = stepsBySequence.get(event.sequence);

    if (state === undefined) {
      return;
    }

    const promptTarget = resolveMutablePromptTarget(state, event.target);

    if (promptTarget !== null) {
      upsertAgentQuestionRound(promptTarget.agentQuestions, event.round);
      persistStep(state);
    }
  };

  const handleAgentQuestionResolved = (
    event: Extract<PipelineEvent, { type: "agent-question-resolved" }>
  ): void => {
    const state = stepsBySequence.get(event.sequence);

    if (state === undefined) {
      return;
    }

    const promptTarget = resolveMutablePromptTarget(state, event.target);

    if (promptTarget === null) {
      return;
    }

    const roundWaitMs = getRoundWaitMs(event.round);

    const { previousWaitMs } = upsertAgentQuestionRound(
      promptTarget.agentQuestions,
      event.round
    );

    const deltaWaitMs = roundWaitMs - previousWaitMs;

    promptTarget.humanWaitMs = Math.max(
      0,
      promptTarget.humanWaitMs + deltaWaitMs
    );
    persistStep(state);
    adjustTotalHumanWaitMs(deltaWaitMs);
  };

  const handleStepFinished = (
    event: Extract<PipelineEvent, { type: "step-finished" }>
  ): void => {
    const state = stepsBySequence.get(event.sequence);

    if (state === undefined) {
      return;
    }

    state.status = event.status;
    state.finishedAt = event.at;
    state.durationMs = event.durationMs;

    let humanWaitDelta = 0;

    if (event.stepType === "prompt" && state.stepType === "prompt") {
      state.detail.includedPreamble = event.includedPreamble;

      const previousHumanWaitMs = state.detail.humanWaitMs;

      const { humanWaitMs, activeExecutionMs } = reconcilePromptTimings({
        existingHumanWaitMs: previousHumanWaitMs,
        eventHumanWaitMs: event.humanWaitMs,
        eventActiveExecutionMs: event.activeExecutionMs,
        eventDurationMs: event.durationMs,
      });

      state.detail.humanWaitMs = humanWaitMs;
      state.detail.activeExecutionMs = activeExecutionMs;

      if (humanWaitMs > previousHumanWaitMs) {
        humanWaitDelta = humanWaitMs - previousHumanWaitMs;
      }

      if (event.mainTurn !== null) {
        applyMainTurnToPromptDetail(state.detail, event.mainTurn);
      }

      state.detail.failure =
        event.failure === null ? null : mapPromptFailure(event.failure);

      if (event.summarization !== null) {
        state.detail.summarization = mapSummarizationResult(
          event.summarization,
          state.summarizationStartedAt ?? event.at,
          event.at
        );
      }
    } else if (event.stepType === "command" && state.stepType === "command") {
      state.detail.transition = event.transition;
    }

    persistStep(state);

    if (humanWaitDelta > 0) {
      adjustTotalHumanWaitMs(humanWaitDelta);
    }
  };

  const onEvent = (event: PipelineEvent): void => {
    if (degraded || runId === null) {
      return;
    }

    switch (event.type) {
      case "step-started": {
        handleStepStarted(event);

        return;
      }

      case "shared-conversation-established": {
        runStoreWrite((activeRunId) => {
          options.store.setSharedConversationId(
            activeRunId,
            event.conversationId
          );
        });

        return;
      }

      case "prompt-session-established": {
        handlePromptSessionEstablished(event);

        return;
      }

      case "agent-question-asked": {
        handleAgentQuestionAsked(event);

        return;
      }

      case "agent-question-resolved": {
        handleAgentQuestionResolved(event);

        return;
      }

      case "prompt-summarization-started": {
        handlePromptSummarizationStarted(event);

        return;
      }

      case "command-attempt-started": {
        handleCommandAttemptStarted(event);

        return;
      }

      case "command-attempt-finished": {
        handleCommandAttemptFinished(event);

        return;
      }

      case "outcome-handler-started": {
        handleOutcomeHandlerStarted(event);

        return;
      }

      case "outcome-handler-finished": {
        handleOutcomeHandlerFinished(event);

        return;
      }

      case "step-finished": {
        handleStepFinished(event);
        break;
      }

      default: {
        break;
      }
    }
  };

  const complete = (result: RunPipelineResult): void => {
    if (degraded || runId === null) {
      return;
    }

    const finishedDate = now();
    const durationMs = Math.max(0, finishedDate.getTime() - startedAtMs);
    const finishedAt = finishedDate.toISOString();
    const outcome = resolveRunCompletionOutcome(result);

    runStoreWrite((activeRunId) => {
      if (outcome.status === "failed") {
        options.store.completeRun(activeRunId, {
          status: "failed",
          finishedAt,
          durationMs,
          humanWaitMs: totalHumanWaitMs,
          failure: outcome.failure,
        });

        return;
      }

      options.store.completeRun(activeRunId, {
        status: outcome.status,
        finishedAt,
        durationMs,
        humanWaitMs: totalHumanWaitMs,
      });
    });
  };

  return {
    get runId(): string | null {
      return runId;
    },
    onEvent,
    complete,
    isDegraded: () => degraded,
  };
};
