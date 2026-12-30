import type { CommandExecutionResult } from "./command-runner.ts";
import type {
  OutcomeHandlerBranch,
  PipelineCommandStepTransition,
  PipelineStepStatus,
  RunPipelineFailure,
  RunPipelineResult,
} from "./pipeline-runner.ts";
import type { SecretRedactor } from "./redaction.ts";
import { formatDurationMs } from "./run-presentation.ts";
import type { RunConversationMode } from "./run-store.ts";

const FAILURE_EXCERPT_MAX_LINES = 15;
const LINE_SPLIT_PATTERN = /\r?\n/u;

export interface RunProgressSpinner {
  start: (text?: string) => void;
  stop: (text?: string) => void;
  update: (text: string) => void;
}

export type RunProgressSpinnerFactory = (text?: string) => RunProgressSpinner;

export interface RunStartHeader {
  issueNumber: number;
  issueTitle: string;
  issueUrl: string;
  parentNumber: number | null;
  parentTitle: string | null;
  pipelineName: string;
  conversation: RunConversationMode;
  runId: string | null;
}

export interface RunCompletionFooterMeta {
  totalDurationMs: number;
  runId: string | null;
  isDegraded: boolean;
}

export type RunProgressMode =
  | { kind: "issue" }
  | { kind: "flow"; index: number; total: number };

export interface CreateRunProgressViewOptions {
  stdout: (line: string) => void;
  isTTY: boolean;
  spinner?: RunProgressSpinnerFactory;
  redactor?: SecretRedactor;
  mode?: RunProgressMode;
}

export type RenderStepStartedInput =
  | {
      stepType: "prompt";
      stepName: string;
      visit: number;
      model: string;
      slashCommands?: readonly string[];
    }
  | {
      stepType: "command";
      stepName: string;
      visit: number;
    };

export interface RenderPromptSummarizationStartedInput {
  stepName: string;
  visit: number;
  model: string;
}

export interface RenderCommandAttemptStartedInput {
  stepName: string;
  visit: number;
  attempt: number;
  maxAttempts: number;
  command: string;
}

export interface RenderCommandAttemptFinishedInput {
  attempt: number;
  maxAttempts: number;
  result: CommandExecutionResult;
  durationMs: number;
}

export type RenderOutcomeHandlerStartedInput =
  | {
      handlerAction: "prompt";
      stepName: string;
      visit: number;
      branch: OutcomeHandlerBranch;
      model: string;
      slashCommands?: readonly string[];
    }
  | {
      handlerAction: "command";
      stepName: string;
      visit: number;
      branch: OutcomeHandlerBranch;
    };

export type RenderOutcomeHandlerFinishedInput =
  | {
      handlerAction: "prompt";
      branch: OutcomeHandlerBranch;
      model: string;
      slashCommands?: readonly string[];
      status: PipelineStepStatus;
      durationMs: number;
      humanWaitMs: number;
    }
  | {
      handlerAction: "command";
      branch: OutcomeHandlerBranch;
      status: PipelineStepStatus;
      durationMs: number;
    };

export type RenderAgentQuestionTarget =
  | { kind: "prompt-step" }
  | {
      kind: "outcome-handler";
      attempt: number;
      maxAttempts: number;
      branch: OutcomeHandlerBranch;
    };

export interface RenderAgentQuestionAskedInput {
  target: RenderAgentQuestionTarget;
  stepName: string;
  visit: number;
  round: number;
  questionCount: number;
  precedingContext: string | null;
}

export interface RenderPromptSummarizationSummary {
  status: PipelineStepStatus;
  model: string;
}

export type RenderStepFinishedInput =
  | {
      stepType: "prompt";
      stepName: string;
      visit: number;
      model: string;
      slashCommands?: readonly string[];
      status: PipelineStepStatus;
      durationMs: number;
      humanWaitMs: number;
      summarization: RenderPromptSummarizationSummary | null;
    }
  | {
      stepType: "command";
      stepName: string;
      visit: number;
      status: PipelineStepStatus;
      durationMs: number;
      transition: PipelineCommandStepTransition;
    };

