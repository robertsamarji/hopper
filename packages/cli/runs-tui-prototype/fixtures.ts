// THROWAWAY PROTOTYPE — fixtures for hopper runs OpenTUI viewer & deletion flow (#62)
// Mirrors the Run / Step / Outcome Handler / Truncation / Failure contracts decided in #57, #59, #61.

export type RunStatus = "running" | "succeeded" | "failed" | "interrupted";

export interface TruncatedText {
  text: string;
  truncated: boolean;
  omittedChars: number;
}

export interface SummarizationRecord {
  status: "succeeded" | "failed";
  model: string;
  durationSeconds: number;
  numTurns: number;
  stderr?: TruncatedText;
  error?: string;
}

export interface PromptOutcomeHandler {
  branch: "onSuccess" | "onFail";
  kind: "prompt";
  name: string;
  status: RunStatus;
  model: string;
  durationSeconds: number;
  numTurns: number;
  conversationId: string;
  response: TruncatedText;
  stderr?: TruncatedText;
  then: string;
}

export interface CommandOutcomeHandler {
  branch: "onSuccess" | "onFail";
  kind: "command";
  name: string;
  command: string;
  status: RunStatus;
  exitCode: number | null;
  durationMs: number;
  stdout: TruncatedText;
  stderr: TruncatedText;
  then: string;
}

export interface ControlOutcomeHandler {
  branch: "onSuccess" | "onFail";
  kind: "control";
  then: string;
}

export type OutcomeHandlerRecord =
  | PromptOutcomeHandler
  | CommandOutcomeHandler
  | ControlOutcomeHandler;

export interface CommandAttempt {
  attempt: number;
  command: string;
  status: RunStatus;
  exitCode: number | null;
  signal?: string;
  durationMs: number;
  stdout: TruncatedText;
  stderr: TruncatedText;
  outcomeHandler?: OutcomeHandlerRecord;
}

export interface PromptStepVisit {
  id: string;
  kind: "prompt";
  stepName: string;
  visit: number;
  status: RunStatus;
  model: string;
  permissions: "read-only" | "workspace-write";
  conversationId: string;
  durationSeconds: number;
  numTurns: number;
  includedPreamble: boolean;
  promptSource: { source: "inline" } | { source: "file"; path: string };
  response?: TruncatedText;
  summary?: TruncatedText;
  summarization?: SummarizationRecord;
  stderr?: TruncatedText;
  failure?: {
    kind: string;
    message: string;
  };
  transition: string;
}

export interface CommandStepVisit {
  id: string;
  kind: "command";
  stepName: string;
  visit: number;
  status: RunStatus;
  durationMs: number;
  attempts: CommandAttempt[];
  transition: string;
}

export type StepVisit = PromptStepVisit | CommandStepVisit;

export interface RunFixture {
  id: string;
  repo: string;
  projectRoot: string;
  pipelineName: string;
  conversation: "isolated" | "shared";
  sharedConversationId?: string;
  trigger: "issue";
  issue: {
    number: number;
    title: string;
    url: string;
    labels: string[];
    issueType?: string;
    parentNumber?: number;
  };
  status: RunStatus;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  failure?: {
    kind: string;
    stepName: string;
    message: string;
  };
  steps: StepVisit[];
}

export type ScopePreset =
  | "current"
  | "all"
  | "outside"
  | "failed"
  | "empty-filtered"
  | "empty-store";

export const SCOPE_PRESET_ORDER: readonly ScopePreset[] = [
  "current",
  "all",
  "outside",
  "failed",
  "empty-filtered",
  "empty-store",
];

export const CURRENT_REPO = "robertsamarji/hopper";

// 256-color-safe high-contrast palette for Apple_Terminal / tmux / SSH
export const PALETTE = {
  bg: "#121212",
  bgPanel: "#1c1c1c",
  bgSelected: "#262626",
  bgHighlight: "#005f87",
  bgDanger: "#5f0000",
  bgProtoBar: "#303030",
  border: "#585858",
  borderActive: "#5fd7ff",
  borderDanger: "#ff5f5f",
  text: "#e4e4e4",
  textBright: "#ffffff",
  textMuted: "#8a8a8a",
  accent: "#5fd7ff",
  succeeded: "#5fd787",
  failed: "#ff5f5f",
  interrupted: "#ffd75f",
  running: "#5fafff",
  warning: "#ffaf00",
} as const;

