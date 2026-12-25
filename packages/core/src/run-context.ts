import { truncateOutputTail } from "./command-runner.ts";
import type { CommandExecutionResult } from "./command-runner.ts";
import { redactSensitiveTokens } from "./github-auth.ts";
import type { CommandAddToContext } from "./hopper-config-schema.ts";
import type { SecretRedactor } from "./redaction.ts";

export const HOPPER_STEP_SUMMARIZATION_PROMPT = [
  "Provide a concise, factual handoff summary of the work completed in this step for subsequent steps in the Hopper Pipeline.",
  "Do not modify files or execute tools; summarize only what was observed and done in this conversation.",
  "Include:",
  "- Concrete files created, edited, or inspected and key changes made",
  "- Commands, checks, or tests run and their observed outcomes",
  "- Important decisions, assumptions, blockers, or remaining work",
  "- Structured review findings, verification verdicts, and per-criterion checklists verbatim when produced by this step",
  "Output only the summary text with no conversational preamble.",
].join("\n");

export interface PromptRunContextEntry {
  type: "prompt";
  stepName: string;
  visit: number;
  summary: string;
}

export type CommandRunContextOutcome =
  | {
      status: "succeeded";
      exitCode: 0;
    }
  | {
      status: "failed";
      exitCode: number | null;
      signal: string | null;
    }
  | {
      status: "timed_out";
      timeoutSeconds: number;
    }
  | {
      status: "interrupted";
    }
  | {
      status: "error";
      errorMessage: string;
    };

export interface BasicCommandRunContextEntry {
  type: "command";
  mode: "basic";
  stepName: string;
  visit: number;
  command: string;
  attempts: number;
  outcome: CommandRunContextOutcome;
}

export interface FullCommandRunContextEntry {
  type: "command";
  mode: "full";
  stepName: string;
  visit: number;
  command: string;
  attempts: number;
  outcome: CommandRunContextOutcome;
  stdout: string;
  stderr: string;
}

export type CommandRunContextEntry =
  | BasicCommandRunContextEntry
  | FullCommandRunContextEntry;

export type RunContextEntry = PromptRunContextEntry | CommandRunContextEntry;

export interface CreatePromptRunContextEntryInput {
  stepName: string;
  visit: number;
  summary: string;
  redactor?: SecretRedactor;
}

export interface CreateCommandRunContextEntryInput {
  stepName: string;
  visit: number;
  attempts: number;
  addToContext: CommandAddToContext;
  result: CommandExecutionResult;
  knownToken?: string;
  redactor?: SecretRedactor;
}

export interface AssemblePromptStdinPayloadInput {
  issuePreamble?: string;
  runContextEntries: readonly RunContextEntry[];
  triggerCommandXml?: string;
  promptText: string;
}

const escapeXmlAttribute = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const redactText = (
  text: string,
  redactor?: SecretRedactor,
  knownToken?: string
): string =>
  redactor === undefined
    ? redactSensitiveTokens(text, knownToken)
    : redactor.redact(text);

const extractCommandOutcome = (
  result: CommandExecutionResult,
  redactor?: SecretRedactor,
  knownToken?: string
): CommandRunContextOutcome => {
  if (result.status === "succeeded") {
    return { status: "succeeded", exitCode: 0 };
  }

  if (result.status === "failed") {
    return {
      status: "failed",
      exitCode: result.exitCode,
      signal: result.signal,
    };
  }

  if (result.status === "timed_out") {
    return {
      status: "timed_out",
      timeoutSeconds: result.timeoutSeconds,
    };
  }

  if (result.status === "interrupted") {
    return {
      status: "interrupted",
    };
  }

  return {
    status: "error",
    errorMessage: redactText(result.errorMessage, redactor, knownToken),
  };
};

export const createPromptRunContextEntry = (
  input: CreatePromptRunContextEntryInput
): PromptRunContextEntry => ({
  type: "prompt",
  stepName: input.stepName,
  visit: input.visit,
  summary: redactText(input.summary.trim(), input.redactor),
});

