// THROWAWAY PROTOTYPE — Variant A: Full-Screen Drill-Down (List -> Accordion Step Tree)
// Tests: maximum horizontal space for <owner/repo> + titles, in-place inline deletion row,
// and a single-column collapsible Step -> Attempt -> Outcome Handler accordion document.

import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyEvent, ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import {
  formatDuration,
  formatTimestampShort,
  padRight,
  PALETTE,
  statusColor,
  statusGlyph,
  truncateLine,
  type CommandAttempt,
  type OutcomeHandlerRecord,
  type RunFixture,
  type StepVisit,
  type TruncatedText,
} from "./fixtures.ts";

export interface VariantProps {
  runs: RunFixture[];
  scopeLabel: string;
  outsideRepoFallback: boolean;
  emptyHeadline: string;
  emptyHint: string;
  lastNotice: string | null;
  onDeleteRun: (runId: string) => void;
  onModalStateChange: (blockingGlobalKeys: boolean) => void;
}

interface TreeRow {
  id: string;
  depth: number;
  collapsible: boolean;
  expanded: boolean;
  label: string;
  meta?: string;
  color: string;
  bodyLines?: string[];
  truncationBanner?: string;
}

const buildTruncationBanner = (val?: TruncatedText): string | undefined => {
  if (!val?.truncated) return undefined;
  return `⚠ truncated: omitted ${val.omittedChars.toLocaleString()} chars (showing 64 KiB cap)`;
};

const defaultExpandedForRun = (run: RunFixture): Set<string> => {
  const expanded = new Set<string>();
  for (const step of run.steps) {
    const autoExpand = step.status !== "succeeded";
    if (autoExpand) {
      expanded.add(step.id);
      if (step.kind === "prompt") {
        if (step.summarization?.status === "failed") {
          expanded.add(`${step.id}:summarization`);
          expanded.add(`${step.id}:response`);
        } else if (step.summary) {
          expanded.add(`${step.id}:summary`);
        } else if (step.response) {
          expanded.add(`${step.id}:response`);
        }
      } else {
        for (const attempt of step.attempts) {
          if (attempt.status !== "succeeded") {
            const attId = `${step.id}:att:${attempt.attempt}`;
            expanded.add(attId);
            if (attempt.stderr.text.length > 0) {
              expanded.add(`${attId}:stderr`);
            }
            if (attempt.outcomeHandler && attempt.outcomeHandler.kind !== "control") {
              expanded.add(`${attId}:handler`);
            }
          }
        }
      }
    }
  }
  return expanded;
};

const pushHandlerRows = (
  rows: TreeRow[],
  expanded: Set<string>,
  parentId: string,
  handler: OutcomeHandlerRecord,
) => {
  if (handler.kind === "control") {
    rows.push({
      id: `${parentId}:handler`,
      depth: 2,
      collapsible: false,
      expanded: false,
      label: `${handler.branch} -> ${handler.then}`,
      color: PALETTE.textMuted,
    });
    return;
  }

  const hId = `${parentId}:handler`;
  const isOpen = expanded.has(hId);
  const label =
    handler.kind === "prompt"
      ? `${handler.branch} [prompt] ${handler.name} -> ${handler.then}`
      : `${handler.branch} [command] ${handler.name}: ${handler.command} -> ${handler.then}`;
  const meta =
    handler.kind === "prompt"
      ? `${statusGlyph(handler.status)} ${handler.durationSeconds.toFixed(1)}s · ${handler.numTurns} turns`
      : `${statusGlyph(handler.status)} exit=${handler.exitCode ?? "null"} · ${formatDuration(handler.durationMs)}`;

  rows.push({
    id: hId,
    depth: 2,
    collapsible: true,
    expanded: isOpen,
    label,
    meta,
    color: statusColor(handler.status),
  });

  if (!isOpen) return;

  if (handler.kind === "prompt") {
    rows.push({
      id: `${hId}:response`,
      depth: 3,
      collapsible: false,
      expanded: true,
      label: `response (${handler.model}, conv=${handler.conversationId})`,
      color: PALETTE.text,
      bodyLines: handler.response.text.split("\n"),
      truncationBanner: buildTruncationBanner(handler.response),
    });
  } else {
    if (handler.stdout.text.length > 0) {
      rows.push({
        id: `${hId}:stdout`,
        depth: 3,
        collapsible: false,
        expanded: true,
        label: "stdout",
        color: PALETTE.text,
        bodyLines: handler.stdout.text.split("\n"),
        truncationBanner: buildTruncationBanner(handler.stdout),
      });
    }
    if (handler.stderr.text.length > 0) {
      rows.push({
        id: `${hId}:stderr`,
        depth: 3,
        collapsible: false,
        expanded: true,
        label: "stderr",
        color: PALETTE.failed,
        bodyLines: handler.stderr.text.split("\n"),
        truncationBanner: buildTruncationBanner(handler.stderr),
      });
    }
  }
};

