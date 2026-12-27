import { z } from "zod";

import type { CommandExecutionResult } from "./command-runner.ts";
import type {
  FlowFilterEvaluation,
  FlowFilterExclusionReason,
} from "./flow-filter.ts";
import type {
  PipelineEvent,
  PipelineStepStatus,
  RunPipelineFailure,
  RunPipelineResult,
} from "./pipeline-runner.ts";
import type { SecretRedactor } from "./redaction.ts";
import type { RunConversationMode } from "./run-store.ts";

const FAILURE_EXCERPT_MAX_LINES = 15;
const LINE_SPLIT_PATTERN = /\r?\n/u;
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;

export interface IssueSpinner {
  start: (text?: string) => void;
  stop: (text?: string) => void;
  update: (text: string) => void;
}

export type IssueSpinnerFactory = (text?: string) => IssueSpinner;

export interface IssueStartHeader {
  issueNumber: number;
  issueTitle: string;
  issueUrl: string;
  parentNumber: number | null;
  parentTitle: string | null;
  pipelineName: string;
  conversation: RunConversationMode;
  runId: string | null;
}

export interface IssueCompletionFooterMeta {
  totalDurationMs: number;
  runId: string | null;
  isDegraded: boolean;
}

export type IssueProgressMode =
  | { kind: "issue" }
  | { kind: "flow"; index: number; total: number };

export interface CreateIssueProgressRendererOptions {
  stdout: (line: string) => void;
  isTTY: boolean;
  spinner?: IssueSpinnerFactory;
  redactor?: SecretRedactor;
  mode?: IssueProgressMode;
}

export interface IssueProgressRenderer {
  printStartHeader: (header: IssueStartHeader) => void;
  onEvent: (event: PipelineEvent) => void;
  printCompletionFooter: (
    result: RunPipelineResult,
    meta: IssueCompletionFooterMeta
  ) => void;
}

interface ActiveStepMeta {
  stepName: string;
  visit: number;
  stepType: "prompt" | "command";
  model: string | null;
  maxAttempts: number;
  activeHandlerDesc: string | null;
}

export const formatDurationMs = (durationMs: number): string => {
  const safeMs = Math.max(0, durationMs);

  if (safeMs < MS_PER_SECOND) {
    return `${Math.round(safeMs)}ms`;
  }

  const totalSeconds = safeMs / MS_PER_SECOND;

  if (totalSeconds < SECONDS_PER_MINUTE) {
    return `${totalSeconds.toFixed(1)}s`;
  }

  const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
  const remainingSeconds = Math.round(totalSeconds % SECONDS_PER_MINUTE);

  if (remainingSeconds === SECONDS_PER_MINUTE) {
    return `${minutes + 1}m 0s`;
  }

  return `${minutes}m ${remainingSeconds}s`;
};

const formatSingleFlowFilterReason = (
  reason: FlowFilterExclusionReason
): string => {
  switch (reason.kind) {
    case "missing-required-labels": {
      if (reason.mode === "match-all") {
        const noun = reason.missingOrExpected.length === 1 ? "label" : "labels";

        return `Missing required ${noun}: ${reason.missingOrExpected.join(", ")}.`;
      }

      return `Missing at least one required label (${reason.missingOrExpected.join(", ")}).`;
    }

    case "excluded-label": {
      const noun = reason.matchedLabels.length === 1 ? "label" : "labels";

      return `Has excluded ${noun}: ${reason.matchedLabels.join(", ")}.`;
    }

    case "parent-issue": {
      const noun = reason.subIssueCount === 1 ? "sub-issue" : "sub-issues";

      return `Issue is a parent issue with ${reason.subIssueCount} ${noun} (skipParentIssues is enabled).`;
    }

    case "blocked-issue": {
      const noun = reason.openBlockerCount === 1 ? "issue" : "issues";

      return `Issue is blocked by ${reason.openBlockerCount} open ${noun} (skipBlockedIssues is enabled).`;
    }

    case "excluded-issue-type": {
      return `Has excluded Issue Type: ${reason.issueType}.`;
    }

    default: {
      return "Excluded by Flow Filter.";
    }
  }
};

