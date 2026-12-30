import { afterEach, describe, expect, it } from "bun:test";
import { PassThrough } from "node:stream";

import { z } from "zod";

import {
  createAgyTurnTransport,
  formatDeniedActionsSummary,
} from "./agy-turn-transport.ts";
import type {
  AgyAcpProcessHandle,
  AgyTurnClock,
} from "./agy-turn-transport.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import { HOPPER_STEP_SUMMARIZATION_PROMPT } from "./run-context.ts";
import { createFakeAgyHarness } from "./testing/fake-agy-harness.ts";
import type {
  FakeAgyAcpStartupMethod,
  FakeAgyHarness,
} from "./testing/fake-agy-harness.ts";
import { createFakeAgyTurnTransport } from "./testing/fake-agy-transport.ts";

const JsonValueSchema = z.json();
const WireMessageSchema = z.record(z.string(), JsonValueSchema);

type WireMessage = z.infer<typeof WireMessageSchema>;

const TOKEN_AUTH = {
  kind: "token",
  source: "credentials-store",
  token: "ghp_transport_secret_token_1234567890",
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

describe("createAgyTurnTransport.promptTurn (ACP subprocess)", () => {
  it("runs a fresh ACP prompt turn via session/new, reports session established, and returns response", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-fresh-1",
          prePromptChunks: ["Thinking... "],
          finalChunks: ["Done."],
          stderr: "informational warning\n",
        },
      ],
    });

    const establishedSessions: string[] = [];
    const stderrChunks: string[] = [];
    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Implement the feature.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      onSessionEstablished: (sessionId) => {
        establishedSessions.push(sessionId);
      },
      onStderr: (stderr) => {
        stderrChunks.push(stderr);
      },
    });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.conversationId).toBe("sess-fresh-1");
      expect(result.response).toBe("Thinking... Done.");
      expect(result.stderr).toContain("informational warning");
      expect(result.activeExecutionMs).toBeGreaterThanOrEqual(0);
      expect(result.humanWaitMs).toBe(0);
    }

    expect(establishedSessions).toEqual(["sess-fresh-1"]);
    expect(stderrChunks).toEqual(["informational warning\n"]);

    const transcript = harness.readTranscript();

    const invocation = transcript.find(
      (entry) => entry.kind === "invocation" && entry.mode === "acp"
    );

    expect(invocation?.kind === "invocation" ? invocation.args : []).toEqual([
      "acp",
    ]);

    const inboundMethods = transcript
      .filter((entry) => entry.kind === "wire" && entry.direction === "in")
      .map((entry) => (entry.kind === "wire" ? entry.message.method : null));

    expect(inboundMethods).toEqual([
      "initialize",
      "session/new",
      "session/set_model",
      "session/set_mode",
      "session/prompt",
    ]);
  });

  it("resumes an existing shared conversation via session/resume and re-applies model and mode", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-shared-1",
          resumeResetsModeToDefault: true,
          finalChunks: ["Continued turn."],
        },
      ],
    });

    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "claude-sonnet-4",
      permissions: "plan",
      timeoutSeconds: 30,
      promptText: "Review the plan.",
      conversationId: "sess-shared-1",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.conversationId).toBe("sess-shared-1");
      expect(result.response).toBe("Continued turn.");
    }

    const inboundMessages = harness
      .readTranscript()
      .filter((entry) => entry.kind === "wire" && entry.direction === "in")
      .map((entry) => (entry.kind === "wire" ? entry.message : null));

    expect(inboundMessages.map((msg) => msg?.method)).toEqual([
      "initialize",
      "session/resume",
      "session/set_model",
      "session/set_mode",
      "session/prompt",
    ]);

    const setModeMessage = inboundMessages.find(
      (msg) => msg?.method === "session/set_mode"
    );

    expect(setModeMessage?.params).toEqual({
      sessionId: "sess-shared-1",
      modeId: "plan",
    });
  });

  it("passes --dangerously-skip-permissions and omits session/set_mode for dangerously-skip", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-skip-1",
          finalChunks: ["Unrestricted."],
        },
      ],
    });

    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "dangerously-skip",
      timeoutSeconds: 30,
      promptText: "Run tests.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(result.ok).toBe(true);

    const transcript = harness.readTranscript();

    const invocation = transcript.find(
      (entry) => entry.kind === "invocation" && entry.mode === "acp"
    );

    expect(invocation?.kind === "invocation" ? invocation.args : []).toEqual([
      "acp",
      "--dangerously-skip-permissions",
    ]);

    const inboundMethods = transcript
      .filter((entry) => entry.kind === "wire" && entry.direction === "in")
      .map((entry) => (entry.kind === "wire" ? entry.message.method : null));

    expect(inboundMethods).toEqual([
      "initialize",
      "session/new",
      "session/set_model",
      "session/prompt",
    ]);
  });

  it("falls back to session/set_config_option when session/set_model returns -32601", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-fallback-1",
          unsupportedSetModel: true,
          finalChunks: ["Fallback worked."],
        },
      ],
    });

    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "accept-edits",
      timeoutSeconds: 30,
      promptText: "Apply edits.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(result.ok).toBe(true);

    const inboundMessages = harness
      .readTranscript()
      .filter((entry) => entry.kind === "wire" && entry.direction === "in")
      .map((entry) => (entry.kind === "wire" ? entry.message : null));

    expect(inboundMessages.map((msg) => msg?.method)).toEqual([
      "initialize",
      "session/new",
      "session/set_model",
      "session/set_config_option",
      "session/set_mode",
      "session/prompt",
    ]);

    const configOptionMsg = inboundMessages.find(
      (msg) => msg?.method === "session/set_config_option"
    );

    expect(configOptionMsg?.params).toEqual({
      sessionId: "sess-fallback-1",
      configId: "model",
      value: "gemini-4-hydrogen-low",
    });
  });

  it("assembles every session/prompt turn unconditionally as two text blocks with slashCommands order preservation, <hopper-turn /> sentinel, mid-body /browser isolation, and shared per-turn scoping", async () => {
    const harness = useHarness({
      acpTurns: [
        { sessionId: "sess-slash-plan", finalChunks: ["ok"] },
        { sessionId: "sess-slash-empty", finalChunks: ["ok"] },
        { sessionId: "sess-slash-ordered", finalChunks: ["ok"] },
        { sessionId: "sess-shared-1", finalChunks: ["turn 1"] },
        { sessionId: "sess-shared-1", finalChunks: ["turn 2"] },
      ],
    });

    const transport = createAgyTurnTransport();

    // 1. Omitted slashCommands + leading slash in payload -> <hopper-turn /> in prompt[0], raw payload in prompt[1] (no <hopper-prompt>)
    await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "plan",
      timeoutSeconds: 30,
      promptText: "  /review the diff",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    // 2. Empty slashCommands [] + mid-body unbackticked /browser inside <hopper-issue> -> isolated in prompt[1]
    const midBodyIssuePayload =
      "<hopper-issue>\nPlease verify /browser behavior without enabling it.\n</hopper-issue>\n\nImplement the fix.";

    await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      slashCommands: [],
      promptText: midBodyIssuePayload,
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    // 3. Declared slashCommands preserve order in prompt[0], payload stays untouched in prompt[1]
    await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      slashCommands: ["/boost", "/browser", "/my-skill"],
      promptText: "Verify the rendered web routes.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    // 4. Shared conversation Turn 1 with slashCommands -> prompt[0] = "/browser"
    await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      slashCommands: ["/browser"],
      promptText: "Run browser verification.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    // 5. Shared conversation Turn 2 via session/resume without slashCommands -> prompt[0] resets to "<hopper-turn />"
    await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      conversationId: "sess-shared-1",
      promptText: "Run final verification.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    const promptMessages = harness
      .readTranscript()
      .filter(
        (entry) =>
          entry.kind === "wire" &&
          entry.direction === "in" &&
          entry.message.method === "session/prompt"
      )
      .map((entry) => (entry.kind === "wire" ? entry.message.params : null));

    expect(promptMessages).toEqual([
      {
        sessionId: "sess-slash-plan",
        prompt: [
          { type: "text", text: "<hopper-turn />" },
          { type: "text", text: "  /review the diff" },
        ],
      },
      {
        sessionId: "sess-slash-empty",
        prompt: [
          { type: "text", text: "<hopper-turn />" },
          { type: "text", text: midBodyIssuePayload },
        ],
      },
      {
        sessionId: "sess-slash-ordered",
        prompt: [
          { type: "text", text: "/boost /browser /my-skill" },
          { type: "text", text: "Verify the rendered web routes." },
        ],
      },
      {
        sessionId: "sess-shared-1",
        prompt: [
          { type: "text", text: "/browser" },
          { type: "text", text: "Run browser verification." },
        ],
      },
      {
        sessionId: "sess-shared-1",
        prompt: [
          { type: "text", text: "<hopper-turn />" },
          { type: "text", text: "Run final verification." },
        ],
      },
    ]);
  });
});