const pushAttemptRows = (
  rows: TreeRow[],
  expanded: Set<string>,
  step: StepVisit & { kind: "command" },
  attempt: CommandAttempt,
) => {
  const attId = `${step.id}:att:${attempt.attempt}`;
  const isOpen = expanded.has(attId);
  const exitText = attempt.signal
    ? `signal=${attempt.signal}`
    : `exit=${attempt.exitCode ?? "running"}`;

  rows.push({
    id: attId,
    depth: 1,
    collapsible: true,
    expanded: isOpen,
    label: `Attempt ${attempt.attempt}/${step.attempts.length}: $ ${attempt.command}`,
    meta: `${statusGlyph(attempt.status)} ${exitText} · ${formatDuration(attempt.durationMs)}`,
    color: statusColor(attempt.status),
  });

  if (!isOpen) return;

  const stdoutId = `${attId}:stdout`;
  const stdoutOpen = expanded.has(stdoutId);
  const stdoutLines = attempt.stdout.text ? attempt.stdout.text.split("\n") : [];
  rows.push({
    id: stdoutId,
    depth: 2,
    collapsible: stdoutLines.length > 0,
    expanded: stdoutOpen,
    label: `stdout (${stdoutLines.length} lines${attempt.stdout.truncated ? ", TRUNCATED" : ""})`,
    color: attempt.stdout.truncated ? PALETTE.warning : PALETTE.text,
    bodyLines: stdoutOpen ? stdoutLines : undefined,
    truncationBanner: stdoutOpen ? buildTruncationBanner(attempt.stdout) : undefined,
  });

  const stderrId = `${attId}:stderr`;
  const stderrOpen = expanded.has(stderrId);
  const stderrLines = attempt.stderr.text ? attempt.stderr.text.split("\n") : [];
  rows.push({
    id: stderrId,
    depth: 2,
    collapsible: stderrLines.length > 0,
    expanded: stderrOpen,
    label: `stderr (${stderrLines.length} lines${attempt.stderr.truncated ? ", TRUNCATED" : ""})`,
    color: stderrLines.length > 0 ? PALETTE.failed : PALETTE.textMuted,
    bodyLines: stderrOpen ? stderrLines : undefined,
    truncationBanner: stderrOpen ? buildTruncationBanner(attempt.stderr) : undefined,
  });

  if (attempt.outcomeHandler) {
    pushHandlerRows(rows, expanded, attId, attempt.outcomeHandler);
  }
};

