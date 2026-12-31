export const RUNS_TUI_PALETTE = {
  accent: "#5fd7ff",
  bg: "#121212",
  bgHighlight: "#005f87",
  bgPanel: "#1c1c1c",
  border: "#585858",
  failed: "#ff5f5f",
  interrupted: "#ffd75f",
  succeeded: "#5fd787",
  text: "#e4e4e4",
  textBright: "#ffffff",
  textMuted: "#8a8a8a",
  warning: "#ffaf00",
} as const;

export type PreviewRunStatus = "succeeded" | "failed" | "interrupted";

export type PreviewConversationMode = "isolated" | "shared";

export interface PreviewRunFailure {
  kind: string;
  stepName: string;
  message: string;
}

export interface PreviewAccordionNode {
  id: string;
  label: string;
  meta?: string;
  color: string;
  collapsible: boolean;
  defaultExpanded?: boolean;
  bodyLines?: readonly string[];
  bodyColor?: string;
  children?: readonly PreviewAccordionNode[];
}

export interface PreviewRunStepSummary {
  name: string;
  status: PreviewRunStatus;
}

export interface PreviewRun {
  id: string;
  repo: string;
  issueNumber: number;
  issueTitle: string;
  pipelineName: string;
  conversation: PreviewConversationMode;
  sharedConversationId?: string;
  status: PreviewRunStatus;
  duration: string;
  startedAt: string;
  labels: readonly string[];
  parentNumber: number;
  flowId: string;
  failure: PreviewRunFailure | null;
  stepSummaries: readonly PreviewRunStepSummary[];
  steps: readonly PreviewAccordionNode[];
}

