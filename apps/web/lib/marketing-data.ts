export const GITHUB_REPO_URL = "https://github.com/robertsamarji/hopper";
export const DOCS_URL = "/docs";

export const INSTALL_COMMAND =
  "curl -fsSL https://raw.githubusercontent.com/robertsamarji/hopper/main/install.sh | sh";

export const MARKETING_METADATA = {
  description:
    "Run configurable Pipelines of shell commands and AI agent prompts against GitHub issues — even while you sleep.",
  title: "Hopper — Compose your own software factory",
} as const;

export interface MarketingNavLink {
  href: string;
  label: string;
}

export const MARKETING_NAV_LINKS = [
  { href: "#pipeline", label: "Pipeline" },
  { href: "#config", label: "hopper.json" },
  { href: "#runs", label: "Runs TUI" },
  { href: "#safety", label: "Safety" },
] as const satisfies readonly MarketingNavLink[];

export interface HeroCommandItem {
  id: string;
  label: string;
  command: string;
}

export const HERO_COMMANDS = [
  { command: INSTALL_COMMAND, id: "install", label: "Install" },
  { command: "hopper setup", id: "setup", label: "Setup" },
  { command: "hopper flow --dry-run", id: "flow", label: "Preview Flow" },
] as const satisfies readonly HeroCommandItem[];

export type HeroCommandId = (typeof HERO_COMMANDS)[number]["id"];

export const DEFAULT_HERO_COMMAND_ID: HeroCommandId = HERO_COMMANDS[0].id;

export interface SampleGithubIssue {
  number: number;
  repo: string;
  author: string;
  openedAgo: string;
  title: string;
  labels: readonly string[];
}

export const SAMPLE_GITHUB_ISSUE: SampleGithubIssue = {
  author: "robertsamarji",
  labels: ["ready-for-agent", "ui"],
  number: 69,
  openedAgo: "2d ago",
  repo: "robertsamarji/hopper",
  title: "refactor(ui): Standardise Button primitives",
};

export interface PipelineStageDetail {
  id: string;
  label: string;
  owner: "human" | "hopper";
  kind: "issue" | "prompt" | "command" | "ship";
  summary: string;
  detail: string;
  configHint: string;
}

export const PIPELINE_STAGES = [
  {
    configHint:
      'includeLabels: ["ready-for-agent"],\nskipParentIssues: true,\nskipBlockedIssues: true,\nskipIssuesWithOpenPr: true',
    detail:
      "Hopper matches eligible open issues and runs a pipeline of AI agent prompt and shell command steps that you've configured against them. In isolated mode, it injects the issue, its parent (if extant) and prior step summaries as context into every prompt step. In shared mode, it injects that issue context into the first prompt step and subsequent prompt steps share a single conversation.",
    id: "issue",
    kind: "issue",
    label: SAMPLE_GITHUB_ISSUE.title,
    owner: "human",
    summary: "",
  },
  {
    configHint: '"conversation": "isolated",\n...\n"prompt": {\n  "source": "inline",\n  "text": "Implement issue #{{issue.number}} using the /tdd skill."\n}',
    detail:
      "Runs your prompt with issue and parent issue context auto-injected. `isolated` mode summarises the run for later steps. `shared` mode keeps later prompt steps in the same conversation.",
    id: "implement",
    kind: "prompt",
    label: "Implement",
    owner: "hopper",
    summary: "",
  },
  {
    configHint: '"command": "bun run fix && bun run check && bun run test",\n"addToContext": {\n  "mode": "basic"\n},\n"onFail": {\n  "action": "prompt",\n  "prompt": {\n    "source": "file",\n    "path": ".hopper/prompts/fix-checks.md"\n  },',
    detail:
      "Runs your lint, typecheck, and test commands. Non-zero exit triggers a self-healing prompt (with retries) you've written to fix the issue.",
    id: "checks",
    kind: "command",
    label: "Checks & Tests",
    owner: "hopper",
    summary: "",
  },
  {
    configHint: '"conversation": "isolated",\n...\n"prompt": {\n  "source": "file",\n  "path": ".hopper/prompts/review-verify.md"\n},\n"addToContext": {\n  "mode": "summarize",\n}',
    detail:
      "Runs your review and verification prompt. `isolated` mode uses a fresh conversation with issue and step summaries. `shared` mode reuses the current conversation and auto-injects command step context.",
    id: "review",
    kind: "prompt",
    label: "Review & Verify",
    owner: "hopper",
    summary: "",
  },
  {
    configHint: '"type": "prompt",\n"model": "gemini-helium-low",\n"permissions": "dangerously-skip",\n"prompt": { \n  "source": "file",  \n  "path": ".hopper/prompts/ship.md"\n}',
    detail:
      "Runs your ship prompt using the `gemini-helium-low` model with Antgravity's `dangerously-skip` permission mode so it doesn't ask permission to run commands.",
    id: "ship",
    kind: "prompt",
    label: "Ship",
    owner: "hopper",
    summary: "",
  },
] as const satisfies readonly PipelineStageDetail[];

export type PipelineStageId = (typeof PIPELINE_STAGES)[number]["id"];

export const DEFAULT_PIPELINE_STAGE_ID: PipelineStageId = "checks";

export const DEFAULT_PIPELINE_STAGE: PipelineStageDetail =
  PIPELINE_STAGES.find((stage) => stage.id === DEFAULT_PIPELINE_STAGE_ID) ??
  PIPELINE_STAGES[0];

