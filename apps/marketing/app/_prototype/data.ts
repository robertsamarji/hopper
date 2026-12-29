export const GITHUB_REPO_URL = "https://github.com/robertsamarji/hopper";
export const DOCS_URL = "/docs";

export const INSTALL_COMMAND =
  "curl -fsSL https://raw.githubusercontent.com/robertsamarji/hopper/main/install.sh | sh";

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
    id: "grill",
    label: "Grill",
    owner: "human",
    kind: "decision",
    summary: "Resolve product & architecture tradeoffs up front.",
    detail:
      "You keep the high-leverage calls: scope, edge cases, and domain terminology before any code is written.",
    configHint: "Human-in-the-loop",
  },
  {
    id: "spec",
    label: "To Spec",
    owner: "human",
    kind: "decision",
    summary: "Capture an explicit specification on GitHub.",
    detail:
      "Parent issues stay protected from `hopper flow` when `skipParentIssues: true` is set in your Flow Filter.",
    configHint: "skipParentIssues: true",
  },
  {
    id: "tickets",
    label: "To Tickets",
    owner: "human",
    kind: "decision",
    summary: "Slice into sub-issues with native blockers & Labels.",
    detail:
      "Hopper injects both the sub-issue and its `<hopper-parent-issue>` automatically and skips open `blockedBy` dependencies.",
    configHint: 'includeLabels: ["ready-for-agent"]',
  },
  {
    id: "implement",
    label: "Implement",
    owner: "hopper",
    kind: "prompt",
    summary: "Agent prompt Step with automatic XML issue context.",
    detail:
      "Runs `agy acp` in `auto` OS sandbox permissions with `<hopper-issue>` and `<hopper-parent-issue>` injected automatically.",
    configHint: 'type: "prompt" · permissions: "auto"',
  },
  {
    id: "checks",
    label: "Checks & Tests",
    owner: "hopper",
    kind: "command",
    summary: "Deterministic `/bin/sh` gates with self-healing retries.",
    detail:
      "Runs real lint, typecheck, and test commands. Any non-zero exit triggers `onFail` with up to 12,000 chars of tail output and retries.",
    configHint: 'type: "command" · onFail → fix-checks.md → retry (2)',
  },
  {
    id: "review",
    label: "Review & Verify",
    owner: "hopper",
    kind: "prompt",
    summary: "Fresh unbiased review against coding standards & spec.",
    detail:
      "In `isolated` Conversation Mode, reviewers start in a clean session fed by summarized Run Context — preventing single-session drift.",
    configHint: 'addToContext: { mode: "summarize" }',
  },
  {
    id: "ship",
    label: "Ship",
    owner: "hopper",
    kind: "ship",
    summary: "Conventional Commit, PR with `Closes #N`, checklist sync.",
    detail:
      "Opens or updates the pull request, refuses to stage secret files, checks off verified criteria, and merges only when zero criteria are BLOCKED.",
    configHint: '.hopper/prompts/ship.md · permissions: "dangerously-skip"',
  },
] as const satisfies readonly PipelineStageDetail[];

export interface ConfigSlice {
  id: string;
  label: string;
  caption: string;
  code: string;
}

