# Antigravity CLI (`agy`) Headless Prompt Execution, Models, Thinking Levels & Compaction

- **Ticket**: [#29 — Research agy CLI prompt execution, models, thinking levels, and compaction](https://github.com/robertsamarji/hopper/issues/29) (Parent map: [#28](https://github.com/robertsamarji/hopper/issues/28))
- **Builds on**: [#3 — `docs/research/agy-auth-and-spawn.md`](https://github.com/robertsamarji/hopper/blob/research/agy-auth-and-spawn/docs/research/agy-auth-and-spawn.md) (`agy login --status` preflight, binary detection, ToS rules)
- **Date**: 2026-12-22
- **Local binary verified**: `agy 1.6.2` (`/Users/robertsamarji/.local/bin/agy`, macOS)
- **Primary sources**:
  - [Headless Mode (`cli/headless.md`)](https://antigravity.google/docs/cli/headless.md)
  - [CLI Reference (`cli/reference.md`)](https://antigravity.google/docs/cli/reference.md)
  - [Choose a Model (`models.md`)](https://antigravity.google/docs/models.md)
  - [Business Models & Hybrid Execution (`business/models.md`)](https://antigravity.google/docs/business/models.md)
  - [Effort Command (`cli/commands/effort.md`)](https://antigravity.google/docs/cli/commands/effort.md)
  - [Compact Command (`commands/compact.md`)](https://antigravity.google/docs/commands/compact.md)
  - [Managing Conversations (`cli/conversations.md`)](https://antigravity.google/docs/cli/conversations.md)
  - [Resume Command (`cli/commands/resume.md`)](https://antigravity.google/docs/cli/commands/resume.md)
  - [Choose an Execution Mode (`cli/modes.md`)](https://antigravity.google/docs/cli/modes.md)
  - [Permissions & Unattended Runs (`learn/permissions-and-unattended-runs.md`)](https://antigravity.google/docs/learn/permissions-and-unattended-runs.md)
  - [Context Windows & Tokens (`learn/context-and-tokens.md`)](https://antigravity.google/docs/learn/context-and-tokens.md)
  - [Mentions & Quoting (`at-mentions.md`)](https://antigravity.google/docs/at-mentions.md)
  - [Prompting & Interaction (`cli/prompting.md`)](https://antigravity.google/docs/cli/prompting.md)
  - [Changelog (`changelog.md`)](https://antigravity.google/docs/changelog.md)
  - Direct read-only local `agy 1.6.2` verification (`agy --help`, `agy models`, `agy usage --json`, `agy -p ... --output-format json`, stdin/timeout/error-code probes).

---

## Executive Summary

1. **Headless invocation**: `agy` supports one-shot print mode via `-p` / `--print` / `--prompt` (`agy -p "<prompt>"`), stdin text piping via `--input-format text` (omitting `-p`), and multi-turn NDJSON streaming in a single process via `--input-format stream-json --output-format stream-json` ([Headless Mode](https://antigravity.google/docs/cli/headless.md)). Use `--output-format json` (or `stream-json`) and check **both** `exitCode === 0`, `status === "SUCCESS"`, and absence of `finished_reason` (`print_timeout` / `interrupted` / `error`).
2. **Model & thinking selection**: Use `--model <slug>` and/or `--effort <level>` (`none|low|medium|high|xhigh|max`, per `agy --help` and [Effort Command](https://antigravity.google/docs/cli/commands/effort.md)). Thinking levels can be embedded in the slug (`gemini-4-neon-xhigh`) or passed as base ID + `--effort` (`--model gemini-4-neon --effort xhigh`), **but passing a conflicting suffix and `--effort` exits `1`** (verified on `agy 1.6.2`). Note the slug asymmetry: Helium is **`gemini-helium-*`** (no `4-`), whereas Neon/Carbon/Hydrogen are **`gemini-4-<name>-*`** (`agy models` on `1.6.2`). Orchestrator (`gemini-pro-orchestrator`, `gemini-pro-orchestrator-neon`) rejects `--effort` with exit `1` ([Choose a Model](https://antigravity.google/docs/models.md), verified on `1.6.2`).
3. **Dynamic catalog**: `agy models` queries the account-scoped catalog live. When `stdout` is piped (non-TTY), `agy 1.6.2` writes `Fetching available models...\n` to `stderr` and emits clean `<slug>\t<Display Label>\n` lines to `stdout` (exit `0`) with no spinner ANSI escapes.
4. **Exit codes & failures**: `0` = complete (including soft-denied tool calls!), `1` = validation/input/lookup error (unknown model, invalid effort, bad schema, unknown `--conversation`), `2` = flag/command syntax error, `3` = runtime/API/timeout failure (`--print-timeout` `DEADLINE_EXCEEDED`, HTTP `429` `RESOURCE_EXHAUSTED`, partial-response error), paired with a structured `AGY_ERROR: {...}` JSON line on `stderr` ([Changelog](https://antigravity.google/docs/changelog.md), verified on `1.6.2`).
5. **Compaction & cross-step context**: `agy` has **no** standalone text-summarization command or cross-session compaction flag. `/compact [message]` only checkpoints *inside* one conversation (`agy -c -p "/compact ..."`), while `agy conversations compact` is an **offline SQLite database vacuum** ([Managing Conversations](https://antigravity.google/docs/cli/conversations.md)). For decoupled Hopper pipeline steps (each in a fresh conversation), Hopper must run a separate `agy -p` summarization prompt and pass the resulting summary via `stdin` (`--input-format text`) into the next step.

---

## 1. Non-Interactive / Headless Prompt Execution

### Execution Modes (`-p` / `--print` / `--prompt` vs. Stdin vs. Streaming)

| Mode | Invocation | Process Lifecycle | Primary Source |
| --- | --- | --- | --- |
| **One-shot argument** | `agy -p "<prompt>"` (aliases `--print`, `--prompt`; use `-p=...` if prompt could look like a flag) | Single turn (+ tool calls/subagents), prints result to `stdout`, exits | [Headless Mode](https://antigravity.google/docs/cli/headless.md), `agy --help` |
| **One-shot stdin text** | `printf '%s' "$prompt" \| agy --input-format text --output-format json` (or `agy --output-format json` with piped stdin, omitting `-p`) | Reads full prompt from `stdin` (avoids OS `ARG_MAX`), prints result, exits | Verified on `agy 1.6.2`, [Headless Mode](https://antigravity.google/docs/cli/headless.md) |
| **Multi-turn NDJSON** | `agy --input-format stream-json --output-format stream-json` | Long-lived process; reads `{"event":"user","message":{"content":...}}` lines from `stdin`, emits one `result` per turn until `stdin` closes (`exit 0`) | [Headless Mode](https://antigravity.google/docs/cli/headless.md) |

**Important flag-parsing & stdin traps (verified on `agy 1.6.2`)**:
- Passing `-p` without an attached value before another flag (`agy -p --print-timeout 1ms`) fails with **exit `2`**: `Error: -p took "--print-timeout" as its prompt... Attach the prompt to the flag (-p='your prompt')...`.
- Passing `-p ""` fails with **exit `1`** (`Error: empty prompt`) even when `stdin` is piped.
- Passing `-p "Prefix"` uses `"Prefix"` as the prompt (ignoring piped `stdin`); to feed prompts via `stdin` in text mode, **omit `-p`** and pass `--input-format text` (or `--output-format json`).
- Passing `-p` alongside `--input-format stream-json` is dropped: streaming mode reads prompts exclusively from `stdin` ([Headless Mode](https://antigravity.google/docs/cli/headless.md)).

### Headless Control Flags Relevant to Hopper

| Flag | Default | Effect in Headless Mode | Primary Source |
| --- | --- | --- | --- |
| `--model <slug>` | Settings / plan default | Pins model for the run; fails loudly (exit `1`) if unrecognized | [Headless Mode](https://antigravity.google/docs/cli/headless.md) |
| `--effort <level>` | Model default | Overrides reasoning effort for this run only (`none\|low\|medium\|high\|xhigh\|max`) without modifying `settings.json` | [Effort Command](https://antigravity.google/docs/cli/commands/effort.md), `agy --help` |
| `--mode <mode>` | `auto` (if available since `v1.5.7`), else `default` | `accept-edits`, `auto`, or `plan` (prepends `/plan` read-only planning behavior) | [CLI Modes](https://antigravity.google/docs/cli/modes.md), [Headless Mode](https://antigravity.google/docs/cli/headless.md) |
| `--sandbox` | `false` | Enables OS terminal containment (`sandbox-exec` on macOS, namespaces on Linux) | [CLI Reference](https://antigravity.google/docs/cli/reference.md) |
| `--dangerously-skip-permissions` | `false` | Sets `permission_mode` to `always-proceed` (turns off sandbox; explicit `Deny` rules still apply) | [Headless Mode](https://antigravity.google/docs/cli/headless.md), [Unattended Runs](https://antigravity.google/docs/learn/permissions-and-unattended-runs.md) |
| `--disable-slash-commands` | `false` | Treats leading `/...` text literally instead of running slash commands or skills | [CLI Reference](https://antigravity.google/docs/cli/reference.md) |
| `--print-timeout <dur>` | `0s` (no limit) | Cancels turn after duration and exits `3` with partial output | [Headless Mode](https://antigravity.google/docs/cli/headless.md), [Changelog](https://antigravity.google/docs/changelog.md) |
| `--add-dir <path>` | `[]` | Repeatable; adds directories to workspace scope | `agy --help` |
| `--agent <name>` | — | Selects custom agent (list via `agy agents`) | [Headless Mode](https://antigravity.google/docs/cli/headless.md) |
| `--settings <json-or-path>` | `""` | Ephemeral `settings.json` overrides (never persisted to disk) | [CLI Reference](https://antigravity.google/docs/cli/reference.md) |
| `--no-server` / `--server` | `false` | Run embedded language server vs. require running shared CLI server (`v1.6.0+`) | [CLI Reference](https://antigravity.google/docs/cli/reference.md) |
| `-c` / `--continue`, `-r` / `--conversation <id>` | `false` / — | Resume most recent workspace conversation or specific conversation ID | [Headless Mode](https://antigravity.google/docs/cli/headless.md) |

**Permission soft-deny behavior**: In headless mode, any tool requiring interactive approval that isn't covered by `--mode`, `permissions.allow`, or `--dangerously-skip-permissions` is **soft-denied**: `agy -p` logs a notice to `stderr`, continues execution, and still exits **`0`** ([Headless Mode](https://antigravity.google/docs/cli/headless.md), [Unattended Runs](https://antigravity.google/docs/learn/permissions-and-unattended-runs.md)).

**Auth preflight note**: Always run `agy login --status` before `agy -p` as established in [#3](https://github.com/robertsamarji/hopper/blob/research/agy-auth-and-spawn/docs/research/agy-auth-and-spawn.md). While [Headless Mode](https://antigravity.google/docs/cli/headless.md) states unauthenticated non-interactive runs fail immediately with `authentication required`, empirical `Bun.spawn` testing on `agy 1.6.0` with `stdin: "ignore"` showed unauthenticated `agy -p` printing an OAuth URL to `stderr` and waiting 60 s.

---

## 2. Models, Thinking Levels & Dynamic Discovery

### CLI Flags and Interaction Rules

- **`--model <slug>`**: Accepts either a variant-suffixed slug (e.g., `gemini-4-neon-xhigh`) or a base model ID (e.g., `gemini-4-neon`) ([Choose a Model](https://antigravity.google/docs/models.md), [Business Models](https://antigravity.google/docs/business/models.md)).
- **`--effort <level>`**: Accepted token vocabulary from `agy --help` and `agy 1.6.2` validation error output: `none`, `low`, `medium`, `high`, `xhigh`, `max`.
- **Interaction between `--model` and `--effort` (empirically verified on `agy 1.6.2`)**:
  - **Base ID + `--effort`** (e.g., `--model gemini-4-neon --effort high` or `--model gemini-helium --effort xhigh`): Valid (`exit 0`).
  - **Base ID without `--effort`** (e.g., `--model gemini-4-neon`): Resolves to `gemini-4-neon-high` on `agy 1.6.2` (`exit 0`).
  - **Variant slug + matching `--effort`** (e.g., `--model gemini-4-neon-low --effort low`): Valid (`exit 0`).
  - **Variant slug + conflicting `--effort`** (e.g., `--model gemini-4-neon-low --effort high`): Fails immediately with **exit `1`**: `--model gemini-4-neon-low conflicts with --effort=high`.
  - **Unsupported level for model** (e.g., `--model gemini-4-neon --effort none` or `--effort max`, or `--model claude-opus-5-5 --effort max` on a non-Enterprise/current account): Fails with **exit `1`**: `<model> has no "<level>" effort (available: ...)`.
  - **Orchestrator** (`gemini-pro-orchestrator`, `gemini-pro-orchestrator-neon`): Rejects `--effort` with **exit `1`** (`--effort is not supported for model "gemini-pro-orchestrator"`), because planner and executor effort levels are configured per role in `/model` or `settings.json` (`orchestrator`) ([Choose a Model](https://antigravity.google/docs/models.md), verified on `1.6.2`).
- **Recommendation for Hopper**: Either pass a single full slug from `agy models` (`--model gemini-4-neon-high`) **without** `--effort`, or pass a base ID **with** `--effort` (never mix a suffixed slug with a user-supplied `--effort` unless Hopper strips or reconciles the suffix).

### Exact Valid Model & Thinking Identifiers

| Model Family | Base ID (CLI/API) | Variant Slugs / Thinking Levels | Notes & Plan Scope | Primary Source |
| --- | --- | --- | --- | --- |
| **Gemini Neon** | `gemini-4-neon` | `low`, `medium`, `high`, `xhigh` (`gemini-4-neon-{low,medium,high,xhigh}`) | UI `Extra` maps to `xhigh`; up to 512K context; paid Pro/Ultra/Team/Workspace/Enterprise | [Choose a Model](https://antigravity.google/docs/models.md), `agy models` (`1.6.2`) |
| **Gemini Carbon** | `gemini-4-carbon` | `low`, `medium`, `high` (`gemini-4-carbon-{low,medium,high}`) | Paid Pro/Ultra/Team/Workspace/Enterprise | [Choose a Model](https://antigravity.google/docs/models.md), `agy models` (`1.6.2`) |
| **Gemini Helium** | `gemini-helium` | `low`, `medium`, `high`, `xhigh` (`gemini-helium-{low,medium,high,xhigh}`) | **Note slug has no `4-` prefix**; default on Free/Plus/trial; up to 512K context; all plans | [Choose a Model](https://antigravity.google/docs/models.md), `agy models` (`1.6.2`) |
| **Gemini Hydrogen** | `gemini-4-hydrogen` | `low`, `medium`, `high`, `xhigh` (`gemini-4-hydrogen-{low,medium,high,xhigh}`) | Available on all plans | [Choose a Model](https://antigravity.google/docs/models.md), `agy models` (`1.6.2`) |
| **Orchestrator (Neon / Carbon)** | — | `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator` | Fixed/per-role effort via `/model` or `settings.json`; `--effort` fails (`exit 1`) | [Choose a Model](https://antigravity.google/docs/models.md), `agy models` (`1.6.2`) |
| **Claude Opus 5.5 / Sonnet 5.5** | `claude-opus-5-5`, `claude-sonnet-5-5` | `low`, `medium`, `high` (observed on `1.6.2`); `max` documented on Enterprise/business | Paid Pro (non-trial), Ultra, Team/Workspace/Enterprise (with admin opt-in) | [Choose a Model](https://antigravity.google/docs/models.md), [Business Models](https://antigravity.google/docs/business/models.md), `agy models` (`1.6.2`) |
| **Enterprise-only Gemini models** | `gemini-4-argon`, `gemini-3.8-flash`, `gemini-3.7-flash`, `gemini-3.6-flash`, `gemini-3.1-pro-preview` | `medium`, `high` (varies by model) | Gemini Enterprise / Google Cloud console / Platform API only | [Business Models](https://antigravity.google/docs/business/models.md), [Headless Mode](https://antigravity.google/docs/cli/headless.md) |

### Dynamic Model & Effort Discovery

- **`agy models`** ([Headless Mode](https://antigravity.google/docs/cli/headless.md), [CLI Reference](https://antigravity.google/docs/cli/reference.md), verified on `1.6.2`):
  - Queries the user's live, account/plan-scoped model list.
  - **Piped `stdout` (verified on `1.6.2`)**: `stdout` receives clean tab-separated lines `<slug>\t<Display Label>\n` (no ANSI spinner sequences), while `stderr` receives `Fetching available models...\n`; exits `0`. Parse with `stdout.trim().split("\n").map(l => l.split("\t"))`.
- **Inspect active defaults headlessly (verified on `1.6.2`)**:
  - `agy -p "/model" --output-format json` -> `exit 0`, `duration_seconds: 0`, `command: { name: "model", data: { id, label, effort, is_default } }`.
  - `agy -p "/effort" --output-format json` -> `exit 0`, `duration_seconds: 0`, `command: { name: "effort", data: { adjustable, current, available } }` ([Effort Command](https://antigravity.google/docs/cli/commands/effort.md), verified on `1.6.2`).

---

## 3. Stdout, Stderr, and Structured Output Formats

### Stream Separation

- **`stdout`**: Exclusively the response payload (`text`), single-line JSON envelope (`json`), or NDJSON events (`stream-json`) ([Headless Mode](https://antigravity.google/docs/cli/headless.md)).
- **`stderr`**: Diagnostics, permission soft-deny warnings, spinner/status messages (`Fetching available models...`), timeout warnings (`[agy] print timeout after ...`), `error: ...` lines, and structured `AGY_ERROR: {...}` JSON lines ([Headless Mode](https://antigravity.google/docs/cli/headless.md), [Changelog](https://antigravity.google/docs/changelog.md), verified on `1.6.2`).

### `--output-format` Shapes

1. **`text`** (default): Raw assistant response text on `stdout`.
2. **`json`**: Single-line JSON object printed on completion ([Headless Mode](https://antigravity.google/docs/cli/headless.md), [Changelog](https://antigravity.google/docs/changelog.md), verified on `1.6.2`):
   - `conversation_id` (`string`)
   - `status` (`"SUCCESS" | "ERROR" | "CANCELED" | "INTERRUPTED" | "INVALID" | "WAITING" | "RUNNING"`)
   - `response` (`string`) — free-text response (or serialized JSON string when `--json-schema` is used; may contain partial text on `print_timeout` / mid-stream error)
   - `error` (`string`, present on failure)
   - `finished_reason` (`"print_timeout" | "interrupted" | "error"`, omitted on normal completion per [Changelog](https://antigravity.google/docs/changelog.md); verified on `1.6.2`)
   - `duration_seconds` (`number`)
   - `num_turns` (`number`)
   - `usage` (`{ input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens }`)
   - `structured_output` (`object`, present only with `--json-schema`)
   - `json_schema` (`object`, present only with `--json-schema`)
   - `command` (`{ name, data }`, present for local slash-command queries such as `/model`, `/effort`, `/usage`; observed on `1.6.2`)
3. **`stream-json`**: NDJSON lines on `stdout` ([Headless Mode](https://antigravity.google/docs/cli/headless.md)):
   - `{"event":"init","conversation_id":"...","init":{"cwd","tools","permission_mode","model"?,"agent"?,"json_schema"?}}`
   - `{"event":"step_update","step_update":{"conversation_id","step_index","state":"ACTIVE"|"DONE","step_type":"user_input"|"agent_response"|"tool"|"checkpoint","tool_name"?,"text_delta"?,"duration_seconds"?,"usage"?,"tool_info"?,"subagent_info"?}}`
   - `{"event":"result","result":{ ...same envelope as json... }}`
   - **Multi-turn `stream-json` caveat**: `result.response` is scoped to the current turn, whereas `num_turns`, `usage`, and `duration_seconds` are cumulative across the session ([Headless Mode](https://antigravity.google/docs/cli/headless.md)).

### `--json-schema` Constraints

- Pass an inline JSON Schema string or path to a `.json` schema file (recommended on Windows to avoid quoting issues) ([Headless Mode](https://antigravity.google/docs/cli/headless.md)).
- **Important doc vs. binary discrepancy**: [Headless Mode](https://antigravity.google/docs/cli/headless.md) still mentions bare primitive type names (`string`, `number`, `integer`, `boolean`), **but** [Changelog](https://antigravity.google/docs/changelog.md) changed `--json-schema` to reject bare type names, plain text, missing files, and any schema whose root is not `"type": "object"` with exit code `1`. Verified on `agy 1.6.2`: `--json-schema string` exits `1` with `Error: invalid --json-schema: schema is not valid JSON...`.

### Reliably Capturing the Final Response in Hopper

Always invoke `agy` with `--output-format json` (or `stream-json` when streaming live progress) rather than `text`, and validate **all** of:
1. Process `exitCode === 0`
2. Parsed JSON `status === "SUCCESS"` (or terminal `event === "result"` with `result.status === "SUCCESS"`)
3. `finished_reason === undefined` (ensures output wasn't truncated by `--print-timeout` or interrupted)
4. Read `structured_output` (when `--json-schema` is passed) or `response` (trimming trailing `\n` if needed). Log `stderr` on failure or non-empty permission soft-deny warnings.

---

## 4. Exit Codes and Failure Modes (Timeout, Auth, Rate Limits)

### Exit Code Matrix

| Exit Code | Meaning / Trigger | Verified Examples (`agy 1.6.2` & [Changelog](https://antigravity.google/docs/changelog.md)) |
| --- | --- | --- |
| **`0`** | Run completed cleanly (`SUCCESS`) | Normal turn completion, local `/model` / `/effort` / `/usage`, and runs where an unapproved tool was soft-denied |
| **`1`** | Validation, input, schema, or session lookup failure before turn completes | Unknown `--model`, invalid/unsupported `--effort`, `--model`+`--effort` conflict, empty `-p ""`, unknown `--conversation` ID (`conversation "<id>" not found`), invalid `--json-schema`, malformed `stream-json` input (missing `event`, bad JSON, non-`text` content block) |
| **`2`** | CLI flag / command syntax / protocol control error | Unknown flag (`--unknown-flag`), `-p` missing value before another flag, unsupported `control_request`/`control_response` or CLI slash command (`/model`) inside `--input-format stream-json` |
| **`3`** | Turn/runtime/API/timeout failure after turn starts | `--print-timeout` exceeded (`DEADLINE_EXCEEDED`), quota/rate-limit error (`RESOURCE_EXHAUSTED` HTTP `429`), mid-stream model/API failure (including partial responses) |

### Structured `AGY_ERROR` on `stderr`

On runtime/API/timeout failures, `agy` emits a machine-parseable `AGY_ERROR: {...}` line to `stderr` alongside the `error:` line and JSON result envelope ([Changelog](https://antigravity.google/docs/changelog.md), verified on `1.6.2`):

- **Timeout (`--print-timeout 1ms`, `agy 1.6.2`)**:
  - `exitCode`: `3`
  - `stderr`: `AGY_ERROR: {"short_error":"print timeout after 1ms with the turn still in progress; the response is partial","status":"DEADLINE_EXCEEDED","retryable":false,"reason":"print_timeout"}`
  - `stdout` JSON: `"status":"ERROR"`, `"finished_reason":"print_timeout"`, `"response":"<partial>"`
- **Quota / rate limit (live `RESOURCE_EXHAUSTED` HTTP `429` observed on `agy 1.6.2`)**:
  - `exitCode`: `3`
  - `stderr`: `AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 60h22m34s.","status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true,"error_id":"..."}`
  - `stdout` JSON: `"status":"ERROR"`, `"finished_reason":"error"`, `"error":"Individual quota reached..."`
- **Internal retries vs. hard quota**: `agy` internally retries transient `429` and `5xx` errors honoring server `Retry-After` headers, while `NON_RETRYABLE_QUOTA_EXCEEDED` fails immediately without retry ([Changelog](https://antigravity.google/docs/changelog.md)).
- **Proactive quota check**: `agy usage --json` exits `0` with `duration_seconds: 0` and returns `command.data.groups[].buckets[]` containing `window` (`"weekly"` / `"5h"`), `remaining_fraction`, `disabled`, and `reset_time` (verified on `1.6.2`). Note [Changelog v1.5.28](https://antigravity.google/docs/changelog.md) notes `remaining_fraction` / `remaining_amount` are omitted on plans where quota counts are absent.

---

## 5. Prompt and Context Input Mechanics

- **CLI argument (`-p "..."`) vs. OS `ARG_MAX`**: Passing huge rendered prompts or forwarded step context via `-p "..."` risks OS `execve` / `CreateProcess` command-line limits (`getconf ARG_MAX` on this macOS host is `1048576` bytes = 1 MiB shared across args + `envp`, and Windows `CreateProcess` is ~32 KB).
- **Recommended mechanism — Stdin piping (`--input-format text`)**: Omit `-p`, pass `--input-format text --output-format json`, and write the prompt to child `stdin` (verified on `agy 1.6.2`). This avoids `ARG_MAX` limits and shell-quoting edge cases entirely. (For multi-turn single-process runs, use `--input-format stream-json --output-format stream-json`.)
- **File attachment / references**:
  - `agy` has **no** `--file` CLI flag (`agy --help`).
  - Workspace files/directories can be referenced by path in prompt text (or `@path` mentions, which pass paths so the agent reads them on demand with its file tools rather than inlining full contents) ([Mentions & Quoting](https://antigravity.google/docs/at-mentions.md), [Context Windows & Tokens](https://antigravity.google/docs/learn/context-and-tokens.md)).
  - Use `--add-dir <path>` (repeatable) if referenced files live outside the working directory, and note workspace `AGENTS.md` / `GEMINI.md` files are loaded automatically as rules (20,000-token budget across always-on rules; MCP tools lazy-load by default) ([Context Windows & Tokens](https://antigravity.google/docs/learn/context-and-tokens.md)).
  - Clipboard image/video pasting (`Ctrl+V`) is interactive TUI only ([Prompting & Interaction](https://antigravity.google/docs/cli/prompting.md)); headless `stream-json` supports only `"type": "text"` content blocks ([Headless Mode](https://antigravity.google/docs/cli/headless.md)).

---

## 6. Session Continuation and Compaction / Summarization

### Built-in Mechanisms & Critical Disambiguation

| Mechanism | Scope | What It Actually Does | Suitability for Hopper Cross-Step Context | Primary Source |
| --- | --- | --- | --- | --- |
| **`-c` / `--continue`** | Workspace-scoped (`~/.gemini/antigravity-cli/cache/last_conversations.json`) | Resumes the single most recent conversation for `cwd` | **Avoid for concurrent/isolated pipelines** (`cwd` collision across runs) | [Resume Command](https://antigravity.google/docs/cli/commands/resume.md) |
| **`-r` / `--conversation <id>`** (`--resume`) | Specific conversation ID | Resumes an exact conversation thread; fails immediately (exit `1`) if ID not found | Useful only when intentionally chaining steps inside *one* shared conversation | [Headless Mode](https://antigravity.google/docs/cli/headless.md), [Changelog](https://antigravity.google/docs/changelog.md) |
| **`/compact [message]`** | Inside one active/resumed conversation | Summarizes earlier turns of *that conversation* into a checkpoint (`agy -p "/compact <focus>" --conversation <id>`), unless `--disable-slash-commands` is set; auto-compaction also runs automatically near context ceiling | **Only compacts within one conversation**; cannot summarize arbitrary external step outputs across separate conversations | [Compact Command](https://antigravity.google/docs/commands/compact.md) |
| **`agy conversations compact`** | Offline SQLite storage on disk | Deduplicates metadata and vacuums idle SQLite conversation DBs >= 10 MB (saving backups in `conversations_precompact/`) | **NOT LLM context compaction** — disk maintenance only | [Managing Conversations](https://antigravity.google/docs/cli/conversations.md) |

### Design Implication for Hopper Cross-Step Context Forwarding

`agy` does **not** expose a standalone summarization flag (no `agy compact <text>` or cross-conversation summarizer). Therefore:

1. **If Hopper executes each pipeline step in a fresh, isolated `agy` conversation** (which isolates `cwd`/model/effort per step and prevents raw tool logs from polluting later steps):
   - `/compact` cannot bridge separate conversations.
   - Hopper **must invoke a dedicated `agy` summarization prompt** (e.g., piping the step output via `stdin` with `--input-format text --output-format json`, optionally pinning a fast/low-cost model such as `gemini-helium-low` or `gemini-4-hydrogen-low` and `--mode plan` or explicit no-tools instructions) whenever step output exceeds Hopper's forwarding budget, then pass the summarized text via `stdin` to the next step.
2. **If Hopper ever supports a stateful "continue same conversation" step mode**:
   - Capture `conversation_id` from step N's `--output-format json` result, pass `--conversation <id>` to step N+1, and optionally run `agy -p "/compact <focus>" --conversation <id>` (without `--disable-slash-commands`) between milestones ([Compact Command](https://antigravity.google/docs/commands/compact.md)).