describe("createAgyTurnTransport.promptTurn (permission denials, Agent Questions, excerpts, redaction, teardown)", () => {
  it("auto-rejects session/request_permission with reject_once, redacts deniedActions, and computes excerpt", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-denied-1",
          permissionRequests: [
            {
              id: "perm-1",
              name: "run_shell_command",
              title: `Run curl -H ${TOKEN_AUTH.token}`,
              options: [
                { optionId: "allow-once", kind: "allow_once" },
                { optionId: "deny-once", kind: "reject_once" },
              ],
            },
            {
              id: "perm-2",
              name: "run_shell_command",
              title: `Run curl -H ${TOKEN_AUTH.token}`,
              options: [{ optionId: "deny-once", kind: "reject_once" }],
            },
          ],
          finalChunks: [`Could not run command with ${TOKEN_AUTH.token}`],
        },
      ],
    });

    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "plan",
      timeoutSeconds: 30,
      promptText: "Inspect workspace.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("permission-denied");
      expect(result.deniedActions).toHaveLength(2);
      expect(result.deniedActions[0]).toEqual({
        action: "run_shell_command",
        display_name: "Run curl -H [REDACTED]",
      });
      expect(result.message).toContain('permissions: "plan"');
      expect(result.message).toContain("×2");
      expect(result.message).not.toContain(TOKEN_AUTH.token);
      expect(result.stdout).toBe("Could not run command with [REDACTED]");
      expect(result.stderr).toBe("");
      expect(result.excerpt).toBe("Could not run command with [REDACTED]");
    }

    const permissionReplies = harness
      .readTranscript()
      .filter(
        (entry) =>
          entry.kind === "wire" &&
          entry.direction === "in" &&
          (entry.message.id === "perm-1" || entry.message.id === "perm-2")
      )
      .map((entry) => (entry.kind === "wire" ? entry.message.result : null));

    expect(permissionReplies).toEqual([
      { outcome: { outcome: "selected", optionId: "deny-once" } },
      { outcome: { outcome: "selected", optionId: "deny-once" } },
    ]);
  });

  it("prefers non-empty stderr over extracted response for permission-denied excerpt", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-denied-stderr",
          permissionRequests: [
            {
              id: "perm-1",
              name: "write_file",
              title: "Write file",
            },
          ],
          finalChunks: ["Agent text reply"],
          stderr: "Permission denied detail on stderr\n",
        },
      ],
    });

    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Edit file.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("permission-denied");
      expect(result.excerpt).toBe("Permission denied detail on stderr\n");
    }
  });

  it('auto-approves session/request_permission with allow_once under permissions: "dangerously-skip" silently without session/set_mode', async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-ds-allow-once",
          permissionRequests: [
            {
              id: "perm-1",
              name: "write_file",
              title: "WriteFile",
              options: [
                { optionId: "allow-always-1", kind: "allow_always" },
                { optionId: "allow-once-1", kind: "allow_once" },
                { optionId: "deny-once-1", kind: "reject_once" },
              ],
            },
          ],
          finalChunks: ["Wrote file successfully."],
        },
      ],
    });

    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "dangerously-skip",
      timeoutSeconds: 30,
      promptText: "Write file.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.conversationId).toBe("sess-ds-allow-once");
      expect(result.response).toBe("Wrote file successfully.");
      expect(result.stderr).toBe("");
    }

    const transcript = harness.readTranscript();

    const invocation = transcript.find(
      (entry) => entry.kind === "invocation" && entry.mode === "acp"
    );

    expect(invocation?.kind === "invocation" ? invocation.args : []).toEqual([
      "acp",
      "--dangerously-skip-permissions",
    ]);

    const setModeCalls = transcript.filter(
      (entry) =>
        entry.kind === "wire" &&
        entry.direction === "in" &&
        entry.message.method === "session/set_mode"
    );

    expect(setModeCalls).toHaveLength(0);

    const permissionReplies = transcript
      .filter(
        (entry) =>
          entry.kind === "wire" &&
          entry.direction === "in" &&
          entry.message.id === "perm-1"
      )
      .map((entry) => (entry.kind === "wire" ? entry.message.result : null));

    expect(permissionReplies).toEqual([
      { outcome: { outcome: "selected", optionId: "allow-once-1" } },
    ]);
  });

  it('falls back to allow_always under permissions: "dangerously-skip" when allow_once is absent or lacks a non-empty optionId', async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-ds-allow-always",
          permissionRequests: [
            {
              id: "perm-absent",
              name: "write_file",
              title: "WriteFile",
              options: [
                { optionId: "allow-always-1", kind: "allow_always" },
                { optionId: "deny-once-1", kind: "reject_once" },
              ],
            },
            {
              id: "perm-empty-id",
              name: "run_shell_command",
              title: "Bash",
              options: [
                { optionId: "   ", kind: "allow_once" },
                { optionId: "allow-always-2", kind: "allow_always" },
                { optionId: "deny-once-2", kind: "reject_once" },
              ],
            },
          ],
          finalChunks: ["Completed via allow_always fallback."],
        },
      ],
    });

    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "dangerously-skip",
      timeoutSeconds: 30,
      promptText: "Ship PR.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.response).toBe("Completed via allow_always fallback.");
      expect(result.stderr).toBe("");
    }

    const permissionReplies = harness
      .readTranscript()
      .filter(
        (entry) =>
          entry.kind === "wire" &&
          entry.direction === "in" &&
          (entry.message.id === "perm-absent" ||
            entry.message.id === "perm-empty-id")
      )
      .map((entry) => (entry.kind === "wire" ? entry.message.result : null));

    expect(permissionReplies).toEqual([
      { outcome: { outcome: "selected", optionId: "allow-always-1" } },
      { outcome: { outcome: "selected", optionId: "allow-always-2" } },
    ]);
  });

  it('rejects and fails with permission-denied under permissions: "dangerously-skip" when no valid allow option is offered (including mixed turns and malformed params)', async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-ds-mixed-deny",
          permissionRequests: [
            {
              id: "perm-ok",
              name: "write_file",
              title: "WriteFile",
              options: [
                { optionId: "allow-once-ok", kind: "allow_once" },
                { optionId: "deny-once-ok", kind: "reject_once" },
              ],
            },
            {
              id: "perm-reject-only",
              name: "run_shell_command",
              title: `Run gh pr create --token ${TOKEN_AUTH.token}`,
              options: [{ optionId: "deny-only", kind: "reject_once" }],
            },
            {
              id: "perm-empty-options",
              name: "delete_file",
              title: "DeleteFile",
              options: [],
            },
          ],
          unknownServerRequests: [
            {
              id: "perm-omitted-params",
              method: "session/request_permission",
            },
            {
              id: "perm-null-params",
              method: "session/request_permission",
              params: null,
            },
            {
              id: "perm-malformed-params",
              method: "session/request_permission",
              params: {
                toolCall: { name: "bash", title: "Bash" },
                options: "not-an-array",
              },
            },
          ],
          finalChunks: ["Blocked by policy."],
        },
      ],
    });

    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "dangerously-skip",
      timeoutSeconds: 30,
      promptText: "Ship PR.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("permission-denied");
      expect(result.deniedActions).toEqual([
        {
          action: "run_shell_command",
          display_name: "Run gh pr create --token [REDACTED]",
        },
        {
          action: "delete_file",
          display_name: "DeleteFile",
        },
        { action: "unknown", display_name: "unknown" },
        { action: "unknown", display_name: "unknown" },
        { action: "unknown", display_name: "unknown" },
      ]);
      expect(result.message).toContain('permissions: "dangerously-skip"');
      expect(result.message).toContain("permissions.deny");
      expect(result.message).toContain("Workspace/Enterprise Admin Control");
      expect(result.message).not.toContain(TOKEN_AUTH.token);
    }

    const replyIds = new Set<unknown>([
      "perm-ok",
      "perm-reject-only",
      "perm-empty-options",
      "perm-omitted-params",
      "perm-null-params",
      "perm-malformed-params",
    ]);

    const permissionReplies = harness
      .readTranscript()
      .filter(
        (entry) =>
          entry.kind === "wire" &&
          entry.direction === "in" &&
          replyIds.has(entry.message.id)
      )
      .map((entry) =>
        entry.kind === "wire"
          ? { id: entry.message.id, result: entry.message.result }
          : null
      );

    expect(permissionReplies).toEqual([
      {
        id: "perm-ok",
        result: { outcome: { outcome: "selected", optionId: "allow-once-ok" } },
      },
      {
        id: "perm-reject-only",
        result: { outcome: { outcome: "selected", optionId: "deny-only" } },
      },
      {
        id: "perm-empty-options",
        result: { outcome: { outcome: "selected", optionId: "deny" } },
      },
      {
        id: "perm-omitted-params",
        result: { outcome: { outcome: "selected", optionId: "deny" } },
      },
      {
        id: "perm-null-params",
        result: { outcome: { outcome: "selected", optionId: "deny" } },
      },
      {
        id: "perm-malformed-params",
        result: { outcome: { outcome: "selected", optionId: "deny" } },
      },
    ]);
  });

  it("continues auto-rejecting session/request_permission under plan, accept-edits, and auto even when allow_once is offered", async () => {
    const strictModes = ["plan", "accept-edits", "auto"] as const;

    await Promise.all(
      strictModes.map(async (permissions) => {
        const harness = useHarness({
          acpTurns: [
            {
              sessionId: `sess-reject-${permissions}`,
              permissionRequests: [
                {
                  id: "perm-1",
                  name: "write_file",
                  title: "WriteFile",
                  options: [
                    { optionId: "allow-once-1", kind: "allow_once" },
                    { optionId: "deny-once-1", kind: "reject_once" },
                  ],
                },
              ],
              finalChunks: ["Rejected."],
            },
          ],
        });

        const transport = createAgyTurnTransport();

        const result = await transport.promptTurn({
          model: "gemini-4-hydrogen-low",
          permissions,
          timeoutSeconds: 30,
          promptText: "Edit file.",
          cwd: harness.rootDir,
          auth: TOKEN_AUTH,
          env: harness.env(),
        });

        expect(result.ok).toBe(false);

        if (!result.ok) {
          expect(result.kind).toBe("permission-denied");
          expect(result.deniedActions).toEqual([
            { action: "write_file", display_name: "WriteFile" },
          ]);
        }

        const permissionReplies = harness
          .readTranscript()
          .filter(
            (entry) =>
              entry.kind === "wire" &&
              entry.direction === "in" &&
              entry.message.id === "perm-1"
          )
          .map((entry) =>
            entry.kind === "wire" ? entry.message.result : null
          );

        expect(permissionReplies).toEqual([
          { outcome: { outcome: "selected", optionId: "deny-once-1" } },
        ]);
      })
    );
  });

  it("handles multi-round semantic Agent Questions (single, multi, Other, all-skipped decline) and hides ACP wire keys", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-aq-1",
          elicitations: [
            {
              id: "elicit-1",
              toolCallId: "tc-1",
              toolCallName: "ask_question",
              mode: "form",
              message: `Clarify approach for ${TOKEN_AUTH.token}`,
              chunksBefore: [`Context before round 1 (${TOKEN_AUTH.token})`],
              requestedSchema: {
                type: "object",
                properties: {
                  q2: {
                    type: "array",
                    title: "Which targets?",
                    items: {
                      anyOf: [
                        { const: "unit", title: "Unit tests" },
                        { const: "e2e", title: "E2E tests" },
                      ],
                    },
                  },
                  q2_other: { type: "string" },
                  q1: {
                    type: "string",
                    title: `Pick style for ${TOKEN_AUTH.token}`,
                    oneOf: [
                      { const: "minimal", title: "Minimal" },
                      {
                        const: "thorough",
                        title: `Thorough ${TOKEN_AUTH.token}`,
                      },
                    ],
                  },
                },
              },
              chunksAfter: ["Round 1 accepted. "],
            },
            {
              id: "elicit-2",
              toolCallId: "tc-2",
              toolCallName: "ask_question",
              mode: "form",
              message: "Optional follow-up",
              chunksBefore: ["Before round 2"],
              requestedSchema: {
                type: "object",
                properties: {
                  q1: {
                    type: "string",
                    title: "Any extra notes?",
                    oneOf: [{ const: "yes", title: "Yes" }],
                  },
                },
              },
              chunksAfter: ["Round 2 declined gracefully."],
            },
          ],
          finalChunks: [" All done."],
        },
      ],
    });

    const receivedRequests: {
      round: number;
      message: string;
      precedingContext: string;
      questions: unknown;
      keys: string[];
    }[] = [];

    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Work on issue.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      onAgentQuestion: async (request) => {
        receivedRequests.push({
          round: request.round,
          message: request.message,
          precedingContext: request.precedingContext,
          questions: request.questions,
          keys: Object.keys(request).toSorted(),
        });

        if (request.round === 1) {
          return await Promise.resolve({
            kind: "answer",
            answers: [
              {
                status: "answered",
                questionIndex: 1,
                selectedValues: ["thorough"],
                otherText: null,
              },
              {
                status: "answered",
                questionIndex: 2,
                selectedValues: ["unit", "e2e"],
                otherText: "snapshot",
              },
            ],
          });
        }

        return await Promise.resolve({
          kind: "answer",
          answers: [{ status: "skipped", questionIndex: 1 }],
        });
      },
    });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.response).toContain("Round 1 accepted.");
      expect(result.response).toContain("Round 2 declined gracefully.");
      expect(result.response).not.toContain(TOKEN_AUTH.token);
    }

    expect(receivedRequests).toHaveLength(2);
    expect(receivedRequests[0]).toEqual({
      round: 1,
      message: "Clarify approach for [REDACTED]",
      precedingContext: "Context before round 1 ([REDACTED])",
      keys: ["message", "precedingContext", "questions", "round", "signal"],
      questions: [
        {
          index: 1,
          prompt: "Pick style for [REDACTED]",
          selectionMode: "single",
          options: [
            { value: "minimal", title: "Minimal" },
            { value: "thorough", title: "Thorough [REDACTED]" },
          ],
          allowOther: false,
        },
        {
          index: 2,
          prompt: "Which targets?",
          selectionMode: "multi",
          options: [
            { value: "unit", title: "Unit tests" },
            { value: "e2e", title: "E2E tests" },
          ],
          allowOther: true,
        },
      ],
    });

    expect(receivedRequests[1]?.round).toBe(2);
    expect(receivedRequests[1]?.precedingContext).toBe(
      "Round 1 accepted. Before round 2"
    );

    const wireReplies = harness
      .readTranscript()
      .filter(
        (entry) =>
          entry.kind === "wire" &&
          entry.direction === "in" &&
          (entry.message.id === "elicit-1" || entry.message.id === "elicit-2")
      )
      .map((entry) =>
        entry.kind === "wire"
          ? { id: entry.message.id, result: entry.message.result }
          : null
      );

    expect(wireReplies).toEqual([
      {
        id: "elicit-1",
        result: {
          action: "accept",
          content: {
            q1: "thorough",
            q2: ["unit", "e2e"],
            q2_other: "snapshot",
          },
        },
      },
      {
        id: "elicit-2",
        result: {
          action: "decline",
        },
      },
    ]);
  });

  it("auto-declines non-ask_question elicitations with a redacted warning callback", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-non-aq",
          elicitations: [
            {
              id: "elicit-mcp-1",
              toolCallId: "tc-mcp-1",
              toolCallName: "github_oauth",
              mode: "url",
              message: `Authorize ${TOKEN_AUTH.token}`,
            },
          ],
          finalChunks: ["Continued after decline."],
        },
      ],
    });

    const warnings: string[] = [];
    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Proceed.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      onNonAskQuestionDeclined: (warning) => {
        warnings.push(warning);
      },
    });

    expect(result.ok).toBe(true);
    expect(warnings).toEqual([
      "Auto-declined non-ask_question elicitation: Authorize [REDACTED]",
    ]);

    const declineReply = harness
      .readTranscript()
      .find(
        (entry) =>
          entry.kind === "wire" &&
          entry.direction === "in" &&
          entry.message.id === "elicit-mcp-1"
      );

    expect(
      declineReply?.kind === "wire" ? declineReply.message.result : null
    ).toEqual({
      action: "decline",
    });
  });

  it("fails with unattended-agent-question when onAgentQuestion is omitted or returns unattended-reject, and interrupted on cancel", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-unattended-1",
          elicitations: [
            {
              id: "elicit-u1",
              toolCallId: "tc-u1",
              toolCallName: "ask_question",
              mode: "form",
              message: "Need input",
              requestedSchema: {
                type: "object",
                properties: {
                  q1: {
                    type: "string",
                    title: "Choose?",
                    oneOf: [{ const: "a", title: "A" }],
                  },
                },
              },
            },
          ],
        },
        {
          sessionId: "sess-unattended-2",
          elicitations: [
            {
              id: "elicit-u2",
              toolCallId: "tc-u2",
              toolCallName: "ask_question",
              mode: "form",
              message: "Need input 2",
              requestedSchema: {
                type: "object",
                properties: {
                  q1: {
                    type: "string",
                    title: "Choose?",
                    oneOf: [{ const: "a", title: "A" }],
                  },
                },
              },
            },
          ],
        },
        {
          sessionId: "sess-cancel-aq",
          elicitations: [
            {
              id: "elicit-c1",
              toolCallId: "tc-c1",
              toolCallName: "ask_question",
              mode: "form",
              message: "Cancel me",
              requestedSchema: {
                type: "object",
                properties: {
                  q1: {
                    type: "string",
                    title: "Choose?",
                    oneOf: [{ const: "a", title: "A" }],
                  },
                },
              },
            },
          ],
        },
      ],
    });

    const transport = createAgyTurnTransport();

    const omittedResult = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Run unattended.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      cancelGracePeriodMs: 100,
    });

    expect(omittedResult.ok).toBe(false);

    if (!omittedResult.ok) {
      expect(omittedResult.kind).toBe("unattended-agent-question");
      expect(omittedResult.message).toContain("unattended");
    }

    const rejectedResult = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Run unattended with callback.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      cancelGracePeriodMs: 100,
      onAgentQuestion: async () =>
        await Promise.resolve({
          kind: "unattended-reject",
          message: `Cannot prompt in CI with ${TOKEN_AUTH.token}`,
        }),
    });

    expect(rejectedResult.ok).toBe(false);

    if (!rejectedResult.ok) {
      expect(rejectedResult.kind).toBe("unattended-agent-question");
      expect(rejectedResult.message).toBe(
        "Cannot prompt in CI with [REDACTED]"
      );
    }

    const cancelledResult = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Cancel during question.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      cancelGracePeriodMs: 100,
      onAgentQuestion: async () => await Promise.resolve({ kind: "cancel" }),
    });

    expect(cancelledResult.ok).toBe(false);

    if (!cancelledResult.ok) {
      expect(cancelledResult.kind).toBe("interrupted");
    }
  });

  it("parses AGY_ERROR from stderr and prioritizes short_error/reason for excerpt", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-agy-err",
          exitCode: 1,
          stderr: `noise\nAGY_ERROR: ${JSON.stringify({
            status: "RESOURCE_EXHAUSTED",
            reason: "QUOTA_EXCEEDED",
            short_error: `Quota hit for ${TOKEN_AUTH.token}`,
          })}\n`,
          rpcErrorOnPrompt: {
            code: -32_000,
            message: "Internal error",
          },
        },
      ],
    });

    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Run.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("agy-error");
      expect(result.agyError?.short_error).toBe("Quota hit for [REDACTED]");
      expect(result.excerpt).toBe("Quota hit for [REDACTED]");
      expect(result.message).toContain("AGY_ERROR");
      expect(result.message).not.toContain(TOKEN_AUTH.token);
    }
  });

  it("sends session/cancel and tears down stubborn process groups (including grandchildren) on cancellation", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-cancel-1",
          hangOnPrompt: true,
          ignoreCancelAndSignals: true,
          spawnGrandchild: true,
        },
      ],
    });

    const controller = new AbortController();
    const transport = createAgyTurnTransport();

    const turnPromise = transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Hang forever.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      signal: controller.signal,
      cancelGracePeriodMs: 80,
      onSessionEstablished: () => {
        setTimeout(() => {
          controller.abort();
        }, 40);
      },
    });

    const result = await turnPromise;

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("interrupted");
    }

    const transcript = harness.readTranscript();

    const cancelMsg = transcript.find(
      (entry) =>
        entry.kind === "wire" &&
        entry.direction === "in" &&
        entry.message.method === "session/cancel"
    );

    expect(cancelMsg).toBeDefined();

    const invocation = transcript.find(
      (entry) => entry.kind === "invocation" && entry.mode === "acp"
    );

    const grandchildPid =
      invocation?.kind === "invocation" && invocation.mode === "acp"
        ? invocation.grandchildPid
        : null;

    expect(grandchildPid).not.toBeNull();

    if (grandchildPid !== null) {
      let alive = false;

      try {
        process.kill(grandchildPid, 0);
        alive = true;
      } catch {
        alive = false;
      }

      expect(alive).toBe(false);
    }
  });

  it("force-kills a hung post-cancel agy acp process group (including grandchildren) immediately on second Ctrl+C", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-force-shutdown-1",
          hangOnPrompt: true,
          hangOnExit: true,
          spawnGrandchild: true,
        },
      ],
    });

    const controller = new AbortController();
    const forceController = new AbortController();
    const transport = createAgyTurnTransport();

    const turnPromise = transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Cancel cleanly then hang on exit.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      signal: controller.signal,
      forceKillSignal: forceController.signal,
      cancelGracePeriodMs: 10_000,
      onSessionEstablished: () => {
        setTimeout(() => {
          controller.abort();
        }, 40);
      },
    });

    const PromptCancelledReplySchema = z.object({
      result: z.object({
        stopReason: z.literal("cancelled"),
      }),
    });

    const isPromptCancelledReply = (
      entry: ReturnType<typeof harness.readTranscript>[number]
    ): boolean =>
      entry.kind === "wire" &&
      entry.direction === "out" &&
      PromptCancelledReplySchema.safeParse(entry.message).success;

    const waitForPromptCancelledReply = async (
      timeoutMs: number
    ): Promise<boolean> => {
      if (harness.readTranscript().some(isPromptCancelledReply)) {
        return true;
      }

      const { promise, resolve } = Promise.withResolvers<boolean>();
      const deadline = Date.now() + timeoutMs;

      const interval = setInterval(() => {
        if (harness.readTranscript().some(isPromptCancelledReply)) {
          clearInterval(interval);
          resolve(true);
        } else if (Date.now() >= deadline) {
          clearInterval(interval);
          resolve(false);
        }
      }, 15);

      return await promise;
    };

    expect(await waitForPromptCancelledReply(5000)).toBe(true);

    // Give the transport a brief tick to enter post-RPC shutdown wait after reading the cancel reply.
    await Bun.sleep(25);

    const forceStartedAt = Date.now();
    forceController.abort();

    const result = await turnPromise;
    const elapsedMs = Date.now() - forceStartedAt;

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("interrupted");
    }

    expect(elapsedMs).toBeLessThan(3000);

    const transcript = harness.readTranscript();

    const invocation = transcript.find(
      (entry) => entry.kind === "invocation" && entry.mode === "acp"
    );

    expect(invocation).toBeDefined();

    if (invocation?.kind === "invocation" && invocation.mode === "acp") {
      expect(invocation.grandchildPid).not.toBeNull();

      await Bun.sleep(30);

      for (const pid of [invocation.pid, invocation.grandchildPid]) {
        if (pid === null) {
          continue;
        }

        let alive = false;

        try {
          process.kill(pid, 0);
          alive = true;
        } catch {
          alive = false;
        }

        expect(alive).toBe(false);
      }
    }
  });

  it("classifies direct-signal quirk as interrupted even when agy replies end_turn", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-quirk-1",
          hangOnPrompt: true,
          directSignalQuirk: true,
        },
      ],
    });

    const controller = new AbortController();
    const transport = createAgyTurnTransport();

    const turnPromise = transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Wait.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      signal: controller.signal,
      cancelGracePeriodMs: 100,
      onSessionEstablished: () => {
        setTimeout(() => {
          controller.abort();
        }, 40);
      },
    });

    const result = await turnPromise;

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("interrupted");
    }
  });

  it("closes stdin (EOF) immediately on real-subprocess startup stall timeout before sessionId exists", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-startup-eof",
          stallOnMethod: "initialize",
        },
      ],
    });

    const establishedSessions: string[] = [];
    const transport = createAgyTurnTransport();
    const startedAt = Date.now();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 0.2,
      promptText: "Stall on initialize.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      // Long grace period proves exit came from immediate stdin EOF rather than waiting for SIGTERM.
      cancelGracePeriodMs: 3000,
      onSessionEstablished: (sessionId) => {
        establishedSessions.push(sessionId);
      },
    });

    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(2000);
    expect(establishedSessions).toEqual([]);
    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("timeout");
      expect(result.exitCode).toBe(0);
      expect(result.activeExecutionMs).toBeGreaterThanOrEqual(180);
    }

    const inboundMethods = harness
      .readTranscript()
      .filter((entry) => entry.kind === "wire" && entry.direction === "in")
      .map((entry) => (entry.kind === "wire" ? entry.message.method : null));

    expect(inboundMethods).toEqual(["initialize"]);
  });

  it("escalates to SIGKILL and tears down stubborn process groups (including grandchildren) on real-subprocess startup stall", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-startup-stubborn",
          stallOnMethod: "session/new",
          ignoreCancelAndSignals: true,
          spawnGrandchild: true,
        },
      ],
    });

    const establishedSessions: string[] = [];
    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 0.25,
      promptText: "Stubborn startup stall.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      cancelGracePeriodMs: 80,
      onSessionEstablished: (sessionId) => {
        establishedSessions.push(sessionId);
      },
    });

    expect(establishedSessions).toEqual([]);
    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("timeout");
    }

    const transcript = harness.readTranscript();

    const inboundMethods = transcript
      .filter((entry) => entry.kind === "wire" && entry.direction === "in")
      .map((entry) => (entry.kind === "wire" ? entry.message.method : null));

    expect(inboundMethods).toEqual(["initialize", "session/new"]);

    const invocation = transcript.find(
      (entry) => entry.kind === "invocation" && entry.mode === "acp"
    );

    const grandchildPid =
      invocation?.kind === "invocation" && invocation.mode === "acp"
        ? invocation.grandchildPid
        : null;

    expect(grandchildPid).not.toBeNull();

    if (grandchildPid !== null) {
      let alive = false;

      try {
        process.kill(grandchildPid, 0);
        alive = true;
      } catch {
        alive = false;
      }

      expect(alive).toBe(false);
    }
  });

  it("replies with -32601 to unknown server-to-client requests over real stdio pipes and completes the turn", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-unknown-stdio",
          unknownServerRequests: [
            {
              id: "cap-str-1",
              method: "fs/read_text_file",
              params: { path: "/tmp/file.txt" },
              chunksBefore: ["Before unknown request. "],
              chunksAfter: ["Recovered from fs/read_text_file. "],
            },
            {
              id: 77,
              method: "terminal/create",
              params: null,
              chunksAfter: ["Recovered from terminal/create. "],
            },
            {
              id: "cap-arr-3",
              method: "custom/positional",
              params: ["one", 2],
              chunksAfter: ["Recovered from custom/positional. "],
            },
          ],
          finalChunks: ["Turn completed cleanly."],
        },
      ],
    });

    const declinedWarnings: string[] = [];
    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 10,
      promptText: "Handle unknown server requests over stdio.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      onNonAskQuestionDeclined: (warning) => {
        declinedWarnings.push(warning);
      },
    });

    expect(result.ok).toBe(true);
    expect(declinedWarnings).toEqual([]);

    if (result.ok) {
      expect(result.conversationId).toBe("sess-unknown-stdio");
      expect(result.response).toBe(
        "Before unknown request. Recovered from fs/read_text_file. Recovered from terminal/create. Recovered from custom/positional. Turn completed cleanly."
      );
    }

    const inboundErrorReplies = harness
      .readTranscript()
      .filter(
        (entry) =>
          entry.kind === "wire" &&
          entry.direction === "in" &&
          entry.message.error !== undefined
      )
      .map((entry) => (entry.kind === "wire" ? entry.message : null));

    expect(inboundErrorReplies).toEqual([
      {
        jsonrpc: "2.0",
        id: "cap-str-1",
        error: {
          code: -32_601,
          message: "Method not found: fs/read_text_file",
        },
      },
      {
        jsonrpc: "2.0",
        id: 77,
        error: {
          code: -32_601,
          message: "Method not found: terminal/create",
        },
      },
      {
        jsonrpc: "2.0",
        id: "cap-arr-3",
        error: {
          code: -32_601,
          message: "Method not found: custom/positional",
        },
      },
    ]);
  });
});

