import { RUNS_TUI_FIXTURE_RUNS, RUNS_TUI_PALETTE } from "./runs-tui-fixtures";
import type {
  PreviewAccordionNode,
  PreviewRun,
  PreviewRunStatus,
} from "./runs-tui-fixtures";

export { RUNS_TUI_FIXTURE_RUNS, RUNS_TUI_PALETTE } from "./runs-tui-fixtures";

export type {
  PreviewAccordionNode,
  PreviewConversationMode,
  PreviewRun,
  PreviewRunFailure,
  PreviewRunStatus,
  PreviewRunStepSummary,
} from "./runs-tui-fixtures";

export type RunsTuiViewMode = "list" | "detail";

export interface RunsTuiState {
  view: RunsTuiViewMode;
  selectedRunIndex: number;
  focusedNodeIndex: number;
  expandedNodeIds: ReadonlySet<string>;
}

const STATUS_STYLE: Record<PreviewRunStatus, { glyph: string; color: string }> =
  {
    failed: { color: RUNS_TUI_PALETTE.failed, glyph: "✗" },
    interrupted: { color: RUNS_TUI_PALETTE.interrupted, glyph: "⊘" },
    succeeded: { color: RUNS_TUI_PALETTE.succeeded, glyph: "✓" },
  };

export const previewStatusGlyph = (status: PreviewRunStatus): string =>
  STATUS_STYLE[status].glyph;

export const previewStatusColor = (status: PreviewRunStatus): string =>
  STATUS_STYLE[status].color;

export interface VisibleAccordionRow {
  id: string;
  parentId: string | null;
  depth: number;
  collapsible: boolean;
  expanded: boolean;
  chevron: "▸" | "▾" | "·";
  label: string;
  meta?: string;
  color: string;
  bodyLines: readonly string[];
  bodyColor: string;
}

const collectNodeIds = (
  nodes: readonly PreviewAccordionNode[],
  predicate: (node: PreviewAccordionNode) => boolean,
  ids: Set<string>
): void => {
  for (const node of nodes) {
    if (predicate(node)) {
      ids.add(node.id);
    }

    if (node.children !== undefined) {
      collectNodeIds(node.children, predicate, ids);
    }
  }
};

export const buildDefaultExpandedNodeIds = (run: PreviewRun): Set<string> => {
  const expanded = new Set<string>();
  collectNodeIds(
    run.steps,
    (node) => node.collapsible && node.defaultExpanded === true,
    expanded
  );

  return expanded;
};

export const buildAllExpandedNodeIds = (run: PreviewRun): Set<string> => {
  const all = new Set<string>();
  collectNodeIds(run.steps, (node) => node.collapsible, all);

  return all;
};

const appendVisibleRows = (
  nodes: readonly PreviewAccordionNode[],
  parentId: string | null,
  depth: number,
  expandedNodeIds: ReadonlySet<string>,
  rows: VisibleAccordionRow[]
): void => {
  for (const node of nodes) {
    const isExpanded = node.collapsible && expandedNodeIds.has(node.id);
    let chevron: "▸" | "▾" | "·" = "·";

    if (node.collapsible) {
      chevron = isExpanded ? "▾" : "▸";
    }

    rows.push({
      bodyColor: node.bodyColor ?? RUNS_TUI_PALETTE.text,
      bodyLines:
        isExpanded && node.bodyLines !== undefined ? node.bodyLines : [],
      chevron,
      collapsible: node.collapsible,
      color: node.color,
      depth,
      expanded: isExpanded,
      id: node.id,
      label: node.label,
      meta: node.meta,
      parentId,
    });

    if (isExpanded && node.children !== undefined) {
      appendVisibleRows(
        node.children,
        node.id,
        depth + 1,
        expandedNodeIds,
        rows
      );
    }
  }
};

export const buildVisibleAccordionRows = (
  run: PreviewRun,
  expandedNodeIds: ReadonlySet<string>
): VisibleAccordionRow[] => {
  const rows: VisibleAccordionRow[] = [];
  appendVisibleRows(run.steps, null, 0, expandedNodeIds, rows);

  return rows;
};

export const formatPreviewMetadataLine = (run: PreviewRun): string => {
  const labels = run.labels.length > 0 ? run.labels.join(", ") : "none";

  return [
    run.id,
    run.pipelineName,
    `conv=${run.conversation}`,
    `labels=${labels}`,
    `parent=#${run.parentNumber}`,
    `flow=${run.flowId}`,
  ].join(" · ");
};

export const formatPreviewStepStrip = (run: PreviewRun): string =>
  run.stepSummaries
    .map((step) => `${previewStatusGlyph(step.status)} ${step.name}`)
    .join(" → ");

