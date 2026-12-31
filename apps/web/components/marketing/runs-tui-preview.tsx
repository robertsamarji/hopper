"use client";

import { Terminal } from "lucide-react";
import { useState } from "react";
import type { CSSProperties, KeyboardEvent } from "react";

import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  buildVisibleAccordionRows,
  createInitialRunsTuiState,
  formatPreviewMetadataLine,
  formatPreviewStepStrip,
  getSelectedPreviewRun,
  handleRunsTuiKey,
  previewStatusColor,
  previewStatusGlyph,
  reduceRunsTuiState,
  RUNS_TUI_FIXTURE_RUNS,
  RUNS_TUI_PALETTE,
} from "@/lib/runs-tui-preview";
import type {
  PreviewRun,
  RunsTuiAction,
  RunsTuiViewMode,
  VisibleAccordionRow,
} from "@/lib/runs-tui-preview";
import { cn } from "@/lib/utils";

const TOOLBAR_PASSTHROUGH_KEYS = new Set([
  "Enter",
  " ",
  "ArrowLeft",
  "ArrowRight",
]);

const TABS_TRIGGER_CLASS =
  "h-auto rounded px-2 py-0.5 font-mono text-[11px] text-(--runs-muted) hover:text-(--runs-bright) data-active:bg-(--runs-highlight) data-active:text-(--runs-bright) dark:text-(--runs-muted) dark:hover:text-(--runs-bright) dark:data-active:border-transparent dark:data-active:bg-(--runs-highlight) dark:data-active:text-(--runs-bright)";

const ACTION_BUTTON_CLASS =
  "rounded border border-(--runs-border) bg-(--runs-panel) px-2 py-0.5 text-[11px] text-(--runs-text) transition-colors hover:border-(--runs-accent) hover:text-(--runs-bright)";

interface RunsTuiCssProperties extends CSSProperties {
  "--runs-accent": string;
  "--runs-bg": string;
  "--runs-border": string;
  "--runs-bright": string;
  "--runs-failed": string;
  "--runs-highlight": string;
  "--runs-muted": string;
  "--runs-panel": string;
  "--runs-text": string;
}

const RUNS_TUI_CSS_VARS: RunsTuiCssProperties = {
  "--runs-accent": RUNS_TUI_PALETTE.accent,
  "--runs-bg": RUNS_TUI_PALETTE.bg,
  "--runs-border": RUNS_TUI_PALETTE.border,
  "--runs-bright": RUNS_TUI_PALETTE.textBright,
  "--runs-failed": RUNS_TUI_PALETTE.failed,
  "--runs-highlight": RUNS_TUI_PALETTE.bgHighlight,
  "--runs-muted": RUNS_TUI_PALETTE.textMuted,
  "--runs-panel": RUNS_TUI_PALETTE.bgPanel,
  "--runs-text": RUNS_TUI_PALETTE.text,
};

const isNativeToolbarControl = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) {
    return false;
  }

  return target.closest("[data-runs-tui-control='true']") !== null;
};

const formatConversationLabel = (run: PreviewRun): string =>
  run.sharedConversationId === undefined
    ? run.conversation
    : `${run.conversation} (${run.sharedConversationId})`;

interface RunsTuiListViewProps {
  activeRun: PreviewRun;
  selectedRunIndex: number;
  dispatch: (action: RunsTuiAction) => void;
}

