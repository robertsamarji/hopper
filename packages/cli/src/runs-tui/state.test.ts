import { describe, expect, test } from "bun:test";

import { RunStoreError } from "@hopper/core";
import type { RunHeader, RunStore, RunWithSteps } from "@hopper/core";

import {
  computeListWindow,
  executeInlineDelete,
  formatPipelineStepStrip,
  formatPreviewMetadataLine,
  loadRunForDetail,
} from "./state.ts";

const makeHeader = (
  id: string,
  overrides: Partial<RunHeader> = {}
): RunHeader => ({
  id,
  repo: "Acme/Hopper",
  repoKey: "acme/hopper",
  projectRoot: "/workspace/hopper",
  pipelineName: "implement",
  conversation: "isolated",
  sharedConversationId: null,
  trigger: "issue",
  flowId: null,
  issue: {
    number: 71,
    title: "Interactive TUI",
    url: "https://github.com/Acme/Hopper/issues/71",
    labels: ["cli"],
    issueType: "Feature",
    parentNumber: 65,
  },
  status: "succeeded",
  startedAt: "2026-12-23T10:15:00.000Z",
  finishedAt: "2026-12-23T10:16:00.000Z",
  durationMs: 60_000,
  humanWaitMs: 0,
  failure: null,
  ...overrides,
});

const makeRunWithSteps = (
  id: string,
  overrides: Partial<RunWithSteps> = {}
): RunWithSteps => ({
  ...makeHeader(id),
  steps: [],
  ...overrides,
});

const makeStubStore = (overrides: Partial<RunStore>): RunStore => ({
  dbPath: "/tmp/runs.db",
  createRun: () => {
    throw new Error("not implemented");
  },
  setSharedConversationId: () => {
    throw new Error("not implemented");
  },
  setHumanWaitMs: () => {
    throw new Error("not implemented");
  },
  upsertRunStep: () => {
    throw new Error("not implemented");
  },
  completeRun: () => {
    throw new Error("not implemented");
  },
  listRuns: () => [],
  getRun: () => null,
  getRunHeaders: () => ({ found: [], missingIds: [] }),
  deleteRuns: () => ({ deleted: true, deletedCount: 1 }),
  close: () => {},
  [Symbol.dispose]: () => {},
  ...overrides,
});

describe("executeInlineDelete", () => {
  test("deletes run, recovers focus to adjacent row, and closes detail view when open", () => {
    const runs = [
      makeHeader("run-1"),
      makeHeader("run-2"),
      makeHeader("run-3"),
    ];

    const store = makeStubStore({
      deleteRuns: () => ({ deleted: true, deletedCount: 1 }),
    });

    const result = executeInlineDelete({
      store,
      runs,
      selectedIndex: 2,
      openedRunId: "run-3",
      targetRunId: "run-3",
    });

    expect(result.runs.map((run) => run.id)).toEqual(["run-1", "run-2"]);
    expect(result.selectedIndex).toBe(1);
    expect(result.openedRunId).toBeNull();
    expect(result.notice).toContain("Deleted Run run-3");
    expect(result.noticeTone).toBe("success");
  });

  test("handles deleting the last remaining run while keeping list state valid at index 0", () => {
    const runs = [makeHeader("run-only", { status: "running" })];

    const store = makeStubStore({
      deleteRuns: () => ({ deleted: true, deletedCount: 1 }),
    });

    const result = executeInlineDelete({
      store,
      runs,
      selectedIndex: 0,
      openedRunId: null,
      targetRunId: "run-only",
    });

    expect(result.runs).toEqual([]);
    expect(result.selectedIndex).toBe(0);
    expect(result.notice).toContain("Deleted Run run-only");
  });

  test("handles external-deletion race when deleteRuns returns deleted: false", () => {
    const runs = [makeHeader("run-1"), makeHeader("run-2")];

    const store = makeStubStore({
      deleteRuns: () => ({ deleted: false, missingIds: ["run-1"] }),
    });

    const result = executeInlineDelete({
      store,
      runs,
      selectedIndex: 0,
      openedRunId: "run-1",
      targetRunId: "run-1",
    });

    expect(result.runs.map((run) => run.id)).toEqual(["run-2"]);
    expect(result.selectedIndex).toBe(0);
    expect(result.openedRunId).toBeNull();
    expect(result.notice).toContain("already deleted");
    expect(result.noticeTone).toBe("warning");
  });

  test("handles external-deletion race when store throws RunStoreError(run-not-found)", () => {
    const runs = [makeHeader("run-1"), makeHeader("run-2")];

    const store = makeStubStore({
      deleteRuns: () => {
        throw new RunStoreError("/tmp/runs.db", "run-not-found", "not found");
      },
    });

    const result = executeInlineDelete({
      store,
      runs,
      selectedIndex: 1,
      openedRunId: null,
      targetRunId: "run-2",
    });

    expect(result.runs.map((run) => run.id)).toEqual(["run-1"]);
    expect(result.selectedIndex).toBe(0);
    expect(result.notice).toContain("already deleted");
    expect(result.noticeTone).toBe("warning");
  });
});

