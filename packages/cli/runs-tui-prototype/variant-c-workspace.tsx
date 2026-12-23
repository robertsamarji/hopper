// THROWAWAY PROTOTYPE — Variant C: List + Preview Drawer -> Step Outline Rail + Output Pager
// Tests: dense full-width run table with bottom pipeline strip preview, then dedicated
// Step/Attempt/Handler outline rail on the left paired with an uninterrupted scrollable Output Pager on the right.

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
  type PromptStepVisit,
  type RunFixture,
  type StepVisit,
} from "./fixtures.ts";
import type { VariantProps } from "./variant-a-drilldown.tsx";

interface OutlineItem {
  id: string;
  label: string;
  color: string;
  title: string;
  subtitle: string;
  tabs: Array<{
    key: string;
    label: string;
    warning?: string;
    lines: string[];
    lineColor?: string;
  }>;
}

const buildPromptOutlineItem = (step: PromptStepVisit): OutlineItem => {
  const visitTag = step.visit > 1 ? ` #${step.visit}` : "";
  const tabs: OutlineItem["tabs"] = [];

  if (step.summary) {
    tabs.push({
      key: "summary",
      label: "Summary",
      warning: step.summary.truncated
        ? `⚠ truncated: omitted ${step.summary.omittedChars.toLocaleString()} chars`
        : undefined,
      lines: step.summary.text.split("\n"),
    });
  }

  if (step.summarization?.status === "failed") {
    tabs.push({
      key: "sum-err",
      label: "✗ Summarization Err",
      lines: [
        `Summarization model: ${step.summarization.model}`,
        `Duration: ${step.summarization.durationSeconds.toFixed(1)}s (${step.summarization.numTurns} turns)`,
        `Error: ${step.summarization.error ?? "unknown"}`,
        "",
        "--- stderr ---",
        ...(step.summarization.stderr?.text
          ? step.summarization.stderr.text.split("\n")
          : ["(empty)"]),
      ],
      lineColor: PALETTE.failed,
    });
  }

  if (step.response) {
    tabs.push({
      key: "response",
      label:
        step.summarization?.status === "failed"
          ? "Response (preserved)"
          : "Response",
      warning: step.response.truncated
        ? `⚠ truncated: omitted ${step.response.omittedChars.toLocaleString()} chars`
        : undefined,
      lines: step.response.text.split("\n"),
    });
  }

  const sourceText =
    step.promptSource.source === "file"
      ? `file (${step.promptSource.path})`
      : "inline";

  tabs.push({
    key: "meta",
    label: "Metadata",
    lines: [
      `Step: ${step.stepName}${visitTag}`,
      `Status: ${step.status}`,
      `Model: ${step.model}`,
      `Permissions: ${step.permissions}`,
      `Conversation ID: ${step.conversationId}`,
      `Turns: ${step.numTurns}`,
      `Duration: ${step.durationSeconds.toFixed(1)}s`,
      `Included Preamble: ${step.includedPreamble ? "yes" : "no"}`,
      `Prompt Source: ${sourceText}`,
      `Transition: ${step.transition}`,
    ],
  });

  if (step.status === "running" && !step.response) {
    tabs.unshift({
      key: "live",
      label: "Status",
      lines: [
        "● This prompt Step is currently running.",
        `Started turn on ${step.model} (${step.numTurns} turns elapsed so far).`,
      ],
      lineColor: PALETTE.running,
    });
  }

  return {
    id: step.id,
    label: `${statusGlyph(step.status)} Step: ${step.stepName}${visitTag}`,
    color: statusColor(step.status),
    title: `Step: ${step.stepName}${visitTag} (prompt)`,
    subtitle: `${step.model} · ${step.durationSeconds.toFixed(1)}s · ${step.numTurns} turns · ${step.transition}`,
    tabs,
  };
};

