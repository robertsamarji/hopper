import { truncateOutputTail } from "./command-runner.ts";
import type { CommandExecutionResult } from "./command-runner.ts";
import { redactSensitiveTokens } from "./github-auth.ts";
import type { CommandAddToContext } from "./hopper-config-schema.ts";
import type { SecretRedactor } from "./redaction.ts";
import type { RunAgentQuestionAnswer } from "./run-store.ts";

export const HOPPER_STEP_SUMMARIZATION_PROMPT = [
  "Provide a concise, factual handoff summary of the work completed in this step for subsequent steps in the Hopper Pipeline.",
  "Do not modify files, execute tools, or ask follow-up questions; summarize only what was observed and done in this conversation.",
  "Include:",
  "- Concrete files created, edited, or inspected and key changes made",
  "- Commands, checks, or tests run and their observed outcomes",
  "- Important decisions, assumptions, blockers, or remaining work",
  "- User decisions, answers (and relevant skips) from mid-step Agent Questions and how they shaped the work",
  "- Structured review findings, verification verdicts, and per-criterion checklists verbatim when produced by this step",
  "Output only the summary text with no conversational preamble.",
].join("\n");

export interface PromptRunContextQuestion {
  prompt: string;
  answer: { status: "answered"; value: string } | { status: "skipped" };
}

export interface PromptRunContextExchange {
  round: number;
  questions: PromptRunContextQuestion[];
}

export interface PromptRunContextEntry {
  type: "prompt";
  stepName: string;
  visit: number;
  summary: string;
  agentQuestions?: PromptRunContextExchange[];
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

export interface PromptRunContextQuestionInput {
  prompt: string;
  answer: RunAgentQuestionAnswer;
}

export interface PromptRunContextAgentQuestionRoundInput {
  round: number;
  questions: readonly PromptRunContextQuestionInput[];
}

export interface CreatePromptRunContextEntryInput {
  stepName: string;
  visit: number;
  summary: string;
  maxChars?: number;
  agentQuestions?: readonly PromptRunContextAgentQuestionRoundInput[];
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

const escapeXmlText = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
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

const formatAgentQuestionAnswerValue = (
  answer: Extract<RunAgentQuestionAnswer, { status: "answered" }>,
  redactor?: SecretRedactor
): string => {
  const parts = answer.selectedOptions
    .map((option) => redactText(option, redactor))
    .filter((option) => option.length > 0);

  if (answer.otherText !== null && answer.otherText.length > 0) {
    parts.push(redactText(answer.otherText, redactor));
  }

  return parts.join(", ");
};

const toPromptRunContextExchanges = (
  rounds: readonly PromptRunContextAgentQuestionRoundInput[],
  redactor?: SecretRedactor
): PromptRunContextExchange[] => {
  const exchanges: PromptRunContextExchange[] = [];

  for (const round of rounds) {
    const questions: PromptRunContextQuestion[] = [];

    for (const question of round.questions) {
      const redactedPrompt = redactText(question.prompt, redactor);

      if (question.answer.status === "answered") {
        questions.push({
          prompt: redactedPrompt,
          answer: {
            status: "answered",
            value: formatAgentQuestionAnswerValue(question.answer, redactor),
          },
        });
      } else {
        questions.push({
          prompt: redactedPrompt,
          answer: { status: "skipped" },
        });
      }
    }

    if (questions.length > 0) {
      exchanges.push({ round: round.round, questions });
    }
  }

  return exchanges;
};

export const createPromptRunContextEntry = (
  input: CreatePromptRunContextEntryInput
): PromptRunContextEntry => {
  const redactedSummary = redactText(input.summary, input.redactor).trim();

  const summary =
    input.maxChars === undefined
      ? redactedSummary
      : truncateOutputTail(redactedSummary, input.maxChars);

  const entry: PromptRunContextEntry = {
    type: "prompt",
    stepName: input.stepName,
    visit: input.visit,
    summary,
  };

  if (input.agentQuestions !== undefined && input.agentQuestions.length > 0) {
    const exchanges = toPromptRunContextExchanges(
      input.agentQuestions,
      input.redactor
    );

    if (exchanges.length > 0) {
      entry.agentQuestions = exchanges;
    }
  }

  return entry;
};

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

const formatAgentQuestionsXml = (
  exchanges: readonly PromptRunContextExchange[]
): string[] => {
  const lines = ["<agent-questions>"];

  for (const exchange of exchanges) {
    lines.push(`<exchange round="${exchange.round}">`);

    for (const question of exchange.questions) {
      const escapedPrompt = escapeXmlAttribute(question.prompt);

      if (question.answer.status === "skipped") {
        lines.push(`<question prompt="${escapedPrompt}" skipped="true" />`);
      } else {
        lines.push(
          `<question prompt="${escapedPrompt}">${escapeXmlText(question.answer.value)}</question>`
        );
      }
    }

    lines.push("</exchange>");
  }

  lines.push("</agent-questions>");

  return lines;
};

const formatStepContextXml = (entry: RunContextEntry): string => {
  if (entry.type === "prompt") {
    const lines = [
      `<step-context name="${escapeXmlAttribute(entry.stepName)}" type="prompt" visit="${entry.visit}">`,
      entry.summary,
    ];

    if (entry.agentQuestions !== undefined && entry.agentQuestions.length > 0) {
      lines.push(...formatAgentQuestionsXml(entry.agentQuestions));
    }

    lines.push("</step-context>");

    return lines.join("\n");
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