describe("createAgyTurnTransport.promptTurn (soft-error quota detection and turn hardening)", () => {
  it("fails with agy-error when stderr contains a parseable AGY_ERROR payload despite exitCode 0 and end_turn", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-agy-err-exit0",
          exitCode: 0,
          stopReason: "end_turn",
          finalChunks: ["Done."],
          stderr: `AGY_ERROR: ${JSON.stringify({
            status: "RESOURCE_EXHAUSTED",
            reason: "QUOTA_EXCEEDED",
            short_error: `Quota exhausted for ${TOKEN_AUTH.token}`,
          })}\n`,
        },
      ],
    });

    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Ship the change.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("agy-error");
      expect(result.exitCode).toBe(0);
      expect(result.finishedReason).toBe("end_turn");
      expect(result.agyError?.short_error).toBe(
        "Quota exhausted for [REDACTED]"
      );
      expect(result.excerpt).toBe("Quota exhausted for [REDACTED]");
      expect(result.message).toContain("AGY_ERROR");
      expect(result.message).not.toContain(TOKEN_AUTH.token);
    }
  });

  it("fails with agy-error when session/prompt omits stopReason despite exitCode 0", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-missing-stop-reason",
          exitCode: 0,
          omitStopReason: true,
          finalChunks: ["Partial response."],
        },
      ],
    });

    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Complete the task.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("agy-error");
      expect(result.exitCode).toBe(0);
      expect(result.finishedReason).toBeNull();
      expect(result.message).toContain("missing stopReason");
    }
  });

  it("fails with agy-error on zero-tool-call quota/usage-limit warning banners and surfaces redacted banner in message and excerpt", async () => {
    const banners = [
      "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h26m57s.",
      "  ⚠ Model quota reached. Resets in 30m.  ",
      "⚠ Organization quota reached. Contact your administrator.",
      "⚠ Quota reached. Try again later.",
      "⚠ Quota exceeded for current billing period.",
      "⚠ Usage limit reached. Resets in 2h.",
      "⚠ Rate limit exceeded. Please wait before retrying.",
      `⚠️ Individual quota reached for ${TOKEN_AUTH.token}. Resets in 15m.`,
    ];

    const transport = createAgyTurnTransport();

    await Promise.all(
      banners.map(async (rawBanner, index) => {
        const harness = useHarness({
          acpTurns: [
            {
              sessionId: `sess-quota-${index + 1}`,
              exitCode: 0,
              stopReason: "end_turn",
              finalChunks: [rawBanner],
              stderr:
                index === 0
                  ? "non-fatal telemetry warning on stderr\n"
                  : undefined,
            },
          ],
        });

        const expectedBanner = rawBanner
          .trim()
          .replaceAll(TOKEN_AUTH.token, "[REDACTED]");

        const result = await transport.promptTurn({
          model: "gemini-4-hydrogen-low",
          permissions: "auto",
          timeoutSeconds: 30,
          promptText: "Ship the change.",
          cwd: harness.rootDir,
          auth: TOKEN_AUTH,
          env: harness.env(),
        });

        expect(result.ok).toBe(false);

        if (!result.ok) {
          expect(result.kind).toBe("agy-error");
          expect(result.exitCode).toBe(0);
          expect(result.finishedReason).toBe("end_turn");
          expect(result.message).toContain(expectedBanner);
          expect(result.message).not.toContain(TOKEN_AUTH.token);
          expect(result.excerpt).toBe(expectedBanner);
        }

        const invocations = harness
          .readTranscript()
          .filter((entry) => entry.kind === "invocation");

        expect(invocations).toHaveLength(1);
        expect(invocations[0]?.mode).toBe("acp");
      })
    );
  });

  it("does not misclassify turns as quota failures when at least one tool_call update occurred (even without toolCallId or name)", async () => {
    const banner =
      "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h26m57s.";

    const cases = [
      {
        sessionId: "sess-tool-named",
        toolCalls: [{ toolCallId: "tc-1", name: "run_command" }],
      },
      {
        sessionId: "sess-tool-anonymous",
        toolCalls: [{}],
      },
    ];

    const transport = createAgyTurnTransport();

    await Promise.all(
      cases.map(async (testCase) => {
        const harness = useHarness({
          acpTurns: [
            {
              sessionId: testCase.sessionId,
              exitCode: 0,
              stopReason: "end_turn",
              toolCalls: testCase.toolCalls,
              finalChunks: [banner],
            },
          ],
        });

        const result = await transport.promptTurn({
          model: "gemini-4-hydrogen-low",
          permissions: "auto",
          timeoutSeconds: 30,
          promptText: "Inspect quota handling.",
          cwd: harness.rootDir,
          auth: TOKEN_AUTH,
          env: harness.env(),
        });

        expect(result.ok).toBe(true);

        if (result.ok) {
          expect(result.conversationId).toBe(testCase.sessionId);
          expect(result.response).toBe(banner);
        }
      })
    );
  });

  it("does not misclassify zero-tool-call prose or code blocks quoting quota warning banners", async () => {
    const responses = [
      'When `agy acp` hits a limit, it prints "⚠ Individual quota reached. Resets in 1h." and exits 0.',
      "⚠ Individual quota reached. Please upgrade your subscription.\n\nHere is how we should document and test this failure mode in the transport.",
      "⚠ Quota exceeded.\n```ts\nexpect(result.kind).toBe('agy-error');\n```",
      "⚠ Warning: please make sure to check for quota exceeded errors in retry logic.",
    ];

    const transport = createAgyTurnTransport();

    await Promise.all(
      responses.map(async (expectedResponse, index) => {
        const harness = useHarness({
          acpTurns: [
            {
              sessionId: `sess-prose-${index + 1}`,
              exitCode: 0,
              stopReason: "end_turn",
              finalChunks: [expectedResponse],
            },
          ],
        });

        const result = await transport.promptTurn({
          model: "gemini-4-hydrogen-low",
          permissions: "auto",
          timeoutSeconds: 30,
          promptText: "Explain quota error handling.",
          cwd: harness.rootDir,
          auth: TOKEN_AUTH,
          env: harness.env(),
        });

        expect(result.ok).toBe(true);

        if (result.ok) {
          expect(result.response).toBe(expectedResponse);
        }
      })
    );
  });
});

const createFakeClock = () => {
  let currentTime = 0;
  let nextTimerId = 1;
  const timers = new Map<number, { runAt: number; callback: () => void }>();

  const clock: AgyTurnClock = {
    now: () => currentTime,
    scheduleTimeout: (callback, delayMs) => {
      const id = nextTimerId;
      nextTimerId += 1;
      timers.set(id, { runAt: currentTime + delayMs, callback });

      return () => {
        timers.delete(id);
      };
    },
  };

  const advanceBy = (ms: number): void => {
    const target = currentTime + ms;

    while (true) {
      let nextEntry: {
        id: number;
        runAt: number;
        callback: () => void;
      } | null = null;

      for (const [id, entry] of timers) {
        if (
          entry.runAt <= target &&
          (nextEntry === null || entry.runAt < nextEntry.runAt)
        ) {
          nextEntry = { id, ...entry };
        }
      }

      if (nextEntry === null) {
        break;
      }

      timers.delete(nextEntry.id);
      currentTime = nextEntry.runAt;
      nextEntry.callback();
    }

    currentTime = target;
  };

  return { clock, advanceBy };
};

const createMockAcpProcess = () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const errorListeners: ((error: Error) => void)[] = [];

  const closeListeners: ((
    code: number | null,
    signal: NodeJS.Signals | null
  ) => void)[] = [];

  const sentMessages: WireMessage[] = [];
  const receivedSignals: NodeJS.Signals[] = [];

  let lineBuffer = "";
  stdin.setEncoding("utf-8");
  stdin.on("data", (chunk: string) => {
    lineBuffer += chunk;
    const lines = lineBuffer.split("\n");
    lineBuffer = lines.pop() ?? "";

    for (const line of lines) {
      if (line.trim().length > 0) {
        sentMessages.push(WireMessageSchema.parse(JSON.parse(line)));
      }
    }
  });

  const handle: AgyAcpProcessHandle = {
    pid: 42_424,
    stdin,
    stdout,
    stderr,
    onError: (listener) => {
      errorListeners.push(listener);
    },
    onClose: (listener) => {
      closeListeners.push(listener);
    },
    killGroup: (signal) => {
      receivedSignals.push(signal);
    },
    isGroupAlive: () => false,
  };

  const emitMessage = (payload: WireMessage): void => {
    stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
  };

  const emitRawChunk = (chunk: string): void => {
    stdout.write(chunk);
  };

  const emitClose = (code: number | null = 0): void => {
    for (const listener of closeListeners) {
      listener(code, null);
    }
  };

  const emitError = (error: Error): void => {
    for (const listener of errorListeners) {
      listener(error);
    }
  };

  return {
    handle,
    sentMessages,
    receivedSignals,
    emitMessage,
    emitRawChunk,
    emitClose,
    emitError,
  };
};

const waitForAbortSignal = async (signal: AbortSignal): Promise<void> => {
  if (signal.aborted) {
    return;
  }

  const { promise, resolve } = Promise.withResolvers<undefined>();

  signal.addEventListener(
    "abort",
    () => {
      resolve(undefined);
    },
    { once: true }
  );

  await promise;
};