export interface RunProgressView {
  readonly renderStartHeader: (header: RunStartHeader) => void;
  readonly renderStepStarted: (input: RenderStepStartedInput) => string;
  readonly renderPromptSummarizationStarted: (
    input: RenderPromptSummarizationStartedInput
  ) => string;
  readonly renderCommandAttemptStarted: (
    input: RenderCommandAttemptStartedInput
  ) => string;
  readonly renderCommandAttemptFinished: (
    input: RenderCommandAttemptFinishedInput
  ) => void;
  readonly renderOutcomeHandlerStarted: (
    input: RenderOutcomeHandlerStartedInput
  ) => string;
  readonly renderOutcomeHandlerFinished: (
    input: RenderOutcomeHandlerFinishedInput
  ) => void;
  readonly renderAgentQuestionAsked: (
    input: RenderAgentQuestionAskedInput
  ) => void;
  readonly renderStepFinished: (input: RenderStepFinishedInput) => void;
  readonly renderCompletionFooter: (
    result: RunPipelineResult,
    meta: RunCompletionFooterMeta
  ) => void;
  readonly pauseSpinner: () => void;
  readonly resumeSpinner: (text: string) => void;
  readonly stopSpinner: () => void;
}

export const formatFailureExcerpt = (
  text: string,
  maxLines: number = FAILURE_EXCERPT_MAX_LINES
): string[] => {
  if (text.trim().length === 0) {
    return [];
  }

  const rawLines = text.split(LINE_SPLIT_PATTERN);

  while (rawLines.length > 0 && (rawLines.at(-1) ?? "").trim().length === 0) {
    rawLines.pop();
  }

  while (rawLines.length > 0 && (rawLines[0] ?? "").trim().length === 0) {
    rawLines.shift();
  }

  if (rawLines.length === 0) {
    return [];
  }

  if (rawLines.length <= maxLines) {
    return rawLines;
  }

  const omitted = rawLines.length - maxLines;
  const noun = omitted === 1 ? "line" : "lines";

  return [
    `... (${omitted} earlier ${noun} omitted)`,
    ...rawLines.slice(rawLines.length - maxLines),
  ];
};

export const mapCommandResultToStepStatus = (
  result: CommandExecutionResult
): PipelineStepStatus => {
  if (result.status === "succeeded") {
    return "succeeded";
  }

  if (result.status === "interrupted") {
    return "interrupted";
  }

  return "failed";
};

const statusGlyph = (status: PipelineStepStatus): string => {
  if (status === "succeeded") {
    return "✓";
  }

  if (status === "interrupted") {
    return "⊘";
  }

  return "✗";
};

const commandOutcomeSummary = (result: CommandExecutionResult): string => {
  if (result.status === "succeeded") {
    return "exit 0";
  }

  if (result.status === "failed") {
    if (result.signal !== null) {
      return `signal ${result.signal}`;
    }

    return `exit ${result.exitCode ?? 1}`;
  }

  if (result.status === "timed_out") {
    return `timed out after ${result.timeoutSeconds}s`;
  }

  if (result.status === "interrupted") {
    return "interrupted";
  }

  return "error";
};

const formatStepLabel = (stepName: string, visit: number): string =>
  visit > 1 ? `${stepName} (visit #${visit})` : stepName;

const formatPromptKindLabel = (
  model: string,
  slashCommands?: readonly string[]
): string => {
  if (slashCommands !== undefined && slashCommands.length > 0) {
    return `prompt · ${model} · ${slashCommands.join(" ")}`;
  }

  return `prompt · ${model}`;
};

const formatDurationWithWait = (
  durationMs: number,
  humanWaitMs: number
): string => {
  const wall = formatDurationMs(durationMs);

  if (humanWaitMs > 0) {
    return `${wall}, ${formatDurationMs(humanWaitMs)} wait`;
  }

  return wall;
};

