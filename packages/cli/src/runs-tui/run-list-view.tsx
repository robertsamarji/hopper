import type {
  ParsedRunsListQuery,
  ResolvedRunsScope,
  RunHeader,
  RunsEmptyState,
} from "@hopper/core";
import type { ReactNode } from "react";

import {
  computeRunsTableColumns,
  formatActiveFiltersSummary,
  formatRunsTableHeader,
  formatRunsTableRow,
  formatScopeLabel,
  PALETTE,
  statusColor,
  truncateLine,
} from "./layout.ts";
import {
  computeListWindow,
  formatPipelineStepStrip,
  formatPreviewMetadataLine,
} from "./state.ts";
import type { NoticeTone, PreviewState, TuiNotice } from "./state.ts";

export interface RunListViewProps {
  width: number;
  height: number;
  runs: readonly RunHeader[];
  selectedIndex: number;
  scope: ResolvedRunsScope;
  query: ParsedRunsListQuery;
  emptyState: RunsEmptyState;
  previewState: PreviewState;
  confirmDeleteId: string | null;
  notice: TuiNotice | null;
}

const noticeColor = (tone: NoticeTone): string => {
  switch (tone) {
    case "success": {
      return PALETTE.succeeded;
    }

    case "warning": {
      return PALETTE.warning;
    }

    case "error": {
      return PALETTE.failed;
    }

    default: {
      return PALETTE.textMuted;
    }
  }
};

const DRAWER_HEIGHT = 5;
const FOOTER_HEIGHT = 1;

const formatPreviewStepStrip = (previewState: PreviewState): string => {
  switch (previewState.status) {
    case "ready": {
      return formatPipelineStepStrip(previewState.run);
    }

    case "loading": {
      return "Loading steps…";
    }

    case "unavailable": {
      return "(step details unavailable)";
    }

    case "idle": {
      return "";
    }

    default: {
      return "";
    }
  }
};