describe("loadRunForDetail", () => {
  test("returns fresh run from store when present", () => {
    const run = makeRunWithSteps("run-1");

    const store = makeStubStore({
      getRun: () => run,
    });

    const result = loadRunForDetail({
      store,
      runs: [makeHeader("run-1")],
      selectedIndex: 0,
      runId: "run-1",
    });

    expect(result).toEqual({ ok: true, run });
  });

  test("removes row and returns notice when run was deleted externally before Enter", () => {
    const store = makeStubStore({
      getRun: () => null,
    });

    const result = loadRunForDetail({
      store,
      runs: [makeHeader("run-1"), makeHeader("run-2")],
      selectedIndex: 0,
      runId: "run-1",
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.runs.map((r) => r.id)).toEqual(["run-2"]);
      expect(result.selectedIndex).toBe(0);
      expect(result.notice).toContain("already deleted");
    }
  });
});

describe("computeListWindow", () => {
  test("subtracts dynamic banner lines from visible capacity and keeps selected row in view", () => {
    const base = computeListWindow({
      totalRuns: 30,
      selectedIndex: 15,
      terminalHeight: 24,
      scopeBarLines: 3,
      drawerLines: 5,
      footerLines: 1,
    });

    const withNotice = computeListWindow({
      totalRuns: 30,
      selectedIndex: 15,
      terminalHeight: 24,
      scopeBarLines: 4,
      drawerLines: 5,
      footerLines: 1,
    });

    expect(withNotice.visibleCapacity).toBe(base.visibleCapacity - 1);
    expect(withNotice.windowStart).toBeLessThanOrEqual(15);
    expect(withNotice.windowStart + withNotice.visibleCapacity).toBeGreaterThan(
      15
    );
  });
});

describe("preview formatting helpers", () => {
  test("formats preview metadata line with labels, type, and parent when present", () => {
    const header = makeHeader("20261223-101500-abc123");
    const line = formatPreviewMetadataLine(header);

    expect(line).toContain("20261223-101500-abc123");
    expect(line).toContain("conv=isolated");
    expect(line).toContain("labels=cli");
    expect(line).toContain("type=Feature");
    expect(line).toContain("parent=#65");
  });

  test("omits type and parent when absent", () => {
    const header = makeHeader("20261223-101500-abc123", {
      issue: {
        number: 71,
        title: "Interactive TUI",
        url: "https://github.com/Acme/Hopper/issues/71",
        labels: [],
        issueType: null,
        parentNumber: null,
      },
    });

    const line = formatPreviewMetadataLine(header);

    expect(line).toContain("labels=none");
    expect(line).not.toContain("type=");
    expect(line).not.toContain("parent=");
    expect(line).not.toContain("flow=");
  });

  test("appends flow=<flowId> to preview metadata line when run belongs to a Flow", () => {
    const header = makeHeader("20261223-101500-abc123", {
      trigger: "flow",
      flowId: "flow-20261224-100000-abc123",
    });

    const line = formatPreviewMetadataLine(header);

    expect(line).toEndWith(" · flow=flow-20261224-100000-abc123");
  });

  test("appends wait=<dur> to preview metadata line only when humanWaitMs > 0", () => {
    const zeroWait = makeHeader("20261223-101500-abc123", { humanWaitMs: 0 });
    expect(formatPreviewMetadataLine(zeroWait)).not.toContain("wait=");

    const withWait = makeHeader("20261223-101500-abc123", {
      humanWaitMs: 45_000,
    });

    expect(formatPreviewMetadataLine(withWait)).toEndWith(" · wait=45s");
  });

  test("formats pipeline step strip with status glyphs and jump visit numbers", () => {
    const run = makeRunWithSteps("run-1", {
      steps: [
        {
          sequence: 1,
          stepName: "plan",
          stepType: "prompt",
          visit: 1,
          status: "succeeded",
          startedAt: "2026-12-23T10:15:00.000Z",
          finishedAt: "2026-12-23T10:15:10.000Z",
          durationMs: 10_000,
          detail: {
            stepType: "prompt",
            model: "gemini-2.5-pro",
            permissions: "plan",
            promptSource: { source: "inline" },
            includedPreamble: true,
            conversationId: null,
            response: null,
            stderr: null,
            humanWaitMs: 0,
            activeExecutionMs: 10_000,
            agentQuestions: [],
            failure: null,
            summarization: null,
          },
        },
        {
          sequence: 2,
          stepName: "test",
          stepType: "command",
          visit: 2,
          status: "failed",
          startedAt: "2026-12-23T10:15:10.000Z",
          finishedAt: "2026-12-23T10:15:20.000Z",
          durationMs: 10_000,
          detail: {
            stepType: "command",
            maxRetries: 0,
            attempts: [],
            transition: null,
          },
        },
      ],
    });

    expect(formatPipelineStepStrip(run)).toBe("✓ plan → ✗ test (#2)");
  });
});