describe("createAgyTurnTransport.promptTurn (private factory seams: fake clock & spawn errors)", () => {
  it("pauses active-execution timeout across multi-minute human wait and expires at exact remaining budget", async () => {
    const fakeClock = createFakeClock();
    const mockProc = createMockAcpProcess();
    const questionGate = Promise.withResolvers<undefined>();

    mockProc.handle.stdin.on("data", () => {
      const latest = mockProc.sentMessages.at(-1);

      if (latest === undefined) {
        return;
      }

      const latestId = latest.id ?? null;

      if (latest.method === "initialize") {
        mockProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/new") {
        mockProc.emitMessage({
          id: latestId,
          result: { sessionId: "sess-clock-1" },
        });
      } else if (
        latest.method === "session/set_model" ||
        latest.method === "session/set_mode"
      ) {
        mockProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/prompt") {
        // Active work for 4s, then raise an Agent Question
        fakeClock.advanceBy(4000);
        mockProc.emitMessage({
          id: "elicit-clock-1",
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Hold for human",
            requestedSchema: {
              type: "object",
              properties: {
                q1: {
                  type: "string",
                  title: "Continue?",
                  oneOf: [{ const: "yes", title: "Yes" }],
                },
              },
            },
          },
        });
      } else if (latest.id === "elicit-clock-1") {
        // After answer, advance 5_999ms (still under 10s active budget), then +1ms to hit exact timeout
        fakeClock.advanceBy(5999);
        fakeClock.advanceBy(1);
      } else if (latest.method === "session/cancel") {
        mockProc.emitClose(0);
      }
    });

    const transport = createAgyTurnTransport({
      spawnAcpProcess: () => mockProc.handle,
      clock: fakeClock.clock,
    });

    let questionStarted = false;

    const turnPromise = transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 10,
      promptText: "Timed prompt",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      onAgentQuestion: async () => {
        questionStarted = true;
        // Simulate 5 minutes of human thinking time while paused!
        fakeClock.advanceBy(300_000);
        await questionGate.promise;

        return {
          kind: "answer",
          answers: [
            {
              status: "answered",
              questionIndex: 1,
              selectedValues: ["yes"],
              otherText: null,
            },
          ],
        };
      },
    });

    await Bun.sleep(10);
    expect(questionStarted).toBe(true);
    // Must NOT have timed out during 300s of human wait!
    expect(
      mockProc.sentMessages.some((msg) => msg.method === "session/cancel")
    ).toBe(false);

    questionGate.resolve(undefined);
    const result = await turnPromise;

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("timeout");
      expect(result.message).toContain("10s");
      expect(result.activeExecutionMs).toBe(10_000);
      expect(result.humanWaitMs).toBe(300_000);
    }
  });

  it("returns redacted spawn-error when spawnAcpProcess throws synchronously or emits error", async () => {
    const syncTransport = createAgyTurnTransport({
      spawnAcpProcess: () => {
        throw new Error(`ENOENT for ${TOKEN_AUTH.token}`);
      },
    });

    const syncResult = await syncTransport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 10,
      promptText: "Run",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
    });

    expect(syncResult.ok).toBe(false);

    if (!syncResult.ok) {
      expect(syncResult.kind).toBe("spawn-error");
      expect(syncResult.message).toContain("[REDACTED]");
      expect(syncResult.message).not.toContain(TOKEN_AUTH.token);
      expect(syncResult.excerpt).toBeNull();
    }

    const mockProc = createMockAcpProcess();

    const asyncTransport = createAgyTurnTransport({
      spawnAcpProcess: () => {
        queueMicrotask(() => {
          mockProc.emitError(new Error(`EACCES ${TOKEN_AUTH.token}`));
        });

        return mockProc.handle;
      },
    });

    const asyncResult = await asyncTransport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 10,
      promptText: "Run",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
    });

    expect(asyncResult.ok).toBe(false);

    if (!asyncResult.ok) {
      expect(asyncResult.kind).toBe("spawn-error");
      expect(asyncResult.message).toContain("[REDACTED]");
      expect(asyncResult.message).not.toContain(TOKEN_AUTH.token);
    }
  });

  it("aborts and awaits an active Agent Question on mid-question crash and classifies as agy-error", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-crash-mid-q",
          elicitations: [
            {
              id: "elic-crash-1",
              requestedSchema: {
                type: "object",
                properties: {
                  q1: {
                    type: "string",
                    title: "Proceed?",
                    oneOf: [{ const: "yes", title: "Yes" }],
                  },
                },
              },
              crashAfterMs: 40,
              crashExitCode: 1,
              crashStderr: "fatal: agent crashed mid-question\n",
            },
          ],
        },
      ],
    });

    let questionSettledBeforeTurnReturn = false;
    let observedSignalAborted = false;

    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Ask and crash.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      onAgentQuestion: async (request) => {
        await waitForAbortSignal(request.signal);

        observedSignalAborted = request.signal.aborted;
        // Simulate async teardown (clearing picker / resolving lifecycle) after abort.
        await Bun.sleep(30);
        questionSettledBeforeTurnReturn = true;

        return { kind: "cancel" };
      },
    });

    expect(observedSignalAborted).toBe(true);
    expect(questionSettledBeforeTurnReturn).toBe(true);
    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("agy-error");
      expect(result.exitCode).toBe(1);
    }

    const inboundMethods = harness
      .readTranscript()
      .filter((entry) => entry.kind === "wire" && entry.direction === "in")
      .map((entry) => (entry.kind === "wire" ? entry.message.method : null));

    expect(inboundMethods).not.toContain("session/cancel");
  });

  it("aborts and awaits an open Agent Question and fails as agy-error on premature end_turn", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-premature-end",
          elicitations: [
            {
              id: "elic-premature-1",
              requestedSchema: {
                type: "object",
                properties: {
                  q1: {
                    type: "string",
                    title: "Pick an option",
                    oneOf: [{ const: "a", title: "A" }],
                  },
                },
              },
              endTurnAfterMs: 40,
            },
          ],
        },
      ],
    });

    let questionSettledBeforeTurnReturn = false;
    let observedAbort = false;

    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Ask then end turn prematurely.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      onAgentQuestion: async (request) => {
        await waitForAbortSignal(request.signal);

        observedAbort = request.signal.aborted;
        await Bun.sleep(30);
        questionSettledBeforeTurnReturn = true;

        return { kind: "cancel" };
      },
    });

    expect(observedAbort).toBe(true);
    expect(questionSettledBeforeTurnReturn).toBe(true);
    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("agy-error");
      expect(result.message).toContain("Agent Question");
    }

    const inboundMethods = harness
      .readTranscript()
      .filter((entry) => entry.kind === "wire" && entry.direction === "in")
      .map((entry) => (entry.kind === "wire" ? entry.message.method : null));

    expect(inboundMethods).not.toContain("session/cancel");
  });

  it("auto-declines overlapping ask_question without calling handler or stderr callback and ignores late elicitations after teardown", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-overlap-late",
          elicitations: [
            {
              id: "elic-primary",
              requestedSchema: {
                type: "object",
                properties: {
                  q1: {
                    type: "string",
                    title: "Primary question",
                    oneOf: [{ const: "yes", title: "Yes" }],
                  },
                },
              },
              overlappingElicitations: [
                {
                  id: "elic-overlap-1",
                  delayMs: 15,
                  requestedSchema: {
                    type: "object",
                    properties: {
                      q1: {
                        type: "string",
                        title: "Overlapping question",
                        oneOf: [{ const: "no", title: "No" }],
                      },
                    },
                  },
                },
              ],
            },
          ],
          lateElicitationsAfterPromptEnd: [
            {
              id: "elic-late-1",
              requestedSchema: {
                type: "object",
                properties: {
                  q1: {
                    type: "string",
                    title: "Late question",
                    oneOf: [{ const: "late", title: "Late" }],
                  },
                },
              },
            },
          ],
          finalChunks: ["Completed after primary answer."],
        },
      ],
    });

    let questionCalls = 0;
    const declinedWarnings: string[] = [];
    const transport = createAgyTurnTransport();

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Handle overlap and late elicitation.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      onNonAskQuestionDeclined: (warning) => {
        declinedWarnings.push(warning);
      },
      onAgentQuestion: async () => {
        questionCalls += 1;
        // Stay open long enough for the overlapping elicitation to arrive.
        await Bun.sleep(60);

        return {
          kind: "answer",
          answers: [
            {
              status: "answered",
              questionIndex: 1,
              selectedValues: ["yes"],
              otherText: null,
            },
          ],
        };
      },
    });

    expect(result.ok).toBe(true);
    expect(questionCalls).toBe(1);
    expect(declinedWarnings).toEqual([]);

    const wireIn = harness
      .readTranscript()
      .filter((entry) => entry.kind === "wire" && entry.direction === "in")
      .map((entry) => (entry.kind === "wire" ? entry.message : null));

    const overlapReply = wireIn.find((msg) => msg?.id === "elic-overlap-1");
    expect(overlapReply?.result).toEqual({ action: "decline" });

    const lateReply = wireIn.find((msg) => msg?.id === "elic-late-1");
    expect(lateReply).toBeUndefined();
  });

  it("handles spawn error during an open Agent Question without misclassifying as interrupted or writing to stdin", async () => {
    const mockProc = createMockAcpProcess();
    const questionStarted = Promise.withResolvers<undefined>();
    let questionSettled = false;

    mockProc.handle.stdin.on("data", () => {
      const latest = mockProc.sentMessages.at(-1);

      if (latest === undefined) {
        return;
      }

      const latestId = latest.id ?? null;

      if (latest.method === "initialize") {
        mockProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/new") {
        mockProc.emitMessage({
          id: latestId,
          result: { sessionId: "sess-spawn-err-q" },
        });
      } else if (
        latest.method === "session/set_model" ||
        latest.method === "session/set_mode"
      ) {
        mockProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/prompt") {
        mockProc.emitMessage({
          id: "elic-spawn-err",
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Waiting when spawn error fires",
            requestedSchema: {
              type: "object",
              properties: {
                q1: {
                  type: "string",
                  title: "Continue?",
                  oneOf: [{ const: "yes", title: "Yes" }],
                },
              },
            },
          },
        });
      }
    });

    const transport = createAgyTurnTransport({
      spawnAcpProcess: () => mockProc.handle,
    });

    const turnPromise = transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 10,
      promptText: "Prompt",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      onAgentQuestion: async (request) => {
        questionStarted.resolve(undefined);
        await waitForAbortSignal(request.signal);
        await Bun.sleep(20);
        questionSettled = true;

        return { kind: "cancel" };
      },
    });

    await questionStarted.promise;
    mockProc.emitError(new Error(`EPIPE ${TOKEN_AUTH.token}`));

    const result = await turnPromise;

    expect(questionSettled).toBe(true);
    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("spawn-error");
      expect(result.message).toContain("[REDACTED]");
      expect(result.message).not.toContain(TOKEN_AUTH.token);
    }

    expect(
      mockProc.sentMessages.some((msg) => msg.method === "session/cancel")
    ).toBe(false);
    expect(
      mockProc.sentMessages.some((msg) => msg.id === "elic-spawn-err")
    ).toBe(false);
  });

  it("handles user answer submission racing with subprocess close without writing to closed stdin or restarting timer", async () => {
    const fakeClock = createFakeClock();
    const mockProc = createMockAcpProcess();
    const questionStarted = Promise.withResolvers<undefined>();
    const answerGate = Promise.withResolvers<undefined>();

    mockProc.handle.stdin.on("data", () => {
      const latest = mockProc.sentMessages.at(-1);

      if (latest === undefined) {
        return;
      }

      const latestId = latest.id ?? null;

      if (latest.method === "initialize") {
        mockProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/new") {
        mockProc.emitMessage({
          id: latestId,
          result: { sessionId: "sess-race-1" },
        });
      } else if (
        latest.method === "session/set_model" ||
        latest.method === "session/set_mode"
      ) {
        mockProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/prompt") {
        fakeClock.advanceBy(2000);
        mockProc.emitMessage({
          id: "elic-race-1",
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Race question",
            requestedSchema: {
              type: "object",
              properties: {
                q1: {
                  type: "string",
                  title: "Submit?",
                  oneOf: [{ const: "yes", title: "Yes" }],
                },
              },
            },
          },
        });
      }
    });

    const transport = createAgyTurnTransport({
      spawnAcpProcess: () => mockProc.handle,
      clock: fakeClock.clock,
    });

    const turnPromise = transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 10,
      promptText: "Race prompt",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      onAgentQuestion: async () => {
        questionStarted.resolve(undefined);
        fakeClock.advanceBy(5000);
        await answerGate.promise;
        // Simulate cleanup time after close; humanWaitMs must already be frozen at 5000ms.
        fakeClock.advanceBy(3000);

        return {
          kind: "answer",
          answers: [
            {
              status: "answered",
              questionIndex: 1,
              selectedValues: ["yes"],
              otherText: null,
            },
          ],
        };
      },
    });

    await questionStarted.promise;
    // Close subprocess and resolve the user's answer in the same tick.
    mockProc.handle.stdin.end();
    mockProc.emitClose(1);
    answerGate.resolve(undefined);

    const result = await turnPromise;

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("agy-error");
      expect(result.exitCode).toBe(1);
      expect(result.activeExecutionMs).toBe(2000);
      expect(result.humanWaitMs).toBe(5000);
    }

    expect(mockProc.sentMessages.some((msg) => msg.id === "elic-race-1")).toBe(
      false
    );
    expect(
      mockProc.sentMessages.some((msg) => msg.method === "session/cancel")
    ).toBe(false);
  });

  it("ignores late elicitation/create arriving in the same stdout chunk as session/prompt response or during teardown window", async () => {
    const sameChunkProc = createMockAcpProcess();
    let sameChunkQuestionCalls = 0;

    sameChunkProc.handle.stdin.on("data", () => {
      const latest = sameChunkProc.sentMessages.at(-1);

      if (latest === undefined) {
        return;
      }

      const latestId = latest.id ?? null;

      if (latest.method === "initialize") {
        sameChunkProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/new") {
        sameChunkProc.emitMessage({
          id: latestId,
          result: { sessionId: "sess-same-chunk" },
        });
      } else if (
        latest.method === "session/set_model" ||
        latest.method === "session/set_mode"
      ) {
        sameChunkProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/prompt") {
        // Emit session/prompt completion AND a trailing elicitation/create in a single stdout write.
        const promptDone = JSON.stringify({
          jsonrpc: "2.0",
          id: latestId,
          result: { stopReason: "end_turn" },
        });

        const lateElicitation = JSON.stringify({
          jsonrpc: "2.0",
          id: "elic-same-chunk",
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Trailing question in same chunk",
            requestedSchema: {
              type: "object",
              properties: {
                q1: {
                  type: "string",
                  title: "Late?",
                  oneOf: [{ const: "yes", title: "Yes" }],
                },
              },
            },
          },
        });

        sameChunkProc.emitRawChunk(`${promptDone}\n${lateElicitation}\n`);
        queueMicrotask(() => {
          sameChunkProc.emitClose(0);
        });
      }
    });

    const sameChunkTransport = createAgyTurnTransport({
      spawnAcpProcess: () => sameChunkProc.handle,
    });

    const sameChunkResult = await sameChunkTransport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 10,
      promptText: "Same chunk test",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      onAgentQuestion: async () => {
        sameChunkQuestionCalls += 1;

        return await Promise.resolve({ kind: "cancel" });
      },
    });

    expect(sameChunkResult.ok).toBe(true);
    expect(sameChunkQuestionCalls).toBe(0);
    expect(
      sameChunkProc.sentMessages.some((msg) => msg.id === "elic-same-chunk")
    ).toBe(false);

    // Also verify a late elicitation arriving after teardown starts (external signal abort) is ignored.
    const teardownProc = createMockAcpProcess();
    const abortController = new AbortController();
    let teardownQuestionCalls = 0;

    teardownProc.handle.stdin.on("data", () => {
      const latest = teardownProc.sentMessages.at(-1);

      if (latest === undefined) {
        return;
      }

      const latestId = latest.id ?? null;

      if (latest.method === "initialize") {
        teardownProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/new") {
        teardownProc.emitMessage({
          id: latestId,
          result: { sessionId: "sess-teardown-window" },
        });
      } else if (
        latest.method === "session/set_model" ||
        latest.method === "session/set_mode"
      ) {
        teardownProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/prompt") {
        abortController.abort();
      } else if (latest.method === "session/cancel") {
        // Agent sends a late elicitation during teardown before closing.
        teardownProc.emitMessage({
          id: "elic-during-teardown",
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Late during teardown",
            requestedSchema: {
              type: "object",
              properties: {
                q1: {
                  type: "string",
                  title: "Late?",
                  oneOf: [{ const: "yes", title: "Yes" }],
                },
              },
            },
          },
        });
        teardownProc.emitClose(0);
      }
    });

    const teardownTransport = createAgyTurnTransport({
      spawnAcpProcess: () => teardownProc.handle,
    });

    const teardownResult = await teardownTransport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 10,
      promptText: "Teardown window test",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      signal: abortController.signal,
      onAgentQuestion: async () => {
        teardownQuestionCalls += 1;

        return await Promise.resolve({ kind: "cancel" });
      },
    });

    expect(teardownResult.ok).toBe(false);

    if (!teardownResult.ok) {
      expect(teardownResult.kind).toBe("interrupted");
    }

    expect(teardownQuestionCalls).toBe(0);
    expect(
      teardownProc.sentMessages.some((msg) => msg.id === "elic-during-teardown")
    ).toBe(false);
  });

  it("times out when initialize stalls, closes stdin immediately without session/cancel, and records startup activeExecutionMs", async () => {
    const fakeClock = createFakeClock();
    const mockProc = createMockAcpProcess();
    const establishedSessions: string[] = [];
    let stdinEnded = false;

    mockProc.handle.stdin.on("finish", () => {
      stdinEnded = true;
      mockProc.emitClose(0);
    });

    mockProc.handle.stdin.on("data", () => {
      const latest = mockProc.sentMessages.at(-1);

      if (latest?.method === "initialize") {
        fakeClock.advanceBy(10_000);
      }
    });

    const transport = createAgyTurnTransport({
      spawnAcpProcess: () => mockProc.handle,
      clock: fakeClock.clock,
    });

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 10,
      promptText: "Run prompt",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      cancelGracePeriodMs: 5000,
      onSessionEstablished: (sessionId) => {
        establishedSessions.push(sessionId);
      },
    });

    expect(stdinEnded).toBe(true);
    expect(establishedSessions).toEqual([]);
    expect(mockProc.sentMessages.map((msg) => msg.method)).toEqual([
      "initialize",
    ]);
    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("timeout");
      expect(result.activeExecutionMs).toBe(10_000);
      expect(result.humanWaitMs).toBe(0);
    }
  });

  it("counts startup duration toward activeExecutionMs and shares the Step timeout budget with prompt execution", async () => {
    const fakeClock = createFakeClock();
    const mockProc = createMockAcpProcess();

    mockProc.handle.stdin.on("finish", () => {
      mockProc.emitClose(0);
    });

    mockProc.handle.stdin.on("data", () => {
      const latest = mockProc.sentMessages.at(-1);

      if (latest === undefined) {
        return;
      }

      const latestId = latest.id ?? null;

      if (latest.method === "initialize") {
        fakeClock.advanceBy(1000);
        mockProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/new") {
        fakeClock.advanceBy(700);
        mockProc.emitMessage({
          id: latestId,
          result: { sessionId: "sess-startup-budget" },
        });
      } else if (latest.method === "session/set_model") {
        fakeClock.advanceBy(500);
        mockProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/set_mode") {
        fakeClock.advanceBy(300);
        mockProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/prompt") {
        fakeClock.advanceBy(1500);
        mockProc.emitMessage({
          method: "session/update",
          params: {
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Completed." },
            },
          },
        });
        mockProc.emitMessage({
          id: latestId,
          result: { stopReason: "end_turn" },
        });
      }
    });

    const transport = createAgyTurnTransport({
      spawnAcpProcess: () => mockProc.handle,
      clock: fakeClock.clock,
    });

    const result = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 10,
      promptText: "Run with startup timing",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
    });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.conversationId).toBe("sess-startup-budget");
      expect(result.response).toBe("Completed.");
      expect(result.activeExecutionMs).toBe(4000);
      expect(result.humanWaitMs).toBe(0);
    }
  });

  it("times out across session/new, session/resume, session/set_model, session/set_config_option, and session/set_mode stalls", async () => {
    const cases: {
      stallMethod: Exclude<FakeAgyAcpStartupMethod, "initialize">;
      conversationId?: string;
      unsupportedSetModel?: boolean;
      expectSessionEstablished: boolean;
      expectSessionCancel: boolean;
    }[] = [
      {
        stallMethod: "session/new",
        expectSessionEstablished: false,
        expectSessionCancel: false,
      },
      {
        stallMethod: "session/resume",
        conversationId: "sess-existing-1",
        expectSessionEstablished: false,
        expectSessionCancel: false,
      },
      {
        stallMethod: "session/set_model",
        expectSessionEstablished: true,
        expectSessionCancel: true,
      },
      {
        stallMethod: "session/set_config_option",
        unsupportedSetModel: true,
        expectSessionEstablished: true,
        expectSessionCancel: true,
      },
      {
        stallMethod: "session/set_mode",
        expectSessionEstablished: true,
        expectSessionCancel: true,
      },
    ];

    await Promise.all(
      cases.map(async (testCase) => {
        const fakeClock = createFakeClock();
        const mockProc = createMockAcpProcess();
        const establishedSessions: string[] = [];
        let stdinEnded = false;

        mockProc.handle.stdin.on("finish", () => {
          stdinEnded = true;
          mockProc.emitClose(0);
        });

        mockProc.handle.stdin.on("data", () => {
          const latest = mockProc.sentMessages.at(-1);

          if (latest === undefined) {
            return;
          }

          const latestId = latest.id ?? null;

          if (latest.method === "session/cancel") {
            mockProc.emitClose(0);

            return;
          }

          if (latest.method === testCase.stallMethod) {
            fakeClock.advanceBy(10_000);

            return;
          }

          if (latest.method === "initialize") {
            fakeClock.advanceBy(500);
            mockProc.emitMessage({ id: latestId, result: {} });
          } else if (
            latest.method === "session/new" ||
            latest.method === "session/resume"
          ) {
            fakeClock.advanceBy(500);
            mockProc.emitMessage({
              id: latestId,
              result: {
                sessionId: testCase.conversationId ?? "sess-new-stall",
              },
            });
          } else if (latest.method === "session/set_model") {
            fakeClock.advanceBy(500);
            mockProc.emitMessage(
              testCase.unsupportedSetModel === true
                ? {
                    id: latestId,
                    error: { code: -32_601, message: "Method not found" },
                  }
                : { id: latestId, result: {} }
            );
          } else if (latest.method === "session/set_config_option") {
            fakeClock.advanceBy(500);
            mockProc.emitMessage({ id: latestId, result: {} });
          }
        });

        const transport = createAgyTurnTransport({
          spawnAcpProcess: () => mockProc.handle,
          clock: fakeClock.clock,
        });

        const result = await transport.promptTurn({
          model: "gemini-4-hydrogen-low",
          permissions: "auto",
          timeoutSeconds: 10,
          promptText: `Stall at ${testCase.stallMethod}`,
          conversationId: testCase.conversationId,
          cwd: "/workspace/repo",
          auth: TOKEN_AUTH,
          cancelGracePeriodMs: 5000,
          onSessionEstablished: (sessionId) => {
            establishedSessions.push(sessionId);
          },
        });

        expect(result.ok).toBe(false);

        if (!result.ok) {
          expect(result.kind).toBe("timeout");
          expect(result.activeExecutionMs).toBe(10_000);
        }

        expect(establishedSessions.length > 0).toBe(
          testCase.expectSessionEstablished
        );
        expect(
          mockProc.sentMessages.some((msg) => msg.method === "session/cancel")
        ).toBe(testCase.expectSessionCancel);
        expect(
          mockProc.sentMessages.some((msg) => msg.method === "session/prompt")
        ).toBe(false);

        if (!testCase.expectSessionCancel) {
          expect(stdinEnded).toBe(true);
        }
      })
    );
  });

  it("closes stdin and schedules two-stage teardown on pre-session AbortSignal", async () => {
    const preSessionProc = createMockAcpProcess();
    const preController = new AbortController();
    let preStdinEnded = false;
    const preEstablished: string[] = [];

    preSessionProc.handle.stdin.on("finish", () => {
      preStdinEnded = true;
    });

    preSessionProc.handle.stdin.on("data", () => {
      const latest = preSessionProc.sentMessages.at(-1);

      if (latest?.method === "initialize") {
        preController.abort();
      }
    });

    const originalKillGroup = preSessionProc.handle.killGroup;
    preSessionProc.handle.killGroup = (signal) => {
      originalKillGroup(signal);

      if (signal === "SIGKILL") {
        preSessionProc.emitClose(null);
      }
    };

    const preTransport = createAgyTurnTransport({
      spawnAcpProcess: () => preSessionProc.handle,
    });

    const preResult = await preTransport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Abort pre-session",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      signal: preController.signal,
      cancelGracePeriodMs: 20,
      onSessionEstablished: (sessionId) => {
        preEstablished.push(sessionId);
      },
    });

    expect(preStdinEnded).toBe(true);
    expect(preEstablished).toEqual([]);
    expect(preSessionProc.receivedSignals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(
      preSessionProc.sentMessages.some((msg) => msg.method === "session/cancel")
    ).toBe(false);
    expect(preResult.ok).toBe(false);

    if (!preResult.ok) {
      expect(preResult.kind).toBe("interrupted");
    }
  });

  it("sends session/cancel on post-session AbortSignal during startup model setup", async () => {
    const postSessionProc = createMockAcpProcess();
    const postController = new AbortController();

    postSessionProc.handle.stdin.on("data", () => {
      const latest = postSessionProc.sentMessages.at(-1);

      if (latest === undefined) {
        return;
      }

      const latestId = latest.id ?? null;

      if (latest.method === "initialize") {
        postSessionProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/new") {
        postSessionProc.emitMessage({
          id: latestId,
          result: { sessionId: "sess-post-abort" },
        });
      } else if (latest.method === "session/set_model") {
        postController.abort();
      } else if (latest.method === "session/cancel") {
        postSessionProc.emitClose(0);
      }
    });

    const postTransport = createAgyTurnTransport({
      spawnAcpProcess: () => postSessionProc.handle,
    });

    const postResult = await postTransport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Abort during set_model",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      signal: postController.signal,
      cancelGracePeriodMs: 100,
    });

    expect(
      postSessionProc.sentMessages.some(
        (msg) => msg.method === "session/cancel"
      )
    ).toBe(true);
    expect(
      postSessionProc.sentMessages.some(
        (msg) => msg.method === "session/set_mode"
      )
    ).toBe(false);
    expect(
      postSessionProc.sentMessages.some(
        (msg) => msg.method === "session/prompt"
      )
    ).toBe(false);
    expect(postResult.ok).toBe(false);

    if (!postResult.ok) {
      expect(postResult.kind).toBe("interrupted");
    }
  });

  it("short-circuits immediately on timeoutSeconds <= 0 without sending RPCs or calling onSessionEstablished", async () => {
    await Promise.all(
      [0, -5].map(async (timeoutSeconds) => {
        const fakeClock = createFakeClock();
        const mockProc = createMockAcpProcess();
        const established: string[] = [];
        let stdinEnded = false;

        mockProc.handle.stdin.on("finish", () => {
          stdinEnded = true;
          mockProc.emitClose(0);
        });

        const transport = createAgyTurnTransport({
          spawnAcpProcess: () => mockProc.handle,
          clock: fakeClock.clock,
        });

        const result = await transport.promptTurn({
          model: "gemini-4-hydrogen-low",
          permissions: "auto",
          timeoutSeconds,
          promptText: "Zero timeout",
          cwd: "/workspace/repo",
          auth: TOKEN_AUTH,
          onSessionEstablished: (sessionId) => {
            established.push(sessionId);
          },
        });

        expect(stdinEnded).toBe(true);
        expect(mockProc.sentMessages).toEqual([]);
        expect(established).toEqual([]);
        expect(result.ok).toBe(false);

        if (!result.ok) {
          expect(result.kind).toBe("timeout");
          expect(result.activeExecutionMs).toBe(0);
        }
      })
    );
  });

  it("short-circuits onSessionEstablished and subsequent RPCs when timeout fires as session/new resolves", async () => {
    const raceClock = createFakeClock();
    const raceProc = createMockAcpProcess();
    const raceEstablished: string[] = [];

    raceProc.handle.stdin.on("finish", () => {
      raceProc.emitClose(0);
    });

    raceProc.handle.stdin.on("data", () => {
      const latest = raceProc.sentMessages.at(-1);

      if (latest === undefined) {
        return;
      }

      const latestId = latest.id ?? null;

      if (latest.method === "initialize") {
        raceProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/new") {
        raceProc.emitMessage({
          id: latestId,
          result: { sessionId: "sess-race-expired" },
        });
        raceClock.advanceBy(10_000);
      }
    });

    const raceTransport = createAgyTurnTransport({
      spawnAcpProcess: () => raceProc.handle,
      clock: raceClock.clock,
    });

    const raceResult = await raceTransport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 10,
      promptText: "Expire right as session/new resolves",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      onSessionEstablished: (sessionId) => {
        raceEstablished.push(sessionId);
      },
    });

    expect(raceEstablished).toEqual([]);
    expect(raceProc.sentMessages.map((msg) => msg.method)).toEqual([
      "initialize",
      "session/new",
    ]);
    expect(raceResult.ok).toBe(false);

    if (!raceResult.ok) {
      expect(raceResult.kind).toBe("timeout");
      expect(raceResult.activeExecutionMs).toBe(10_000);
    }
  });

  it("short-circuits model, mode, and prompt RPCs when AbortSignal fires inside onSessionEstablished", async () => {
    const cbProc = createMockAcpProcess();
    const cbController = new AbortController();

    cbProc.handle.stdin.on("data", () => {
      const latest = cbProc.sentMessages.at(-1);

      if (latest === undefined) {
        return;
      }

      const latestId = latest.id ?? null;

      if (latest.method === "initialize") {
        cbProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/new") {
        cbProc.emitMessage({
          id: latestId,
          result: { sessionId: "sess-cb-abort" },
        });
      } else if (latest.method === "session/cancel") {
        cbProc.emitClose(0);
      }
    });

    const cbTransport = createAgyTurnTransport({
      spawnAcpProcess: () => cbProc.handle,
    });

    const cbResult = await cbTransport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Abort inside onSessionEstablished",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      signal: cbController.signal,
      onSessionEstablished: () => {
        cbController.abort();
      },
    });

    expect(cbProc.sentMessages.map((msg) => msg.method)).toEqual([
      "initialize",
      "session/new",
      "session/cancel",
    ]);
    expect(cbResult.ok).toBe(false);

    if (!cbResult.ok) {
      expect(cbResult.kind).toBe("interrupted");
    }
  });

  it("preserves exact remaining active budget across startup and multi-round Agent Questions", async () => {
    const fakeClock = createFakeClock();
    const mockProc = createMockAcpProcess();
    const round1Gate = Promise.withResolvers<undefined>();
    const round2Gate = Promise.withResolvers<undefined>();

    mockProc.handle.stdin.on("data", () => {
      const latest = mockProc.sentMessages.at(-1);

      if (latest === undefined) {
        return;
      }

      const latestId = latest.id ?? null;

      if (latest.method === "initialize") {
        fakeClock.advanceBy(500);
        mockProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/new") {
        fakeClock.advanceBy(500);
        mockProc.emitMessage({
          id: latestId,
          result: { sessionId: "sess-multi-round" },
        });
      } else if (latest.method === "session/set_model") {
        fakeClock.advanceBy(250);
        mockProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/set_mode") {
        fakeClock.advanceBy(250);
        mockProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/prompt") {
        // 1500ms startup + 2000ms active = 3500ms active before round 1
        fakeClock.advanceBy(2000);
        mockProc.emitMessage({
          id: "elicit-multi-1",
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Round 1",
            requestedSchema: {
              type: "object",
              properties: {
                q1: {
                  type: "string",
                  title: "First?",
                  oneOf: [{ const: "a", title: "A" }],
                },
              },
            },
          },
        });
      } else if (latest.id === "elicit-multi-1") {
        // Defer round 2 by one macrotask so round 1's elicitation handler finishes before the server sends round 2
        setTimeout(() => {
          // +2500ms active = 6000ms active before round 2
          fakeClock.advanceBy(2500);
          mockProc.emitMessage({
            id: "elicit-multi-2",
            method: "elicitation/create",
            params: {
              mode: "form",
              message: "Round 2",
              requestedSchema: {
                type: "object",
                properties: {
                  q1: {
                    type: "string",
                    title: "Second?",
                    oneOf: [{ const: "b", title: "B" }],
                  },
                },
              },
            },
          });
        }, 0);
      } else if (latest.id === "elicit-multi-2") {
        // 4000ms remaining: 3999ms must not time out, +1ms must hit exact 10_000ms budget
        fakeClock.advanceBy(3999);
        expect(
          mockProc.sentMessages.some((msg) => msg.method === "session/cancel")
        ).toBe(false);
        fakeClock.advanceBy(1);
      } else if (latest.method === "session/cancel") {
        mockProc.emitClose(0);
      }
    });

    const transport = createAgyTurnTransport({
      spawnAcpProcess: () => mockProc.handle,
      clock: fakeClock.clock,
    });

    const turnPromise = transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 10,
      promptText: "Multi-round timed prompt",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      onAgentQuestion: async (request) => {
        if (request.round === 1) {
          fakeClock.advanceBy(120_000);
          await round1Gate.promise;

          return {
            kind: "answer",
            answers: [
              {
                status: "answered",
                questionIndex: 1,
                selectedValues: ["a"],
                otherText: null,
              },
            ],
          };
        }

        fakeClock.advanceBy(180_000);
        await round2Gate.promise;

        return {
          kind: "answer",
          answers: [
            {
              status: "answered",
              questionIndex: 1,
              selectedValues: ["b"],
              otherText: null,
            },
          ],
        };
      },
    });

    await Bun.sleep(10);
    round1Gate.resolve(undefined);
    await Bun.sleep(10);
    round2Gate.resolve(undefined);

    const result = await turnPromise;

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("timeout");
      expect(result.activeExecutionMs).toBe(10_000);
      expect(result.humanWaitMs).toBe(300_000);
    }
  });

  it("sends a single SIGKILL immediately when forceKillSignal aborts during shutdown wait after session/cancel reply", async () => {
    const mockProc = createMockAcpProcess();
    const stdinEnded = Promise.withResolvers<undefined>();
    let promptRequestId: WireMessage[string] = null;

    mockProc.handle.stdin.on("finish", () => {
      stdinEnded.resolve(undefined);
    });

    mockProc.handle.stdin.on("data", () => {
      const latest = mockProc.sentMessages.at(-1);

      if (!latest) {
        return;
      }

      const latestId = latest.id ?? null;

      if (latest.method === "initialize") {
        mockProc.emitMessage({ id: latestId, result: { protocolVersion: 1 } });
      } else if (latest.method === "session/new") {
        mockProc.emitMessage({
          id: latestId,
          result: { sessionId: "sess-shutdown-cancel" },
        });
      } else if (
        latest.method === "session/set_model" ||
        latest.method === "session/set_mode"
      ) {
        mockProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/prompt") {
        promptRequestId = latestId;
      } else if (latest.method === "session/cancel") {
        // Reply to session/prompt normally, then hang without closing the process.
        mockProc.emitMessage({
          id: promptRequestId,
          result: { stopReason: "cancelled" },
        });
      }
    });

    const controller = new AbortController();
    const forceController = new AbortController();

    const transport = createAgyTurnTransport({
      spawnAcpProcess: () => mockProc.handle,
    });

    const turnPromise = transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Cancel then hang on exit.",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      signal: controller.signal,
      forceKillSignal: forceController.signal,
      cancelGracePeriodMs: 10_000,
    });

    // Wait for session/prompt to be sent.
    await Bun.sleep(10);
    // 1st Ctrl+C: triggers session/cancel; mock replies cancelled and hangs on exit.
    controller.abort();
    // Wait until transport enters post-RPC shutdown wait (closes stdin).
    await stdinEnded.promise;

    expect(mockProc.receivedSignals).toEqual([]);

    // 2nd Ctrl+C during post-RPC shutdown wait must immediately send SIGKILL.
    forceController.abort();

    expect(mockProc.receivedSignals).toEqual(["SIGKILL"]);

    mockProc.emitClose(null);
    const result = await turnPromise;

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("interrupted");
    }

    expect(mockProc.receivedSignals).toEqual(["SIGKILL"]);
  });

  it("preserves grace timers on first Ctrl+C and sends a single SIGKILL on second Ctrl+C during post-end_turn shutdown wait", async () => {
    const mockProc = createMockAcpProcess();
    const stdinEnded = Promise.withResolvers<undefined>();

    mockProc.handle.stdin.on("finish", () => {
      stdinEnded.resolve(undefined);
    });

    mockProc.handle.stdin.on("data", () => {
      const latest = mockProc.sentMessages.at(-1);

      if (!latest) {
        return;
      }

      const latestId = latest.id ?? null;

      if (latest.method === "initialize") {
        mockProc.emitMessage({ id: latestId, result: { protocolVersion: 1 } });
      } else if (latest.method === "session/new") {
        mockProc.emitMessage({
          id: latestId,
          result: { sessionId: "sess-shutdown-end-turn" },
        });
      } else if (
        latest.method === "session/set_model" ||
        latest.method === "session/set_mode"
      ) {
        mockProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/prompt") {
        // Complete normally with end_turn, then hang without closing the process.
        mockProc.emitMessage({
          method: "session/update",
          params: {
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Done." },
            },
          },
        });
        mockProc.emitMessage({
          id: latestId,
          result: { stopReason: "end_turn" },
        });
      }
    });

    const controller = new AbortController();
    const forceController = new AbortController();

    const transport = createAgyTurnTransport({
      spawnAcpProcess: () => mockProc.handle,
    });

    const turnPromise = transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Finish normally then hang on exit.",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      signal: controller.signal,
      forceKillSignal: forceController.signal,
      cancelGracePeriodMs: 10_000,
    });

    // Wait until transport enters post-RPC shutdown wait after end_turn.
    await stdinEnded.promise;

    // 1st Ctrl+C during post-RPC shutdown must NOT escalate early to SIGTERM.
    controller.abort();
    expect(mockProc.receivedSignals).toEqual([]);

    // 2nd Ctrl+C immediately sends SIGKILL.
    forceController.abort();
    expect(mockProc.receivedSignals).toEqual(["SIGKILL"]);

    mockProc.emitClose(null);
    const result = await turnPromise;

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("interrupted");
    }

    expect(mockProc.receivedSignals).toEqual(["SIGKILL"]);
  });

  it("latches forceKill when forceKillSignal aborts mid-RPC before close without duplicate SIGKILL or re-armed timers", async () => {
    const mockProc = createMockAcpProcess();
    const stdinEnded = Promise.withResolvers<undefined>();
    const questionEntered = Promise.withResolvers<undefined>();
    let promptRequestId: WireMessage[string] = null;

    mockProc.handle.stdin.on("finish", () => {
      stdinEnded.resolve(undefined);
    });

    mockProc.handle.stdin.on("data", () => {
      const latest = mockProc.sentMessages.at(-1);

      if (!latest) {
        return;
      }

      const latestId = latest.id ?? null;

      if (latest.method === "initialize") {
        mockProc.emitMessage({ id: latestId, result: { protocolVersion: 1 } });
      } else if (latest.method === "session/new") {
        mockProc.emitMessage({
          id: latestId,
          result: { sessionId: "sess-force-mid-rpc" },
        });
      } else if (
        latest.method === "session/set_model" ||
        latest.method === "session/set_mode"
      ) {
        mockProc.emitMessage({ id: latestId, result: {} });
      } else if (latest.method === "session/prompt") {
        promptRequestId = latestId;
        mockProc.emitMessage({
          id: "elic-force-1",
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Pick one",
            requestedSchema: {
              type: "object",
              properties: {
                q1: {
                  type: "string",
                  title: "Pick one",
                  oneOf: [{ const: "a", title: "A" }],
                },
              },
            },
          },
        });
      }
    });

    const forceController = new AbortController();

    const transport = createAgyTurnTransport({
      spawnAcpProcess: () => mockProc.handle,
    });

    const turnPromise = transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Force kill during active question.",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      forceKillSignal: forceController.signal,
      cancelGracePeriodMs: 20,
      onAgentQuestion: async (request) => {
        questionEntered.resolve(undefined);
        await waitForAbortSignal(request.signal);

        return { kind: "cancel" };
      },
    });

    await questionEntered.promise;

    // Force-kill mid-RPC before the process closes.
    forceController.abort();
    expect(mockProc.receivedSignals).toEqual(["SIGKILL"]);

    // Prompt RPC finishes after forceKillSignal is already aborted, entering post-RPC shutdown
    // while Agent Question cancellation cleanup also calls scheduleTeardown().
    mockProc.emitMessage({
      id: promptRequestId,
      result: { stopReason: "cancelled" },
    });

    await stdinEnded.promise;
    // Wait past 2x cancelGracePeriodMs to verify no teardown timers were re-armed.
    await Bun.sleep(60);

    expect(mockProc.receivedSignals).toEqual(["SIGKILL"]);

    mockProc.emitClose(null);
    const result = await turnPromise;

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("interrupted");
    }

    expect(mockProc.receivedSignals).toEqual(["SIGKILL"]);
  });

  it("skips JSON-RPC setup and handles synchronous close when forceKillSignal or signal aborts during spawnAcpProcess", async () => {
    // 1. forceKillSignal aborts during spawnAcpProcess and killGroup synchronously closes the process.
    const forceProc = createMockAcpProcess();
    const origKillGroup = forceProc.handle.killGroup;

    forceProc.handle.killGroup = (sig) => {
      origKillGroup(sig);

      if (sig === "SIGKILL") {
        forceProc.emitClose(null);
      }
    };

    const forceController = new AbortController();

    const forceTransport = createAgyTurnTransport({
      spawnAcpProcess: () => {
        forceController.abort();

        return forceProc.handle;
      },
    });

    const forceResult = await forceTransport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Should skip RPC on force-kill during spawn.",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      forceKillSignal: forceController.signal,
      cancelGracePeriodMs: 20,
    });

    expect(forceResult.ok).toBe(false);

    if (!forceResult.ok) {
      expect(forceResult.kind).toBe("interrupted");
    }

    expect(forceProc.sentMessages).toEqual([]);
    expect(forceProc.receivedSignals).toEqual(["SIGKILL"]);

    // 2. signal (1st Ctrl+C) aborts during spawnAcpProcess: skips RPC, closes stdin, schedules teardown.
    const cancelProc = createMockAcpProcess();
    const cancelController = new AbortController();

    const cancelTransport = createAgyTurnTransport({
      spawnAcpProcess: () => {
        cancelController.abort();

        return cancelProc.handle;
      },
    });

    const cancelTurnPromise = cancelTransport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Should skip RPC on cancel during spawn.",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      signal: cancelController.signal,
      cancelGracePeriodMs: 20,
    });

    await Bun.sleep(35);
    expect(cancelProc.sentMessages).toEqual([]);
    expect(cancelProc.receivedSignals).toEqual(["SIGTERM"]);

    cancelProc.emitClose(null);
    const cancelResult = await cancelTurnPromise;

    expect(cancelResult.ok).toBe(false);

    if (!cancelResult.ok) {
      expect(cancelResult.kind).toBe("interrupted");
    }
  });
});