export const HOPPER_CONFIG_SLICES = [
  {
    id: "step-command",
    label: "Self-healing Command Step",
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
    "model": "gemini-3-pro",
    "permissions": "auto",
    "timeoutSeconds": 300,
    "prompt": { "source": "file", "path": ".hopper/prompts/fix-checks.md" },
    "maxOutputChars": 12000,
    "then": { "action": "retry", "maxRetries": 2 }
  }
}`,
  },
  {
    id: "flow-filter",
    label: "Flow Filter",
    caption:
      "Explicit Label, parent-issue, blocker, and Issue Type rules control which open GitHub issues enter `hopper flow`.",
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
  "excludeIssueTypes": { "mode": "none" }
}`,
  },
  {
    id: "conversation",
    label: "Conversation Mode",
    caption:
      "Switch between `isolated` (fresh agent session + explicit summary handoffs) and `shared` (one compacted conversation).",
    code: `"pipelines": {
  "implement-and-ship-isolated": {
    "conversation": "isolated",
    "steps": [
      {
        "name": "implement",
        "type": "prompt",
        "model": "gemini-3-pro",
        "permissions": "auto",
        "timeoutSeconds": 1200,
        "prompt": { "source": "file", "path": ".hopper/prompts/implement.md" },
        "addToContext": {
          "mode": "summarize",
          "model": "gemini-3-flash",
          "timeoutSeconds": 120
        }
      }
    ]
  }
}`,
  },
  {
    id: "ship",
    label: "Explicit Ship Permissions",
    caption:
      "Most Steps stay inside `agy`'s OS sandbox (`auto`). Only network-bound Steps like `ship` opt into `dangerously-skip`.",
    code: `{
  "name": "ship",
  "type": "prompt",
  "model": "gemini-3-pro",
  "permissions": "dangerously-skip",
  "timeoutSeconds": 600,
  "prompt": {
    "source": "file",
    "path": ".hopper/prompts/ship.md"
  },
  "addToContext": { "mode": "none" }
}`,
  },
] as const satisfies readonly ConfigSlice[];

export interface StackCommandExample {
  id: string;
  label: string;
  command: string;
  note: string;
}

export const STACK_COMMANDS = [
  {
    id: "ts",
    label: "TypeScript / Bun",
    command: "bun run check && bun run typecheck && bun test",
    note: "Auto-detected from package.json during `hopper init`.",
  },
  {
    id: "py",
    label: "Python",
    command: "ruff check . && mypy . && pytest",
    note: "Zero Node/Bun runtime coupling — every command Step runs in `/bin/sh`.",
  },
  {
    id: "go",
    label: "Go",
    command: "golangci-lint run && go test ./...",
    note: "Non-zero exit feeds redacted stderr/stdout into your `onFail` fix prompt.",
  },
  {
    id: "rust",
    label: "Rust",
    command: "cargo clippy --all-targets -- -D warnings && cargo test",
    note: "Wall-clock `timeoutSeconds` guards runaway builds overnight.",
  },
] as const satisfies readonly StackCommandExample[];

export interface SimulatedRunStep {
  name: string;
  kind: "prompt" | "command";
  status: "succeeded" | "failed" | "retried";
  duration: string;
  summary: string;
  handlerNote?: string;
}

export interface SimulatedRunRecord {
  id: string;
  status: "succeeded" | "failed" | "running" | "interrupted";
  repo: string;
  issueNumber: number;
  issueTitle: string;
  pipeline: string;
  conversation: "isolated" | "shared";
  trigger: "flow" | "issue";
  duration: string;
  started: string;
  stepStrip: string;
  failureLine?: string;
  steps: readonly SimulatedRunStep[];
}

