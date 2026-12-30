import type { RunWithSteps } from "@hopper/core";
import type { ScrollBoxRenderable } from "@opentui/core";
import type { ReactNode, RefObject } from "react";

import type { DetailDisplayLine } from "./accordion.ts";
import {
  formatDetailHeaderContextLines,
  formatDetailHeaderMetaLine,
  PALETTE,
  statusColor,
  statusGlyph,
  truncateLine,
} from "./layout.ts";

export interface RunDetailViewProps {
  width: number;
  run: RunWithSteps;
  displayLines: readonly DetailDisplayLine[];
  cursorLine: number;
  isConfirmingDelete: boolean;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
}

export const RunDetailView = ({
  width,
  run,
  displayLines,
  cursorLine,
  isConfirmingDelete,
  scrollRef,
}: RunDetailViewProps): ReactNode => {
  const headerWidth = Math.max(24, width - 4);
  const headerContextLines = formatDetailHeaderContextLines(run);

  const stepFailureLabel =
    run.failure !== null && run.failure.stepName !== null
      ? ` at Step '${run.failure.stepName}'`
      : "";

  return (
    <box
      width="100%"
      height="100%"
      style={{ flexDirection: "column", backgroundColor: PALETTE.bg }}
    >
      {/* Sticky Run Header */}
      <box
        border
        width="100%"
        paddingLeft={1}
        paddingRight={1}
        style={{
          flexDirection: "column",
          flexShrink: 0,
          borderColor: PALETTE.borderActive,
          backgroundColor: PALETTE.bgPanel,
        }}
      >
        <text
          content={truncateLine(
            `${statusGlyph(run.status)} ${run.id}  ${run.repo}  #${run.issue.number} ${run.issue.title}`,
            headerWidth
          )}
          fg={statusColor(run.status)}
        />
        <text
          content={truncateLine(formatDetailHeaderMetaLine(run), headerWidth)}
          fg={PALETTE.textMuted}
        />
        {headerContextLines.map((line): ReactNode => (
          <text
            key={line}
            content={truncateLine(line, headerWidth)}
            fg={PALETTE.textMuted}
          />
        ))}
        {run.failure === null ? null : (
          <text
            content={truncateLine(
              `✗ ${run.failure.kind}${stepFailureLabel}: ${run.failure.message}`,
              headerWidth
            )}
            fg={PALETTE.failed}
          />
        )}
      </box>

      {/* Inline Delete Confirmation Banner under Sticky Header */}
      {isConfirmingDelete ? (
        <box
          border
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
              `Delete Run ${run.id} (${run.repo} #${run.issue.number})?  [y] Yes, delete   [n / Esc] Cancel`,
              headerWidth
            )}
            fg={PALETTE.textBright}
          />
          {run.status === "running" ? (
            <text
              content={truncateLine(
                "⚠ WARNING: This Run still has status 'running' — deleting removes active step records.",
                headerWidth
              )}
              fg={PALETTE.warning}
            />
          ) : null}
        </box>
      ) : null}

      {/* Scrollable Accordion Body */}
      <scrollbox
        ref={scrollRef}
        flexGrow={1}
        focused={false}
        scrollY
        viewportOptions={{ width: "100%" }}
        contentOptions={{ width: "100%" }}
        scrollbarOptions={{
          visible: true,
          trackOptions: {
            backgroundColor: PALETTE.bgPanel,
            foregroundColor: PALETTE.accent,
          },
        }}
        horizontalScrollbarOptions={{ visible: false }}
      >
        <box
          width="100%"
          paddingLeft={1}
          paddingRight={2}
          style={{ flexDirection: "column" }}
        >
          {displayLines.length === 0 ? (
            <text content="(no steps recorded)" fg={PALETTE.textMuted} />
          ) : (
            displayLines.map((line, idx): ReactNode => {
              const isSelected = idx === cursorLine;

              return (
                <box
                  key={line.key}
                  width="100%"
                  style={{
                    flexShrink: 0,
                    backgroundColor: isSelected
                      ? PALETTE.bgHighlight
                      : undefined,
                  }}
                >
                  <text
                    content={line.text}
                    fg={isSelected ? PALETTE.textBright : line.color}
                  />
                </box>
              );
            })
          )}
        </box>
      </scrollbox>

      {/* Footer Key Hints */}
      <box
        width="100%"
        paddingLeft={1}
        paddingRight={1}
        style={{ flexShrink: 0, backgroundColor: PALETTE.bgPanel }}
      >
        <text
          content={truncateLine(
            "↑/↓/j/k scroll  Tab/]/[ hop  Enter/Space/←/→ toggle  e/c all  PgUp/PgDn/Ctrl-d/u  d/F4 delete  r reload  Esc back  q quit",
            Math.max(20, width - 2)
          )}
          fg={PALETTE.textMuted}
        />
      </box>
    </box>
  );
};