const buildAccordionRows = (run: RunFixture, expanded: Set<string>): TreeRow[] => {
  const rows: TreeRow[] = [];

  for (const step of run.steps) {
    const isOpen = expanded.has(step.id);
    const visitSuffix = step.visit > 1 ? ` (visit #${step.visit} via jump)` : "";
    const meta =
      step.kind === "prompt"
        ? `${statusGlyph(step.status)} prompt · ${step.model} · ${step.durationSeconds.toFixed(1)}s · ${step.transition}`
        : `${statusGlyph(step.status)} command · ${step.attempts.length} attempt${step.attempts.length === 1 ? "" : "s"} · ${formatDuration(step.durationMs)} · ${step.transition}`;

    rows.push({
      id: step.id,
      depth: 0,
      collapsible: true,
      expanded: isOpen,
      label: `Step: ${step.stepName}${visitSuffix}`,
      meta,
      color: statusColor(step.status),
    });

    if (!isOpen) continue;

    if (step.kind === "prompt") {
      const sourceLabel =
        step.promptSource.source === "file"
          ? `file:${step.promptSource.path}`
          : "inline";
      rows.push({
        id: `${step.id}:meta`,
        depth: 1,
        collapsible: false,
        expanded: false,
        label: `meta: perms=${step.permissions} · turns=${step.numTurns} · preamble=${step.includedPreamble ? "yes" : "no"} · source=${sourceLabel} · conv=${step.conversationId}`,
        color: PALETTE.textMuted,
      });

      if (step.summary) {
        const sumId = `${step.id}:summary`;
        const sumOpen = expanded.has(sumId);
        rows.push({
          id: sumId,
          depth: 1,
          collapsible: true,
          expanded: sumOpen,
          label: `Summary (model=${step.summarization?.model ?? "default"})`,
          color: PALETTE.accent,
          bodyLines: sumOpen ? step.summary.text.split("\n") : undefined,
          truncationBanner: sumOpen ? buildTruncationBanner(step.summary) : undefined,
        });
      }

      if (step.summarization?.status === "failed") {
        const errId = `${step.id}:summarization`;
        const errOpen = expanded.has(errId);
        rows.push({
          id: errId,
          depth: 1,
          collapsible: true,
          expanded: errOpen,
          label: `✗ Summarization failed (${step.summarization.model}, ${step.summarization.durationSeconds.toFixed(1)}s)`,
          color: PALETTE.failed,
          bodyLines: errOpen
            ? [
                `error: ${step.summarization.error ?? "unknown"}`,
                ...(step.summarization.stderr?.text
                  ? step.summarization.stderr.text.split("\n")
                  : []),
              ]
            : undefined,
        });
      }

      if (step.response) {
        const resId = `${step.id}:response`;
        const resOpen = expanded.has(resId);
        const lines = step.response.text.split("\n");
        rows.push({
          id: resId,
          depth: 1,
          collapsible: true,
          expanded: resOpen,
          label: `Response (${lines.length} lines${step.summarization?.status === "failed" ? " — main turn preserved" : ""})`,
          color: PALETTE.textBright,
          bodyLines: resOpen ? lines : undefined,
          truncationBanner: resOpen ? buildTruncationBanner(step.response) : undefined,
        });
      } else if (step.status === "running") {
        rows.push({
          id: `${step.id}:in-progress`,
          depth: 1,
          collapsible: false,
          expanded: false,
          label: "● Prompt turn currently running (no response persisted yet)",
          color: PALETTE.running,
        });
      }
    } else {
      for (const attempt of step.attempts) {
        pushAttemptRows(rows, expanded, step, attempt);
      }
    }
  }

  return rows;
};