const MethodNameSchema = z.string();

const runWireMatrixTurn = async (options: {
  conversationId?: string;
  permissions?: "auto" | "plan";
  timeoutSeconds?: number;
  promptText: string;
  closeOnStdinFinish?: boolean;
  onNonAskQuestionDeclined?: (warning: string) => void;
  onRequest: (
    method: string,
    id: WireMessage[string],
    proc: ReturnType<typeof createMockAcpProcess>
  ) => void;
}) => {
  const mockProc = createMockAcpProcess();

  if (options.closeOnStdinFinish === true) {
    mockProc.handle.stdin.on("finish", () => {
      mockProc.emitClose(0);
    });
  }

  mockProc.handle.stdin.on("data", () => {
    const latest = mockProc.sentMessages.at(-1);

    if (latest === undefined) {
      return;
    }

    const parsedMethod = MethodNameSchema.safeParse(latest.method);

    if (!parsedMethod.success) {
      return;
    }

    options.onRequest(parsedMethod.data, latest.id ?? null, mockProc);
  });

  const transport = createAgyTurnTransport({
    spawnAcpProcess: () => mockProc.handle,
  });

  const result = await transport.promptTurn({
    model: "gemini-4-hydrogen-low",
    permissions: options.permissions ?? "auto",
    timeoutSeconds: options.timeoutSeconds ?? 10,
    promptText: options.promptText,
    conversationId: options.conversationId,
    cwd: "/workspace/repo",
    auth: TOKEN_AUTH,
    onNonAskQuestionDeclined: options.onNonAskQuestionDeclined,
  });

  return { result, mockProc };
};