const buildHandlerOutlineItem = (
  parentId: string,
  handler: OutcomeHandlerRecord,
): OutlineItem | null => {
  if (handler.kind === "control") return null;

  if (handler.kind === "prompt") {
    return {
      id: `${parentId}:handler`,
      label: `    └─ ${statusGlyph(handler.status)} ${handler.branch}: ${handler.name}`,
      color: statusColor(handler.status),
      title: `${handler.branch} Outcome Handler: ${handler.name} (prompt -> ${handler.then})`,
      subtitle: `${handler.model} · ${handler.durationSeconds.toFixed(1)}s · conv=${handler.conversationId}`,
      tabs: [
        {
          key: "response",
          label: "Response",
          lines: handler.response.text.split("\n"),
        },
      ],
    };
  }

  return {
    id: `${parentId}:handler`,
    label: `    └─ ${statusGlyph(handler.status)} ${handler.branch}: ${handler.name}`,
    color: statusColor(handler.status),
    title: `${handler.branch} Outcome Handler: ${handler.name} (command -> ${handler.then})`,
    subtitle: `$ ${handler.command} · exit=${handler.exitCode ?? "null"} · ${formatDuration(handler.durationMs)}`,
    tabs: [
      {
        key: "stdout",
        label: `stdout (${handler.stdout.text ? handler.stdout.text.split("\n").length : 0})`,
        lines: handler.stdout.text ? handler.stdout.text.split("\n") : ["(empty)"],
      },
      {
        key: "stderr",
        label: `stderr (${handler.stderr.text ? handler.stderr.text.split("\n").length : 0})`,
        lines: handler.stderr.text ? handler.stderr.text.split("\n") : ["(empty)"],
        lineColor: handler.stderr.text ? PALETTE.failed : PALETTE.textMuted,
      },
    ],
  };
};

const buildAttemptOutlineItem = (
  step: StepVisit & { kind: "command" },
  att: CommandAttempt,
  isLast: boolean,
): OutlineItem => {
  const branch = isLast ? "└─" : "├─";
  const stdoutLines = att.stdout.text ? att.stdout.text.split("\n") : ["(empty)"];
  const stderrLines = att.stderr.text ? att.stderr.text.split("\n") : ["(empty)"];
  const hasStderr = att.stderr.text.length > 0;

  const tabs: OutlineItem["tabs"] = [
    {
      key: "stdout",
      label: `stdout (${att.stdout.text ? stdoutLines.length : 0}${att.stdout.truncated ? "!" : ""})`,
      warning: att.stdout.truncated
        ? `⚠ truncated: omitted ${att.stdout.omittedChars.toLocaleString()} chars (showing 64 KiB tail)`
        : undefined,
      lines: stdoutLines,
    },
    {
      key: "stderr",
      label: `stderr (${hasStderr ? stderrLines.length : 0})`,
      warning: att.stderr.truncated
        ? `⚠ truncated: omitted ${att.stderr.omittedChars.toLocaleString()} chars (showing 64 KiB tail)`
        : undefined,
      lines: stderrLines,
      lineColor: hasStderr ? PALETTE.failed : PALETTE.textMuted,
    },
  ];

  // Prioritize stderr tab first when attempt failed and stderr is non-empty
  if (att.status === "failed" && hasStderr) {
    tabs.reverse();
  }

  return {
    id: `${step.id}:att:${att.attempt}`,
    label: `  ${branch} ${statusGlyph(att.status)} Attempt ${att.attempt}/${step.attempts.length}`,
    color: statusColor(att.status),
    title: `Step: ${step.stepName} · Attempt ${att.attempt}/${step.attempts.length}`,
    subtitle: `$ ${att.command} · ${att.signal ? `signal=${att.signal}` : `exit=${att.exitCode}`} · ${formatDuration(att.durationMs)}`,
    tabs,
  };
};

const buildOutlineItems = (run: RunFixture): OutlineItem[] => {
  const items: OutlineItem[] = [];
  for (const step of run.steps) {
    if (step.kind === "prompt") {
      items.push(buildPromptOutlineItem(step));
      continue;
    }

    const visitTag = step.visit > 1 ? ` (visit #${step.visit})` : "";
    items.push({
      id: step.id,
      label: `${statusGlyph(step.status)} Step: ${step.stepName}${visitTag}`,
      color: statusColor(step.status),
      title: `Step: ${step.stepName}${visitTag} (command overview)`,
      subtitle: `${step.attempts.length} attempt${step.attempts.length === 1 ? "" : "s"} · ${formatDuration(step.durationMs)} · ${step.transition}`,
      tabs: [
        {
          key: "overview",
          label: "Attempts Overview",
          lines: step.attempts.map(
            (att) =>
              `${statusGlyph(att.status)} Attempt ${att.attempt}: $ ${att.command}  [${att.signal ?? `exit=${att.exitCode}`}, ${formatDuration(att.durationMs)}]${att.outcomeHandler ? ` -> ${att.outcomeHandler.branch}: ${att.outcomeHandler.then}` : ""}`,
          ),
        },
      ],
    });

    step.attempts.forEach((att, idx) => {
      items.push(buildAttemptOutlineItem(step, att, idx === step.attempts.length - 1));
      if (att.outcomeHandler) {
        const hItem = buildHandlerOutlineItem(`${step.id}:att:${att.attempt}`, att.outcomeHandler);
        if (hItem) items.push(hItem);
      }
    });
  }
  return items;
};

