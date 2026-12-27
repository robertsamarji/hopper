import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createRunStore } from "./run-store.ts";
import {
  buildListRunsFilter,
  hasActiveRunsFilters,
  parseRunsListFlags,
  pickRunsListFlags,
  resolveRunsEmptyState,
  resolveRunsEmptyStateFromStore,
  resolveRunsScope,
} from "./runs-query.ts";

describe("parseRunsListFlags", () => {
  test("parses empty flags into default scope with no filters or limit", () => {
    const result = parseRunsListFlags({});

    expect(result).toEqual({
      ok: true,
      query: {
        scope: { mode: "default" },
        status: null,
        issueNumber: null,
        pipelineName: null,
        flowId: null,
        trigger: null,
        limit: null,
      },
    });
  });

  test("parses --all scope", () => {
    const result = parseRunsListFlags({ all: true });

    expect(result).toEqual({
      ok: true,
      query: {
        scope: { mode: "all" },
        status: null,
        issueNumber: null,
        pipelineName: null,
        flowId: null,
        trigger: null,
        limit: null,
      },
    });
  });

  test("parses --repo preserving display casing and lowercasing repoKey", () => {
    const result = parseRunsListFlags({ repo: "  Acme/Hopper-App  " });

    expect(result).toEqual({
      ok: true,
      query: {
        scope: {
          mode: "repo",
          repo: "Acme/Hopper-App",
          repoKey: "acme/hopper-app",
        },
        status: null,
        issueNumber: null,
        pipelineName: null,
        flowId: null,
        trigger: null,
        limit: null,
      },
    });
  });

  test("rejects --all combined with --repo", () => {
    const result = parseRunsListFlags({ all: true, repo: "acme/hopper" });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.message).toContain("--all");
      expect(result.message).toContain("--repo");
    }
  });

  test("rejects malformed --repo values", () => {
    for (const badRepo of [
      "",
      "   ",
      "acme",
      "acme/",
      "/hopper",
      "acme/hopper/extra",
      "acme/hop per",
    ]) {
      const result = parseRunsListFlags({ repo: badRepo });
      expect(result.ok).toBe(false);
    }
  });

  test("parses --status, --issue (n and #n), --pipeline, --flow, --trigger, and --limit", () => {
    const result = parseRunsListFlags({
      status: "failed",
      issue: "#42",
      pipeline: " implement ",
      flow: "  flow-20261224-100000-abc123  ",
      trigger: "flow",
      limit: "25",
    });

    expect(result).toEqual({
      ok: true,
      query: {
        scope: { mode: "default" },
        status: "failed",
        issueNumber: 42,
        pipelineName: "implement",
        flowId: "flow-20261224-100000-abc123",
        trigger: "flow",
        limit: 25,
      },
    });
  });

  test("accepts bare numeric --issue and numeric --limit", () => {
    const result = parseRunsListFlags({
      issue: "7",
      limit: 5,
    });

    expect(result).toEqual({
      ok: true,
      query: {
        scope: { mode: "default" },
        status: null,
        issueNumber: 7,
        pipelineName: null,
        flowId: null,
        trigger: null,
        limit: 5,
      },
    });
  });

  test("validates --flow and --trigger with exact error contracts and rejects --flow + --trigger issue", () => {
    expect(parseRunsListFlags({ flow: "" })).toEqual({
      ok: false,
      message: "Invalid --flow value: flow ID must not be empty.",
    });
    expect(parseRunsListFlags({ flow: "   " })).toEqual({
      ok: false,
      message: "Invalid --flow value: flow ID must not be empty.",
    });
    expect(parseRunsListFlags({ trigger: "manual" })).toEqual({
      ok: false,
      message:
        'Invalid --trigger value "manual". Expected one of: issue, flow.',
    });
    expect(parseRunsListFlags({ trigger: " issue " })).toEqual({
      ok: true,
      query: {
        scope: { mode: "default" },
        status: null,
        issueNumber: null,
        pipelineName: null,
        flowId: null,
        trigger: "issue",
        limit: null,
      },
    });

    const contradictory = parseRunsListFlags({
      flow: "flow-20261224-100000-abc123",
      trigger: "issue",
    });

    expect(contradictory.ok).toBe(false);

    if (!contradictory.ok) {
      expect(contradictory.message).toContain("--flow");
      expect(contradictory.message).toContain("--trigger issue");
    }
  });

  test("rejects invalid --status, --issue, --pipeline, and --limit", () => {
    expect(parseRunsListFlags({ status: "pending" }).ok).toBe(false);
    expect(parseRunsListFlags({ issue: "0" }).ok).toBe(false);
    expect(parseRunsListFlags({ issue: "-3" }).ok).toBe(false);
    expect(parseRunsListFlags({ issue: "#abc" }).ok).toBe(false);
    expect(parseRunsListFlags({ issue: "42px" }).ok).toBe(false);
    expect(parseRunsListFlags({ pipeline: "   " }).ok).toBe(false);
    expect(parseRunsListFlags({ limit: 0 }).ok).toBe(false);
    expect(parseRunsListFlags({ limit: -1 }).ok).toBe(false);
    expect(parseRunsListFlags({ limit: 2.5 }).ok).toBe(false);
    expect(parseRunsListFlags({ limit: "abc" }).ok).toBe(false);
  });
});