export type RunsTuiAction =
  | { type: "select-run"; index: number }
  | { type: "set-view"; view: RunsTuiViewMode }
  | { type: "focus-node"; index: number }
  | { type: "toggle-node"; nodeId: string }
  | { type: "expand-node"; nodeId: string }
  | { type: "collapse-or-jump-parent" }
  | { type: "expand-all" }
  | { type: "collapse-all" };

export interface RunsTuiKeyTarget {
  tagName?: string;
  isContentEditable?: boolean;
}

export interface RunsTuiKeyEventLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  target?: RunsTuiKeyTarget;
}

export interface RunsTuiKeyResult {
  nextState: RunsTuiState;
  handled: boolean;
}

const TYPING_TAG_NAMES = new Set(["INPUT", "SELECT", "TEXTAREA"]);

const isTypingTarget = (target: RunsTuiKeyTarget | undefined): boolean => {
  if (target === undefined) {
    return false;
  }

  if (target.isContentEditable === true) {
    return true;
  }

  if (
    target.tagName !== undefined &&
    TYPING_TAG_NAMES.has(target.tagName.toUpperCase())
  ) {
    return true;
  }

  return false;
};

const clampIndex = (index: number, length: number): number => {
  if (length <= 0) {
    return 0;
  }

  return Math.max(0, Math.min(index, length - 1));
};

export const getSelectedPreviewRun = (
  state: RunsTuiState,
  runs: readonly PreviewRun[] = RUNS_TUI_FIXTURE_RUNS
): PreviewRun => {
  const index = clampIndex(state.selectedRunIndex, runs.length);
  const selected = runs[index] ?? runs[0];

  if (!selected) {
    throw new Error("Runs TUI preview requires at least one fixture run");
  }

  return selected;
};

const applyToggleNode = (
  state: RunsTuiState,
  nodeId: string,
  runs: readonly PreviewRun[]
): RunsTuiState => {
  const activeRun = getSelectedPreviewRun(state, runs);
  const nextExpanded = new Set(state.expandedNodeIds);

  if (nextExpanded.has(nodeId)) {
    nextExpanded.delete(nodeId);
  } else {
    nextExpanded.add(nodeId);
  }

  const nextRows = buildVisibleAccordionRows(activeRun, nextExpanded);
  const clickedIndex = nextRows.findIndex((row) => row.id === nodeId);

  return {
    ...state,
    expandedNodeIds: nextExpanded,
    focusedNodeIndex:
      clickedIndex === -1
        ? clampIndex(state.focusedNodeIndex, nextRows.length)
        : clickedIndex,
  };
};

const applyCollapseOrJumpParent = (
  state: RunsTuiState,
  runs: readonly PreviewRun[]
): RunsTuiState => {
  const activeRun = getSelectedPreviewRun(state, runs);

  const visibleRows = buildVisibleAccordionRows(
    activeRun,
    state.expandedNodeIds
  );

  const currentRow = visibleRows[state.focusedNodeIndex];

  if (!currentRow) {
    return state;
  }

  if (currentRow.collapsible && currentRow.expanded) {
    const nextExpanded = new Set(state.expandedNodeIds);
    nextExpanded.delete(currentRow.id);
    const nextRows = buildVisibleAccordionRows(activeRun, nextExpanded);

    return {
      ...state,
      expandedNodeIds: nextExpanded,
      focusedNodeIndex: clampIndex(state.focusedNodeIndex, nextRows.length),
    };
  }

  if (currentRow.parentId !== null) {
    const parentIndex = visibleRows.findIndex(
      (row) => row.id === currentRow.parentId
    );

    if (parentIndex !== -1) {
      return {
        ...state,
        focusedNodeIndex: parentIndex,
      };
    }
  }

  return state;
};

export const reduceRunsTuiState = (
  state: RunsTuiState,
  action: RunsTuiAction,
  runs: readonly PreviewRun[] = RUNS_TUI_FIXTURE_RUNS
): RunsTuiState => {
  switch (action.type) {
    case "select-run": {
      const nextIndex = clampIndex(action.index, runs.length);
      const nextRun = runs[nextIndex] ?? runs[0];

      if (!nextRun) {
        return state;
      }

      return {
        ...state,
        expandedNodeIds:
          state.view === "detail"
            ? buildDefaultExpandedNodeIds(nextRun)
            : state.expandedNodeIds,
        focusedNodeIndex: 0,
        selectedRunIndex: nextIndex,
      };
    }

    case "set-view": {
      if (action.view === state.view) {
        return state;
      }

      if (action.view === "detail") {
        const activeRun = getSelectedPreviewRun(state, runs);

        return {
          ...state,
          expandedNodeIds: buildDefaultExpandedNodeIds(activeRun),
          focusedNodeIndex: 0,
          view: "detail",
        };
      }

      return {
        ...state,
        view: "list",
      };
    }

    case "focus-node": {
      const activeRun = getSelectedPreviewRun(state, runs);

      const visibleRows = buildVisibleAccordionRows(
        activeRun,
        state.expandedNodeIds
      );

      return {
        ...state,
        focusedNodeIndex: clampIndex(action.index, visibleRows.length),
      };
    }

    case "toggle-node": {
      return applyToggleNode(state, action.nodeId, runs);
    }

    case "expand-node": {
      if (state.expandedNodeIds.has(action.nodeId)) {
        return state;
      }

      const nextExpanded = new Set(state.expandedNodeIds);
      nextExpanded.add(action.nodeId);

      return {
        ...state,
        expandedNodeIds: nextExpanded,
      };
    }

    case "collapse-or-jump-parent": {
      return applyCollapseOrJumpParent(state, runs);
    }

    case "expand-all": {
      const activeRun = getSelectedPreviewRun(state, runs);

      return {
        ...state,
        expandedNodeIds: buildAllExpandedNodeIds(activeRun),
      };
    }

    case "collapse-all": {
      return {
        ...state,
        expandedNodeIds: new Set<string>(),
        focusedNodeIndex: 0,
      };
    }

    default: {
      return state;
    }
  }
};

