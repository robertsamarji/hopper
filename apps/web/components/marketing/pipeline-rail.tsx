"use client";

import { CircleDot } from "lucide-react";
import { Fragment, useState } from "react";

import { InlineCodeText } from "@/components/marketing/inline-code-text";
import {
  DEFAULT_PIPELINE_STAGE,
  DEFAULT_PIPELINE_STAGE_ID,
  PIPELINE_STAGES,
  SAMPLE_GITHUB_ISSUE,
} from "@/lib/marketing-data";
import type {
  PipelineStageDetail,
  PipelineStageId,
} from "@/lib/marketing-data";
import { cn } from "@/lib/utils";

const ISSUE_STAGE =
  PIPELINE_STAGES.find((stage) => stage.owner === "human") ??
  PIPELINE_STAGES[0];

const HOPPER_STAGES = PIPELINE_STAGES.filter(
  (stage) => stage.owner === "hopper"
);

interface IssueCardButtonProps {
  stage: PipelineStageDetail;
  isSelected: boolean;
  onSelect: () => void;
}

const IssueCardButton = ({
  stage,
  isSelected,
  onSelect,
}: IssueCardButtonProps) => (
  <button
    aria-pressed={isSelected}
    className={cn(
      "focus-visible:ring-ring flex w-full flex-1 flex-col justify-between gap-3 rounded-lg border p-3 text-left transition-all outline-none focus-visible:ring-2",
      isSelected
        ? "border-foreground bg-muted/60 text-foreground shadow-xs"
        : "border-border/80 bg-card hover:border-foreground/40 text-foreground"
    )}
    onClick={onSelect}
    type="button"
  >
    <div className="flex items-start gap-2.5">
      <CircleDot
        aria-hidden="true"
        className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
      />
      <div className="min-w-0 space-y-2">
        <span className="text-foreground block text-xs leading-snug font-medium sm:text-[13px]">
          {stage.label}
        </span>

        <div className="flex flex-wrap items-center gap-1.5">
          {SAMPLE_GITHUB_ISSUE.labels.map((label) => (
            <span
              className={cn(
                "inline-flex items-center rounded-full border px-2 py-0.5 font-mono text-[10px] leading-none font-medium",
                label === "ready-for-agent"
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                  : "border-border bg-muted text-muted-foreground"
              )}
              key={label}
            >
              {label}
            </span>
          ))}
        </div>
      </div>
    </div>

    <div className="text-muted-foreground flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pl-6 font-mono text-[11px]">
      <span>#{SAMPLE_GITHUB_ISSUE.number}</span>
      <span aria-hidden="true">·</span>
      <span>
        opened {SAMPLE_GITHUB_ISSUE.openedAgo} by {SAMPLE_GITHUB_ISSUE.author}
      </span>
    </div>
  </button>
);

interface StageButtonProps {
  stage: PipelineStageDetail;
  stepNumber: number;
  isSelected: boolean;
  subtitle: string;
  onSelect: () => void;
}

const StageButton = ({
  stage,
  stepNumber,
  isSelected,
  subtitle,
  onSelect,
}: StageButtonProps) => (
  <button
    aria-pressed={isSelected}
    className={cn(
      "focus-visible:ring-ring flex min-w-0 flex-1 flex-col items-start justify-between rounded-lg border px-2.5 py-2.5 text-left transition-all outline-none focus-visible:ring-2 sm:px-3",
      isSelected
        ? "border-primary bg-primary text-primary-foreground shadow-xs"
        : "border-border bg-background text-muted-foreground hover:border-foreground/40 hover:text-foreground"
    )}
    onClick={onSelect}
    type="button"
  >
    <div className="w-full">
      <span
        className={cn(
          "block font-mono text-[10px] tracking-wider uppercase",
          isSelected ? "text-primary-foreground/75" : "text-muted-foreground"
        )}
      >
        Step {stepNumber}
      </span>
      <span className="mt-1 block text-xs leading-snug font-medium">
        {stage.label}
      </span>
    </div>
    <span
      className={cn(
        "mt-2 font-mono text-[10px]",
        isSelected ? "text-primary-foreground/80" : "text-muted-foreground"
      )}
    >
      {subtitle}
    </span>
  </button>
);

interface StageConnectorProps {
  isActive: boolean;
}