const formatAgentQuestionHeader = (
  input: RenderAgentQuestionAskedInput
): string => {
  const questionNoun =
    input.questionCount === 1
      ? "Agent has a question"
      : `Agent has ${input.questionCount} questions`;

  if (input.target.kind === "prompt-step") {
    const qualifiers: string[] = [];

    if (input.visit > 1) {
      qualifiers.push(`visit #${input.visit}`);
    }

    if (input.round > 1) {
      qualifiers.push(`round ${input.round}`);
    }

    const suffix = qualifiers.length > 0 ? ` (${qualifiers.join(", ")})` : "";

    return `? ${input.stepName}${suffix}: ${questionNoun}`;
  }

  const stepLabel = formatStepLabel(input.stepName, input.visit);
  const handlerQualifiers: string[] = [];

  if (input.target.maxAttempts > 1) {
    handlerQualifiers.push(
      `attempt ${input.target.attempt}/${input.target.maxAttempts}`
    );
  }

  if (input.round > 1) {
    handlerQualifiers.push(`round ${input.round}`);
  }

  const handlerSuffix =
    handlerQualifiers.length > 0 ? ` (${handlerQualifiers.join(", ")})` : "";

  return `? ${stepLabel} › ${input.target.branch}${handlerSuffix}: ${questionNoun}`;
};

const extractCommandExcerptSource = (
  result: CommandExecutionResult
): string => {
  if (result.stderr.trim().length > 0) {
    return result.stderr;
  }

  if (result.stdout.trim().length > 0) {
    return result.stdout;
  }

  if (result.status === "error") {
    return result.errorMessage;
  }

  return "";
};

const extractFailureExcerptSource = (failure: RunPipelineFailure): string => {
  switch (failure.kind) {
    case "command-step-stopped":
    case "retry-exhausted": {
      return extractCommandExcerptSource(failure.commandResult);
    }

    case "outcome-handler-failed": {
      if (failure.handlerAction === "command") {
        return extractCommandExcerptSource(failure.commandResult);
      }

      return failure.failure.excerpt ?? "";
    }

    case "prompt-step-failed":
    case "prompt-summarization-failed": {
      return failure.failure.excerpt ?? "";
    }

    case "workspace-failed": {
      return failure.excerpt ?? "";
    }

    case "issue-fetch-failed":
    case "interrupted":
    case "jump-limit-exceeded":
    case "invalid-jump-target": {
      return "";
    }

    default: {
      return "";
    }
  }
};

const formatRecoveryHint = (
  result: RunPipelineResult,
  runId: string | null
): string | null => {
  if (result.ok || runId === null || !("issueContext" in result)) {
    return null;
  }

  const issueNumber = result.issueContext.issue.number;

  if (result.kind === "workspace-failed") {
    const lastCompletedStep = result.completedSteps.at(-1);

    if (lastCompletedStep !== undefined) {
      return `Replay final step with: hopper issue ${issueNumber} --resume --from-step ${lastCompletedStep.stepName}`;
    }
  }

  return `Resume with: hopper issue ${issueNumber} --resume`;
};