const handleListKey = (
  state: RunsTuiState,
  key: string,
  runs: readonly PreviewRun[]
): RunsTuiKeyResult => {
  if (key === "ArrowDown" || key === "j") {
    return {
      handled: true,
      nextState: reduceRunsTuiState(
        state,
        { index: state.selectedRunIndex + 1, type: "select-run" },
        runs
      ),
    };
  }

  if (key === "ArrowUp" || key === "k") {
    return {
      handled: true,
      nextState: reduceRunsTuiState(
        state,
        { index: state.selectedRunIndex - 1, type: "select-run" },
        runs
      ),
    };
  }

  if (key === "Enter" || key === " ") {
    return {
      handled: true,
      nextState: reduceRunsTuiState(
        state,
        { type: "set-view", view: "detail" },
        runs
      ),
    };
  }

  return { handled: false, nextState: state };
};

const handleDetailKey = (
  state: RunsTuiState,
  key: string,
  runs: readonly PreviewRun[]
): RunsTuiKeyResult => {
  if (key === "Escape") {
    return {
      handled: true,
      nextState: reduceRunsTuiState(
        state,
        { type: "set-view", view: "list" },
        runs
      ),
    };
  }

  if (key === "ArrowDown" || key === "j") {
    return {
      handled: true,
      nextState: reduceRunsTuiState(
        state,
        { index: state.focusedNodeIndex + 1, type: "focus-node" },
        runs
      ),
    };
  }

  if (key === "ArrowUp" || key === "k") {
    return {
      handled: true,
      nextState: reduceRunsTuiState(
        state,
        { index: state.focusedNodeIndex - 1, type: "focus-node" },
        runs
      ),
    };
  }

  if (key === "e") {
    return {
      handled: true,
      nextState: reduceRunsTuiState(state, { type: "expand-all" }, runs),
    };
  }

  if (key === "c") {
    return {
      handled: true,
      nextState: reduceRunsTuiState(state, { type: "collapse-all" }, runs),
    };
  }

  if (key === "ArrowLeft") {
    return {
      handled: true,
      nextState: reduceRunsTuiState(
        state,
        { type: "collapse-or-jump-parent" },
        runs
      ),
    };
  }

  const activeRun = getSelectedPreviewRun(state, runs);

  const visibleRows = buildVisibleAccordionRows(
    activeRun,
    state.expandedNodeIds
  );

  const currentRow = visibleRows[state.focusedNodeIndex];

  if (currentRow === undefined || !currentRow.collapsible) {
    return { handled: false, nextState: state };
  }

  if (key === "ArrowRight") {
    return {
      handled: true,
      nextState: reduceRunsTuiState(
        state,
        { nodeId: currentRow.id, type: "expand-node" },
        runs
      ),
    };
  }

  if (key === "Enter" || key === " ") {
    return {
      handled: true,
      nextState: reduceRunsTuiState(
        state,
        { nodeId: currentRow.id, type: "toggle-node" },
        runs
      ),
    };
  }

  return { handled: false, nextState: state };
};

export const handleRunsTuiKey = (
  state: RunsTuiState,
  event: RunsTuiKeyEventLike,
  runs: readonly PreviewRun[] = RUNS_TUI_FIXTURE_RUNS
): RunsTuiKeyResult => {
  if (
    event.ctrlKey === true ||
    event.metaKey === true ||
    event.altKey === true ||
    isTypingTarget(event.target)
  ) {
    return { handled: false, nextState: state };
  }

  if (state.view === "list") {
    return handleListKey(state, event.key, runs);
  }

  return handleDetailKey(state, event.key, runs);
};

export const createInitialRunsTuiState = (): RunsTuiState => ({
  expandedNodeIds: new Set<string>(),
  focusedNodeIndex: 0,
  selectedRunIndex: 0,
  view: "list",
});