export const RunListView = ({
  width,
  height,
  runs,
  selectedIndex,
  scope,
  query,
  emptyState,
  previewState,
  confirmDeleteId,
  notice,
}: RunListViewProps): ReactNode => {
  const outsideRepoFallback = scope.mode === "all-fallback";
  const scopeLabel = formatScopeLabel(scope);
  const filtersSummary = formatActiveFiltersSummary(query);

  const filterSuffix =
    filtersSummary.length > 0 ? `  ·  ${filtersSummary}` : "";

  const countLabel = `(${runs.length} ${runs.length === 1 ? "run" : "runs"})`;

  const innerWidth = Math.max(24, width - 4);
  const cols = computeRunsTableColumns(innerWidth, width);
  const headerRow = formatRunsTableHeader(cols);

  const scopeBarLines = notice === null ? 3 : 4;

  const { visibleCapacity, windowStart } = computeListWindow({
    totalRuns: runs.length,
    selectedIndex,
    terminalHeight: height,
    scopeBarLines,
    drawerLines: DRAWER_HEIGHT,
    footerLines: FOOTER_HEIGHT,
  });

  const visibleRuns = runs.slice(windowStart, windowStart + visibleCapacity);
  const highlighted = runs[selectedIndex] ?? null;

  const confirmingRun =
    confirmDeleteId === null
      ? null
      : (runs.find((run) => run.id === confirmDeleteId) ?? null);

  const pipelineStrip = formatPreviewStepStrip(previewState);

  const positionLabel =
    runs.length > 0 ? `${selectedIndex + 1}/${runs.length}` : "0/0";

  return (
    <box
      width="100%"
      height="100%"
      style={{ flexDirection: "column", backgroundColor: PALETTE.bg }}
    >
      {/* Top Scope Bar */}
      <box
        border
        width="100%"
        paddingLeft={1}
        paddingRight={1}
        style={{
          flexDirection: "column",
          flexShrink: 0,
          borderColor: outsideRepoFallback
            ? PALETTE.warning
            : PALETTE.borderActive,
          backgroundColor: PALETTE.bgPanel,
        }}
      >
        <text
          content={truncateLine(
            `hopper runs  ·  ${scopeLabel}${filterSuffix}  ${countLabel}`,
            innerWidth
          )}
          fg={outsideRepoFallback ? PALETTE.warning : PALETTE.textBright}
        />
        {notice === null ? null : (
          <text
            content={truncateLine(notice.text, innerWidth)}
            fg={noticeColor(notice.tone)}
          />
        )}
      </box>

      {/* Runs Table */}
      <box
        flexGrow={1}
        border
        width="100%"
        paddingLeft={1}
        paddingRight={1}
        style={{ flexDirection: "column", borderColor: PALETTE.border }}
      >
        {runs.length === 0 ? (
          <box paddingTop={1} style={{ flexDirection: "column", gap: 1 }}>
            {emptyState.lines.map((line, idx): ReactNode => (
              <text
                key={`empty-${emptyState.kind}-${line}`}
                content={truncateLine(line, innerWidth)}
                fg={idx === 0 ? PALETTE.textBright : PALETTE.textMuted}
              />
            ))}
            <text
              content={truncateLine(
                "Press [r] to reload or [q] to quit.",
                innerWidth
              )}
              fg={PALETTE.textMuted}
            />
          </box>
        ) : (
          <>
            <text
              content={truncateLine(headerRow, innerWidth)}
              fg={PALETTE.textMuted}
            />
            {visibleRuns.map((run, offset): ReactNode => {
              const absoluteIdx = windowStart + offset;
              const isSelected = absoluteIdx === selectedIndex;
              const isConfirming = confirmDeleteId === run.id;
              const rowText = formatRunsTableRow(run, cols);

              let bgColor: string | undefined;

              if (isConfirming) {
                bgColor = PALETTE.bgDanger;
              } else if (isSelected) {
                bgColor = PALETTE.bgHighlight;
              }

              return (
                <box
                  key={run.id}
                  width="100%"
                  style={{
                    flexShrink: 0,
                    backgroundColor: bgColor,
                  }}
                >
                  <text
                    content={truncateLine(rowText, innerWidth)}
                    fg={
                      isSelected || isConfirming
                        ? PALETTE.textBright
                        : statusColor(run.status)
                    }
                  />
                </box>
              );
            })}
          </>
        )}
      </box>

      {/* Fixed 5-Line Quick Preview Drawer OR Inline Delete Confirmation */}
      {confirmingRun === null ? (
        <box
          border
          height={DRAWER_HEIGHT}
          width="100%"
          paddingLeft={1}
          paddingRight={1}
          style={{
            flexDirection: "column",
            flexShrink: 0,
            borderColor: PALETTE.border,
            backgroundColor: PALETTE.bgPanel,
          }}
        >
          {highlighted === null ? (
            <text content="No Run selected." fg={PALETTE.textMuted} />
          ) : (
            <>
              <text
                content={truncateLine(
                  formatPreviewMetadataLine(highlighted),
                  innerWidth
                )}
                fg={PALETTE.textMuted}
              />
              <text
                content={truncateLine(`Steps: ${pipelineStrip}`, innerWidth)}
                fg={PALETTE.textBright}
              />
              <text
                content={truncateLine(
                  highlighted.failure === null
                    ? `Status: ${highlighted.status} · Press Enter to inspect Steps`
                    : `✗ ${highlighted.failure.kind}: ${highlighted.failure.message}`,
                  innerWidth
                )}
                fg={
                  highlighted.failure === null
                    ? PALETTE.textMuted
                    : PALETTE.failed
                }
              />
            </>
          )}
        </box>
      ) : (
        <box
          border
          height={DRAWER_HEIGHT}
          width="100%"
          paddingLeft={1}
          paddingRight={1}
          style={{
            flexDirection: "column",
            flexShrink: 0,
            borderColor: PALETTE.borderDanger,
            backgroundColor: PALETTE.bgDanger,
          }}
        >
          <text
            content={truncateLine(
              `DELETE RUN: ${confirmingRun.id} (${confirmingRun.repo} #${confirmingRun.issue.number} · ${confirmingRun.pipelineName})`,
              innerWidth
            )}
            fg={PALETTE.textBright}
          />
          {confirmingRun.status === "running" ? (
            <text
              content={truncateLine(
                "⚠ WARNING: This Run has status 'running' — deleting removes its record while the Pipeline may still be executing.",
                innerWidth
              )}
              fg={PALETTE.warning}
            />
          ) : (
            <text
              content={truncateLine(
                `Status: ${confirmingRun.status} · Issue: ${confirmingRun.issue.title}`,
                innerWidth
              )}
              fg={PALETTE.text}
            />
          )}
          <text
            content={truncateLine(
              "Press [y] to delete permanently   or   [n / Esc] to cancel",
              innerWidth
            )}
            fg={PALETTE.textBright}
          />
        </box>
      )}

      {/* Footer Key Hints */}
      <box
        width="100%"
        paddingLeft={1}
        paddingRight={1}
        style={{ flexShrink: 0, backgroundColor: PALETTE.bgPanel }}
      >
        <text
          content={truncateLine(
            `↑/↓/j/k select (${positionLabel})  Enter inspect  d/F4 delete  r reload  PgUp/PgDn/g/G jump  q quit`,
            Math.max(20, width - 2)
          )}
          fg={PALETTE.textMuted}
        />
      </box>
    </box>
  );
};