const RunsTuiListView = ({
  activeRun,
  selectedRunIndex,
  dispatch,
}: RunsTuiListViewProps) => (
  <div className="flex flex-col gap-3 p-3">
    {/* Runs Table */}
    <div className="min-w-0 rounded border border-(--runs-border) bg-(--runs-bg) p-2">
      <div className="grid grid-cols-[1.5rem_3.25rem_minmax(0,1fr)] gap-2 border-b border-(--runs-border) pb-1.5 text-[11px] text-(--runs-muted) sm:grid-cols-[1.5rem_3.25rem_minmax(0,1fr)_4.5rem]">
        <span>ST</span>
        <span>ISSUE</span>
        <span>TITLE</span>
        <span className="hidden text-right sm:block">DUR</span>
      </div>

      <div className="mt-1 space-y-1">
        {RUNS_TUI_FIXTURE_RUNS.map((run, index) => {
          const isSelected = index === selectedRunIndex;
          const glyph = previewStatusGlyph(run.status);
          const statusColor = previewStatusColor(run.status);

          return (
            <button
              aria-pressed={isSelected}
              className={cn(
                "grid w-full grid-cols-[1.5rem_3.25rem_minmax(0,1fr)] items-center gap-2 rounded px-1.5 py-1.5 text-left transition-colors sm:grid-cols-[1.5rem_3.25rem_minmax(0,1fr)_4.5rem]",
                isSelected
                  ? "bg-(--runs-highlight) text-(--runs-bright)"
                  : "text-(--runs-text) hover:bg-(--runs-panel)"
              )}
              key={run.id}
              onClick={() => {
                dispatch({ index, type: "select-run" });
              }}
              onDoubleClick={() => {
                dispatch({ index, type: "select-run" });
                dispatch({ type: "set-view", view: "detail" });
              }}
              onFocus={() => {
                dispatch({ index, type: "select-run" });
              }}
              type="button"
            >
              <span
                style={{
                  color: isSelected ? RUNS_TUI_PALETTE.textBright : statusColor,
                }}
              >
                {glyph}
              </span>
              <span
                className={
                  isSelected ? "text-(--runs-bright)" : "text-(--runs-accent)"
                }
              >
                #{run.issueNumber}
              </span>
              <span className="min-w-0 truncate">{run.issueTitle}</span>
              <span
                className={cn(
                  "hidden text-right sm:block",
                  isSelected ? "text-(--runs-bright)" : "text-(--runs-muted)"
                )}
              >
                {run.duration}
              </span>
            </button>
          );
        })}
      </div>
    </div>

    {/* 5-Line Quick Preview Drawer */}
    <div className="min-w-0 space-y-1.5 rounded border border-(--runs-border) bg-(--runs-panel) p-2.5 text-[11px] leading-relaxed">
      <p className="break-words text-(--runs-muted)">
        {formatPreviewMetadataLine(activeRun)}
      </p>
      <p className="break-words text-(--runs-bright)">
        Steps: {formatPreviewStepStrip(activeRun)}
      </p>
      {activeRun.failure === null ? (
        <p className="break-words text-(--runs-muted)">
          Status: {activeRun.status} · Press Enter to inspect Steps
        </p>
      ) : (
        <p className="break-words text-(--runs-failed)">
          ✗ {activeRun.failure.kind}: {activeRun.failure.message}
        </p>
      )}
      <div className="pt-0.5">
        <button
          className="inline-flex items-center gap-1 text-[11px] text-(--runs-accent) hover:underline"
          data-runs-tui-control="true"
          onClick={() => {
            dispatch({ type: "set-view", view: "detail" });
          }}
          type="button"
        >
          Enter → Inspect Detail Accordion
        </button>
      </div>
    </div>
  </div>
);

interface RunsTuiDetailViewProps {
  activeRun: PreviewRun;
  visibleRows: readonly VisibleAccordionRow[];
  focusedNodeIndex: number;
  dispatch: (action: RunsTuiAction) => void;
}