const completePrompt = (
  id: WireMessage[string],
  proc: ReturnType<typeof createMockAcpProcess>,
  text: string,
  extraPromptReply: WireMessage = {}
): void => {
  proc.emitMessage({
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    },
  });
  proc.emitMessage({
    id,
    result: { stopReason: "end_turn" },
    ...extraPromptReply,
  });
  queueMicrotask(() => {
    proc.emitClose(0);
  });
};

describe("createAgyTurnTransport.promptTurn (JSON-RPC 2.0 wire-shape normalization)", () => {
  it("settles initialize, session/resume, session/set_model, session/set_config_option, and session/set_mode on null and non-object results", async () => {
    const { result: nullResult } = await runWireMatrixTurn({
      conversationId: "sess-resume-null",
      promptText: "Resume with null results",
      onRequest: (method, id, proc) => {
        if (method === "session/prompt") {
          completePrompt(id, proc, "Null results ok.");

          return;
        }

        proc.emitMessage({ id, result: null });
      },
    });

    expect(nullResult.ok).toBe(true);

    if (nullResult.ok) {
      expect(nullResult.conversationId).toBe("sess-resume-null");
      expect(nullResult.response).toBe("Null results ok.");
    }

    const { result: nonObjectResult } = await runWireMatrixTurn({
      conversationId: "sess-resume-non-obj",
      permissions: "plan",
      promptText: "Resume with non-object results",
      onRequest: (method, id, proc) => {
        if (method === "initialize") {
          proc.emitMessage({ id, result: true });
        } else if (method === "session/resume") {
          proc.emitMessage({ id, result: "resumed" });
        } else if (method === "session/set_model") {
          proc.emitMessage({
            id,
            error: { code: -32_601, message: "Method not found" },
          });
        } else if (method === "session/set_config_option") {
          proc.emitMessage({ id, result: 42 });
        } else if (method === "session/set_mode") {
          proc.emitMessage({ id, result: ["ok"] });
        } else if (method === "session/prompt") {
          completePrompt(id, proc, "Non-object results ok.");
        }
      },
    });

    expect(nonObjectResult.ok).toBe(true);

    if (nonObjectResult.ok) {
      expect(nonObjectResult.conversationId).toBe("sess-resume-non-obj");
      expect(nonObjectResult.response).toBe("Non-object results ok.");
    }
  });

  it("fails session/new cleanly with a missing-sessionId error on null or non-object results", async () => {
    const invalidResults: (null | boolean | string | number | string[])[] = [
      null,
      true,
      "sess-primitive",
      123,
      ["sess-array"],
    ];

    await Promise.all(
      invalidResults.map(async (badResult) => {
        const { result } = await runWireMatrixTurn({
          timeoutSeconds: 5,
          promptText: "Create session with invalid result",
          closeOnStdinFinish: true,
          onRequest: (method, id, proc) => {
            if (method === "initialize") {
              proc.emitMessage({ id, result: {} });
            } else if (method === "session/new") {
              proc.emitMessage({ id, result: badResult });
            }
          },
        });

        expect(result.ok).toBe(false);

        if (!result.ok) {
          expect(result.kind).toBe("agy-error");
          expect(result.message).toContain(
            "`session/new` did not return a valid `sessionId`."
          );
        }
      })
    );
  });

  it("treats error: null alongside result as a successful response", async () => {
    const { result } = await runWireMatrixTurn({
      promptText: "Handle error: null",
      onRequest: (method, id, proc) => {
        if (method === "initialize") {
          proc.emitMessage({ id, result: {}, error: null });
        } else if (method === "session/new") {
          proc.emitMessage({
            id,
            result: { sessionId: "sess-error-null" },
            error: null,
          });
        } else if (
          method === "session/set_model" ||
          method === "session/set_mode"
        ) {
          proc.emitMessage({ id, result: null, error: null });
        } else if (method === "session/prompt") {
          completePrompt(id, proc, "Completed with error: null.", {
            error: null,
          });
        }
      },
    });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.conversationId).toBe("sess-error-null");
      expect(result.response).toBe("Completed with error: null.");
    }
  });

  it("gives non-null error precedence over result, preserves -32601 fallback, and tolerates nullable error sub-fields", async () => {
    // 1. -32601 with message: null and result: null still falls back from session/set_model to session/set_config_option
    const { result: fallbackResult, mockProc: fallbackProc } =
      await runWireMatrixTurn({
        promptText: "Fallback on -32601 with null message",
        onRequest: (method, id, proc) => {
          if (method === "initialize") {
            proc.emitMessage({ id, result: {} });
          } else if (method === "session/new") {
            proc.emitMessage({
              id,
              result: { sessionId: "sess-err-fallback" },
            });
          } else if (method === "session/set_model") {
            proc.emitMessage({
              id,
              result: null,
              error: { code: -32_601, message: null },
            });
          } else if (method === "session/set_config_option") {
            proc.emitMessage({ id, result: null });
          } else if (method === "session/set_mode") {
            proc.emitMessage({ id, result: {} });
          } else if (method === "session/prompt") {
            completePrompt(id, proc, "Fallback succeeded.");
          }
        },
      });

    expect(fallbackResult.ok).toBe(true);
    expect(fallbackProc.sentMessages.map((msg) => msg.method)).toEqual([
      "initialize",
      "session/new",
      "session/set_model",
      "session/set_config_option",
      "session/set_mode",
      "session/prompt",
    ]);

    // 2. Non-null error object takes precedence over both result: null and object result, tolerating null code/message
    const errorCases: {
      label: string;
      payload: WireMessage;
      expectedDetail: string;
    }[] = [
      {
        label: "error with object result",
        payload: {
          result: { sessionId: "sess-should-not-win" },
          error: { code: -32_000, message: "session creation failed" },
        },
        expectedDetail: "session creation failed",
      },
      {
        label: "error with null message and null result",
        payload: {
          result: null,
          error: { code: -32_000, message: null },
        },
        expectedDetail: "-32000",
      },
      {
        label: "error with null code",
        payload: {
          result: null,
          error: { code: null, message: "nullable code failure" },
        },
        expectedDetail: "nullable code failure",
      },
      {
        label: "error with both code and message null",
        payload: {
          result: null,
          error: { code: null, message: null },
        },
        expectedDetail: "{}",
      },
    ];

    await Promise.all(
      errorCases.map(async ({ label, payload, expectedDetail }) => {
        const { result } = await runWireMatrixTurn({
          timeoutSeconds: 5,
          promptText: label,
          closeOnStdinFinish: true,
          onRequest: (method, id, proc) => {
            if (method === "initialize") {
              proc.emitMessage({ id, result: {} });
            } else if (method === "session/new") {
              proc.emitMessage({ id, ...payload });
            }
          },
        });

        expect(result.ok).toBe(false);

        if (!result.ok) {
          expect(result.kind).toBe("agy-error");
          expect(result.message).toContain(expectedDetail);
        }
      })
    );
  });

  it("treats incoming messages with id: null as non-replyable and never matches pending requests", async () => {
    const { result, mockProc } = await runWireMatrixTurn({
      promptText: "Ignore id: null",
      onRequest: (method, id, proc) => {
        if (method === "initialize") {
          // Emit stray id: null response/error before the real reply — must not settle initialize
          proc.emitMessage({
            id: null,
            error: { code: -32_000, message: "stray null-id error" },
          });
          proc.emitMessage({ id: null, result: {} });
          proc.emitMessage({ id, result: {} });
        } else if (method === "session/new") {
          proc.emitMessage({ id, result: { sessionId: "sess-null-id" } });
        } else if (
          method === "session/set_model" ||
          method === "session/set_mode"
        ) {
          proc.emitMessage({ id, result: {} });
        } else if (method === "session/prompt") {
          // Server-to-client methods with id: null must not receive a JSON-RPC reply
          proc.emitMessage({
            id: null,
            method: "session/request_permission",
            params: { toolCall: { name: "bash" } },
          });
          proc.emitMessage({
            id: null,
            method: "elicitation/create",
            params: { mode: "url", message: "Non-replyable elicitation" },
          });
          completePrompt(id, proc, "Survived id: null messages.");
        }
      },
    });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.response).toBe("Survived id: null messages.");
    }

    // Only the 5 outbound client requests should be written; zero replies for id: null messages
    expect(mockProc.sentMessages.map((msg) => msg.method)).toEqual([
      "initialize",
      "session/new",
      "session/set_model",
      "session/set_mode",
      "session/prompt",
    ]);
  });

  it("handles omitted, null, and non-object params on known server-to-client methods without throwing or dropping traffic", async () => {
    const declinedWarnings: string[] = [];

    const { result, mockProc } = await runWireMatrixTurn({
      promptText: "Handle sparse params on known methods",
      onNonAskQuestionDeclined: (warning) => {
        declinedWarnings.push(warning);
      },
      onRequest: (method, id, proc) => {
        if (method === "initialize") {
          proc.emitMessage({ id, result: {} });
        } else if (method === "session/new") {
          proc.emitMessage({
            id,
            result: { sessionId: "sess-sparse-params" },
          });
        } else if (
          method === "session/set_model" ||
          method === "session/set_mode"
        ) {
          proc.emitMessage({ id, result: {} });
        } else if (method === "session/prompt") {
          // session/update with omitted, null, array, and primitive params
          proc.emitMessage({ method: "session/update" });
          proc.emitMessage({ method: "session/update", params: null });
          proc.emitMessage({
            method: "session/update",
            params: ["positional"],
          });
          proc.emitMessage({ method: "session/update", params: 42 });

          // elicitation/create with omitted, null, and array params (must auto-decline cleanly)
          proc.emitMessage({
            id: "elic-omitted",
            method: "elicitation/create",
          });
          proc.emitMessage({
            id: "elic-null",
            method: "elicitation/create",
            params: null,
          });
          proc.emitMessage({
            id: "elic-array",
            method: "elicitation/create",
            params: ["positional"],
          });

          // session/request_permission with omitted, null, and primitive params (must auto-reject cleanly)
          proc.emitMessage({
            id: "perm-omitted",
            method: "session/request_permission",
          });
          proc.emitMessage({
            id: "perm-null",
            method: "session/request_permission",
            params: null,
          });
          proc.emitMessage({
            id: "perm-primitive",
            method: "session/request_permission",
            params: "unexpected",
          });

          // Subsequent valid traffic must still be processed normally
          completePrompt(id, proc, "Traffic after sparse params.");
        }
      },
    });

    // 3 permission denials occurred -> permission-denied, while preserving subsequent response text
    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("permission-denied");
      expect(result.deniedActions).toHaveLength(3);
      expect(result.stdout).toBe("Traffic after sparse params.");
    }

    expect(declinedWarnings).toHaveLength(3);

    const replies = mockProc.sentMessages.filter(
      (msg) => msg.method === undefined && msg.id !== undefined
    );

    expect(replies).toHaveLength(6);
    expect(replies.filter((msg) => msg.error !== undefined)).toEqual([]);

    const repliesById = new Map(replies.map((msg) => [msg.id, msg.result]));

    expect(repliesById.get("elic-omitted")).toEqual({ action: "decline" });
    expect(repliesById.get("elic-null")).toEqual({ action: "decline" });
    expect(repliesById.get("elic-array")).toEqual({ action: "decline" });
    expect(repliesById.get("perm-omitted")).toEqual({
      outcome: { outcome: "selected", optionId: "deny" },
    });
    expect(repliesById.get("perm-null")).toEqual({
      outcome: { outcome: "selected", optionId: "deny" },
    });
    expect(repliesById.get("perm-primitive")).toEqual({
      outcome: { outcome: "selected", optionId: "deny" },
    });
  });

  it("replies with -32601 to unknown server requests carrying a non-null id while ignoring notifications, stray responses, and sparse known methods", async () => {
    const declinedWarnings: string[] = [];

    const { result, mockProc } = await runWireMatrixTurn({
      promptText: "Handle unknown server requests and ignore noise",
      onNonAskQuestionDeclined: (warning) => {
        declinedWarnings.push(warning);
      },
      onRequest: (method, id, proc) => {
        if (method === "initialize") {
          proc.emitMessage({ id, result: {} });
        } else if (method === "session/new") {
          proc.emitMessage({
            id,
            result: { sessionId: "sess-unknown-methods" },
          });
        } else if (
          method === "session/set_model" ||
          method === "session/set_mode"
        ) {
          proc.emitMessage({ id, result: {} });
        } else if (method === "session/prompt") {
          // 1. Unknown server requests with string id, numeric id, colliding numeric id, params: null, and array params
          proc.emitMessage({
            id: "srv-str-1",
            method: "fs/read_text_file",
            params: { path: "/tmp/example.txt" },
          });
          proc.emitMessage({
            id: 9001,
            method: "terminal/create",
            params: null,
          });
          proc.emitMessage({
            id: 9002,
            method: "custom/positional",
            params: ["arg1", 2],
          });
          // Collides with the in-flight numeric id of session/prompt itself
          proc.emitMessage({
            id,
            method: "fs/write_text_file",
            params: { path: "/tmp/out.txt", content: "hi" },
          });

          // 2. Unknown notifications (omitted id and id: null) — must receive no reply
          proc.emitMessage({
            method: "custom/notify_no_id",
            params: { ok: true },
          });
          proc.emitMessage({
            id: null,
            method: "custom/notify_null_id",
            params: null,
          });

          // 3. Stray / duplicate responses (no method, id not in pending table) — must receive no reply
          proc.emitMessage({
            id: 99_999,
            result: { stale: true },
          });
          proc.emitMessage({
            id: "stray-str-id",
            error: { code: -32_000, message: "late error" },
          });

          // 4. Known method with omitted/null params and non-null id must not fall through to -32601
          proc.emitMessage({
            id: "upd-omitted",
            method: "session/update",
          });
          proc.emitMessage({
            id: "upd-null",
            method: "session/update",
            params: null,
          });

          // The in-flight session/prompt request must still be pending and settle cleanly now
          completePrompt(id, proc, "Completed after -32601 replies.");
        }
      },
    });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.conversationId).toBe("sess-unknown-methods");
      expect(result.response).toBe("Completed after -32601 replies.");
    }

    expect(declinedWarnings).toEqual([]);

    const promptReq = mockProc.sentMessages.find(
      (msg) => msg.method === "session/prompt"
    );

    const promptReqId = z.number().parse(promptReq?.id);

    const replies = mockProc.sentMessages.filter(
      (msg) => msg.method === undefined && msg.id !== undefined
    );

    expect(replies).toEqual([
      {
        jsonrpc: "2.0",
        id: "srv-str-1",
        error: {
          code: -32_601,
          message: "Method not found: fs/read_text_file",
        },
      },
      {
        jsonrpc: "2.0",
        id: 9001,
        error: {
          code: -32_601,
          message: "Method not found: terminal/create",
        },
      },
      {
        jsonrpc: "2.0",
        id: 9002,
        error: {
          code: -32_601,
          message: "Method not found: custom/positional",
        },
      },
      {
        jsonrpc: "2.0",
        id: promptReqId,
        error: {
          code: -32_601,
          message: "Method not found: fs/write_text_file",
        },
      },
    ]);
  });
});