export const VariantADrilldown = ({
  runs,
  scopeLabel,
  outsideRepoFallback,
  emptyHeadline,
  emptyHint,
  lastNotice,
  onDeleteRun,
  onModalStateChange,
}: VariantProps) => {
  const { width, height } = useTerminalDimensions();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [openedRunId, setOpenedRunId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [treeCursor, setTreeCursor] = useState(0);
  const [expandedNodes, setExpandedNodes] = useState<Set<string>>(() => new Set());
  const detailScrollRef = useRef<ScrollBoxRenderable>(null);

  useEffect(() => {
    onModalStateChange(confirmDeleteId !== null);
  }, [confirmDeleteId, onModalStateChange]);

  useEffect(() => {
    if (runs.length === 0) {
      setSelectedIndex(0);
      setOpenedRunId(null);
      setConfirmDeleteId(null);
      return;
    }
    if (selectedIndex >= runs.length) {
      setSelectedIndex(runs.length - 1);
    }
    if (openedRunId && !runs.some((r) => r.id === openedRunId)) {
      setOpenedRunId(null);
    }
  }, [runs, selectedIndex, openedRunId]);

  const openedRun = useMemo(
    () => runs.find((r) => r.id === openedRunId) ?? null,
    [runs, openedRunId],
  );

  const treeRows = useMemo(
    () => (openedRun ? buildAccordionRows(openedRun, expandedNodes) : []),
    [openedRun, expandedNodes],
  );

  useEffect(() => {
    if (treeRows.length > 0 && treeCursor >= treeRows.length) {
      setTreeCursor(treeRows.length - 1);
    }
  }, [treeRows.length, treeCursor]);

  const openRun = (run: RunFixture) => {
    setOpenedRunId(run.id);
    setExpandedNodes(defaultExpandedForRun(run));
    setTreeCursor(0);
    if (detailScrollRef.current) {
      detailScrollRef.current.scrollTop = 0;
    }
  };

  const toggleAllNodes = (expand: boolean) => {
    if (!openedRun) return;
    if (!expand) {
      setExpandedNodes(new Set());
      setTreeCursor(0);
      return;
    }
    const all = new Set<string>();
    for (const step of openedRun.steps) {
      all.add(step.id);
      if (step.kind === "prompt") {
        all.add(`${step.id}:summary`);
        all.add(`${step.id}:summarization`);
        all.add(`${step.id}:response`);
      } else {
        for (const att of step.attempts) {
          const attId = `${step.id}:att:${att.attempt}`;
          all.add(attId);
          all.add(`${attId}:stdout`);
          all.add(`${attId}:stderr`);
          all.add(`${attId}:handler`);
        }
      }
    }
    setExpandedNodes(all);
  };

  useKeyboard((key: KeyEvent) => {
    if (confirmDeleteId !== null) {
      if (key.name === "y" || key.sequence === "y" || key.sequence === "Y") {
        const deletingId = confirmDeleteId;
        setConfirmDeleteId(null);
        if (openedRunId === deletingId) {
          setOpenedRunId(null);
        }
        onDeleteRun(deletingId);
      } else if (
        key.name === "n" ||
        key.sequence === "n" ||
        key.sequence === "N" ||
        key.name === "escape"
      ) {
        setConfirmDeleteId(null);
      }
      return;
    }

    if (openedRun) {
      if (key.name === "escape" || key.name === "backspace") {
        setOpenedRunId(null);
        return;
      }
      if (key.name === "d" || key.name === "f4") {
        setConfirmDeleteId(openedRun.id);
        return;
      }
      if (key.name === "e") {
        toggleAllNodes(true);
        return;
      }
      if (key.name === "c") {
        toggleAllNodes(false);
        return;
      }
      if (key.name === "up" || key.name === "k") {
        setTreeCursor((cur) => Math.max(0, cur - 1));
        if (detailScrollRef.current) {
          detailScrollRef.current.scrollTop = Math.max(
            0,
            detailScrollRef.current.scrollTop - 1,
          );
        }
        return;
      }
      if (key.name === "down" || key.name === "j") {
        setTreeCursor((cur) => Math.min(Math.max(0, treeRows.length - 1), cur + 1));
        if (detailScrollRef.current) {
          detailScrollRef.current.scrollTop = detailScrollRef.current.scrollTop + 1;
        }
        return;
      }
      if (key.name === "pageup") {
        if (detailScrollRef.current) {
          detailScrollRef.current.scrollTop = Math.max(
            0,
            detailScrollRef.current.scrollTop - 10,
          );
        }
        return;
      }
      if (key.name === "pagedown") {
        if (detailScrollRef.current) {
          detailScrollRef.current.scrollTop = detailScrollRef.current.scrollTop + 10;
        }
        return;
      }
      const currentRow = treeRows[treeCursor];
      if (!currentRow || !currentRow.collapsible) return;

      if (
        key.name === "return" ||
        key.sequence === "\r" ||
        key.sequence === "\n" ||
        key.name === "space" ||
        key.sequence === " "
      ) {
        setExpandedNodes((prev) => {
          const next = new Set(prev);
          if (next.has(currentRow.id)) next.delete(currentRow.id);
          else next.add(currentRow.id);
          return next;
        });
      } else if (key.name === "right" || key.name === "l") {
        setExpandedNodes((prev) => {
          const next = new Set(prev);
          next.add(currentRow.id);
          return next;
        });
      } else if (key.name === "left" || key.name === "h") {
        setExpandedNodes((prev) => {
          const next = new Set(prev);
          next.delete(currentRow.id);
          return next;
        });
      }
      return;
    }

    // List mode
    if (runs.length === 0) return;
    if (key.name === "up" || key.name === "k") {
      setSelectedIndex((idx) => Math.max(0, idx - 1));
    } else if (key.name === "down" || key.name === "j") {
      setSelectedIndex((idx) => Math.min(runs.length - 1, idx + 1));
    } else if (key.name === "pageup") {
      setSelectedIndex((idx) => Math.max(0, idx - 8));
    } else if (key.name === "pagedown") {
      setSelectedIndex((idx) => Math.min(runs.length - 1, idx + 8));
    } else if (
      key.name === "return" ||
      key.sequence === "\r" ||
      key.sequence === "\n"
    ) {
      const target = runs[selectedIndex];
      if (target) openRun(target);
    } else if (key.name === "d" || key.name === "f4") {
      const target = runs[selectedIndex];
      if (target) setConfirmDeleteId(target.id);
    }
  });

  // Detail View (Accordion Step Tree)
  if (openedRun) {
    const isDeleting = confirmDeleteId === openedRun.id;
    return (
      <box
        flexGrow={1}
        width="100%"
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
              `${statusGlyph(openedRun.status)} ${openedRun.id}  ${openedRun.repo}  #${openedRun.issue.number} ${openedRun.issue.title}`,
              Math.max(20, width - 4),
            )}
            fg={statusColor(openedRun.status)}
          />
          <text
            content={truncateLine(
              `pipeline: ${openedRun.pipelineName} · conv: ${openedRun.conversation}${openedRun.sharedConversationId ? ` (${openedRun.sharedConversationId})` : ""} · duration: ${formatDuration(openedRun.durationMs)} · started: ${openedRun.startedAt}`,
              Math.max(20, width - 4),
            )}
            fg={PALETTE.textMuted}
          />
          {openedRun.failure ? (
            <text
              content={truncateLine(
                `✗ ${openedRun.failure.kind} at Step '${openedRun.failure.stepName}': ${openedRun.failure.message}`,
                Math.max(20, width - 4),
              )}
              fg={PALETTE.failed}
            />
          ) : null}
        </box>

        {isDeleting ? (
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
              content={`Delete Run ${openedRun.id} (${openedRun.repo} #${openedRun.issue.number})?  [y] Yes, delete   [n / Esc] Cancel`}
              fg={PALETTE.textBright}
            />
            {openedRun.status === "running" ? (
              <text
                content="⚠ WARNING: This Run still has status 'running'. Deleting it removes active step records."
                fg={PALETTE.warning}
              />
            ) : null}
          </box>
        ) : null}

        {/* Accordion Tree */}
        <scrollbox
          ref={detailScrollRef}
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
            paddingRight={1}
            style={{ flexDirection: "column" }}
          >
            {treeRows.map((row, idx) => {
              const selected = idx === treeCursor;
              const indent = "  ".repeat(row.depth);
              const chevron = row.collapsible
                ? row.expanded
                  ? "▾ "
                  : "▸ "
                : "· ";
              const headerLine = `${indent}${chevron}${row.label}${row.meta ? `  [${row.meta}]` : ""}`;
              return (
                <box key={row.id} width="100%" style={{ flexDirection: "column" }}>
                  <box
                    width="100%"
                    style={{
                      backgroundColor: selected ? PALETTE.bgHighlight : undefined,
                    }}
                  >
                    <text
                      content={truncateLine(headerLine, Math.max(20, width - 4))}
                      fg={selected ? PALETTE.textBright : row.color}
                    />
                  </box>
                  {row.truncationBanner ? (
                    <text
                      content={`${indent}    ${row.truncationBanner}`}
                      fg={PALETTE.warning}
                    />
                  ) : null}
                  {row.bodyLines
                    ? row.bodyLines.map((line, lineIdx) => (
                        <text
                          key={`${row.id}-line-${lineIdx}`}
                          content={truncateLine(
                            `${indent}    │ ${line}`,
                            Math.max(20, width - 4),
                          )}
                          fg={PALETTE.text}
                        />
                      ))
                    : null}
                </box>
              );
            })}
          </box>
        </scrollbox>

        {/* Action Hints */}
        <box
          width="100%"
          paddingLeft={1}
          paddingRight={1}
          style={{ flexShrink: 0, backgroundColor: PALETTE.bgPanel }}
        >
          <text
            content={truncateLine(
              "↑/↓ move  Enter/Space/←/→ toggle  e expand all  c collapse all  PgUp/PgDn scroll  d/F4 delete  Esc back to list",
              Math.max(20, width - 2),
            )}
            fg={PALETTE.textMuted}
          />
        </box>
      </box>
    );
  }

  // List View (Full-Width Table with In-Place Inline Delete Row)
  const contentWidth = Math.max(40, width - 4);
  const narrow = width < 96;
  const repoCol = narrow ? 18 : 23;
  const issueCol = narrow ? 6 : 7;
  const pipeCol = narrow ? 9 : 12;
  const durCol = 8;
  const timeCol = 11;
  const idCol = narrow ? 0 : 23;
  const fixedCols =
    3 + repoCol + 1 + issueCol + 1 + 1 + pipeCol + 1 + durCol + 1 + timeCol + (idCol > 0 ? idCol + 1 : 0);
  const titleCol = Math.max(8, contentWidth - fixedCols);

  const visibleCapacity = Math.max(
    3,
    height - (confirmDeleteId ? 11 : 8) - (lastNotice ? 1 : 0),
  );
  const windowStart = Math.max(
    0,
    Math.min(
      selectedIndex - Math.floor(visibleCapacity / 2),
      Math.max(0, runs.length - visibleCapacity),
    ),
  );
  const visibleRuns = runs.slice(windowStart, windowStart + visibleCapacity);

  const headerRow = `${padRight("ST", 2)} ${padRight("REPO", repoCol)} ${padRight("ISSUE", issueCol)} ${padRight("TITLE", titleCol)} ${padRight("PIPELINE", pipeCol)} ${padRight("DUR", durCol)} ${padRight("STARTED", timeCol)}${idCol > 0 ? ` ${padRight("RUN ID", idCol)}` : ""}`;

  return (
    <box
      flexGrow={1}
      width="100%"
      style={{ flexDirection: "column", backgroundColor: PALETTE.bg }}
    >
      {/* Header */}
      <box
        border
        width="100%"
        paddingLeft={1}
        paddingRight={1}
        style={{
          flexDirection: "column",
          flexShrink: 0,
          borderColor: outsideRepoFallback ? PALETTE.warning : PALETTE.borderActive,
          backgroundColor: PALETTE.bgPanel,
        }}
      >
        <text
          content={truncateLine(
            `hopper runs  ·  ${scopeLabel}  (${runs.length} run${runs.length === 1 ? "" : "s"})`,
            Math.max(20, width - 4),
          )}
          fg={outsideRepoFallback ? PALETTE.warning : PALETTE.textBright}
        />
        {lastNotice ? (
          <text content={truncateLine(lastNotice, Math.max(20, width - 4))} fg={PALETTE.succeeded} />
        ) : null}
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
          <box paddingTop={2} style={{ flexDirection: "column", gap: 1 }}>
            <text content={emptyHeadline} fg={PALETTE.textBright} />
            <text content={emptyHint} fg={PALETTE.textMuted} />
          </box>
        ) : (
          <>
            <text content={truncateLine(headerRow, contentWidth)} fg={PALETTE.textMuted} />
            {visibleRuns.map((run, offset) => {
              const absoluteIdx = windowStart + offset;
              const selected = absoluteIdx === selectedIndex;
              const confirming = confirmDeleteId === run.id;
              const line = `${statusGlyph(run.status)}  ${padRight(run.repo, repoCol)} ${padRight(`#${run.issue.number}`, issueCol)} ${padRight(run.issue.title, titleCol)} ${padRight(run.pipelineName, pipeCol)} ${padRight(formatDuration(run.durationMs), durCol)} ${padRight(formatTimestampShort(run.startedAt), timeCol)}${idCol > 0 ? ` ${padRight(run.id, idCol)}` : ""}`;
              return (
                <box key={run.id} width="100%" style={{ flexDirection: "column", flexShrink: 0 }}>
                  <box
                    width="100%"
                    style={{
                      backgroundColor: confirming
                        ? PALETTE.bgDanger
                        : selected
                          ? PALETTE.bgHighlight
                          : undefined,
                    }}
                  >
                    <text
                      content={truncateLine(line, contentWidth)}
                      fg={selected || confirming ? PALETTE.textBright : statusColor(run.status)}
                    />
                  </box>
                  {confirming ? (
                    <box
                      width="100%"
                      paddingLeft={2}
                      style={{
                        flexDirection: "column",
                        backgroundColor: PALETTE.bgDanger,
                      }}
                    >
                      <text
                        content={truncateLine(
                          `└─ Delete ${run.id} (${run.repo} #${run.issue.number})?  [y] Confirm delete   [n / Esc] Cancel`,
                          Math.max(20, contentWidth - 2),
                        )}
                        fg={PALETTE.textBright}
                      />
                      {run.status === "running" ? (
                        <text
                          content={truncateLine(
                            "   ⚠ WARNING: Run status is 'running' — may still be executing in another terminal!",
                            Math.max(20, contentWidth - 2),
                          )}
                          fg={PALETTE.warning}
                        />
                      ) : null}
                    </box>
                  ) : null}
                </box>
              );
            })}
          </>
        )}
      </box>

      {/* Footer Key Hints */}
      <box
        width="100%"
        paddingLeft={1}
        paddingRight={1}
        style={{ flexShrink: 0, backgroundColor: PALETTE.bgPanel }}
      >
        <text
          content={truncateLine(
            `↑/↓ select (${runs.length > 0 ? `${selectedIndex + 1}/${runs.length}` : "0/0"})  Enter inspect run  d/F4 delete highlighted  PgUp/PgDn jump  q quit`,
            Math.max(20, width - 2),
          )}
          fg={PALETTE.textMuted}
        />
      </box>
    </box>
  );
};
