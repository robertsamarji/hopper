"use client";

import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitBranch,
  ShieldCheck,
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
  PIPELINE_STAGES,
  SAFETY_GUARANTEES,
  SIMULATED_RUNS,
} from "./data";
import { CopyButton, ThemeToggleButton } from "./shared-controls";

const HERO_COMMANDS = [
  { id: "install", label: "Install", cmd: INSTALL_COMMAND },
  { id: "setup", label: "Setup", cmd: "hopper setup" },
  { id: "flow", label: "Preview Flow", cmd: "hopper flow --dry-run" },
] as const;

const HopperMark = () => (
  <span
    aria-hidden="true"
    className="inline-flex size-7 items-center justify-center rounded-md border border-border bg-primary text-primary-foreground shadow-xs"
  >
    <svg
      aria-hidden="true"
      viewBox="0 0 20 20"
      fill="none"
      className="size-4"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d="M3.5 4.5H16.5L12.2 10.2V15.5L7.8 13.8V10.2L3.5 4.5Z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
    </svg>
  </span>
);

export const VariantA = () => {
  const [heroCmdId, setHeroCmdId] = React.useState<string>("install");

  const [selectedStageId, setSelectedStageId] =
    React.useState<string>("checks");

  const [selectedSliceId, setSelectedSliceId] =
    React.useState<string>("step-command");

  const [selectedRunIndex, setSelectedRunIndex] = React.useState<number>(0);
  const [tuiMode, setTuiMode] = React.useState<"list" | "detail">("list");

  const activeHeroCmd =
    HERO_COMMANDS.find((c) => c.id === heroCmdId) ?? HERO_COMMANDS[0];

  const activeStage =
    PIPELINE_STAGES.find((s) => s.id === selectedStageId) ?? PIPELINE_STAGES[3];

  const activeSlice =
    HOPPER_CONFIG_SLICES.find((s) => s.id === selectedSliceId) ??
    HOPPER_CONFIG_SLICES[0];

  const activeRun = SIMULATED_RUNS[selectedRunIndex] ?? SIMULATED_RUNS[0];

  return (
    <div className="min-h-svh bg-background text-foreground pb-24">
      {/* Minimal Sticky Header */}
      <header className="sticky top-0 z-30 border-b border-border/70 bg-background/85 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-6">
          <a href="#top" className="flex items-center gap-2.5 font-medium">
            <HopperMark />
            <span className="text-[15px] tracking-tight">Hopper</span>
          </a>

          <nav
            aria-label="Primary sections"
            className="hidden items-center gap-6 text-sm text-muted-foreground md:flex"
          >
            <a
              href="#pipeline"
              className="transition-colors hover:text-foreground"
            >
              Pipeline
            </a>
            <a
              href="#config"
              className="transition-colors hover:text-foreground"
            >
              hopper.json
            </a>
            <a href="#runs" className="transition-colors hover:text-foreground">
              Runs TUI
            </a>
            <a
              href="#safety"
              className="transition-colors hover:text-foreground"
            >
              Safety
            </a>
          </nav>

          <div className="flex items-center gap-1.5">
            <ThemeToggleButton />
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className={buttonVariants({ variant: "ghost", size: "sm" })}
            >
              GitHub
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </a>
            <a
              href={DOCS_URL}
              className={buttonVariants({ variant: "default", size: "sm" })}
            >
              Read the Docs
            </a>
          </div>
        </div>
      </header>

      <main id="top">
        {/* Centered Editorial Hero */}
        <section className="mx-auto max-w-4xl px-6 pt-20 pb-16 text-center sm:pt-28 sm:pb-20">
          <div className="mb-6 inline-flex items-center gap-2 rounded-full border border-border bg-muted/60 px-3 py-1 font-mono text-xs text-muted-foreground">
            <span className="size-1.5 rounded-full bg-emerald-500" />
            <span>v1 · GitHub + Antigravity CLI · macOS &amp; Linux</span>
          </div>

          <h1 className="mx-auto max-w-3xl text-4xl font-semibold tracking-tight text-balance sm:text-6xl sm:leading-[1.06]">
            Compose your own software factory.
          </h1>

          <p className="mx-auto mt-6 max-w-2xl text-base leading-relaxed text-muted-foreground sm:text-lg">
            Hopper is a standalone CLI that turns your engineering workflow into
            an explicit <code className="font-mono text-foreground">hopper.json</code>{" "}
            Pipeline of shell commands and AI agent prompts — automating{" "}
            <span className="font-medium text-foreground">Implement → Ship</span>{" "}
            against GitHub issues while you sleep.
          </p>

          <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
            <a
              href={DOCS_URL}
              className={buttonVariants({ variant: "default", size: "lg" })}
            >
              <BookOpen className="size-4" aria-hidden="true" />
              Read the Docs
              <ArrowRight className="size-4" aria-hidden="true" />
            </a>
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className={buttonVariants({ variant: "outline", size: "lg" })}
            >
              <GitBranch className="size-4" aria-hidden="true" />
              View on GitHub
            </a>
          </div>

          {/* Centered Copyable Install Strip */}
          <div className="mx-auto mt-10 max-w-2xl overflow-hidden rounded-xl border border-border bg-card text-left shadow-xs">
            <div className="flex items-center justify-between border-b border-border bg-muted/40 px-3 py-1.5">
              <div className="flex items-center gap-1">
                {HERO_COMMANDS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setHeroCmdId(item.id);
                    }}
                    className={cn(
                      "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                      heroCmdId === item.id
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <CopyButton text={activeHeroCmd.cmd} />
            </div>
            <div className="flex items-center gap-2.5 overflow-x-auto px-4 py-3.5 font-mono text-xs sm:text-[13px]">
              <span className="select-none text-muted-foreground">$</span>
              <code className="whitespace-nowrap text-foreground">
                {activeHeroCmd.cmd}
              </code>
            </div>
          </div>
        </section>

        {/* Interactive Pipeline Rail */}
        <section
          id="pipeline"
          className="border-y border-border bg-muted/25 py-16 sm:py-20"
        >
          <div className="mx-auto max-w-5xl px-6">
            <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
              <div>
                <p className="font-mono text-xs tracking-wider text-muted-foreground uppercase">
                  Human judgment up front · Hopper execution overnight
                </p>
                <h2 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
                  From Backlog to Merged PR without Session Drift
                </h2>
              </div>
              <p className="max-w-sm text-sm text-muted-foreground">
                Select any stage to inspect how Hopper separates human decisions
                from deterministic Steps.
              </p>
            </div>

            <div className="mt-8 grid gap-4 lg:grid-cols-[1fr_1.45fr]">
              {/* Human stages */}
              <div className="rounded-xl border border-border bg-background p-4">
                <div className="mb-3 flex items-center justify-between text-xs text-muted-foreground">
                  <span className="font-mono uppercase tracking-wider">
                    You Decide
                  </span>
                  <span>Interactive</span>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {PIPELINE_STAGES.filter((s) => s.owner === "human").map(
                    (stage) => (
                      <button
                        key={stage.id}
                        type="button"
                        onClick={() => {
                          setSelectedStageId(stage.id);
                        }}
                        className={cn(
                          "flex flex-col items-start rounded-lg border px-3 py-2.5 text-left transition-all",
                          selectedStageId === stage.id
                            ? "border-foreground bg-muted/70 text-foreground shadow-xs"
                            : "border-border/80 bg-card text-muted-foreground hover:border-foreground/40 hover:text-foreground"
                        )}
                      >
                        <span className="text-xs font-medium text-foreground">
                          {stage.label}
                        </span>
                        <span className="mt-1 font-mono text-[10px] text-muted-foreground">
                          GitHub
                        </span>
                      </button>
                    )
                  )}
                </div>
              </div>

              {/* Hopper stages */}
              <div className="rounded-xl border border-foreground/25 bg-card p-4 shadow-xs">
                <div className="mb-3 flex items-center justify-between text-xs">
                  <span className="font-mono font-medium uppercase tracking-wider text-foreground">
                    Automated by Hopper
                  </span>
                  <span className="font-mono text-muted-foreground">
                    hopper issue · hopper flow
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {PIPELINE_STAGES.filter((s) => s.owner === "hopper").map(
                    (stage) => (
                      <button
                        key={stage.id}
                        type="button"
                        onClick={() => {
                          setSelectedStageId(stage.id);
                        }}
                        className={cn(
                          "flex flex-col items-start rounded-lg border px-3 py-2.5 text-left transition-all",
                          selectedStageId === stage.id
                            ? "border-primary bg-primary text-primary-foreground shadow-xs"
                            : "border-border bg-background text-muted-foreground hover:border-foreground/40 hover:text-foreground"
                        )}
                      >
                        <span className="text-xs font-medium">
                          {stage.label}
                        </span>
                        <span
                          className={cn(
                            "mt-1 font-mono text-[10px]",
                            selectedStageId === stage.id
                              ? "text-primary-foreground/80"
                              : "text-muted-foreground"
                          )}
                        >
                          {stage.kind}
                        </span>
                      </button>
                    )
                  )}
                </div>
              </div>
            </div>

            {/* Selected Stage Detail Strip */}
            <div className="mt-4 flex flex-col justify-between gap-4 rounded-xl border border-border bg-background px-5 py-4 sm:flex-row sm:items-center">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-foreground">
                    {activeStage.label}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    — {activeStage.summary}
                  </span>
                </div>
                <p className="text-sm leading-relaxed text-muted-foreground">
                  {activeStage.detail}
                </p>
              </div>
              <code className="shrink-0 rounded-md border border-border bg-muted px-2.5 py-1 font-mono text-xs text-foreground">
                {activeStage.configHint}
              </code>
            </div>
          </div>
        </section>

        {/* Band 1: Explicit hopper.json */}
        <section id="config" className="mx-auto max-w-5xl px-6 py-20 sm:py-24">
          <div className="grid items-start gap-10 lg:grid-cols-[0.9fr_1.1fr]">
            <div>
              <p className="font-mono text-xs tracking-wider text-muted-foreground uppercase">
                Hopper Config
              </p>
              <h2 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
                Explicit Pipelines in{" "}
                <code className="font-mono text-[0.92em]">hopper.json</code>.
                Zero hidden defaults.
              </h2>
              <p className="mt-4 text-sm leading-relaxed text-muted-foreground sm:text-base">
                Every model slug, permission mode, timeout, and retry bound is
                version-controlled right next to your code — backed by a
                published Draft 2020-12 JSON Schema for editor autocomplete.
              </p>

              <div className="mt-6 flex flex-col gap-1.5">
                {HOPPER_CONFIG_SLICES.map((slice) => (
                  <button
                    key={slice.id}
                    type="button"
                    onClick={() => {
                      setSelectedSliceId(slice.id);
                    }}
                    className={cn(
                      "flex items-center justify-between rounded-lg border px-3.5 py-2.5 text-left text-sm transition-colors",
                      selectedSliceId === slice.id
                        ? "border-foreground/30 bg-muted font-medium text-foreground"
                        : "border-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                    )}
                  >
                    <span>{slice.label}</span>
                    <ChevronRight className="size-4" aria-hidden="true" />
                  </button>
                ))}
              </div>
            </div>

            <div className="overflow-hidden rounded-xl border border-border bg-zinc-950 text-zinc-100 shadow-sm">
              <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2.5">
                <div className="flex items-center gap-2 font-mono text-xs text-zinc-400">
                  <span className="size-2 rounded-full bg-zinc-700" />
                  <span>hopper.json</span>
                  <span className="text-zinc-600">·</span>
                  <span className="text-zinc-300">{activeSlice.label}</span>
                </div>
                <CopyButton
                  text={activeSlice.code}
                  className="text-zinc-300 hover:bg-zinc-800 hover:text-white"
                />
              </div>
              <pre className="overflow-x-auto p-4 font-mono text-xs leading-relaxed text-zinc-200">
                <code>{activeSlice.code}</code>
              </pre>
              <div className="border-t border-zinc-800 bg-zinc-900/70 px-4 py-3 text-xs leading-relaxed text-zinc-400">
                {activeSlice.caption}
              </div>
            </div>
          </div>
        </section>

        {/* Band 2: Interactive hopper runs OpenTUI */}
        <section
          id="runs"
          className="border-y border-border bg-muted/25 py-20 sm:py-24"
        >
          <div className="mx-auto max-w-5xl px-6">
            <div className="grid items-start gap-10 lg:grid-cols-[1.15fr_0.85fr]">
              {/* OpenTUI Frame */}
              <div className="overflow-hidden rounded-xl border border-zinc-800 bg-[#121212] font-mono text-xs text-[#e4e4e4] shadow-md">
                <div className="flex items-center justify-between border-b border-zinc-800 bg-[#1c1c1c] px-3.5 py-2">
                  <div className="flex items-center gap-2">
                    <Terminal
                      className="size-3.5 text-[#5fd7ff]"
                      aria-hidden="true"
                    />
                    <span className="text-[#ffffff]">
                      hopper runs · acme/checkout (3 runs)
                    </span>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        setTuiMode("list");
                      }}
                      className={cn(
                        "rounded px-2 py-0.5 text-[11px] transition-colors",
                        tuiMode === "list"
                          ? "bg-[#005f87] text-white"
                          : "text-[#8a8a8a] hover:text-white"
                      )}
                    >
                      List View
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setTuiMode("detail");
                      }}
                      className={cn(
                        "rounded px-2 py-0.5 text-[11px] transition-colors",
                        tuiMode === "detail"
                          ? "bg-[#005f87] text-white"
                          : "text-[#8a8a8a] hover:text-white"
                      )}
                    >
                      Detail Accordion
                    </button>
                  </div>
                </div>

                {tuiMode === "list" ? (
                  <div className="p-3">
                    <div className="grid grid-cols-[1.5rem_3.5rem_1fr_4.5rem] gap-2 border-b border-zinc-800 pb-1.5 text-[11px] text-[#8a8a8a]">
                      <span>ST</span>
                      <span>ISSUE</span>
                      <span>TITLE</span>
                      <span className="text-right">DUR</span>
                    </div>
                    <div className="mt-1 space-y-1">
                      {SIMULATED_RUNS.map((run, index) => {
                        const isSelected = index === selectedRunIndex;

                        return (
                          <button
                            key={run.id}
                            type="button"
                            onClick={() => {
                              setSelectedRunIndex(index);
                            }}
                            className={cn(
                              "grid w-full grid-cols-[1.5rem_3.5rem_1fr_4.5rem] items-center gap-2 rounded px-1.5 py-1.5 text-left transition-colors",
                              isSelected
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
                            <span className="text-right text-[#8a8a8a]">
                              {run.duration}
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    {/* Preview Drawer */}
                    <div className="mt-3 rounded border border-[#5fd7ff]/40 bg-[#1c1c1c] p-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#8a8a8a]">
                        <span>
                          {activeRun.id} · {activeRun.pipeline} (
                          {activeRun.conversation})
                        </span>
                        <span>trigger: {activeRun.trigger}</span>
                      </div>
                      <p className="mt-1.5 truncate text-[11px] text-[#e4e4e4]">
                        {activeRun.stepStrip}
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          setTuiMode("detail");
                        }}
                        className="mt-2 inline-flex items-center gap-1 text-[11px] text-[#5fd7ff] hover:underline"
                      >
                        <span>Enter → Inspect Step accordion</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="p-3">
                    <div className="rounded border border-[#5fd7ff]/50 bg-[#1c1c1c] p-2.5">
                      <div
                        className={
                          activeRun.status === "succeeded"
                            ? "text-[#5fd787]"
                            : "text-[#ff5f5f]"
                        }
                      >
                        {activeRun.status === "succeeded" ? "✓" : "✗"}{" "}
                        {activeRun.id} · #{activeRun.issueNumber}{" "}
                        {activeRun.issueTitle}
                      </div>
                      <div className="mt-1 text-[11px] text-[#8a8a8a]">
                        pipeline: {activeRun.pipeline} · duration:{" "}
                        {activeRun.duration} · started: {activeRun.started}
                      </div>
                      {activeRun.failureLine === undefined ? null : (
                        <div className="mt-1.5 text-[11px] text-[#ff5f5f]">
                          {activeRun.failureLine}
                        </div>
                      )}
                    </div>

                    <div className="mt-2.5 space-y-2">
                      {activeRun.steps.map((step) => (
                        <div
                          key={step.name}
                          className="rounded border border-zinc-800 bg-[#181818] px-2.5 py-2"
                        >
                          <div className="flex items-center justify-between">
                            <span className="flex items-center gap-1.5 text-white">
                              <ChevronDown
                                className="size-3 text-[#5fd7ff]"
                                aria-hidden="true"
                              />
                              <span>{step.name}</span>
                              <span className="text-[10px] text-[#8a8a8a]">
                                [{step.kind}]
                              </span>
                            </span>
                            <span className="text-[11px] text-[#8a8a8a]">
                              {step.duration}
                            </span>
                          </div>
                          <p className="mt-1 pl-4 text-[11px] text-[#cfcfcf]">
                            {step.summary}
                          </p>
                          {step.handlerNote === undefined ? null : (
                            <p className="mt-1 pl-4 text-[11px] text-[#ffd75f]">
                              ↳ {step.handlerNote}
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="border-t border-zinc-800 bg-[#1c1c1c] px-3.5 py-1.5 text-[10px] text-[#8a8a8a]">
                  ↑/↓/j/k navigate · Enter inspect · e/c expand/collapse · d
                  delete · --format json|yaml|md|toon
                </div>
              </div>

              {/* Editorial Explanation */}
              <div>
                <p className="font-mono text-xs tracking-wider text-muted-foreground uppercase">
                  SQLite Run Store · OpenTUI
                </p>
                <h2 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
                  Wake up to an auditable trace of every Run.
                </h2>
                <p className="mt-4 text-sm leading-relaxed text-muted-foreground sm:text-base">
                  Every Step, retry attempt, Outcome Handler, and Agent Question
                  is persisted progressively to a local SQLite Run Store. Browse
                  overnight Flows in the keyboard-driven{" "}
                  <code className="font-mono text-foreground">hopper runs</code>{" "}
                  TUI or pipe structured JSON into your own scripts.
                </p>

                <ul className="mt-6 space-y-3 text-sm text-muted-foreground">
                  <li className="flex items-start gap-2.5">
                    <CheckCircle2
                      className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                      aria-hidden="true"
                    />
                    <span>
                      Click Run <code className="font-mono">#148</code> to see a
                      self-healed test failure, or{" "}
                      <code className="font-mono">#149</code> to see how
                      unattended Agent Questions stop cleanly.
                    </span>
                  </li>
                  <li className="flex items-start gap-2.5">
                    <CheckCircle2
                      className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                      aria-hidden="true"
                    />
                    <span>
                      Works non-interactively in pipes and CI with{" "}
                      <code className="font-mono">--format json|yaml|md|toon</code>.
                    </span>
                  </li>
                </ul>
              </div>
            </div>
          </div>
        </section>

        {/* Band 3: Overnight Safety */}
        <section id="safety" className="mx-auto max-w-5xl px-6 py-20 sm:py-24">
          <div className="max-w-2xl">
            <p className="font-mono text-xs tracking-wider text-muted-foreground uppercase">
              Overnight Safety
            </p>
            <h2 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
              Autonomous when specs are clear. Fail-safe when they aren&apos;t.
            </h2>
          </div>

          <div className="mt-10 grid gap-x-10 gap-y-8 border-t border-border pt-10 md:grid-cols-2">
            {SAFETY_GUARANTEES.map((item) => (
              <div key={item.title} className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="flex items-center gap-2 text-base font-medium text-foreground">
                    <ShieldCheck
                      className="size-4 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <span>{item.title}</span>
                  </h3>
                </div>
                <p className="text-sm leading-relaxed text-muted-foreground">
                  {item.detail}
                </p>
                <span className="inline-block font-mono text-[11px] text-muted-foreground">
                  {item.tag}
                </span>
              </div>
            ))}
          </div>
        </section>

        {/* Closing Handoff into /docs */}
        <section className="mx-auto max-w-5xl px-6">
          <div className="overflow-hidden rounded-2xl border border-border bg-card">
            <div className="flex flex-col justify-between gap-6 border-b border-border p-8 sm:flex-row sm:items-center">
              <div>
                <h2 className="text-xl font-semibold tracking-tight sm:text-2xl">
                  Ready to wire your first Pipeline?
                </h2>
                <p className="mt-1.5 text-sm text-muted-foreground">
                  Start with the 5-minute Quick Start or dive straight into the{" "}
                  <code className="font-mono">hopper.json</code> Reference.
                </p>
              </div>
              <a
                href={DOCS_URL}
                className={buttonVariants({ variant: "default", size: "lg" })}
              >
                Open Documentation
                <ArrowRight className="size-4" aria-hidden="true" />
              </a>
            </div>
            <div className="grid divide-y divide-border sm:grid-cols-4 sm:divide-x sm:divide-y-0">
              {DOCS_SECTIONS.map((doc) => (
                <a
                  key={doc.title}
                  href={doc.href}
                  aria-label={`${doc.title}: ${doc.summary}`}
                  className="group flex flex-col justify-between p-5 transition-colors hover:bg-muted/50"
                >
                  <div>
                    <div className="flex items-center justify-between text-sm font-medium text-foreground">
                      <span>{doc.title}</span>
                      <ArrowRight
                        className="size-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5"
                        aria-hidden="true"
                      />
                    </div>
                    <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                      {doc.summary}
                    </p>
                  </div>
                </a>
              ))}
            </div>
          </div>
        </section>
      </main>

      <footer className="mx-auto mt-16 flex max-w-5xl flex-col items-center justify-between gap-3 border-t border-border px-6 py-8 text-xs text-muted-foreground sm:flex-row">
        <div className="flex items-center gap-2">
          <span className="font-medium text-foreground">Hopper</span>
          <span>·</span>
          <span>MIT License · macOS &amp; glibc Linux</span>
        </div>
        <div className="flex items-center gap-4">
          <a href={DOCS_URL} className="hover:text-foreground">
            Documentation
          </a>
          <a
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-foreground"
          >
            GitHub
          </a>
        </div>
      </footer>
    </div>
  );
};
