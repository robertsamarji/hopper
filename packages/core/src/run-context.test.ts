import { describe, expect, it } from "bun:test";

import type { CommandExecutionResult } from "./command-runner.ts";
import { createSecretRedactor } from "./redaction.ts";
import {
  assemblePromptStdinPayload,
  createCommandRunContextEntry,
  createPromptRunContextEntry,
  formatRunContextXml,
  HOPPER_STEP_SUMMARIZATION_PROMPT,
} from "./run-context.ts";
import type { RunAgentQuestionRound } from "./run-store.ts";

describe("run-context", () => {
  it("exports a non-empty built-in handoff summarization prompt with structured-handoff preservation", () => {
    expect(HOPPER_STEP_SUMMARIZATION_PROMPT.trim().length).toBeGreaterThan(0);
    expect(HOPPER_STEP_SUMMARIZATION_PROMPT).toContain(
      "Do not modify files, execute tools, or ask follow-up questions; summarize only what was observed and done in this conversation."
    );
    expect(HOPPER_STEP_SUMMARIZATION_PROMPT).toContain(
      "- User decisions, answers (and relevant skips) from mid-step Agent Questions and how they shaped the work"
    );
    expect(HOPPER_STEP_SUMMARIZATION_PROMPT).toContain(
      "- Structured review findings, verification verdicts, and per-criterion checklists verbatim when produced by this step"
    );
  });

  it("creates prompt Run Context entries with trimmed summary text", () => {
    const entry = createPromptRunContextEntry({
      stepName: "Implement",
      visit: 1,
      summary: "  Edited src/foo.ts and ran unit tests.\n  ",
    });

    expect(entry).toEqual({
      type: "prompt",
      stepName: "Implement",
      visit: 1,
      summary: "Edited src/foo.ts and ran unit tests.",
    });
  });

  it("returns null for command addToContext mode none", () => {
    const result: CommandExecutionResult = {
      ok: true,
      status: "succeeded",
      command: "bun run check",
      exitCode: 0,
      stdout: "ok",
      stderr: "",
    };

    expect(
      createCommandRunContextEntry({
        stepName: "Verify",
        visit: 1,
        attempts: 1,
        addToContext: { mode: "none" },
        result,
      })
    ).toBeNull();
  });

  it("captures basic command metadata without stdout/stderr across all outcome variants", () => {
    const succeeded = createCommandRunContextEntry({
      stepName: "Build",
      visit: 1,
      attempts: 2,
      addToContext: { mode: "basic" },
      result: {
        ok: true,
        status: "succeeded",
        command: "bun run build --issue 46",
        exitCode: 0,
        stdout: "built ok",
        stderr: "warn",
      },
    });

    expect(succeeded).toEqual({
      type: "command",
      mode: "basic",
      stepName: "Build",
      visit: 1,
      command: "bun run build --issue 46",
      attempts: 2,
      outcome: { status: "succeeded", exitCode: 0 },
    });

    const signaled = createCommandRunContextEntry({
      stepName: "Test",
      visit: 2,
      attempts: 1,
      addToContext: { mode: "basic" },
      result: {
        ok: false,
        status: "failed",
        command: "bun test",
        exitCode: null,
        signal: "SIGTERM",
        stdout: "partial",
        stderr: "killed",
      },
    });

    expect(signaled).toEqual({
      type: "command",
      mode: "basic",
      stepName: "Test",
      visit: 2,
      command: "bun test",
      attempts: 1,
      outcome: { status: "failed", exitCode: null, signal: "SIGTERM" },
    });

    const timedOut = createCommandRunContextEntry({
      stepName: "Slow",
      visit: 1,
      attempts: 1,
      addToContext: { mode: "basic" },
      result: {
        ok: false,
        status: "timed_out",
        command: "sleep 60",
        timeoutSeconds: 10,
        stdout: "partial before timeout",
        stderr: "",
      },
    });

    expect(timedOut).toEqual({
      type: "command",
      mode: "basic",
      stepName: "Slow",
      visit: 1,
      command: "sleep 60",
      attempts: 1,
      outcome: { status: "timed_out", timeoutSeconds: 10 },
    });

    const spawnError = createCommandRunContextEntry({
      stepName: "Missing",
      visit: 1,
      attempts: 1,
      addToContext: { mode: "basic" },
      result: {
        ok: false,
        status: "error",
        command: "missing-cmd",
        errorMessage: "spawn ENOENT",
        stdout: "",
        stderr: "",
      },
    });

    expect(spawnError).toEqual({
      type: "command",
      mode: "basic",
      stepName: "Missing",
      visit: 1,
      command: "missing-cmd",
      attempts: 1,
      outcome: { status: "error", errorMessage: "spawn ENOENT" },
    });
  });

  it("captures full command output with redaction before independent per-stream tail truncation, including partial timeout output", () => {
    const entry = createCommandRunContextEntry({
      stepName: "Verify",
      visit: 1,
      attempts: 3,
      addToContext: { mode: "full", maxOutputChars: 12 },
      knownToken: "secret_tok_999",
      result: {
        ok: false,
        status: "timed_out",
        command: "bun run test",
        timeoutSeconds: 30,
        stdout: "prefix secret_tok_999 TAIL_STDOUT!",
        stderr: "short err",
      },
    });

    expect(entry).toEqual({
      type: "command",
      mode: "full",
      stepName: "Verify",
      visit: 1,
      command: "bun run test",
      attempts: 3,
      outcome: { status: "timed_out", timeoutSeconds: 30 },
      stdout: "[... truncated 18 chars ...]\nTAIL_STDOUT!",
      stderr: "short err",
    });
  });

  it("omits <hopper-run-context> completely when zero entries apply", () => {
    expect(formatRunContextXml([])).toBeUndefined();
  });

  it("formats chronological <step-context> XML children for prompt, basic command, and full command entries", () => {
    const promptEntry = createPromptRunContextEntry({
      stepName: 'Plan & "Design"',
      visit: 1,
      summary: "Outlined changes for #46.",
    });

    const basicErrorEntry = createCommandRunContextEntry({
      stepName: "Lint",
      visit: 1,
      attempts: 1,
      addToContext: { mode: "basic" },
      result: {
        ok: false,
        status: "error",
        command: "bun run check",
        errorMessage: "spawn ENOENT",
        stdout: "",
        stderr: "",
      },
    });

    const fullCommandEntry = createCommandRunContextEntry({
      stepName: "Verify",
      visit: 2,
      attempts: 2,
      addToContext: { mode: "full", maxOutputChars: 100 },
      result: {
        ok: true,
        status: "succeeded",
        command: "bun run test",
        exitCode: 0,
        stdout: "All tests passed.",
        stderr: "",
      },
    });

    if (basicErrorEntry === null || fullCommandEntry === null) {
      throw new Error("Expected command entries to be created.");
    }

    const xml = formatRunContextXml([
      promptEntry,
      basicErrorEntry,
      fullCommandEntry,
    ]);

    expect(xml).toBe(
      [
        "<hopper-run-context>",
        '<step-context name="Plan &amp; &quot;Design&quot;" type="prompt" visit="1">',
        "Outlined changes for #46.",
        "</step-context>",
        '<step-context name="Lint" type="command" visit="1" attempts="1" status="error">',
        "<command>bun run check</command>",
        "<error>spawn ENOENT</error>",
        "</step-context>",
        '<step-context name="Verify" type="command" visit="2" attempts="2" status="succeeded" exit-code="0">',
        "<command>bun run test</command>",
        "<stdout>",
        "All tests passed.",
        "</stdout>",
        "<stderr />",
        "</step-context>",
        "</hopper-run-context>",
      ].join("\n")
    );
  });

  it("assembles the 4-part XML stdin payload in exact order and omits absent blocks", () => {
    const promptEntry = createPromptRunContextEntry({
      stepName: "Implement",
      visit: 1,
      summary: "Implemented changes.",
    });

    const fullPayload = assemblePromptStdinPayload({
      issuePreamble: '<hopper-issue number="46">\n</hopper-issue>',
      runContextEntries: [promptEntry],
      triggerCommandXml:
        '<hopper-trigger-command status="failed" exit-code="1">\n</hopper-trigger-command>',
      promptText: "Fix issue #46.",
    });

    expect(fullPayload).toBe(
      [
        '<hopper-issue number="46">\n</hopper-issue>',
        [
          "<hopper-run-context>",
          '<step-context name="Implement" type="prompt" visit="1">',
          "Implemented changes.",
          "</step-context>",
          "</hopper-run-context>",
        ].join("\n"),
        '<hopper-trigger-command status="failed" exit-code="1">\n</hopper-trigger-command>',
        "Fix issue #46.",
      ].join("\n\n")
    );

    const promptOnlyPayload = assemblePromptStdinPayload({
      runContextEntries: [],
      promptText: "Continue working on #46.",
    });

    expect(promptOnlyPayload).toBe("Continue working on #46.");
    expect(promptOnlyPayload).not.toContain("<hopper-run-context>");
  });

  it("applies injected SecretRedactor to prompt summaries and command context fields", () => {
    const customSecret = "context_secret_token_98765";
    const redactor = createSecretRedactor({ literals: [customSecret] });

    const promptEntry = createPromptRunContextEntry({
      stepName: "Plan",
      visit: 1,
      summary: `  Used ${customSecret}  `,
      redactor,
    });

    expect(promptEntry.summary).toBe("Used [REDACTED]");

    const commandEntry = createCommandRunContextEntry({
      stepName: "Check",
      visit: 1,
      attempts: 1,
      addToContext: { mode: "full", maxOutputChars: 1000 },
      redactor,
      result: {
        ok: false,
        status: "error",
        command: `curl -H "X-Key: ${customSecret}"`,
        errorMessage: `failed with ${customSecret}`,
        stdout: `out ${customSecret}`,
        stderr: `err ${customSecret}`,
      },
    });

    expect(commandEntry).toEqual({
      type: "command",
      mode: "full",
      stepName: "Check",
      visit: 1,
      command: 'curl -H "X-Key: [REDACTED]"',
      attempts: 1,
      outcome: { status: "error", errorMessage: "failed with [REDACTED]" },
      stdout: "out [REDACTED]",
      stderr: "err [REDACTED]",
    });
  });

  it("appends deterministic redacted and XML-escaped <agent-questions> inside prompt <step-context>", () => {
    const secret = "sk-live-secret-999";
    const redactor = createSecretRedactor({ literals: [secret] });

    const persistedRounds: readonly RunAgentQuestionRound[] = [
      {
        round: 1,
        askedAt: "2026-12-27T00:00:00.000Z",
        resolvedAt: "2026-12-27T00:00:05.000Z",
        waitMs: 5000,
        precedingContext: null,
        outcome: "answered",
        questions: [
          {
            prompt: `Which "auth" & <token> strategy for ${secret}?`,
            selectionMode: "single",
            options: ["JWT", "Session"],
            allowOther: true,
            answer: {
              status: "answered",
              selectedOptions: [],
              otherText: `JWT <refresh> & ${secret}`,
            },
          },
          {
            prompt: "Include rate limiting?",
            selectionMode: "single",
            options: ["Yes", "No"],
            allowOther: false,
            answer: { status: "skipped" },
          },
        ],
      },
      {
        round: 2,
        askedAt: "2026-12-27T00:00:10.000Z",
        resolvedAt: "2026-12-27T00:00:12.000Z",
        waitMs: 2000,
        precedingContext: null,
        outcome: "answered",
        questions: [
          {
            prompt: "Which targets?",
            selectionMode: "multi",
            options: ["API", "CLI"],
            allowOther: true,
            answer: {
              status: "answered",
              selectedOptions: ["API", "CLI"],
              otherText: "Worker > 1",
            },
          },
        ],
      },
    ];

    const entry = createPromptRunContextEntry({
      stepName: "plan",
      visit: 1,
      summary: "Planned auth implementation.",
      redactor,
      agentQuestions: persistedRounds,
    });

    const xml = formatRunContextXml([entry]);

    expect(xml).toBe(
      [
        "<hopper-run-context>",
        '<step-context name="plan" type="prompt" visit="1">',
        "Planned auth implementation.",
        "<agent-questions>",
        '<exchange round="1">',
        '<question prompt="Which &quot;auth&quot; &amp; &lt;token&gt; strategy for [REDACTED]?">JWT &lt;refresh&gt; &amp; [REDACTED]</question>',
        '<question prompt="Include rate limiting?" skipped="true" />',
        "</exchange>",
        '<exchange round="2">',
        '<question prompt="Which targets?">API, CLI, Worker &gt; 1</question>',
        "</exchange>",
        "</agent-questions>",
        "</step-context>",
        "</hopper-run-context>",
      ].join("\n")
    );
  });

  it("omits <agent-questions> when agentQuestions is empty", () => {
    const entry = createPromptRunContextEntry({
      stepName: "plan",
      visit: 1,
      summary: "Planned without questions.",
      agentQuestions: [],
    });

    const xml = formatRunContextXml([entry]);

    expect(xml).toBe(
      [
        "<hopper-run-context>",
        '<step-context name="plan" type="prompt" visit="1">',
        "Planned without questions.",
        "</step-context>",
        "</hopper-run-context>",
      ].join("\n")
    );
  });

  it("accepts narrow { round, questions } agentQuestions input without persisted round metadata", () => {
    const entry = createPromptRunContextEntry({
      stepName: "implement",
      visit: 1,
      summary: "Implemented per narrow question exchange.",
      agentQuestions: [
        {
          round: 1,
          questions: [
            {
              prompt: "Use strict mode?",
              answer: {
                status: "answered",
                selectedOptions: ["Yes"],
                otherText: null,
              },
            },
            {
              prompt: "Add telemetry?",
              answer: { status: "skipped" },
            },
          ],
        },
      ],
    });

    expect(entry.agentQuestions).toEqual([
      {
        round: 1,
        questions: [
          {
            prompt: "Use strict mode?",
            answer: { status: "answered", value: "Yes" },
          },
          {
            prompt: "Add telemetry?",
            answer: { status: "skipped" },
          },
        ],
      },
    ]);
  });

  it("redacts, trims, and tail-truncates prompt Run Context entries only when maxChars is exceeded", () => {
    const redactor = createSecretRedactor({
      literals: ["ghp_secret_response_tok"],
    });

    const truncated = createPromptRunContextEntry({
      stepName: "Verify",
      visit: 1,
      summary:
        "  Verbose preamble with ghp_secret_response_tok\n## Acceptance Criteria Verdicts\n- AC1: PASS  ",
      maxChars: 42,
      redactor,
    });

    // Redacted & trimmed text:
    // "Verbose preamble with [REDACTED]\n## Acceptance Criteria Verdicts\n- AC1: PASS" (length 76)
    // 76 - 42 = 34 chars truncated; tail 42 chars = "# Acceptance Criteria Verdicts\n- AC1: PASS"
    expect(truncated.summary).toBe(
      "[... truncated 34 chars ...]\n# Acceptance Criteria Verdicts\n- AC1: PASS"
    );
    expect(truncated.summary).not.toContain("ghp_secret_response_tok");

    const untruncated = createPromptRunContextEntry({
      stepName: "Verify",
      visit: 1,
      summary: "  Exact fit  ",
      maxChars: 9,
      redactor,
    });

    expect(untruncated.summary).toBe("Exact fit");
  });
});
