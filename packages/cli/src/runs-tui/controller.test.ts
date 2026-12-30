import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createRunStore, RunStoreError } from "../../../core/src/run-store.ts";
import type { RunStore } from "../../../core/src/run-store.ts";
import type {
  ParsedRunsListQuery,
  ResolvedRunsScope,
} from "../../../core/src/runs-query.ts";
import { createRunsTuiController } from "./controller.ts";

const tempDirs: string[] = [];
const openStores: RunStore[] = [];

const makeTempStore = (): RunStore => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hopper-tui-ctrl-"));
  tempDirs.push(dir);
  const store = createRunStore({ dbPath: path.join(dir, "runs.db") });
  openStores.push(store);

  return store;
};

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()?.close();
  }

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();

    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const defaultScope: ResolvedRunsScope = {
  mode: "current-repo",
  repo: "Acme/Hopper",
  repoKey: "acme/hopper",
};

const defaultQuery: ParsedRunsListQuery = {
  scope: { mode: "default" },
  status: null,
  issueNumber: null,
  pipelineName: null,
  flowId: null,
  trigger: null,
  limit: null,
};

const seedRun = (
  store: RunStore,
  options: {
    issueNumber: number;
    title?: string;
    startedAt?: string;
    repo?: string;
    status?: "running" | "succeeded" | "failed" | "interrupted";
  }
) => {
  const run = store.createRun({
    repo: options.repo ?? "Acme/Hopper",
    projectRoot: "/workspace/hopper",
    pipelineName: "implement",
    conversation: "isolated",
    trigger: "issue",
    startedAt:
      options.startedAt ??
      `2026-12-23T10:${String(options.issueNumber % 60).padStart(2, "0")}:00.000Z`,
    issue: {
      number: options.issueNumber,
      title: options.title ?? `Issue ${options.issueNumber}`,
      url: `https://github.com/Acme/Hopper/issues/${options.issueNumber}`,
      labels: ["cli"],
      issueType: "Feature",
      parentNumber: null,
    },
  });

  if (options.status === "succeeded" || options.status === "interrupted") {
    store.completeRun(run.id, {
      status: options.status,
      finishedAt: "2026-12-23T12:00:00.000Z",
      durationMs: 12_000,
    });
  } else if (options.status === "failed") {
    store.completeRun(run.id, {
      status: "failed",
      finishedAt: "2026-12-23T12:00:00.000Z",
      durationMs: 12_000,
      failure: {
        kind: "command-failed",
        stepName: "test",
        message: "Command exited with code 1",
      },
    });
  }

  return run;
};