export const formatFlowFilterWarningReasons = (
  issueState: string,
  evaluation: FlowFilterEvaluation
): string[] => {
  const reasons: string[] = [];

  if (issueState.toUpperCase() === "CLOSED") {
    reasons.push("Issue is closed.");
  }

  if (!evaluation.eligible) {
    for (const reason of evaluation.reasons) {
      reasons.push(formatSingleFlowFilterReason(reason));
    }
  }

  return reasons;
};

const formatSingleCompactFlowFilterReason = (
  reason: FlowFilterExclusionReason
): string => {
  switch (reason.kind) {
    case "missing-required-labels": {
      if (reason.mode === "match-all") {
        const noun = reason.missingOrExpected.length === 1 ? "label" : "labels";

        return `missing required ${noun}: ${reason.missingOrExpected.join(", ")}`;
      }

      return `missing required label (${reason.missingOrExpected.join(", ")})`;
    }

    case "excluded-label": {
      const noun = reason.matchedLabels.length === 1 ? "label" : "labels";

      return `excluded ${noun}: ${reason.matchedLabels.join(", ")}`;
    }

    case "parent-issue": {
      const noun = reason.subIssueCount === 1 ? "sub-issue" : "sub-issues";

      return `parent issue (${reason.subIssueCount} ${noun})`;
    }

    case "blocked-issue": {
      const noun = reason.openBlockerCount === 1 ? "issue" : "issues";

      return `blocked by ${reason.openBlockerCount} open ${noun}`;
    }

    case "excluded-issue-type": {
      return `excluded Issue Type: ${reason.issueType}`;
    }

    default: {
      return "excluded by Flow Filter";
    }
  }
};

export const formatFlowFilterDriftReasons = (
  issueState: string,
  evaluation: FlowFilterEvaluation
): string[] => {
  const reasons: string[] = [];

  if (issueState.toUpperCase() === "CLOSED") {
    reasons.push("closed");
  }

  if (!evaluation.eligible) {
    for (const reason of evaluation.reasons) {
      reasons.push(formatSingleCompactFlowFilterReason(reason));
    }
  }

  return reasons;
};

export const formatFlowFilterBreakdownLabel = (
  kind: FlowFilterExclusionReason["kind"],
  count: number
): string => {
  switch (kind) {
    case "missing-required-labels": {
      return "missing required labels";
    }

    case "excluded-label": {
      return count === 1 ? "excluded label" : "excluded labels";
    }

    case "parent-issue": {
      return count === 1 ? "parent issue" : "parent issues";
    }

    case "blocked-issue": {
      return "blocked";
    }

    case "excluded-issue-type": {
      return count === 1 ? "excluded Issue Type" : "excluded Issue Types";
    }

    default: {
      return "excluded";
    }
  }
};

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

