import { describe, expect, it } from "bun:test";

import {
  DEFAULT_CONFIG_SLICE_ID,
  DEFAULT_PIPELINE_STAGE_ID,
  DOCS_PORTAL_SECTIONS,
  HERO_COMMANDS,
  HOPPER_CONFIG_SLICES,
  MARKETING_METADATA,
  MARKETING_NAV_LINKS,
  PIPELINE_STAGES,
  SAFETY_GUARANTEES,
  SAMPLE_GITHUB_ISSUE,
} from "./marketing-data";

const FORBIDDEN_DRIFT_PATTERNS = [
  /\bworkflow\b/iu,
  /\bsession\b/iu,
  /\bsandbox mode\b/iu,
];

const collectAllMarketingText = (): string[] => [
  MARKETING_METADATA.title,
  MARKETING_METADATA.description,
  ...HERO_COMMANDS.flatMap((item) => [item.label, item.command]),
  ...PIPELINE_STAGES.flatMap((stage) => [
    stage.label,
    stage.summary,
    stage.detail,
    stage.configHint,
  ]),
  ...HOPPER_CONFIG_SLICES.flatMap((slice) => [
    slice.label,
    slice.caption,
    slice.code,
  ]),
  ...SAFETY_GUARANTEES.flatMap((item) => [item.title, item.detail, item.tag]),
  ...DOCS_PORTAL_SECTIONS.flatMap((section) => [
    section.title,
    section.summary,
  ]),
];

describe("marketing data contract", () => {
  it("sets canonical page metadata title and description", () => {
    expect(MARKETING_METADATA).toEqual({
      description:
        "Run configurable Pipelines of shell commands and AI agent prompts against GitHub issues — even while you sleep.",
      title: "Hopper — Compose your own software factory",
    });
  });

  it("contains zero forbidden GLOSSARY.md drift terms across all copy", () => {
    const texts = collectAllMarketingText();

    for (const text of texts) {
      for (const pattern of FORBIDDEN_DRIFT_PATTERNS) {
        expect(text).not.toMatch(pattern);
      }
    }
  });

  it("defines the 4 sticky header section anchors including Runs TUI", () => {
    expect(MARKETING_NAV_LINKS).toEqual([
      { href: "#pipeline", label: "Pipeline" },
      { href: "#config", label: "hopper.json" },
      { href: "#runs", label: "Runs TUI" },
      { href: "#safety", label: "Safety" },
    ]);
  });

  it("defines the 3 hero command tabs in order", () => {
    expect(HERO_COMMANDS.map((item) => item.label)).toEqual([
      "Install",
      "Setup",
      "Preview Flow",
    ]);
    expect(HERO_COMMANDS.map((item) => item.command)).toEqual([
      "curl -fsSL https://raw.githubusercontent.com/robertsamarji/hopper/main/install.sh | sh",
      "hopper setup",
      "hopper flow --dry-run",
    ]);
  });

  it("splits Pipeline stages into a GitHub Issue and Automated by Hopper with Checks & Tests selected by default", () => {
    const humanStages = PIPELINE_STAGES.filter(
      (stage) => stage.owner === "human"
    );

    const hopperStages = PIPELINE_STAGES.filter(
      (stage) => stage.owner === "hopper"
    );

    expect(humanStages.map((stage) => stage.label)).toEqual([
      SAMPLE_GITHUB_ISSUE.title,
    ]);
    expect(hopperStages.map((stage) => stage.label)).toEqual([
      "Implement",
      "Checks & Tests",
      "Review & Verify",
      "Ship",
    ]);
    expect(DEFAULT_PIPELINE_STAGE_ID).toBe("checks");

    const allStageCopy = PIPELINE_STAGES.map((stage) => stage.detail).join(" ");
    expect(allStageCopy).toContain("Permission Mode");
    expect(allStageCopy).toContain("Issue Preamble");
    expect(allStageCopy).toContain("Conversation Mode");
    expect(allStageCopy).toContain("Run Context");
  });

  it("defines 4 hopper.json slices using model slug placeholders", () => {
    expect(HOPPER_CONFIG_SLICES.map((slice) => slice.label)).toEqual([
      "Self-healing Command Step",
      "Flow Filter",
      "Conversation Mode",
      "Explicit Ship Permissions",
    ]);
    expect(DEFAULT_CONFIG_SLICE_ID).toBe("step-command");

    const allCode = HOPPER_CONFIG_SLICES.map((slice) => slice.code).join("\n");
    expect(allCode).toContain("<primary-model-slug>");
    expect(allCode).toContain("<summarizer-model-slug>");
    expect(allCode).not.toContain("gemini-");
  });

  it("defines the 4 overnight safety guarantees with canonical tags", () => {
    expect(SAFETY_GUARANTEES.map((item) => item.tag)).toEqual([
      "unattended-agent-question",
      "4 Permission Modes",
      "hopper flow --dry-run",
      "XDG 0600 · WAL SQLite",
    ]);
  });

  it("links the 4 closing docs portal cards to concrete destinations", () => {
    expect(
      DOCS_PORTAL_SECTIONS.map((section) => ({
        href: section.href,
        title: section.title,
      }))
    ).toEqual([
      { href: "/docs/quick-start", title: "Quick Start" },
      { href: "/docs/learn/why-hopper", title: "Learn" },
      { href: "/docs/guides/run-overnight-flows-safely", title: "Guides" },
      { href: "/docs/reference/cli/overview", title: "Reference" },
    ]);
  });
});
