"use client";

import {
  ArrowRight,
  ArrowUpRight,
  Check,
  RefreshCw,
  ShieldAlert,
  Terminal,
} from "lucide-react";
import * as React from "react";

import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import {
  DOCS_SECTIONS,
  DOCS_URL,
  GITHUB_REPO_URL,
  HOPPER_CONFIG_SLICES,
  INSTALL_COMMAND,
  SAFETY_GUARANTEES,
  SIMULATED_RUNS,
  STACK_COMMANDS,
} from "./data";
import { CopyButton, ThemeToggleButton } from "./shared-controls";

const CHAPTERS = [
  { id: "ch-01", num: "01", label: "Why Pipelines" },
  { id: "ch-02", num: "02", label: "Hopper Config" },
  { id: "ch-03", num: "03", label: "Run Store TUI" },
  { id: "ch-04", num: "04", label: "Overnight Safety" },
  { id: "ch-05", num: "05", label: "v1 Compatibility" },
] as const;

const PERMISSION_MODES = [
  {
    mode: "plan",
    behavior: "Read-only ACP session; shell commands denied",
    use: "Analysis or planning Steps",
  },
  {
    mode: "accept-edits",
    behavior: "Auto-accepts workspace edits without shell access",
    use: "Focused code editing Steps",
  },
  {
    mode: "auto",
    behavior: "Edits + shell commands inside agy's OS sandbox",
    use: "Default for implement, review, verify, fix handlers",
  },
  {
    mode: "dangerously-skip",
    behavior: "Bypasses OS sandbox for outbound network tools",
    use: "ship Step (git push & gh pr create)",
  },
] as const;

const COMPARISON_ROWS = [
  {
    axis: "Lint / Typecheck / Tests",
    single: "Polite instruction in prompt; often skipped or faked",
    hopper: "Real `/bin/sh` command Steps with non-zero exit gates",
  },
  {
    axis: "Handling Failures",
    single: "Manual babysitting or blind retry loops",
    hopper: "Outcome Handler injects redacted tail output into fix prompt & retries",
  },
  {
    axis: "Context Hygiene",
    single: "Long session drifts; author reviews its own stale memory",
    hopper: "`isolated` Conversation Mode with summarized Run Context handoffs",
  },
  {
    axis: "Overnight Backlog",
    single: "One ticket at a time; risks touching parent specs or blocked work",
    hopper: "`hopper flow` + Flow Filter skips parent specs & open `blockedBy`",
  },
] as const;

