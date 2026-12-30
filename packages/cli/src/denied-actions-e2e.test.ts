import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AgyReadiness } from "../../core/src/agy-readiness.ts";
import { createAgyTurnTransport } from "../../core/src/agy-turn-transport.ts";
import type { GitHubIssueContext } from "../../core/src/github-issue-preamble.ts";
import { HOPPER_CONFIG_FILENAME } from "../../core/src/hopper-config-schema.ts";
import type { HopperConfig } from "../../core/src/hopper-config-schema.ts";
import { executeIssue } from "../../core/src/issue.ts";
import { createRunStore } from "../../core/src/run-store.ts";
import { executeRunsShow } from "../../core/src/runs.ts";
import { createFakeAgyHarness } from "../../core/src/testing/fake-agy-harness.ts";
import { createFakeAgyReadiness } from "../../core/src/testing/fake-agy-readiness.ts";
import { createFakeRunHost } from "../../core/src/testing/fake-run-host.ts";
import {
  buildAccordionRows,
  buildDefaultExpandedNodes,
  buildDetailDisplayLines,
} from "./runs-tui/accordion.ts";

const tempDirs: string[] = [];

const makeTempProject = (config: HopperConfig): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hopper-denied-e2e-"));
  tempDirs.push(dir);

  writeFileSync(
    path.join(dir, HOPPER_CONFIG_FILENAME),
    JSON.stringify(config, null, 2),
    "utf-8"
  );

  return dir;
};

const makeIssueContext = (): GitHubIssueContext => ({
  issue: {
    number: 135,
    url: "https://github.com/acme/hopper/issues/135",
    title: "Surface denied_actions cleanly",
    state: "OPEN",
    issueType: "Feature",
    subIssuesSummary: { total: 0 },
    issueDependenciesSummary: { blockedBy: 0 },
    openPullRequestCount: 0,
    labels: ["ready-for-agent"],
    body: "Issue body",
    comments: [],
  },
  parent: null,
});

const createReadyAgyReadiness = (): AgyReadiness =>
  createFakeAgyReadiness({
    discoverModels: {
      ok: true,
      models: [{ slug: "claude-sonnet-4", label: "Claude Sonnet 4" }],
      slugs: new Set(["claude-sonnet-4"]),
    },
    discoverSlashCommands: {
      ok: true,
      commands: [{ name: "browser", description: "Browser tools" }],
      names: new Set(["browser"]),
    },
  }).readiness;

const DEFAULT_FLOW_FILTER: HopperConfig["flow"] = {
  includeLabels: { mode: "match-all", labels: ["ready-for-agent"] },
  excludeLabels: { mode: "any", labels: ["blocked"] },
  skipParentIssues: true,
  skipBlockedIssues: true,
  skipIssuesWithOpenPr: true,
  excludeIssueTypes: { mode: "any", types: ["Epic"] },
};

const makePromptPipelineConfig = (
  permissions: "plan" | "accept-edits" | "auto" | "dangerously-skip"
): HopperConfig => ({
  version: 1,
  defaultPipeline: "work",
  workspace: { mode: "in-place" },
  flow: DEFAULT_FLOW_FILTER,
  pipelines: {
    work: {
      conversation: "isolated",
      steps: [
        {
          name: "implement",
          type: "prompt",
          model: "claude-sonnet-4",
          permissions,
          timeoutSeconds: 60,
          prompt: { source: "inline", text: "Implement #{{issue.number}}" },
          addToContext: { mode: "none" },
        },
      ],
    },
  },
});

