import {
  ArrowRight,
  BookOpen,
  CheckCircle2,
  GitBranch,
  ShieldCheck,
} from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";

import { ConfigExplorer } from "@/components/marketing/config-explorer";
import { HeroCommandStrip } from "@/components/marketing/hero-command-strip";
import { InlineCodeText } from "@/components/marketing/inline-code-text";
import { PipelineRail } from "@/components/marketing/pipeline-rail";
import { RunsTuiPreview } from "@/components/marketing/runs-tui-preview";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { highlightConfigSlices } from "@/lib/highlight-config-slices";
import {
  DOCS_PORTAL_SECTIONS,
  DOCS_URL,
  GITHUB_REPO_URL,
  HOPPER_CONFIG_SLICES,
  MARKETING_METADATA,
  SAFETY_GUARANTEES,
} from "@/lib/marketing-data";

export const metadata: Metadata = {
  description: MARKETING_METADATA.description,
  openGraph: {
    description: MARKETING_METADATA.description,
    title: MARKETING_METADATA.title,
    type: "website",
    url: "/",
  },
  title: MARKETING_METADATA.title,
  twitter: {
    card: "summary_large_image",
    description: MARKETING_METADATA.description,
    title: MARKETING_METADATA.title,
  },
};

const MarketingPage = async () => {
  const highlightedSlices = await highlightConfigSlices(HOPPER_CONFIG_SLICES);

  return (
    <main id="top">
      {/* Centered Editorial Hero */}
      <section className="mx-auto max-w-4xl px-4 pt-16 pb-16 text-center sm:px-6 sm:pt-28 sm:pb-20">
        <div className="border-border bg-muted/60 text-muted-foreground mb-6 inline-flex items-center gap-2 rounded-full border px-3 py-1 font-mono text-xs">
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full bg-emerald-500"
          />
          <span>Compose your own software factory</span>
        </div>

        <h1 className="mx-auto max-w-3xl text-4xl font-semibold tracking-tight text-balance sm:text-6xl sm:leading-[1.06]">
          Ship GitHub issues in your sleep, literally.
        </h1>

        <p className="text-muted-foreground mx-auto mt-6 max-w-3xl text-base leading-relaxed sm:text-lg">
          Hopper is an open-source CLI that runs a configurable pipeline of
          shell commands and AI agent prompts against matching GitHub issues
          locally. Got issues? Don&apos;t manually prompt the same workflow over
          and over, let Hopper flow through them.
        </p>

        <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
          <Link
            className={buttonVariants({ size: "lg", variant: "default" })}
            href={DOCS_URL}
          >
            <BookOpen aria-hidden="true" className="size-4" />
            Read the Docs
            <ArrowRight aria-hidden="true" className="size-4" />
          </Link>
          <a
            className={buttonVariants({ size: "lg", variant: "outline" })}
            href={GITHUB_REPO_URL}
            rel="noopener noreferrer"
            target="_blank"
          >
            <GitBranch aria-hidden="true" className="size-4" />
            View on GitHub
          </a>
        </div>

        <p className="text-muted-foreground mt-4 text-xs">
          Requires the Antigravity CLI and an active subscription — more agents
          coming soon.
        </p>

        <HeroCommandStrip />
      </section>

      {/* Interactive Pipeline Rail */}
      <PipelineRail />

      {/* Explicit hopper.json Explorer */}
      <section
        className="mx-auto max-w-5xl scroll-mt-14 px-4 py-20 sm:px-6 sm:py-24"
        id="config"
      >
        <ConfigExplorer slices={highlightedSlices} />
      </section>

      {/* Interactive hopper runs OpenTUI Preview */}
      <section
        className="border-border bg-muted/25 scroll-mt-14 border-y py-20 sm:py-24"
        id="runs"
      >
        <div className="mx-auto max-w-5xl px-4 sm:px-6">
          <div className="grid items-start gap-10 lg:grid-cols-[1.15fr_0.85fr]">
            <RunsTuiPreview />

            <div className="min-w-0">
              <p className="text-muted-foreground font-mono text-xs tracking-wider uppercase">
                SQLite Run Store · OpenTUI
              </p>
              <h2 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
                Wake up to an auditable trace of every Run.
              </h2>
              <p className="text-muted-foreground mt-4 text-sm leading-relaxed sm:text-base">
                Every Step, retry attempt, Outcome Handler, and Agent Question
                is persisted progressively to a local SQLite Run Store. Browse
                overnight Flows in the keyboard-driven{" "}
                <code className="text-foreground font-mono text-[0.92em]">
                  hopper runs
                </code>{" "}
                TUI or pipe structured JSON into your own scripts.
              </p>

              <ul className="text-muted-foreground mt-6 space-y-3 text-sm">
                <li className="flex items-start gap-2.5">
                  <CheckCircle2
                    aria-hidden="true"
                    className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                  />
                  <span>
                    Inspect Run{" "}
                    <code className="text-foreground font-mono">#148</code> to
                    see a self-healed test failure,{" "}
                    <code className="text-foreground font-mono">#149</code> to
                    see an unattended Agent Question stop cleanly, or{" "}
                    <code className="text-foreground font-mono">#151</code> for
                    shared Conversation Mode.
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <CheckCircle2
                    aria-hidden="true"
                    className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
                  />
                  <span>
                    Works non-interactively in pipes and CI with{" "}
                    <code className="text-foreground font-mono">
                      --format json|yaml|md|toon
                    </code>
                    .
                  </span>
                </li>
              </ul>
            </div>
          </div>
        </div>
      </section>

      {/* Overnight Safety 2x2 Ledger */}
      <section
        className="mx-auto max-w-5xl scroll-mt-14 px-4 py-20 sm:px-6 sm:py-24"
        id="safety"
      >
        <div className="max-w-2xl">
          <p className="text-muted-foreground font-mono text-xs tracking-wider uppercase">
            Overnight Safety
          </p>
          <h2 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
            Autonomous when specs are clear. Fail-safe when they aren&apos;t.
          </h2>
        </div>

        <div className="border-border mt-10 grid gap-x-10 gap-y-8 border-t pt-10 md:grid-cols-2">
          {SAFETY_GUARANTEES.map((item) => (
            <div className="space-y-2.5" key={item.title}>
              <h3 className="text-foreground flex items-center gap-2 text-base font-medium">
                <ShieldCheck
                  aria-hidden="true"
                  className="text-muted-foreground size-4 shrink-0"
                />
                <span>{item.title}</span>
              </h3>
              <p className="text-muted-foreground text-sm leading-relaxed">
                <InlineCodeText text={item.detail} />
              </p>
              <Badge className="font-mono text-[11px]" variant="outline">
                {item.tag}
              </Badge>
            </div>
          ))}
        </div>
      </section>

      {/* Closing /docs Handoff Portal */}
      <section className="mx-auto max-w-5xl px-4 pt-20 sm:px-6 sm:pt-24">
        <div className="border-border bg-card overflow-hidden rounded-2xl border">
          <div className="border-border flex flex-col justify-between gap-6 border-b p-6 sm:flex-row sm:items-center sm:p-8">
            <div>
              <h2 className="text-xl font-semibold tracking-tight sm:text-2xl">
                Ready to wire your first Pipeline?
              </h2>
              <p className="text-muted-foreground mt-1.5 text-sm">
                Start with the 5-minute Quick Start or dive straight into the{" "}
                <code className="text-foreground font-mono">hopper.json</code>{" "}
                Reference.
              </p>
            </div>
            <Link
              className={buttonVariants({ size: "lg", variant: "default" })}
              href={DOCS_URL}
            >
              Open Documentation
              <ArrowRight aria-hidden="true" className="size-4" />
            </Link>
          </div>

          <div className="divide-border grid divide-y sm:grid-cols-2 sm:divide-x lg:grid-cols-4 lg:divide-y-0">
            {DOCS_PORTAL_SECTIONS.map((section) => (
              <Link
                aria-label={`${section.title}: ${section.summary}`}
                className="hover:bg-muted/50 group flex flex-col justify-between p-5 transition-colors"
                href={section.href}
                key={section.title}
              >
                <div>
                  <div className="text-foreground flex items-center justify-between text-sm font-medium">
                    <span>{section.title}</span>
                    <ArrowRight
                      aria-hidden="true"
                      className="text-muted-foreground size-3.5 transition-transform group-hover:translate-x-0.5"
                    />
                  </div>
                  <p className="text-muted-foreground mt-1.5 text-xs leading-relaxed">
                    <InlineCodeText text={section.summary} />
                  </p>
                </div>
              </Link>
            ))}
          </div>
        </div>
      </section>
    </main>
  );
};

export default MarketingPage;