const RunsTuiDetailView = ({
  activeRun,
  visibleRows,
  focusedNodeIndex,
  dispatch,
}: RunsTuiDetailViewProps) => (
  <div className="flex flex-col gap-2.5 p-3">
    {/* Sticky Run Header */}
    <div className="min-w-0 space-y-1 rounded border border-(--runs-accent) bg-(--runs-panel) p-2.5 text-[11px] leading-relaxed">
      <div
        className="font-medium break-words"
        style={{ color: previewStatusColor(activeRun.status) }}
      >
        {previewStatusGlyph(activeRun.status)} {activeRun.id} {activeRun.repo} #
        {activeRun.issueNumber} {activeRun.issueTitle}
      </div>
      <div className="break-words text-(--runs-muted)">
        pipeline: {activeRun.pipelineName} · conv:{" "}
        {formatConversationLabel(activeRun)} · duration: {activeRun.duration} ·
        started: {activeRun.startedAt} · flow: {activeRun.flowId}
      </div>
      {activeRun.failure === null ? null : (
        <div className="break-words text-(--runs-failed)">
          ✗ {activeRun.failure.kind} at Step &apos;{activeRun.failure.stepName}
          &apos;: {activeRun.failure.message}
        </div>
      )}
    </div>

    {/* Accordion Controls */}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-[11px] text-(--runs-muted)">
        Steps ({activeRun.steps.length})
      </span>
      <div className="flex items-center gap-1.5">
        <button
          className={ACTION_BUTTON_CLASS}
          data-runs-tui-control="true"
          onClick={() => {
            dispatch({ type: "expand-all" });
          }}
          type="button"
        >
          Expand all
        </button>
        <button
          className={ACTION_BUTTON_CLASS}
          data-runs-tui-control="true"
          onClick={() => {
            dispatch({ type: "collapse-all" });
          }}
          type="button"
        >
          Collapse all
        </button>
      </div>
    </div>

    {/* Fixed-Height Scrollable Accordion Tree */}
    <div className="h-[360px] min-w-0 overflow-y-auto rounded border border-(--runs-border) bg-(--runs-bg) p-2 sm:h-[380px]">
      <div className="space-y-0.5">
        {visibleRows.map((row, index) => {
          const isFocused = index === focusedNodeIndex;
          const indent = "  ".repeat(row.depth);
          const gutter = `${indent}  │ `;
          const metaSuffix = row.meta === undefined ? "" : `  [${row.meta}]`;

          return (
            <div className="min-w-0" key={row.id}>
              <button
                aria-expanded={row.collapsible ? row.expanded : undefined}
                aria-pressed={isFocused}
                className={cn(
                  "block w-full rounded px-1.5 py-0.5 text-left text-[11px] leading-relaxed break-words whitespace-pre-wrap transition-colors",
                  isFocused
                    ? "bg-(--runs-highlight) text-(--runs-bright)"
                    : "hover:bg-(--runs-panel)"
                )}
                onClick={() => {
                  if (row.collapsible) {
                    dispatch({ nodeId: row.id, type: "toggle-node" });
                  } else {
                    dispatch({ index, type: "focus-node" });
                  }
                }}
                onFocus={() => {
                  dispatch({ index, type: "focus-node" });
                }}
                style={isFocused ? undefined : { color: row.color }}
                type="button"
              >
                {`${indent}${row.chevron} ${row.label}${metaSuffix}`}
              </button>

              {row.bodyLines.map((line, lineIndex) => (
                <div
                  className="px-1.5 py-0.5 text-[11px] leading-relaxed break-words whitespace-pre-wrap"
                  key={`${row.id}:body:${lineIndex}`}
                  style={{ color: row.bodyColor }}
                >
                  {`${gutter}${line}`}
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  </div>
);

export const RunsTuiPreview = () => {
  const [state, setState] = useState(createInitialRunsTuiState);

  const dispatch = (action: RunsTuiAction) => {
    setState((prev) => reduceRunsTuiState(prev, action));
  };

  const activeRun = getSelectedPreviewRun(state);

  const visibleRows =
    state.view === "detail"
      ? buildVisibleAccordionRows(activeRun, state.expandedNodeIds)
      : [];

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented) {
      return;
    }

    if (
      TOOLBAR_PASSTHROUGH_KEYS.has(event.key) &&
      isNativeToolbarControl(event.target)
    ) {
      return;
    }

    const target =
      event.target instanceof HTMLElement
        ? {
            isContentEditable: event.target.isContentEditable,
            tagName: event.target.tagName,
          }
        : undefined;

    const result = handleRunsTuiKey(state, {
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      key: event.key,
      metaKey: event.metaKey,
      target,
    });

    if (result.handled) {
      event.preventDefault();
      setState(result.nextState);
    }
  };

  const handleViewChange = (value: string) => {
    if (value === "list" || value === "detail") {
      const view: RunsTuiViewMode = value;
      dispatch({ type: "set-view", view });
    }
  };

  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Focus-scoped TUI shortcuts live on the preview region; all rows and nodes inside are native <button> elements.
    <section
      aria-label="Interactive hopper runs terminal preview"
      className="min-w-0 overflow-hidden rounded-xl border border-(--runs-border) bg-(--runs-bg) font-mono text-xs text-(--runs-text) shadow-md outline-none focus-visible:ring-2 focus-visible:ring-(--runs-accent)"
      onKeyDown={handleKeyDown}
      // oxlint-disable-next-line jsx-a11y/no-redundant-roles -- Explicit region landmark required by spec.
      role="region"
      style={RUNS_TUI_CSS_VARS}
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Focusable terminal preview region for focus-scoped keyboard navigation.
      tabIndex={0}
    >
      {/* Top Scope Bar + View Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-(--runs-border) bg-(--runs-panel) px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Terminal
            aria-hidden="true"
            className="size-3.5 shrink-0 text-(--runs-accent)"
          />
          <span className="truncate text-(--runs-bright)">
            hopper runs · repo: acme/checkout ({RUNS_TUI_FIXTURE_RUNS.length}{" "}
            runs)
          </span>
        </div>

        <Tabs
          className="shrink-0"
          onValueChange={handleViewChange}
          value={state.view}
        >
          <TabsList className="h-auto gap-1 rounded-md border border-(--runs-border) bg-(--runs-bg) p-0.5">
            <TabsTrigger
              className={TABS_TRIGGER_CLASS}
              data-runs-tui-control="true"
              value="list"
            >
              List View
            </TabsTrigger>
            <TabsTrigger
              className={TABS_TRIGGER_CLASS}
              data-runs-tui-control="true"
              value="detail"
            >
              Detail Accordion
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {state.view === "list" ? (
        <RunsTuiListView
          activeRun={activeRun}
          dispatch={dispatch}
          selectedRunIndex={state.selectedRunIndex}
        />
      ) : (
        <RunsTuiDetailView
          activeRun={activeRun}
          dispatch={dispatch}
          focusedNodeIndex={state.focusedNodeIndex}
          visibleRows={visibleRows}
        />
      )}

      {/* Footer Key Hints */}
      <div className="border-t border-(--runs-border) bg-(--runs-panel) px-3 py-1.5 text-[10px] text-(--runs-muted)">
        {state.view === "list"
          ? "↑/↓/j/k select · Enter/Space inspect · --format json|yaml|md|toon"
          : "↑/↓/j/k move · Enter/Space/←/→ toggle · e/c expand/collapse all · Esc back"}
      </div>
    </section>
  );
};