export const SIMULATED_RUNS: readonly [
  SimulatedRunRecord,
  ...SimulatedRunRecord[],
] = [
  {
    id: "run_01js9f4k",
    status: "succeeded",
    repo: "acme/checkout",
    issueNumber: 148,
    issueTitle: "Add idempotency key validation to webhook handler",
    pipeline: "implement-and-ship-isolated",
    conversation: "isolated",
    trigger: "flow",
    duration: "4m 18s",
    started: "02:14 UTC",
    stepStrip:
      "✓ implement  ✓ check  ✓ typecheck  ↻ test (1 retry)  ✓ review-spec  ✓ ship",
    steps: [
      {
        name: "implement",
        kind: "prompt",
        status: "succeeded",
        duration: "1m 42s",
        summary:
          "Added `Idempotency-Key` header validation and unit tests in `webhook.test.ts`.",
      },
      {
        name: "test",
        kind: "command",
        status: "retried",
        duration: "34s",
        summary: "Exit 1 on attempt 1 (stale mock header); exit 0 on attempt 2.",
        handlerNote:
          "onFail → fix-checks.md (tail: 1,420 chars) → retry 1/2 succeeded",
      },
      {
        name: "review-spec",
        kind: "prompt",
        status: "succeeded",
        duration: "48s",
        summary:
          "Verified all 4 acceptance criteria against parent spec #140; zero blockers.",
      },
      {
        name: "ship",
        kind: "prompt",
        status: "succeeded",
        duration: "31s",
        summary:
          "Opened & merged PR #152 (`feat/ticket-148`) closing #148.",
      },
    ],
  },
  {
    id: "run_01js9g1m",
    status: "failed",
    repo: "acme/checkout",
    issueNumber: 149,
    issueTitle: "Support partial refunds for multi-currency invoices",
    pipeline: "implement-and-ship-isolated",
    conversation: "isolated",
    trigger: "flow",
    duration: "1m 09s",
    started: "02:19 UTC",
    stepStrip: "✗ implement (unattended-agent-question)",
    failureLine:
      "✗ unattended-agent-question at Step 'implement': Agent asked whether FX rounding uses bank or customer currency — re-run interactively with `hopper issue 149`.",
    steps: [
      {
        name: "implement",
        kind: "prompt",
        status: "failed",
        duration: "1m 09s",
        summary:
          "Paused cleanly without guessing. Question captured in Run Store for attended follow-up.",
      },
    ],
  },
  {
    id: "run_01js9h7q",
    status: "succeeded",
    repo: "acme/checkout",
    issueNumber: 151,
    issueTitle: "Emit structured metric when retry queue exceeds threshold",
    pipeline: "implement-and-ship-shared",
    conversation: "shared",
    trigger: "flow",
    duration: "2m 54s",
    started: "02:21 UTC",
    stepStrip:
      "✓ implement  ✓ check  ✓ typecheck  ✓ test  ✓ code-review  ✓ verify  ✓ ship",
    steps: [
      {
        name: "implement",
        kind: "prompt",
        status: "succeeded",
        duration: "1m 12s",
        summary:
          "Wired `retry_queue_depth` gauge and threshold alert in worker loop.",
      },
      {
        name: "code-review",
        kind: "prompt",
        status: "succeeded",
        duration: "51s",
        summary:
          "Parallel standards + spec sub-agents confirmed clean diff and 100% test pass.",
      },
      {
        name: "ship",
        kind: "prompt",
        status: "succeeded",
        duration: "28s",
        summary:
          "Committed `feat(metrics): emit retry queue threshold` and merged PR #153.",
      },
    ],
  },
];

export const SAFETY_GUARANTEES = [
  {
    title: "Unattended Agent Questions never guess",
    detail:
      "In attended `hopper issue` runs, mid-step Agent Questions pause the Step timer and render inline in your terminal. In `hopper flow` or CI, Hopper fails cleanly with `unattended-agent-question` so you resolve the ambiguity yourself.",
    tag: "unattended-agent-question",
  },
  {
    title: "Explicit per-Step permission boundaries",
    detail:
      "Choose `plan`, `accept-edits`, `auto` (OS sandbox), or `dangerously-skip` on every prompt Step. Unexpected permission prompts are auto-rejected with `permission-denied` instead of silently hanging.",
    tag: "4 permission modes",
  },
  {
    title: "Flow Filter protects specs & blocked tickets",
    detail:
      "Skip parent issues, skip issues with open native `blockedBy` dependencies, filter by Labels and Issue Types, preview with `--dry-run`, and cap blast radius with `--limit`.",
    tag: "hopper flow --dry-run",
  },
  {
    title: "Secret redaction & local SQLite Run Store",
    detail:
      "Detected secrets are redacted before writing Run Context or persisting Runs to `~/.local/state/hopper/runs.db` (`0600`). Credentials live separately in `credentials.json` (`0600`).",
    tag: "XDG 0600 · WAL SQLite",
  },
] as const;

export const DOCS_SECTIONS = [
  {
    title: "Quick Start",
    href: "/docs/quick-start",
    summary: "Install the binary, run `hopper setup`, and ship your first issue.",
  },
  {
    title: "Learn",
    href: "/docs/learn",
    summary: "Pipelines, Conversation Modes, Run Context, and Outcome Handlers.",
  },
  {
    title: "Guides",
    href: "/docs/guides",
    summary: "Running `hopper flow` safely overnight and customizing Starter Config.",
  },
  {
    title: "Reference",
    href: "/docs/reference",
    summary: "Every CLI flag, `hopper.json` schema field, and XDG path.",
  },
] as const;
