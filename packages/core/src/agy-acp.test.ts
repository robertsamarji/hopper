import { afterEach, describe, expect, it } from "bun:test";
import { PassThrough } from "node:stream";

import { z } from "zod";

import {
  buildAgyAcpArgs,
  guardAcpPromptLeadingSlash,
  runAgyAcpTurn,
} from "./agy-acp.ts";
import type { AgyAcpProcessSpawner } from "./agy-acp.ts";
import { runAgySummarizationTurn } from "./agy-runner.ts";
import { encodeAskQuestionWireResponse } from "./ask-question.ts";
import { checkAgyAuthStatus } from "./external-cli.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type { PromptPermissions } from "./hopper-config-schema.ts";
import type { PauseableTimerClock } from "./pauseable-timer.ts";
import { isProcessGroupAlive } from "./process-group.ts";
import { createFallbackSecretRedactor } from "./redaction.ts";
import { createFakeAgyHarness } from "./testing/fake-agy-harness.ts";
import type {
  FakeAgyHarness,
  FakeAgyJsonObject,
  FakeAgyTranscriptEntry,
} from "./testing/fake-agy-harness.ts";

const TOKEN_AUTH = {
  kind: "token",
  source: "credentials-store",
  token: "ghp_superSecretTokenValue1234567890",
} satisfies ResolvedGitHubAuth;

const activeHarnesses: FakeAgyHarness[] = [];

const useHarness = (
  ...args: Parameters<typeof createFakeAgyHarness>
): FakeAgyHarness => {
  const harness = createFakeAgyHarness(...args);
  activeHarnesses.push(harness);

  return harness;
};

afterEach(() => {
  while (activeHarnesses.length > 0) {
    activeHarnesses.pop()?.cleanup();
  }
});

const getWireIn = (
  transcript: readonly FakeAgyTranscriptEntry[],
  turnIndex = 0
): FakeAgyJsonObject[] => {
  const messages: FakeAgyJsonObject[] = [];

  for (const entry of transcript) {
    if (
      entry.kind === "wire" &&
      entry.turnIndex === turnIndex &&
      entry.direction === "in"
    ) {
      messages.push(entry.message);
    }
  }

  return messages;
};

const InitParamsSchema = z.looseObject({
  clientCapabilities: z.looseObject({
    elicitation: z.record(z.string(), z.json()),
  }),
});

const PromptParamsSchema = z.looseObject({
  prompt: z.array(
    z.looseObject({
      type: z.string(),
      text: z.string(),
    })
  ),
});

const SAMPLE_TWO_QUESTION_SCHEMA = {
  type: "object",
  properties: {
    q1: {
      type: "string",
      title: "Pick a database",
      oneOf: [
        { const: "1", title: "SQLite" },
        { const: "2", title: "Postgres" },
      ],
    },
    q1_other: {
      type: "string",
      title: "Other",
      description: "Optional free-form answer to: Pick a database",
    },
    q2: {
      type: "array",
      title: "Pick features",
      items: {
        anyOf: [
          { const: "1", title: "Auth" },
          { const: "2", title: "Caching" },
        ],
      },
    },
    q2_other: {
      type: "string",
      title: "Other",
      description: "Optional free-form answer to: Pick features",
    },
  },
};

describe("buildAgyAcpArgs & guardAcpPromptLeadingSlash", () => {
  it("passes --dangerously-skip-permissions if and only if permissions is dangerously-skip", () => {
    expect(buildAgyAcpArgs("plan")).toEqual(["agy", "acp"]);
    expect(buildAgyAcpArgs("accept-edits")).toEqual(["agy", "acp"]);
    expect(buildAgyAcpArgs("auto")).toEqual(["agy", "acp"]);
    expect(buildAgyAcpArgs("dangerously-skip")).toEqual([
      "agy",
      "acp",
      "--dangerously-skip-permissions",
    ]);
  });

  it("wraps payloads whose trimStart() begins with / in <hopper-prompt> tags", () => {
    expect(guardAcpPromptLeadingSlash("/plan do the thing")).toBe(
      "<hopper-prompt>\n/plan do the thing\n</hopper-prompt>"
    );
    expect(guardAcpPromptLeadingSlash("   \n  /review #42")).toBe(
      "<hopper-prompt>\n   \n  /review #42\n</hopper-prompt>"
    );
    expect(guardAcpPromptLeadingSlash("Implement feature /test")).toBe(
      "Implement feature /test"
    );
  });
});