export const statusGlyph = (status: RunStatus): string => {
  if (status === "succeeded") return "✓";
  if (status === "failed") return "✗";
  if (status === "interrupted") return "⊘";
  return "●";
};

export const statusColor = (status: RunStatus): string => {
  if (status === "succeeded") return PALETTE.succeeded;
  if (status === "failed") return PALETTE.failed;
  if (status === "interrupted") return PALETTE.interrupted;
  return PALETTE.running;
};

export const formatDuration = (durationMs: number | null): string => {
  if (durationMs === null) return "running";
  if (durationMs < 1000) return `${durationMs}ms`;
  const totalSeconds = Math.round(durationMs / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m${String(seconds).padStart(2, "0")}s`;
};

export const formatTimestampShort = (iso: string): string => {
  // "2026-12-22T19:14:02Z" -> "12-22 19:14"
  return `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;
};

export const truncateLine = (value: string, maxLen: number): string => {
  if (maxLen <= 1) return value.slice(0, Math.max(0, maxLen));
  if (value.length <= maxLen) return value;
  return `${value.slice(0, maxLen - 1)}…`;
};

export const padRight = (value: string, width: number): string => {
  const clipped = truncateLine(value, width);
  return clipped + " ".repeat(Math.max(0, width - clipped.length));
};

export const filterRunsByPreset = (
  runs: readonly RunFixture[],
  preset: ScopePreset,
): {
  runs: RunFixture[];
  scopeLabel: string;
  outsideRepoFallback: boolean;
  emptyHeadline: string;
  emptyHint: string;
} => {
  if (preset === "empty-store") {
    return {
      runs: [],
      scopeLabel: `repo: ${CURRENT_REPO}`,
      outsideRepoFallback: false,
      emptyHeadline: "No runs recorded yet.",
      emptyHint:
        "Run `hopper issue <n>` inside a project with a Hopper Config to create your first Run.",
    };
  }

  if (preset === "empty-filtered") {
    return {
      runs: [],
      scopeLabel: `repo: ${CURRENT_REPO} · --status interrupted · --pipeline deploy`,
      outsideRepoFallback: false,
      emptyHeadline: "No runs match the active filters.",
      emptyHint:
        "Try widening your filters (`--all`, removing `--status` or `--pipeline`), or press [f] in this prototype.",
    };
  }

  if (preset === "outside") {
    return {
      runs: [...runs],
      scopeLabel: "all repos (not in a GitHub repo — showing all repositories)",
      outsideRepoFallback: true,
      emptyHeadline: "No runs recorded across any repository.",
      emptyHint: "Press [r] to restore prototype fixtures.",
    };
  }

  if (preset === "all") {
    return {
      runs: [...runs],
      scopeLabel: "all repos (--all)",
      outsideRepoFallback: false,
      emptyHeadline: "No runs remaining in Run Store.",
      emptyHint: "Press [r] to restore prototype fixtures.",
    };
  }

  if (preset === "failed") {
    return {
      runs: runs.filter(
        (run) => run.repo === CURRENT_REPO && run.status === "failed",
      ),
      scopeLabel: `repo: ${CURRENT_REPO} · --status failed`,
      outsideRepoFallback: false,
      emptyHeadline: "No failed runs in robertsamarji/hopper.",
      emptyHint: "Press [f] to switch scope or [r] to restore fixtures.",
    };
  }

  return {
    runs: runs.filter((run) => run.repo === CURRENT_REPO),
    scopeLabel: `repo: ${CURRENT_REPO}`,
    outsideRepoFallback: false,
    emptyHeadline: "No runs remaining for robertsamarji/hopper.",
    emptyHint:
      "Press [f] to view all repos or [r] to restore prototype fixtures.",
  };
};

const LONG_TEST_STDOUT = [
  "$ bun test packages/core/src/run-context.test.ts packages/core/src/pipeline-runner.test.ts",
  "bun test v1.5.0 (9749a871a)",
  "",
  "packages/core/src/run-context.test.ts:",
  "(pass) formats isolated prompt summary blocks [1.82ms]",
  "(pass) caps command output to maxOutputChars while keeping tail [0.94ms]",
  "(pass) redacts literal credentials before adding to Run Context [1.11ms]",
  "(pass) skips prompt outputs when addToContext.mode is none [0.45ms]",
  "(pass) preserves chronological order across jump visits [0.89ms]",
  "",
  "packages/core/src/pipeline-runner.test.ts:",
  "(pass) executes prompt -> command -> prompt pipeline cleanly [14.20ms]",
  "(pass) passes sharedConversationId across shared conversation steps [9.84ms]",
  "(pass) handles onSuccess command outcome handler and continues [8.31ms]",
  "(pass) runs onFail prompt outcome handler then retries command [18.92ms]",
  "(pass) terminates with retry-exhausted after final failing attempt [12.04ms]",
  "(pass) jumps to named step and increments visit counter [10.44ms]",
  "(pass) stops early with succeeded outcome when onSuccess then=stop [6.15ms]",
  "(pass) preserves main prompt turn response when summarization fails [11.77ms]",
  "(fail) flushes buffered command stdout and stderr on SIGINT [42.19ms]",
  "  Expected status: \"interrupted\"",
  "  Received status: \"failed\"",
  "  at packages/core/src/pipeline-runner.test.ts:742:18",
  "",
  "  Diff:",
  "  - status: \"interrupted\"",
  "  - stdout: \"streaming partial build line 1\\nstreaming partial build line 2\\n\"",
  "  + status: \"failed\"",
  "  + stdout: \"\"",
  "",
  "--- Additional verbose diagnostic log lines (scroll test) ---",
  ...Array.from(
    { length: 34 },
    (_, i) =>
      `[diag ${String(i + 1).padStart(2, "0")}] process-group=-${41200 + i} signal=SIGINT flushedBytes=${(i + 1) * 128} elapsedMs=${(i + 1) * 15}`,
  ),
  "",
  " 13 pass",
  " 1 fail",
  " 47 expect() calls",
  "Ran 14 tests across 2 files. [184.00ms]",
].join("\n");

const LONG_PROMPT_RESPONSE = [
  "## Implementation Plan for #54 (Run Context & Prompt Summarization)",
  "",
  "I audited `pipeline-runner.ts`, `agy-runner.ts`, and `run-context.ts` to map out the exact changes needed for isolated summarization and shared conversation reuse.",
  "",
  "### 1. Run Context serialization",
  "- Keep prompt summaries and command outputs strictly ordered by chronological visit.",
  "- Render each entry as an explicit XML block (`<step-output name=\"...\" kind=\"...\">`) so downstream prompts never confuse issue comments with command logs.",
  "- Never inject full `response` text when `addToContext.mode` is `\"summarize\"`; pass only the generated `summary` to later steps while persisting BOTH `response` and `summary` in the Run Store.",
  "",
  "### 2. Summarization failure isolation",
  "- Execute the summarization turn as a second `agy` invocation only after the main prompt turn succeeds.",
  "- If summarization fails (non-zero exit, rate limit, or timeout), emit `prompt-summarization-failed` WITH the succeeded `mainTurn` payload attached so `Run Store` records never drop the work already completed by the agent.",
  "",
  "### 3. Redaction boundary",
  "- Collect literal secrets (`>= 8` chars) from GitHub auth and non-empty Credentials Store values.",
  "- Apply `SecretRedactor` uniformly before emitting persistence events and before serializing into Run Context.",
  "",
  "### 4. Files to modify",
  "1. `packages/core/src/run-context.ts` — XML formatter + tail cap helper",
  "2. `packages/core/src/pipeline-runner.ts` — `onEvent` lifecycle emissions + `mainTurn` preservation",
  "3. `packages/core/src/pipeline-runner.test.ts` — integration tests for retries, jumps, and summarization failures",
  "",
  "### 5. Verification checklist",
  "- [x] `bun test packages/core`",
  "- [x] `bun run typecheck`",
  "- [x] `bunx ultracite check`",
  "- [ ] Confirm `SIGINT` flushes active command buffers before closing Run Store transaction",
].join("\n");

export const createInitialFixtureRuns = (): RunFixture[] => [
  {
    id: "20261222-192015-c4e910",
    repo: "robertsamarji/hopper",
    projectRoot: "/Users/robertsamarji/Developer/hopper",
    pipelineName: "default",
    conversation: "isolated",
    trigger: "issue",
    issue: {
      number: 62,
      title: "Prototype interactive hopper runs OpenTUI viewer and deletion flow",
      url: "https://github.com/robertsamarji/hopper/issues/62",
      labels: ["wayfinder:prototype"],
      issueType: "Task",
      parentNumber: 55,
    },
    status: "running",
    startedAt: "2026-12-22T19:20:15Z",
    finishedAt: null,
    durationMs: null,
    steps: [
      {
        id: "s1",
        kind: "prompt",
        stepName: "plan",
        visit: 1,
        status: "succeeded",
        model: "gemini-2.5-pro",
        permissions: "read-only",
        conversationId: "conv_01jhp9a2m7k0",
        durationSeconds: 18.4,
        numTurns: 4,
        includedPreamble: true,
        promptSource: { source: "file", path: ".hopper/prompts/plan.md" },
        summary: {
          text: "Planned 3 structurally distinct OpenTUI variants (drill-down tree, split master-detail, outline + pager) with keyboard-only navigation and inline agy-style deletion.",
          truncated: false,
          omittedChars: 0,
        },
        response: {
          text: "Reviewed ADR-0005 and @bunli/tui@0.6.0 primitives.\n\n1. Variant A: Full-screen drill-down list -> collapsible Step tree.\n2. Variant B: Split sidebar master-detail with live preview.\n3. Variant C: List + preview drawer -> Step outline rail + output pager.",
          truncated: false,
          omittedChars: 0,
        },
        summarization: {
          status: "succeeded",
          model: "gemini-2.5-flash",
          durationSeconds: 2.1,
          numTurns: 1,
        },
        transition: "continue",
      },
      {
        id: "s2",
        kind: "prompt",
        stepName: "implement",
        visit: 1,
        status: "running",
        model: "gemini-2.5-pro",
        permissions: "workspace-write",
        conversationId: "conv_01jhp9c8w2p4",
        durationSeconds: 31.0,
        numTurns: 6,
        includedPreamble: true,
        promptSource: { source: "inline" },
        transition: "(in progress)",
      },
    ],
  },
  {
    id: "20261222-191402-8f3c21",
    repo: "robertsamarji/hopper",
    projectRoot: "/Users/robertsamarji/Developer/hopper",
    pipelineName: "default",
    conversation: "isolated",
    trigger: "issue",
    issue: {
      number: 54,
      title: "Add Run Context and prompt summarization",
      url: "https://github.com/robertsamarji/hopper/issues/54",
      labels: ["enhancement", "core"],
      issueType: "Feature",
    },
    status: "failed",
    startedAt: "2026-12-22T19:14:02Z",
    finishedAt: "2026-12-22T19:16:39Z",
    durationMs: 157000,
    failure: {
      kind: "retry-exhausted",
      stepName: "test",
      message: "Command step 'test' failed after 2 attempts (exit code 1)",
    },
    steps: [
      {
        id: "s1",
        kind: "prompt",
        stepName: "plan",
        visit: 1,
        status: "succeeded",
        model: "gemini-2.5-pro",
        permissions: "read-only",
        conversationId: "conv_01jhp8x10abc",
        durationSeconds: 24.6,
        numTurns: 5,
        includedPreamble: true,
        promptSource: { source: "file", path: ".hopper/prompts/plan.md" },
        summary: {
          text: "Outlined Run Context XML formatting, isolated summarization failure preservation (`mainTurn`), uniform SecretRedactor boundary, and SIGINT buffer flush checks.",
          truncated: false,
          omittedChars: 0,
        },
        response: {
          text: LONG_PROMPT_RESPONSE,
          truncated: false,
          omittedChars: 0,
        },
        summarization: {
          status: "succeeded",
          model: "gemini-2.5-flash",
          durationSeconds: 1.9,
          numTurns: 1,
        },
        transition: "continue",
      },
      {
        id: "s2",
        kind: "command",
        stepName: "test",
        visit: 1,
        status: "failed",
        durationMs: 130400,
        transition: "retry-exhausted",
        attempts: [
          {
            attempt: 1,
            command: "bun test packages/core",
            status: "failed",
            exitCode: 1,
            durationMs: 42100,
            stdout: {
              text: LONG_TEST_STDOUT,
              truncated: true,
              omittedChars: 41280,
            },
            stderr: {
              text: "warn: GITHUB_TOKEN=[REDACTED] rejected by mock server (expected in offline test)\nerror: 1 test failed in packages/core/src/pipeline-runner.test.ts",
              truncated: false,
              omittedChars: 0,
            },
            outcomeHandler: {
              branch: "onFail",
              kind: "prompt",
              name: "fix-test-failures",
              status: "succeeded",
              model: "gemini-2.5-pro",
              durationSeconds: 46.2,
              numTurns: 7,
              conversationId: "conv_01jhp8z99def",
              response: {
                text: "Updated `command-runner.ts` to drain buffered stdout/stderr chunks before resolving the `SIGINT` promise.\n\nRe-running `bun test packages/core` via retry.",
                truncated: false,
                omittedChars: 0,
              },
              then: "retry",
            },
          },
          {
            attempt: 2,
            command: "bun test packages/core",
            status: "failed",
            exitCode: 1,
            durationMs: 42100,
            stdout: {
              text: "packages/core/src/pipeline-runner.test.ts:\n(fail) flushes buffered command stdout and stderr on SIGINT [38.04ms]\n  Expected: \"streaming partial build line 1\\nstreaming partial build line 2\\n\"\n  Received: \"streaming partial build line 1\\n\"\n\n 13 pass\n 1 fail",
              truncated: false,
              omittedChars: 0,
            },
            stderr: {
              text: "error: retry limit (2/2) reached for command step 'test'",
              truncated: false,
              omittedChars: 0,
            },
          },
        ],
      },
    ],
  },
  {
    id: "20261222-180544-7a12d9",
    repo: "robertsamarji/hopper",
    projectRoot: "/Users/robertsamarji/Developer/hopper",
    pipelineName: "ci-loop",
    conversation: "shared",
    sharedConversationId: "conv_01jhp5q44xyz",
    trigger: "issue",
    issue: {
      number: 51,
      title: "Add Flow Filter predicate and GraphQL fetcher",
      url: "https://github.com/robertsamarji/hopper/issues/51",
      labels: ["core"],
      issueType: "Feature",
    },
    status: "succeeded",
    startedAt: "2026-12-22T18:05:44Z",
    finishedAt: "2026-12-22T18:07:12Z",
    durationMs: 88000,
    steps: [
      {
        id: "s1",
        kind: "command",
        stepName: "lint",
        visit: 1,
        status: "failed",
        durationMs: 9200,
        transition: "jump -> lint",
        attempts: [
          {
            attempt: 1,
            command: "bunx ultracite check",
            status: "failed",
            exitCode: 1,
            durationMs: 4100,
            stdout: {
              text: "packages/core/src/flow-filter.ts:44:7 lint/style/useBlockStatements\n  Found 2 fixable formatting/lint diagnostics.",
              truncated: false,
              omittedChars: 0,
            },
            stderr: { text: "", truncated: false, omittedChars: 0 },
            outcomeHandler: {
              branch: "onFail",
              kind: "command",
              name: "auto-fix",
              command: "bunx ultracite fix",
              status: "succeeded",
              exitCode: 0,
              durationMs: 5100,
              stdout: {
                text: "Fixed 2 files in 380ms:\n  - packages/core/src/flow-filter.ts\n  - packages/core/src/github-issues.ts",
                truncated: false,
                omittedChars: 0,
              },
              stderr: { text: "", truncated: false, omittedChars: 0 },
              then: "jump:lint",
            },
          },
        ],
      },
      {
        id: "s2",
        kind: "command",
        stepName: "lint",
        visit: 2,
        status: "succeeded",
        durationMs: 5400,
        transition: "continue",
        attempts: [
          {
            attempt: 1,
            command: "bunx ultracite check",
            status: "succeeded",
            exitCode: 0,
            durationMs: 3900,
            stdout: {
              text: "Checked 42 files in 412ms. No fixes applied.",
              truncated: false,
              omittedChars: 0,
            },
            stderr: { text: "", truncated: false, omittedChars: 0 },
            outcomeHandler: {
              branch: "onSuccess",
              kind: "command",
              name: "diff-stat",
              command: "git diff --stat",
              status: "succeeded",
              exitCode: 0,
              durationMs: 1500,
              stdout: {
                text: " packages/core/src/flow-filter.ts   | 12 ++++++------\n packages/core/src/github-issues.ts |  4 ++--\n 2 files changed, 8 insertions(+), 8 deletions(-)",
                truncated: false,
                omittedChars: 0,
              },
              stderr: { text: "", truncated: false, omittedChars: 0 },
              then: "continue",
            },
          },
        ],
      },
      {
        id: "s3",
        kind: "prompt",
        stepName: "review",
        visit: 1,
        status: "succeeded",
        model: "gemini-2.5-pro",
        permissions: "read-only",
        conversationId: "conv_01jhp5q44xyz",
        durationSeconds: 19.8,
        numTurns: 3,
        includedPreamble: false,
        promptSource: { source: "inline" },
        response: {
          text: "Shared conversation review complete:\n- `evaluateFlowFilter` enforces case-insensitive label/issueType matching.\n- GraphQL query cleanly distinguishes PullRequest vs Issue.\n- No remaining lint or type issues.",
          truncated: false,
          omittedChars: 0,
        },
        transition: "stop (succeeded)",
      },
    ],
  },
  {
    id: "20261222-164011-3d8b04",
    repo: "robertsamarji/hopper",
    projectRoot: "/Users/robertsamarji/Developer/hopper",
    pipelineName: "default",
    conversation: "isolated",
    trigger: "issue",
    issue: {
      number: 48,
      title: "Harden GitHub token redaction in agy stderr",
      url: "https://github.com/robertsamarji/hopper/issues/48",
      labels: ["security", "bug"],
      issueType: "Bug",
    },
    status: "failed",
    startedAt: "2026-12-22T16:40:11Z",
    finishedAt: "2026-12-22T16:41:09Z",
    durationMs: 58000,
    failure: {
      kind: "prompt-summarization-failed",
      stepName: "analyze",
      message: "Summarization turn failed (main prompt response preserved)",
    },
    steps: [
      {
        id: "s1",
        kind: "prompt",
        stepName: "analyze",
        visit: 1,
        status: "failed",
        model: "gemini-2.5-pro",
        permissions: "read-only",
        conversationId: "conv_01jhp1m77qwe",
        durationSeconds: 41.2,
        numTurns: 5,
        includedPreamble: true,
        promptSource: { source: "file", path: ".hopper/prompts/analyze.md" },
        response: {
          text: "Main turn SUCCEEDED before summarization failed!\n\nRoot cause identified in `packages/core/src/agy-runner.ts`:\n- `redactSecrets` was only invoked on `stderr`, leaving `Authorization: Bearer [REDACTED]` patterns unredacted in `stdout` failure diagnostics.\n- Recommended fix: extract shared `SecretRedactor` in `packages/core/src/redaction.ts` and redact every persisted text field uniformly.",
          truncated: false,
          omittedChars: 0,
        },
        summarization: {
          status: "failed",
          model: "gemini-2.5-flash",
          durationSeconds: 16.8,
          numTurns: 1,
          error: "agy exited with code 1: HTTP 429 rate limit exceeded",
          stderr: {
            text: "Error: 429 Too Many Requests (Authorization: Bearer [REDACTED])\nRetry-After: 30s",
            truncated: false,
            omittedChars: 0,
          },
        },
        failure: {
          kind: "prompt-summarization-failed",
          message: "Summarization turn failed after main prompt turn succeeded",
        },
        transition: "failed (prompt-summarization-failed)",
      },
    ],
  },
  {
    id: "20261221-221833-9b04e2",
    repo: "robertsamarji/hopper",
    projectRoot: "/Users/robertsamarji/Developer/hopper",
    pipelineName: "quick",
    conversation: "isolated",
    trigger: "issue",
    issue: {
      number: 46,
      title: "Include sub-issues XML summary in issue preamble",
      url: "https://github.com/robertsamarji/hopper/issues/46",
      labels: ["core"],
      issueType: "Task",
    },
    status: "interrupted",
    startedAt: "2026-12-21T22:18:33Z",
    finishedAt: "2026-12-21T22:19:07Z",
    durationMs: 34000,
    steps: [
      {
        id: "s1",
        kind: "command",
        stepName: "build",
        visit: 1,
        status: "interrupted",
        durationMs: 34000,
        transition: "interrupted (SIGINT)",
        attempts: [
          {
            attempt: 1,
            command: "bun run build:binary --all",
            status: "interrupted",
            exitCode: null,
            signal: "SIGINT",
            durationMs: 34000,
            stdout: {
              text: "Compiling hopper for darwin-arm64...\nCompiled dist/hopper-darwin-arm64 (78.4 MB)\nCompiling hopper for darwin-x64...\n[flushed partial output on Ctrl-C]",
              truncated: false,
              omittedChars: 0,
            },
            stderr: {
              text: "Received SIGINT — forwarding SIGTERM to process group",
              truncated: false,
              omittedChars: 0,
            },
          },
        ],
      },
    ],
  },
  {
    id: "20261221-150920-5e71a8",
    repo: "acme/billing-service",
    projectRoot: "/Users/robertsamarji/Developer/acme/billing-service",
    pipelineName: "bugfix",
    conversation: "isolated",
    trigger: "issue",
    issue: {
      number: 128,
      title: "Prevent duplicate Stripe idempotency keys on invoice retry",
      url: "https://github.com/acme/billing-service/issues/128",
      labels: ["bug", "payments"],
      issueType: "Bug",
    },
    status: "succeeded",
    startedAt: "2026-12-21T15:09:20Z",
    finishedAt: "2026-12-21T15:11:45Z",
    durationMs: 145000,
    steps: [
      {
        id: "s1",
        kind: "prompt",
        stepName: "fix",
        visit: 1,
        status: "succeeded",
        model: "gemini-2.5-pro",
        permissions: "workspace-write",
        conversationId: "conv_01jhmb22bill",
        durationSeconds: 78.5,
        numTurns: 9,
        includedPreamble: true,
        promptSource: { source: "inline" },
        response: {
          text: "Scoped Stripe idempotency keys to `${invoiceId}:${attemptWindow}` and added regression tests in `invoice-retry.test.ts`.",
          truncated: false,
          omittedChars: 0,
        },
        transition: "continue",
      },
      {
        id: "s2",
        kind: "command",
        stepName: "verify",
        visit: 1,
        status: "succeeded",
        durationMs: 66500,
        transition: "continue",
        attempts: [
          {
            attempt: 1,
            command: "bun test && bun run typecheck",
            status: "succeeded",
            exitCode: 0,
            durationMs: 66500,
            stdout: {
              text: "Ran 148 tests across 19 files. All passed.\nTypecheck clean.",
              truncated: false,
              omittedChars: 0,
            },
            stderr: { text: "", truncated: false, omittedChars: 0 },
          },
        ],
      },
    ],
  },
  {
    id: "20261220-113205-2f60c7",
    repo: "acme/web-console",
    projectRoot: "/Users/robertsamarji/Developer/acme/web-console",
    pipelineName: "deploy-check",
    conversation: "shared",
    sharedConversationId: "conv_01jhj100web",
    trigger: "issue",
    issue: {
      number: 319,
      title: "Fix keyboard focus trap in billing modal",
      url: "https://github.com/acme/web-console/issues/319",
      labels: ["a11y", "ui"],
      issueType: "Bug",
    },
    status: "succeeded",
    startedAt: "2026-12-20T11:32:05Z",
    finishedAt: "2026-12-20T11:33:50Z",
    durationMs: 105000,
    steps: [
      {
        id: "s1",
        kind: "command",
        stepName: "e2e",
        visit: 1,
        status: "succeeded",
        durationMs: 105000,
        transition: "continue",
        attempts: [
          {
            attempt: 1,
            command: "pnpm test:a11y",
            status: "succeeded",
            exitCode: 0,
            durationMs: 105000,
            stdout: {
              text: "All 24 Playwright accessibility checks passed.",
              truncated: false,
              omittedChars: 0,
            },
            stderr: { text: "", truncated: false, omittedChars: 0 },
          },
        ],
      },
    ],
  },
  // Extra historical runs so arrow-key scrolling is genuinely exercised
  {
    id: "20261220-091244-1a9d33",
    repo: "robertsamarji/hopper",
    projectRoot: "/Users/robertsamarji/Developer/hopper",
    pipelineName: "default",
    conversation: "isolated",
    trigger: "issue",
    issue: {
      number: 53,
      title: "Add command step execution and outcome handlers",
      url: "https://github.com/robertsamarji/hopper/issues/53",
      labels: ["core"],
    },
    status: "succeeded",
    startedAt: "2026-12-20T09:12:44Z",
    finishedAt: "2026-12-20T09:15:10Z",
    durationMs: 146000,
    steps: [
      {
        id: "s1",
        kind: "command",
        stepName: "test",
        visit: 1,
        status: "succeeded",
        durationMs: 146000,
        transition: "continue",
        attempts: [
          {
            attempt: 1,
            command: "bun test",
            status: "succeeded",
            exitCode: 0,
            durationMs: 146000,
            stdout: { text: "Ran 210 tests. 0 failures.", truncated: false, omittedChars: 0 },
            stderr: { text: "", truncated: false, omittedChars: 0 },
          },
        ],
      },
    ],
  },
  {
    id: "20261219-204512-6c2b19",
    repo: "robertsamarji/hopper",
    projectRoot: "/Users/robertsamarji/Developer/hopper",
    pipelineName: "default",
    conversation: "isolated",
    trigger: "issue",
    issue: {
      number: 52,
      title: "Add prompt step execution and agy runner",
      url: "https://github.com/robertsamarji/hopper/issues/52",
      labels: ["core"],
    },
    status: "succeeded",
    startedAt: "2026-12-19T20:45:12Z",
    finishedAt: "2026-12-19T20:47:20Z",
    durationMs: 128000,
    steps: [
      {
        id: "s1",
        kind: "prompt",
        stepName: "implement",
        visit: 1,
        status: "succeeded",
        model: "gemini-2.5-pro",
        permissions: "workspace-write",
        conversationId: "conv_01jh52impl",
        durationSeconds: 128.0,
        numTurns: 11,
        includedPreamble: true,
        promptSource: { source: "inline" },
        response: {
          text: "Implemented `agy-runner.ts` with NDJSON parsing and conversation ID capture.",
          truncated: false,
          omittedChars: 0,
        },
        transition: "continue",
      },
    ],
  },
  {
    id: "20261219-170108-4e8a77",
    repo: "robertsamarji/hopper",
    projectRoot: "/Users/robertsamarji/Developer/hopper",
    pipelineName: "quick",
    conversation: "isolated",
    trigger: "issue",
    issue: {
      number: 50,
      title: "Add pipeline selection and Phase 4-5 preflight",
      url: "https://github.com/robertsamarji/hopper/issues/50",
      labels: ["core"],
    },
    status: "succeeded",
    startedAt: "2026-12-19T17:01:08Z",
    finishedAt: "2026-12-19T17:02:19Z",
    durationMs: 71000,
    steps: [
      {
        id: "s1",
        kind: "command",
        stepName: "check",
        visit: 1,
        status: "succeeded",
        durationMs: 71000,
        transition: "continue",
        attempts: [
          {
            attempt: 1,
            command: "bun run typecheck && bun test",
            status: "succeeded",
            exitCode: 0,
            durationMs: 71000,
            stdout: { text: "All checks passed.", truncated: false, omittedChars: 0 },
            stderr: { text: "", truncated: false, omittedChars: 0 },
          },
        ],
      },
    ],
  },
  {
    id: "20261218-142230-0d5f41",
    repo: "acme/billing-service",
    projectRoot: "/Users/robertsamarji/Developer/acme/billing-service",
    pipelineName: "bugfix",
    conversation: "isolated",
    trigger: "issue",
    issue: {
      number: 119,
      title: "Handle webhook signature clock skew gracefully",
      url: "https://github.com/acme/billing-service/issues/119",
      labels: ["bug"],
    },
    status: "failed",
    startedAt: "2026-12-18T14:22:30Z",
    finishedAt: "2026-12-18T14:23:18Z",
    durationMs: 48000,
    failure: {
      kind: "command-failed",
      stepName: "test",
      message: "Command step 'test' exited with code 2",
    },
    steps: [
      {
        id: "s1",
        kind: "command",
        stepName: "test",
        visit: 1,
        status: "failed",
        durationMs: 48000,
        transition: "failed",
        attempts: [
          {
            attempt: 1,
            command: "bun test src/webhooks.test.ts",
            status: "failed",
            exitCode: 2,
            durationMs: 48000,
            stdout: { text: "FAIL src/webhooks.test.ts", truncated: false, omittedChars: 0 },
            stderr: { text: "Error: tolerance window must be >= 300s", truncated: false, omittedChars: 0 },
          },
        ],
      },
    ],
  },
  {
    id: "20261218-081509-8b3e12",
    repo: "robertsamarji/hopper",
    projectRoot: "/Users/robertsamarji/Developer/hopper",
    pipelineName: "default",
    conversation: "isolated",
    trigger: "issue",
    issue: {
      number: 44,
      title: "Persist Hopper credentials with 0600 permissions",
      url: "https://github.com/robertsamarji/hopper/issues/44",
      labels: ["security"],
    },
    status: "succeeded",
    startedAt: "2026-12-18T08:15:09Z",
    finishedAt: "2026-12-18T08:16:02Z",
    durationMs: 53000,
    steps: [
      {
        id: "s1",
        kind: "command",
        stepName: "test",
        visit: 1,
        status: "succeeded",
        durationMs: 53000,
        transition: "continue",
        attempts: [
          {
            attempt: 1,
            command: "bun test packages/core/src/credentials-store.test.ts",
            status: "succeeded",
            exitCode: 0,
            durationMs: 53000,
            stdout: { text: "All 18 tests passed.", truncated: false, omittedChars: 0 },
            stderr: { text: "", truncated: false, omittedChars: 0 },
          },
        ],
      },
    ],
  },
];
