"use client";

import {
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronRight,
  Shield,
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
  STACK_COMMANDS,
} from "./data";
import { CopyButton, ThemeToggleButton } from "./shared-controls";

type WorkbenchTab = "flow" | "config" | "runs";

const FLOW_LOG_ENTRIES = [
  {
    id: "148",
    status: "succeeded" as const,
    issue: "#148",
    title: "Add idempotency key validation to webhook handler",
    detail: "test failed once → fix-checks.md → retry 1/2 passed → merged PR #152",
    duration: "4m 18s",
  },
  {
    id: "149",
    status: "paused" as const,
    issue: "#149",
    title: "Support partial refunds for multi-currency invoices",
    detail:
      "unattended-agent-question: stopped cleanly — run `hopper issue 149` interactively",
    duration: "1m 09s",
  },
  {
    id: "151",
    status: "succeeded" as const,
    issue: "#151",
    title: "Emit structured metric when retry queue exceeds threshold",
    detail: "all checks green → standards + spec review passed → merged PR #153",
    duration: "2m 54s",
  },
] as const;

export const VariantC = () => {
  const [activeTab, setActiveTab] = React.useState<WorkbenchTab>("flow");

  const [flowFilter, setFlowFilter] = React.useState<
    "all" | "succeeded" | "paused"
  >("all");

  const [configIdx, setConfigIdx] = React.useState<number>(0);
  const [selectedRunIdx, setSelectedRunIdx] = React.useState<number>(0);
  const [stackIdx, setStackIdx] = React.useState<number>(0);

  const visibleFlowEntries = FLOW_LOG_ENTRIES.filter((entry) => {
    if (flowFilter === "all") {
      return true;
    }

    return entry.status === flowFilter;
  });

  const activeConfig = HOPPER_CONFIG_SLICES[configIdx] ?? HOPPER_CONFIG_SLICES[0];
  const activeRun = SIMULATED_RUNS[selectedRunIdx] ?? SIMULATED_RUNS[0];
  const activeStack = STACK_COMMANDS[stackIdx] ?? STACK_COMMANDS[0];

  return (
    <div className="min-h-svh bg-background text-foreground pb-24">
      {/* Compact CLI-Style Header */}
      <header className="sticky top-0 z-30 border-b border-border/80 bg-background/90 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between px-4 sm:px-6">
          <a href="#top" className="flex items-center gap-2 font-mono text-sm">
            <span className="inline-flex items-center rounded bg-primary px-1.5 py-0.5 text-xs font-semibold text-primary-foreground">
              &gt;_
            </span>
            <span className="font-semibold tracking-tight">hopper</span>
            <span className="hidden rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground sm:inline">
              v1
            </span>
          </a>

          <div className="flex items-center gap-2">
            <ThemeToggleButton />
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className={buttonVariants({
                variant: "ghost",
                size: "sm",
                className: "font-mono text-xs",
              })}
            >
              github
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </a>
            <a
              href={DOCS_URL}
              className={buttonVariants({
                variant: "default",
                size: "sm",
                className: "font-mono text-xs",
              })}
            >
              Read the Docs
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </a>
          </div>
        </div>
      </header>

      <main id="top" className="mx-auto max-w-6xl px-4 pt-10 sm:px-6 sm:pt-14">
        {/* Compact Horizontal Hero Bar */}
        <section className="grid items-end gap-6 lg:grid-cols-12">
          <div className="lg:col-span-7">
            <h1 className="text-3xl font-semibold tracking-tight sm:text-5xl sm:leading-[1.06]">
              Ship GitHub issues on autopilot.
            </h1>
            <p className="mt-3 max-w-xl text-sm leading-relaxed text-muted-foreground sm:text-base">
              Compose deterministic shell checks, self-healing fix loops, and AI
              agent prompt Steps in{" "}
              <code className="font-mono text-foreground">hopper.json</code>.
              Automate <span className="font-mono text-foreground">Implement → Ship</span>{" "}
              overnight on macOS &amp; Linux.
            </p>
          </div>

          <div className="flex flex-col gap-2.5 lg:col-span-5">
            <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 font-mono text-xs shadow-xs">
              <div className="flex min-w-0 items-center gap-2 overflow-x-auto">
                <span className="shrink-0 text-muted-foreground">$</span>
                <code className="truncate">{INSTALL_COMMAND}</code>
              </div>
              <CopyButton text={INSTALL_COMMAND} />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <a
                href={DOCS_URL}
                className={buttonVariants({
                  variant: "default",
                  size: "default",
                  className: "flex-1 font-mono text-xs",
                })}
              >
                Read the Docs
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </a>
              <a
                href={GITHUB_REPO_URL}
                target="_blank"
                rel="noopener noreferrer"
                className={buttonVariants({
                  variant: "outline",
                  size: "default",
                  className: "font-mono text-xs",
                })}
              >
                Star on GitHub
                <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </a>
            </div>
          </div>
        </section>

        {/* Above-the-fold Hero Centerpiece: 3-Tab Interactive Terminal Workbench */}
        <section
          aria-label="Interactive Hopper terminal workbench"
          className="mt-8 overflow-hidden rounded-xl border border-zinc-800 bg-[#111210] text-zinc-100 shadow-xl"
        >
          {/* Terminal Chrome + Mode Tabs */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-[#181a16] px-3 py-2">
            <div className="flex items-center gap-1.5">
              <span className="size-2.5 rounded-full bg-zinc-700" />
              <span className="size-2.5 rounded-full bg-zinc-700" />
              <span className="size-2.5 rounded-full bg-zinc-700" />
              <div className="ml-2 flex items-center gap-1 font-mono text-xs">
                <button
                  type="button"
                  onClick={() => {
                    setActiveTab("flow");
                  }}
                  className={cn(
                    "rounded px-2.5 py-1 transition-colors",
                    activeTab === "flow"
                      ? "bg-zinc-800 text-white"
                      : "text-zinc-400 hover:text-zinc-200"
                  )}
                >
                  $ hopper flow
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveTab("config");
                  }}
                  className={cn(
                    "rounded px-2.5 py-1 transition-colors",
                    activeTab === "config"
                      ? "bg-zinc-800 text-white"
                      : "text-zinc-400 hover:text-zinc-200"
                  )}
                >
                  hopper.json
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveTab("runs");
                  }}
                  className={cn(
                    "rounded px-2.5 py-1 transition-colors",
                    activeTab === "runs"
                      ? "bg-zinc-800 text-white"
                      : "text-zinc-400 hover:text-zinc-200"
                  )}
                >
                  $ hopper runs
                </button>
              </div>
            </div>

            <span className="hidden font-mono text-[11px] text-zinc-500 sm:inline">
              github.com/acme/checkout · agy 1.6.4
            </span>
          </div>

          {/* Workbench Content */}
          <div className="min-h-[340px] p-4 font-mono text-xs sm:p-5">
            {activeTab === "flow" ? (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 pb-3">
                  <div className="space-y-1">
                    <p className="text-zinc-200">
                      <span className="text-emerald-400">$</span> hopper flow
                      --limit 5 --continue-on-error --yes
                    </p>
                    <p className="text-[11px] text-zinc-400">
                      Flow Filter matched 3 open issues · skipped 2 parent
                      issues, 1 blockedBy, 4 excluded labels
                    </p>
                  </div>
                  <div className="flex items-center gap-1 text-[11px]">
                    {(["all", "succeeded", "paused"] as const).map((f) => (
                      <button
                        key={f}
                        type="button"
                        onClick={() => {
                          setFlowFilter(f);
                        }}
                        className={cn(
                          "rounded border px-2 py-0.5 capitalize transition-colors",
                          flowFilter === f
                            ? "border-zinc-500 bg-zinc-800 text-white"
                            : "border-zinc-800 text-zinc-400 hover:text-zinc-200"
                        )}
                      >
                        {f}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-2.5">
                  {visibleFlowEntries.map((entry) => (
                    <div
                      key={entry.id}
                      className="rounded-lg border border-zinc-800 bg-[#171915] p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span
                            className={
                              entry.status === "succeeded"
                                ? "text-[#5fd787]"
                                : "text-[#ff5f5f]"
                            }
                          >
                            {entry.status === "succeeded" ? "✓" : "✗"}
                          </span>
                          <span className="text-[#5fd7ff]">{entry.issue}</span>
                          <span className="text-zinc-100">{entry.title}</span>
                        </div>
                        <span className="text-zinc-500">{entry.duration}</span>
                      </div>
                      <p
                        className={cn(
                          "mt-1.5 pl-5 text-[11px]",
                          entry.status === "succeeded"
                            ? "text-zinc-400"
                            : "text-[#ffaf00]"
                        )}
                      >
                        {entry.detail}
                      </p>
                    </div>
                  ))}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-zinc-500">
                  <span>
                    Flow finished: 2 succeeded, 1 failed (continued via
                    --continue-on-error)
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveTab("runs");
                    }}
                    className="text-[#5fd7ff] hover:underline"
                  >
                    Inspect in `hopper runs` →
                  </button>
                </div>
              </div>
            ) : null}

            {activeTab === "config" ? (
              <div className="grid gap-4 lg:grid-cols-[220px_1fr]">
                <div className="flex flex-row gap-1.5 overflow-x-auto lg:flex-col">
                  {HOPPER_CONFIG_SLICES.map((slice, idx) => (
                    <button
                      key={slice.id}
                      type="button"
                      onClick={() => {
                        setConfigIdx(idx);
                      }}
                      className={cn(
                        "flex items-center justify-between rounded border px-3 py-2 text-left text-[11px] whitespace-nowrap transition-colors lg:whitespace-normal",
                        configIdx === idx
                          ? "border-[#5fd7ff]/60 bg-zinc-800 text-white"
                          : "border-zinc-800 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200"
                      )}
                    >
                      <span>{slice.label}</span>
                      <ChevronRight
                        className="hidden size-3.5 shrink-0 lg:block"
                        aria-hidden="true"
                      />
                    </button>
                  ))}
                </div>

                <div className="overflow-hidden rounded-lg border border-zinc-800 bg-[#151713]">
                  <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-2 text-[11px] text-zinc-400">
                    <span>{activeConfig.caption}</span>
                    <CopyButton
                      text={activeConfig.code}
                      className="text-zinc-300 hover:bg-zinc-800 hover:text-white"
                    />
                  </div>
                  <pre className="overflow-x-auto p-3.5 text-xs leading-relaxed text-zinc-200">
                    <code>{activeConfig.code}</code>
                  </pre>
                </div>
              </div>
            ) : null}

            {activeTab === "runs" ? (
              <div className="grid gap-4 lg:grid-cols-[1fr_1.15fr]">
                <div className="rounded-lg border border-zinc-800 bg-[#121212] p-3">
                  <div className="mb-2 flex items-center justify-between border-b border-zinc-800 pb-2 text-[11px] text-[#5fd7ff]">
                    <span className="flex items-center gap-1.5">
                      <Terminal className="size-3.5" aria-hidden="true" />
                      RUNS (acme/checkout)
                    </span>
                    <span className="text-zinc-500">SQLite Run Store</span>
                  </div>
                  <div className="space-y-1">
                    {SIMULATED_RUNS.map((run, idx) => (
                      <button
                        key={run.id}
                        type="button"
                        onClick={() => {
                          setSelectedRunIdx(idx);
                        }}
                        className={cn(
                          "flex w-full items-center justify-between gap-2 rounded px-2 py-2 text-left transition-colors",
                          selectedRunIdx === idx
                            ? "bg-[#262626] text-white"
                            : "text-zinc-300 hover:bg-[#1c1c1c]"
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-2">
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
                        </span>
                        <span className="shrink-0 text-[11px] text-zinc-500">
                          {run.duration}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="rounded-lg border border-[#5fd7ff]/40 bg-[#161816] p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-2">
                    <span className="text-white">
                      {activeRun.id} · #{activeRun.issueNumber}
                    </span>
                    <span className="text-[11px] text-zinc-400">
                      {activeRun.pipeline}
                    </span>
                  </div>
                  {activeRun.failureLine === undefined ? null : (
                    <p className="mt-2 text-[11px] text-[#ff5f5f]">
                      {activeRun.failureLine}
                    </p>
                  )}
                  <div className="mt-2.5 space-y-2">
                    {activeRun.steps.map((step) => (
                      <div
                        key={step.name}
                        className="rounded border border-zinc-800 bg-[#121212] px-2.5 py-2"
                      >
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-zinc-100">
                            {step.name}{" "}
                            <span className="text-zinc-500">({step.kind})</span>
                          </span>
                          <span className="text-zinc-500">{step.duration}</span>
                        </div>
                        <p className="mt-1 text-[11px] text-zinc-400">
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
                </div>
              </div>
            ) : null}
          </div>
        </section>

        {/* Beat 1: Compact Pipeline Strip */}
        <section className="mt-10 rounded-xl border border-border bg-card p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="font-mono text-xs text-muted-foreground uppercase">
              Starter Config Flow · Grill → Ship
            </span>
            <span className="font-mono text-xs text-muted-foreground">
              You make the calls · Hopper runs the loop
            </span>
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-2 font-mono text-xs">
            {PIPELINE_STAGES.map((stage, idx) => (
              <React.Fragment key={stage.id}>
                <span
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5",
                    stage.owner === "hopper"
                      ? "border-primary/40 bg-primary/10 font-medium text-foreground"
                      : "border-border bg-muted/40 text-muted-foreground"
                  )}
                >
                  {stage.owner === "hopper" ? (
                    <span className="size-1.5 rounded-full bg-emerald-500" />
                  ) : null}
                  {stage.label}
                </span>
                {idx < PIPELINE_STAGES.length - 1 ? (
                  <span className="text-muted-foreground" aria-hidden="true">
                    →
                  </span>
                ) : null}
              </React.Fragment>
            ))}
          </div>
        </section>

        {/* Beat 2 + Beat 3: Compact 2-Column Workbench Bento */}
        <section className="mt-6 grid gap-6 lg:grid-cols-12">
          {/* Any Stack, Any Shell */}
          <div className="flex flex-col justify-between rounded-xl border border-border bg-card p-6 lg:col-span-6">
            <div>
              <p className="font-mono text-xs text-muted-foreground uppercase">
                Any language · Pure /bin/sh gates
              </p>
              <h2 className="mt-2 text-xl font-semibold tracking-tight">
                Swap in your real lint, typecheck, and test suite.
              </h2>
              <p className="mt-2 text-sm text-muted-foreground">
                Hopper ships as a single native binary with zero Node or Bun
                coupling in your target repo.
              </p>

              <div className="mt-4 flex flex-wrap gap-1.5">
                {STACK_COMMANDS.map((stack, idx) => (
                  <button
                    key={stack.id}
                    type="button"
                    onClick={() => {
                      setStackIdx(idx);
                    }}
                    className={cn(
                      "rounded-md border px-2.5 py-1 font-mono text-xs transition-colors",
                      stackIdx === idx
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {stack.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="mt-5 overflow-hidden rounded-lg border border-border bg-muted/40">
              <div className="flex items-center justify-between border-b border-border px-3 py-1.5 font-mono text-[11px] text-muted-foreground">
                <span>hopper.json · command Step</span>
                <CopyButton text={activeStack.command} />
              </div>
              <pre className="overflow-x-auto p-3.5 font-mono text-xs text-foreground">
                <code>{`{
  "type": "command",
  "command": "${activeStack.command}",
  "onFail": { "action": "prompt", "then": { "action": "retry", "maxRetries": 2 } }
}`}</code>
              </pre>
            </div>
          </div>

          {/* Overnight Safety Guarantees */}
          <div className="rounded-xl border border-border bg-card p-6 lg:col-span-6">
            <p className="font-mono text-xs text-muted-foreground uppercase">
              Overnight safety
            </p>
            <h2 className="mt-2 text-xl font-semibold tracking-tight">
              Built to run unattended without blind trust.
            </h2>

            <ul className="mt-4 divide-y divide-border">
              {SAFETY_GUARANTEES.map((item) => (
                <li key={item.title} className="flex items-start gap-3 py-3">
                  <Shield
                    className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                    aria-hidden="true"
                  />
                  <div>
                    <p className="text-sm font-medium text-foreground">
                      {item.title}
                    </p>
                    <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                      {item.detail}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </section>

        {/* Beat 4: 4-Command Quick Start + /docs Doorway */}
        <section className="mt-6 grid gap-6 rounded-xl border border-border bg-card p-6 lg:grid-cols-12">
          <div className="lg:col-span-5">
            <p className="font-mono text-xs text-muted-foreground uppercase">
              60-Second Start
            </p>
            <h2 className="mt-2 text-xl font-semibold tracking-tight">
              Four commands from zero to overnight Flows.
            </h2>
            <ol className="mt-4 space-y-2 font-mono text-xs">
              {[
                { label: "Install", cmd: "curl -fsSL .../install.sh | sh" },
                { label: "Setup", cmd: "hopper setup" },
                { label: "Single issue", cmd: "hopper issue 42" },
                { label: "Overnight Flow", cmd: "hopper flow --dry-run && hopper flow" },
              ].map((row, idx) => (
                <li
                  key={row.label}
                  className="flex items-center gap-2.5 rounded-md border border-border bg-muted/30 px-3 py-2"
                >
                  <Check
                    className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                    aria-hidden="true"
                  />
                  <span className="text-muted-foreground">0{idx + 1}</span>
                  <code className="truncate text-foreground">{row.cmd}</code>
                </li>
              ))}
            </ol>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:col-span-7">
            {DOCS_SECTIONS.map((doc) => (
              <a
                key={doc.title}
                href={doc.href}
                aria-label={`${doc.title}: ${doc.summary}`}
                className="group flex flex-col justify-between rounded-lg border border-border bg-background p-4 transition-colors hover:border-foreground/40 hover:bg-muted/30"
              >
                <div>
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-sm font-medium text-foreground">
                      {doc.title}
                    </span>
                    <ArrowRight
                      className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5"
                      aria-hidden="true"
                    />
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                    {doc.summary}
                  </p>
                </div>
                <span className="mt-3 font-mono text-[11px] text-muted-foreground">
                  {doc.href}
                </span>
              </a>
            ))}
          </div>
        </section>
      </main>

      <footer className="mx-auto mt-12 flex max-w-6xl flex-col items-center justify-between gap-2 border-t border-border px-4 py-6 font-mono text-xs text-muted-foreground sm:flex-row sm:px-6">
        <span>&gt;_ hopper · MIT · macOS (arm64/x64) &amp; Linux (glibc)</span>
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
            GitHub
          </a>
        </div>
      </footer>
    </div>
  );
};