describe("runAgyAcpTurn (Layer 2 real-subprocess fake agy harness)", () => {
  it("completes initialize (form-only, no url), session/new with immediate conversationId callback, set_model, set_mode, session/prompt, and graceful EOF teardown", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "acp-session-turn-1",
          prePromptChunks: ["Working on it... "],
          finalChunks: ["Done!"],
        },
      ],
    });

    const events: string[] = [];

    const result = await runAgyAcpTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "plan",
      timeoutSeconds: 30,
      promptText: "  /plan leading slash in plan mode",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      onSessionEstablished: (id) => {
        events.push(`session:${id}`);
      },
    });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.conversationId).toBe("acp-session-turn-1");
      expect(result.response).toBe("Working on it... Done!");
      expect(result.activeExecutionMs).toBeGreaterThanOrEqual(0);
      expect(result.humanWaitMs).toBe(0);
    }

    expect(events).toEqual(["session:acp-session-turn-1"]);

    const transcript = harness.readTranscript();

    const acpInvocation = transcript.find(
      (entry) => entry.kind === "invocation" && entry.mode === "acp"
    );

    expect(acpInvocation).toBeDefined();

    if (acpInvocation?.kind === "invocation" && acpInvocation.mode === "acp") {
      expect(acpInvocation.args).toEqual(["acp"]);
    }

    const inbound = getWireIn(transcript, 0);
    const methods = inbound.map((msg) => msg.method);
    expect(methods).toEqual([
      "initialize",
      "session/new",
      "session/set_model",
      "session/set_mode",
      "session/prompt",
    ]);

    const initParams = InitParamsSchema.parse(inbound[0]?.params);
    expect(initParams.clientCapabilities.elicitation).toEqual({ form: {} });
    expect("url" in initParams.clientCapabilities.elicitation).toBe(false);

    const promptParams = PromptParamsSchema.parse(inbound[4]?.params);
    expect(promptParams.prompt[0]?.text).toBe(
      "<hopper-prompt>\n  /plan leading slash in plan mode\n</hopper-prompt>"
    );
  });

  it("resumes shared Turn 2+ via session/resume, unconditionally applies model (with set_config_option fallback) and mode, and passes --dangerously-skip-permissions only for dangerously-skip", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "shared-conv-99",
          resumeResetsModeToDefault: true,
          unsupportedSetModel: true,
          finalChunks: ["Turn 2 complete."],
        },
        {
          sessionId: "shared-conv-99",
          resumeResetsModeToDefault: true,
          finalChunks: ["Turn 3 complete."],
        },
      ],
    });

    const turn2 = await runAgyAcpTurn({
      model: "claude-sonnet-4",
      permissions: "accept-edits",
      timeoutSeconds: 30,
      conversationId: "shared-conv-99",
      promptText: "Continue implementing",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(turn2.ok).toBe(true);

    const turn3 = await runAgyAcpTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "dangerously-skip",
      timeoutSeconds: 30,
      conversationId: "shared-conv-99",
      promptText: "Run final checks",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(turn3.ok).toBe(true);

    const transcript = harness.readTranscript();

    const acpInvocations = transcript.filter(
      (
        entry
      ): entry is Extract<
        FakeAgyTranscriptEntry,
        { kind: "invocation"; mode: "acp" }
      > => entry.kind === "invocation" && entry.mode === "acp"
    );

    expect(acpInvocations).toHaveLength(2);
    expect(acpInvocations[0]?.args).toEqual(["acp"]);
    expect(acpInvocations[1]?.args).toEqual([
      "acp",
      "--dangerously-skip-permissions",
    ]);

    const turn2Inbound = getWireIn(transcript, 0);
    expect(turn2Inbound.map((m) => m.method)).toEqual([
      "initialize",
      "session/resume",
      "session/set_model",
      "session/set_config_option",
      "session/set_mode",
      "session/prompt",
    ]);
    expect(turn2Inbound[3]?.params).toEqual({
      sessionId: "shared-conv-99",
      configId: "model",
      value: "claude-sonnet-4",
    });
    expect(turn2Inbound[4]?.params).toEqual({
      sessionId: "shared-conv-99",
      modeId: "accept-edits",
    });

    const turn3Inbound = getWireIn(transcript, 1);
    expect(turn3Inbound.map((m) => m.method)).toEqual([
      "initialize",
      "session/resume",
      "session/set_model",
      "session/prompt",
    ]);
  });

  it("handles mid-turn ask_question (partial-batch skip and whole-batch decline) and auto-declines non-ask_question MCP form elicitations with a warning", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "acp-qa-session",
          elicitations: [
            {
              id: "mcp-1",
              toolCallId: "tc-mcp",
              toolCallName: "mcp__github__configure",
              mode: "form",
              message: "Enter MCP settings",
              requestedSchema: {
                type: "object",
                properties: {
                  token: { type: "string", title: "API Token" },
                },
              },
            },
            {
              id: "ask-1",
              toolCallId: "tc-ask-1",
              toolCallName: "ask_question",
              mode: "form",
              message: "The agent has 2 questions.",
              chunksBefore: [
                "Inspecting token ghp_superSecretTokenValue1234567890 before asking.",
              ],
              requestedSchema: SAMPLE_TWO_QUESTION_SCHEMA,
              chunksAfter: ["Round 1 received. "],
            },
            {
              id: "ask-2",
              toolCallId: "tc-ask-2",
              toolCallName: "ask_question",
              mode: "form",
              message: "The agent has 1 question.",
              requestedSchema: {
                type: "object",
                properties: {
                  q1: {
                    type: "string",
                    title: "Optional follow-up?",
                    oneOf: [{ const: "1", title: "Yes" }],
                  },
                },
              },
              chunksAfter: ["All done."],
            },
          ],
        },
      ],
    });

    const warnings: string[] = [];
    const seenContexts: string[] = [];
    const seenRounds: number[] = [];

    const result = await runAgyAcpTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Implement feature",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      redactor: createFallbackSecretRedactor(TOKEN_AUTH),
      env: harness.env(),
      onNonAskQuestionDeclined: (warning) => {
        warnings.push(warning);
      },
      onAskQuestion: async (request) => {
        seenRounds.push(request.round);
        seenContexts.push(request.precedingContext);

        if (request.round === 1) {
          const [q1, q2] = request.questions;

          if (q1 === undefined || q2 === undefined) {
            throw new Error("Expected two parsed questions in round 1.");
          }

          // Answer q1 with write-in, skip q2 (partial-batch skip).
          return await Promise.resolve({
            kind: "respond",
            response: encodeAskQuestionWireResponse([
              {
                status: "answered",
                question: q1,
                selectedConstValues: ["2"],
                otherText: "Neon Postgres",
              },
              {
                status: "skipped",
                question: q2,
              },
            ]),
          });
        }

        // Whole-batch skip on round 2.
        return await Promise.resolve({
          kind: "respond",
          response: encodeAskQuestionWireResponse(
            request.questions.map((question) => ({
              status: "skipped" as const,
              question,
            }))
          ),
        });
      },
    });

    expect(result.ok).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Enter MCP settings");
    expect(seenRounds).toEqual([1, 2]);
    expect(seenContexts[0]).toContain("[REDACTED]");
    expect(seenContexts[0]).not.toContain(TOKEN_AUTH.token);

    const inbound = getWireIn(harness.readTranscript(), 0);
    const mcpReply = inbound.find((msg) => msg.id === "mcp-1");
    expect(mcpReply?.result).toEqual({ action: "decline" });

    const round1Reply = inbound.find((msg) => msg.id === "ask-1");
    expect(round1Reply?.result).toEqual({
      action: "accept",
      content: { q1: "2", q1_other: "Neon Postgres" },
    });

    const round2Reply = inbound.find((msg) => msg.id === "ask-2");
    expect(round2Reply?.result).toEqual({ action: "decline" });
  });

  it("auto-rejects session/request_permission with reject_once and classifies non-empty rejections as permission-denied with redacted deniedActions", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "acp-perm-session",
          permissionRequests: [
            {
              id: "perm-1",
              name: "command",
              title: "Bash ghp_superSecretTokenValue1234567890",
              options: [
                { optionId: "allow_once", kind: "allow_once" },
                { optionId: "deny_this_time", kind: "reject_once" },
              ],
            },
          ],
          finalChunks: ["Could not run bash."],
        },
      ],
    });

    const result = await runAgyAcpTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "plan",
      timeoutSeconds: 30,
      promptText: "Run tests",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      redactor: createFallbackSecretRedactor(TOKEN_AUTH),
      env: harness.env(),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("permission-denied");
      expect(result.status).toBeNull();
      expect(result.finishedReason).toBe("end_turn");
      expect(result.stdout).toBe("Could not run bash.");
      expect(result.stderr).toBeNull();
      expect(result.deniedActions).toEqual([
        { action: "command", display_name: "Bash [REDACTED]" },
      ]);
      expect(result.message).not.toContain(TOKEN_AUTH.token);
    }

    const inbound = getWireIn(harness.readTranscript(), 0);
    const permReply = inbound.find((msg) => msg.id === "perm-1");
    expect(permReply?.result).toEqual({
      outcome: { outcome: "selected", optionId: "deny_this_time" },
    });
  });

  it("sends session/cancel on unattended ask_question (never decline), preserves prior deniedActions, and surfaces sessionId established before failure", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "acp-unattended-session",
          permissionRequests: [
            { id: "perm-1", name: "write", title: "WriteFile" },
          ],
          elicitations: [
            {
              id: "ask-1",
              toolCallId: "tc-ask",
              toolCallName: "ask_question",
              mode: "form",
              message: "The agent has a question.",
              requestedSchema: SAMPLE_TWO_QUESTION_SCHEMA,
            },
          ],
        },
      ],
    });

    const establishedSessionIds: string[] = [];

    const result = await runAgyAcpTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Do work",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      onSessionEstablished: (id) => {
        establishedSessionIds.push(id);
      },
      onAskQuestion: async () =>
        await Promise.resolve({
          kind: "unattended-reject",
          message: "Unattended run cannot answer Agent Questions.",
        }),
    });

    expect(establishedSessionIds).toEqual(["acp-unattended-session"]);
    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("unattended-agent-question");
      expect(result.conversationId).toBe("acp-unattended-session");
      expect(result.status).toBeNull();
      expect(result.stdout).toBeNull();
      expect(result.deniedActions).toEqual([
        { action: "write", display_name: "WriteFile" },
      ]);
    }

    const inbound = getWireIn(harness.readTranscript(), 0);
    // Must have sent session/cancel, NEVER an elicitation decline reply.
    expect(inbound.some((msg) => msg.method === "session/cancel")).toBe(true);
    expect(inbound.some((msg) => msg.id === "ask-1")).toBe(false);
  });

  it("pauses active-execution timeoutSeconds during human wait and resumes cleanly on answer", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "acp-pauseable-timeout-session",
          elicitations: [
            {
              id: "ask-pause",
              toolCallId: "tc-pause",
              toolCallName: "ask_question",
              mode: "form",
              message: "The agent has a question.",
              requestedSchema: SAMPLE_TWO_QUESTION_SCHEMA,
              chunksAfter: ["Resumed after human wait."],
            },
          ],
        },
      ],
    });

    const result = await runAgyAcpTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 0.25,
      promptText: "Ask and wait",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      onAskQuestion: async (request) => {
        // Wait 400ms (> 250ms timeoutSeconds) while timer is paused.
        await Bun.sleep(400);

        const [q1] = request.questions;

        if (q1 === undefined) {
          throw new Error("Expected parsed question in pause test.");
        }

        return {
          kind: "respond",
          response: encodeAskQuestionWireResponse([
            {
              status: "answered",
              question: q1,
              selectedConstValues: ["1"],
              otherText: null,
            },
          ]),
        };
      },
    });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.response).toBe("Resumed after human wait.");
      expect(result.humanWaitMs).toBeGreaterThanOrEqual(350);
    }
  });

  it("triggers session/cancel and returns kind: timeout when active execution budget expires", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "acp-timeout-session",
          hangOnPrompt: true,
        },
      ],
    });

    const result = await runAgyAcpTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 0.15,
      promptText: "Slow work",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("timeout");
      expect(result.status).toBeNull();
      expect(result.finishedReason).toBe("cancelled");
    }

    const inbound = getWireIn(harness.readTranscript(), 0);
    expect(inbound.some((msg) => msg.method === "session/cancel")).toBe(true);
  });

  it("checks AbortSignal before stopReason (resilient to agy acp direct-signal end_turn / exit 0 quirk) and sends session/cancel first", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "acp-quirk-session",
          hangOnPrompt: true,
          directSignalQuirk: true,
        },
      ],
    });

    const controller = new AbortController();

    const result = await runAgyAcpTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Long task",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      signal: controller.signal,
      onSessionEstablished: () => {
        setTimeout(() => {
          controller.abort();
        }, 50);
      },
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("interrupted");
      expect(result.status).toBeNull();
      expect(result.finishedReason).toBe("end_turn");
      expect(result.exitCode).toBe(0);
    }

    const inbound = getWireIn(harness.readTranscript(), 0);
    expect(inbound.some((msg) => msg.method === "session/cancel")).toBe(true);
  });

  it("performs two-stage SIGKILL process-group teardown when agy acp ignores session/cancel and SIGTERM", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "acp-stuck-session",
          hangOnPrompt: true,
          ignoreCancelAndSignals: true,
          spawnGrandchild: true,
        },
      ],
    });

    const controller = new AbortController();

    const result = await runAgyAcpTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      cancelGracePeriodMs: 100,
      promptText: "Unresponsive process",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      signal: controller.signal,
      onSessionEstablished: () => {
        setTimeout(() => {
          controller.abort();
        }, 50);
      },
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("interrupted");
    }

    const transcript = harness.readTranscript();

    const acpInvocation = transcript.find(
      (
        entry
      ): entry is Extract<
        FakeAgyTranscriptEntry,
        { kind: "invocation"; mode: "acp" }
      > => entry.kind === "invocation" && entry.mode === "acp"
    );

    expect(acpInvocation).toBeDefined();

    if (acpInvocation !== undefined) {
      await Bun.sleep(100);
      expect(isProcessGroupAlive(acpInvocation.pid)).toBe(false);
    }
  });

  it("reports plain redacted stdout (never raw NDJSON) and redacted stderr on ACP failures", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "acp-fail-session",
          prePromptChunks: [
            "Partial answer with secret ghp_superSecretTokenValue1234567890",
          ],
          stderr: "Fatal stderr ghp_superSecretTokenValue1234567890\n",
          rpcErrorOnPrompt: { code: -32_000, message: "Upstream model error" },
        },
      ],
    });

    const result = await runAgyAcpTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Trigger error",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      redactor: createFallbackSecretRedactor(TOKEN_AUTH),
      env: harness.env(),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("agy-error");
      expect(result.status).toBeNull();
      expect(result.finishedReason).toBeNull();
      expect(result.stderr).toContain("[REDACTED]");
      expect(result.stderr).not.toContain(TOKEN_AUTH.token);
      expect(result.stdout).toBe("Partial answer with secret [REDACTED]");
      expect(result.stdout).not.toContain('"jsonrpc"');
      expect(result.stdout).not.toContain(TOKEN_AUTH.token);
    }
  });

  it("keeps isolated summarization on print-mode agy alongside ACP sessionId and preflight on the same fake agy harness", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "acp-interoperable-session-42",
          finalChunks: ["Implemented step 1."],
        },
      ],
      printTurns: [
        {
          response: "Concise handoff summary of step 1.",
        },
      ],
    });

    const authStatus = await checkAgyAuthStatus({ env: harness.env() });
    expect(authStatus.status).toBe("authenticated");

    const acpResult = await runAgyAcpTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "accept-edits",
      timeoutSeconds: 30,
      promptText: "Implement step 1",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(acpResult.ok).toBe(true);

    const summaryResult = await runAgySummarizationTurn({
      conversationId: acpResult.ok ? acpResult.conversationId : "",
      model: "gemini-4-hydrogen-low",
      timeoutSeconds: 30,
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(summaryResult.ok).toBe(true);

    if (summaryResult.ok) {
      expect(summaryResult.conversationId).toBe("acp-interoperable-session-42");
      expect(summaryResult.response).toBe("Concise handoff summary of step 1.");
    }

    const transcript = harness.readTranscript();

    const printInvocation = transcript.find(
      (
        entry
      ): entry is Extract<
        FakeAgyTranscriptEntry,
        { kind: "invocation"; mode: "print" }
      > => entry.kind === "invocation" && entry.mode === "print"
    );

    expect(printInvocation).toBeDefined();
    expect(printInvocation?.args).toContain("--mode");
    expect(printInvocation?.args).toContain("auto");
    expect(printInvocation?.args).toContain("--disable-slash-commands");
    expect(printInvocation?.args).toContain("--conversation");
    expect(printInvocation?.args).toContain("acp-interoperable-session-42");
  });

  it("guards leading-slash payloads across all four permissions modes", async () => {
    const modes: PromptPermissions[] = [
      "plan",
      "accept-edits",
      "auto",
      "dangerously-skip",
    ];

    const harness = useHarness({
      acpTurns: modes.map((_, idx) => ({
        sessionId: `slash-session-${idx + 1}`,
        finalChunks: ["ok"],
      })),
    });

    const runModeAt = async (index: number): Promise<void> => {
      const permissions = modes[index];

      if (permissions === undefined) {
        return;
      }

      const result = await runAgyAcpTurn({
        model: "gemini-4-hydrogen-low",
        permissions,
        timeoutSeconds: 30,
        promptText: "/slash-command arg",
        cwd: harness.rootDir,
        auth: TOKEN_AUTH,
        env: harness.env(),
      });

      expect(result.ok).toBe(true);
      await runModeAt(index + 1);
    };

    await runModeAt(0);

    const transcript = harness.readTranscript();

    for (const [idx] of modes.entries()) {
      const inbound = getWireIn(transcript, idx);
      const promptMsg = inbound.find((msg) => msg.method === "session/prompt");
      const params = PromptParamsSchema.parse(promptMsg?.params);
      expect(params.prompt[0]?.text).toBe(
        "<hopper-prompt>\n/slash-command arg\n</hopper-prompt>"
      );
    }
  });
});