export const createRunProgressView = (
  options: CreateRunProgressViewOptions
): RunProgressView => {
  const { stdout, isTTY, spinner: spinnerFactory, redactor } = options;
  const mode: RunProgressMode = options.mode ?? { kind: "issue" };

  let activeSpinner: RunProgressSpinner | null = null;

  const redact = (text: string): string =>
    redactor === undefined ? text : redactor.redact(text);

  const stopSpinnerInternal = (clearWithEmptyString: boolean): void => {
    if (activeSpinner === null) {
      return;
    }

    if (clearWithEmptyString) {
      activeSpinner.stop("");
    } else {
      activeSpinner.stop();
    }

    activeSpinner = null;
  };

  const pauseSpinner = (): void => {
    stopSpinnerInternal(true);
  };

  const stopSpinner = (): void => {
    stopSpinnerInternal(false);
  };

  const startOrUpdateSpinner = (text: string): void => {
    if (!isTTY || spinnerFactory === undefined) {
      return;
    }

    if (activeSpinner === null) {
      activeSpinner = spinnerFactory(text);
      activeSpinner.start(text);
    } else {
      activeSpinner.update(text);
    }
  };

  const showActiveStatus = (text: string): string => {
    if (isTTY && spinnerFactory !== undefined) {
      startOrUpdateSpinner(text);

      return text;
    }

    stdout(text);

    return text;
  };

  const resumeSpinner = (text: string): void => {
    startOrUpdateSpinner(text);
  };

  const renderStartHeader = (header: RunStartHeader): void => {
    const issuePrefix =
      mode.kind === "flow" ? `[${mode.index}/${mode.total}] ` : "";

    stdout(`${issuePrefix}Issue #${header.issueNumber}: ${header.issueTitle}`);
    stdout(header.issueUrl);

    if (header.parentNumber !== null) {
      const parentSuffix =
        header.parentTitle !== null && header.parentTitle.length > 0
          ? `: ${header.parentTitle}`
          : "";

      stdout(`Parent: #${header.parentNumber}${parentSuffix}`);
    }

    if (mode.kind === "issue") {
      stdout(`Pipeline: ${header.pipelineName} (${header.conversation})`);
    }

    if (header.runId === null) {
      stdout("Run: unavailable (Run Store degraded)");
    } else {
      stdout(`Run: ${header.runId}`);
    }

    stdout("");
  };

  const renderStepStarted = (input: RenderStepStartedInput): string => {
    const stepLabel = formatStepLabel(input.stepName, input.visit);

    const kindLabel =
      input.stepType === "prompt"
        ? formatPromptKindLabel(input.model, input.slashCommands)
        : "command";

    return showActiveStatus(
      isTTY ? `${stepLabel} (${kindLabel})...` : `▸ ${stepLabel} (${kindLabel})`
    );
  };

  const renderPromptSummarizationStarted = (
    input: RenderPromptSummarizationStartedInput
  ): string => {
    const stepLabel = formatStepLabel(input.stepName, input.visit);

    return showActiveStatus(
      isTTY
        ? `${stepLabel}: summarizing (${input.model})...`
        : `  ▸ summarizing (${input.model})`
    );
  };

  const renderCommandAttemptStarted = (
    input: RenderCommandAttemptStartedInput
  ): string => {
    const stepLabel = formatStepLabel(input.stepName, input.visit);
    const safeCommand = redact(input.command);

    if (input.maxAttempts > 1) {
      return showActiveStatus(
        isTTY
          ? `${stepLabel}: attempt ${input.attempt}/${input.maxAttempts} ($ ${safeCommand})...`
          : `  ▸ attempt ${input.attempt}/${input.maxAttempts}: $ ${safeCommand}`
      );
    }

    return showActiveStatus(
      isTTY ? `${stepLabel}: $ ${safeCommand}...` : `  ▸ $ ${safeCommand}`
    );
  };

  const renderCommandAttemptFinished = (
    input: RenderCommandAttemptFinishedInput
  ): void => {
    if (input.maxAttempts <= 1) {
      return;
    }

    stopSpinner();

    const glyph = statusGlyph(mapCommandResultToStepStatus(input.result));
    const summary = commandOutcomeSummary(input.result);
    const duration = formatDurationMs(input.durationMs);

    stdout(
      `  ${glyph} attempt ${input.attempt}/${input.maxAttempts} (${summary}, ${duration})`
    );
  };

  const renderOutcomeHandlerStarted = (
    input: RenderOutcomeHandlerStartedInput
  ): string => {
    const handlerDesc =
      input.handlerAction === "prompt"
        ? `${input.branch} (${formatPromptKindLabel(input.model, input.slashCommands)})`
        : `${input.branch} (command)`;

    const stepLabel = formatStepLabel(input.stepName, input.visit);

    return showActiveStatus(
      isTTY ? `${stepLabel}: ${handlerDesc}...` : `  ▸ ${handlerDesc}`
    );
  };

  const renderOutcomeHandlerFinished = (
    input: RenderOutcomeHandlerFinishedInput
  ): void => {
    stopSpinner();

    const handlerDesc =
      input.handlerAction === "prompt"
        ? `${input.branch} (${formatPromptKindLabel(input.model, input.slashCommands)})`
        : `${input.branch} (command)`;

    const glyph = statusGlyph(input.status);

    const durationText =
      input.handlerAction === "prompt"
        ? formatDurationWithWait(input.durationMs, input.humanWaitMs)
        : formatDurationMs(input.durationMs);

    stdout(`  ${glyph} ${handlerDesc} (${durationText})`);
  };

  const renderAgentQuestionAsked = (
    input: RenderAgentQuestionAskedInput
  ): void => {
    if (
      input.precedingContext !== null &&
      input.precedingContext.trim().length > 0
    ) {
      stdout(redact(input.precedingContext.trim()));
    }

    stdout(formatAgentQuestionHeader(input));
  };

  const renderStepFinished = (input: RenderStepFinishedInput): void => {
    stopSpinner();

    const stepLabel = formatStepLabel(input.stepName, input.visit);

    const kindLabel =
      input.stepType === "prompt"
        ? formatPromptKindLabel(input.model, input.slashCommands)
        : "command";

    if (input.stepType === "prompt" && input.summarization !== null) {
      const sumGlyph = statusGlyph(input.summarization.status);

      stdout(`  ${sumGlyph} summary (${input.summarization.model})`);
    }

    const glyph = statusGlyph(input.status);

    const durationText =
      input.stepType === "prompt"
        ? formatDurationWithWait(input.durationMs, input.humanWaitMs)
        : formatDurationMs(input.durationMs);

    stdout(`${glyph} ${stepLabel} (${kindLabel}, ${durationText})`);

    if (input.stepType === "command" && input.transition.action === "jump") {
      stdout(`  ↳ jump -> ${input.transition.target}`);
    }
  };

  const renderCompletionFooter = (
    result: RunPipelineResult,
    meta: RunCompletionFooterMeta
  ): void => {
    stopSpinner();

    if (!result.ok && result.kind !== "interrupted") {
      stdout("");
      stdout(`Failure: ${redact(result.message)}`);

      const rawExcerptSource = extractFailureExcerptSource(result);
      const excerptLines = formatFailureExcerpt(redact(rawExcerptSource));

      for (const line of excerptLines) {
        stdout(`  | ${line}`);
      }
    }

    const recoveryHint = formatRecoveryHint(result, meta.runId);

    if (mode.kind === "flow") {
      const duration = formatDurationMs(meta.totalDurationMs);
      const runIdSuffix = meta.runId === null ? "" : ` [${meta.runId}]`;

      stdout("");

      if (result.ok) {
        stdout(`✓ Run succeeded (${duration})${runIdSuffix}`);

        return;
      }

      if (result.kind === "interrupted") {
        stdout(`⊘ Run interrupted (${duration})${runIdSuffix}`);

        if (recoveryHint !== null) {
          stdout(recoveryHint);
        }

        return;
      }

      const stepLocation =
        "stepName" in result && result.stepName !== null
          ? ` at ${result.stepName}`
          : "";

      stdout(`✗ Run failed${stepLocation} (${duration})${runIdSuffix}`);

      if (recoveryHint !== null) {
        stdout(recoveryHint);
      }

      return;
    }

    let finalStatus: "succeeded" | "failed" | "interrupted" = "succeeded";

    if (!result.ok) {
      finalStatus = result.kind === "interrupted" ? "interrupted" : "failed";
    }

    stdout("");
    stdout(`Status: ${finalStatus}`);

    if (!result.ok && "stepName" in result && result.stepName !== null) {
      stdout(`Step: ${result.stepName}`);
    }

    stdout(`Duration: ${formatDurationMs(meta.totalDurationMs)}`);

    if (meta.runId !== null) {
      stdout(`Run ID: ${meta.runId}`);
      stdout(`Inspect with: hopper runs show ${meta.runId}`);
    }

    if (recoveryHint !== null) {
      stdout(recoveryHint);
    }

    if (meta.isDegraded) {
      stdout(
        "Note: Run Store persistence was degraded for this Run; saved Run Store records may be incomplete or unavailable."
      );
    }
  };

  return {
    renderStartHeader,
    renderStepStarted,
    renderPromptSummarizationStarted,
    renderCommandAttemptStarted,
    renderCommandAttemptFinished,
    renderOutcomeHandlerStarted,
    renderOutcomeHandlerFinished,
    renderAgentQuestionAsked,
    renderStepFinished,
    renderCompletionFooter,
    pauseSpinner,
    resumeSpinner,
    stopSpinner,
  };
};