describe("resolveRunsScope", () => {
  test("defaults to current GitHub origin repo when inside a GitHub repo", async () => {
    const scope = await resolveRunsScope(
      { mode: "default" },
      {
        cwd: "/repo",
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "Acme", repo: "Hopper" }),
      }
    );

    expect(scope).toEqual({
      mode: "current-repo",
      repo: "Acme/Hopper",
      repoKey: "acme/hopper",
    });
  });

  test("falls back to all repos with a clear notice when outside a GitHub repo", async () => {
    const scope = await resolveRunsScope(
      { mode: "default" },
      {
        cwd: "/tmp/no-repo",
        detectOriginRepo: async () => await Promise.resolve(null),
      }
    );

    expect(scope.mode).toBe("all-fallback");

    if (scope.mode === "all-fallback") {
      expect(scope.fallbackNotice).toContain("all repositories");
    }
  });

  test("skips origin detection for explicit --all and --repo scopes", async () => {
    let called = false;

    const detectOriginRepo = async () => {
      called = true;

      return await Promise.resolve({ owner: "Acme", repo: "Hopper" });
    };

    const allScope = await resolveRunsScope(
      { mode: "all" },
      { cwd: "/repo", detectOriginRepo }
    );

    const repoScope = await resolveRunsScope(
      { mode: "repo", repo: "Org/Other", repoKey: "org/other" },
      { cwd: "/repo", detectOriginRepo }
    );

    expect(called).toBe(false);
    expect(allScope).toEqual({ mode: "all" });
    expect(repoScope).toEqual({
      mode: "repo",
      repo: "Org/Other",
      repoKey: "org/other",
    });
  });
});

describe("resolveRunsEmptyState", () => {
  test("returns filtered empty state when status, issue, pipeline, or explicit repo filter is active", () => {
    const empty = resolveRunsEmptyState({
      scope: {
        mode: "current-repo",
        repo: "Acme/Hopper",
        repoKey: "acme/hopper",
      },
      query: {
        scope: { mode: "default" },
        status: "failed",
        issueNumber: null,
        pipelineName: null,
        flowId: null,
        trigger: null,
        limit: null,
      },
      storeHasAnyRuns: true,
    });

    expect(empty).toEqual({
      kind: "filtered-empty",
      lines: ["No runs match the active filters."],
    });
  });

  test("counts flowId and trigger as active filters in hasActiveRunsFilters and buildListRunsFilter", () => {
    const flowQuery = {
      scope: { mode: "default" as const },
      status: null,
      issueNumber: null,
      pipelineName: null,
      flowId: "flow-20261224-100000-abc123",
      trigger: null,
      limit: null,
    };

    const triggerQuery = {
      scope: { mode: "default" as const },
      status: null,
      issueNumber: null,
      pipelineName: null,
      flowId: null,
      trigger: "flow" as const,
      limit: null,
    };

    expect(hasActiveRunsFilters(flowQuery)).toBe(true);
    expect(hasActiveRunsFilters(triggerQuery)).toBe(true);

    expect(
      buildListRunsFilter(
        { mode: "current-repo", repo: "Acme/Hopper", repoKey: "acme/hopper" },
        { ...flowQuery, trigger: "flow" }
      )
    ).toEqual({
      repo: "acme/hopper",
      flowId: "flow-20261224-100000-abc123",
      trigger: "flow",
    });

    expect(
      resolveRunsEmptyState({
        scope: {
          mode: "current-repo",
          repo: "Acme/Hopper",
          repoKey: "acme/hopper",
        },
        query: flowQuery,
        storeHasAnyRuns: true,
      })
    ).toEqual({
      kind: "filtered-empty",
      lines: ["No runs match the active filters."],
    });
  });

  test("pickRunsListFlags extracts only the supported list flags", () => {
    const picked = pickRunsListFlags({
      all: true,
      repo: "Acme/Hopper",
      status: "failed",
      issue: "42",
      pipeline: "implement",
      flow: "flow-1",
      trigger: "flow",
      limit: "10",
    });

    expect(picked).toEqual({
      all: true,
      repo: "Acme/Hopper",
      status: "failed",
      issue: "42",
      pipeline: "implement",
      flow: "flow-1",
      trigger: "flow",
      limit: "10",
    });
  });

  test("returns current-repo empty state with --all hint when other repos have runs", () => {
    const empty = resolveRunsEmptyState({
      scope: {
        mode: "current-repo",
        repo: "Acme/Hopper",
        repoKey: "acme/hopper",
      },
      query: {
        scope: { mode: "default" },
        status: null,
        issueNumber: null,
        pipelineName: null,
        flowId: null,
        trigger: null,
        limit: null,
      },
      storeHasAnyRuns: true,
    });

    expect(empty.kind).toBe("empty-current-repo");
    expect(empty.lines[0]).toBe("No runs recorded for Acme/Hopper.");
    expect(empty.lines.join("\n")).toContain("--all");
  });

  test("returns empty-store state when the Run Store has no runs at all", () => {
    const empty = resolveRunsEmptyState({
      scope: {
        mode: "current-repo",
        repo: "Acme/Hopper",
        repoKey: "acme/hopper",
      },
      query: {
        scope: { mode: "default" },
        status: null,
        issueNumber: null,
        pipelineName: null,
        flowId: null,
        trigger: null,
        limit: null,
      },
      storeHasAnyRuns: false,
    });

    expect(empty).toEqual({
      kind: "empty-store",
      lines: ["No runs recorded yet."],
    });
  });
});