export interface ConfigSlice {
  id: string;
  label: string;
  caption: string;
  code: string;
}

export const HOPPER_CONFIG_SLICES = [
  {
    caption:
      "Real shell checks backed by an Outcome Handler that feeds redacted tail output to a fix prompt and retries automatically.",
    code: `{
  "name": "test",
  "type": "command",
  "command": "bun test",
  "timeoutSeconds": 300,
  "addToContext": { "mode": "basic" },
  "onSuccess": { "action": "continue" },
  "onFail": {
    "action": "prompt",
    "model": "<primary-model-slug>",
    "permissions": "auto",
    "timeoutSeconds": 300,
    "prompt": { "source": "file", "path": ".hopper/prompts/fix-checks.md" },
    "maxOutputChars": 12000,
    "then": { "action": "retry", "maxRetries": 2 }
  }
}`,
    id: "step-command",
    label: "Self-healing Command Step",
  },
  {
    caption:
      "Explicit Label, parent-issue, blocker, open-PR, and Issue Type rules control which open GitHub issues enter `hopper flow`.",
    code: `"flow": {
  "includeLabels": {
    "mode": "match-any",
    "labels": ["ready-for-agent"]
  },
  "excludeLabels": {
    "mode": "any",
    "labels": ["needs-triage", "needs-info", "ready-for-human", "wontfix"]
  },
  "skipParentIssues": true,
  "skipBlockedIssues": true,
  "skipIssuesWithOpenPr": true,
  "excludeIssueTypes": { "mode": "none" }
}`,
    id: "flow-filter",
    label: "Flow Filter",
  },
  {
    caption:
      "Switch between `isolated` (fresh agent conversation + summarized Run Context handoffs) and `shared` (one continuous conversation).",
    code: `"pipelines": {
  "implement-and-ship-isolated": {
    "conversation": "isolated",
    "steps": [
      {
        "name": "implement",
        "type": "prompt",
        "model": "<primary-model-slug>",
        "permissions": "auto",
        "timeoutSeconds": 1200,
        "prompt": { "source": "file", "path": ".hopper/prompts/implement.md" },
        "addToContext": {
          "mode": "summarize",
          "model": "<summarizer-model-slug>",
          "timeoutSeconds": 120
        }
      }
    ]
  }
}`,
    id: "conversation",
    label: "Conversation Mode",
  },
  {
    caption:
      "Most Steps run under the `auto` Permission Mode. Only network-bound Steps like `ship` opt into `dangerously-skip`.",
    code: `{
  "name": "ship",
  "type": "prompt",
  "model": "<primary-model-slug>",
  "permissions": "dangerously-skip",
  "timeoutSeconds": 600,
  "prompt": {
    "source": "file",
    "path": ".hopper/prompts/ship.md"
  },
  "addToContext": { "mode": "none" }
}`,
    id: "ship",
    label: "Explicit Ship Permissions",
  },
] as const satisfies readonly ConfigSlice[];

export type ConfigSliceId = (typeof HOPPER_CONFIG_SLICES)[number]["id"];

export const DEFAULT_CONFIG_SLICE_ID: ConfigSliceId = "step-command";

export interface SafetyGuarantee {
  title: string;
  detail: string;
  tag: string;
}

export const SAFETY_GUARANTEES = [
  {
    detail:
      "In attended `hopper issue` Runs, mid-Step Agent Questions pause the Step timer and render inline in your terminal. In `hopper flow` or CI, Hopper fails cleanly with `unattended-agent-question` so you resolve the ambiguity yourself.",
    tag: "unattended-agent-question",
    title: "Unattended Agent Questions never guess",
  },
  {
    detail:
      "Choose `plan`, `accept-edits`, `auto`, or `dangerously-skip` on every prompt Step and prompt Outcome Handler. Unexpected permission prompts are auto-rejected with `permission-denied` instead of silently hanging.",
    tag: "4 Permission Modes",
    title: "Explicit per-Step Permission Modes",
  },
  {
    detail:
      "Skip parent issues, open native `blockedBy` dependencies, and issues with open linked PRs, filter by Labels and Issue Types, preview with `hopper flow --dry-run`, and cap blast radius with `--limit`.",
    tag: "hopper flow --dry-run",
    title: "Flow Filter protects specs & blocked tickets",
  },
  {
    detail:
      "Detected secrets are redacted before writing Run Context or persisting Runs to `~/.local/state/hopper/runs.db` (`0600`). Credentials live separately in the Credentials Store (`credentials.json`, `0600`).",
    tag: "XDG 0600 · WAL SQLite",
    title: "Secret redaction & local SQLite Run Store",
  },
] as const satisfies readonly SafetyGuarantee[];

export interface DocsPortalSection {
  title: string;
  href: string;
  summary: string;
}

export const DOCS_PORTAL_SECTIONS = [
  {
    href: "/docs/quick-start",
    summary:
      "Complete Installation, run `hopper setup`, and ship your first issue.",
    title: "Quick Start",
  },
  {
    href: "/docs/learn/why-hopper",
    summary:
      "Pipelines, Conversation Modes, Run Context, and Outcome Handlers.",
    title: "Learn",
  },
  {
    href: "/docs/guides/run-overnight-flows-safely",
    summary:
      "Run `hopper flow` safely overnight and customize your Starter Config.",
    title: "Guides",
  },
  {
    href: "/docs/reference/cli/overview",
    summary: "Every CLI flag, `hopper.json` schema field, and XDG path.",
    title: "Reference",
  },
] as const satisfies readonly DocsPortalSection[];