describe("createAgyTurnTransport.summarizeTurn (isolated print-mode subprocess)", () => {
  it("runs isolated --mode auto --disable-slash-commands summarization with built-in handoff prompt and redacts secrets", async () => {
    const harness = useHarness({
      printTurns: [
        {
          conversationId: "conv-iso-1",
          status: "SUCCESS",
          response: `  Summary with ${TOKEN_AUTH.token}  \n`,
          stderr: `stderr note ${TOKEN_AUTH.token}\n`,
        },
      ],
    });

    const stderrChunks: string[] = [];
    const transport = createAgyTurnTransport();

    const result = await transport.summarizeTurn({
      conversationId: "conv-iso-1",
      model: "gemini-4-hydrogen-low",
      timeoutSeconds: 120,
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
      onStderr: (stderr) => {
        stderrChunks.push(stderr);
      },
    });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.conversationId).toBe("conv-iso-1");
      expect(result.summary).toBe("Summary with [REDACTED]");
      expect(result.stderr).toBe("stderr note [REDACTED]\n");
      expect(result.durationSeconds).toBeNull();
      expect(result.numTurns).toBeNull();
    }

    expect(stderrChunks).toEqual(["stderr note [REDACTED]\n"]);

    const invocation = harness
      .readTranscript()
      .find((entry) => entry.kind === "invocation" && entry.mode === "print");

    expect(invocation?.kind === "invocation" ? invocation.args : []).toEqual([
      "--input-format",
      "text",
      "--output-format",
      "json",
      "--disable-slash-commands",
      "--model",
      "gemini-4-hydrogen-low",
      "--print-timeout",
      "120s",
      "--mode",
      "auto",
      "--conversation",
      "conv-iso-1",
    ]);

    expect(
      invocation?.kind === "invocation" && invocation.mode === "print"
        ? invocation.stdin
        : ""
    ).toBe(HOPPER_STEP_SUMMARIZATION_PROMPT);
  });

  it("classifies denied_actions as permission-denied and uses parsed response (not raw JSON) for excerpt", async () => {
    const harness = useHarness({
      printTurns: [
        {
          conversationId: "conv-denied-1",
          status: "SUCCESS",
          response: `Blocked while summarizing ${TOKEN_AUTH.token}`,
          deniedActions: [
            {
              action: "run_shell_command",
              display_name: `git status ${TOKEN_AUTH.token}`,
            },
          ],
        },
      ],
    });

    const transport = createAgyTurnTransport();

    const result = await transport.summarizeTurn({
      conversationId: "conv-denied-1",
      model: "gemini-4-hydrogen-low",
      timeoutSeconds: 60,
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("permission-denied");
      expect(result.message).toContain('permissions: "auto"');
      expect(result.deniedActions).toEqual([
        {
          action: "run_shell_command",
          display_name: "git status [REDACTED]",
        },
      ]);
      expect(result.excerpt).toBe("Blocked while summarizing [REDACTED]");
      expect(result.stdout).toContain('"conversation_id":"conv-denied-1"');
      expect(result.activeExecutionMs).toBe(0);
      expect(result.humanWaitMs).toBe(0);
    }
  });

  it("classifies blank summarization response as empty-response", async () => {
    const harness = useHarness({
      printTurns: [
        {
          conversationId: "conv-empty-1",
          status: "SUCCESS",
          response: "   \n\t  ",
        },
      ],
    });

    const transport = createAgyTurnTransport();

    const result = await transport.summarizeTurn({
      conversationId: "conv-empty-1",
      model: "gemini-4-hydrogen-low",
      timeoutSeconds: 60,
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("empty-response");
      expect(result.message).toContain("empty response");
      expect(result.activeExecutionMs).toBe(0);
      expect(result.humanWaitMs).toBe(0);
    }
  });

  it("parses AGY_ERROR stderr during failed summarization and sets excerpt from short_error", async () => {
    const harness = useHarness({
      printTurns: [
        {
          exitCode: 1,
          conversationId: "conv-err-1",
          status: "ERROR",
          stderr: `AGY_ERROR: ${JSON.stringify({
            status: "INTERNAL",
            reason: "BACKEND_ERROR",
            short_error: `Model failed for ${TOKEN_AUTH.token}`,
          })}\n`,
        },
      ],
    });

    const transport = createAgyTurnTransport();

    const result = await transport.summarizeTurn({
      conversationId: "conv-err-1",
      model: "gemini-4-hydrogen-low",
      timeoutSeconds: 60,
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("agy-error");
      expect(result.agyError?.short_error).toBe("Model failed for [REDACTED]");
      expect(result.excerpt).toBe("Model failed for [REDACTED]");
      expect(result.activeExecutionMs).toBe(0);
      expect(result.humanWaitMs).toBe(0);
    }
  });
});

describe("createAgyTurnTransport.summarizeTurn (private factory seam: runPrintProcess)", () => {
  it("returns durationSeconds and numTurns when present and null when omitted by agy -p JSON", async () => {
    const withMetricsTransport = createAgyTurnTransport({
      runPrintProcess: async () =>
        await Promise.resolve({
          interrupted: false,
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: "conv-metrics",
            status: "SUCCESS",
            response: "Detailed handoff.",
            duration_seconds: 4.5,
            num_turns: 2,
          }),
          stderr: "",
        }),
    });

    const withMetricsResult = await withMetricsTransport.summarizeTurn({
      conversationId: "conv-metrics",
      model: "gemini-4-hydrogen-low",
      timeoutSeconds: 60,
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
    });

    expect(withMetricsResult).toEqual({
      ok: true,
      conversationId: "conv-metrics",
      summary: "Detailed handoff.",
      stderr: "",
      durationSeconds: 4.5,
      numTurns: 2,
    });

    const transport = createAgyTurnTransport({
      runPrintProcess: async () =>
        await Promise.resolve({
          interrupted: false,
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: "conv-minimal",
            status: "SUCCESS",
            response: "Concise handoff.",
          }),
          stderr: "",
        }),
    });

    const result = await transport.summarizeTurn({
      conversationId: "conv-minimal",
      model: "gemini-4-hydrogen-low",
      timeoutSeconds: 60,
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
    });

    expect(result).toEqual({
      ok: true,
      conversationId: "conv-minimal",
      summary: "Concise handoff.",
      stderr: "",
      durationSeconds: null,
      numTurns: null,
    });
  });

  it("preserves parsed agyError on empty-response and falls back from blank short_error to reason", async () => {
    const transport = createAgyTurnTransport({
      runPrintProcess: async () =>
        await Promise.resolve({
          interrupted: false,
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: "conv-empty-err",
            status: "SUCCESS",
            response: "   ",
          }),
          stderr: `AGY_ERROR: ${JSON.stringify({
            short_error: "   ",
            reason: "EMPTY_MODEL_OUTPUT",
          })}\n`,
        }),
    });

    const result = await transport.summarizeTurn({
      conversationId: "conv-empty-err",
      model: "gemini-4-hydrogen-low",
      timeoutSeconds: 60,
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("empty-response");
      expect(result.agyError?.reason).toBe("EMPTY_MODEL_OUTPUT");
      expect(result.excerpt).toBe("EMPTY_MODEL_OUTPUT");
    }
  });

  it("classifies spawn errors, malformed JSON, and interrupted print runs", async () => {
    const spawnTransport = createAgyTurnTransport({
      runPrintProcess: async () =>
        await Promise.reject(new Error(`spawn ENOENT ${TOKEN_AUTH.token}`)),
    });

    const spawnResult = await spawnTransport.summarizeTurn({
      conversationId: "conv-1",
      model: "gemini-4-hydrogen-low",
      timeoutSeconds: 60,
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
    });

    expect(spawnResult.ok).toBe(false);

    if (!spawnResult.ok) {
      expect(spawnResult.kind).toBe("spawn-error");
      expect(spawnResult.message).toContain("[REDACTED]");
      expect(spawnResult.excerpt).toBeNull();
    }

    const malformedTransport = createAgyTurnTransport({
      runPrintProcess: async () =>
        await Promise.resolve({
          interrupted: false,
          exitCode: 0,
          stdout: "not json at all",
          stderr: "",
        }),
    });

    const malformedResult = await malformedTransport.summarizeTurn({
      conversationId: "conv-1",
      model: "gemini-4-hydrogen-low",
      timeoutSeconds: 60,
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
    });

    expect(malformedResult.ok).toBe(false);

    if (!malformedResult.ok) {
      expect(malformedResult.kind).toBe("malformed-json");
      expect(malformedResult.excerpt).toBe("not json at all");
    }

    const interruptedTransport = createAgyTurnTransport({
      runPrintProcess: async () =>
        await Promise.resolve({
          interrupted: true,
          exitCode: null,
          stdout: "",
          stderr: "",
        }),
    });

    const interruptedResult = await interruptedTransport.summarizeTurn({
      conversationId: "conv-1",
      model: "gemini-4-hydrogen-low",
      timeoutSeconds: 60,
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
    });

    expect(interruptedResult.ok).toBe(false);

    if (!interruptedResult.ok) {
      expect(interruptedResult.kind).toBe("interrupted");
      expect(interruptedResult.activeExecutionMs).toBe(0);
      expect(interruptedResult.humanWaitMs).toBe(0);
    }
  });
});

