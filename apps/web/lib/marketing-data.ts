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

export interface PipelineStageDetail {
  id: string;
  label: string;
  owner: "human" | "hopper";
  kind: "decision" | "prompt" | "command" | "ship";
  summary: string;
  detail: string;
  configHint: string;
}

export const PIPELINE_STAGES = [
  {
    configHint: "Human-in-the-loop",
    detail:
      "You keep the high-leverage calls: scope, edge cases, and domain terminology before any code is written.",
    id: "grill",
    kind: "decision",
    label: "Grill",
    owner: "human",
    summary: "Resolve product & architecture tradeoffs up front.",
  },
  {
    configHint: "skipParentIssues: true",
    detail:
      "Parent issues stay protected from `hopper flow` when `skipParentIssues: true` is configured in your Flow Filter.",
    id: "spec",
    kind: "decision",
    label: "To Spec",
    owner: "human",
    summary: "Capture an explicit specification on GitHub.",
  },
  {
    configHint: 'includeLabels: ["ready-for-agent"]',
    detail:
      "Hopper injects the Issue Preamble (`<hopper-issue>` and `<hopper-parent-issue>`) automatically and skips open `blockedBy` dependencies.",
    id: "tickets",
    kind: "decision",
    label: "To Tickets",
    owner: "human",
    summary: "Slice into sub-issues with native blockers & Labels.",
  },
  {
    configHint: 'type: "prompt" · permissions: "auto"',
    detail:
      "Runs `agy acp` under the `auto` Permission Mode with the Issue Preamble (`<hopper-issue>` and `<hopper-parent-issue>`) injected automatically.",
    id: "implement",
    kind: "prompt",
    label: "Implement",
    owner: "hopper",
    summary: "Agent prompt Step with automatic Issue Preamble injection.",
  },
  {
    configHint: 'type: "command" · onFail → fix-checks.md → retry (2)',
    detail:
      "Runs real lint, typecheck, and test commands. Any non-zero exit triggers an `onFail` Outcome Handler with up to 12,000 chars of redacted tail output and retries.",
    id: "checks",
    kind: "command",
    label: "Checks & Tests",
    owner: "hopper",
    summary: "Deterministic `/bin/sh` gates with self-healing retries.",
  },
  {
    configHint: 'addToContext: { mode: "summarize" }',
    detail:
      "In `isolated` Conversation Mode, reviewers start in a fresh agent conversation fed by summarized Run Context — preventing context drift across Steps.",
    id: "review",
    kind: "prompt",
    label: "Review & Verify",
    owner: "hopper",
    summary: "Fresh unbiased review against coding standards & spec.",
  },
  {
    configHint: '.hopper/prompts/ship.md · permissions: "dangerously-skip"',
    detail:
      "Opens or updates the pull request under an explicit `dangerously-skip` Permission Mode, refuses to stage secret files, checks off verified criteria, and merges only when zero criteria are BLOCKED.",
    id: "ship",
    kind: "ship",
    label: "Ship",
    owner: "hopper",
    summary: "Conventional Commit, PR with `Closes #N`, checklist sync.",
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
