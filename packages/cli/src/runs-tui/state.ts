import {
  hasActiveRunsFilters,
  resolveRunsEmptyState,
  RunStoreError,
} from "@hopper/core";
import type {
  ParsedRunsListQuery,
  ResolvedRunsScope,
  RunHeader,
  RunsEmptyState,
  RunStore,
  RunWithSteps,
} from "@hopper/core";

import { formatRunDuration, statusGlyph } from "./layout.ts";

export type NoticeTone = "success" | "warning" | "error";

export interface TuiNotice {
  text: string;
  tone: NoticeTone;
}

export type PreviewState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; run: RunWithSteps }
  | { status: "unavailable" };

export interface InlineDeleteInput {
  store: RunStore;
  runs: readonly RunHeader[];
  selectedIndex: number;
  openedRunId: string | null;
  targetRunId: string;
}

export interface InlineDeleteResult {
  runs: RunHeader[];
  selectedIndex: number;
  openedRunId: string | null;
  notice: string;
  noticeTone: NoticeTone;
}

export interface LoadRunForDetailInput {
  store: RunStore;
  runs: readonly RunHeader[];
  selectedIndex: number;
  runId: string;
}

export type LoadRunForDetailResult =
  | { ok: true; run: RunWithSteps }
  | {
      ok: false;
      runs: RunHeader[];
      selectedIndex: number;
      notice: string;
      noticeTone: NoticeTone;
    };

export interface ComputeListWindowInput {
  totalRuns: number;
  selectedIndex: number;
  terminalHeight: number;
  scopeBarLines: number;
  drawerLines: number;
  footerLines: number;
}

export interface ListWindow {
  visibleCapacity: number;
  windowStart: number;
}

// Top border + bottom border + header row
const TABLE_CHROME_LINES = 3;

const recoverSelectedIndex = (
  previousIndex: number,
  nextLength: number
): number => {
  if (nextLength <= 0) {
    return 0;
  }

  return Math.max(0, Math.min(previousIndex, nextLength - 1));
};

const removeRunById = (
  runs: readonly RunHeader[],
  targetRunId: string
): RunHeader[] => runs.filter((run) => run.id !== targetRunId);

const buildExternalDeletionResult = (
  runs: readonly RunHeader[],
  selectedIndex: number,
  openedRunId: string | null,
  targetRunId: string
): InlineDeleteResult => {
  const nextRuns = removeRunById(runs, targetRunId);

  return {
    runs: nextRuns,
    selectedIndex: recoverSelectedIndex(selectedIndex, nextRuns.length),
    openedRunId: openedRunId === targetRunId ? null : openedRunId,
    notice: `Run ${targetRunId} was already deleted externally.`,
    noticeTone: "warning",
  };
};

export const executeInlineDelete = (
  input: InlineDeleteInput
): InlineDeleteResult => {
  const { store, runs, selectedIndex, openedRunId, targetRunId } = input;

  try {
    const deleteResult = store.deleteRuns([targetRunId]);

    if (!deleteResult.deleted) {
      return buildExternalDeletionResult(
        runs,
        selectedIndex,
        openedRunId,
        targetRunId
      );
    }

    const nextRuns = removeRunById(runs, targetRunId);

    const nextSelectedIndex = recoverSelectedIndex(
      selectedIndex,
      nextRuns.length
    );

    const nextOpenedRunId = openedRunId === targetRunId ? null : openedRunId;

    return {
      runs: nextRuns,
      selectedIndex: nextSelectedIndex,
      openedRunId: nextOpenedRunId,
      notice: `Deleted Run ${targetRunId}.`,
      noticeTone: "success",
    };
  } catch (error) {
    if (error instanceof RunStoreError && error.reason === "run-not-found") {
      return buildExternalDeletionResult(
        runs,
        selectedIndex,
        openedRunId,
        targetRunId
      );
    }

    const message =
      error instanceof Error ? error.message : "Failed to delete Run.";

    return {
      runs: [...runs],
      selectedIndex,
      openedRunId,
      notice: message,
      noticeTone: "error",
    };
  }
};

export const resolveStoreEmptyState = (
  store: RunStore,
  scope: ResolvedRunsScope,
  query: ParsedRunsListQuery
): RunsEmptyState => {
  let storeHasAnyRuns = false;

  if (!hasActiveRunsFilters(query) && scope.mode === "current-repo") {
    try {
      storeHasAnyRuns = store.listRuns({ limit: 1 }).length > 0;
    } catch {
      storeHasAnyRuns = false;
    }
  }

  return resolveRunsEmptyState({ scope, query, storeHasAnyRuns });
};

export const loadRunForDetail = (
  input: LoadRunForDetailInput
): LoadRunForDetailResult => {
  const { store, runs, selectedIndex, runId } = input;

  try {
    const run = store.getRun(runId);

    if (run !== null) {
      return { ok: true, run };
    }

    const nextRuns = removeRunById(runs, runId);

    return {
      ok: false,
      runs: nextRuns,
      selectedIndex: recoverSelectedIndex(selectedIndex, nextRuns.length),
      notice: `Run ${runId} was already deleted externally.`,
      noticeTone: "warning",
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Failed to load Run details.";

    return {
      ok: false,
      runs: [...runs],
      selectedIndex,
      notice: message,
      noticeTone: "error",
    };
  }
};

export const computeListWindow = (
  input: ComputeListWindowInput
): ListWindow => {
  const {
    totalRuns,
    selectedIndex,
    terminalHeight,
    scopeBarLines,
    drawerLines,
    footerLines,
  } = input;

  const occupiedLines =
    scopeBarLines + drawerLines + footerLines + TABLE_CHROME_LINES;

  const visibleCapacity = Math.max(1, terminalHeight - occupiedLines);

  if (totalRuns <= visibleCapacity) {
    return { visibleCapacity, windowStart: 0 };
  }

  const maxStart = Math.max(0, totalRuns - visibleCapacity);
  const centeredStart = selectedIndex - Math.floor(visibleCapacity / 2);
  const windowStart = Math.max(0, Math.min(centeredStart, maxStart));

  return { visibleCapacity, windowStart };
};

export const formatPreviewMetadataLine = (run: RunHeader): string => {
  const parts = [
    run.id,
    `conv=${run.conversation}`,
    `labels=${run.issue.labels.length > 0 ? run.issue.labels.join(", ") : "none"}`,
  ];

  if (run.issue.issueType !== null) {
    parts.push(`type=${run.issue.issueType}`);
  }

  if (run.issue.parentNumber !== null) {
    parts.push(`parent=#${run.issue.parentNumber}`);
  }

  if (run.flowId !== null) {
    parts.push(`flow=${run.flowId}`);
  }

  if (run.humanWaitMs > 0) {
    parts.push(`wait=${formatRunDuration(run.humanWaitMs)}`);
  }

  return parts.join(" · ");
};

export const formatPipelineStepStrip = (run: RunWithSteps): string => {
  if (run.steps.length === 0) {
    return "(no steps recorded)";
  }

  const segments: string[] = [];

  for (const step of run.steps) {
    const visitTag = step.visit > 1 ? ` (#${step.visit})` : "";
    segments.push(`${statusGlyph(step.status)} ${step.stepName}${visitTag}`);
  }

  return segments.join(" → ");
};