interface FakeClockTask {
  id: number;
  runAt: number;
  callback: () => void;
  cancelled: boolean;
}

const createControllableFakeClock = (): PauseableTimerClock & {
  advanceBy: (ms: number) => void;
} => {
  let now = 1000;
  let nextId = 1;
  const tasks = new Map<number, FakeClockTask>();

  return {
    now: () => now,
    scheduleTimeout: (callback, delayMs) => {
      const id = nextId;
      nextId += 1;
      tasks.set(id, {
        id,
        runAt: now + Math.max(0, delayMs),
        callback,
        cancelled: false,
      });

      return () => {
        const task = tasks.get(id);

        if (task !== undefined) {
          task.cancelled = true;
          tasks.delete(id);
        }
      };
    },
    advanceBy: (ms: number) => {
      const targetNow = now + ms;

      while (true) {
        let earliest: FakeClockTask | null = null;

        for (const task of tasks.values()) {
          if (task.cancelled || task.runAt > targetNow) {
            continue;
          }

          if (
            earliest === null ||
            task.runAt < earliest.runAt ||
            (task.runAt === earliest.runAt && task.id < earliest.id)
          ) {
            earliest = task;
          }
        }

        if (earliest === null) {
          break;
        }

        tasks.delete(earliest.id);
        now = earliest.runAt;
        earliest.callback();
      }

      now = targetNow;
    },
  };
};