export const RUNS_TUI_FIXTURE_RUNS: readonly PreviewRun[] = [
  {
    conversation: "isolated",
    duration: "3m 42s",
    failure: null,
    flowId: "flow_01js9f00",
    id: "run_01js9f4k",
    issueNumber: 148,
    issueTitle: "Add idempotency key header to Stripe webhook handler",
    labels: ["ready-for-agent", "payments"],
    parentNumber: 140,
    pipelineName: "implement-and-ship-isolated",
    repo: "acme/checkout",
    startedAt: "2026-12-30T02:14:08Z",
    status: "succeeded",
    stepSummaries: [
      { name: "implement", status: "succeeded" },
      { name: "test", status: "succeeded" },
      { name: "review", status: "succeeded" },
      { name: "ship", status: "succeeded" },
    ],
    steps: [
      {
        children: [
          {
            collapsible: false,
            color: RUNS_TUI_PALETTE.textMuted,
            id: "148:implement:meta",
            label:
              "meta: perms=auto · source=.hopper/prompts/implement.md · conv=conv_01js9f4k_1",
          },
          {
            bodyColor: RUNS_TUI_PALETTE.text,
            bodyLines: [
              "Added X-Idempotency-Key verification to webhook ingestion and persisted dedupe keys in PostgreSQL.",
              "Updated webhook handler unit tests with duplicate delivery coverage.",
            ],
            collapsible: true,
            color: RUNS_TUI_PALETTE.accent,
            id: "148:implement:summary",
            label: "Summary (<summarizer-model-slug>) (2 lines)",
          },
          {
            bodyColor: RUNS_TUI_PALETTE.text,
            bodyLines: [
              "Implemented idempotency key extraction in src/webhooks/stripe.ts.",
              "Added unique constraint migration and 4 unit tests in src/webhooks/stripe.test.ts.",
            ],
            collapsible: true,
            color: RUNS_TUI_PALETTE.textBright,
            id: "148:implement:response",
            label: "Response (2 lines)",
          },
        ],
        collapsible: true,
        color: RUNS_TUI_PALETTE.succeeded,
        id: "148:implement",
        label: "implement",
        meta: "✓ prompt · <primary-model-slug> · 1m 24s",
      },
      {
        children: [
          {
            children: [
              {
                bodyColor: RUNS_TUI_PALETTE.failed,
                bodyLines: [
                  "FAIL src/webhooks/stripe.test.ts",
                  "Expected status 200 on replayed webhook key, received 409 Conflict",
                  "  at src/webhooks/stripe.test.ts:64:18",
                ],
                collapsible: true,
                color: RUNS_TUI_PALETTE.failed,
                defaultExpanded: true,
                id: "148:test:a1:stderr",
                label: "stderr (3 lines)",
              },
              {
                children: [
                  {
                    collapsible: false,
                    color: RUNS_TUI_PALETTE.textMuted,
                    id: "148:test:a1:onfail:meta",
                    label:
                      "meta: perms=auto · source=.hopper/prompts/fix-checks.md",
                  },
                  {
                    bodyColor: RUNS_TUI_PALETTE.text,
                    bodyLines: [
                      "Updated duplicate key handler to return 200 OK with cached receipt instead of 409 Conflict.",
                    ],
                    collapsible: true,
                    color: RUNS_TUI_PALETTE.textBright,
                    defaultExpanded: true,
                    id: "148:test:a1:onfail:response",
                    label: "Response (1 line)",
                  },
                ],
                collapsible: true,
                color: RUNS_TUI_PALETTE.succeeded,
                defaultExpanded: true,
                id: "148:test:a1:onfail",
                label: "onFail [prompt]: <primary-model-slug> -> retry",
                meta: "✓ 38s",
              },
            ],
            collapsible: true,
            color: RUNS_TUI_PALETTE.failed,
            defaultExpanded: true,
            id: "148:test:a1",
            label: "Attempt 1/3: $ bun test",
            meta: "✗ exit 1 · 12s",
          },
          {
            children: [
              {
                bodyColor: RUNS_TUI_PALETTE.text,
                bodyLines: ["42 pass, 0 fail across 8 files [1.14s]"],
                collapsible: true,
                color: RUNS_TUI_PALETTE.text,
                id: "148:test:a2:stdout",
                label: "stdout (1 line)",
              },
            ],
            collapsible: true,
            color: RUNS_TUI_PALETTE.succeeded,
            id: "148:test:a2",
            label: "Attempt 2/3: $ bun test",
            meta: "✓ exit 0 · 11s",
          },
          {
            collapsible: false,
            color: RUNS_TUI_PALETTE.textMuted,
            id: "148:test:transition",
            label: "Transition: continue",
          },
        ],
        collapsible: true,
        color: RUNS_TUI_PALETTE.succeeded,
        defaultExpanded: true,
        id: "148:test",
        label: "test",
        meta: "✓ command · 2 attempts · 1m 01s",
      },
      {
        children: [
          {
            collapsible: false,
            color: RUNS_TUI_PALETTE.textMuted,
            id: "148:review:meta",
            label:
              "meta: perms=plan · source=.hopper/prompts/review.md · conv=conv_01js9f4k_3",
          },
          {
            bodyColor: RUNS_TUI_PALETTE.text,
            bodyLines: [
              "Verified coding standards, idempotency replay semantics, and zero secret exposure.",
            ],
            collapsible: true,
            color: RUNS_TUI_PALETTE.accent,
            id: "148:review:summary",
            label: "Summary (<summarizer-model-slug>) (1 line)",
          },
        ],
        collapsible: true,
        color: RUNS_TUI_PALETTE.succeeded,
        id: "148:review",
        label: "review",
        meta: "✓ prompt · <primary-model-slug> · 41s",
      },
      {
        children: [
          {
            collapsible: false,
            color: RUNS_TUI_PALETTE.textMuted,
            id: "148:ship:meta",
            label:
              "meta: perms=dangerously-skip · source=.hopper/prompts/ship.md",
          },
          {
            bodyColor: RUNS_TUI_PALETTE.text,
            bodyLines: [
              "Opened PR #162 (Closes #148), verified all acceptance criteria, and merged cleanly.",
            ],
            collapsible: true,
            color: RUNS_TUI_PALETTE.textBright,
            id: "148:ship:response",
            label: "Response (1 line)",
          },
        ],
        collapsible: true,
        color: RUNS_TUI_PALETTE.succeeded,
        id: "148:ship",
        label: "ship",
        meta: "✓ prompt · <primary-model-slug> · 36s",
      },
    ],
  },
  {
    conversation: "isolated",
    duration: "52s",
    failure: {
      kind: "unattended-agent-question",
      message:
        "Agent asked a clarifying question during unattended Flow execution.",
      stepName: "implement",
    },
    flowId: "flow_01js9f00",
    id: "run_01js9g1m",
    issueNumber: 149,
    issueTitle: "Support partial refunds for multi-currency gift cards",
    labels: ["ready-for-agent", "refunds"],
    parentNumber: 140,
    pipelineName: "implement-and-ship-isolated",
    repo: "acme/checkout",
    startedAt: "2026-12-30T02:18:19Z",
    status: "failed",
    stepSummaries: [{ name: "implement", status: "failed" }],
    steps: [
      {
        children: [
          {
            collapsible: false,
            color: RUNS_TUI_PALETTE.textMuted,
            id: "149:implement:meta",
            label:
              "meta: perms=auto · source=.hopper/prompts/implement.md · conv=conv_01js9g1m_1",
          },
          {
            bodyColor: RUNS_TUI_PALETTE.text,
            bodyLines: [
              "Round 1 [unattended-cancelled · 0s]:",
              "  Q1: Should partial refunds convert using the original checkout FX rate or the settlement-day FX rate?",
              "  Options: Original checkout FX rate | Settlement-day FX rate",
            ],
            collapsible: true,
            color: RUNS_TUI_PALETTE.warning,
            defaultExpanded: true,
            id: "149:implement:agent-questions",
            label: "Agent Questions (1 round, 1 question)",
          },
          {
            bodyColor: RUNS_TUI_PALETTE.failed,
            bodyLines: [
              "unattended-agent-question: Agent asked a clarifying question during unattended Flow execution.",
              "details: Re-run interactively with `hopper issue 149` or clarify the FX rate rule in the issue spec.",
            ],
            collapsible: true,
            color: RUNS_TUI_PALETTE.failed,
            defaultExpanded: true,
            id: "149:implement:failure",
            label:
              "Failure (unattended-agent-question): Agent asked a clarifying question during unattended Flow execution.",
          },
        ],
        collapsible: true,
        color: RUNS_TUI_PALETTE.failed,
        defaultExpanded: true,
        id: "149:implement",
        label: "implement",
        meta: "✗ prompt · <primary-model-slug> · 52s",
      },
    ],
  },
  {
    conversation: "shared",
    duration: "2m 18s",
    failure: null,
    flowId: "flow_01js9f00",
    id: "run_01js9h7q",
    issueNumber: 151,
    issueTitle: "Redact card last-4 digits from checkout audit logs",
    labels: ["ready-for-agent", "security"],
    parentNumber: 140,
    pipelineName: "implement-and-ship-shared",
    repo: "acme/checkout",
    sharedConversationId: "conv_01js9h7q",
    startedAt: "2026-12-30T02:19:41Z",
    status: "succeeded",
    stepSummaries: [
      { name: "implement", status: "succeeded" },
      { name: "test", status: "succeeded" },
      { name: "review", status: "succeeded" },
      { name: "ship", status: "succeeded" },
    ],
    steps: [
      {
        children: [
          {
            collapsible: false,
            color: RUNS_TUI_PALETTE.textMuted,
            id: "151:implement:meta",
            label:
              "meta: perms=auto · source=.hopper/prompts/implement.md · conv=conv_01js9h7q",
          },
          {
            bodyColor: RUNS_TUI_PALETTE.text,
            bodyLines: [
              "Added log sanitizer rule redacting cardLast4 across checkout audit emitters and added regression tests.",
            ],
            collapsible: true,
            color: RUNS_TUI_PALETTE.textBright,
            id: "151:implement:response",
            label: "Response (1 line)",
          },
        ],
        collapsible: true,
        color: RUNS_TUI_PALETTE.succeeded,
        id: "151:implement",
        label: "implement",
        meta: "✓ prompt · <primary-model-slug> · 54s",
      },
      {
        children: [
          {
            children: [
              {
                bodyColor: RUNS_TUI_PALETTE.text,
                bodyLines: ["45 pass, 0 fail across 9 files [1.08s]"],
                collapsible: true,
                color: RUNS_TUI_PALETTE.text,
                id: "151:test:a1:stdout",
                label: "stdout (1 line)",
              },
            ],
            collapsible: true,
            color: RUNS_TUI_PALETTE.succeeded,
            id: "151:test:a1",
            label: "Attempt 1/3: $ bun test",
            meta: "✓ exit 0 · 10s",
          },
          {
            collapsible: false,
            color: RUNS_TUI_PALETTE.textMuted,
            id: "151:test:transition",
            label: "Transition: continue",
          },
        ],
        collapsible: true,
        color: RUNS_TUI_PALETTE.succeeded,
        id: "151:test",
        label: "test",
        meta: "✓ command · 1 attempt · 10s",
      },
      {
        children: [
          {
            collapsible: false,
            color: RUNS_TUI_PALETTE.textMuted,
            id: "151:review:meta",
            label:
              "meta: perms=plan · source=.hopper/prompts/review.md · conv=conv_01js9h7q",
          },
          {
            bodyColor: RUNS_TUI_PALETTE.text,
            bodyLines: [
              "Confirmed incremental command Run Context in shared Conversation Mode and clean diff.",
            ],
            collapsible: true,
            color: RUNS_TUI_PALETTE.textBright,
            id: "151:review:response",
            label: "Response (1 line)",
          },
        ],
        collapsible: true,
        color: RUNS_TUI_PALETTE.succeeded,
        id: "151:review",
        label: "review",
        meta: "✓ prompt · <primary-model-slug> · 38s",
      },
      {
        children: [
          {
            collapsible: false,
            color: RUNS_TUI_PALETTE.textMuted,
            id: "151:ship:meta",
            label:
              "meta: perms=dangerously-skip · source=.hopper/prompts/ship.md · conv=conv_01js9h7q",
          },
          {
            bodyColor: RUNS_TUI_PALETTE.text,
            bodyLines: [
              "Opened PR #163 (Closes #151) and merged after all checks passed.",
            ],
            collapsible: true,
            color: RUNS_TUI_PALETTE.textBright,
            id: "151:ship:response",
            label: "Response (1 line)",
          },
        ],
        collapsible: true,
        color: RUNS_TUI_PALETTE.succeeded,
        id: "151:ship",
        label: "ship",
        meta: "✓ prompt · <primary-model-slug> · 36s",
      },
    ],
  },
];