describe("resolveRunsEmptyStateFromStore", () => {
  test("queries store only when unfiltered in current-repo scope and handles read errors safely", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hopper-runs-query-test-"));

    try {
      const dbPath = path.join(dir, "runs.db");
      const store = createRunStore({ dbPath });

      try {
        store.createRun({
          repo: "Other/Repo",
          projectRoot: "/workspace/other",
          pipelineName: "implement",
          conversation: "isolated",
          trigger: "issue",
          startedAt: "2026-12-23T10:00:00.000Z",
          issue: {
            number: 1,
            title: "Other repo run",
            url: "https://github.com/Other/Repo/issues/1",
            labels: [],
            issueType: null,
            parentNumber: null,
          },
        });

        const unfilteredQuery = {
          scope: { mode: "default" as const },
          status: null,
          issueNumber: null,
          pipelineName: null,
          flowId: null,
          trigger: null,
          limit: null,
        };

        const currentRepoEmpty = resolveRunsEmptyStateFromStore(
          store,
          {
            mode: "current-repo",
            repo: "Acme/Hopper",
            repoKey: "acme/hopper",
          },
          unfilteredQuery
        );

        expect(currentRepoEmpty.kind).toBe("empty-current-repo");
        expect(currentRepoEmpty.lines[0]).toBe(
          "No runs recorded for Acme/Hopper."
        );
      } finally {
        store.close();
      }

      let listCalls = 0;

      const spyStore = {
        listRuns: () => {
          listCalls += 1;

          return [];
        },
      };

      const filteredEmpty = resolveRunsEmptyStateFromStore(
        spyStore,
        {
          mode: "current-repo",
          repo: "Acme/Hopper",
          repoKey: "acme/hopper",
        },
        {
          scope: { mode: "default" },
          status: "failed",
          issueNumber: null,
          pipelineName: null,
          flowId: null,
          trigger: null,
          limit: null,
        }
      );

      expect(filteredEmpty.kind).toBe("filtered-empty");
      expect(listCalls).toBe(0);

      const allScopeEmpty = resolveRunsEmptyStateFromStore(
        spyStore,
        { mode: "all" },
        {
          scope: { mode: "all" },
          status: null,
          issueNumber: null,
          pipelineName: null,
          flowId: null,
          trigger: null,
          limit: null,
        }
      );

      expect(allScopeEmpty.kind).toBe("empty-store");
      expect(listCalls).toBe(0);

      const throwingStore = {
        listRuns: () => {
          throw new Error("corrupt");
        },
      };

      const recovered = resolveRunsEmptyStateFromStore(
        throwingStore,
        {
          mode: "current-repo",
          repo: "Acme/Hopper",
          repoKey: "acme/hopper",
        },
        {
          scope: { mode: "default" },
          status: null,
          issueNumber: null,
          pipelineName: null,
          flowId: null,
          trigger: null,
          limit: null,
        }
      );

      expect(recovered).toEqual({
        kind: "empty-store",
        lines: ["No runs recorded yet."],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