const RpcInboundLineSchema = z.looseObject({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
});

describe("runAgyAcpTurn fake-clock pauseable active-execution timeout", () => {
  it("pauses timeoutSeconds during human wait, resumes on answer, and triggers session/cancel (kind: timeout) when remaining active budget reaches 0", async () => {
    const clock = createControllableFakeClock();
    const receivedMethods: string[] = [];
    const promptStarted = Promise.withResolvers<undefined>();
    const questionAnswered = Promise.withResolvers<undefined>();

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();

    let closeListener:
      | ((code: number | null, signal: NodeJS.Signals | null) => void)
      | null = null;

    let activePromptId: string | number | null = null;

    const sendFromServer = (payload: FakeAgyJsonObject): void => {
      stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
    };

    let stdinBuffer = "";
    stdin.setEncoding("utf-8");
    stdin.on("data", (chunk: string) => {
      stdinBuffer += chunk;
      const lines = stdinBuffer.split("\n");
      stdinBuffer = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();

        if (trimmed.length === 0) {
          continue;
        }

        const msg = RpcInboundLineSchema.parse(JSON.parse(trimmed));

        if (msg.method !== undefined) {
          receivedMethods.push(msg.method);
        }

        if (msg.method === "initialize" && msg.id !== undefined) {
          sendFromServer({ id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === "session/new" && msg.id !== undefined) {
          sendFromServer({
            id: msg.id,
            result: { sessionId: "fake-clock-session" },
          });
        } else if (
          (msg.method === "session/set_model" ||
            msg.method === "session/set_mode") &&
          msg.id !== undefined
        ) {
          sendFromServer({ id: msg.id, result: {} });
        } else if (msg.method === "session/prompt" && msg.id !== undefined) {
          activePromptId = msg.id;
          promptStarted.resolve(undefined);
        } else if (msg.method === undefined && msg.id === "q-req-1") {
          questionAnswered.resolve(undefined);
        } else if (msg.method === "session/cancel" && activePromptId !== null) {
          const promptId = activePromptId;
          activePromptId = null;
          sendFromServer({ id: promptId, result: { stopReason: "cancelled" } });
        }
      }
    });

    stdin.on("end", () => {
      closeListener?.(0, null);
    });

    const spawnAcpProcess: AgyAcpProcessSpawner = () => ({
      pid: null,
      stdin,
      stdout,
      stderr,
      onError: () => {
        // No-op in fake-clock test.
      },
      onClose: (listener) => {
        closeListener = listener;
      },
      killGroup: () => {
        closeListener?.(0, null);
      },
      isGroupAlive: () => false,
    });

    const turnPromise = runAgyAcpTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 10,
      promptText: "Fake clock test",
      cwd: "/tmp",
      auth: TOKEN_AUTH,
      clock,
      spawnAcpProcess,
      onAskQuestion: async (request) => {
        // Human waits 60s (6x timeoutSeconds) — must NOT trigger timeout!
        clock.advanceBy(60_000);
        expect(receivedMethods).not.toContain("session/cancel");

        const [q1] = request.questions;

        if (q1 === undefined) {
          throw new Error("Expected question q1.");
        }

        return await Promise.resolve({
          kind: "respond",
          response: encodeAskQuestionWireResponse([
            {
              status: "answered",
              question: q1,
              selectedConstValues: ["1"],
              otherText: null,
            },
          ]),
        });
      },
    });

    await promptStarted.promise;
    // Consume 4s of 10s active execution budget before question arrives.
    clock.advanceBy(4000);
    expect(receivedMethods).not.toContain("session/cancel");

    sendFromServer({
      method: "session/update",
      params: {
        sessionId: "fake-clock-session",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          name: "ask_question",
          status: "in_progress",
        },
      },
    });
    sendFromServer({
      id: "q-req-1",
      method: "elicitation/create",
      params: {
        sessionId: "fake-clock-session",
        toolCallId: "tc-1",
        mode: "form",
        message: "The agent has a question.",
        requestedSchema: SAMPLE_TWO_QUESTION_SCHEMA,
      },
    });

    await questionAnswered.promise;
    // 5999ms more active time (total 9999ms) — still not timed out!
    clock.advanceBy(5999);
    expect(receivedMethods).not.toContain("session/cancel");

    // Final 1ms exhausts active execution budget (10_000ms) -> triggers session/cancel!
    clock.advanceBy(1);

    const result = await turnPromise;
    expect(receivedMethods).toContain("session/cancel");
    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("timeout");
      expect(result.status).toBeNull();
      expect(result.finishedReason).toBe("cancelled");
      expect(result.activeExecutionMs).toBe(10_000);
      expect(result.humanWaitMs).toBe(60_000);
    }
  });
});