const StageConnector = ({ isActive }: StageConnectorProps) => (
  <div
    aria-hidden="true"
    className={cn(
      "flex shrink-0 items-center justify-center transition-colors",
      isActive ? "text-foreground" : "text-muted-foreground/55"
    )}
  >
    <svg
      aria-hidden="true"
      className="hidden h-4 w-5 sm:block"
      fill="none"
      viewBox="0 0 20 16"
      xmlns="http://www.w3.org/2000/svg"
    >
      <line
        stroke="currentColor"
        strokeDasharray="3 3"
        strokeLinecap="round"
        strokeWidth="1.5"
        x1="1"
        x2="16"
        y1="8"
        y2="8"
      />
      <path
        d="M12.5 4.5L16.5 8L12.5 11.5"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.5"
      />
    </svg>
    <svg
      aria-hidden="true"
      className="h-5 w-4 sm:hidden"
      fill="none"
      viewBox="0 0 16 20"
      xmlns="http://www.w3.org/2000/svg"
    >
      <line
        stroke="currentColor"
        strokeDasharray="3 3"
        strokeLinecap="round"
        strokeWidth="1.5"
        x1="8"
        x2="8"
        y1="1"
        y2="16"
      />
      <path
        d="M4.5 12.5L8 16.5L11.5 12.5"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.5"
      />
    </svg>
  </div>
);

export const PipelineRail = () => {
  const [selectedStageId, setSelectedStageId] = useState<PipelineStageId>(
    DEFAULT_PIPELINE_STAGE_ID
  );

  const activeStage =
    PIPELINE_STAGES.find((stage) => stage.id === selectedStageId) ??
    DEFAULT_PIPELINE_STAGE;

  const selectedHopperIndex = HOPPER_STAGES.findIndex(
    (stage) => stage.id === selectedStageId
  );

  return (
    <section
      className="border-border bg-muted/25 scroll-mt-14 border-y py-16 sm:py-20"
      id="pipeline"
    >
      <div className="mx-auto max-w-5xl px-4 sm:px-6">
        <p className="text-muted-foreground font-mono text-xs tracking-wider uppercase">
          Automate your workflow
        </p>
        <h2 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
          From Backlog to PR
        </h2>

        <div className="mt-8 grid gap-4 lg:grid-cols-[1fr_1.45fr]">
          {/* GitHub Issue */}
          <div className="border-border bg-background flex flex-col rounded-xl border p-4">
            <div className="text-muted-foreground mb-3 text-xs">
              <span className="font-mono tracking-wider uppercase">
                GitHub Issue
              </span>
            </div>
            <IssueCardButton
              isSelected={selectedStageId === ISSUE_STAGE.id}
              onSelect={() => {
                setSelectedStageId(ISSUE_STAGE.id);
              }}
              stage={ISSUE_STAGE}
            />
          </div>

          {/* Hopper stages */}
          <div className="border-foreground/25 bg-card flex flex-col rounded-xl border p-4 shadow-xs">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-foreground font-mono font-medium tracking-wider uppercase">
                Automated by Hopper
              </span>
              <span className="text-muted-foreground font-mono">
                Example pipeline
              </span>
            </div>
            <div className="flex flex-1 flex-col sm:flex-row sm:items-stretch">
              {HOPPER_STAGES.map((stage, index) => (
                <Fragment key={stage.id}>
                  <StageButton
                    isSelected={selectedStageId === stage.id}
                    onSelect={() => {
                      setSelectedStageId(stage.id);
                    }}
                    stage={stage}
                    stepNumber={index + 1}
                    subtitle={stage.kind}
                  />
                  {index < HOPPER_STAGES.length - 1 && (
                    <StageConnector isActive={selectedHopperIndex > index} />
                  )}
                </Fragment>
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
            {activeStage.kind !== "issue" && (
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <p className="text-foreground text-sm font-semibold">
                  {activeStage.label}
                </p>
              </div>
            )}
            <p className="text-muted-foreground text-sm leading-relaxed">
              <InlineCodeText text={activeStage.detail} />
            </p>
          </div>
          <pre className="border-border bg-muted text-foreground max-w-full shrink-0 overflow-x-auto rounded-md border px-3 py-1.5 font-mono text-xs leading-relaxed">
            <code>{activeStage.configHint}</code>
          </pre>
        </div>
      </div>
    </section>
  );
};