export const createCommandRunContextEntry = (
  input: CreateCommandRunContextEntryInput
): CommandRunContextEntry | null => {
  if (input.addToContext.mode === "none") {
    return null;
  }

  const outcome = extractCommandOutcome(
    input.result,
    input.redactor,
    input.knownToken
  );

  const redactedCommand = redactText(
    input.result.command,
    input.redactor,
    input.knownToken
  );

  if (input.addToContext.mode === "basic") {
    return {
      type: "command",
      mode: "basic",
      stepName: input.stepName,
      visit: input.visit,
      command: redactedCommand,
      attempts: input.attempts,
      outcome,
    };
  }

  const redactedStdout = redactText(
    input.result.stdout,
    input.redactor,
    input.knownToken
  );

  const redactedStderr = redactText(
    input.result.stderr,
    input.redactor,
    input.knownToken
  );

  return {
    type: "command",
    mode: "full",
    stepName: input.stepName,
    visit: input.visit,
    command: redactedCommand,
    attempts: input.attempts,
    outcome,
    stdout: truncateOutputTail(
      redactedStdout,
      input.addToContext.maxOutputChars
    ),
    stderr: truncateOutputTail(
      redactedStderr,
      input.addToContext.maxOutputChars
    ),
  };
};

const formatStreamXml = (
  tagName: "stdout" | "stderr",
  content: string
): string => {
  if (content.length === 0) {
    return `<${tagName} />`;
  }

  return `<${tagName}>\n${content}\n</${tagName}>`;
};

const formatCommandStepContextXml = (entry: CommandRunContextEntry): string => {
  const attributes = [
    `name="${escapeXmlAttribute(entry.stepName)}"`,
    'type="command"',
    `visit="${entry.visit}"`,
    `attempts="${entry.attempts}"`,
    `status="${entry.outcome.status}"`,
  ];

  if (entry.outcome.status === "succeeded") {
    attributes.push('exit-code="0"');
  } else if (entry.outcome.status === "failed") {
    if (entry.outcome.exitCode !== null) {
      attributes.push(`exit-code="${entry.outcome.exitCode}"`);
    }

    if (entry.outcome.signal !== null) {
      attributes.push(`signal="${escapeXmlAttribute(entry.outcome.signal)}"`);
    }
  } else if (entry.outcome.status === "timed_out") {
    attributes.push(`timeout-seconds="${entry.outcome.timeoutSeconds}"`);
  }

  const lines = [
    `<step-context ${attributes.join(" ")}>`,
    `<command>${entry.command}</command>`,
  ];

  if (entry.outcome.status === "error") {
    lines.push(`<error>${entry.outcome.errorMessage}</error>`);
  }

  if (entry.mode === "full") {
    lines.push(
      formatStreamXml("stdout", entry.stdout),
      formatStreamXml("stderr", entry.stderr)
    );
  }

  lines.push("</step-context>");

  return lines.join("\n");
};

const formatStepContextXml = (entry: RunContextEntry): string => {
  if (entry.type === "prompt") {
    return [
      `<step-context name="${escapeXmlAttribute(entry.stepName)}" type="prompt" visit="${entry.visit}">`,
      entry.summary,
      "</step-context>",
    ].join("\n");
  }

  return formatCommandStepContextXml(entry);
};

export const formatRunContextXml = (
  entries: readonly RunContextEntry[]
): string | undefined => {
  if (entries.length === 0) {
    return undefined;
  }

  const children = entries.map(formatStepContextXml);

  return ["<hopper-run-context>", ...children, "</hopper-run-context>"].join(
    "\n"
  );
};

export const assemblePromptStdinPayload = (
  input: AssemblePromptStdinPayloadInput
): string => {
  const parts: string[] = [];

  if (input.issuePreamble !== undefined) {
    parts.push(input.issuePreamble);
  }

  const runContextXml = formatRunContextXml(input.runContextEntries);

  if (runContextXml !== undefined) {
    parts.push(runContextXml);
  }

  if (input.triggerCommandXml !== undefined) {
    parts.push(input.triggerCommandXml);
  }

  parts.push(input.promptText);

  return parts.join("\n\n");
};
