"use client";

import { useState } from "react";

import { InlineCodeText } from "@/components/marketing/inline-code-text";
import {
  DEFAULT_PIPELINE_STAGE,
  DEFAULT_PIPELINE_STAGE_ID,
  PIPELINE_STAGES,
} from "@/lib/marketing-data";
import type {
  PipelineStageDetail,
  PipelineStageId,
} from "@/lib/marketing-data";
import { cn } from "@/lib/utils";

const HUMAN_STAGES = PIPELINE_STAGES.filter((stage) => stage.owner === "human");

const HOPPER_STAGES = PIPELINE_STAGES.filter(
  (stage) => stage.owner === "hopper"
);

interface StageButtonProps {
  stage: PipelineStageDetail;
  isSelected: boolean;
  subtitle: string;
  variant: "human" | "hopper";
  onSelect: () => void;
}

const STAGE_BUTTON_STYLES = {
  hopper: {
    default:
      "border-border bg-background text-muted-foreground hover:border-foreground/40 hover:text-foreground",
    selected: "border-primary bg-primary text-primary-foreground shadow-xs",
  },
  human: {
    default:
      "border-border/80 bg-card text-muted-foreground hover:border-foreground/40 hover:text-foreground",
    selected: "border-foreground bg-muted/70 text-foreground shadow-xs",
  },
} as const;

const StageButton = ({
  stage,
  isSelected,
  subtitle,
  variant,
  onSelect,
}: StageButtonProps) => {
  const variantClasses = isSelected
    ? STAGE_BUTTON_STYLES[variant].selected
    : STAGE_BUTTON_STYLES[variant].default;

  const subtitleClasses =
    variant === "hopper" && isSelected
      ? "text-primary-foreground/80"
      : "text-muted-foreground";

  return (
    <button
      aria-pressed={isSelected}
      className={cn(
        "focus-visible:ring-ring flex min-w-0 flex-col items-start rounded-lg border px-2.5 py-2.5 text-left transition-all outline-none focus-visible:ring-2 sm:px-3",
        variantClasses
      )}
      onClick={onSelect}
      type="button"
    >
      <span
        className={cn(
          "text-xs font-medium",
          variant === "human" && "text-foreground"
        )}
      >
        {stage.label}
      </span>
      <span className={cn("mt-1 font-mono text-[10px]", subtitleClasses)}>
        {subtitle}
      </span>
    </button>
  );
};

export const PipelineRail = () => {
  const [selectedStageId, setSelectedStageId] = useState<PipelineStageId>(
    DEFAULT_PIPELINE_STAGE_ID
  );

  const activeStage =
    PIPELINE_STAGES.find((stage) => stage.id === selectedStageId) ??
    DEFAULT_PIPELINE_STAGE;

  return (
    <section
      className="border-border bg-muted/25 scroll-mt-14 border-y py-16 sm:py-20"
      id="pipeline"
    >
      <div className="mx-auto max-w-5xl px-4 sm:px-6">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
          <div>
            <p className="text-muted-foreground font-mono text-xs tracking-wider uppercase">
              Human judgment up front · Hopper execution overnight
            </p>
            <h2 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
              From Backlog to Merged PR without Context Drift
            </h2>
          </div>
          <p className="text-muted-foreground max-w-sm text-sm">
            Select any stage to inspect how Hopper separates human decisions
            from deterministic Steps.
          </p>
        </div>

        <div className="mt-8 grid gap-4 lg:grid-cols-[1fr_1.45fr]">
          {/* Human stages */}
          <div className="border-border bg-background rounded-xl border p-4">
            <div className="text-muted-foreground mb-3 flex items-center justify-between text-xs">
              <span className="font-mono tracking-wider uppercase">
                You Decide
              </span>
              <span>Interactive</span>
            </div>
            <div className="grid grid-cols-3 gap-2">
              {HUMAN_STAGES.map((stage) => (
                <StageButton
                  isSelected={selectedStageId === stage.id}
                  key={stage.id}
                  onSelect={() => {
                    setSelectedStageId(stage.id);
                  }}
                  stage={stage}
                  subtitle="GitHub"
                  variant="human"
                />
              ))}
            </div>
          </div>

          {/* Hopper stages */}
          <div className="border-foreground/25 bg-card rounded-xl border p-4 shadow-xs">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-foreground font-mono font-medium tracking-wider uppercase">
                Automated by Hopper
              </span>
              <span className="text-muted-foreground font-mono">
                hopper issue · hopper flow
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {HOPPER_STAGES.map((stage) => (
                <StageButton
                  isSelected={selectedStageId === stage.id}
                  key={stage.id}
                  onSelect={() => {
                    setSelectedStageId(stage.id);
                  }}
                  stage={stage}
                  subtitle={stage.kind}
                  variant="hopper"
                />
              ))}
            </div>
          </div>
        </div>

        {/* Selected Stage Detail Strip */}
        <div
          aria-live="polite"
          className="border-border bg-background mt-4 flex flex-col justify-between gap-4 rounded-xl border px-4 py-4 sm:flex-row sm:items-center sm:px-5"
        >
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="text-foreground text-sm font-semibold">
                {activeStage.label}
              </span>
              <span className="text-muted-foreground text-xs">
                — <InlineCodeText text={activeStage.summary} />
              </span>
            </div>
            <p className="text-muted-foreground text-sm leading-relaxed">
              <InlineCodeText text={activeStage.detail} />
            </p>
          </div>
          <code className="border-border bg-muted text-foreground max-w-full shrink-0 overflow-x-auto rounded-md border px-2.5 py-1 font-mono text-xs">
            {activeStage.configHint}
          </code>
        </div>
      </div>
    </section>
  );
};
