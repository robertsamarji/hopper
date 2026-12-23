// THROWAWAY PROTOTYPE — Variant B: Split Master-Detail (Live Runs Sidebar + Auto-Expanded Step Cards)
// Tests: side-by-side triage without drill-down thrashing, live preview while confirming deletion,
// responsive collapse on narrow (<96 col) terminals, and per-step Summary/Response + stdout/stderr toggles.

import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyEvent, ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import {
  formatDuration,
  formatTimestampShort,
  PALETTE,
  statusColor,
  statusGlyph,
  truncateLine,
  type RunFixture,
} from "./fixtures.ts";
import type { VariantProps } from "./variant-a-drilldown.tsx";

type PaneFocus = "runs" | "detail";
type PromptViewMode = "summary" | "response" | "both";
type CommandStreamMode = "both" | "stdout" | "stderr";

export const VariantBSplit = ({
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
  const narrow = width < 96;

  const [selectedIndex, setSelectedIndex] = useState(0);
  const [focusPane, setFocusPane] = useState<PaneFocus>("runs");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [activeStepIdx, setActiveStepIdx] = useState(0);
  const [expandedSteps, setExpandedSteps] = useState<Set<string>>(() => new Set());
  const [promptMode, setPromptMode] = useState<PromptViewMode>("both");
  const [commandMode, setCommandMode] = useState<CommandStreamMode>("both");
  const detailScrollRef = useRef<ScrollBoxRenderable>(null);

  useEffect(() => {
    onModalStateChange(confirmDeleteId !== null);
  }, [confirmDeleteId, onModalStateChange]);

  useEffect(() => {
    if (runs.length === 0) {
      setSelectedIndex(0);
      setFocusPane("runs");
      setConfirmDeleteId(null);
      return;
    }
    if (selectedIndex >= runs.length) {
      setSelectedIndex(runs.length - 1);
    }
  }, [runs.length, selectedIndex]);

  const selectedRun: RunFixture | null = runs[selectedIndex] ?? null;

  // Auto-expand non-succeeded steps (or first step if all succeeded) when switching runs
  useEffect(() => {
    if (!selectedRun) return;
    const next = new Set<string>();
    for (const step of selectedRun.steps) {
      if (step.status !== "succeeded") next.add(step.id);
    }
    if (next.size === 0 && selectedRun.steps[0]) {
      next.add(selectedRun.steps[0].id);
    }
    setExpandedSteps(next);
    setActiveStepIdx(0);
    if (detailScrollRef.current) {
      detailScrollRef.current.scrollTop = 0;
    }
  }, [selectedRun?.id]);

  const sidebarWidth = narrow ? width : Math.max(34, Math.min(44, Math.floor(width * 0.37)));
  const detailWidth = narrow ? width : Math.max(40, width - sidebarWidth);

  useKeyboard((key: KeyEvent) => {
    if (confirmDeleteId !== null) {
      if (key.name === "y" || key.sequence === "y" || key.sequence === "Y") {
        const id = confirmDeleteId;
        setConfirmDeleteId(null);
        onDeleteRun(id);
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

    if (runs.length === 0 || !selectedRun) return;

    if (key.name === "tab") {
      setFocusPane((p) => (p === "runs" ? "detail" : "runs"));
      return;
    }

    if (key.name === "d" || key.name === "f4") {
      setConfirmDeleteId(selectedRun.id);
      return;
    }

    if (focusPane === "runs") {
      if (key.name === "up" || key.name === "k") {
        setSelectedIndex((idx) => Math.max(0, idx - 1));
      } else if (key.name === "down" || key.name === "j") {
        setSelectedIndex((idx) => Math.min(runs.length - 1, idx + 1));
      } else if (
        key.name === "right" ||
        key.name === "l" ||
        key.name === "return" ||
        key.sequence === "\r" ||
        key.sequence === "\n"
      ) {
        setFocusPane("detail");
      }
      return;
    }

    // Detail pane focused
    if (key.name === "left" || key.name === "h" || key.name === "escape" || key.name === "backspace") {
      setFocusPane("runs");
      return;
    }

    if (key.name === "n") {
      setActiveStepIdx((i) => Math.min(selectedRun.steps.length - 1, i + 1));
      return;
    }
    if (key.name === "p") {
      setActiveStepIdx((i) => Math.max(0, i - 1));
      return;
    }
    if (key.name === "up" || key.name === "k") {
      if (detailScrollRef.current) {
        detailScrollRef.current.scrollTop = Math.max(
          0,
          detailScrollRef.current.scrollTop - 2,
        );
      }
      return;
    }
    if (key.name === "down" || key.name === "j") {
      if (detailScrollRef.current) {
        detailScrollRef.current.scrollTop = detailScrollRef.current.scrollTop + 2;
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
    if (
      key.name === "return" ||
      key.sequence === "\r" ||
      key.sequence === "\n" ||
      key.name === "space" ||
      key.sequence === " "
    ) {
      const step = selectedRun.steps[activeStepIdx];
      if (!step) return;
      setExpandedSteps((prev) => {
        const next = new Set(prev);
        if (next.has(step.id)) next.delete(step.id);
        else next.add(step.id);
        return next;
      });
      return;
    }
    if (key.name === "s") {
      setPromptMode((m) =>
        m === "both" ? "summary" : m === "summary" ? "response" : "both",
      );
      return;
    }
    if (key.name === "o") {
      setCommandMode((m) =>
        m === "both" ? "stdout" : m === "stdout" ? "stderr" : "both",
      );
    }
  });

  // Two-line compact run list windowing
  const rowHeight = 2;
  const listCapacity = Math.max(
    2,
    Math.floor((height - (confirmDeleteId ? 12 : 8) - (lastNotice ? 1 : 0)) / rowHeight),
  );
  const listStart = Math.max(
    0,
    Math.min(
      selectedIndex - Math.floor(listCapacity / 2),
      Math.max(0, runs.length - listCapacity),
    ),
  );
  const visibleRuns = runs.slice(listStart, listStart + listCapacity);

  const renderRunsPane = () => {
    const innerW = Math.max(20, sidebarWidth - 4);
    const confirmingRun = confirmDeleteId
      ? runs.find((r) => r.id === confirmDeleteId) ?? null
      : null;

    return (
      <box
        border
        width={sidebarWidth}
        height="100%"
        style={{
          flexDirection: "column",
          borderColor:
            confirmingRun !== null
              ? PALETTE.borderDanger
              : focusPane === "runs"
                ? PALETTE.borderActive
                : PALETTE.border,
          backgroundColor: PALETTE.bg,
        }}
      >
        <box
          width="100%"
          paddingLeft={1}
          paddingRight={1}
          style={{ flexShrink: 0, backgroundColor: PALETTE.bgPanel }}
        >
          <text
            content={truncateLine(
              `Runs (${runs.length}) · ${focusPane === "runs" ? "ACTIVE" : "Tab to focus"}`,
              innerW,
            )}
            fg={focusPane === "runs" ? PALETTE.accent : PALETTE.textMuted}
          />
        </box>

        <box flexGrow={1} width="100%" style={{ flexDirection: "column" }}>
          {runs.length === 0 ? (
            <box padding={1} style={{ flexDirection: "column", gap: 1 }}>
              <text content={emptyHeadline} fg={PALETTE.textBright} />
              <text content={emptyHint} fg={PALETTE.textMuted} />
            </box>
          ) : (
            visibleRuns.map((run, offset) => {
              const absIdx = listStart + offset;
              const selected = absIdx === selectedIndex;
              const confirming = confirmDeleteId === run.id;
              const line1 = `${statusGlyph(run.status)} ${run.repo} #${run.issue.number} · ${formatDuration(run.durationMs)}`;
              const line2 = `  ${run.pipelineName} · ${run.id.slice(9)} · ${formatTimestampShort(run.startedAt)}`;
              return (
                <box
                  key={run.id}
                  width="100%"
                  paddingLeft={1}
                  paddingRight={1}
                  style={{
                    flexDirection: "column",
                    backgroundColor: confirming
                      ? PALETTE.bgDanger
                      : selected
                        ? PALETTE.bgHighlight
                        : undefined,
                  }}
                >
                  <text
                    content={truncateLine(line1, innerW)}
                    fg={selected || confirming ? PALETTE.textBright : statusColor(run.status)}
                  />
                  <text
                    content={truncateLine(line2, innerW)}
                    fg={selected || confirming ? PALETTE.text : PALETTE.textMuted}
                  />
                </box>
              );
            })
          )}
        </box>

        {/* Sticky inline delete strip in left pane (keeps right preview visible!) */}
        {confirmingRun ? (
          <box
            width="100%"
            paddingLeft={1}
            paddingRight={1}
            style={{
              flexDirection: "column",
              flexShrink: 0,
              backgroundColor: PALETTE.bgDanger,
            }}
          >
            <text
              content={truncateLine(
                `Delete ${confirmingRun.id}? [y] Yes  [n/Esc] No`,
                innerW,
              )}
              fg={PALETTE.textBright}
            />
            {confirmingRun.status === "running" ? (
              <text
                content={truncateLine("⚠ ACTIVE 'running' Run!", innerW)}
                fg={PALETTE.warning}
              />
            ) : null}
          </box>
        ) : null}
      </box>
    );
  };

  const renderDetailPane = () => {
    const innerW = Math.max(24, detailWidth - 4);
    if (!selectedRun) {
      return (
        <box
          border
          flexGrow={1}
          height="100%"
          padding={1}
          style={{ borderColor: PALETTE.border, backgroundColor: PALETTE.bg }}
        >
          <text content="No Run selected." fg={PALETTE.textMuted} />
        </box>
      );
    }

    return (
      <box
        border
        flexGrow={1}
        height="100%"
        style={{
          flexDirection: "column",
          borderColor:
            focusPane === "detail" ? PALETTE.borderActive : PALETTE.border,
          backgroundColor: PALETTE.bg,
        }}
      >
        {/* Run Summary Header */}
        <box
          width="100%"
          paddingLeft={1}
          paddingRight={1}
          style={{ flexDirection: "column", flexShrink: 0, backgroundColor: PALETTE.bgPanel }}
        >
          <text
            content={truncateLine(
              `${statusGlyph(selectedRun.status)} ${selectedRun.repo} #${selectedRun.issue.number}: ${selectedRun.issue.title}`,
              innerW,
            )}
            fg={statusColor(selectedRun.status)}
          />
          <text
            content={truncateLine(
              `ID: ${selectedRun.id} · pipeline: ${selectedRun.pipelineName} · conv: ${selectedRun.conversation} · prompt:[s]=${promptMode} cmd:[o]=${commandMode}`,
              innerW,
            )}
            fg={PALETTE.textMuted}
          />
          {selectedRun.failure ? (
            <text
              content={truncateLine(
                `✗ ${selectedRun.failure.kind} (${selectedRun.failure.stepName}): ${selectedRun.failure.message}`,
                innerW,
              )}
              fg={PALETTE.failed}
            />
          ) : null}
        </box>

        {/* Scrollable Step Cards */}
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
              foregroundColor:
                focusPane === "detail" ? PALETTE.accent : PALETTE.border,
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
            {selectedRun.steps.map((step, idx) => {
              const isSelected = focusPane === "detail" && idx === activeStepIdx;
              const isOpen = expandedSteps.has(step.id);
              const chevron = isOpen ? "▾" : "▸";
              const visitTag = step.visit > 1 ? ` (visit #${step.visit})` : "";

              return (
                <box
                  key={step.id}
                  border
                  width="100%"
                  paddingLeft={1}
                  paddingRight={1}
                  style={{
                    flexDirection: "column",
                    borderColor: isSelected
                      ? PALETTE.borderActive
                      : statusColor(step.status),
                  }}
                >
                  <text
                    content={truncateLine(
                      `${chevron} Step: ${step.stepName}${visitTag}  [${statusGlyph(step.status)} ${step.kind} · ${step.transition}]`,
                      Math.max(16, innerW - 4),
                    )}
                    fg={isSelected ? PALETTE.textBright : statusColor(step.status)}
                  />

                  {isOpen && step.kind === "prompt" ? (
                    <box style={{ flexDirection: "column" }}>
                      <text
                        content={truncateLine(
                          `model=${step.model} · turns=${step.numTurns} · ${step.durationSeconds.toFixed(1)}s · conv=${step.conversationId}`,
                          Math.max(16, innerW - 4),
                        )}
                        fg={PALETTE.textMuted}
                      />
                      {step.summarization?.status === "failed" ? (
                        <text
                          content={truncateLine(
                            `✗ Summarization failed: ${step.summarization.error ?? "unknown"}`,
                            Math.max(16, innerW - 4),
                          )}
                          fg={PALETTE.failed}
                        />
                      ) : null}
                      {(promptMode === "summary" || promptMode === "both") &&
                      step.summary ? (
                        <box style={{ flexDirection: "column" }}>
                          <text content="── Summary ──" fg={PALETTE.accent} />
                          {step.summary.text.split("\n").map((line, i) => (
                            <text
                              key={`sum-${i}`}
                              content={truncateLine(line, Math.max(16, innerW - 4))}
                              fg={PALETTE.text}
                            />
                          ))}
                        </box>
                      ) : null}
                      {(promptMode === "response" || promptMode === "both") &&
                      step.response ? (
                        <box style={{ flexDirection: "column" }}>
                          <text
                            content={`── Response (${step.response.text.split("\n").length} lines) ──`}
                            fg={PALETTE.textBright}
                          />
                          {step.response.text.split("\n").map((line, i) => (
                            <text
                              key={`res-${i}`}
                              content={truncateLine(line, Math.max(16, innerW - 4))}
                              fg={PALETTE.text}
                            />
                          ))}
                        </box>
                      ) : null}
                      {step.status === "running" && !step.response ? (
                        <text content="● Running…" fg={PALETTE.running} />
                      ) : null}
                    </box>
                  ) : null}

                  {isOpen && step.kind === "command" ? (
                    <box style={{ flexDirection: "column" }}>
                      {step.attempts.map((att) => (
                        <box key={att.attempt} style={{ flexDirection: "column" }}>
                          <text
                            content={truncateLine(
                              `Attempt ${att.attempt}/${step.attempts.length}: $ ${att.command} (${att.signal ? att.signal : `exit=${att.exitCode}`}, ${formatDuration(att.durationMs)})`,
                              Math.max(16, innerW - 4),
                            )}
                            fg={statusColor(att.status)}
                          />
                          {(commandMode === "both" || commandMode === "stdout") &&
                          att.stdout.text ? (
                            <box style={{ flexDirection: "column" }}>
                              <text
                                content={
                                  att.stdout.truncated
                                    ? `stdout (⚠ truncated: omitted ${att.stdout.omittedChars.toLocaleString()} chars):`
                                    : "stdout:"
                                }
                                fg={
                                  att.stdout.truncated
                                    ? PALETTE.warning
                                    : PALETTE.accent
                                }
                              />
                              {att.stdout.text.split("\n").map((line, i) => (
                                <text
                                  key={`out-${i}`}
                                  content={truncateLine(
                                    `  ${line}`,
                                    Math.max(16, innerW - 4),
                                  )}
                                  fg={PALETTE.text}
                                />
                              ))}
                            </box>
                          ) : null}
                          {(commandMode === "both" || commandMode === "stderr") &&
                          att.stderr.text ? (
                            <box style={{ flexDirection: "column" }}>
                              <text content="stderr:" fg={PALETTE.failed} />
                              {att.stderr.text.split("\n").map((line, i) => (
                                <text
                                  key={`err-${i}`}
                                  content={truncateLine(
                                    `  ${line}`,
                                    Math.max(16, innerW - 4),
                                  )}
                                  fg={PALETTE.failed}
                                />
                              ))}
                            </box>
                          ) : null}
                          {att.outcomeHandler &&
                          att.outcomeHandler.kind !== "control" ? (
                            <box style={{ flexDirection: "column" }}>
                              <text
                                content={truncateLine(
                                  `↳ ${att.outcomeHandler.branch} [${att.outcomeHandler.kind}] ${att.outcomeHandler.name} -> ${att.outcomeHandler.then}`,
                                  Math.max(16, innerW - 4),
                                )}
                                fg={PALETTE.warning}
                              />
                              {att.outcomeHandler.kind === "prompt"
                                ? att.outcomeHandler.response.text
                                    .split("\n")
                                    .map((line, i) => (
                                      <text
                                        key={`hp-${i}`}
                                        content={truncateLine(
                                          `    ${line}`,
                                          Math.max(16, innerW - 4),
                                        )}
                                        fg={PALETTE.text}
                                      />
                                    ))
                                : att.outcomeHandler.stdout.text
                                    .split("\n")
                                    .map((line, i) => (
                                      <text
                                        key={`hc-${i}`}
                                        content={truncateLine(
                                          `    ${line}`,
                                          Math.max(16, innerW - 4),
                                        )}
                                        fg={PALETTE.text}
                                      />
                                    ))}
                            </box>
                          ) : null}
                        </box>
                      ))}
                    </box>
                  ) : null}
                </box>
              );
            })}
          </box>
        </scrollbox>
      </box>
    );
  };

  return (
    <box
      flexGrow={1}
      width="100%"
      style={{ flexDirection: "column", backgroundColor: PALETTE.bg }}
    >
      {/* Top Banner */}
      <box
        width="100%"
        paddingLeft={1}
        paddingRight={1}
        style={{
          flexDirection: "row",
          flexShrink: 0,
          justifyContent: "space-between",
          backgroundColor: PALETTE.bgPanel,
        }}
      >
        <text
          content={truncateLine(
            `hopper runs  ·  ${scopeLabel}${narrow ? ` · [narrow: ${focusPane === "runs" ? "RUNS" : "DETAIL"}]` : ""}`,
            Math.max(20, width - 2),
          )}
          fg={outsideRepoFallback ? PALETTE.warning : PALETTE.textBright}
        />
      </box>
      {lastNotice ? (
        <box width="100%" paddingLeft={1} style={{ backgroundColor: PALETTE.bgPanel }}>
          <text content={truncateLine(lastNotice, Math.max(20, width - 2))} fg={PALETTE.succeeded} />
        </box>
      ) : null}

      {/* Main Split or Narrow Single-Pane Body */}
      <box flexGrow={1} width="100%" style={{ flexDirection: "row" }}>
        {narrow ? (
          focusPane === "runs" ? renderRunsPane() : renderDetailPane()
        ) : (
          <>
            {renderRunsPane()}
            {renderDetailPane()}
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
            focusPane === "runs"
              ? "↑/↓ browse (live preview)  →/Enter/Tab focus detail  d/F4 delete highlighted  q quit"
              : "↑/↓/PgUp/PgDn scroll  n/p next/prev step  Enter/Space fold step  s summary/resp  o stdout/stderr  ←/Esc runs  d delete",
            Math.max(20, width - 2),
          )}
          fg={PALETTE.textMuted}
        />
      </box>
    </box>
  );
};