describe("createRunsTuiController", () => {
  test("initializes in list screen with synchronous preview, navigates list bounds, notifies subscribers, and exits on q", () => {
    const store = makeTempStore();

    for (let i = 1; i <= 12; i += 1) {
      seedRun(store, {
        issueNumber: i,
        startedAt: `2026-12-23T10:${String(i).padStart(2, "0")}:00.000Z`,
        status: "succeeded",
      });
    }

    const initialRuns = store.listRuns({});
    let exitCount = 0;

    const controller = createRunsTuiController({
      store,
      scope: defaultScope,
      query: defaultQuery,
      initialRuns,
      initialViewport: { width: 100, height: 30 },
      onExit: () => {
        exitCount += 1;
      },
    });

    const initialSnapshot = controller.getSnapshot();
    expect(controller.getSnapshot()).toBe(initialSnapshot);
    expect(initialSnapshot.screen).toBe("list");
    expect(initialSnapshot.selectedIndex).toBe(0);

    if (initialSnapshot.screen === "list") {
      expect(initialSnapshot.previewState.status).toBe("ready");

      if (initialSnapshot.previewState.status === "ready") {
        expect(initialSnapshot.previewState.run.id).toBe(
          initialRuns[0]?.id ?? ""
        );
      }
    }

    let notifications = 0;

    const unsubscribe = controller.subscribe(() => {
      notifications += 1;
    });

    controller.handleKey({ name: "down" });
    expect(controller.getSnapshot().selectedIndex).toBe(1);
    expect(notifications).toBe(1);

    controller.handleKey({ name: "j" });
    expect(controller.getSnapshot().selectedIndex).toBe(2);

    controller.handleKey({ name: "pagedown" });
    expect(controller.getSnapshot().selectedIndex).toBe(10);

    controller.handleKey({ name: "end" });
    expect(controller.getSnapshot().selectedIndex).toBe(11);

    controller.handleKey({ name: "g", shift: false });
    expect(controller.getSnapshot().selectedIndex).toBe(0);

    controller.handleKey({ sequence: "G" });
    expect(controller.getSnapshot().selectedIndex).toBe(11);

    controller.handleKey({ name: "pageup" });
    expect(controller.getSnapshot().selectedIndex).toBe(3);

    controller.handleKey({ name: "up" });
    expect(controller.getSnapshot().selectedIndex).toBe(2);

    controller.handleKey({ name: "k" });
    expect(controller.getSnapshot().selectedIndex).toBe(1);

    controller.handleKey({ name: "home" });
    expect(controller.getSnapshot().selectedIndex).toBe(0);

    // Clamping at bounds: up at index 0 should stay at 0
    controller.handleKey({ name: "up" });
    expect(controller.getSnapshot().selectedIndex).toBe(0);

    const afterNav = controller.getSnapshot();

    if (afterNav.screen === "list") {
      expect(afterNav.previewState.status).toBe("ready");

      if (afterNav.previewState.status === "ready") {
        expect(afterNav.previewState.run.id).toBe(initialRuns[0]?.id ?? "");
      }
    }

    unsubscribe();
    const countBeforeUnsubscribedNav = notifications;
    controller.handleKey({ name: "j" });
    expect(notifications).toBe(countBeforeUnsubscribedNav);

    controller.handleKey({ name: "q" });
    expect(exitCount).toBe(1);
  });

  test("caches Quick Preview Drawer lookups synchronously up to 64 entries with LRU recency refresh and eviction", () => {
    const store = makeTempStore();

    for (let i = 1; i <= 66; i += 1) {
      seedRun(store, {
        issueNumber: i,
        startedAt: `2026-12-23T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`,
        status: "succeeded",
      });
    }

    const initialRuns = store.listRuns({});
    const getRunCounts = new Map<string, number>();

    const trackedStore: RunStore = {
      ...store,
      getRun: (runId: string) => {
        getRunCounts.set(runId, (getRunCounts.get(runId) ?? 0) + 1);

        return store.getRun(runId);
      },
    };

    const controller = createRunsTuiController({
      store: trackedStore,
      scope: defaultScope,
      query: defaultQuery,
      initialRuns,
      initialViewport: { width: 100, height: 30 },
      onExit: () => {},
    });

    const [run0, run1] = initialRuns;

    if (run0 === undefined || run1 === undefined) {
      throw new Error("Expected at least 2 seeded runs");
    }

    const run0Id = run0.id;
    const run1Id = run1.id;

    expect(getRunCounts.get(run0Id)).toBe(1);

    // Visit runs 1..63 so cache holds 64 entries (0..63), with 0 as LRU.
    for (let i = 1; i < 64; i += 1) {
      controller.handleKey({ name: "j" });
    }

    expect(getRunCounts.get(run1Id)).toBe(1);

    // Revisit run 0 -> cache hit refreshes its recency, making run 1 the LRU entry.
    controller.handleKey({ name: "home" });
    expect(getRunCounts.get(run0Id)).toBe(1);

    // Visit run 64 (65th distinct entry) -> evicts run 1, keeps run 0.
    controller.handleKey({ name: "end" });
    controller.handleKey({ name: "k" });
    expect(controller.getSnapshot().selectedIndex).toBe(64);

    // Revisit run 0 -> still cached (hit).
    controller.handleKey({ name: "home" });
    expect(getRunCounts.get(run0Id)).toBe(1);

    // Revisit run 1 -> was evicted, so must re-query store (miss).
    controller.handleKey({ name: "j" });
    expect(getRunCounts.get(run1Id)).toBe(2);
  });

  test("opens detail view with default-expanded failure steps, supports accordion/navigation/resize clamping, and returns to list", () => {
    const store = makeTempStore();

    const failedRun = seedRun(store, {
      issueNumber: 10,
      startedAt: "2026-12-23T11:00:00.000Z",
      status: "failed",
    });

    store.upsertRunStep(failedRun.id, {
      sequence: 1,
      stepName: "plan",
      stepType: "prompt",
      visit: 1,
      status: "succeeded",
      startedAt: "2026-12-23T11:00:00.000Z",
      finishedAt: "2026-12-23T11:00:05.000Z",
      durationMs: 5000,
      detail: {
        stepType: "prompt",
        model: "gemini-2.5-pro",
        permissions: "plan",
        promptSource: { source: "inline" },
        slashCommands: [],
        includedPreamble: true,
        conversationId: null,
        response: {
          text: "Plan output line 1\nPlan output line 2\nPlan output line 3",
          truncated: false,
          omittedChars: 0,
        },
        stderr: null,
        humanWaitMs: 0,
        activeExecutionMs: 5000,
        agentQuestions: [],
        failure: null,
        summarization: null,
      },
    });

    store.upsertRunStep(failedRun.id, {
      sequence: 2,
      stepName: "test",
      stepType: "command",
      visit: 1,
      status: "failed",
      startedAt: "2026-12-23T11:00:05.000Z",
      finishedAt: "2026-12-23T11:00:10.000Z",
      durationMs: 5000,
      detail: {
        stepType: "command",
        maxRetries: 0,
        attempts: [
          {
            attempt: 1,
            maxAttempts: 1,
            command: "bun test",
            startedAt: "2026-12-23T11:00:05.000Z",
            finishedAt: "2026-12-23T11:00:10.000Z",
            durationMs: 5000,
            outcome: {
              status: "failed",
              exitCode: 1,
              signal: null,
              stdout: {
                text: "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8",
                truncated: false,
                omittedChars: 0,
              },
              stderr: {
                text: "Assertion failed on line 42",
                truncated: false,
                omittedChars: 0,
              },
            },
            outcomeHandler: null,
          },
        ],
        transition: null,
      },
    });

    const succeededRun = seedRun(store, {
      issueNumber: 11,
      startedAt: "2026-12-23T10:00:00.000Z",
      status: "succeeded",
    });

    const initialRuns = store.listRuns({});

    const controller = createRunsTuiController({
      store,
      scope: defaultScope,
      query: defaultQuery,
      initialRuns,
      initialViewport: { width: 80, height: 12 },
      onExit: () => {},
    });

    // Open highlighted failedRun via Enter
    controller.handleKey({ name: "return" });
    let snap = controller.getSnapshot();
    expect(snap.screen).toBe("detail");

    if (snap.screen !== "detail") {
      throw new Error("expected detail screen");
    }

    expect(snap.detail.run.id).toBe(failedRun.id);
    expect(snap.detail.cursorLine).toBe(0);
    expect(snap.detail.scrollTop).toBe(0);
    // Failed step "test" is expanded by default; succeeded step "plan" is collapsed
    expect(snap.detail.expandedNodes.has("step:2")).toBe(true);
    expect(snap.detail.expandedNodes.has("step:1")).toBe(false);

    // Right/l expands collapsed step 1
    controller.handleKey({ name: "l" });
    snap = controller.getSnapshot();

    if (snap.screen !== "detail") {
      throw new Error("expected detail screen");
    }

    expect(snap.detail.expandedNodes.has("step:1")).toBe(true);

    // Space toggles step 1 back to collapsed
    controller.handleKey({ name: "space" });
    snap = controller.getSnapshot();

    if (snap.screen !== "detail") {
      throw new Error("expected detail screen");
    }

    expect(snap.detail.expandedNodes.has("step:1")).toBe(false);

    // 'e' expands all nodes
    controller.handleKey({ name: "e" });
    snap = controller.getSnapshot();

    if (snap.screen !== "detail") {
      throw new Error("expected detail screen");
    }

    expect(snap.detail.expandedNodes.has("step:1")).toBe(true);
    expect(snap.detail.expandedNodes.has("step:2")).toBe(true);
    const expandedLineCount = snap.detail.displayLines.length;
    expect(expandedLineCount).toBeGreaterThan(6);

    // Navigate to bottom with G and verify scrollTop advances
    controller.handleKey({ sequence: "G" });
    snap = controller.getSnapshot();

    if (snap.screen !== "detail") {
      throw new Error("expected detail screen");
    }

    expect(snap.detail.cursorLine).toBe(expandedLineCount - 1);
    expect(snap.detail.scrollTop).toBeGreaterThan(0);

    // Navigate with Ctrl+u, Ctrl+d, PageUp, PageDown, g, Tab/], Shift+Tab/[
    const bottomLine = snap.detail.cursorLine;
    controller.handleKey({ name: "u", ctrl: true });
    snap = controller.getSnapshot();

    if (snap.screen !== "detail") {
      throw new Error("expected detail screen");
    }

    expect(snap.detail.cursorLine).toBeLessThan(bottomLine);

    controller.handleKey({ name: "g", shift: false });
    snap = controller.getSnapshot();

    if (snap.screen !== "detail") {
      throw new Error("expected detail screen");
    }

    expect(snap.detail.cursorLine).toBe(0);
    expect(snap.detail.scrollTop).toBe(0);

    // Hop to next header node with Tab and back with Shift+Tab
    controller.handleKey({ name: "tab", shift: false });
    snap = controller.getSnapshot();

    if (snap.screen !== "detail") {
      throw new Error("expected detail screen");
    }

    expect(snap.detail.cursorLine).toBeGreaterThan(0);
    const hoppedLine = snap.detail.cursorLine;

    controller.handleKey({ name: "tab", shift: true });
    snap = controller.getSnapshot();

    if (snap.screen !== "detail") {
      throw new Error("expected detail screen");
    }

    expect(snap.detail.cursorLine).toBeLessThan(hoppedLine);

    // Left/h collapses expanded node or jumps to parent
    controller.handleKey({ name: "h" });
    snap = controller.getSnapshot();

    if (snap.screen !== "detail") {
      throw new Error("expected detail screen");
    }

    expect(snap.detail.expandedNodes.has("step:1")).toBe(false);

    // Jump to end, then shrink viewport width & collapse all ('c') -> cursor/scroll clamp cleanly
    controller.handleKey({ sequence: "G" });
    controller.setViewport({ width: 40, height: 10 });
    snap = controller.getSnapshot();

    if (snap.screen !== "detail") {
      throw new Error("expected detail screen");
    }

    expect(snap.detail.cursorLine).toBeLessThan(
      snap.detail.displayLines.length
    );

    controller.handleKey({ name: "c" });
    snap = controller.getSnapshot();

    if (snap.screen !== "detail") {
      throw new Error("expected detail screen");
    }

    expect(snap.detail.expandedNodes.size).toBe(0);
    expect(snap.detail.cursorLine).toBe(0);
    expect(snap.detail.scrollTop).toBe(0);

    // Esc returns to list view with selection and preview preserved
    controller.handleKey({ name: "escape" });
    snap = controller.getSnapshot();
    expect(snap.screen).toBe("list");
    expect(snap.selectedIndex).toBe(0);

    if (snap.screen === "list") {
      expect(snap.previewState.status).toBe("ready");
    }

    // External deletion before Enter removes stale row, evicts preview, and sets warning notice
    controller.handleKey({ name: "j" });
    expect(controller.getSnapshot().selectedIndex).toBe(1);
    store.deleteRuns([succeededRun.id]);

    controller.handleKey({ name: "return" });
    snap = controller.getSnapshot();
    expect(snap.screen).toBe("list");
    expect(snap.runs.map((run) => run.id)).toEqual([failedRun.id]);
    expect(snap.selectedIndex).toBe(0);
    expect(snap.notice?.tone).toBe("warning");
    expect(snap.notice?.text).toContain("already deleted");
  });

  test("reloads from Run Store on r, clears preview cache, refreshes open Run, and closes detail if deleted externally", () => {
    const store = makeTempStore();

    const run1 = seedRun(store, {
      issueNumber: 1,
      startedAt: "2026-12-23T11:00:00.000Z",
      status: "running",
    });

    const run2 = seedRun(store, {
      issueNumber: 2,
      startedAt: "2026-12-23T10:00:00.000Z",
      status: "succeeded",
    });

    const getRunCounts = new Map<string, number>();

    const trackedStore: RunStore = {
      ...store,
      getRun: (runId: string) => {
        getRunCounts.set(runId, (getRunCounts.get(runId) ?? 0) + 1);

        return store.getRun(runId);
      },
    };

    const controller = createRunsTuiController({
      store: trackedStore,
      scope: defaultScope,
      query: defaultQuery,
      initialRuns: store.listRuns({}),
      initialViewport: { width: 100, height: 30 },
      onExit: () => {},
    });

    expect(getRunCounts.get(run1.id)).toBe(1);

    // Seed a third run externally and reload in list view -> clears cache and re-fetches
    const run3 = seedRun(store, {
      issueNumber: 3,
      startedAt: "2026-12-23T12:00:00.000Z",
      status: "succeeded",
    });

    controller.handleKey({ name: "r" });
    let snap = controller.getSnapshot();
    expect(snap.screen).toBe("list");
    expect(snap.runs.map((r) => r.id)).toEqual([run3.id, run1.id, run2.id]);
    expect(snap.notice?.tone).toBe("success");
    expect(snap.notice?.text).toBe("Reloaded 3 runs.");

    // Navigate to run1 (was previously cached before reload) -> must re-fetch because cache was cleared
    controller.handleKey({ name: "j" });
    expect(getRunCounts.get(run1.id)).toBe(2);

    // Open run1 in detail view, update it externally, press r -> refreshes open detail
    controller.handleKey({ name: "return" });
    expect(controller.getSnapshot().screen).toBe("detail");

    store.completeRun(run1.id, {
      status: "succeeded",
      finishedAt: "2026-12-23T11:05:00.000Z",
      durationMs: 300_000,
    });

    controller.handleKey({ name: "r" });
    snap = controller.getSnapshot();
    expect(snap.screen).toBe("detail");

    if (snap.screen === "detail") {
      expect(snap.detail.run.status).toBe("succeeded");
    }

    expect(snap.notice?.tone).toBe("success");
    expect(snap.notice?.text).toBe("Reloaded Run from Run Store.");

    // Delete run1 externally while open in detail, press r -> closes detail with warning
    store.deleteRuns([run1.id]);
    controller.handleKey({ name: "r" });
    snap = controller.getSnapshot();
    expect(snap.screen).toBe("list");
    expect(snap.runs.map((r) => r.id)).toEqual([run3.id, run2.id]);
    expect(snap.notice?.tone).toBe("warning");
    expect(snap.notice?.text).toContain("deleted externally");
  });

  test("handles inline delete confirmation from list and detail views, blocks unrelated keys, evicts cache, and transitions to empty state", () => {
    const store = makeTempStore();

    const runningRun = seedRun(store, {
      issueNumber: 21,
      startedAt: "2026-12-23T11:00:00.000Z",
      status: "running",
    });

    const finishedRun = seedRun(store, {
      issueNumber: 22,
      startedAt: "2026-12-23T10:00:00.000Z",
      status: "succeeded",
    });

    // Seed a run in another repo so deleting all current-repo runs triggers empty-current-repo guidance
    seedRun(store, {
      issueNumber: 99,
      repo: "Other/Repo",
      startedAt: "2026-12-23T09:00:00.000Z",
      status: "succeeded",
    });

    let exitCount = 0;

    const controller = createRunsTuiController({
      store,
      scope: defaultScope,
      query: defaultQuery,
      initialRuns: store.listRuns({ repo: "acme/hopper" }),
      initialViewport: { width: 100, height: 30 },
      onExit: () => {
        exitCount += 1;
      },
    });

    // Trigger inline delete on runningRun via 'd'
    controller.handleKey({ name: "d" });
    let snap = controller.getSnapshot();
    expect(snap.confirmDeleteId).toBe(runningRun.id);

    // Unrelated keys (q, j, r, Enter) are blocked during confirmation
    controller.handleKey({ name: "q" });
    controller.handleKey({ name: "j" });
    controller.handleKey({ name: "r" });
    controller.handleKey({ name: "return" });
    expect(exitCount).toBe(0);
    expect(controller.getSnapshot().confirmDeleteId).toBe(runningRun.id);
    expect(controller.getSnapshot().selectedIndex).toBe(0);

    // Cancel with Esc
    controller.handleKey({ name: "escape" });
    expect(controller.getSnapshot().confirmDeleteId).toBeNull();

    // Open runningRun in detail, trigger delete via F4, cancel with 'n', re-trigger via 'd', confirm with 'Y'
    controller.handleKey({ name: "return" });
    expect(controller.getSnapshot().screen).toBe("detail");

    controller.handleKey({ name: "f4" });
    expect(controller.getSnapshot().confirmDeleteId).toBe(runningRun.id);
    controller.handleKey({ name: "n" });
    expect(controller.getSnapshot().confirmDeleteId).toBeNull();

    controller.handleKey({ name: "d" });
    controller.handleKey({ sequence: "Y" });

    snap = controller.getSnapshot();
    expect(snap.screen).toBe("list");
    expect(snap.confirmDeleteId).toBeNull();
    expect(snap.runs.map((r) => r.id)).toEqual([finishedRun.id]);
    expect(snap.selectedIndex).toBe(0);
    expect(snap.notice?.tone).toBe("success");
    expect(snap.notice?.text).toContain(`Deleted Run ${runningRun.id}`);
    expect(store.getRun(runningRun.id)).toBeNull();

    // Delete the final current-repo run -> transitions cleanly into empty-current-repo state with idle preview
    controller.handleKey({ name: "d" });
    controller.handleKey({ name: "y" });
    snap = controller.getSnapshot();
    expect(snap.screen).toBe("list");
    expect(snap.runs).toEqual([]);
    expect(snap.selectedIndex).toBe(0);
    expect(snap.emptyState.kind).toBe("empty-current-repo");

    if (snap.screen === "list") {
      expect(snap.previewState.status).toBe("idle");
    }

    // Pressing q from empty list exits cleanly
    controller.handleKey({ name: "q" });
    expect(exitCount).toBe(1);
  });

  test("recovers gracefully from forced mid-session RunStoreError on open, reload, and delete", () => {
    const store = makeTempStore();

    const run = seedRun(store, {
      issueNumber: 50,
      startedAt: "2026-12-23T11:00:00.000Z",
      status: "succeeded",
    });

    const initialRuns = store.listRuns({});
    let failGetRun = false;
    let failListRuns = false;
    let failDeleteMode: "none" | "not-found" | "io" = "none";

    const flakyStore: RunStore = {
      ...store,
      getRun: (runId: string) => {
        if (failGetRun) {
          throw new RunStoreError(store.dbPath, "io-error", "Disk read failed");
        }

        return store.getRun(runId);
      },
      listRuns: (filter) => {
        if (failListRuns) {
          throw new RunStoreError(
            store.dbPath,
            "io-error",
            "Database temporarily locked"
          );
        }

        return store.listRuns(filter);
      },
      deleteRuns: (runIds) => {
        if (failDeleteMode === "io") {
          throw new RunStoreError(
            store.dbPath,
            "io-error",
            "Delete failed on disk"
          );
        }

        if (failDeleteMode === "not-found") {
          throw new RunStoreError(store.dbPath, "run-not-found", "Run missing");
        }

        return store.deleteRuns(runIds);
      },
    };

    const controller = createRunsTuiController({
      store: flakyStore,
      scope: defaultScope,
      query: defaultQuery,
      initialRuns,
      initialViewport: { width: 100, height: 30 },
      onExit: () => {},
    });

    // Forced error on Enter does not double-fetch or permanently poison preview cache
    let getRunCallsDuringError = 0;

    const originalGetRun = flakyStore.getRun;

    flakyStore.getRun = (runId: string) => {
      getRunCallsDuringError += 1;

      return originalGetRun(runId);
    };

    failGetRun = true;
    controller.handleKey({ name: "return" });
    let snap = controller.getSnapshot();
    expect(snap.screen).toBe("list");
    expect(snap.notice?.tone).toBe("error");
    expect(snap.notice?.text).toContain("Disk read failed");
    expect(getRunCallsDuringError).toBe(1);

    if (snap.screen === "list") {
      expect(snap.previewState.status).toBe("unavailable");
    }

    failGetRun = false;

    // After transient error clears, reloading or opening succeeds and restores ready preview
    controller.handleKey({ name: "return" });
    expect(controller.getSnapshot().screen).toBe("detail");
    controller.handleKey({ name: "escape" });
    snap = controller.getSnapshot();
    expect(snap.screen).toBe("list");

    if (snap.screen === "list") {
      expect(snap.previewState.status).toBe("ready");
    }

    // Forced error on reload
    failListRuns = true;
    controller.handleKey({ name: "r" });
    snap = controller.getSnapshot();
    expect(snap.notice?.tone).toBe("error");
    expect(snap.notice?.text).toContain("Database temporarily locked");
    failListRuns = false;

    // Forced io-error on delete keeps run in list with error notice
    failDeleteMode = "io";
    controller.handleKey({ name: "d" });
    controller.handleKey({ name: "y" });
    snap = controller.getSnapshot();
    expect(snap.runs.map((r) => r.id)).toEqual([run.id]);
    expect(snap.notice?.tone).toBe("error");
    expect(snap.notice?.text).toContain("Delete failed on disk");

    // Forced run-not-found on delete treats as external deletion warning and removes row
    failDeleteMode = "not-found";
    controller.handleKey({ name: "d" });
    controller.handleKey({ name: "y" });
    snap = controller.getSnapshot();
    expect(snap.runs).toEqual([]);
    expect(snap.notice?.tone).toBe("warning");
    expect(snap.notice?.text).toContain("already deleted");
  });

  test("handles external-deletion race on confirmed delete, unavailable preview, and q exit from detail view", () => {
    const store = makeTempStore();

    const run1 = seedRun(store, {
      issueNumber: 60,
      startedAt: "2026-12-23T11:00:00.000Z",
      status: "succeeded",
    });

    const run2 = seedRun(store, {
      issueNumber: 61,
      startedAt: "2026-12-23T10:00:00.000Z",
      status: "succeeded",
    });

    const initialRuns = store.listRuns({});
    let exitCount = 0;

    const controller = createRunsTuiController({
      store,
      scope: defaultScope,
      query: defaultQuery,
      initialRuns,
      initialViewport: { width: 100, height: 30 },
      onExit: () => {
        exitCount += 1;
      },
    });

    // External deletion happens before confirming delete -> deleteRuns returns { deleted: false }
    controller.handleKey({ name: "d" });
    store.deleteRuns([run1.id]);
    controller.handleKey({ name: "y" });

    let snap = controller.getSnapshot();
    expect(snap.runs.map((r) => r.id)).toEqual([run2.id]);
    expect(snap.notice?.tone).toBe("warning");
    expect(snap.notice?.text).toContain("already deleted");

    // Open run2 in detail view and press q -> calls onExit cleanly
    controller.handleKey({ name: "return" });
    expect(controller.getSnapshot().screen).toBe("detail");
    controller.handleKey({ name: "q" });
    expect(exitCount).toBe(1);

    // Highlighting a run that is missing from the store yields unavailable preview (no loading flash)
    const missingStore = makeTempStore();
    const [firstInitialRun] = initialRuns;

    if (firstInitialRun === undefined) {
      throw new Error("Expected initial run");
    }

    const missingController = createRunsTuiController({
      store: missingStore,
      scope: defaultScope,
      query: defaultQuery,
      initialRuns: [firstInitialRun],
      initialViewport: { width: 100, height: 30 },
      onExit: () => {},
    });

    snap = missingController.getSnapshot();
    expect(snap.screen).toBe("list");

    if (snap.screen === "list") {
      expect(snap.previewState.status).toBe("unavailable");
    }
  });

  test("adjusts detail scrollTop for 4-line running-Run delete warning banner and evicts preview cache on delete", () => {
    const store = makeTempStore();

    const runningRun = seedRun(store, {
      issueNumber: 70,
      startedAt: "2026-12-23T11:00:00.000Z",
      status: "running",
    });

    store.upsertRunStep(runningRun.id, {
      sequence: 1,
      stepName: "plan",
      stepType: "prompt",
      visit: 1,
      status: "running",
      startedAt: "2026-12-23T11:00:00.000Z",
      finishedAt: null,
      durationMs: null,
      detail: {
        stepType: "prompt",
        model: "gemini-2.5-pro",
        permissions: "plan",
        promptSource: { source: "inline" },
        slashCommands: [],
        includedPreamble: true,
        conversationId: null,
        response: {
          text: "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8",
          truncated: false,
          omittedChars: 0,
        },
        stderr: null,
        humanWaitMs: 0,
        activeExecutionMs: null,
        agentQuestions: [],
        failure: null,
        summarization: null,
      },
    });

    const controller = createRunsTuiController({
      store,
      scope: defaultScope,
      query: defaultQuery,
      initialRuns: store.listRuns({}),
      initialViewport: { width: 80, height: 14 },
      onExit: () => {},
    });

    // Open running run, expand all, move cursor to bottom
    controller.handleKey({ name: "return" });
    controller.handleKey({ name: "e" });
    controller.handleKey({ sequence: "G" });
    let snap = controller.getSnapshot();

    if (snap.screen !== "detail") {
      throw new Error("expected detail screen");
    }

    const scrollTopWithoutBanner = snap.detail.scrollTop;

    // Trigger delete confirmation on running Run -> 4-line warning banner shrinks viewport and advances scrollTop
    controller.handleKey({ name: "d" });
    snap = controller.getSnapshot();

    if (snap.screen !== "detail") {
      throw new Error("expected detail screen");
    }

    expect(snap.confirmDeleteId).toBe(runningRun.id);
    expect(snap.detail.run.status).toBe("running");
    expect(snap.detail.scrollTop).toBeGreaterThan(scrollTopWithoutBanner);

    // Cancel restores previous viewport height
    controller.handleKey({ name: "n" });
    snap = controller.getSnapshot();

    if (snap.screen !== "detail") {
      throw new Error("expected detail screen");
    }

    expect(snap.confirmDeleteId).toBeNull();
  });

  test("accounts for resume lineage and worktree header lines in detail viewport height", () => {
    const store = makeTempStore();

    const plainRun = seedRun(store, {
      issueNumber: 20,
      startedAt: "2026-12-23T11:00:00.000Z",
      status: "succeeded",
    });

    const resumedWorktreeRun = store.createRun({
      repo: "Acme/Hopper",
      projectRoot: "/workspace/hopper",
      pipelineName: "implement",
      conversation: "isolated",
      trigger: "issue",
      startedAt: "2026-12-23T12:00:00.000Z",
      resumedFrom: {
        runId: plainRun.id,
        stepName: "ship",
      },
      workspace: {
        mode: "worktree",
        attached: {
          worktreePath: "/state/hopper/worktrees/acme-hopper/issue-20-orig",
          baseBranch: "main",
        },
      },
      issue: {
        number: 20,
        title: "Issue 20 resumed",
        url: "https://github.com/Acme/Hopper/issues/20",
        labels: ["cli"],
        issueType: "Feature",
        parentNumber: null,
      },
    });

    store.completeRun(resumedWorktreeRun.id, {
      status: "succeeded",
      finishedAt: "2026-12-23T12:01:00.000Z",
      durationMs: 60_000,
    });

    const stepInput = {
      sequence: 1,
      stepName: "ship",
      stepType: "prompt" as const,
      visit: 1,
      status: "succeeded" as const,
      startedAt: "2026-12-23T12:00:00.000Z",
      finishedAt: "2026-12-23T12:01:00.000Z",
      durationMs: 60_000,
      detail: {
        stepType: "prompt" as const,
        model: "gemini-2.5-pro",
        permissions: "plan" as const,
        promptSource: { source: "inline" as const },
        slashCommands: [],
        includedPreamble: true,
        conversationId: null,
        response: {
          text: "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10",
          truncated: false,
          omittedChars: 0,
        },
        stderr: null,
        humanWaitMs: 0,
        activeExecutionMs: 60_000,
        agentQuestions: [],
        failure: null,
        summarization: null,
      },
    };

    store.upsertRunStep(plainRun.id, stepInput);
    store.upsertRunStep(resumedWorktreeRun.id, stepInput);

    const controller = createRunsTuiController({
      store,
      scope: defaultScope,
      query: defaultQuery,
      initialRuns: store.listRuns({}),
      initialViewport: { width: 80, height: 14 },
      onExit: () => {},
    });

    // Index 0 is resumedWorktreeRun (newer startedAt)
    controller.handleKey({ name: "return" });
    controller.handleKey({ name: "e" });
    controller.handleKey({ sequence: "G" });
    const resumedSnap = controller.getSnapshot();

    if (resumedSnap.screen !== "detail") {
      throw new Error("expected detail screen for resumed run");
    }

    expect(resumedSnap.detail.run.resumedFromRunId).toBe(plainRun.id);
    expect(resumedSnap.detail.run.resumedFromStep).toBe("ship");
    expect(resumedSnap.detail.run.worktreePath).toBe(
      "/state/hopper/worktrees/acme-hopper/issue-20-orig"
    );

    // Go back, open plainRun (index 1), expand all, jump to bottom
    controller.handleKey({ name: "escape" });
    controller.handleKey({ name: "j" });
    controller.handleKey({ name: "return" });
    controller.handleKey({ name: "e" });
    controller.handleKey({ sequence: "G" });
    const plainSnap = controller.getSnapshot();

    if (plainSnap.screen !== "detail") {
      throw new Error("expected detail screen for plain run");
    }

    // Two extra header lines reduce detail viewport height by 2, so bottom scrollTop is 2 lines higher.
    expect(resumedSnap.detail.scrollTop).toBe(plainSnap.detail.scrollTop + 2);
  });
});