const inspectRunShow = (
  store: ReturnType<typeof createRunStore>,
  runId: string
) => {
  const plainLines: string[] = [];

  const plainResult = executeRunsShow([runId], {
    runStore: store,
    stdoutIsTTY: false,
    stdout: (line) => {
      plainLines.push(line);
    },
    stderr: () => {},
  });

  expect(plainResult.exitCode).toBe(0);

  const jsonLines: string[] = [];

  const jsonResult = executeRunsShow([runId], {
    formatExplicit: true,
    runStore: store,
    stdoutIsTTY: false,
    stdout: (line) => {
      jsonLines.push(line);
    },
    stderr: () => {},
  });

  expect(jsonResult.exitCode).toBe(0);

  return {
    plainText: plainLines.join("\n"),
    jsonText: jsonLines.join("\n"),
  };
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();

    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("denied_actions end-to-end surfacing", () => {
  test("surfaces non-empty stderr soft-deny across live progress, runs show (plain & JSON), and runs TUI accordion", async () => {
    const projectDir = makeTempProject(makePromptPipelineConfig("plan"));
    const store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });

    const harness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-stderr-deny",
          permissionRequests: [
            { name: "command", title: "Bash" },
            { name: "command", title: "Bash" },
          ],
          finalChunks: ["Partial response"],
          stderr: "Bash tool denied by policy",
        },
      ],
    });

    const fake = createFakeRunHost({
      cwd: projectDir,
      env: harness.env(),
      tty: { stdoutIsTTY: false },
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const result = await executeIssue(["135"], {}, fake.host);

      expect(result.exitCode).toBe(1);

      const liveOutput = fake.stdoutLines.join("\n");
      expect(liveOutput).toContain(
        'Failure: Step "implement" failed: `agy` prompt turn denied actions under `permissions: "plan"`: command (Bash) ×2.'
      );
      expect(liveOutput).toContain("  | Bash tool denied by policy");
      expect(liveOutput).not.toContain('"conversation_id"');
      expect(liveOutput).not.toContain('"denied_actions"');

      const runs = store.listRuns();
      expect(runs).toHaveLength(1);
      const runId = runs[0]?.id ?? "";

      const show = inspectRunShow(store, runId);
      expect(show.plainText).toContain("Failure (permission-denied):");
      expect(show.plainText).toContain(
        "    Details: exit=0 | reason=end_turn | denied=command (Bash) ×2"
      );
      expect(show.plainText).toContain("    Stdout:");
      expect(show.plainText).toContain("    Stderr:");
      expect(show.plainText).toContain("      Bash tool denied by policy");

      const saved = store.getRun(runId);
      expect(saved).not.toBeNull();
      expect(JSON.parse(show.jsonText)).toEqual(saved);

      if (saved !== null) {
        expect(saved.status).toBe("failed");
        expect(saved.steps).toHaveLength(1);
        expect(saved.steps[0]?.detail.stepType).toBe("prompt");

        if (saved.steps[0]?.detail.stepType === "prompt") {
          expect(saved.steps[0].detail.conversationId).toBe("conv-stderr-deny");
          expect(saved.steps[0].detail.failure?.kind).toBe("permission-denied");
          expect(saved.steps[0].detail.failure?.deniedActions).toEqual([
            { action: "command", display_name: "Bash" },
            { action: "command", display_name: "Bash" },
          ]);
        }

        const expanded = buildDefaultExpandedNodes(saved);
        const rows = buildAccordionRows(saved, expanded);
        const failureRow = rows.find((row) => row.id === "step:1:failure");

        expect(failureRow?.expanded).toBe(true);
        expect(failureRow?.bodyText).toContain(
          "details: exit=0 | reason=end_turn | denied=command (Bash) ×2"
        );
        expect(failureRow?.bodyText).toContain("--- stdout ---");
        expect(failureRow?.bodyText).toContain("--- stderr ---");

        const displayLines = buildDetailDisplayLines(rows, 120);
        expect(
          displayLines.some((line) =>
            line.text.includes("denied=command (Bash) ×2")
          )
        ).toBe(true);
      }
    } finally {
      harness.cleanup();
      store.close();
    }
  });

  test("surfaces empty-stderr sub-agent soft-denies with partial response cleanly and omits excerpt when response is empty", async () => {
    // Case A: Empty stderr + non-empty partial response
    const projectDirA = makeTempProject(makePromptPipelineConfig("auto"));

    const storeA = createRunStore({
      dbPath: path.join(projectDirA, "runs.db"),
    });

    const harnessA = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-subagent-partial",
          permissionRequests: [{ name: "command", title: "Bash" }],
          finalChunks: ["Delegating checks to sub-agent\nSub-agent started"],
          stderr: "",
        },
      ],
    });

    const fakeA = createFakeRunHost({
      cwd: projectDirA,
      env: harnessA.env(),
      tty: { stdoutIsTTY: false },
      store: { kind: "borrowed", store: storeA },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const resultA = await executeIssue(["135"], {}, fakeA.host);

      expect(resultA.exitCode).toBe(1);

      const liveOutputA = fakeA.stdoutLines.join("\n");
      expect(liveOutputA).toContain("  | Delegating checks to sub-agent");
      expect(liveOutputA).toContain("  | Sub-agent started");
      expect(liveOutputA).not.toContain('"conversation_id"');
      expect(liveOutputA).not.toContain('"denied_actions"');

      const runIdA = storeA.listRuns()[0]?.id ?? "";
      const showA = inspectRunShow(storeA, runIdA);
      expect(showA.plainText).toContain(
        "    Details: exit=0 | reason=end_turn | denied=command (Bash)"
      );
      expect(showA.plainText).toContain("    Stdout:");

      const savedA = storeA.getRun(runIdA);
      expect(savedA).not.toBeNull();

      if (savedA !== null) {
        const rowsA = buildAccordionRows(
          savedA,
          buildDefaultExpandedNodes(savedA)
        );

        const failureRowA = rowsA.find((row) => row.id === "step:1:failure");
        expect(failureRowA?.bodyText).toContain(
          "details: exit=0 | reason=end_turn | denied=command (Bash)"
        );
      }
    } finally {
      harnessA.cleanup();
      storeA.close();
    }

    // Case B: Empty stderr + empty response -> excerpt omitted cleanly
    const projectDirB = makeTempProject(makePromptPipelineConfig("auto"));

    const storeB = createRunStore({
      dbPath: path.join(projectDirB, "runs.db"),
    });

    const harnessB = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-subagent-empty",
          permissionRequests: [{ name: "write_file", title: "WriteFile" }],
          finalChunks: [],
          stderr: "",
        },
      ],
    });

    const fakeB = createFakeRunHost({
      cwd: projectDirB,
      env: harnessB.env(),
      tty: { stdoutIsTTY: false },
      store: { kind: "borrowed", store: storeB },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const resultB = await executeIssue(["135"], {}, fakeB.host);

      expect(resultB.exitCode).toBe(1);

      const liveOutputB = fakeB.stdoutLines.join("\n");
      expect(liveOutputB).toContain(
        'Failure: Step "implement" failed: `agy` prompt turn denied actions under `permissions: "auto"`: write_file (WriteFile).'
      );
      expect(liveOutputB).not.toContain("  | ");
      expect(liveOutputB).not.toContain('"conversation_id"');
      expect(liveOutputB).not.toContain('"denied_actions"');

      const runIdB = storeB.listRuns()[0]?.id ?? "";
      const showB = inspectRunShow(storeB, runIdB);
      expect(showB.plainText).toContain(
        "    Details: exit=0 | reason=end_turn | denied=write_file (WriteFile)"
      );
    } finally {
      harnessB.cleanup();
      storeB.close();
    }
  });

  test("preserves agy-error and surfaces deniedActions on a failing prompt Outcome Handler across runs show and TUI", async () => {
    const config: HopperConfig = {
      version: 1,
      defaultPipeline: "repair",
      workspace: { mode: "in-place" },
      flow: DEFAULT_FLOW_FILTER,
      pipelines: {
        repair: {
          conversation: "isolated",
          steps: [
            {
              name: "test",
              type: "command",
              command: "bun test",
              timeoutSeconds: 30,
              addToContext: { mode: "none" },
              onSuccess: { action: "continue" },
              onFail: {
                action: "prompt",
                model: "claude-sonnet-4",
                permissions: "accept-edits",
                timeoutSeconds: 60,
                prompt: { source: "inline", text: "Fix failing test" },
                maxOutputChars: 4000,
                // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
                then: { action: "retry", maxRetries: 1 },
              },
            },
          ],
        },
      },
    };

    const projectDir = makeTempProject(config);
    const store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });

    const harness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-handler-err",
          permissionRequests: [{ name: "command", title: "Bash" }],
          stderr: "handler error stderr",
          exitCode: 1,
        },
      ],
    });

    const fake = createFakeRunHost({
      cwd: projectDir,
      env: harness.env(),
      tty: { stdoutIsTTY: false },
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
      shell: {
        runCommandProcess: async () =>
          await Promise.resolve({
            status: "exited",
            exitCode: 1,
            signal: null,
            stdout: "",
            stderr: "test failed",
          }),
      },
    });

    try {
      const result = await executeIssue(["135"], {}, fake.host);

      expect(result.exitCode).toBe(1);

      const runId = store.listRuns()[0]?.id ?? "";
      const show = inspectRunShow(store, runId);

      expect(show.plainText).toContain("Failure (agy-error):");
      expect(show.plainText).toContain(
        "        Details: exit=1 | reason=end_turn | denied=command (Bash)"
      );
      const saved = store.getRun(runId);
      expect(saved).not.toBeNull();
      expect(JSON.parse(show.jsonText)).toEqual(saved);

      if (saved !== null) {
        expect(saved.steps[0]?.detail.stepType).toBe("command");

        if (saved.steps[0]?.detail.stepType === "command") {
          const handler = saved.steps[0].detail.attempts[0]?.outcomeHandler;
          expect(handler?.handlerAction).toBe("prompt");

          if (handler?.handlerAction === "prompt") {
            expect(handler.conversationId).toBe("conv-handler-err");
            expect(handler.failure?.kind).toBe("agy-error");
            expect(handler.failure?.deniedActions).toEqual([
              { action: "command", display_name: "Bash" },
            ]);
          }
        }

        const rows = buildAccordionRows(
          saved,
          buildDefaultExpandedNodes(saved)
        );

        const handlerFailureRow = rows.find(
          (row) => row.id === "step:1:att:1:handler:failure"
        );

        expect(handlerFailureRow?.expanded).toBe(true);
        expect(handlerFailureRow?.bodyText).toContain(
          "details: exit=1 | reason=end_turn | denied=command (Bash)"
        );
      }
    } finally {
      harness.cleanup();
      store.close();
    }
  });

  test('auto-approves session/request_permission end-to-end under permissions: "dangerously-skip" with clean Run Store status and no stderr warnings', async () => {
    const projectDir = makeTempProject(
      makePromptPipelineConfig("dangerously-skip")
    );

    const store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });

    const harness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-ds-approved",
          permissionRequests: [
            {
              id: "perm-allow-once",
              name: "write_file",
              title: "WriteFile",
              options: [
                { optionId: "allow-once-id", kind: "allow_once" },
                { optionId: "reject-once-id", kind: "reject_once" },
              ],
            },
            {
              id: "perm-allow-always",
              name: "command",
              title: "Bash",
              options: [
                { optionId: "allow-always-id", kind: "allow_always" },
                { optionId: "reject-once-id", kind: "reject_once" },
              ],
            },
          ],
          finalChunks: ["Shipped pull request cleanly."],
        },
      ],
    });

    const fake = createFakeRunHost({
      cwd: projectDir,
      env: harness.env(),
      tty: { stdoutIsTTY: false },
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const result = await executeIssue(["135"], {}, fake.host);

      expect(result.exitCode).toBe(0);
      expect(fake.stderrLines).toEqual([]);

      const runs = store.listRuns();
      expect(runs).toHaveLength(1);
      const runId = runs[0]?.id ?? "";

      const saved = store.getRun(runId);
      expect(saved).not.toBeNull();

      if (saved !== null) {
        expect(saved.status).toBe("succeeded");
        expect(saved.steps).toHaveLength(1);
        expect(saved.steps[0]?.detail.stepType).toBe("prompt");

        if (saved.steps[0]?.detail.stepType === "prompt") {
          expect(saved.steps[0].detail.conversationId).toBe("conv-ds-approved");
          expect(saved.steps[0].detail.failure).toBeNull();
          expect(saved.steps[0].detail.response?.text).toBe(
            "Shipped pull request cleanly."
          );
        }
      }

      const permissionReplies = harness
        .readTranscript()
        .filter(
          (entry) =>
            entry.kind === "wire" &&
            entry.direction === "in" &&
            (entry.message.id === "perm-allow-once" ||
              entry.message.id === "perm-allow-always")
        )
        .map((entry) => (entry.kind === "wire" ? entry.message.result : null));

      expect(permissionReplies).toEqual([
        { outcome: { outcome: "selected", optionId: "allow-once-id" } },
        { outcome: { outcome: "selected", optionId: "allow-always-id" } },
      ]);
    } finally {
      harness.cleanup();
      store.close();
    }
  });

  test('fails with permission-denied and updated remediation hint under permissions: "dangerously-skip" when no allow option is offered', async () => {
    const projectDir = makeTempProject(
      makePromptPipelineConfig("dangerously-skip")
    );

    const store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });

    const harness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-ds-denied",
          permissionRequests: [
            {
              id: "perm-deny-only",
              name: "command",
              title: "Bash",
              options: [{ optionId: "reject-only", kind: "reject_once" }],
            },
          ],
          finalChunks: ["Denied by admin policy."],
        },
      ],
    });

    const fake = createFakeRunHost({
      cwd: projectDir,
      env: harness.env(),
      tty: { stdoutIsTTY: false },
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const result = await executeIssue(["135"], {}, fake.host);

      expect(result.exitCode).toBe(1);

      const liveOutput = fake.stdoutLines.join("\n");
      expect(liveOutput).toContain('permissions: "dangerously-skip"');
      expect(liveOutput).toContain("permissions.deny");
      expect(liveOutput).toContain("Workspace/Enterprise Admin Control");

      const runId = store.listRuns()[0]?.id ?? "";
      const saved = store.getRun(runId);
      expect(saved).not.toBeNull();

      if (saved !== null) {
        expect(saved.status).toBe("failed");
        expect(saved.steps).toHaveLength(1);

        if (saved.steps[0]?.detail.stepType === "prompt") {
          expect(saved.steps[0].detail.failure?.kind).toBe("permission-denied");
          expect(saved.steps[0].detail.failure?.deniedActions).toEqual([
            { action: "command", display_name: "Bash" },
          ]);
        }
      }
    } finally {
      harness.cleanup();
      store.close();
    }
  });

  test('surfaces the targeted global-skill remediation hint end-to-end under permissions: "plan" without passing global skill directories via --add-dir', async () => {
    const projectDir = makeTempProject(makePromptPipelineConfig("plan"));
    const store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });

    const harness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-global-skill-deny",
          permissionRequests: [
            {
              name: "read_file",
              title: "Read /Users/alice/.agents/skills/my-skill/SKILL.md",
            },
          ],
          finalChunks: ["Permission denied reading global skill."],
        },
      ],
    });

    const fake = createFakeRunHost({
      cwd: projectDir,
      env: harness.env(),
      tty: { stdoutIsTTY: false },
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const result = await executeIssue(["135"], {}, fake.host);

      expect(result.exitCode).toBe(1);

      const liveOutput = fake.stdoutLines.join("\n");
      expect(liveOutput).toContain("~/.gemini/config/skills/");
      expect(liveOutput).toContain("permissions.allow");
      expect(liveOutput).toContain("read_file(<abs-path>)");
      expect(liveOutput).toContain('permissions: "auto"');

      const acpInvocation = harness
        .readTranscript()
        .find((entry) => entry.kind === "invocation" && entry.mode === "acp");

      expect(
        acpInvocation?.kind === "invocation" ? acpInvocation.args : []
      ).not.toContain("--add-dir");

      const runId = store.listRuns()[0]?.id ?? "";
      const show = inspectRunShow(store, runId);
      expect(show.plainText).toContain("Failure (permission-denied):");
      expect(show.plainText).toContain("~/.gemini/config/skills/");
      expect(show.plainText).toContain("read_file(<abs-path>)");

      const saved = store.getRun(runId);
      expect(saved).not.toBeNull();

      if (saved !== null) {
        expect(saved.status).toBe("failed");

        const rows = buildAccordionRows(
          saved,
          buildDefaultExpandedNodes(saved)
        );

        const failureRow = rows.find((row) => row.id === "step:1:failure");
        expect(failureRow?.expanded).toBe(true);
        expect(failureRow?.bodyText).toContain("~/.gemini/config/skills/");
      }
    } finally {
      harness.cleanup();
      store.close();
    }
  });

  test('surfaces the targeted /browser remediation hint end-to-end under permissions: "auto" when mcp_chrome_devtools_* or execute_url is denied', async () => {
    const config: HopperConfig = {
      version: 1,
      defaultPipeline: "work",
      workspace: { mode: "in-place" },
      flow: DEFAULT_FLOW_FILTER,
      pipelines: {
        work: {
          conversation: "isolated",
          steps: [
            {
              name: "web-verify",
              type: "prompt",
              model: "claude-sonnet-4",
              permissions: "auto",
              timeoutSeconds: 60,
              slashCommands: ["/browser"],
              prompt: {
                source: "inline",
                text: "Verify #{{issue.number}} in a browser",
              },
              addToContext: { mode: "none" },
            },
          ],
        },
      },
    };

    const projectDir = makeTempProject(config);
    const store = createRunStore({ dbPath: path.join(projectDir, "runs.db") });

    const harness = createFakeAgyHarness({
      acpTurns: [
        {
          sessionId: "conv-browser-deny",
          permissionRequests: [
            {
              name: "mcp_chrome_devtools_navigate_page",
              title: "Navigate to http://127.0.0.1:3000",
            },
          ],
          finalChunks: ["Permission denied for browser navigation."],
        },
      ],
    });

    const fake = createFakeRunHost({
      cwd: projectDir,
      env: harness.env(),
      tty: { stdoutIsTTY: false },
      store: { kind: "borrowed", store },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
        resolveAuth: async () => await Promise.resolve({ kind: "gh-cli" }),
        fetchIssueContext: async () =>
          await Promise.resolve({ ok: true, context: makeIssueContext() }),
      },
      agy: {
        readiness: createReadyAgyReadiness(),
        transport: createAgyTurnTransport(),
      },
    });

    try {
      const result = await executeIssue(["135"], {}, fake.host);

      expect(result.exitCode).toBe(1);

      const promptWire = harness
        .readTranscript()
        .find(
          (entry) =>
            entry.kind === "wire" &&
            entry.direction === "in" &&
            entry.message.method === "session/prompt"
        );

      expect(promptWire?.kind).toBe("wire");

      if (promptWire?.kind === "wire") {
        const { params } = promptWire.message;
        expect(JSON.stringify(params)).toContain('"text":"/browser"');
      }

      const liveOutput = fake.stdoutLines.join("\n");
      expect(liveOutput).toContain('"execute_url(localhost)"');
      expect(liveOutput).toContain('"execute_url(127.0.0.1)"');
      expect(liveOutput).toContain("~/.gemini/antigravity-cli/settings.json");
      expect(liveOutput).toContain('permissions: "dangerously-skip"');

      const runId = store.listRuns()[0]?.id ?? "";
      const show = inspectRunShow(store, runId);
      expect(show.plainText).toContain("Failure (permission-denied):");
      expect(show.plainText).toContain('"execute_url(localhost)"');
      expect(show.plainText).toContain('"execute_url(127.0.0.1)"');
      expect(show.plainText).toContain(
        "~/.gemini/antigravity-cli/settings.json"
      );

      const saved = store.getRun(runId);
      expect(saved).not.toBeNull();

      if (saved !== null) {
        expect(saved.status).toBe("failed");

        const rows = buildAccordionRows(
          saved,
          buildDefaultExpandedNodes(saved)
        );

        const failureRow = rows.find((row) => row.id === "step:1:failure");
        expect(failureRow?.expanded).toBe(true);
        expect(failureRow?.bodyText).toContain('"execute_url(localhost)"');
        expect(failureRow?.bodyText).toContain(
          "~/.gemini/antigravity-cli/settings.json"
        );
      }
    } finally {
      harness.cleanup();
      store.close();
    }
  });
});
