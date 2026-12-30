import {
  buildListRunsFilter,
  resolveRunsEmptyState,
  resolveRunsEmptyStateFromStore,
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

import {
  buildAccordionRows,
  buildAllExpandedNodes,
  buildDefaultExpandedNodes,
  buildDetailDisplayLines,
  collapseOrJumpToParent,
  computeDetailScrollTop,
  expandNodeWithAutoChild,
  hopDetailNodeCursor,
  moveDetailLineCursor,
} from "./accordion.ts";
import type { AccordionRow, DetailDisplayLine } from "./accordion.ts";
import { formatDetailHeaderContextLines } from "./layout.ts";

const LIST_PAGE_STEP = 8;
const PREVIEW_CACHE_CAPACITY = 64;
const MIN_DETAIL_CONTENT_WIDTH = 24;
const DETAIL_HORIZONTAL_PADDING = 4;
const DETAIL_HEADER_HEIGHT = 4;
const DETAIL_DELETE_BANNER_HEIGHT = 3;
const DETAIL_RUNNING_DELETE_BANNER_HEIGHT = 4;
const DETAIL_FOOTER_HEIGHT = 1;
const MIN_DETAIL_VIEWPORT_HEIGHT = 3;

export type NoticeTone = "success" | "warning" | "error";

export interface TuiNotice {
  text: string;
  tone: NoticeTone;
}

export type PreviewState =
  | { status: "idle" }
  | { status: "ready"; run: RunWithSteps }
  | { status: "unavailable" };

export interface RunsTuiKeyInput {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  shift?: boolean;
}

export interface RunsTuiViewport {
  width: number;
  height: number;
}

interface RunsTuiSnapshotBase {
  runs: readonly RunHeader[];
  selectedIndex: number;
  scope: ResolvedRunsScope;
  query: ParsedRunsListQuery;
  emptyState: RunsEmptyState;
  confirmDeleteId: string | null;
  notice: TuiNotice | null;
  viewport: RunsTuiViewport;
}

export interface RunsTuiListSnapshot extends RunsTuiSnapshotBase {
  screen: "list";
  previewState: PreviewState;
}

export interface RunsTuiDetailState {
  run: RunWithSteps;
  expandedNodes: ReadonlySet<string>;
  rows: readonly AccordionRow[];
  displayLines: readonly DetailDisplayLine[];
  cursorLine: number;
  scrollTop: number;
}

export interface RunsTuiDetailSnapshot extends RunsTuiSnapshotBase {
  screen: "detail";
  detail: RunsTuiDetailState;
}

export type RunsTuiSnapshot = RunsTuiListSnapshot | RunsTuiDetailSnapshot;

export interface CreateRunsTuiControllerInput {
  store: RunStore;
  scope: ResolvedRunsScope;
  query: ParsedRunsListQuery;
  initialRuns: readonly RunHeader[];
  initialViewport: RunsTuiViewport;
  onExit: () => void;
}

export interface RunsTuiController {
  getSnapshot: () => RunsTuiSnapshot;
  subscribe: (listener: () => void) => () => void;
  handleKey: (key: RunsTuiKeyInput) => void;
  setViewport: (viewport: RunsTuiViewport) => void;
}

interface PreviewCache {
  get: (runId: string) => RunWithSteps | null;
  set: (runId: string, value: RunWithSteps) => void;
  delete: (runId: string) => void;
  clear: () => void;
}

const createPreviewCache = (capacity: number): PreviewCache => {
  const entries = new Map<string, RunWithSteps>();

  return {
    get: (runId) => {
      const value = entries.get(runId);

      if (value === undefined) {
        return null;
      }

      entries.delete(runId);
      entries.set(runId, value);

      return value;
    },
    set: (runId, value) => {
      if (entries.has(runId)) {
        entries.delete(runId);
      }

      entries.set(runId, value);

      while (entries.size > capacity) {
        const oldestKey = entries.keys().next().value;

        if (oldestKey === undefined) {
          break;
        }

        entries.delete(oldestKey);
      }
    },
    delete: (runId) => {
      entries.delete(runId);
    },
    clear: () => {
      entries.clear();
    },
  };
};

const isEnterKey = (key: RunsTuiKeyInput): boolean =>
  key.name === "return" || key.sequence === "\r" || key.sequence === "\n";

const isSpaceKey = (key: RunsTuiKeyInput): boolean =>
  key.name === "space" || key.sequence === " ";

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

const computeEmptyState = (
  store: RunStore,
  scope: ResolvedRunsScope,
  query: ParsedRunsListQuery,
  runCount: number
): RunsEmptyState => {
  if (runCount > 0) {
    return resolveRunsEmptyState({ scope, query, storeHasAnyRuns: true });
  }

  return resolveRunsEmptyStateFromStore(store, scope, query);
};

const computeDetailDeleteBannerHeight = (
  run: RunWithSteps,
  confirmDeleteId: string | null
): number => {
  if (confirmDeleteId !== run.id) {
    return 0;
  }

  return run.status === "running"
    ? DETAIL_RUNNING_DELETE_BANNER_HEIGHT
    : DETAIL_DELETE_BANNER_HEIGHT;
};

const computeDetailViewportHeight = (
  run: RunWithSteps,
  confirmDeleteId: string | null,
  viewportHeight: number
): number => {
  const contextLineCount = formatDetailHeaderContextLines(run).length;
  const failureLineCount = run.failure === null ? 0 : 1;

  const headerHeight =
    DETAIL_HEADER_HEIGHT + contextLineCount + failureLineCount;

  const deleteBannerHeight = computeDetailDeleteBannerHeight(
    run,
    confirmDeleteId
  );

  return Math.max(
    MIN_DETAIL_VIEWPORT_HEIGHT,
    viewportHeight - headerHeight - deleteBannerHeight - DETAIL_FOOTER_HEIGHT
  );
};

const computeDetailScrollDelta = (
  key: RunsTuiKeyInput,
  viewportHeight: number
): number | null => {
  if (key.ctrl === true && key.name === "d") {
    return Math.max(1, Math.floor(viewportHeight / 2));
  }

  if (key.ctrl === true && key.name === "u") {
    return -Math.max(1, Math.floor(viewportHeight / 2));
  }

  if (key.name === "down" || key.name === "j") {
    return 1;
  }

  if (key.name === "up" || key.name === "k") {
    return -1;
  }

  if (key.name === "pagedown") {
    return viewportHeight;
  }

  if (key.name === "pageup") {
    return -viewportHeight;
  }

  return null;
};

const computeNextListIndex = (
  key: RunsTuiKeyInput,
  selectedIndex: number,
  totalRuns: number
): number | null => {
  if (key.name === "up" || key.name === "k") {
    return Math.max(0, selectedIndex - 1);
  }

  if (key.name === "down" || key.name === "j") {
    return Math.min(totalRuns - 1, selectedIndex + 1);
  }

  if (key.name === "pageup") {
    return Math.max(0, selectedIndex - LIST_PAGE_STEP);
  }

  if (key.name === "pagedown") {
    return Math.min(totalRuns - 1, selectedIndex + LIST_PAGE_STEP);
  }

  if (key.name === "home" || (key.name === "g" && key.shift !== true)) {
    return 0;
  }

  if (key.name === "end" || key.sequence === "G") {
    return totalRuns - 1;
  }

  return null;
};

interface DetailProjectionOverrides {
  run?: RunWithSteps;
  expandedNodes?: ReadonlySet<string>;
  cursorLine?: number;
  scrollTop?: number;
}

const projectDetailState = (
  run: RunWithSteps,
  expandedNodes: ReadonlySet<string>,
  requestedCursorLine: number,
  previousScrollTop: number,
  viewport: RunsTuiViewport,
  confirmDeleteId: string | null
): RunsTuiDetailState => {
  const contentWidth = Math.max(
    MIN_DETAIL_CONTENT_WIDTH,
    viewport.width - DETAIL_HORIZONTAL_PADDING
  );

  const rows = buildAccordionRows(run, expandedNodes);
  const displayLines = buildDetailDisplayLines(rows, contentWidth);

  const cursorLine =
    displayLines.length === 0
      ? 0
      : Math.max(0, Math.min(requestedCursorLine, displayLines.length - 1));

  const detailViewportHeight = computeDetailViewportHeight(
    run,
    confirmDeleteId,
    viewport.height
  );

  const scrollTop = computeDetailScrollTop(
    cursorLine,
    previousScrollTop,
    detailViewportHeight,
    displayLines.length
  );

  return {
    run,
    expandedNodes,
    rows,
    displayLines,
    cursorLine,
    scrollTop,
  };
};

export const createRunsTuiController = (
  input: CreateRunsTuiControllerInput
): RunsTuiController => {
  const { store, scope, query, onExit } = input;
  const filter = buildListRunsFilter(scope, query);

  const listeners = new Set<() => void>();
  const previewCache = createPreviewCache(PREVIEW_CACHE_CAPACITY);

  let runs: RunHeader[] = [...input.initialRuns];
  let selectedIndex = 0;
  let viewport: RunsTuiViewport = { ...input.initialViewport };
  let confirmDeleteId: string | null = null;
  let notice: TuiNotice | null = null;
  let emptyState = computeEmptyState(store, scope, query, runs.length);
  let activeDetail: RunsTuiDetailState | null = null;

  const resolvePreviewState = (): PreviewState => {
    const highlighted = runs[selectedIndex];

    if (highlighted === undefined) {
      return { status: "idle" };
    }

    const cached = previewCache.get(highlighted.id);

    if (cached !== null) {
      return { status: "ready", run: cached };
    }

    try {
      const fetched = store.getRun(highlighted.id);

      if (fetched === null) {
        previewCache.delete(highlighted.id);

        return { status: "unavailable" };
      }

      previewCache.set(highlighted.id, fetched);

      return { status: "ready", run: fetched };
    } catch {
      previewCache.delete(highlighted.id);

      return { status: "unavailable" };
    }
  };

  const buildSnapshot = (previewOverride?: PreviewState): RunsTuiSnapshot => {
    if (activeDetail !== null) {
      return {
        screen: "detail",
        runs,
        selectedIndex,
        scope,
        query,
        emptyState,
        confirmDeleteId,
        notice,
        viewport,
        detail: activeDetail,
      };
    }

    return {
      screen: "list",
      runs,
      selectedIndex,
      scope,
      query,
      emptyState,
      confirmDeleteId,
      notice,
      viewport,
      previewState: previewOverride ?? resolvePreviewState(),
    };
  };

  let snapshot: RunsTuiSnapshot = buildSnapshot();

  const emit = (previewOverride?: PreviewState): void => {
    snapshot = buildSnapshot(previewOverride);

    for (const listener of listeners) {
      listener();
    }
  };

  const reprojectDetail = (
    detail: RunsTuiDetailState,
    overrides: DetailProjectionOverrides = {}
  ): void => {
    activeDetail = projectDetailState(
      overrides.run ?? detail.run,
      overrides.expandedNodes ?? detail.expandedNodes,
      overrides.cursorLine ?? detail.cursorLine,
      overrides.scrollTop ?? detail.scrollTop,
      viewport,
      confirmDeleteId
    );
  };

  const removeRunFromState = (targetRunId: string): void => {
    previewCache.delete(targetRunId);
    runs = removeRunById(runs, targetRunId);
    selectedIndex = recoverSelectedIndex(selectedIndex, runs.length);
    emptyState = computeEmptyState(store, scope, query, runs.length);

    if (activeDetail !== null && activeDetail.run.id === targetRunId) {
      activeDetail = null;
    }
  };

  const applyExternalDeleteRecovery = (targetRunId: string): void => {
    removeRunFromState(targetRunId);
    notice = {
      text: `Run ${targetRunId} was already deleted externally.`,
      tone: "warning",
    };
  };

  const reloadFromStore = (): void => {
    previewCache.clear();

    try {
      const freshRuns = store.listRuns(filter);
      runs = freshRuns;
      selectedIndex = recoverSelectedIndex(selectedIndex, freshRuns.length);
      emptyState = computeEmptyState(store, scope, query, freshRuns.length);

      if (activeDetail === null) {
        notice = {
          text: `Reloaded ${freshRuns.length} ${freshRuns.length === 1 ? "run" : "runs"}.`,
          tone: "success",
        };
      } else {
        const refreshed = store.getRun(activeDetail.run.id);

        if (refreshed === null) {
          const deletedId = activeDetail.run.id;
          activeDetail = null;
          notice = {
            text: `Run ${deletedId} was deleted externally.`,
            tone: "warning",
          };
        } else {
          previewCache.set(refreshed.id, refreshed);
          reprojectDetail(activeDetail, { run: refreshed });
          notice = { text: "Reloaded Run from Run Store.", tone: "success" };
        }
      }

      emit();
    } catch (error) {
      notice = {
        text: error instanceof Error ? error.message : "Reload failed.",
        tone: "error",
      };
      emit();
    }
  };

  const executeConfirmedDelete = (targetRunId: string): void => {
    confirmDeleteId = null;

    try {
      const deleteResult = store.deleteRuns([targetRunId]);

      if (!deleteResult.deleted) {
        applyExternalDeleteRecovery(targetRunId);
        emit();

        return;
      }

      removeRunFromState(targetRunId);
      notice = {
        text: `Deleted Run ${targetRunId}.`,
        tone: "success",
      };
      emit();
    } catch (error) {
      if (error instanceof RunStoreError && error.reason === "run-not-found") {
        applyExternalDeleteRecovery(targetRunId);
        emit();

        return;
      }

      if (activeDetail !== null) {
        reprojectDetail(activeDetail);
      }

      notice = {
        text: error instanceof Error ? error.message : "Failed to delete Run.",
        tone: "error",
      };
      emit();
    }
  };

  const handleConfirmDeleteKey = (
    key: RunsTuiKeyInput,
    targetRunId: string
  ): void => {
    if (key.name === "y" || key.sequence === "y" || key.sequence === "Y") {
      executeConfirmedDelete(targetRunId);

      return;
    }

    if (
      key.name === "n" ||
      key.sequence === "n" ||
      key.sequence === "N" ||
      key.name === "escape"
    ) {
      confirmDeleteId = null;

      if (activeDetail !== null) {
        reprojectDetail(activeDetail);
      }

      emit();
    }
  };

  const openHighlightedRun = (runId: string): void => {
    try {
      const fetched = store.getRun(runId);

      if (fetched === null) {
        applyExternalDeleteRecovery(runId);
        emit();

        return;
      }

      previewCache.set(fetched.id, fetched);
      notice = null;
      activeDetail = projectDetailState(
        fetched,
        buildDefaultExpandedNodes(fetched),
        0,
        0,
        viewport,
        confirmDeleteId
      );
      emit();
    } catch (error) {
      previewCache.delete(runId);
      notice = {
        text:
          error instanceof Error
            ? error.message
            : "Failed to load Run details.",
        tone: "error",
      };
      emit({ status: "unavailable" });
    }
  };

  const handleDetailNavigationKey = (
    key: RunsTuiKeyInput,
    detail: RunsTuiDetailState
  ): boolean => {
    const detailViewportHeight = computeDetailViewportHeight(
      detail.run,
      confirmDeleteId,
      viewport.height
    );

    const delta = computeDetailScrollDelta(key, detailViewportHeight);

    if (delta !== null) {
      const nextCursor = moveDetailLineCursor(
        detail.cursorLine,
        delta,
        detail.displayLines.length
      );

      reprojectDetail(detail, { cursorLine: nextCursor });
      emit();

      return true;
    }

    if (key.name === "home" || (key.name === "g" && key.shift !== true)) {
      reprojectDetail(detail, { cursorLine: 0 });
      emit();

      return true;
    }

    if (key.name === "end" || key.sequence === "G") {
      reprojectDetail(detail, {
        cursorLine: Math.max(0, detail.displayLines.length - 1),
      });
      emit();

      return true;
    }

    if ((key.name === "tab" && key.shift !== true) || key.sequence === "]") {
      const nextCursor = hopDetailNodeCursor(
        detail.displayLines,
        detail.cursorLine,
        1
      );

      reprojectDetail(detail, { cursorLine: nextCursor });
      emit();

      return true;
    }

    if ((key.name === "tab" && key.shift === true) || key.sequence === "[") {
      const nextCursor = hopDetailNodeCursor(
        detail.displayLines,
        detail.cursorLine,
        -1
      );

      reprojectDetail(detail, { cursorLine: nextCursor });
      emit();

      return true;
    }

    return false;
  };

  const handleDetailKey = (
    key: RunsTuiKeyInput,
    detail: RunsTuiDetailState
  ): void => {
    if (handleDetailNavigationKey(key, detail) || key.ctrl === true) {
      return;
    }

    if (key.name === "q") {
      onExit();

      return;
    }

    if (key.name === "escape" || key.name === "backspace") {
      activeDetail = null;
      emit();

      return;
    }

    if (key.name === "d" || key.name === "f4") {
      confirmDeleteId = detail.run.id;
      reprojectDetail(detail);
      emit();

      return;
    }

    if (key.name === "r") {
      reloadFromStore();

      return;
    }

    if (key.name === "e") {
      reprojectDetail(detail, {
        expandedNodes: buildAllExpandedNodes(detail.run),
      });
      emit();

      return;
    }

    if (key.name === "c") {
      reprojectDetail(detail, {
        expandedNodes: new Set(),
        cursorLine: 0,
        scrollTop: 0,
      });
      emit();

      return;
    }

    const currentLine = detail.displayLines[detail.cursorLine];

    if (currentLine === undefined) {
      return;
    }

    if (key.name === "left" || key.name === "h") {
      const result = collapseOrJumpToParent(
        detail.displayLines,
        detail.cursorLine,
        detail.expandedNodes
      );

      reprojectDetail(detail, {
        expandedNodes: result.expanded,
        cursorLine: result.nextLineIndex,
      });
      emit();

      return;
    }

    if (!currentLine.collapsible) {
      return;
    }

    if (key.name === "right" || key.name === "l") {
      reprojectDetail(detail, {
        expandedNodes: expandNodeWithAutoChild(
          detail.expandedNodes,
          currentLine.rowId,
          detail.run
        ),
      });
      emit();

      return;
    }

    if (isEnterKey(key) || isSpaceKey(key)) {
      let nextExpanded: Set<string>;

      if (detail.expandedNodes.has(currentLine.rowId)) {
        nextExpanded = new Set(detail.expandedNodes);
        nextExpanded.delete(currentLine.rowId);
      } else {
        nextExpanded = expandNodeWithAutoChild(
          detail.expandedNodes,
          currentLine.rowId,
          detail.run
        );
      }

      reprojectDetail(detail, { expandedNodes: nextExpanded });
      emit();
    }
  };

  const handleListKey = (key: RunsTuiKeyInput): void => {
    if (key.name === "q") {
      onExit();

      return;
    }

    if (key.name === "r") {
      reloadFromStore();

      return;
    }

    if (runs.length === 0) {
      return;
    }

    const nextIndex = computeNextListIndex(key, selectedIndex, runs.length);

    if (nextIndex !== null) {
      if (nextIndex !== selectedIndex) {
        selectedIndex = nextIndex;
        emit();
      }

      return;
    }

    const target = runs[selectedIndex];

    if (target === undefined) {
      return;
    }

    if (isEnterKey(key)) {
      openHighlightedRun(target.id);

      return;
    }

    if (key.name === "d" || key.name === "f4") {
      confirmDeleteId = target.id;
      emit();
    }
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    handleKey: (key) => {
      if (confirmDeleteId !== null) {
        handleConfirmDeleteKey(key, confirmDeleteId);

        return;
      }

      if (activeDetail !== null) {
        handleDetailKey(key, activeDetail);

        return;
      }

      handleListKey(key);
    },
    setViewport: (nextViewport) => {
      if (
        nextViewport.width === viewport.width &&
        nextViewport.height === viewport.height
      ) {
        return;
      }

      viewport = { ...nextViewport };

      if (activeDetail !== null) {
        reprojectDetail(activeDetail);
      }

      emit();
    },
  };
};