describe("formatDeniedActionsSummary", () => {
  it("formats and deduplicates denied actions consistently", () => {
    expect(formatDeniedActionsSummary([])).toBe("");
    expect(
      formatDeniedActionsSummary([
        { action: "run_shell_command", display_name: "git status" },
        { action: "run_shell_command", display_name: "git status" },
        { action: "write_file" },
        { display_name: "Delete temp" },
      ])
    ).toBe("run_shell_command (git status) ×2, write_file, Delete temp");
  });
});

describe("createFakeAgyTurnTransport", () => {
  it("delegates stubbed methods, records calls, and throws loudly on unstubbed methods", async () => {
    const fake = createFakeAgyTurnTransport({
      promptTurn: async () =>
        await Promise.resolve({
          ok: true,
          conversationId: "conv-fake-1",
          response: "stubbed reply",
          stderr: "",
          activeExecutionMs: 25,
          humanWaitMs: 0,
        }),
    });

    const promptResult = await fake.transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Hello",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
    });

    expect(promptResult.ok).toBe(true);
    expect(fake.promptCalls).toHaveLength(1);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.method).toBe("promptTurn");

    let summarizeError: string | null = null;

    try {
      await fake.transport.summarizeTurn({
        conversationId: "conv-fake-1",
        model: "gemini-4-hydrogen-low",
        timeoutSeconds: 30,
        cwd: "/workspace/repo",
        auth: TOKEN_AUTH,
      });
    } catch (error) {
      summarizeError = error instanceof Error ? error.message : String(error);
    }

    expect(summarizeError).toContain("summarizeTurn was called without a stub");

    const emptyFake = createFakeAgyTurnTransport();
    let promptError: string | null = null;

    try {
      await emptyFake.transport.promptTurn({
        model: "gemini-4-hydrogen-low",
        permissions: "auto",
        timeoutSeconds: 30,
        promptText: "Hello",
        cwd: "/workspace/repo",
        auth: TOKEN_AUTH,
      });
    } catch (error) {
      promptError = error instanceof Error ? error.message : String(error);
    }

    expect(promptError).toContain("promptTurn was called without a stub");
  });

  it('passes --add-dir to agy acp only for permissions: "auto" when addDirs is provided, and omits it for plan, accept-edits, dangerously-skip, and summarizeTurn', async () => {
    const harness = useHarness({
      acpTurns: [
        { sessionId: "sess-add-dir-auto", finalChunks: ["Done."] },
        { sessionId: "sess-add-dir-plan", finalChunks: ["Done."] },
        { sessionId: "sess-add-dir-accept", finalChunks: ["Done."] },
        { sessionId: "sess-add-dir-skip", finalChunks: ["Done."] },
        { sessionId: "sess-no-add-dir-auto", finalChunks: ["Done."] },
      ],
      printTurns: [
        {
          conversationId: "sess-add-dir-auto",
          response: "Summary without add-dir.",
        },
      ],
    });

    const transport = createAgyTurnTransport();

    for (const permissions of [
      "auto",
      "plan",
      "accept-edits",
      "dangerously-skip",
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- Preserve deterministic invocation ordering in the fake agy transcript.
      const res = await transport.promptTurn({
        model: "gemini-4-hydrogen-low",
        permissions,
        timeoutSeconds: 30,
        promptText: `Work in ${permissions}`,
        cwd: harness.rootDir,
        addDirs: ["/tmp/repo/.git"],
        auth: TOKEN_AUTH,
        env: harness.env(),
      });

      expect(res.ok).toBe(true);
    }

    const withoutAddDirPrompt = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Work in place",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(withoutAddDirPrompt.ok).toBe(true);

    const summaryResult = await transport.summarizeTurn({
      conversationId: "sess-add-dir-auto",
      model: "gemini-4-hydrogen-low",
      timeoutSeconds: 30,
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(summaryResult.ok).toBe(true);

    const calls = harness
      .readTranscript()
      .filter((entry) => entry.kind === "invocation");

    expect(calls).toHaveLength(6);

    const [
      acpAutoWith,
      acpPlanWith,
      acpAcceptWith,
      acpSkipWith,
      acpAutoWithout,
      sumCall,
    ] = calls;

    expect(acpAutoWith?.args).toContain("--add-dir");
    expect(acpAutoWith?.args).toContain("/tmp/repo/.git");

    expect(acpPlanWith?.args).not.toContain("--add-dir");
    expect(acpAcceptWith?.args).not.toContain("--add-dir");
    expect(acpSkipWith?.args).not.toContain("--add-dir");
    expect(acpAutoWithout?.args).not.toContain("--add-dir");
    expect(sumCall?.args).not.toContain("--add-dir");
  });

  it("appends the targeted global-skill remediation hint for read_file/read denials on .agents/skills/ or .gemini/skills/ under plan and accept-edits, and omits it otherwise", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-skill-plan-agents",
          permissionRequests: [
            {
              name: "read_file",
              title: "Read /Users/alice/.agents/skills/my-skill/SKILL.md",
            },
          ],
          finalChunks: ["Could not read skill."],
        },
        {
          sessionId: "sess-skill-accept-gemini",
          permissionRequests: [
            {
              name: "read",
              title: "Read /Users/alice/.gemini/skills/other-skill/SKILL.md",
            },
          ],
          finalChunks: ["Could not read skill."],
        },
        {
          sessionId: "sess-skill-auto",
          permissionRequests: [
            {
              name: "read_file",
              title: "Read /Users/alice/.agents/skills/my-skill/SKILL.md",
            },
          ],
          finalChunks: ["Could not read skill."],
        },
        {
          sessionId: "sess-skill-write",
          permissionRequests: [
            {
              name: "write_file",
              title: "Write /Users/alice/.agents/skills/my-skill/SKILL.md",
            },
          ],
          finalChunks: ["Could not write skill."],
        },
        {
          sessionId: "sess-skill-recommended-path",
          permissionRequests: [
            {
              name: "read_file",
              title: "Read /Users/alice/.gemini/config/skills/shared/SKILL.md",
            },
          ],
          finalChunks: ["Could not read skill."],
        },
      ],
    });

    const transport = createAgyTurnTransport();

    const planAgentsResult = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "plan",
      timeoutSeconds: 30,
      promptText: "Use global skill.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(planAgentsResult.ok).toBe(false);

    if (!planAgentsResult.ok) {
      expect(planAgentsResult.kind).toBe("permission-denied");
      expect(planAgentsResult.message).toContain("~/.gemini/config/skills/");
      expect(planAgentsResult.message).toContain("permissions.allow");
      expect(planAgentsResult.message).toContain("read_file(<abs-path>)");
      expect(planAgentsResult.message).toContain('permissions: "auto"');
    }

    const acceptGeminiResult = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "accept-edits",
      timeoutSeconds: 30,
      promptText: "Use global skill.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(acceptGeminiResult.ok).toBe(false);

    if (!acceptGeminiResult.ok) {
      expect(acceptGeminiResult.kind).toBe("permission-denied");
      expect(acceptGeminiResult.message).toContain("~/.gemini/config/skills/");
      expect(acceptGeminiResult.message).toContain("read_file(<abs-path>)");
      expect(acceptGeminiResult.message).toContain('permissions: "auto"');
    }

    const autoResult = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Use global skill.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(autoResult.ok).toBe(false);

    if (!autoResult.ok) {
      expect(autoResult.kind).toBe("permission-denied");
      expect(autoResult.message).not.toContain("~/.gemini/config/skills/");
    }

    const writeResult = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "plan",
      timeoutSeconds: 30,
      promptText: "Write skill.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(writeResult.ok).toBe(false);

    if (!writeResult.ok) {
      expect(writeResult.kind).toBe("permission-denied");
      expect(writeResult.message).not.toContain("~/.gemini/config/skills/");
    }

    const recommendedPathResult = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "plan",
      timeoutSeconds: 30,
      promptText: "Read recommended path.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(recommendedPathResult.ok).toBe(false);

    if (!recommendedPathResult.ok) {
      expect(recommendedPathResult.kind).toBe("permission-denied");
      expect(recommendedPathResult.message).not.toContain(
        "~/.gemini/config/skills/"
      );
    }

    const invocations = harness
      .readTranscript()
      .filter((entry) => entry.kind === "invocation" && entry.mode === "acp");

    for (const invocation of invocations) {
      expect(invocation.args).not.toContain("--add-dir");
    }
  });

  it("appends the targeted /browser remediation hint for mcp_chrome_devtools_* or execute_url denials under plan, accept-edits, and auto, and omits it otherwise", async () => {
    const harness = useHarness({
      acpTurns: [
        {
          sessionId: "sess-browser-plan",
          permissionRequests: [
            {
              name: "execute_url",
              title: "execute_url(http://localhost:3000)",
            },
          ],
          finalChunks: ["Browser navigation denied."],
        },
        {
          sessionId: "sess-browser-accept",
          permissionRequests: [
            {
              name: "mcp_chrome_devtools_navigate_page",
              title: "Navigate page",
            },
          ],
          finalChunks: ["MCP browser tool denied."],
        },
        {
          sessionId: "sess-browser-auto",
          permissionRequests: [
            {
              name: "mcp_chrome_devtools_click",
              title: "Click button",
            },
          ],
          finalChunks: ["MCP click denied."],
        },
        {
          sessionId: "sess-non-browser-auto",
          permissionRequests: [
            {
              name: "command",
              title: "Bash",
            },
          ],
          finalChunks: ["Shell command denied."],
        },
        {
          sessionId: "sess-browser-ds",
          permissionRequests: [
            {
              name: "execute_url",
              title: "execute_url(http://127.0.0.1:3000)",
              options: [{ optionId: "reject-only", kind: "reject_once" }],
            },
          ],
          finalChunks: ["Hard admin deny."],
        },
      ],
    });

    const transport = createAgyTurnTransport();

    for (const permissions of ["plan", "accept-edits", "auto"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- Turns consume sequential scripted ACP responses.
      const result = await transport.promptTurn({
        model: "gemini-4-hydrogen-low",
        permissions,
        timeoutSeconds: 30,
        slashCommands: ["/browser"],
        promptText: "Check localhost.",
        cwd: harness.rootDir,
        auth: TOKEN_AUTH,
        env: harness.env(),
      });

      expect(result.ok).toBe(false);

      if (!result.ok) {
        expect(result.kind).toBe("permission-denied");
        expect(result.message).toContain('"execute_url(localhost)"');
        expect(result.message).toContain('"execute_url(127.0.0.1)"');
        expect(result.message).toContain(
          "~/.gemini/antigravity-cli/settings.json"
        );
        expect(result.message).toContain('permissions: "dangerously-skip"');
      }
    }

    const nonBrowserResult = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "auto",
      timeoutSeconds: 30,
      promptText: "Run shell.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(nonBrowserResult.ok).toBe(false);

    if (!nonBrowserResult.ok) {
      expect(nonBrowserResult.kind).toBe("permission-denied");
      expect(nonBrowserResult.message).not.toContain(
        '"execute_url(localhost)"'
      );
    }

    const dangerouslySkipResult = await transport.promptTurn({
      model: "gemini-4-hydrogen-low",
      permissions: "dangerously-skip",
      timeoutSeconds: 30,
      slashCommands: ["/browser"],
      promptText: "Check localhost.",
      cwd: harness.rootDir,
      auth: TOKEN_AUTH,
      env: harness.env(),
    });

    expect(dangerouslySkipResult.ok).toBe(false);

    if (!dangerouslySkipResult.ok) {
      expect(dangerouslySkipResult.kind).toBe("permission-denied");
      expect(dangerouslySkipResult.message).not.toContain(
        '"execute_url(localhost)"'
      );
    }
  });
});