export const VariantB = () => {
  const [convMode, setConvMode] = React.useState<"isolated" | "shared">(
    "isolated"
  );

  const [configTab, setConfigTab] = React.useState<string>("step-command");
  const [stackId, setStackId] = React.useState<string>("ts");
  const [runIdx, setRunIdx] = React.useState<number>(0);
  const [showAccordion, setShowAccordion] = React.useState<boolean>(false);

  const activeSlice =
    HOPPER_CONFIG_SLICES.find((s) => s.id === configTab) ??
    HOPPER_CONFIG_SLICES[0];

  const activeStack =
    STACK_COMMANDS.find((s) => s.id === stackId) ?? STACK_COMMANDS[0];

  const activeRun = SIMULATED_RUNS[runIdx] ?? SIMULATED_RUNS[0];

  const traceSteps =
    convMode === "isolated"
      ? [
          {
            step: "01",
            name: "implement",
            meta: "fresh agy session · permissions: auto",
            ctx: "→ summarize turn appends to Run Context",
            state: "ok" as const,
          },
          {
            step: "02",
            name: "test",
            meta: "/bin/sh · bun test · exit 1 → onFail: fix-checks.md",
            ctx: "→ retry 1/2 passed · basic result logged",
            state: "retry" as const,
          },
          {
            step: "03",
            name: "review-spec",
            meta: "fresh unbiased agy session · reads Run Context",
            ctx: "→ 0 blockers · summary logged",
            state: "ok" as const,
          },
          {
            step: "04",
            name: "ship",
            meta: "fresh agy session · permissions: dangerously-skip",
            ctx: "→ PR #152 opened & merged · Closes #148",
            state: "ok" as const,
          },
        ]
      : [
          {
            step: "01",
            name: "implement",
            meta: "shared agy session #1 · permissions: auto",
            ctx: "→ retained in native conversation memory",
            state: "ok" as const,
          },
          {
            step: "02",
            name: "test",
            meta: "/bin/sh · bun test · exit 1 → onFail: fix-checks.md",
            ctx: "→ retry 1/2 passed · incremental command diff injected",
            state: "retry" as const,
          },
          {
            step: "03",
            name: "code-review",
            meta: "same session · spawns parallel read-only sub-agents",
            ctx: "→ auto-compaction keeps context bounded",
            state: "ok" as const,
          },
          {
            step: "04",
            name: "ship",
            meta: "same session · permissions: dangerously-skip",
            ctx: "→ PR #152 opened & merged · Closes #148",
            state: "ok" as const,
          },
        ];

  return (
    <div className="min-h-svh bg-background text-foreground pb-24">
      {/* Top Blueprint Status Ribbon */}
      <header className="sticky top-0 z-30 border-b border-border bg-background/95 backdrop-blur-sm">
        <div className="mx-auto flex h-12 max-w-7xl items-center justify-between border-x border-border px-4 sm:px-6">
          <div className="flex items-center gap-3">
            <a
              href="#top"
              className="font-mono text-sm font-semibold tracking-wider uppercase"
            >
              HOPPER
            </a>
            <span className="hidden h-3.5 w-px bg-border sm:inline-block" />
            <span className="hidden font-mono text-[11px] text-muted-foreground lg:inline">
              {"SPEC // V1 · GITHUB.COM · AGY >= 1.6.4 · MIT"}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <ThemeToggleButton />
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className={buttonVariants({
                variant: "outline",
                size: "sm",
                className: "rounded-sm font-mono text-xs",
              })}
            >
              GitHub
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </a>
            <a
              href={DOCS_URL}
              className={buttonVariants({
                variant: "default",
                size: "sm",
                className: "rounded-sm font-mono text-xs",
              })}
            >
              Read the Docs
            </a>
          </div>
        </div>
      </header>

      {/* Main Architectural Frame */}
      <div
        id="top"
        className="mx-auto max-w-7xl border-x border-border bg-background"
      >
        {/* Asymmetric 55 / 45 Split Hero */}
        <section className="grid border-b border-border lg:grid-cols-12">
          {/* Left Hero Column */}
          <div className="flex flex-col justify-between border-b border-border p-6 sm:p-10 lg:col-span-7 lg:border-r lg:border-b-0">
            <div>
              <p className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">
                00 // CLI Software Factory for GitHub Issues
              </p>
              <h1 className="mt-4 text-3xl font-semibold tracking-tight sm:text-5xl sm:leading-[1.08]">
                Automate{" "}
                <span className="font-mono text-[0.88em] underline decoration-border underline-offset-8">
                  Implement → Ship
                </span>{" "}
                while you sleep.
              </h1>
              <p className="mt-5 max-w-xl text-sm leading-relaxed text-muted-foreground sm:text-base">
                Declare an explicit Pipeline of AI agent prompts and
                deterministic shell gates in{" "}
                <code className="font-mono text-foreground">hopper.json</code>.
                Wire automatic fix-and-retry Outcome Handlers, run one issue
                attended, or drain an entire filtered backlog overnight.
              </p>

              <div className="mt-7 flex flex-wrap items-center gap-3">
                <a
                  href={DOCS_URL}
                  className={buttonVariants({
                    variant: "default",
                    size: "lg",
                    className: "rounded-sm font-mono text-xs uppercase",
                  })}
                >
                  Read the Docs
                  <ArrowRight className="size-4" aria-hidden="true" />
                </a>
                <a
                  href={GITHUB_REPO_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={buttonVariants({
                    variant: "outline",
                    size: "lg",
                    className: "rounded-sm font-mono text-xs uppercase",
                  })}
                >
                  Source on GitHub
                  <ArrowUpRight className="size-4" aria-hidden="true" />
                </a>
              </div>
            </div>

            {/* Stacked 3-Line Quick Start Ladder */}
            <div className="mt-10 border border-border bg-muted/30">
              <div className="flex items-center justify-between border-b border-border px-3 py-1.5 font-mono text-[11px] text-muted-foreground">
                <span>QUICKSTART SEQUENCE (MACOS ARM64/X64 · LINUX GLIBC)</span>
                <CopyButton text={INSTALL_COMMAND} label="Copy install" />
              </div>
              <div className="divide-y divide-border font-mono text-xs">
                <div className="flex items-center justify-between gap-2 overflow-x-auto px-3 py-2.5">
                  <div className="flex items-center gap-3 whitespace-nowrap">
                    <span className="text-muted-foreground">01</span>
                    <code>{INSTALL_COMMAND}</code>
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2 px-3 py-2">
                  <div className="flex items-center gap-3">
                    <span className="text-muted-foreground">02</span>
                    <code>hopper setup</code>
                    <span className="hidden text-muted-foreground sm:inline">
                      # verify gh &amp; agy, scaffold Starter Config
                    </span>
                  </div>
                  <CopyButton text="hopper setup" label="Copy" />
                </div>
                <div className="flex items-center justify-between gap-2 px-3 py-2">
                  <div className="flex items-center gap-3">
                    <span className="text-muted-foreground">03</span>
                    <code>hopper flow --dry-run</code>
                    <span className="hidden text-muted-foreground sm:inline">
                      # inspect eligible backlog
                    </span>
                  </div>
                  <CopyButton text="hopper flow --dry-run" label="Copy" />
                </div>
              </div>
            </div>
          </div>

          {/* Right Hero Column: Live Pipeline Schematic */}
          <div className="flex flex-col justify-between bg-muted/20 p-6 sm:p-8 lg:col-span-5">
            <div>
              <div className="flex items-center justify-between gap-2 border-b border-border pb-3">
                <div>
                  <p className="font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
                    Live Execution Trace · Issue #148
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Compare Conversation Modes
                  </p>
                </div>
                <div className="inline-flex border border-border bg-background p-0.5 font-mono text-[11px]">
                  <button
                    type="button"
                    onClick={() => {
                      setConvMode("isolated");
                    }}
                    className={cn(
                      "px-2.5 py-1 transition-colors",
                      convMode === "isolated"
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    isolated
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setConvMode("shared");
                    }}
                    className={cn(
                      "px-2.5 py-1 transition-colors",
                      convMode === "shared"
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    shared
                  </button>
                </div>
              </div>

              <div className="mt-4 space-y-2.5">
                {traceSteps.map((item) => (
                  <div
                    key={`${convMode}-${item.step}`}
                    className="border border-border bg-background p-3"
                  >
                    <div className="flex items-center justify-between font-mono text-xs">
                      <div className="flex items-center gap-2">
                        <span className="text-muted-foreground">
                          {item.step}
                        </span>
                        <span className="font-semibold text-foreground">
                          {item.name}
                        </span>
                      </div>
                      {item.state === "retry" ? (
                        <span className="inline-flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400">
                          <RefreshCw className="size-3" aria-hidden="true" />
                          self-healed
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-400">
                          <Check className="size-3" aria-hidden="true" />
                          passed
                        </span>
                      )}
                    </div>
                    <p className="mt-1 font-mono text-[11px] text-muted-foreground">
                      {item.meta}
                    </p>
                    <p className="mt-1 font-mono text-[11px] text-foreground/85">
                      {item.ctx}
                    </p>
                  </div>
                ))}
              </div>
            </div>

            <div className="mt-5 border-t border-border pt-3 font-mono text-[11px] text-muted-foreground">
              {convMode === "isolated"
                ? "Starter Config default: fresh session per prompt Step + explicit summarizer model handoff."
                : "Shared mode: one agy conversation reused across the Run with auto-compaction."}
            </div>
          </div>
        </section>

        {/* Sticky Left-Rail + Scrolling Spec Chapters */}
        <div className="grid lg:grid-cols-12">
          {/* Left Sticky Rail */}
          <aside className="hidden border-r border-border lg:col-span-3 lg:block">
            <div className="sticky top-12 flex flex-col gap-6 p-6">
              <div>
                <p className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">
                  Index
                </p>
                <nav
                  aria-label="Specification chapters"
                  className="mt-3 flex flex-col border-t border-border"
                >
                  {CHAPTERS.map((chapter) => (
                    <a
                      key={chapter.id}
                      href={`#${chapter.id}`}
                      className="flex items-center gap-3 border-b border-border py-2.5 font-mono text-xs text-muted-foreground transition-colors hover:text-foreground"
                    >
                      <span className="text-[11px] opacity-70">
                        {chapter.num}
                      </span>
                      <span>{chapter.label}</span>
                    </a>
                  ))}
                </nav>
              </div>

              <div className="border border-border bg-muted/30 p-3.5">
                <p className="font-mono text-[11px] font-medium text-foreground">
                  Human → Hopper Handoff
                </p>
                <p className="mt-1.5 font-mono text-[11px] leading-relaxed text-muted-foreground">
                  Grill → To Spec → To Tickets
                  <br />
                  <span className="text-foreground">
                    ↳ Implement → Check → Review → Ship
                  </span>
                </p>
              </div>

              <a
                href={DOCS_URL}
                className={buttonVariants({
                  variant: "outline",
                  size: "sm",
                  className: "w-full justify-between rounded-sm font-mono text-xs",
                })}
              >
                <span>Full Documentation</span>
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </a>
            </div>
          </aside>

          {/* Right Spec Chapters */}
          <div className="divide-y divide-border lg:col-span-9">
            {/* Chapter 01 */}
            <section id="ch-01" className="p-6 sm:p-10">
              <p className="font-mono text-xs text-muted-foreground">
                01 // ARCHITECTURE
              </p>
              <h2 className="mt-2 text-2xl font-semibold tracking-tight">
                Why explicit Pipelines beat single-session prompts
              </h2>

              <div className="mt-6 overflow-x-auto border border-border">
                <table className="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-border bg-muted/40 font-mono text-xs text-muted-foreground">
                      <th className="px-4 py-2.5 font-medium">Dimension</th>
                      <th className="px-4 py-2.5 font-medium">
                        Single Ad-hoc Session
                      </th>
                      <th className="px-4 py-2.5 font-medium text-foreground">
                        Hopper Pipeline
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border text-xs sm:text-sm">
                    {COMPARISON_ROWS.map((row) => (
                      <tr key={row.axis}>
                        <td className="px-4 py-3 font-medium text-foreground">
                          {row.axis}
                        </td>
                        <td className="px-4 py-3 text-muted-foreground">
                          {row.single}
                        </td>
                        <td className="px-4 py-3 text-foreground">
                          {row.hopper}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Chapter 02 */}
            <section id="ch-02" className="p-6 sm:p-10">
              <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
                <div>
                  <p className="font-mono text-xs text-muted-foreground">
                    02 // HOPPER CONFIG
                  </p>
                  <h2 className="mt-2 text-2xl font-semibold tracking-tight">
                    One project-scoped{" "}
                    <code className="font-mono text-[0.9em]">hopper.json</code>,
                    any language stack
                  </h2>
                </div>
                <span className="font-mono text-xs text-muted-foreground">
                  Draft 2020-12 JSON Schema
                </span>
              </div>

              <div className="mt-6 flex flex-wrap gap-1.5">
                {HOPPER_CONFIG_SLICES.map((slice) => (
                  <button
                    key={slice.id}
                    type="button"
                    onClick={() => {
                      setConfigTab(slice.id);
                    }}
                    className={cn(
                      "border px-3 py-1.5 font-mono text-xs transition-colors",
                      configTab === slice.id
                        ? "border-foreground bg-foreground text-background"
                        : "border-border bg-background text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {slice.label}
                  </button>
                ))}
              </div>

              <div className="mt-3 border border-border bg-zinc-950 text-zinc-100">
                <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2 font-mono text-[11px] text-zinc-400">
                  <span>{activeSlice.caption}</span>
                  <CopyButton
                    text={activeSlice.code}
                    className="text-zinc-300 hover:bg-zinc-800 hover:text-white"
                  />
                </div>
                <pre className="overflow-x-auto p-4 font-mono text-xs leading-relaxed text-zinc-200">
                  <code>{activeSlice.code}</code>
                </pre>
              </div>

              {/* Language-Agnostic Swapper */}
              <div className="mt-6 border border-border bg-muted/25 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="font-mono text-xs font-medium text-foreground">
                    LANGUAGE-AGNOSTIC COMMAND STEPS (/bin/sh)
                  </span>
                  <div className="flex flex-wrap gap-1">
                    {STACK_COMMANDS.map((stack) => (
                      <button
                        key={stack.id}
                        type="button"
                        onClick={() => {
                          setStackId(stack.id);
                        }}
                        className={cn(
                          "border px-2.5 py-1 font-mono text-[11px] transition-colors",
                          stackId === stack.id
                            ? "border-foreground bg-background text-foreground"
                            : "border-transparent text-muted-foreground hover:text-foreground"
                        )}
                      >
                        {stack.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="mt-3 flex items-center justify-between gap-2 border border-border bg-background px-3 py-2 font-mono text-xs">
                  <code className="overflow-x-auto whitespace-nowrap">
                    &quot;command&quot;: &quot;{activeStack.command}&quot;
                  </code>
                  <CopyButton text={activeStack.command} />
                </div>
                <p className="mt-2 text-xs text-muted-foreground">
                  {activeStack.note}
                </p>
              </div>
            </section>

            {/* Chapter 03 */}
            <section id="ch-03" className="p-6 sm:p-10">
              <div className="flex flex-wrap items-end justify-between gap-4">
                <div>
                  <p className="font-mono text-xs text-muted-foreground">
                    03 // RUN STORE & OPENTUI
                  </p>
                  <h2 className="mt-2 text-2xl font-semibold tracking-tight">
                    Interactive local Run inspection via{" "}
                    <code className="font-mono text-[0.9em]">hopper runs</code>
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setShowAccordion((v) => !v);
                  }}
                  className={buttonVariants({
                    variant: "outline",
                    size: "sm",
                    className: "rounded-sm font-mono text-xs",
                  })}
                >
                  {showAccordion ? "Show List + Drawer" : "Inspect Selected Run"}
                </button>
              </div>

              <div className="mt-6 border border-zinc-800 bg-[#121212] font-mono text-xs text-[#e4e4e4]">
                <div className="flex items-center justify-between border-b border-[#5fd7ff]/60 bg-[#1c1c1c] px-3 py-2">
                  <span className="flex items-center gap-2 text-white">
                    <Terminal
                      className="size-3.5 text-[#5fd7ff]"
                      aria-hidden="true"
                    />
                    hopper runs · acme/checkout (3 runs)
                  </span>
                  <span className="text-[11px] text-[#8a8a8a]">
                    SQLite WAL · ~/.local/state/hopper/runs.db
                  </span>
                </div>

                <div className="divide-y divide-zinc-800 p-3">
                  <div className="space-y-1 pb-3">
                    {SIMULATED_RUNS.map((run, idx) => (
                      <button
                        key={run.id}
                        type="button"
                        onClick={() => {
                          setRunIdx(idx);
                        }}
                        className={cn(
                          "grid w-full grid-cols-[1.5rem_3.5rem_1fr_8rem_4.5rem] items-center gap-2 px-2 py-1.5 text-left transition-colors",
                          idx === runIdx
                            ? "bg-[#262626] text-white"
                            : "hover:bg-[#1c1c1c]"
                        )}
                      >
                        <span
                          className={
                            run.status === "succeeded"
                              ? "text-[#5fd787]"
                              : "text-[#ff5f5f]"
                          }
                        >
                          {run.status === "succeeded" ? "✓" : "✗"}
                        </span>
                        <span className="text-[#5fd7ff]">
                          #{run.issueNumber}
                        </span>
                        <span className="truncate">{run.issueTitle}</span>
                        <span className="hidden truncate text-[#8a8a8a] sm:block">
                          {run.conversation}
                        </span>
                        <span className="text-right text-[#8a8a8a]">
                          {run.duration}
                        </span>
                      </button>
                    ))}
                  </div>

                  <div className="pt-3">
                    <p className="text-[11px] text-[#5fd7ff]">
                      PREVIEW · {activeRun.id} ({activeRun.pipeline})
                    </p>
                    <p className="mt-1 text-[11px] text-[#e4e4e4]">
                      {activeRun.stepStrip}
                    </p>
                    {activeRun.failureLine === undefined ? null : (
                      <p className="mt-1.5 text-[11px] text-[#ff5f5f]">
                        {activeRun.failureLine}
                      </p>
                    )}

                    {showAccordion ? (
                      <div className="mt-3 space-y-1.5 border-t border-zinc-800 pt-3">
                        {activeRun.steps.map((step) => (
                          <div
                            key={step.name}
                            className="border border-zinc-800 bg-[#1c1c1c] px-2.5 py-2"
                          >
                            <div className="flex items-center justify-between text-[11px]">
                              <span className="text-white">
                                ▾ {step.name} ({step.kind})
                              </span>
                              <span className="text-[#8a8a8a]">
                                {step.duration}
                              </span>
                            </div>
                            <p className="mt-1 text-[11px] text-[#cfcfcf]">
                              {step.summary}
                            </p>
                            {step.handlerNote === undefined ? null : (
                              <p className="mt-1 text-[11px] text-[#ffd75f]">
                                ↳ {step.handlerNote}
                              </p>
                            )}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            </section>

            {/* Chapter 04 */}
            <section id="ch-04" className="p-6 sm:p-10">
              <p className="font-mono text-xs text-muted-foreground">
                04 // OVERNIGHT SAFETY & PERMISSIONS
              </p>
              <h2 className="mt-2 text-2xl font-semibold tracking-tight">
                Explicit boundaries for unattended Flows
              </h2>

              <div className="mt-6 grid gap-4 sm:grid-cols-2">
                {SAFETY_GUARANTEES.map((item) => (
                  <div
                    key={item.title}
                    className="border border-border bg-muted/20 p-4"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="text-sm font-semibold text-foreground">
                        {item.title}
                      </h3>
                      <ShieldAlert
                        className="size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                      {item.detail}
                    </p>
                  </div>
                ))}
              </div>

              <div className="mt-6 overflow-x-auto border border-border">
                <table className="w-full border-collapse text-left font-mono text-xs">
                  <thead>
                    <tr className="border-b border-border bg-muted/40 text-muted-foreground">
                      <th className="px-3 py-2 font-medium">Permission Mode</th>
                      <th className="px-3 py-2 font-medium">Behavior</th>
                      <th className="px-3 py-2 font-medium">Recommended Use</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {PERMISSION_MODES.map((row) => (
                      <tr key={row.mode}>
                        <td className="px-3 py-2.5 font-semibold text-foreground">
                          {row.mode}
                        </td>
                        <td className="px-3 py-2.5 font-sans text-muted-foreground">
                          {row.behavior}
                        </td>
                        <td className="px-3 py-2.5 font-sans text-foreground">
                          {row.use}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Chapter 05 */}
            <section id="ch-05" className="p-6 sm:p-10">
              <p className="font-mono text-xs text-muted-foreground">
                05 // V1 COMPATIBILITY & DOCS PORTAL
              </p>
              <h2 className="mt-2 text-2xl font-semibold tracking-tight">
                Start reading the documentation
              </h2>

              <div className="mt-6 grid gap-3 sm:grid-cols-2">
                {DOCS_SECTIONS.map((doc, idx) => (
                  <a
                    key={doc.title}
                    href={doc.href}
                    aria-label={`${doc.title}: ${doc.summary}`}
                    className="group flex items-start justify-between border border-border p-4 transition-colors hover:bg-muted/40"
                  >
                    <div>
                      <p className="font-mono text-[11px] text-muted-foreground">
                        {`0${idx + 1} // ${doc.href}`}
                      </p>
                      <p className="mt-1 text-sm font-semibold text-foreground">
                        {doc.title}
                      </p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {doc.summary}
                      </p>
                    </div>
                    <ArrowRight
                      className="mt-1 size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5"
                      aria-hidden="true"
                    />
                  </a>
                ))}
              </div>
            </section>
          </div>
        </div>
      </div>

      <footer className="mx-auto flex max-w-7xl flex-col items-center justify-between gap-2 border-x border-b border-border px-6 py-5 font-mono text-[11px] text-muted-foreground sm:flex-row">
        <span>HOPPER CLI · MIT LICENSE · GITHUB.COM + AGY &gt;= 1.6.4</span>
        <div className="flex items-center gap-4">
          <a href={DOCS_URL} className="hover:text-foreground">
            /docs
          </a>
          <a
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-foreground"
          >
            github.com/robertsamarji/hopper
          </a>
        </div>
      </footer>
    </div>
  );
};
