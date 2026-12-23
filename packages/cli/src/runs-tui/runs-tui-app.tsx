import { useRuntime } from "@bunli/runtime/app";
import { ThemeProvider } from "@bunli/tui";
import { buildListRunsFilter, resolveRunsEmptyState } from "@hopper/core";
import type {
  ParsedRunsListQuery,
  ResolvedRunsScope,
  RunHeader,
  RunStore,
  RunWithSteps,
} from "@hopper/core";
import type { KeyEvent, ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";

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
import { RunDetailView } from "./run-detail-view.tsx";
import { RunListView } from "./run-list-view.tsx";
import {
  executeInlineDelete,
  loadRunForDetail,
  resolveStoreEmptyState,
} from "./state.ts";
import type { PreviewState, TuiNotice } from "./state.ts";

const LIST_PAGE_STEP = 8;

export interface RunsTuiAppProps {
  store: RunStore;
  scope: ResolvedRunsScope;
  query: ParsedRunsListQuery;
  initialRuns: readonly RunHeader[];
}

const isEnterKey = (key: KeyEvent): boolean =>
  key.name === "return" || key.sequence === "\r" || key.sequence === "\n";

const isSpaceKey = (key: KeyEvent): boolean =>
  key.name === "space" || key.sequence === " ";

const computeDetailScrollDelta = (
  key: KeyEvent,
  viewportHeight: number
): number | null => {
  if (key.ctrl && key.name === "d") {
    return Math.max(1, Math.floor(viewportHeight / 2));
  }

  if (key.ctrl && key.name === "u") {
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

const computeDeleteBannerHeight = (
  openedRun: RunWithSteps,
  confirmDeleteId: string | null
): number => {
  if (confirmDeleteId !== openedRun.id) {
    return 0;
  }

  return openedRun.status === "running" ? 4 : 3;
};

export const RunsTuiApp = ({
  store,
  scope,
  query,
  initialRuns,
}: RunsTuiAppProps): ReactNode => {
  const { exit } = useRuntime();
  const { width, height } = useTerminalDimensions();

  const [runs, setRuns] = useState<RunHeader[]>(() => [...initialRuns]);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [openedRun, setOpenedRun] = useState<RunWithSteps | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [notice, setNotice] = useState<TuiNotice | null>(null);

  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(
    () => new Set()
  );

  const [detailCursorLine, setDetailCursorLine] = useState(0);
  const detailScrollRef = useRef<ScrollBoxRenderable | null>(null);

  const previewCacheRef = useRef<Map<string, RunWithSteps | null>>(new Map());
  const [previewTick, setPreviewTick] = useState(0);

  const filter = useMemo(
    () => buildListRunsFilter(scope, query),
    [scope, query]
  );

  const highlightedRun = runs[selectedIndex] ?? null;

  // Session-cached lazy getRun(id) for the 5-line Quick Preview Drawer
  useEffect(() => {
    if (openedRun !== null || highlightedRun === null) {
      return;
    }

    if (previewCacheRef.current.has(highlightedRun.id)) {
      return;
    }

    try {
      const fetched = store.getRun(highlightedRun.id);
      previewCacheRef.current.set(highlightedRun.id, fetched);
      setPreviewTick((tick) => tick + 1);
    } catch {
      previewCacheRef.current.set(highlightedRun.id, null);
      setPreviewTick((tick) => tick + 1);
    }
  }, [highlightedRun, openedRun, store]);

  const previewState = useMemo((): PreviewState => {
    if (highlightedRun === null) {
      return { status: "idle" };
    }

    if (previewTick < 0 || !previewCacheRef.current.has(highlightedRun.id)) {
      return { status: "loading" };
    }

    const cached = previewCacheRef.current.get(highlightedRun.id) ?? null;

    if (cached === null) {
      return { status: "unavailable" };
    }

    return { status: "ready", run: cached };
  }, [highlightedRun, previewTick]);

  const emptyState = useMemo(() => {
    if (runs.length > 0) {
      return resolveRunsEmptyState({ scope, query, storeHasAnyRuns: true });
    }

    return resolveStoreEmptyState(store, scope, query);
  }, [runs.length, scope, query, store]);

  const detailContentWidth = Math.max(24, width - 4);

  const detailRows = useMemo(
    () =>
      openedRun === null ? [] : buildAccordionRows(openedRun, expandedNodes),
    [openedRun, expandedNodes]
  );

  const detailLines = useMemo(
    () => buildDetailDisplayLines(detailRows, detailContentWidth),
    [detailRows, detailContentWidth]
  );

  // Estimate visible scrollbox height for programmatic scrollTop & PgUp/PgDn
  const detailViewportHeight = useMemo(() => {
    if (openedRun === null) {
      return Math.max(4, height - 6);
    }

    const headerHeight = openedRun.failure === null ? 4 : 5;

    const deleteBannerHeight = computeDeleteBannerHeight(
      openedRun,
      confirmDeleteId
    );

    const footerHeight = 1;

    return Math.max(
      3,
      height - headerHeight - deleteBannerHeight - footerHeight
    );
  }, [openedRun, confirmDeleteId, height]);

  // Clamp detail cursor when collapsing nodes shrinks displayLines
  useEffect(() => {
    if (detailLines.length === 0) {
      setDetailCursorLine(0);

      return;
    }

    if (detailCursorLine >= detailLines.length) {
      setDetailCursorLine(detailLines.length - 1);
    }
  }, [detailLines.length, detailCursorLine]);

  // Programmatic scrollTop tracking (scrollbox has focused={false})
  useEffect(() => {
    const scrollBox = detailScrollRef.current;

    if (openedRun === null || scrollBox === null) {
      return;
    }

    const nextTop = computeDetailScrollTop(
      detailCursorLine,
      scrollBox.scrollTop,
      detailViewportHeight,
      detailLines.length
    );

    if (scrollBox.scrollTop !== nextTop) {
      scrollBox.scrollTop = nextTop;
    }
  }, [openedRun, detailCursorLine, detailViewportHeight, detailLines.length]);

  const reloadFromStore = useCallback(() => {
    previewCacheRef.current.clear();

    try {
      const freshRuns = store.listRuns(filter);
      setRuns(freshRuns);
      setSelectedIndex((prev) =>
        freshRuns.length === 0 ? 0 : Math.min(prev, freshRuns.length - 1)
      );

      if (openedRun === null) {
        setNotice({
          text: `Reloaded ${freshRuns.length} ${freshRuns.length === 1 ? "run" : "runs"}.`,
          tone: "success",
        });
      } else {
        const refreshed = store.getRun(openedRun.id);

        if (refreshed === null) {
          setOpenedRun(null);
          setNotice({
            text: `Run ${openedRun.id} was deleted externally.`,
            tone: "warning",
          });
        } else {
          setOpenedRun(refreshed);
          previewCacheRef.current.set(refreshed.id, refreshed);
          setNotice({ text: "Reloaded Run from Run Store.", tone: "success" });
        }
      }

      setPreviewTick((tick) => tick + 1);
    } catch (error) {
      setNotice({
        text: error instanceof Error ? error.message : "Reload failed.",
        tone: "error",
      });
    }
  }, [store, filter, openedRun]);

  const openHighlightedRun = useCallback(
    (runId: string) => {
      const result = loadRunForDetail({
        store,
        runs,
        selectedIndex,
        runId,
      });

      if (!result.ok) {
        previewCacheRef.current.delete(runId);
        setRuns(result.runs);
        setSelectedIndex(result.selectedIndex);
        setNotice({ text: result.notice, tone: result.noticeTone });

        return;
      }

      previewCacheRef.current.set(result.run.id, result.run);
      setOpenedRun(result.run);
      setExpandedNodes(buildDefaultExpandedNodes(result.run));
      setDetailCursorLine(0);
      setNotice(null);

      if (detailScrollRef.current !== null) {
        detailScrollRef.current.scrollTop = 0;
      }
    },
    [store, runs, selectedIndex]
  );

  const handleConfirmDeleteKey = useCallback(
    (key: KeyEvent) => {
      if (confirmDeleteId === null) {
        return;
      }

      if (key.name === "y" || key.sequence === "y" || key.sequence === "Y") {
        const targetRunId = confirmDeleteId;
        setConfirmDeleteId(null);

        const result = executeInlineDelete({
          store,
          runs,
          selectedIndex,
          openedRunId: openedRun?.id ?? null,
          targetRunId,
        });

        previewCacheRef.current.delete(targetRunId);
        setRuns(result.runs);
        setSelectedIndex(result.selectedIndex);

        if (result.openedRunId === null) {
          setOpenedRun(null);
        }

        setNotice({ text: result.notice, tone: result.noticeTone });
        setPreviewTick((tick) => tick + 1);

        return;
      }

      if (
        key.name === "n" ||
        key.sequence === "n" ||
        key.sequence === "N" ||
        key.name === "escape"
      ) {
        setConfirmDeleteId(null);
      }
    },
    [confirmDeleteId, store, runs, selectedIndex, openedRun]
  );

  const handleDetailNavigationKey = useCallback(
    (key: KeyEvent): boolean => {
      const delta = computeDetailScrollDelta(key, detailViewportHeight);

      if (delta !== null) {
        setDetailCursorLine((cur) =>
          moveDetailLineCursor(cur, delta, detailLines.length)
        );

        return true;
      }

      if (key.name === "home" || (key.name === "g" && !key.shift)) {
        setDetailCursorLine(0);

        return true;
      }

      if (key.name === "end" || key.sequence === "G") {
        setDetailCursorLine(Math.max(0, detailLines.length - 1));

        return true;
      }

      if ((key.name === "tab" && !key.shift) || key.sequence === "]") {
        setDetailCursorLine((cur) => hopDetailNodeCursor(detailLines, cur, 1));

        return true;
      }

      if ((key.name === "tab" && key.shift) || key.sequence === "[") {
        setDetailCursorLine((cur) => hopDetailNodeCursor(detailLines, cur, -1));

        return true;
      }

      return false;
    },
    [detailViewportHeight, detailLines]
  );

  const handleDetailKey = useCallback(
    (key: KeyEvent) => {
      if (openedRun === null) {
        return;
      }

      if (handleDetailNavigationKey(key) || key.ctrl) {
        return;
      }

      if (key.name === "q") {
        exit();

        return;
      }

      if (key.name === "escape" || key.name === "backspace") {
        setOpenedRun(null);

        return;
      }

      if (key.name === "d" || key.name === "f4") {
        setConfirmDeleteId(openedRun.id);

        return;
      }

      if (key.name === "r") {
        reloadFromStore();

        return;
      }

      if (key.name === "e") {
        setExpandedNodes(buildAllExpandedNodes(openedRun));

        return;
      }

      if (key.name === "c") {
        setExpandedNodes(new Set());
        setDetailCursorLine(0);

        return;
      }

      const currentLine = detailLines[detailCursorLine];

      if (currentLine === undefined) {
        return;
      }

      if (key.name === "left" || key.name === "h") {
        const result = collapseOrJumpToParent(
          detailLines,
          detailCursorLine,
          expandedNodes
        );

        setExpandedNodes(result.expanded);
        setDetailCursorLine(result.nextLineIndex);

        return;
      }

      if (!currentLine.collapsible) {
        return;
      }

      if (key.name === "right" || key.name === "l") {
        setExpandedNodes((prev) =>
          expandNodeWithAutoChild(prev, currentLine.rowId, openedRun)
        );

        return;
      }

      if (isEnterKey(key) || isSpaceKey(key)) {
        setExpandedNodes((prev) => {
          if (prev.has(currentLine.rowId)) {
            const next = new Set(prev);
            next.delete(currentLine.rowId);

            return next;
          }

          return expandNodeWithAutoChild(prev, currentLine.rowId, openedRun);
        });
      }
    },
    [
      openedRun,
      exit,
      reloadFromStore,
      handleDetailNavigationKey,
      detailLines,
      detailCursorLine,
      expandedNodes,
    ]
  );

  const handleListKey = useCallback(
    (key: KeyEvent) => {
      if (key.name === "q") {
        exit();

        return;
      }

      if (key.name === "r") {
        reloadFromStore();

        return;
      }

      if (runs.length === 0) {
        return;
      }

      if (key.name === "up" || key.name === "k") {
        setSelectedIndex((idx) => Math.max(0, idx - 1));
      } else if (key.name === "down" || key.name === "j") {
        setSelectedIndex((idx) => Math.min(runs.length - 1, idx + 1));
      } else if (key.name === "pageup") {
        setSelectedIndex((idx) => Math.max(0, idx - LIST_PAGE_STEP));
      } else if (key.name === "pagedown") {
        setSelectedIndex((idx) =>
          Math.min(runs.length - 1, idx + LIST_PAGE_STEP)
        );
      } else if (key.name === "home" || (key.name === "g" && !key.shift)) {
        setSelectedIndex(0);
      } else if (key.name === "end" || key.sequence === "G") {
        setSelectedIndex(runs.length - 1);
      } else if (isEnterKey(key)) {
        const target = runs[selectedIndex];

        if (target !== undefined) {
          openHighlightedRun(target.id);
        }
      } else if (key.name === "d" || key.name === "f4") {
        const target = runs[selectedIndex];

        if (target !== undefined) {
          setConfirmDeleteId(target.id);
        }
      }
    },
    [exit, reloadFromStore, runs, selectedIndex, openHighlightedRun]
  );

  useKeyboard((key: KeyEvent) => {
    if (confirmDeleteId !== null) {
      handleConfirmDeleteKey(key);

      return;
    }

    if (openedRun !== null) {
      handleDetailKey(key);

      return;
    }

    handleListKey(key);
  });

  return (
    <ThemeProvider>
      {openedRun === null ? (
        <RunListView
          width={width}
          height={height}
          runs={runs}
          selectedIndex={selectedIndex}
          scope={scope}
          query={query}
          emptyState={emptyState}
          previewState={previewState}
          confirmDeleteId={confirmDeleteId}
          notice={notice}
        />
      ) : (
        <RunDetailView
          width={width}
          run={openedRun}
          displayLines={detailLines}
          cursorLine={detailCursorLine}
          isConfirmingDelete={confirmDeleteId === openedRun.id}
          scrollRef={detailScrollRef}
        />
      )}
    </ThemeProvider>
  );
};