const mapCommandResultToStepStatus = (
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

const formatAgentQuestionHeader = (
  event: Extract<PipelineEvent, { type: "agent-question-asked" }>
): string => {
  const questionCount = event.round.questions.length;

  const questionNoun =
    questionCount === 1
      ? "Agent has a question"
      : `Agent has ${questionCount} questions`;

  if (event.target.kind === "prompt-step") {
    const qualifiers: string[] = [];

    if (event.visit > 1) {
      qualifiers.push(`visit #${event.visit}`);
    }

    if (event.round.round > 1) {
      qualifiers.push(`round ${event.round.round}`);
    }

    const suffix = qualifiers.length > 0 ? ` (${qualifiers.join(", ")})` : "";

    return `? ${event.stepName}${suffix}: ${questionNoun}`;
  }

  const stepLabel = formatStepLabel(event.stepName, event.visit);
  const handlerQualifiers: string[] = [];

  if (event.target.maxAttempts > 1) {
    handlerQualifiers.push(
      `attempt ${event.target.attempt}/${event.target.maxAttempts}`
    );
  }

  if (event.round.round > 1) {
    handlerQualifiers.push(`round ${event.round.round}`);
  }

  const handlerSuffix =
    handlerQualifiers.length > 0 ? ` (${handlerQualifiers.join(", ")})` : "";

  return `? ${stepLabel} › ${event.target.branch}${handlerSuffix}: ${questionNoun}`;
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

const formatStepLabel = (stepName: string, visit: number): string =>
  visit > 1 ? `${stepName} (visit #${visit})` : stepName;

const formatStepKindLabel = (meta: ActiveStepMeta): string => {
  if (meta.stepType === "prompt" && meta.model !== null) {
    return `prompt · ${meta.model}`;
  }

  return meta.stepType;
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

const AgyResponseExcerptSchema = z.object({
  response: z.string(),
});

const JsonContainerSchema = z.union([
  z.record(z.string(), z.unknown()),
  z.array(z.unknown()),
]);

const extractAgyResponseFromStdout = (stdout: string): string => {
  const trimmed = stdout.trim();

  if (trimmed.length === 0) {
    return "";
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);

    if (JsonContainerSchema.safeParse(parsed).success) {
      const validated = AgyResponseExcerptSchema.safeParse(parsed);

      if (validated.success && validated.data.response.trim().length > 0) {
        return validated.data.response;
      }

      return "";
    }
  } catch {
    // Non-JSON stdout is plain redacted ACP text; fall back directly.
  }

  return stdout;
};

const extractAgyErrorExcerpt = (
  failure: Extract<
    RunPipelineFailure,
    {
      kind:
        | "prompt-step-failed"
        | "prompt-summarization-failed"
        | "outcome-handler-failed";
    }
  >
): string => {
  if (!("failure" in failure)) {
    return "";
  }

  const promptFailure = failure.failure;

  if (promptFailure.kind === "permission-denied") {
    if (promptFailure.stderr.trim().length > 0) {
      return promptFailure.stderr;
    }

    return extractAgyResponseFromStdout(promptFailure.stdout);
  }

  if (promptFailure.agyError !== null) {
    const detail =
      promptFailure.agyError.short_error ?? promptFailure.agyError.reason;

    if (detail !== undefined && detail.trim().length > 0) {
      return detail;
    }
  }

  if (promptFailure.stderr.trim().length > 0) {
    return promptFailure.stderr;
  }

  return promptFailure.stdout;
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

      return extractAgyErrorExcerpt(failure);
    }

    case "prompt-step-failed":
    case "prompt-summarization-failed": {
      return extractAgyErrorExcerpt(failure);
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

export const createIssueProgressRenderer = (
  options: CreateIssueProgressRendererOptions
): IssueProgressRenderer => {
  const { stdout, isTTY, spinner: spinnerFactory, redactor } = options;
  const mode: IssueProgressMode = options.mode ?? { kind: "issue" };
  const stepsBySequence = new Map<number, ActiveStepMeta>();

  let activeSpinner: IssueSpinner | null = null;
  let activeSpinnerText: string | null = null;

  const redact = (text: string): string =>
    redactor === undefined ? text : redactor.redact(text);

  const stopActiveSpinner = (clearWithEmptyString = false): void => {
    if (activeSpinner !== null) {
      if (clearWithEmptyString) {
        activeSpinner.stop("");
      } else {
        activeSpinner.stop();
      }

      activeSpinner = null;
    }
  };

  const showActiveStatus = (text: string): void => {
    if (isTTY && spinnerFactory !== undefined) {
      activeSpinnerText = text;

      if (activeSpinner === null) {
        activeSpinner = spinnerFactory(text);
        activeSpinner.start(text);
      } else {
        activeSpinner.update(text);
      }

      return;
    }

    stdout(text);
  };

  const printStartHeader = (header: IssueStartHeader): void => {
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

  const handleStepStarted = (
    event: Extract<PipelineEvent, { type: "step-started" }>
  ): void => {
    const meta: ActiveStepMeta = {
      stepName: event.stepName,
      visit: event.visit,
      stepType: event.stepType,
      model: event.stepType === "prompt" ? event.model : null,
      maxAttempts: event.stepType === "command" ? event.maxRetries + 1 : 1,
      activeHandlerDesc: null,
    };

    stepsBySequence.set(event.sequence, meta);

    const stepLabel = formatStepLabel(event.stepName, event.visit);
    const kindLabel = formatStepKindLabel(meta);

    showActiveStatus(
      isTTY ? `${stepLabel} (${kindLabel})...` : `▸ ${stepLabel} (${kindLabel})`
    );
  };

  const handlePromptSummarizationStarted = (
    event: Extract<PipelineEvent, { type: "prompt-summarization-started" }>
  ): void => {
    const stepLabel = formatStepLabel(event.stepName, event.visit);

    showActiveStatus(
      isTTY
        ? `${stepLabel}: summarizing (${event.model})...`
        : `  ▸ summarizing (${event.model})`
    );
  };

  const handleCommandAttemptStarted = (
    event: Extract<PipelineEvent, { type: "command-attempt-started" }>
  ): void => {
    const meta = stepsBySequence.get(event.sequence);

    if (meta !== undefined) {
      meta.maxAttempts = event.maxAttempts;
    }

    const stepLabel = formatStepLabel(event.stepName, event.visit);
    const safeCommand = redact(event.command);

    if (event.maxAttempts > 1) {
      showActiveStatus(
        isTTY
          ? `${stepLabel}: attempt ${event.attempt}/${event.maxAttempts} ($ ${safeCommand})...`
          : `  ▸ attempt ${event.attempt}/${event.maxAttempts}: $ ${safeCommand}`
      );

      return;
    }

    showActiveStatus(
      isTTY ? `${stepLabel}: $ ${safeCommand}...` : `  ▸ $ ${safeCommand}`
    );
  };

  const handleCommandAttemptFinished = (
    event: Extract<PipelineEvent, { type: "command-attempt-finished" }>
  ): void => {
    const meta = stepsBySequence.get(event.sequence);
    const maxAttempts = meta?.maxAttempts ?? 1;

    if (maxAttempts <= 1) {
      return;
    }

    stopActiveSpinner();

    const glyph = statusGlyph(mapCommandResultToStepStatus(event.result));
    const summary = commandOutcomeSummary(event.result);
    const duration = formatDurationMs(event.durationMs);

    stdout(
      `  ${glyph} attempt ${event.attempt}/${maxAttempts} (${summary}, ${duration})`
    );
  };

  const handleOutcomeHandlerStarted = (
    event: Extract<PipelineEvent, { type: "outcome-handler-started" }>
  ): void => {
    const handlerDesc =
      event.handlerAction === "prompt"
        ? `${event.branch} (prompt · ${event.model})`
        : `${event.branch} (command)`;

    const meta = stepsBySequence.get(event.sequence);

    if (meta !== undefined) {
      meta.activeHandlerDesc = handlerDesc;
    }

    const stepLabel = formatStepLabel(event.stepName, event.visit);

    showActiveStatus(
      isTTY ? `${stepLabel}: ${handlerDesc}...` : `  ▸ ${handlerDesc}`
    );
  };

  const handleOutcomeHandlerFinished = (
    event: Extract<PipelineEvent, { type: "outcome-handler-finished" }>
  ): void => {
    stopActiveSpinner();
    activeSpinnerText = null;

    const meta = stepsBySequence.get(event.sequence);

    const handlerDesc =
      meta?.activeHandlerDesc ?? `${event.branch} (${event.handlerAction})`;

    if (meta !== undefined) {
      meta.activeHandlerDesc = null;
    }

    let handlerStatus: PipelineStepStatus = "failed";

    if (event.handlerAction === "command") {
      handlerStatus = mapCommandResultToStepStatus(event.result);
    } else if (event.result.ok) {
      handlerStatus = "succeeded";
    } else if (event.result.kind === "interrupted") {
      handlerStatus = "interrupted";
    }

    const glyph = statusGlyph(handlerStatus);

    const durationText =
      event.handlerAction === "prompt"
        ? formatDurationWithWait(event.durationMs, event.humanWaitMs)
        : formatDurationMs(event.durationMs);

    stdout(`  ${glyph} ${handlerDesc} (${durationText})`);
  };

  const handleAgentQuestionAsked = (
    event: Extract<PipelineEvent, { type: "agent-question-asked" }>
  ): void => {
    if (!event.attended) {
      return;
    }

    stopActiveSpinner(true);

    if (
      event.round.precedingContext !== null &&
      event.round.precedingContext.text.trim().length > 0
    ) {
      stdout(redact(event.round.precedingContext.text.trim()));
    }

    stdout(formatAgentQuestionHeader(event));
  };

  const handleAgentQuestionResolved = (
    event: Extract<PipelineEvent, { type: "agent-question-resolved" }>
  ): void => {
    if (
      (event.round.outcome === "answered" ||
        event.round.outcome === "declined") &&
      activeSpinnerText !== null &&
      isTTY &&
      spinnerFactory !== undefined
    ) {
      showActiveStatus(activeSpinnerText);
    }
  };

  const handleStepFinished = (
    event: Extract<PipelineEvent, { type: "step-finished" }>
  ): void => {
    stopActiveSpinner();
    activeSpinnerText = null;

    const meta = stepsBySequence.get(event.sequence);
    const stepLabel = formatStepLabel(event.stepName, event.visit);

    const kindLabel =
      meta === undefined ? event.stepType : formatStepKindLabel(meta);

    if (event.stepType === "prompt" && event.summarization !== null) {
      const sumGlyph = statusGlyph(event.summarization.status);

      stdout(`  ${sumGlyph} summary (${event.summarization.model})`);
    }

    const glyph = statusGlyph(event.status);

    const durationText =
      event.stepType === "prompt"
        ? formatDurationWithWait(event.durationMs, event.humanWaitMs)
        : formatDurationMs(event.durationMs);

    stdout(`${glyph} ${stepLabel} (${kindLabel}, ${durationText})`);

    if (event.stepType === "command" && event.transition.action === "jump") {
      stdout(`  ↳ jump -> ${event.transition.target}`);
    }
  };

  const onEvent = (event: PipelineEvent): void => {
    switch (event.type) {
      case "step-started": {
        handleStepStarted(event);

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

      case "agent-question-asked": {
        handleAgentQuestionAsked(event);

        return;
      }

      case "agent-question-resolved": {
        handleAgentQuestionResolved(event);

        return;
      }

      case "step-finished": {
        handleStepFinished(event);
        break;
      }

      case "shared-conversation-established":
      case "prompt-session-established": {
        break;
      }

      default: {
        break;
      }
    }
  };

  const printCompletionFooter = (
    result: RunPipelineResult,
    meta: IssueCompletionFooterMeta
  ): void => {
    stopActiveSpinner();

    if (!result.ok && result.kind !== "interrupted") {
      stdout("");
      stdout(`Failure: ${redact(result.message)}`);

      const rawExcerptSource = extractFailureExcerptSource(result);
      const excerptLines = formatFailureExcerpt(redact(rawExcerptSource));

      for (const line of excerptLines) {
        stdout(`  | ${line}`);
      }
    }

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

        return;
      }

      const stepLocation =
        "stepName" in result && result.stepName !== null
          ? ` at ${result.stepName}`
          : "";

      stdout(`✗ Run failed${stepLocation} (${duration})${runIdSuffix}`);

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

    if (meta.isDegraded) {
      stdout(
        "Note: Run Store persistence was degraded for this Run; saved Run Store records may be incomplete or unavailable."
      );
    }
  };

  return {
    printStartHeader,
    onEvent,
    printCompletionFooter,
  };
};
