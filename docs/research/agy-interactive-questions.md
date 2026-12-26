# Antigravity CLI (`agy`) Mid-Turn Interactive Question Protocols & Constraints

- **Ticket**: [#139 — Research agy mid-turn interactive question protocols and constraints](https://github.com/robertsamarji/hopper/issues/139) (Parent map: [#138 — Wayfinder: Mid-step interactive agent questions](https://github.com/robertsamarji/hopper/issues/138))
- **Builds on**:
  - [#29 — `docs/research/agy-prompt-models-compaction.md`](https://github.com/robertsamarji/hopper/blob/research/agy-prompt-models-compaction/docs/research/agy-prompt-models-compaction.md)
  - [#117 — `docs/research/agy-print-mode-subagents.md`](https://github.com/robertsamarji/hopper/blob/research/agy-print-mode-subagents/docs/research/agy-print-mode-subagents.md)
  - [ADR-0002 — Live agy model slugs, `--mode auto` conversation summarization, and conditional `--disable-slash-commands`](../adr/0002-agy-live-model-slugs-and-conversation-summarization.md)
- **Date**: 2026-12-26
- **Local binary verified**: `agy 1.6.4` (macOS), fast probe model `gemini-4-hydrogen-low` (from live `agy models`)
- **Primary sources**:
  - [Headless mode (`cli/headless.md`)](https://antigravity.google/docs/cli/headless.md)
  - [Agent Client Protocol (`ide/extensions/acp.md`)](https://antigravity.google/docs/ide/extensions/acp.md)
  - [CLI commands & settings reference (`cli/reference.md`)](https://antigravity.google/docs/cli/reference.md)
  - [Choose an execution mode (`cli/modes.md`)](https://antigravity.google/docs/cli/modes.md)
  - [Agent permissions (`permissions.md`)](https://antigravity.google/docs/permissions.md)
  - [Agent View & shared local CLI server (`cli/agent-view.md`)](https://antigravity.google/docs/cli/agent-view.md)
  - [Grill me command (`commands/grill-me.md`)](https://antigravity.google/docs/commands/grill-me.md)
  - [Antigravity CLI Settings JSON Schema (`schemas/v1/settings.json`)](https://antigravity.google/schemas/v1/settings.json)
  - [Antigravity Changelog (`changelog.md`)](https://antigravity.google/docs/changelog.md)
  - Local `agy 1.6.4` CLI help (`agy --help`, `agy acp --help`, `agy server --help`) and live empirical probes against `agy 1.6.4`
  - Hopper source files: `packages/core/src/agy-runner.ts`, `packages/core/src/pipeline-runner.ts`

---

## Executive Summary

**Transport Verdict for Hopper `#138`**: **`agy acp` (Agent Client Protocol JSON-RPC 2.0 over stdio) is the ONLY viable `agy 1.6.4` transport for mid-turn structured interactive agent questions.**

| Transport / Mode | Mid-turn `ask_question` support? | What actually happens when agent calls `ask_question` | Parity with Hopper (ADR-0002) |
| --- | --- | --- | --- |
| **Print mode (`--input-format text --output-format json`)** | **No** | `ask_question` is exposed in `init.tools`, but headless mode **silently auto-skips** it in ~0.02–0.33s (`A1: User Skipped`), returning `exit 0`, `status: "SUCCESS"`, empty `stderr`, no `denied_actions`, and no `finished_reason`. | Baseline (current Hopper runner). |
| **Streaming JSON (`--input-format stream-json --output-format stream-json`)** | **No** | Sequential user turns only. `ask_question` is **silently auto-skipped** (`step_type: "unknown"`, `A1: User Skipped`). `control_request` / `control_response` inputs abort with exit `2` (`"not supported yet"`). | Same flags as print mode; cannot pause/answer mid-turn. |
| **ACP stdio server (`agy acp`)** | **Yes (first-class)** | When client advertises `clientCapabilities.elicitation.form`, `agy acp` pauses the turn and sends JSON-RPC `elicitation/create` (`mode: "form"`) with structured JSON Schema (`q1..qN` + `q1_other..qN_other`). Client replies `{ action: "accept", content: {...} }` (or `"decline"` / `"cancel"`), and the **same** `session/prompt` turn resumes cleanly. | **High parity, 3 critical caveats** (see Section 3): (1) no `denied_actions` field in `session/prompt` result — client must track rejected `session/request_permission` calls; (2) `--disable-slash-commands` is not supported (and ignored if passed globally); (3) `--dangerously-skip-permissions` is a process flag, not a `session/set_mode` value. |
| **Interactive / PTY / server (`--prompt-interactive`, `agy server`, `--hub`, `--settings`)** | **Not usable programmatically** | `-i` launches the Bubble Tea TUI, never exits on turn end, emits raw ANSI queries and hangs on non-TTY stdin, and conflicts with `--print` (exit `2`). `agy server` is an internal loopback daemon for TUI/Agent View with no public API. No `settings.json` key enables interactive questions in print mode. | Cannot return structured `conversation_id`, response text, or `denied_actions`. |

**Key Architectural Wins of `agy acp` for Hopper**:
1. **100% bidirectional `conversation_id` interoperability**: `agy acp`'s `sessionId` is stored in the exact same CLI conversation database as `agy -p`'s `conversation_id`. Empirically verified: `agy -p --conversation <acp-sessionId>` resumes an ACP session and recalls mid-turn Q&A answers (so Hopper's existing `isolated` summarization via `runAgySummarizationTurn` works with zero changes), and `agy acp` `session/resume` resumes both prior ACP sessions and print-mode conversations without history replay.
2. **Direct `agy models` slug parity**: `session/new` exposes the exact same live slugs as `agy models` (e.g. `gemini-4-hydrogen-low`, `gemini-pro-orchestrator-neon`, `claude-opus-5-5-high`), and both `session/set_config_option(configId: "model", value: "<slug>")` and `session/set_model(modelId: "<slug>")` accept them directly and reject unknown slugs with JSON-RPC `-32602`.
3. **Hopper-owned pauseable timeouts & clean TTY separation**: `agy acp` talks JSON-RPC over piped `stdin`/`stdout` (leaving the controlling TTY exclusively to Hopper's prompt UI) and places **no server-side timeout** on root turns or root `elicitation/create` waits — letting Hopper pause the step timeout clock while waiting on human input and enforce active-execution timeouts via `session/cancel`.

---

## 1. Current Print Mode (`agy --input-format text --output-format json`)

### Primary Docs & Empirical Findings

In `agy 1.6.4`, headless print mode (`--input-format text --output-format json` or `--output-format stream-json`) **does not suppress `ask_question`** from the model's tool catalog, **does not fail or report it in `denied_actions`**, and **does not wait until `--print-timeout`**. Instead, `agy` silently auto-skips the question mid-turn and tells the model the user skipped it.

*(Note: The Antigravity Python SDK changelog mentions excluding `BuiltinTools.ASK_QUESTION` from `BuiltinTools.default()` in the SDK — `changelog.md` line 7706 — but the local `agy 1.6.4` CLI binary still includes `ask_question` in print mode's 60-tool `init.tools` array.)*

#### Observed Behavior (`agy 1.6.4`, `--mode auto`, `--disable-slash-commands`, `--settings '{}'`)

1. **`init.tools` (via `--output-format stream-json`)**: Contains `"ask_question"` (alongside `"ask_permission"` and `"ask_custom_permission"` — 60 tools total).
2. **When prompted to call `ask_question`**:
   - `--output-format json` (`exit 0`, empty `stderr`):
     ```json
     {
       "conversation_id": "28369968-329d-4c58-9677-bbac99e8f1d3",
       "status": "SUCCESS",
       "response": "You skipped the question. Let me know what you'd like to do next.\n",
       "duration_seconds": 3.559473,
       "num_turns": 1,
       "usage": { "input_tokens": 16775, "output_tokens": 122, "thinking_tokens": 60, "cache_read_tokens": 12202, "total_tokens": 16897 }
     }
     ```
   - `--output-format stream-json` (`exit 0`, empty `stderr`):
     ```json
     {"event":"step_update","step_update":{"conversation_id":"2ceab93c-49a0-4a94-a414-eaf0aa4ed333","step_index":2,"state":"DONE","step_type":"unknown","duration_seconds":0.326812}}
     ```
     The `ask_question` step is emitted with `step_type: "unknown"` and **no `tool_name`, `tool_info`, or question payload**.
   - **Exact tool result delivered to the model** (verified by instructing the model to echo the verbatim tool result in `<tool_result>` tags):
     ```text
     A1: User Skipped
     ```
   - **`denied_actions`**: Omitted (not populated).
   - **`status` / `finished_reason`**: `status: "SUCCESS"`, `finished_reason` omitted (never `"WAITING"`).
   - **`stderr`**: Completely empty (contrast with auto-denied tool permissions, which emit `denied_actions` + an `agy: no output produced — a tool required the "..." permission...` notice on `stderr`).

### Implication for Hopper

Hopper's current `agy --input-format text --output-format json` runner (`packages/core/src/agy-runner.ts`) **cannot detect or answer** mid-turn `ask_question` calls at all — an agent that tries to ask a clarifying question silently receives `A1: User Skipped` and proceeds on assumptions.

---

## 2. Streaming JSON Mode (`--input-format stream-json --output-format stream-json`)

### Primary Docs ([`cli/headless.md#stream-prompts-from-stdin`](https://antigravity.google/docs/cli/headless.md))

- Requires `--output-format stream-json` (pairing with `text` or `json` is rejected).
- Prompts passed via `-p` are ignored; all prompts are sent as newline-delimited JSON (NDJSON) lines on `stdin`.
- Each `user` line runs one full turn and emits a `result` event; closing `stdin` (EOF) exits cleanly (`0`) after the current turn finishes.

### Input Schema

Only `event: "user"` is supported:

```json
{"event":"user","message":{"content":"Prompt text"}}
{"event":"user","message":{"content":[{"type":"text","text":"Prompt text"}]}}
```

(`text` is the only supported block type.)

### Output Event Schemas

1. **`init`** (once per process, at startup):
   ```json
   {
     "event": "init",
     "conversation_id": "<uuid>",
     "init": {
       "model": "gemini-4-hydrogen-low",
       "cwd": "/path/to/workspace",
       "tools": ["ask_custom_permission", "ask_permission", "ask_question", "..."],
       "permission_mode": "request-review"
     }
   }
   ```
   (`model`, `agent`, and `json_schema` appear only when explicitly set.)
2. **`step_update`** (multiple per turn):
   - Fields: `conversation_id`, `step_index`, `state` (`ACTIVE` | `DONE` | `ERROR`), `step_type` (`user_input` | `agent_response` | `tool` | `checkpoint` | `unknown`), `tool_name?`, `text_delta?`, `duration_seconds?`, `usage?`, `tool_info?` (`{ name, parameters, output?, error?: { type, message } }`), `subagent_info?`.
3. **`result`** (once per turn — same envelope shape as `--output-format json`):
   - Fields: `conversation_id`, `status` (`SUCCESS` | `ERROR` | `CANCELED` | `INTERRUPTED` | `INVALID` | `WAITING` | `RUNNING`), `response` (this turn only), `error?`, `finished_reason?` (`print_timeout` | `interrupted` | `error`; omitted on normal completion), `duration_seconds` (cumulative), `num_turns` (cumulative), `usage` (cumulative), `denied_actions?` (`Array<{ action: string, display_name: string }>`).

### Can `stream-json` Handle Mid-Turn Interactive Questions?

**No.** Empirically verified on `agy 1.6.4`:
1. Calling `ask_question` during Turn 1 of a `stream-json` session produces the exact same silent auto-skip as `--input-format text`: `step_type: "unknown"` (`duration_seconds: 0.020`), tool result `A1: User Skipped`, `status: "SUCCESS"`, no `denied_actions`, no mid-turn question event.
2. Sending a `control_request` (or `control_response`) NDJSON message on `stdin` immediately terminates the session with **exit code `2`** and:
   ```json
   {"event":"result","result":{"conversation_id":"85fb738a-6e84-4c2e-9284-563364e4e3e0","status":"ERROR","response":"","error":"stream input message event \"control_request\" is not supported yet","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"finished_reason":"error"}}
   ```

### Error & `denied_actions` Payloads (Empirically Verified)

| Scenario | Observed `stdout` (`result` event) | `stderr` | Exit Code |
| --- | --- | --- | --- |
| `control_request` / `control_response` | `status: "ERROR"`, `finished_reason: "error"`, `error: "stream input message event \"control_request\" is not supported yet"` | empty | `2` |
| CLI-handled slash command (e.g. `/model`) | `status: "ERROR"`, `error: "/model is answered by the CLI itself and is unavailable with --input-format stream-json..."` ([`cli/headless.md`](https://antigravity.google/docs/cli/headless.md)) | — | `2` |
| Invalid JSON line | `status: "ERROR"`, `finished_reason: "error"`, `error: "failed to decode stream input: ..."` | empty | `1` |
| Unrecognized `event` name (e.g. `"future_unknown"`) | Ignored (no `result` emitted; session continues until EOF) | `warning: ignoring unsupported stream input message event "future_unknown"` | `0` |
| Auto-denied **Ask** policy (`permissions.ask: ["command(*)"]`) | `step_update` (`state: "ERROR"`, `tool_info.error.type: "TOOL_ERROR"`) + `result` with `status: "SUCCESS"`, `response: ""`, **`denied_actions: [{"action":"command","display_name":"Bash"}]`** | `agy: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied...` | `0` |
| Explicit **`permissions.deny`** rule (`permissions.deny: ["command(*)"]`) | `step_update` (`state: "ERROR"`, `tool_info.error.type: "TOOL_ERROR"`) + `result` with `status: "SUCCESS"`, **NO `denied_actions` field** (model sees deny error and continues turn) | empty | `0` |

---

## 3. ACP Server Mode (`agy acp`)

### Protocol Overview ([`ide/extensions/acp.md`](https://antigravity.google/docs/ide/extensions/acp.md) + Live Probes)

`agy acp` starts `Antigravity ACP Server` (version `1.6.4`), speaking **ACP Protocol Version 1** (JSON-RPC 2.0) over `stdin`/`stdout`. It accepts both newline-delimited JSON and `Content-Length`-framed JSON-RPC (`changelog.md` line 2489).

#### `initialize` Handshake

To receive structured mid-turn questions, the client **must** advertise `clientCapabilities.elicitation.form`:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "initialize",
  "params": {
    "protocolVersion": 1,
    "clientCapabilities": {
      "elicitation": { "form": {}, "url": {} }
    },
    "clientInfo": { "name": "hopper", "version": "1.0.0" }
  }
}
```

Observed `agy 1.6.4` `initialize` response:
- `protocolVersion`: `1`
- `agentInfo`: `{ "name": "Antigravity ACP Server", "version": "1.6.4" }`
- `agentCapabilities`:
  - `loadSession: true`
  - `promptCapabilities`: `{ image: true, audio: true, embeddedContext: true }`
  - `sessionCapabilities`: `{ resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {}, fork: {} }`
  - `mcpCapabilities`: `{ http: true }`
  - `_meta.antigravity`: `{ tier: true, systemPrompt: { append: true }, autoReview: true, turnUsage: true }`
- `authMethods`: `oauth-personal`, `gemini-api-key`, `agent-platform` (reuses cached `agy` login automatically; returns `-32000` `Authentication required` if unauthenticated).

### Mid-Turn Structured Interactive Questions (`elicitation/create`)

#### Wire Sequence (Single & Multi-Question, Single & Multi-Select)

1. Client calls `session/prompt`:
   ```json
   {"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{"sessionId":"<uuid>","prompt":[{"type":"text","text":"..."}]}}
   ```
2. Agent invokes `ask_question`. Server sends `session/update` notifications:
   - `sessionUpdate: "tool_call"`, `name: "ask_question"`, `status: "in_progress"`, `rawInput: { questions: [{ question, options, is_multi_select }] }`
   - `sessionUpdate: "tool_call_update"`, `status: "pending"`
3. Server sends a **server→client JSON-RPC request** `elicitation/create` (**note: server request `id` is a string, e.g. `"1"`**):

   **Verified verbatim payload for 2 questions (1 single-select + 1 multi-select)**:
   ```json
   {
     "jsonrpc": "2.0",
     "id": "1",
     "method": "elicitation/create",
     "params": {
       "sessionId": "7d4f6501-1f2d-42a0-96bb-3e59cffeb812",
       "toolCallId": "call_5437012902652686427",
       "mode": "form",
       "message": "The agent has 2 questions.",
       "requestedSchema": {
         "type": "object",
         "properties": {
           "q1": {
             "type": "string",
             "title": "Pick a size",
             "oneOf": [
               { "const": "1", "title": "Small" },
               { "const": "2", "title": "Large" }
             ]
           },
           "q1_other": {
             "type": "string",
             "title": "Other",
             "description": "Optional free-form answer to: Pick a size"
           },
           "q2": {
             "type": "array",
             "title": "Pick toppings",
             "items": {
               "anyOf": [
                 { "const": "1", "title": "Cheese" },
                 { "const": "2", "title": "Mushrooms" },
                 { "const": "3", "title": "Olives" }
               ]
             }
           },
           "q2_other": {
             "type": "string",
             "title": "Other",
             "description": "Optional free-form answer to: Pick toppings"
           }
         }
       }
     }
   }
   ```

   **Schema details verified**:
   - `message`: `"The agent has a question."` (singular) or `"The agent has N questions."` (plural).
   - Single-select question `i` (`1`-based): `properties["q" + i]` has `type: "string"`, `title: <question>`, `oneOf: [{ const: "1", title: "<option>" }, ...]`.
   - Multi-select question `i`: `properties["q" + i]` has `type: "array"`, `title: <question>`, `items: { anyOf: [{ const: "1", title: "<option>" }, ...] }` (uses `anyOf`, not `oneOf`).
   - Free-form write-in for every question `i`: `properties["q" + i + "_other"]` has `type: "string"`, `title: "Other"`, `description: "Optional free-form answer to: <question>"`.
   - Note: MCP servers can also emit `elicitation/create` with arbitrary JSON Schema (`mode: "form"`) or URL-based out-of-band flows (`mode: "url"`). Clients can distinguish `ask_question` elicitations by correlating `toolCallId` against the prior `tool_call` (`name === "ask_question"`) or by advertising only `elicitation: { form: {} }` (omitting `url`) if URL elicitation is not supported.
   - Subagents spawned during a turn also forward their `ask_question` / elicitation requests through `agy acp` to the client (`changelog.md` line 2845).

4. **Client Responses to `elicitation/create` (All 4 Outcomes Empirically Verified)**:

   | Client action | JSON-RPC message sent by client | What `agy acp` does |
   | --- | --- | --- |
   | **Answer** | `{"jsonrpc":"2.0","id":"1","result":{"action":"accept","content":{"q1":"2","q1_other":"..."}}}` | `ask_question` transitions `in_progress` → `completed`; model receives selected option title(s) and/or write-in text (if both `q1` and `q1_other` are provided, model receives both comma-separated); **same `session/prompt` turn resumes** and finishes with `stopReason: "end_turn"`. |
   | **Decline / Skip** | `{"jsonrpc":"2.0","id":"1","result":{"action":"decline"}}` | `ask_question` transitions to `completed`; model receives `User Skipped`; same turn continues and finishes with `stopReason: "end_turn"`. |
   | **Cancel elicitation** | `{"jsonrpc":"2.0","id":"1","result":{"action":"cancel"}}` | Identical to `decline` in `agy 1.6.4`: `ask_question` transitions to `completed`, model receives `User Skipped`, same turn finishes with `stopReason: "end_turn"`. |
   | **Abort entire turn** | Notification `{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"<uuid>"}}` (no reply to `id: "1"` needed) | `ask_question` transitions to `status: "failed"`; `session/prompt` resolves cleanly with `{"stopReason":"cancelled","usage":{...}}`. |

5. **Behavior When Client Does NOT Advertise `clientCapabilities.elicitation`** (Empirically Verified):
   - `agy acp` does **not** send `elicitation/create` and does **not** auto-skip.
   - Instead, it emits the formatted question as an `agent_message_chunk`:
     ```text
     Choose a color
     - [1] Red - Warm primary color
     - [2] Blue - Cool primary color
     ```
     and immediately ends `session/prompt` with `stopReason: "end_turn"` while leaving the `ask_question` `tool_call` in `status: "pending"`.
   - **Takeaway**: If Hopper wants unattended / non-TTY runs to auto-skip or fail fast deterministically on `ask_question`, Hopper should still advertise `elicitation: { form: {} }` so it explicitly intercepts `elicitation/create` (and can either reply `decline`, send `session/cancel`, or fail the **Step** with a dedicated failure kind), rather than letting the question silently leak into plain response text.

### Feature Parity Audit Against Hopper (ADR-0002)

| Hopper Requirement | `agy acp` Capability & Exact Wire API | Parity Status & Caveats |
| --- | --- | --- |
| **Live `model` slugs** (ADR-0002) | `session/new` returns `models.availableModels` with the exact same slugs as `agy models` (all 23 verified: `gemini-4-hydrogen-low`, `gemini-pro-orchestrator-neon`, `claude-opus-5-5-high`, etc.). Both `session/set_config_option({ sessionId, configId: "model", value: "<slug>" })` and `session/set_model({ sessionId, modelId: "<slug>" })` accept full slugs directly (updating both `model` family and `thought_level`, or omitting `thought_level` for Orchestrator slugs). Unknown slugs fail loudly with JSON-RPC `-32602` (`"Unknown model ID: ..."`). | **Full parity.** |
| **Permission modes** (`plan`, `accept-edits`, `auto`, `dangerously-skip`) | `session/set_mode({ sessionId, modeId })` (or `session/set_config_option(configId: "mode")`) supports `"default"`, `"accept-edits"`, `"auto"`, and `"plan"`. `auto` is offered only when the OS terminal sandbox and account permit it (matching print mode). `"dangerously-skip"` is a **CLI launch flag** (`agy acp --dangerously-skip-permissions`), **not** a `session/set_mode` value. `agy acp` reads `~/.gemini/antigravity-cli/settings.json` (`allow`/`ask`/`deny` rules apply); `--settings` is **rejected** (`flags provided but not defined: -settings`). | **Full parity if one `agy acp` process is spawned per prompt Step** (or separate processes for `dangerously-skip` vs non-`dangerously-skip` steps in `shared` pipelines). Note: `--dangerously-skip-permissions` skips tool permissions only, not explicit `permissions.deny` rules (`changelog.md` line 3338). |
| **Conditional `--disable-slash-commands`** (ADR-0002) | **NOT supported in `agy acp`.** `agy acp --disable-slash-commands` exits `1` (`flags provided but not defined: -disable-slash-commands`). Passing it before the subcommand (`agy --disable-slash-commands acp`) exits `0` on startup but is **silently ignored**: sending `"/usage"` or even `"  /usage"` (leading whitespace!) still executes the CLI's built-in `/usage` slash command without invoking the model. | **Partial gap (mitigable).** Positive: `session/set_mode("plan")` activates plan mode natively without colliding with `--disable-slash-commands`. Gap: on `shared` Turn 2+ (where Hopper does not prepend `<hopper-issue>` or `<hopper-run-context>`), a user prompt starting with `/` (even after leading spaces) will trigger ACP slash command / skill expansion unless Hopper guards non-`plan` prompts (e.g. wrapping/prefixing non-slash framing) or documents the constraint. |
| **`conversation_id` creation & resumption** (`isolated` summarization + `shared` mode) | `session/new` returns `sessionId` (UUID), stored in the same CLI conversation DB as `agy -p`. Empirically verified **both directions**: (1) `agy -p ... --conversation <acp-sessionId>` resumed an ACP session and recalled the mid-turn `ask_question` answer (`Blue`); (2) `agy acp` `session/resume({ sessionId, cwd, mcpServers: [] })` resumed both a print-mode `conversation_id` and a previous ACP process's `sessionId` without replaying history and recalled prior answers. Unknown/non-CLI IDs return JSON-RPC `-32002` (`Session not found: <id>`). | **Full bidirectional parity.** Hopper's existing `runAgySummarizationTurn` (`agy -p --mode auto --disable-slash-commands --conversation <id>`) can summarize ACP steps unchanged, sees the Q&A exchange, and cannot prompt interactively. |
| **`denied_actions` detection** | When a tool requires approval, `agy acp` sends server→client `session/request_permission` with `toolCall` (`name`, `kind`, `title`, `args`, `rawInput`, `locations`, optional `_meta.antigravity.autoReview`) and `options` (`[{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }]`). When the client replies `{"outcome":{"outcome":"selected","optionId":"deny"}}`, `tool_call_update` fails with `"permission check failed for ...: user denied permission..."` and `session/prompt` ends with `stopReason: "end_turn"` — **with NO `denied_actions` field in the `session/prompt` response**. | **Client-synthesized parity.** Because interactive tool permission approval is out of scope (`#138`), Hopper auto-rejects every `session/request_permission` with the `reject_once` option, records `{ action, display_name }` from `toolCall`, and fails the turn with `kind: "permission-denied"` matching `agy-runner.ts`. |
| **Response text & token usage** | `session/prompt` returns `{ stopReason, usage: { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens } }` — **no `response` string**. The client must accumulate `session/update` notifications where `update.sessionUpdate === "agent_message_chunk"` and `update.content.type === "text"` (each chunk carries `messageId`, e.g. `"step-3"`). `agent_thought_chunk` is emitted separately and should not be mixed into `response`. | **Full parity via stream accumulation.** |
| **Cancellation** | `session/cancel` notification cleanly cancels active model generation, open tool calls, pending `elicitation/create` / `session/request_permission`, and subagents/background tasks (`changelog.md` lines 2880, 3057), resolving `session/prompt` with `stopReason: "cancelled"`. | **Full parity** (see Section 5 for `SIGINT`/`SIGTERM` caveat). |

---

## 4. Interactive / PTY / Server Modes (`--prompt-interactive`, `agy server`, `--settings`, `--hub`)

None of the remaining `agy 1.6.4` modes can run a single turn interactively and exit cleanly while returning structured `conversation_id`, final response text, and `denied_actions`:

1. **`--prompt-interactive` / `-i`** ([`cli/reference.md`](https://antigravity.google/docs/cli/reference.md)):
   - Designed to run an initial prompt inside the interactive Bubble Tea TUI and **stay open** for follow-up conversation.
   - Mutually exclusive with `--print` (empirically verified: exits **`2`** with `error: --print and --prompt-interactive are mutually exclusive`).
   - Has no single-turn auto-exit flag and no `--output-format json` / `stream-json` support.
   - Under non-TTY stdin (`agy --prompt-interactive "Reply OK" < /dev/null`), empirically verified to emit raw terminal capability queries (`\x1b[?2026$p ... \x1b]11;?`) and **hang indefinitely** waiting on terminal I/O.
2. **`agy server`** ([`cli/agent-view.md#shared-local-cli-server`](https://antigravity.google/docs/cli/agent-view.md)):
   - Persistent loopback daemon (`127.0.0.1`) storing internal discovery/lock files in `~/.gemini/antigravity-cli/daemon/cli-server.{json,lock,log}` so multiple `agy --server` / `agy agentview` terminals share live TUI state.
   - Has **no documented public wire protocol** or single-turn programmatic API; its internal protocol is version-checked exclusively for `agy` CLI TUI clients (`"incompatible protocol version"` errors on skew).
3. **`agy --hub`** ([`cli/hub.md`](https://antigravity.google/docs/cli/hub.md)):
   - Local browser Web UI server (default port `4400`); not a terminal or programmatic single-turn transport.
4. **`--settings` / `settings.json`** ([`schemas/v1/settings.json`](https://antigravity.google/schemas/v1/settings.json)):
   - Inspected every property in the official v1 settings schema. No setting enables interactive `ask_question` prompts in print mode (`-p`) or `stream-json`, and `agy acp` does not accept `--settings`.

---

## 5. Cross-Cutting Runtime Constraints

### 5.1 Timeouts (`--print-timeout` vs. User Wait Time)

| Transport | Timeout Mechanism | Observed Timeout Behavior | Does timer tick while waiting on user input? |
| --- | --- | --- | --- |
| **Print mode (`text` → `json`)** | `--print-timeout <dur>` (default `0s` = unlimited) | Exits **`3`**; `stdout`: `{"status":"ERROR","finished_reason":"print_timeout","error":"print timeout after 2s with the turn still in progress; the response is partial",...}`; `stderr`: `[agy] print timeout ...` + `AGY_ERROR: {"status":"DEADLINE_EXCEEDED","retryable":false,"reason":"print_timeout",...}`. | N/A (print mode auto-skips `ask_question`). |
| **Streaming JSON (`stream-json` → `stream-json`)** | `--print-timeout <dur>` (default `0s`) | Emits `result` with **`status: "SUCCESS"`** and `finished_reason: "print_timeout"`, writes the same `AGY_ERROR` to `stderr`, and exits **`0`** (so scripts that ignore `finished_reason` miss the timeout!). | N/A (`stream-json` auto-skips `ask_question`). |
| **ACP (`agy acp`)** | **No CLI timeout flag.** Root interactive turns and pending root `elicitation/create` requests are **unbounded** (empirically confirmed >60s wait without server timeout; `changelog.md` line 2405 confirms subagent elicitations enforce a subagent interaction timeout while leaving interactive root sessions unbounded). | **Client-owned timeout:** Hopper tracks active execution time in TypeScript, **pauses the countdown** whenever `elicitation/create` is waiting on the human, resumes it once the user submits/skips, and sends `session/cancel` if active execution time exceeds `timeoutSeconds`. | **No (pauseable by Hopper)** for root questions. *(Note: subagent-originated elicitations still have `agy`'s internal subagent interaction timeout.)* |

### 5.2 `SIGINT` / `SIGTERM` Cancellation

Empirically tested against `agy acp` while `elicitation/create` was open and waiting:

1. **ACP `session/cancel` notification (recommended first step)**:
   - Immediately transitions pending `ask_question` to `tool_call_update(status: "failed")` and resolves `session/prompt` with `{"stopReason":"cancelled","usage":{...}}`.
   - Also stops any active subagents and non-daemon background tasks (`changelog.md` line 3057).
   - Closing `stdin` afterward exits cleanly with `code: 0, signal: null`.
2. **Direct `SIGINT` or `SIGTERM` to `agy acp` (CRITICAL TRAP)**:
   - `agy acp` catches both `SIGINT` and `SIGTERM`, shuts down gracefully, **sends a final JSON-RPC response with `{"stopReason":"end_turn"}` (NOT `"cancelled"`)** on the in-flight `session/prompt` request, and **exits with `code: 0, signal: null`**!
   - **Implication for Hopper**: If Hopper receives `Ctrl+C` (`signal` / `forceKillSignal`), Hopper must:
     1. Treat any aborted `AbortSignal` as `kind: "interrupted"` **before** interpreting `stopReason: "end_turn"` / `exitCode: 0` (matching `agy-runner.ts`'s existing `isAgyProcessInterrupted` guard).
     2. Prefer sending ACP `session/cancel` (and waiting briefly for `stopReason: "cancelled"` before `stdin.end()` / `SIGTERM` / `SIGKILL` escalation) so `agy acp` tears down child subagents and persists clean conversation state.

### 5.3 Non-TTY / EOF `stdin` Behavior

- **Controlling TTY decoupling**: Because `agy acp` speaks JSON-RPC over piped `stdin`/`stdout` (never touching `/dev/tty` or raw terminal escape codes), Hopper has **100% ownership of the user's terminal** (`process.stdin` / `process.stdout` / OpenTUI / `@clack/prompts` or bunli prompts) while `agy acp` runs as a child process!
- **Closing `agy acp`'s `stdin` (EOF)**: Empirically verified while `elicitation/create` was pending — closing `proc.stdin.end()` causes `agy acp` to tear down cleanly and exit with `code: 0, signal: null` (no hang, no zombie wait). Note per `changelog.md` line 3308, `agy acp` flushes conversation state on EOF before exiting.
- **When Hopper itself has non-TTY / EOF `stdin`** (e.g. CI or unattended `hopper flow`):
  - Print mode silently auto-skips `ask_question` (`A1: User Skipped`).
  - `agy acp` gives Hopper **explicit policy control**: when `elicitation/create` arrives in a non-TTY / unattended run (or if `stdin` hits EOF mid-prompt), Hopper can choose the exact behavior decided in `#138` (e.g. fail the **Step** explicitly, or reply `{"action":"decline"}` to skip and record the skipped question in the **Run Store**).

---

## 6. Concrete Design Implications for Map `#138`

1. **Adopt `agy acp` as the interactive-capable prompt transport** (either for all prompt turns or for main prompt **Steps** / **Outcome Handlers** while keeping `isolated` summarization on existing `agy -p` print mode):
   - Spawning **one `agy acp` subprocess per prompt turn** (with `--dangerously-skip-permissions` only when `permissions === "dangerously-skip"`, using `session/new` on Turn 1 and `session/resume` on subsequent `shared` turns, then closing `stdin` after `session/prompt` resolves) gives clean per-step process isolation, supports mixed `permissions` across steps in `shared` **Conversation Mode**, and avoids dangling daemon state.
   - Keeping `runAgySummarizationTurn` on `agy -p --mode auto --disable-slash-commands --conversation <sessionId>` is empirically verified to work seamlessly against ACP-created `sessionId`s, sees the Q&A exchange, and guarantees summarization never blocks on a question.
2. **Design the ACP `elicitation/create` handler around the exact schema**:
   - Support single-select (`q{i}.oneOf`), multi-select (`q{i}.type === "array"` with `items.anyOf`), multi-question batches (`q1..qN`), and optional free-form write-in (`q{i}_other`), plus explicit Skip (`action: "decline"`) and Cancel (`session/cancel`).
   - Account for non-`ask_question` MCP elicitations (check `toolCallId` against `tool_call.name === "ask_question"`, or support generic ACP `mode: "form"` schemas; omit `elicitation.url` unless URL consent UI is explicitly in scope).
3. **Preserve `denied_actions` parity in ACP**:
   - Auto-reject every `session/request_permission` with the `reject_once` option, accumulate `{ action, display_name }` from `params.toolCall`, and classify non-empty rejections as `kind: "permission-denied"` just like `agy-runner.ts` does today.
4. **Address the `agy acp` slash-command caveat**:
   - Because `agy acp` ignores `--disable-slash-commands` and expands leading `/` (even after leading whitespace) on `session/prompt`, `#138` should decide how Hopper prevents unintended slash-command execution on `shared` Turn 2+ prompts in non-`plan` modes (whereas `permissions: "plan"` benefits from native `session/set_mode("plan")`).
5. **Pause step timeout during user Q&A**:
   - Because `agy acp` has no `--print-timeout` and leaves root elicitations unbounded, Hopper can pause `timeoutSeconds` while waiting on the human and enforce active-execution timeouts via `session/cancel` — directly solving the timeout-vs-human-think-time hazard.