export const VariantCWorkspace = ({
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
  const [openedRunId, setOpenedRunId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [outlineIdx, setOutlineIdx] = useState(0);
  const [tabIdx, setTabIdx] = useState(0);
  const [inspectorFocus, setInspectorFocus] = useState<"outline" | "pager">("outline");
  const pagerScrollRef = useRef<ScrollBoxRenderable>(null);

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

  const outlineItems = useMemo(
    () => (openedRun ? buildOutlineItems(openedRun) : []),
    [openedRun],
  );

  const currentItem = outlineItems[outlineIdx] ?? null;
  const currentTab = currentItem?.tabs[tabIdx] ?? currentItem?.tabs[0] ?? null;

  useEffect(() => {
    setTabIdx(0);
    if (pagerScrollRef.current) {
      pagerScrollRef.current.scrollTop = 0;
    }
  }, [outlineIdx, openedRunId]);

  useKeyboard((key: KeyEvent) => {
    if (confirmDeleteId !== null) {
      if (key.name === "y" || key.sequence === "y" || key.sequence === "Y") {
        const id = confirmDeleteId;
        setConfirmDeleteId(null);
        if (openedRunId === id) setOpenedRunId(null);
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

    if (openedRun) {
      if (key.name === "d" || key.name === "f4") {
        setConfirmDeleteId(openedRun.id);
        return;
      }

      if (key.name === "tab") {
        setInspectorFocus((f) => (f === "outline" ? "pager" : "outline"));
        return;
      }

      if (key.name === "s" && currentItem && currentItem.tabs.length > 1) {
        setTabIdx((t) => (t + 1) % currentItem.tabs.length);
        if (pagerScrollRef.current) pagerScrollRef.current.scrollTop = 0;
        return;
      }

      if (key.sequence === "1" || key.sequence === "2" || key.sequence === "3") {
        const targetTab = Number(key.sequence) - 1;
        if (currentItem && targetTab < currentItem.tabs.length) {
          setTabIdx(targetTab);
          if (pagerScrollRef.current) pagerScrollRef.current.scrollTop = 0;
        }
        return;
      }

      if (inspectorFocus === "outline") {
        if (key.name === "escape" || key.name === "backspace") {
          setOpenedRunId(null);
          return;
        }
        if (key.name === "up" || key.name === "k") {
          setOutlineIdx((i) => Math.max(0, i - 1));
        } else if (key.name === "down" || key.name === "j") {
          setOutlineIdx((i) => Math.min(Math.max(0, outlineItems.length - 1), i + 1));
        } else if (
          key.name === "right" ||
          key.name === "l" ||
          key.name === "return" ||
          key.sequence === "\r" ||
          key.sequence === "\n"
        ) {
          setInspectorFocus("pager");
        }
        return;
      }

      // Output Pager focused
      if (key.name === "left" || key.name === "h" || key.name === "escape") {
        setInspectorFocus("outline");
        return;
      }
      if (key.name === "up" || key.name === "k") {
        if (pagerScrollRef.current) {
          pagerScrollRef.current.scrollTop = Math.max(
            0,
            pagerScrollRef.current.scrollTop - 1,
          );
        }
      } else if (key.name === "down" || key.name === "j") {
        if (pagerScrollRef.current) {
          pagerScrollRef.current.scrollTop = pagerScrollRef.current.scrollTop + 1;
        }
      } else if (key.name === "pageup") {
        if (pagerScrollRef.current) {
          pagerScrollRef.current.scrollTop = Math.max(
            0,
            pagerScrollRef.current.scrollTop - 12,
          );
        }
      } else if (key.name === "pagedown") {
        if (pagerScrollRef.current) {
          pagerScrollRef.current.scrollTop = pagerScrollRef.current.scrollTop + 12;
        }
      } else if (key.name === "g" && !key.shift) {
        if (pagerScrollRef.current) pagerScrollRef.current.scrollTop = 0;
      } else if ((key.name === "g" && key.shift) || key.name === "G") {
        if (pagerScrollRef.current && currentTab) {
          pagerScrollRef.current.scrollTop = Math.max(0, currentTab.lines.length - 1);
        }
      }
      return;
    }

    // List + Preview Drawer mode
    if (runs.length === 0) return;
    if (key.name === "up" || key.name === "k") {
      setSelectedIndex((idx) => Math.max(0, idx - 1));
    } else if (key.name === "down" || key.name === "j") {
      setSelectedIndex((idx) => Math.min(runs.length - 1, idx + 1));
    } else if (
      key.name === "return" ||
      key.sequence === "\r" ||
      key.sequence === "\n"
    ) {
      const target = runs[selectedIndex];
      if (!target) return;
      const items = buildOutlineItems(target);
      // Jump directly to first failing/running item if present
      const firstInteresting = items.findIndex((item) => item.color !== PALETTE.succeeded);
      setOpenedRunId(target.id);
      setOutlineIdx(firstInteresting >= 0 ? firstInteresting : 0);
      setInspectorFocus("outline");
    } else if (key.name === "d" || key.name === "f4") {
      const target = runs[selectedIndex];
      if (target) setConfirmDeleteId(target.id);
    }
  });

  // Inspector Mode: Step Outline Rail + Full-Height Output Pager
  if (openedRun) {
    const railWidth = narrow ? width : Math.max(30, Math.min(36, Math.floor(width * 0.31)));
    const pagerWidth = narrow ? width : Math.max(40, width - railWidth);
    const isDeleting = confirmDeleteId === openedRun.id;

    return (
      <box
        flexGrow={1}
        width="100%"
        style={{ flexDirection: "column", backgroundColor: PALETTE.bg }}
      >
        {/* Compact Run Top Bar */}
        <box
          width="100%"
          paddingLeft={1}
          paddingRight={1}
          style={{ flexDirection: "column", flexShrink: 0, backgroundColor: PALETTE.bgPanel }}
        >
          <text
            content={truncateLine(
              `${statusGlyph(openedRun.status)} ${openedRun.id}  ·  ${openedRun.repo} #${openedRun.issue.number} ${openedRun.issue.title}`,
              Math.max(20, width - 2),
            )}
            fg={statusColor(openedRun.status)}
          />
          {openedRun.failure ? (
            <text
              content={truncateLine(
                `✗ ${openedRun.failure.kind} at '${openedRun.failure.stepName}': ${openedRun.failure.message}`,
                Math.max(20, width - 2),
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
              content={`Delete Run ${openedRun.id} (${openedRun.repo} #${openedRun.issue.number})?  [y] Confirm   [n / Esc] Cancel`}
              fg={PALETTE.textBright}
            />
            {openedRun.status === "running" ? (
              <text
                content="⚠ WARNING: Run status is 'running' — deleting an active Run removes its persisted steps."
                fg={PALETTE.warning}
              />
            ) : null}
          </box>
        ) : null}

        {/* Split Outline Rail + Output Pager */}
        <box flexGrow={1} width="100%" style={{ flexDirection: "row" }}>
          {(!narrow || inspectorFocus === "outline") ? (
            <box
              border
              width={railWidth}
              height="100%"
              style={{
                flexDirection: "column",
                borderColor:
                  inspectorFocus === "outline"
                    ? PALETTE.borderActive
                    : PALETTE.border,
              }}
            >
              <box
                width="100%"
                paddingLeft={1}
                style={{ backgroundColor: PALETTE.bgPanel }}
              >
                <text
                  content="Execution Outline"
                  fg={
                    inspectorFocus === "outline"
                      ? PALETTE.accent
                      : PALETTE.textMuted
                  }
                />
              </box>
              <box flexGrow={1} width="100%" style={{ flexDirection: "column" }}>
                {outlineItems.map((item, idx) => {
                  const selected = idx === outlineIdx;
                  return (
                    <box
                      key={item.id}
                      width="100%"
                      paddingLeft={1}
                      paddingRight={1}
                      style={{
                        backgroundColor: selected
                          ? PALETTE.bgHighlight
                          : undefined,
                      }}
                    >
                      <text
                        content={truncateLine(
                          item.label,
                          Math.max(12, railWidth - 4),
                        )}
                        fg={selected ? PALETTE.textBright : item.color}
                      />
                    </box>
                  );
                })}
              </box>
            </box>
          ) : null}

          {(!narrow || inspectorFocus === "pager") ? (
            <box
              border
              flexGrow={1}
              height="100%"
              style={{
                flexDirection: "column",
                borderColor:
                  inspectorFocus === "pager"
                    ? PALETTE.borderActive
                    : PALETTE.border,
              }}
            >
              {currentItem && currentTab ? (
                <>
                  {/* Output Header & Tab Strip */}
                  <box
                    width="100%"
                    paddingLeft={1}
                    paddingRight={1}
                    style={{
                      flexDirection: "column",
                      flexShrink: 0,
                      backgroundColor: PALETTE.bgPanel,
                    }}
                  >
                    <text
                      content={truncateLine(
                        currentItem.title,
                        Math.max(16, pagerWidth - 4),
                      )}
                      fg={PALETTE.textBright}
                    />
                    <text
                      content={truncateLine(
                        currentItem.subtitle,
                        Math.max(16, pagerWidth - 4),
                      )}
                      fg={PALETTE.textMuted}
                    />
                    <box style={{ flexDirection: "row", gap: 2 }}>
                      {currentItem.tabs.map((tab, idx) => (
                        <text
                          key={tab.key}
                          content={
                            idx === tabIdx
                              ? `[${idx + 1}:${tab.label}]`
                              : ` ${idx + 1}:${tab.label} `
                          }
                          fg={
                            idx === tabIdx ? PALETTE.accent : PALETTE.textMuted
                          }
                        />
                      ))}
                    </box>
                    {currentTab.warning ? (
                      <text
                        content={truncateLine(
                          currentTab.warning,
                          Math.max(16, pagerWidth - 4),
                        )}
                        fg={PALETTE.warning}
                      />
                    ) : null}
                  </box>

                  {/* Full-Height Line-Numbered Scrollable Output */}
                  <scrollbox
                    ref={pagerScrollRef}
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
                          inspectorFocus === "pager"
                            ? PALETTE.accent
                            : PALETTE.border,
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
                      {currentTab.lines.map((line, i) => {
                        const ln = String(i + 1).padStart(
                          String(currentTab.lines.length).length,
                          " ",
                        );
                        return (
                          <text
                            key={`p-${i}`}
                            content={truncateLine(
                              `${ln} │ ${line}`,
                              Math.max(16, pagerWidth - 4),
                            )}
                            fg={currentTab.lineColor ?? PALETTE.text}
                          />
                        );
                      })}
                    </box>
                  </scrollbox>
                </>
              ) : null}
            </box>
          ) : null}
        </box>

        {/* Inspector Footer */}
        <box
          width="100%"
          paddingLeft={1}
          paddingRight={1}
          style={{ flexShrink: 0, backgroundColor: PALETTE.bgPanel }}
        >
          <text
            content={truncateLine(
              inspectorFocus === "outline"
                ? "↑/↓ step/attempt  →/Enter/Tab focus pager  1/2/3 or s switch output tab  d/F4 delete  Esc back to list"
                : "↑/↓/PgUp/PgDn scroll output  g/G top/bottom  1/2/3 or s switch tab  ←/Esc outline  d/F4 delete",
              Math.max(20, width - 2),
            )}
            fg={PALETTE.textMuted}
          />
        </box>
      </box>
    );
  }

  // List Mode + Quick Preview Drawer at Bottom
  const highlighted = runs[selectedIndex] ?? null;
  const confirmingRun = confirmDeleteId
    ? runs.find((r) => r.id === confirmDeleteId) ?? null
    : null;
  const contentWidth = Math.max(40, width - 4);
  const repoCol = narrow ? 18 : 23;
  const issueCol = 6;
  const pipeCol = narrow ? 9 : 11;
  const durCol = 8;
  const timeCol = 11;
  const titleCol = Math.max(
    8,
    contentWidth - (3 + repoCol + 1 + issueCol + 1 + 1 + pipeCol + 1 + durCol + 1 + timeCol),
  );

  const listCapacity = Math.max(3, height - 13);
  const listStart = Math.max(
    0,
    Math.min(
      selectedIndex - Math.floor(listCapacity / 2),
      Math.max(0, runs.length - listCapacity),
    ),
  );
  const visibleRuns = runs.slice(listStart, listStart + listCapacity);

  const pipelineStrip = highlighted
    ? highlighted.steps
        .map((s) => {
          const visit = s.visit > 1 ? `#${s.visit}` : "";
          const attempts =
            s.kind === "command" && s.attempts.length > 1
              ? `(×${s.attempts.length})`
              : "";
          return `${statusGlyph(s.status)} ${s.stepName}${visit}${attempts}`;
        })
        .join("  →  ")
    : "";

  return (
    <box
      flexGrow={1}
      width="100%"
      style={{ flexDirection: "column", backgroundColor: PALETTE.bg }}
    >
      {/* Top Scope Bar */}
      <box
        width="100%"
        paddingLeft={1}
        paddingRight={1}
        style={{ flexShrink: 0, backgroundColor: PALETTE.bgPanel }}
      >
        <text
          content={truncateLine(
            `hopper runs  ·  ${scopeLabel}  (${runs.length} runs)${lastNotice ? `  ·  ${lastNotice}` : ""}`,
            Math.max(20, width - 2),
          )}
          fg={outsideRepoFallback ? PALETTE.warning : PALETTE.textBright}
        />
      </box>

      {/* Dense Run List */}
      <box
        border
        flexGrow={1}
        width="100%"
        paddingLeft={1}
        paddingRight={1}
        style={{ flexDirection: "column", borderColor: PALETTE.borderActive }}
      >
        {runs.length === 0 ? (
          <box paddingTop={2} style={{ flexDirection: "column", gap: 1 }}>
            <text content={emptyHeadline} fg={PALETTE.textBright} />
            <text content={emptyHint} fg={PALETTE.textMuted} />
          </box>
        ) : (
          <>
            <text
              content={truncateLine(
                `${padRight("ST", 2)} ${padRight("REPO", repoCol)} ${padRight("ISSUE", issueCol)} ${padRight("TITLE", titleCol)} ${padRight("PIPE", pipeCol)} ${padRight("DUR", durCol)} ${padRight("STARTED", timeCol)}`,
                contentWidth,
              )}
              fg={PALETTE.textMuted}
            />
            {visibleRuns.map((run, offset) => {
              const absIdx = listStart + offset;
              const selected = absIdx === selectedIndex;
              const line = `${statusGlyph(run.status)}  ${padRight(run.repo, repoCol)} ${padRight(`#${run.issue.number}`, issueCol)} ${padRight(run.issue.title, titleCol)} ${padRight(run.pipelineName, pipeCol)} ${padRight(formatDuration(run.durationMs), durCol)} ${padRight(formatTimestampShort(run.startedAt), timeCol)}`;
              return (
                <box
                  key={run.id}
                  width="100%"
                  style={{
                    backgroundColor:
                      confirmDeleteId === run.id
                        ? PALETTE.bgDanger
                        : selected
                          ? PALETTE.bgHighlight
                          : undefined,
                  }}
                >
                  <text
                    content={truncateLine(line, contentWidth)}
                    fg={
                      selected || confirmDeleteId === run.id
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

      {/* Bottom Quick Preview Drawer OR Inline Delete Confirmation Bar */}
      {confirmingRun ? (
        <box
          border
          height={5}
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
              contentWidth,
            )}
            fg={PALETTE.textBright}
          />
          {confirmingRun.status === "running" ? (
            <text
              content="⚠ WARNING: This Run has status 'running' — confirm it is no longer executing before deleting."
              fg={PALETTE.warning}
            />
          ) : (
            <text
              content={`Steps to cascade-delete: ${confirmingRun.steps.length} step visit(s)`}
              fg={PALETTE.text}
            />
          )}
          <text content="Press [y] to delete permanently   or   [n / Esc] to cancel" fg={PALETTE.textBright} />
        </box>
      ) : (
        <box
          border
          height={5}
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
          {highlighted ? (
            <>
              <text
                content={truncateLine(
                  `Preview · ${highlighted.id} · conv=${highlighted.conversation} · labels=${highlighted.issue.labels.join(", ") || "none"}`,
                  contentWidth,
                )}
                fg={PALETTE.textMuted}
              />
              <text
                content={truncateLine(`Steps: ${pipelineStrip}`, contentWidth)}
                fg={PALETTE.textBright}
              />
              <text
                content={truncateLine(
                  highlighted.failure
                    ? `✗ ${highlighted.failure.kind}: ${highlighted.failure.message}`
                    : `Status: ${highlighted.status} · Press Enter for Step Outline + Output Pager`,
                  contentWidth,
                )}
                fg={highlighted.failure ? PALETTE.failed : PALETTE.textMuted}
              />
            </>
          ) : (
            <text content="No Run highlighted." fg={PALETTE.textMuted} />
          )}
        </box>
      )}

      {/* Footer */}
      <box
        width="100%"
        paddingLeft={1}
        paddingRight={1}
        style={{ flexShrink: 0, backgroundColor: PALETTE.bgPanel }}
      >
        <text
          content={truncateLine(
            "↑/↓ highlight run  Enter open Step Outline + Output Pager  d/F4 delete highlighted  q quit",
            Math.max(20, width - 2),
          )}
          fg={PALETTE.textMuted}
        />
      </box>
    </box>
  );
};
