# Antigravity CLI (`agy acp`) Slash Commands & `/browser` Behavior

- **Ticket**: [#298 — Research agy acp slash commands and /browser behavior](https://github.com/robertsamarji/hopper/issues/298) (Parent map: [#295 — Wayfinder: agy slash commands & locally installed skills](https://github.com/robertsamarji/hopper/issues/295))
- **Builds on**:
  - [#139 — `docs/research/agy-interactive-questions.md`](https://github.com/robertsamarji/hopper/blob/research/agy-interactive-questions/docs/research/agy-interactive-questions.md)
  - [ADR-0006 — Per-turn `agy acp` prompt transport with inline raw-TTY Agent Questions](../adr/0006-agy-acp-prompt-transport.md)
- **Date**: 2026-12-30
- **Local binary verified**: `agy 1.6.5` (macOS), Google Chrome `159.0.8154.113`, Node.js `v24.16.0` (`npx` on `PATH`), account tier `Gemini Teams Standard`, fast probe model `gemini-helium-low` (from live `agy models`)
- **Primary sources**:
  - [Agent Client Protocol (`ide/extensions/acp.md`)](https://antigravity.google/docs/ide/extensions/acp.md)
  - [Slash commands overview (`slash-commands.md`)](https://antigravity.google/docs/slash-commands.md)
  - [CLI commands & settings reference (`cli/reference.md`)](https://antigravity.google/docs/cli/reference.md)
  - [Browser command `/browser` (`commands/browser.md`)](https://antigravity.google/docs/commands/browser.md)
  - [Browser use (`browser.md`)](https://antigravity.google/docs/browser.md)
  - [Agent permissions (`permissions.md`)](https://antigravity.google/docs/permissions.md)
  - [Terminal sandbox (`sandbox.md`)](https://antigravity.google/docs/sandbox.md)
  - [Choose an execution mode (`cli/modes.md`)](https://antigravity.google/docs/cli/modes.md)
  - [Headless mode (`cli/headless.md`)](https://antigravity.google/docs/cli/headless.md)
  - [Migrate from workflows to skills (`migration/workflows-to-skills.md`)](https://antigravity.google/docs/migration/workflows-to-skills.md)
  - [Plan (`/plan`)](https://antigravity.google/docs/plan.md), [Boost (`/boost`)](https://antigravity.google/docs/boost.md), [Goal (`/goal`)](https://antigravity.google/docs/commands/goal.md), [Compact (`/compact`)](https://antigravity.google/docs/commands/compact.md), [Side question (`/btw`)](https://antigravity.google/docs/commands/btw.md)
  - Local `agy 1.6.5` CLI help (`agy acp --help`), `agy models`, ACP server logs, and 40+ live JSON-RPC stdio probes against `agy 1.6.5 acp`
  - Hopper source files: `packages/core/src/agy-turn-transport.ts`, `packages/core/src/run-context.ts`, `.hopper/prompts/verify-shared.md`, `hopper.json`

---

## Executive Summary

Live JSON-RPC probing of `agy 1.6.5 acp` surfaced **five high-impact findings** that directly reshape Hopper's prompt assembly (#296), ADR-0006 slash-command guard, and `@hopper/web` browser verification design (#299):

| Finding | Empirical Result (`agy 1.6.5 acp`) | Architectural Consequence for Hopper |
| --- | --- | --- |
| **1. `agy acp` only scans the first non-empty text `ContentBlock` (`prompt[0]`) — and built-in commands expand anywhere inside it** | Built-in system commands (`/browser`, `/plan`, `/goal`, `/grill-me`, `/learn`, `/schedule`, `/teamwork`, `/boost`) expand on **any whitespace-bounded token anywhere inside `prompt[0]`**, NOT just offset 0. Skills only expand at leading position of `prompt[0]`. **Nothing in `prompt[1]` or later blocks is ever scanned for slash commands** (provided `prompt[0]` is non-empty, e.g. `" "` or `"/browser"`). | **Existing bug in `guardAcpPromptLeadingSlash`**: wrapping `<hopper-prompt>\n${promptText}\n</hopper-prompt>` in a single block **fails to guard built-in system commands** (`\n` is whitespace), and unbackticked `/browser` or `/plan` inside `<hopper-issue>` currently **silently expands**! Switching `session/prompt` to a two-block layout (`prompt[0]` = opted-in commands or `" "`, `prompt[1]` = `<hopper-issue>` + `<hopper-run-context>` + prompt body) fixes both safety and opt-in invocation cleanly. |
| **2. `/browser` injects a per-turn `<SUBAGENT>` instruction — and `TypeName: "browser"` is actually always registered** | `/browser` does **not** attach browser tools to the parent agent. It injects `<SUBAGENT>The user has explicitly added the \`browser\` subagent. You must use this subagent via the \`invoke_subagent\` tool to process their request.</SUBAGENT>` into `<ADDITIONAL_METADATA>` for that turn only. The `browser` subagent runs in an isolated context with **35 tools** (6 core + 29 `mcp_chrome_devtools_*`). Empirically, `invoke_subagent(TypeName: "browser")` **also succeeds without `/browser`**, across `session/resume`, and **from inside a `self` subagent** (`.hopper/prompts/verify-shared.md`). | In `shared` mode, `<SUBAGENT>` metadata does not persist across `session/resume` (it is per-turn). Inside a `self` subagent, `/browser` in `invoke_subagent.Prompt` does **not** expand and parent `/browser` does **not** propagate — yet the `self` subagent can still call `invoke_subagent(TypeName: "browser")` directly. |
| **3. Even `--dangerously-skip-permissions` STILL sends `session/request_permission` for `execute_url` — unless allowlisted in `settings.json`** | Under **all four** Hopper Permission Modes (`plan`, `accept-edits`, `auto`, AND `--dangerously-skip-permissions`), `mcp_chrome_devtools_new_page` emits `session/request_permission` for `execute_url("<host>:<port>")`. Hopper's current `reject_once` handler immediately fails the turn as `kind: "permission-denied"`. Adding `"execute_url(127.0.0.1)"` and `"execute_url(localhost)"` to `permissions.allow` in `~/.gemini/antigravity-cli/settings.json` **completely suppresses `session/request_permission`** for any ephemeral loopback port under `permissions: "auto"`. | ADR-0006's boundary (no interactive tool-permission approval UI) **can be preserved**, provided Preflight/docs require `execute_url(localhost)` / `execute_url(127.0.0.1)` in `agy` `settings.json` when `/browser` is configured. |
| **4. `auto` mode's OS sandbox blocks loopback `connect`, but auto-approves `BypassSandbox: true`** | Inside macOS `sandbox-exec` (`permissions: "auto"`, `BypassSandbox: false`), a local Bun server + `fetch("http://127.0.0.1:<port>")` fails with `EPERM` on `connect`. Retrying with `BypassSandbox: true` succeeds with **zero `session/request_permission` prompts**. | Starting a local `@hopper/web` dev server inside a `permissions: "auto"` turn works without switching the entire verification step to `dangerously-skip`, as long as the server runs unsandboxed. |
| **5. `agy` CLI `/browser` requires a pre-running local Chrome `v144+` with remote debugging — and fails "softly" (`stopReason: "end_turn"`)** | `agy` CLI never launches Chrome or headless Chromium; it attaches via `npx chrome-devtools-mcp` to the default Chrome profile's `DevToolsActivePort` (`chrome://inspect/#remote-debugging`), with a 60-second Chrome UI **Allow** dialog and a single active connection per Chrome instance. When Chrome isn't ready, the turn finishes with `stopReason: "end_turn"` (`ok: true` in Hopper's transport) and prose asking the user to enable remote debugging. | Unattended / headless CI runs cannot use `/browser` without a live local Chrome instance + remote debugging approval. Hopper Preflight and verification prompt rubrics must detect/gate this explicitly rather than letting missing Chrome pass silently as `ok: true`. |

---

## 1. Discovery (`session/new`, `session/resume`, and `available_commands_update`)

### 1.1 Wire Handshake & Payloads (`agy 1.6.5 acp`)

On `initialize` (`protocolVersion: 1`), `agy 1.6.5 acp` identifies as `Antigravity ACP Server` (`version: "1.6.5"`) and advertises `sessionCapabilities: { resume, close, load, list, additionalDirectories, fork }` plus `_meta.antigravity: { tier: true, systemPrompt: { append: true }, autoReview: true, turnUsage: true }`.

Both `session/new` and `session/resume` return `{ sessionId, models, modes, configOptions, _meta }` (where `modes.availableModes` lists `default`, `accept-edits`, `auto`, `plan`) and asynchronously push two `session/update` notifications:
1. `sessionUpdate: "available_commands_update"` carrying `availableCommands: Array<{ name: string; description: string }>` (no `input` hint property is populated on any command in `agy 1.6.5`).
2. `sessionUpdate: "usage_update"` carrying `{ used: 0, size: 1048576 }`.

`available_commands_update` is emitted again when session configuration changes (e.g., `session/set_model` / `session/set_mode`) and on `session/resume` (empirically verified: resuming Hopper's session re-emitted all 62 commands).

### 1.2 Exact Advertised Command Set

Probing a clean git fixture repository (`/tmp/hopper-acp-discovery-test`) with controlled customization files yielded **16 advertised commands**; probing the Hopper repository (`.agents/skills/` with 48 skills) yielded **62 advertised entries** (61 unique names):

| Source | Count (minimal repo) | Count (Hopper repo) | Exact Command Names |
| --- | --- | --- | --- |
| **Built-in system commands** | 9 | 9 | `goal`, `compact`, `schedule`, `browser`, `plan`, `grill-me`, `teamwork`, `learn`, `boost` |
| **Built-in bundled skills** (`~/.gemini/antigravity-cli/builtin/skills/`) | 4 | 4 | `agy-customizations`, `antigravity-guide`, `run-workflow`, `swarm` |
| **ACP-specific utility command** | 1 | 1 | `usage` (`"Show session token usage and account quota"`) |
| **Workspace skills** (`.agents/skills/<name>/SKILL.md`) | 2 of 3 | 48 | All discovered `SKILL.md` skills except those with `disable-slash-command: true` |
| **Legacy workflows** (`.agents/workflows/*.md`) | **0** | 0 | **Not discovered / not advertised** |
| **Gemini CLI commands** (`.gemini/commands/*.{md,toml}`) | **0** | 0 | **Not discovered / not advertised** |
| **Interactive TUI commands** (`/clear`, `/help`, `/model`, `/diff`, `/btw`, `/config`, `/resume`, `/rewind`, `/context`, `/permissions`, `/plugin`, `/agents`, `/tasks`, `/voice`, etc.) | **0** | 0 | **Not advertised in ACP** |

### 1.3 Skill Frontmatter, Legacy Paths, and Name-Collision Quirks

Empirical fixture tests against `agy 1.6.5 acp` confirmed four subtle discovery behaviors:

1. **`disable-slash-command: true` (`test-hidden-slash/SKILL.md`)**: Excluded from `available_commands_update`, and sending `/test-hidden-slash` does **not** expand the skill (the prompt arrives as literal text), while the skill remains visible in the model's `<skills>` catalog for autonomous model use — matching [`slash-commands.md`](https://antigravity.google/docs/slash-commands.md).
2. **`disable-model-invocation: true` (`test-no-model/SKILL.md`, `/wayfinder`)**: **Included** in `available_commands_update` (these are user-invoked slash commands).
3. **Legacy `.agents/workflows/*.md` and `.gemini/commands/*.{md,toml}`**: Neither advertised in `available_commands_update` nor expanded when sent as `/<name>` (`test-workflow` arrived as literal text). Per [`migration/workflows-to-skills.md`](https://antigravity.google/docs/migration/workflows-to-skills.md), legacy Markdown workflows are deprecated in favor of `SKILL.md`.
4. **Duplicate entries on built-in name collision (`grill-me` in Hopper)**: Because Hopper has `.agents/skills/grill-me/SKILL.md`, `available_commands_update` emitted **two** `{ name: "grill-me", ... }` objects in the same array — first the built-in (`"Interview me to align on a plan."`), later the workspace skill (`"A relentless interview to sharpen a plan or design."`). At runtime, sending `/grill-me` in the Hopper repo expanded the **built-in `<GRILL_ME>` system command**, not the workspace skill (matching `slash-commands.md`: *"Skills can't override built-in system commands"*). Any Hopper Preflight or discovery parser reading `availableCommands` must deduplicate by `name` with first-entry (built-in) precedence.

---

## 2. Invocation & Prompt Assembly (`session/prompt`)

### 2.1 Reverse-Engineered Parser Rules (`agy 1.6.5 acp`)

`session/prompt` accepts `prompt: ContentBlock[]` (e.g., `[{ type: "text", text: "..." }, ...]`). Live probes revealed a **strictly asymmetric, two-layer parser** that explains every observed result:

1. **First-non-empty-block rule**: `agy 1.6.5 acp` **only scans the first non-empty text `ContentBlock`** in `prompt` for slash commands:
   - If `prompt[0].text === ""` (empty string), `agy acp` skips it and scans `prompt[1]`.
   - If `prompt[0].text` is non-empty — **even a single space `" "`** — `prompt[1]` and all subsequent text blocks are **never scanned** for any slash command (neither built-in system commands nor skills), while still being delivered intact to the model as part of `<USER_REQUEST>`.
2. **Three distinct command classes inside that scanned block**:
   - **Class A — ACP-local / exact-prompt commands (`/usage`, `/compact`)**:
     - `/usage` is intercepted locally in `agy acp` (zero tokens, no model turn) **only** when the entire trimmed prompt across all blocks is `/usage` (leading whitespace/newlines like `"\n  /usage"` still trigger it; adding a second block disables local interception and falls through to the LLM as literal text).
     - `/compact` compacts a non-empty resumed conversation (`stopReason: "end_turn"`, empty text response); on an empty conversation it falls through to the LLM.
   - **Class B — Built-in system commands (`/browser`, `/plan`, `/goal`, `/grill-me`, `/learn`, `/schedule`, `/teamwork`, `/boost`)**:
     - Parsed as **whitespace-delimited tokens anywhere inside `prompt[0]`** — offset 0, line 2, or mid-sentence!
     - Adjacent non-whitespace characters suppress matching (e.g., backticked `` `/browser` `` or `<hopper-prompt>/browser` on the same line do **not** match).
     - Expansion injects `/<cmd> is a [Slash Command]: ...` inside `<ADDITIONAL_METADATA>` (e.g. `<SUBAGENT>`, `<PLAN>`, `<GRILL_ME>`, `<LEARN>`, `<TEAMWORK>`, or `/goal` / `/schedule` directives; `/boost` routes into its orchestrator prompt).
   - **Class C — Skill slash commands (`/<skill-name>`, including the 4 built-in skills `/swarm`, `/run-workflow`, `/agy-customizations`, `/antigravity-guide`)**:
     - Parsed **only at leading position** of `prompt[0]` (offset 0 after trimming leading whitespace, or chained immediately after another leading slash command such as `/browser /test-normal ...`).
     - Do **not** expand mid-sentence, on line 2 after non-command text, or inside `<hopper-prompt>\n/<skill>`.
     - Expansion injects `/<skill> is a [Slash Command]: <SKILL>The user requested you read and use the "<skill>" skill. The path to the skill file is: <abs-path>/SKILL.md</SKILL>` into `<ADDITIONAL_METADATA>`, prompting the agent to `read_file` that `SKILL.md`.

### 2.2 Complete Empirical Prompt-Assembly Matrix

Every row below was executed live against `agy 1.6.5 acp` (`gemini-helium-low`, `mode: "auto"`):

| # | `session/prompt` `prompt` Payload | Expanded? | Exact Observed Behavior |
| --- | --- | --- | --- |
| 1 | `[{ text: "/usage" }]` | **Yes (local)** | Returned session context + quota Markdown directly; `0` tokens used. |
| 2 | `[{ text: "\n  /usage" }]` | **Yes (local)** | Leading newline + spaces trimmed; ran locally (`0` tokens). |
| 3 | `[{ text: "/usage" }, { text: "<hopper-issue>Extra</hopper-issue>" }]` | **No** | Extra block broke exact-match `/usage`; fell through to model as text. |
| 4 | `[{ text: "<hopper-prompt>\n/usage\n</hopper-prompt>" }]` | **No** | Guard suppressed `/usage`; sent to model as text. |
| 5 | `[{ text: "/browser <task>" }]` | **Yes** | Injected `<SUBAGENT>` for `browser` in `<ADDITIONAL_METADATA>`. |
| 6 | `[{ text: "/browser\n\n<hopper-issue>...</hopper-issue>\n\n<task>" }]` | **Yes** | Injected `<SUBAGENT>` AND model received full `<hopper-issue>` + `<task>`. |
| 7 | `[{ text: "/browser <task>\n\n<hopper-issue>...</hopper-issue>" }]` | **Yes** | Injected `<SUBAGENT>` AND model received full `<hopper-issue>` + `<task>`. |
| 8 | `[{ text: "/browser" }, { text: "<hopper-issue>...</hopper-issue>\n<task>" }]` | **Yes** | Injected `<SUBAGENT>` from Block 0 AND model received Block 1 verbatim. |
| 9 | `[{ text: "<hopper-issue>...</hopper-issue>" }, { text: "/browser <task>" }]` | **No** | Block 0 was non-empty, so Block 1 was **not** scanned (`NONE`). |
| 10 | `[{ text: "<hopper-issue>...</hopper-issue>" }, { text: "\n/browser <task>" }]` | **No** | Even with leading `\n`, Block 1 was **not** scanned (`NONE`). |
| 11 | `[{ text: " " }, { text: "/browser <task>" }]` | **No** | Single-space Block 0 shielded Block 1 completely (`NONE`); model saw Block 1. |
| 12 | `[{ text: "" }, { text: "/browser <task>" }]` | **Yes** | Empty-string Block 0 was skipped; Block 1 **was** scanned and expanded `/browser`. |
| 13 | `[{ text: "/browser" }, { text: "Mentions /plan and /goal and /test-normal" }]` | **`/browser` only** | Block 0 expanded `/browser`; `/plan`, `/goal`, `/test-normal` in Block 1 did **not** expand! |
| 14 | `[{ text: "/browser /test-normal <task>" }]` | **Both** | Chained leading commands injected both `<SUBAGENT>` (`/browser`) and `<SKILL>` (`/test-normal`). |
| 15 | `[{ text: "<hopper-prompt>\n/browser <task>\n</hopper-prompt>" }]` | **YES (LEAK!)** | **`guardAcpPromptLeadingSlash` FAILED!** `\n` before `/browser` satisfied whitespace boundary; `<SUBAGENT>` was injected. |
| 16 | `[{ text: "<hopper-prompt>\n/plan <task>\n</hopper-prompt>" }]` | **YES (LEAK!)** | **`guardAcpPromptLeadingSlash` FAILED!** `<PLAN>` was injected. |
| 17 | `[{ text: "<hopper-prompt>/browser <task></hopper-prompt>" }]` | **No** | `>` immediately before `/` broke whitespace boundary (`NONE`). |
| 18 | `[{ text: "Please do not use /browser in this sentence." }]` | **YES (LEAK!)** | Mid-sentence `/browser` injected `<SUBAGENT>`! Same confirmed for mid-sentence `/plan`, `/goal`, `/grill-me`. |
| 19 | `[{ text: "<hopper-issue>\nWe should add /plan and /browser support.\n</hopper-issue>\n\n..." }]` | **YES (LEAK!)** | **Current Hopper single-block payload leaks**: unbackticked `/browser` inside `<hopper-issue>` expanded into `<SUBAGENT>`! |
| 20 | `[{ text: "Do not invoke `/browser`." }]` | **No** | Backticks immediately adjacent to `/browser` prevented matching (`NONE`). |
| 21 | `[{ text: "<hopper-prompt>\n/test-normal <task>\n</hopper-prompt>" }]` | **No** | Skills only parse at leading position; `<hopper-prompt>\n` blocked `/test-normal`. |
| 22 | `[{ text: "Hello world\n/test-normal <task>" }]` | **No** | Skills do not expand on line 2 or mid-sentence (`NONE`). |

### 2.3 Security Bug in Current `guardAcpPromptLeadingSlash` & Clean Fix

Hopper's current `packages/core/src/agy-turn-transport.ts` (`guardAcpPromptLeadingSlash`) sends a **single** text block and wraps leading-slash prompts in `<hopper-prompt>\n${promptText}\n</hopper-prompt>`. Rows 15, 16, 18, and 19 above prove two gaps in that guard:
1. Wrapping a leading `/browser` or `/plan` with `<hopper-prompt>\n...` **does not stop expansion**, because `\n` is a whitespace delimiter for built-in system commands.
2. Any unbackticked `/browser`, `/plan`, `/goal`, `/grill-me`, `/learn`, `/schedule`, `/teamwork`, or `/boost` appearing anywhere inside `<hopper-issue>`, `<hopper-run-context>`, or a prompt file in `prompt[0]` **silently expands** as a slash command!

**Recommended Two-Block Prompt Assembly (verified by Rows 8, 11, 13)**:
- **Default (no opted-in slash commands)**:
  ```json
  [
    { "type": "text", "text": " " },
    { "type": "text", "text": "<assembled Hopper payload: hopper-issue + hopper-run-context + prompt>" }
  ]
  ```
  (Alternatively, a short non-slash sentinel block such as `"<hopper-turn />"` if an explicit non-whitespace sentinel is preferred over `" "` — both guarantee Block 0 is non-empty and contains zero `/cmd` tokens.)
- **Opted-in slash commands (e.g., `["/browser"]` or `["/browser", "/my-skill"]`)**:
  ```json
  [
    { "type": "text", "text": "/browser" },
    { "type": "text", "text": "<assembled Hopper payload: hopper-issue + hopper-run-context + prompt>" }
  ]
  ```
  Row 13 proves this activates **only** the configured command(s) in `prompt[0]` while keeping `<hopper-issue>`, `<hopper-run-context>`, and the prompt file completely isolated from accidental slash-command expansion in `prompt[1]`.

---

## 3. `/browser` Execution Model, Session Lifecycle, and `self` Subagent Inheritance

### 3.1 What `/browser` Actually Does on the Wire

`/browser` does **not** dynamically attach browser tools to the parent agent. Instead:
1. `agy acp` injects the following exact text into `<ADDITIONAL_METADATA>` on that turn:
   ```text
   /browser is a [Slash Command]:
   <SUBAGENT>The user has explicitly added the `browser` subagent. You must use this subagent via the `invoke_subagent` tool to process their request.</SUBAGENT>
   ```
2. The parent agent's own `Available subagents:` system prompt still lists only `self`, `research`, and `image-generator`, and its own tool catalog remains unchanged.
3. The parent agent calls `invoke_subagent` with `{ TypeName: "browser", Role: "...", Prompt: "..." }`.
4. The `browser` subagent runs in an isolated context (Gemini Flash model by default per [`browser.md`](https://antigravity.google/docs/browser.md)) with **35 declared tools** (empirically enumerated in probe `5h`):
   - **6 core tools**: `read_file`, `send_message`, `call_mcp_tool`, `list_resources`, `read_resource`, `manage_task`
   - **29 Chrome DevTools MCP tools** (`mcp_chrome_devtools_*`): `click`, `close_page`, `drag`, `emulate`, `evaluate_script`, `fill`, `fill_form`, `get_console_message`, `get_network_request`, `handle_dialog`, `hover`, `lighthouse_audit`, `list_console_messages`, `list_network_requests`, `list_pages`, `navigate_page`, `new_page`, `performance_analyze_insight`, `performance_start_trace`, `performance_stop_trace`, `press_key`, `resize_page`, `select_page`, `take_heapsnapshot`, `take_screenshot`, `take_snapshot`, `type_text`, `upload_file`, `wait_for`.
5. **ACP `tool_call` visibility**: On the parent ACP stream, `invoke_subagent` emits standard `tool_call` / `tool_call_update` updates (`toolCallId: "call_<digits>"`). Child `browser` subagent tool calls (`mcp_chrome_devtools_*`) are **only mirrored** onto the parent ACP `session/update` stream (with `toolCallId: "<subagent-conversation-id>:call_<digits>"`) when they escalate to `session/request_permission` (verified by comparing probes `3c`/`4a` vs `9a`).

### 3.2 Hidden-but-Always-Registered `browser` Subagent

A surprising empirical finding (`5i`, `6d`): **`TypeName: "browser"` is always registered in the `agy 1.6.5` harness even on a fresh session where `/browser` was never invoked.** Calling `invoke_subagent({ TypeName: "browser", ... })` directly without `/browser` succeeds, spawns the exact same 35-tool `browser` subagent, and executes `mcp_chrome_devtools_new_page` identically. `/browser` is strictly a prompt-level activation/directive mechanism that informs the parent model of the hidden `browser` subagent and instructs it to delegate the request there.

### 3.3 `shared` Conversation Mode (`session/resume`) & `self` Subagent Lifecycle

| Scenario | `<SUBAGENT>` Metadata Present? | `invoke_subagent(TypeName: "browser")` Works? | Empirical Evidence |
| --- | --- | --- | --- |
| Turn 1 with `/browser` | **Yes** | **Yes** | `3b`, `5j-turn1` |
| Turn 2 (`session/resume`) **without** `/browser` | **No** (strictly per-turn; Turn 2 `<ADDITIONAL_METADATA>` has only local time) | **Yes** (still succeeds if prompted to call `invoke_subagent(TypeName: "browser")`) | `5j-turn2` |
| `self` subagent spawned from parent **without** `/browser`, with `Prompt` starting with `"/browser ..."` | **No** (`invoke_subagent.Prompt` is **not** slash-parsed) | **Yes** (child `browser` subagent spawned and replied `CHILD_BROWSER_OK`) | `5k` |
| `self` subagent spawned from parent **with** `/browser` (like `.hopper/prompts/verify-shared.md`) | **No** (parent `<SUBAGENT>` metadata does **not** propagate to `self` child) | **Yes** (child `browser` subagent spawned and replied `CHILD_BROWSER_FROM_PARENT_OK`) | `5l` |

**Implication for `.hopper/prompts/verify-shared.md` (#299)**:
- Placing `/browser` on the parent `verify` turn in `shared` mode will instruct the **parent** to call `invoke_subagent(TypeName: "browser")` (which may conflict with `verify-shared.md`'s instruction to delegate everything to a fresh `self` subagent!).
- Conversely, a fresh `self` subagent spawned by `verify-shared.md` **cannot** activate `/browser` via slash expansion in its prompt, **but CAN directly invoke `invoke_subagent(TypeName: "browser", ...)`** if `.hopper/prompts/verify.md` explicitly instructs it to do so — OR the parent turn can run a dedicated browser-verification step with `/browser` configured. Ticket #299 should explicitly choose between these two patterns (noting that direct `TypeName: "browser"` relies on an undocumented harness registration while `/browser` is the officially documented public interface).

---

## 4. Permissions, OS Terminal Sandbox, and Browser Runtime Requirements

### 4.1 Permission Mode Matrix (`plan`, `accept-edits`, `auto`, `dangerously-skip`)

All four Hopper Permission Modes were tested live against an ephemeral local HTTP server (`http://127.0.0.1:<port>/`) with no `execute_url` allow rule in `settings.json`:

| Hopper `permissions` | ACP Launch / Mode | `invoke_subagent("browser")` runs? | `session/request_permission` sent for `mcp_chrome_devtools_new_page`? | `_meta.antigravity.autoReview` on permission request | Result under Hopper's current `reject_once` |
| --- | --- | --- | --- | --- | --- |
| **`plan`** | `session/set_mode("plan")` | **Yes** | **Yes** (`execute_url("127.0.0.1:<port>")`) | *(absent)* | Fails: `kind: "permission-denied"` |
| **`accept-edits`** | `session/set_mode("accept-edits")` | **Yes** | **Yes** (`execute_url("127.0.0.1:<port>")`) | `{ decision: "escalated", mode: "accept-edits", trigger: { type: "default_fallback" } }` | Fails: `kind: "permission-denied"` |
| **`auto`** | `session/set_mode("auto")` | **Yes** | **Yes** (`execute_url("127.0.0.1:<port>")`) | `{ decision: "escalated", mode: "auto", trigger: { type: "default_fallback" } }` | Fails: `kind: "permission-denied"` |
| **`dangerously-skip`** | `agy acp --dangerously-skip-permissions` | **Yes** | **YES — STILL SENT!** (`execute_url("127.0.0.1:<port>")`) | *(absent)* | **Fails: `kind: "permission-denied"`!** |

#### Exact `session/request_permission` Wire Payload Observed

```json
{
  "sessionId": "3a0af034-7e0a-4525-a900-253c35d22d73",
  "toolCall": {
    "sessionUpdate": "tool_call",
    "toolCallId": "59f41d8e-e866-4966-8d1d-d52bcb001624:call_5980175220997278767",
    "name": "mcp_chrome_devtools_new_page",
    "args": {
      "toolSummary": "Open target local URL",
      "url": "http://127.0.0.1:62303/"
    },
    "status": "pending",
    "kind": "other",
    "title": "Run mcp_chrome_devtools_new_page",
    "rawInput": {
      "toolSummary": "Open target local URL",
      "url": "http://127.0.0.1:62303/"
    }
  },
  "options": [
    { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
    { "optionId": "deny", "name": "Deny", "kind": "reject_once" }
  ],
  "_meta": {
    "antigravity": {
      "autoReview": {
        "decision": "escalated",
        "mode": "auto",
        "trigger": { "type": "default_fallback" }
      }
    }
  }
}
```

When rejected with `reject_once`, `agy acp` emits `tool_call_update` (`status: "failed"`) with:
```text
permission check failed for execute_url "127.0.0.1:62303": user denied permission for execute_url(127.0.0.1:62303)
```
and immediately terminates the turn (`stopReason: "end_turn"`).

### 4.2 Unattended Resolution: `execute_url` Allowlist in `settings.json`

Per [`permissions.md`](https://antigravity.google/docs/permissions.md) and [`browser.md`](https://antigravity.google/docs/browser.md):
- `execute_url` is separate from `read_url` and defaults to **Ask**.
- Loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) are isolated per port when a port is specified, while bare `localhost` / `127.0.0.1` matches **all ports** on that loopback host.

**Empirically verified (`9a`, `9b` via isolated `--cli_dir_name` `settings.json`)**:
Adding the following to `~/.gemini/antigravity-cli/settings.json` completely eliminates `session/request_permission` for `mcp_chrome_devtools_new_page` on **any ephemeral port** under `permissions: "auto"` (zero permission requests observed for both `http://127.0.0.1:<ephemeral>/` and `http://localhost:<ephemeral>/`):

```json
{
  "permissions": {
    "allow": [
      "execute_url(localhost)",
      "execute_url(127.0.0.1)"
    ]
  }
}
```

*(Note: `evaluate_script` in Chrome DevTools MCP is additionally governed by Chrome JS execution policy — `Request Review` by default per [`commands/browser.md`](https://antigravity.google/docs/commands/browser.md). Navigation, accessibility snapshots, screenshots, clicks, form fills, console messages, and network requests do not require `evaluate_script`.)*

### 4.3 Localhost Server Inside `auto` Mode's OS Terminal Sandbox

Probe `6c` tested starting a temporary Bun HTTP server on `127.0.0.1:0` and fetching it from inside `agy acp` under `permissions: "auto"` (macOS `sandbox-exec` Seatbelt sandbox enabled, `permissionPolicy: "reject"`):
1. **Sandboxed (`BypassSandbox: false`)**: Failed with exit code `1` (`TypeError: EPERM` on `syscall: "connect"` to `http://127.0.0.1:<port>/`), consistent with [`sandbox.md`](https://antigravity.google/docs/sandbox.md) (*"Sandboxed commands run without network access by default"*).
2. **Unsandboxed (`BypassSandbox: true`)**: Succeeded (`LOCALHOST_BIND_OK hello`) and was **auto-approved by `auto` mode's evaluator with zero `session/request_permission` prompts**.

Therefore, a Hopper verification step running under `permissions: "auto"` can start a local `@hopper/web` server outside the sandbox (via `run_command` with `BypassSandbox: true`) so host Chrome (`/browser`) can reach `http://127.0.0.1:<port>` or `http://localhost:<port>` without requiring `permissions: "dangerously-skip"` for the whole step. (Note: Hopper's own `web-build` step still runs on the host shell via a `command` step before `verify`.)

### 4.4 Browser Runtime Prerequisites & Unattended Failure Modes

Per [`commands/browser.md`](https://antigravity.google/docs/commands/browser.md), [`browser.md`](https://antigravity.google/docs/browser.md), and live probes `4a`, `4b`, `9a`, `9b`:

| Prerequisite / Constraint | Behavior in `agy 1.6.5` CLI / ACP | Unattended / CI Impact |
| --- | --- | --- |
| **Backend engine** | `agy` CLI / `agy acp` **always** uses **Chrome DevTools MCP** (never the Antigravity App's zero-setup built-in browser). | No built-in headless browser fallback exists in `agy acp`. |
| **Node.js & `npx` on `PATH`** | `agy` spawns `chrome-devtools-mcp` via `npx`. | Must be on `PATH`; Preflight can check `npx` availability. |
| **Pre-running local Google Chrome `v144+`** | `agy` **never launches Chrome or headless Chromium**. It attaches to the default Chrome profile's `DevToolsActivePort` (macOS: `~/Library/Application Support/Google/Chrome/DevToolsActivePort`) on the **same local machine** (incompatible with SSH, Dev Containers, and headless CI without a local Chrome). | Fails if Chrome is closed or if `DevToolsActivePort` is missing/stale. |
| **Remote debugging enabled + 60s Chrome approval dialog** | Requires `chrome://inspect/#remote-debugging` → **Allow remote debugging for this browser instance**. On attach, Chrome shows a native OS/browser **Allow** dialog that times out after **60 seconds**. | **Hard blocker for truly headless/unattended runs** unless Chrome is already running and the user clicks **Allow** (or remote debugging is already authorized). |
| **Single connection & shared Chrome profile** | Shares the user's normal Chrome profile/cookies; docs specify **one active `/browser` session at a time** per Chrome instance. | Concurrent Hopper runs or parallel browser subagents on the same host will contend on the single Chrome debugging connection. |
| **Organization / Enterprise admin gate** | Off by default on Google Cloud–managed Gemini Enterprise (`Browser access`); on by default in Gemini Admin Console (Workspace PAYG / Gemini Team Standard). | Fails with a permission error even with no local deny rules if disabled by org admin. |
| **Silent soft-failure on missing Chrome (`stopReason: "end_turn"`)** | When Chrome is unavailable, `mcp_chrome_devtools_new_page` returns `Could not connect to Chrome... Could not find DevToolsActivePort...`, the `browser` subagent reports the error to the parent, and the parent ends cleanly with `stopReason: "end_turn"` and troubleshooting prose. | **Hopper's `agy-turn-transport.ts` classifies this as `ok: true`!** Without Preflight checks and/or strict prompt verification verdicts (requiring actual browser evidence rather than accepting inability to connect), a skipped browser check could look like a passing turn. |

---

## 5. Categorization of All Advertised ACP Slash Commands (and Unadvertised TUI Commands)

### 5.1 Advertised in `agy 1.6.5 acp` (`available_commands_update`)

| Command | Source | Observed ACP Mechanism (`agy 1.6.5`) | Hopper Run Usability |
| --- | --- | --- | --- |
| **`/browser`** | Built-in system | Injects `<SUBAGENT>` for hidden `browser` subagent (`mcp_chrome_devtools_*`). | **Primary execution/capability command** (anchor use case for #295, subject to Chrome + `execute_url` prerequisites). |
| **`/boost`** | Built-in system | Activates multi-agent deep reasoning orchestrator (paid plans). | **Execution/capability command** (non-interactive; high quota/time cost, requires paid plan). |
| **`/run-workflow`** | Built-in skill | Injects `<SKILL>` for `builtin/skills/run-workflow/SKILL.md` (`run_workflow` Python orchestration). | **Execution/capability command** (usable inside a Hopper Run; note agent already sees it in `<skills>`). |
| **`/<workspace-skill>`** (e.g. `/tdd`, `/code-review`) | Workspace / global / plugin `SKILL.md` | Injects `<SKILL>` pointing to exact `SKILL.md` path (leading position only). | **Execution/capability command** (forces deterministic skill loading on turn start; overlaps with #297/#300 skill invocation design). |
| **`/agy-customizations`**, **`/antigravity-guide`** | Built-in skill | Injects `<SKILL>` for respective built-in reference `SKILL.md`. | **Reference skill command** (non-interactive, niche for Hopper Runs). |
| **`/plan`** | Built-in system | Injects `<PLAN>` instructions (asks to create Implementation Plan artifact with `request_feedback: true` and wait for user approval before edits). | **Redundant / semi-interactive** — Hopper already exposes native `permissions: "plan"` (`session/set_mode("plan")`); `/plan` in an unattended Run may stall asking for approval or avoid code edits. |
| **`/grill-me`** | Built-in system (shadows `.agents/skills/grill-me`) | Injects `<GRILL_ME>` interview instructions calling `ask_question` across rounds. | **Interactive (attended-only)** — works over Hopper's ACP `ask_question` elicitation in attended runs, fails with `unattended-agent-question` in unattended runs. |
| **`/goal`** | Built-in system | Injects goal-mode continuation hook (`<!-- GOAL_COMPLETE -->`). | **Out of scope / meta** (explicitly excluded by #295; conflicts with Hopper's single-turn step model and timeouts). |
| **`/compact`** | Built-in system | Compacts non-empty conversation context (`stopReason: "end_turn"`, empty response text); falls through on empty conversation. | **Out of scope / meta** (explicitly excluded by #295; empty response also interacts poorly with prompt steps expecting text output). |
| **`/schedule`** | Built-in system | Injects directive to call `schedule` tool (timers/cron). | **Out of scope / interactive** (explicitly excluded by #295; per-turn `agy acp` subprocess exits on `end_turn`, killing any scheduled wakeup). |
| **`/swarm`** | Built-in skill | Injects `<SKILL>` for `native_swarm/SKILL.md` (multi-agent board). | **Out of scope / meta** (explicitly excluded by #295). |
| **`/teamwork`** | Built-in system | Injects `<TEAMWORK>` directive to call hidden `teamwork` subagent (`~/teamwork_projects/...`, scoping interview, paid plans). | **Out of scope / interactive** (explicitly excluded by #295). |
| **`/learn`** | Built-in system | Injects `<LEARN>` instructions to interactively propose persistent global/workspace rules or skills. | **Interactive / meta** (asks user to iterate and mutates rules/skills outside issue scope). |
| **`/usage`** | ACP-specific utility | Locally intercepted only when entire trimmed prompt is `/usage`; returns Markdown quota report (0 tokens). | **Utility / diagnostic only** (not a task-execution prompt modifier; cannot be combined with `<hopper-issue>` or prompt text). |

### 5.2 Unadvertised CLI / TUI Commands

All remaining CLI commands listed in [`cli/reference.md`](https://antigravity.google/docs/cli/reference.md) — including `/clear`, `/new`, `/config`, `/diff`, `/effort`, `/exit`, `/fork`, `/help`, `/mcp`, `/model`, `/permissions`, `/plugin`, `/resume`, `/rewind`, `/add-dir`, `/agents`, `/artifact`, `/detach`, `/hooks`, `/open`, `/skills`, `/tasks`, `/btw`, `/voice`, `/changelog`, `/context`, `/copy`, `/credits`, `/feedback`, `/keybindings`, `/logout`, `/rename`, `/statusline`, `/theme`, `/thinking`, `/title` — are **not advertised** in `available_commands_update`. Empirical probes of `/clear` and `/btw` confirmed `agy acp` passes them verbatim to the LLM as ordinary text with zero interception or metadata injection.

---

## 6. Design Implications & Newly Surfaced Fog for Downstream Tickets

1. **For #296 (Slash-command config, prompt assembly, and Preflight validation)** & **ADR-0006 amendment**:
   - **Must fix existing `guardAcpPromptLeadingSlash` leak**: Single-block `<hopper-prompt>\n...\n</hopper-prompt>` does **not** block built-in system commands (`/browser`, `/plan`, `/goal`, `/grill-me`, `/learn`, `/schedule`, `/teamwork`, `/boost`), and unbackticked mentions inside `<hopper-issue>` currently expand silently! Moving `session/prompt` to a **two-block `ContentBlock[]` assembly** (`prompt[0]` = opted-in slash command(s) or non-empty sentinel `" "` / `"<hopper-turn />"`, `prompt[1]` = assembled `<hopper-issue>` + `<hopper-run-context>` + prompt body) simultaneously closes this leak and supports clean opt-in slash commands.
   - **Preflight validation for `/browser`**: Cannot rely solely on `available_commands_update` (which advertises `/browser` even when Chrome/npx/`execute_url` aren't configured!). Effective Preflight for `/browser` needs to decide whether to check: (a) `npx` on `PATH`, (b) `execute_url(localhost)` / `execute_url(127.0.0.1)` in `~/.gemini/antigravity-cli/settings.json` (since even `--dangerously-skip-permissions` fails without it!), and (c) Chrome remote debugging readiness (`DevToolsActivePort` / live port check) vs warning-only for CI.
   - **Deduplicating `available_commands_update`**: If Preflight validates configured slash commands against `available_commands_update`, handle duplicate entries (e.g., `grill-me`) where built-in commands shadow same-named workspace skills.
2. **For #299 (Conditional `/browser` verification for `@hopper/web` in `hopper.json` & `.hopper/prompts/verify*.md`)**:
   - **`verify-shared.md` subagent architecture choice**: Because `verify-shared.md` delegates to a fresh `self` subagent, and `/browser` does not propagate to `self` subagents (nor expand inside `invoke_subagent.Prompt`), #299 must decide between: (a) adding a dedicated conditional browser-verification prompt step (or running `/browser` on the parent turn directly), vs (b) instructing the `self` subagent to call `invoke_subagent(TypeName: "browser")` directly (which works empirically in `agy 1.6.5` without `/browser`, though undocumented).
   - **Local server + `auto` mode**: Works under `permissions: "auto"` (no need to drop `verify` to `dangerously-skip`) because `auto` auto-approves `BypassSandbox: true` for starting a local loopback server, provided `execute_url(localhost)` / `execute_url(127.0.0.1)` is in `settings.json`.
   - **Unattended Chrome UX hazard (newly surfaced fog)**: Even with `execute_url` allowlisted and Chrome running with remote debugging enabled, Chrome's 60-second **Allow remote debugging** prompt and single-connection limit mean `/browser` is **local-attended-workstation friendly, not headless-CI friendly**. #299 needs a clear policy for when Chrome isn't running/approved (fail hard vs graceful skip vs attended-only opt-in).
