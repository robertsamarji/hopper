# Antigravity CLI (`agy`) Print-Mode Sub-Agent Support, Permissions & Sandbox Constraints

- **Ticket**: [#117 — Research agy print-mode sub-agent support, permissions, and sandbox constraints](https://github.com/robertsamarji/hopper/issues/117) (Parent map: [#116](https://github.com/robertsamarji/hopper/issues/116))
- **Builds on**: [#29 — `docs/research/agy-prompt-models-compaction.md`](https://github.com/robertsamarji/hopper/blob/research/agy-prompt-models-compaction/docs/research/agy-prompt-models-compaction.md) (headless invocation, model slugs, exit codes, compaction)
- **Date**: 2026-12-26
- **Local binary verified**: `agy 1.6.4` (macOS, Seatbelt `sandbox-exec`), fast probe model `gemini-4-hydrogen-low` (from `agy models`)
- **Primary sources**:
  - [Custom Subagents (`subagents.md`)](https://antigravity.google/docs/subagents.md)
  - [Headless Mode (`cli/headless.md`)](https://antigravity.google/docs/cli/headless.md)
  - [Choose an Execution Mode (`cli/modes.md`)](https://antigravity.google/docs/cli/modes.md)
  - [Agent Permissions (`permissions.md`)](https://antigravity.google/docs/permissions.md)
  - [Terminal Sandbox (`sandbox.md`)](https://antigravity.google/docs/sandbox.md)
  - [Plan (`/plan`) (`plan.md`)](https://antigravity.google/docs/plan.md)
  - [Managing Conversations (`cli/conversations.md`)](https://antigravity.google/docs/cli/conversations.md)
  - [Compact Command (`/compact`) (`commands/compact.md`)](https://antigravity.google/docs/commands/compact.md)
  - [Permissions & Unattended Runs (`learn/permissions-and-unattended-runs.md`)](https://antigravity.google/docs/learn/permissions-and-unattended-runs.md)
  - [CLI Reference (`cli/reference.md`)](https://antigravity.google/docs/cli/reference.md)
  - Hopper source files: `packages/core/src/agy-runner.ts`, `packages/core/src/pipeline-runner.ts`, `packages/core/src/starter-config/builder.ts`, `packages/core/src/starter-config/prompts/{review-standards,review-spec,verify}.md`
  - Direct strictly read-only live `agy 1.6.4` probes using Hopper's exact `buildAgyPromptArgs` flags (`--input-format text --output-format json --disable-slash-commands --model gemini-4-hydrogen-low --print-timeout <N>s ...`) with isolated `--settings` to eliminate machine-local `settings.json` skew.

---

## Executive Summary

**Go / No-Go Verdict for Hopper `#116`**: **GO** — prompt-level `agy` sub-agents work cleanly inside Hopper's existing non-interactive print mode (`version: 1` **Hopper Config** schema and `pipeline-runner.ts` need **no** engine changes to support `implement-and-ship-shared`). However, live testing uncovered **four critical operational constraints** that directly shape how `implement-and-ship-shared` must be designed:

1. **Q1 — Sub-agent tools in print mode**: **Available across all 4 Hopper permission modes.** Even with `--input-format text --output-format json --disable-slash-commands`, `agy` exposes the full 59-tool set in `init.tools` — including `invoke_subagent`, `define_subagent`, `manage_subagents`, `send_message`, `run_workflow`, and `browser_subagent` — and supports built-in `research` and `self` sub-agents. `--disable-slash-commands` only disables slash-command / skill expansion (such as `/plan` and `/compact`), not sub-agent tools.
2. **Q2 — Permission modes & a major `--mode plan` trap**:
   - Passing `--mode plan` together with `--disable-slash-commands` (what `buildAgyPromptArgs` always emits for `permissions: "plan"`) prints `warning: --mode plan has no effect while slash command expansion is disabled.` to `stderr` and falls back to `default` (`request-review`). Even without `--disable-slash-commands`, `--mode plan` leaves shell commands at `request-review`.
   - Under stock `agy` settings (`toolPermission: "request-review"`, `enableTerminalSandbox: false`), both `--mode plan` and `--mode accept-edits` allow `invoke_subagent`, **but the moment a sub-agent runs any shell command (`git status`, etc.), headless mode auto-denies `Bash` (`"denied_actions":[{"action":"command","display_name":"Bash"}]`) and immediately terminates the parent print turn early with `exit 0` and `status: "SUCCESS"`**, returning only `"I have launched the subagent and am waiting..."`.
   - **`--mode auto` is the right mode for sub-agent review steps**: it self-enables the OS terminal sandbox regardless of user `settings.json` defaults, allows sandboxed `git` / `bun test` commands in both `research` and `self`, and keeps `research` sub-agents OS-enforced read-only (`test -w .` -> `READONLY`) with zero network access.
   - `--dangerously-skip-permissions` sets `permission_mode: "always-proceed"` and **disables the terminal sandbox globally — even inside `research` sub-agents** (`test -w .` -> `WRITABLE`, `curl`/`gh` succeed).
3. **Q3 — Parallel fan-out in one `--output-format json` turn**: **Works natively without exiting early.** A single print invocation spawned two `research` sub-agents concurrently, waited for both reactive wakeup messages, synthesized their results, and exited `0` with `status: "SUCCESS"`, `num_turns: 1`, and `duration_seconds: 9.85` (or `7.28` in `stream-json`). **Gotcha**: `--output-format json` concatenates intermediate `"Waiting for sub-agents..."` lines from earlier `agent_response` steps into the final `response` string.
4. **Q4 — `research` vs `self` sandbox & tool boundaries**:
   - **`research` (under `--mode auto`)**: 9 strictly read-only tools (no `write_file`/`edit_file`, **no `BypassSandbox` parameter** on `run_command`), workspace mounted **read-only** (`test -w .` -> `READONLY`), `/tmp` writable, **no outbound network** (`curl` exit `6`), and **no `gh` access** (`gh issue view` exit `1`: `~/.config/gh/config.yml: operation not permitted`). In a normal `.git/` repository, `git status --short` and `git diff --stat main` **succeed (`exit 0`)**. **Git worktree caveat**: inside a git worktree whose `.git` pointer references an external `.git/worktrees/...` path, sandboxed `git` fails with `exit 128` because the main `.git` directory is outside the sandbox mount.
   - **`self` (under `--mode auto`)**: All 16 parent tools (including `write_file`, `edit_file`, `run_command` **with `BypassSandbox`**, `invoke_subagent`). Can run sandboxed `git status` (`exit 0`) and `bun test` (`exit 0`), edit files, and run safe read-only unsandboxed commands like `gh issue view 117 --json number` (`exit 0` via `BypassSandbox: true`, auto-approved by `auto` mode's safety evaluator).
   - **Implication**: For `review-spec` (and `verify`), the parent **must** inline `<hopper-issue>` and `<hopper-parent-issue>` (fetching `Part of #<n>` via `gh issue view` itself if needed) into the sub-agent prompt. `verify` (which fixes reproducible defects) **cannot** use `research` and must use `self` if delegated.
5. **Q5 — `--conversation <id>` across `shared` Pipeline turns**: **Fully compatible with sub-agents and per-turn `--mode` switching.** Verified across a 4-turn sequence (`auto` -> `auto` + `research` sub-agent -> `plan` -> `auto`): parent retains conversation memory across turns, sub-agents always start with a clean slate (no access to parent history), switching `--mode` takes effect immediately on each resumed turn, and `manage_subagents(Action="list")` retains historical sub-agent entries (`state: "unspecified"`). **Telemetry caveat**: `num_turns`, `usage`, and `duration_seconds` on resumed `--conversation <id>` turns are **cumulative** over the conversation lifetime (`duration_seconds` includes wall-clock idle time between invocations). Automatic context compaction remains active even with `--disable-slash-commands`, and offloading reviews/verification to sub-agents keeps large diffs and logs out of the shared conversation window.

---

## Baseline: Exact Hopper `agy` Invocation Contract

From `packages/core/src/agy-runner.ts` (`PERMISSIONS_FLAGS` lines 131–136 and `buildAgyPromptArgs` lines 142–164), Hopper invokes `agy` via piped `stdin` with:

```text
agy --input-format text --output-format json --disable-slash-commands \
    --model <model> --print-timeout <N>s \
    [--mode plan | --mode accept-edits | --mode auto | --dangerously-skip-permissions] \
    [--conversation <id>]
```

In `packages/core/src/pipeline-runner.ts` (`runPipelinePromptTurn`, lines 704–752):
- In `conversation: "shared"` mode, Turn 1 omits `--conversation` and prepends `<hopper-issue>` / `<hopper-parent-issue>` (`includePreamble = true`).
- Subsequent turns pass `--conversation <sharedConversationId>` and omit the issue preamble (`includePreamble = false`), sending only undelivered **Run Context** entries plus the step's prompt text.

To prevent machine-local `~/.gemini/antigravity-cli/settings.json` allow-rules from masking stock `agy` behavior, all capability probes below (unless explicitly noted) passed `--settings clean_settings.json` matching the documented CLI defaults in [CLI Reference](https://antigravity.google/docs/cli/reference.md):

```json
{"toolPermission":"request-review","permissions":{"allow":[],"ask":[],"deny":[]}}
```

---

## 1. Q1: Print-Mode Sub-Agent Tool Availability

**Answer**: **Yes.** Sub-agent orchestration tools and built-in sub-agent types (`research`, `self`) are unconditionally exposed in non-interactive print mode with `--input-format text --output-format json --disable-slash-commands`.

### Primary Evidence

1. **Tool inventory via `--output-format stream-json` `init` event (`agy 1.6.4`)**:
   Running:
   ```bash
   printf 'Reply with exactly OK. Do not call any tools.\n' | \
     agy --input-format text --output-format stream-json --disable-slash-commands \
     --model gemini-4-hydrogen-low --print-timeout 60s \
     --settings clean_settings.json <permission-flag>
   ```
   produced **exit `0`** across all 4 Hopper permission flag variants (`--mode plan`, `--mode accept-edits`, `--mode auto`, `--dangerously-skip-permissions`), and emitted the **exact same 59 tools** in `init.tools` in every mode, including:
   - `invoke_subagent`
   - `define_subagent`
   - `manage_subagents`
   - `send_message`
   - `run_workflow`
   - `browser_subagent`

   Observed `init.permission_mode` values:
   - `--mode plan`: `"permission_mode": "request-review"` (plus `stderr`: `warning: --mode plan has no effect while slash command expansion is disabled.`)
   - `--mode accept-edits`: `"permission_mode": "request-review"`
   - `--mode auto`: `"permission_mode": "request-review"` (with `auto` mode's terminal sandbox active; `input_tokens: 19177` vs `18441`, reflecting the injected `<terminal_sandbox>` system instructions)
   - `--dangerously-skip-permissions`: `"permission_mode": "always-proceed"`

2. **Effect of `--disable-slash-commands`**:
   - Per [CLI Reference](https://antigravity.google/docs/cli/reference.md) and [Compact Command](https://antigravity.google/docs/commands/compact.md), `--disable-slash-commands` only sends prompts starting with `/` verbatim rather than expanding slash commands or skills (disabling `/plan`, `/compact`, `/swarm`, etc.).
   - It does **not** remove `invoke_subagent` or disable built-in sub-agent types (`research`, `self`), both of which executed end-to-end with `--disable-slash-commands` in Sections 2–5 below.
   - Note: `agy agents` returned empty stdout (`exit 0`), confirming `agy agents` lists *custom* workspace/global `.md` agents ([CLI Reference](https://antigravity.google/docs/cli/reference.md)), whereas `research` and `self` are built-in sub-agents always registered for `invoke_subagent` ([Custom Subagents](https://antigravity.google/docs/subagents.md)).

---

## 2. Q2: Permission Modes and Sub-Agent Inheritance

**Answer**: The parent can call `invoke_subagent` in all four modes, and sub-agents inherit the parent's permission/sandbox policy ([Custom Subagents](https://antigravity.google/docs/subagents.md), [Choose an Execution Mode](https://antigravity.google/docs/cli/modes.md)). However, **only `--mode auto` and `--dangerously-skip-permissions` allow sub-agents to run shell commands (`git`, `bun`, etc.) out of the box in headless print mode.**

### Critical Finding 1: `--mode plan` + `--disable-slash-commands` Is a No-Op That Falls Back to `request-review`

- Per [Choose an Execution Mode](https://antigravity.google/docs/cli/modes.md), `plan` mode works by **prepending the `/plan` instruction prefix** to the prompt.
- Because Hopper's `buildAgyPromptArgs` always passes `--disable-slash-commands`, every `--mode plan` invocation emits on `stderr`:
  ```text
  warning: --mode plan has no effect while slash command expansion is disabled.
  ```
- Furthermore, **even without `--disable-slash-commands`**, `--mode plan` does not grant shell command execution permission. Verified on `agy 1.6.4` running `git status --short` in `/Users/robertsamarji/Developer/hopper` under stock settings:
  - With `--disable-slash-commands --mode plan`: `exit 0`, `status: "SUCCESS"`, `response: ""`, `denied_actions: [{"action":"command","display_name":"Bash"}]`, `stderr`:
    ```text
    warning: --mode plan has no effect while slash command expansion is disabled.
    agy: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied. Add an allow-rule under permissions.allow in settings.json (e.g. command(<target>)). Alternatively, re-run with --dangerously-skip-permissions to auto-approve all tools.
    ```
  - Without `--disable-slash-commands` (`--mode plan` alone): identical `exit 0`, `status: "SUCCESS"`, `response: ""`, `denied_actions: [{"action":"command","display_name":"Bash"}]` (without the slash-command warning).
- Only when the user has manually configured `{"enableTerminalSandbox": true, "toolPermission": "proceed-in-sandbox"}` (or explicit `command(...)` allow rules) in `~/.gemini/antigravity-cli/settings.json` did `--mode plan` allow sandboxed `git status` / `git diff` inside a `research` sub-agent (verified: `exit 0`, `git status --short` exit `0`, `git diff --stat main` exit `0`, `gh issue view` exit `1`, while still printing the `--mode plan has no effect` warning).

### Critical Finding 2: Soft-Denied Sub-Agent Commands Abort the Parent Print Turn Early With `status: "SUCCESS"`

Under stock `settings.json` (`toolPermission: "request-review"`, `enableTerminalSandbox: false`), when the parent runs with `--mode plan` or `--mode accept-edits`:
1. `invoke_subagent` succeeds and spawns the child (`research` or `self`).
2. When the sub-agent only uses `read_file` (no shell commands), the parent turn completes normally (verified under `--mode plan` + `research` reading `package.json`: `exit 0`, `status: "SUCCESS"`, `response: "...NAME=hopper\n"`, `duration_seconds: 10.47`).
3. **As soon as the sub-agent attempts `run_command`** (e.g., `git status --short`), permission bubbles up to the headless CLI ([Custom Subagents](https://antigravity.google/docs/subagents.md)), headless mode auto-denies `Bash`, cancels sibling tool calls in the sub-agent (verified in sub-agent transcript `b693f608-8467-4ed5-91b4-fb3c5ea16673`: `step_index 2` `CANCELED`, `step_index 3` `ERROR: permission check failed... user denied permission to run command`), **and immediately exits the parent print turn with `exit 0` and `status: "SUCCESS"` before the sub-agent ever sends a reply**:
   ```json
   {
     "conversation_id": "4fa435d4-8d13-405f-94ff-43744cbfde6d",
     "status": "SUCCESS",
     "response": "I have launched the `research` subagent (`Capability Tester`) and am waiting for its findings.\n",
     "duration_seconds": 6.2102640000000005,
     "num_turns": 1,
     "denied_actions": [{"action": "command", "display_name": "Bash"}]
   }
   ```
   Identical early termination with `denied_actions: [{"action":"command","display_name":"Bash"}]` was observed across:
   - `--mode plan` + `research` (`4fa435d4`, `6.21s`)
   - `--mode plan` + `self` (`bb0d199f`, `6.65s`)
   - `--mode accept-edits` + `research` (`46ca10ea`, `6.08s`)
   - `--mode accept-edits` + `self` (`a565558c`, `6.70s`)

   **Silent-failure hazard in Hopper**: `AgyJsonOutputSchema` in `packages/core/src/agy-runner.ts` (lines 31–39) does not parse `denied_actions`, and `evaluateParsedAgyOutput` (lines 356–360) treats `exitCode === 0 && output.status === "SUCCESS" && output.finished_reason === undefined` as a successful step!

### Observed 4-Mode × 2-Sub-Agent Matrix (`agy 1.6.4`, normal git repo, clean stock settings)

| Parent Flag | `invoke_subagent` Allowed? | `research` (`read_file` only) | `research` (`git status` / `git diff`) | `research` (`gh issue view` / `curl`) | `research` (`test -w .`) | `self` (`git status` / `bun test`) | `self` (`gh issue view`) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `--mode plan` *(stock settings)* | Yes | **OK** (`exit 0`) | **Soft-denied** (`Bash`), parent aborts early (`exit 0`, `denied_actions`) | **Soft-denied** | N/A (aborted) | **Soft-denied** (`Bash`), parent aborts early | **Soft-denied** |
| `--mode plan` *(with user `proceed-in-sandbox` + sandbox enabled)* | Yes | **OK** | **OK** (`exit 0`) | **Blocked by sandbox** (`gh` exit `1`) | `READONLY` | Sandboxed OK | Soft-denied outside sandbox |
| `--mode accept-edits` *(stock settings)* | Yes | **OK** | **Soft-denied** (`Bash`), parent aborts early (`exit 0`, `denied_actions`) | **Soft-denied** | N/A (aborted) | **Soft-denied** (`Bash`), parent aborts early | **Soft-denied** |
| `--mode auto` *(stock settings)* | Yes | **OK** | **OK** (`exit 0`) | **Blocked by sandbox** (`gh` exit `1`, `curl` exit `6`; no `BypassSandbox` param) | **`READONLY`** (OS-enforced!) | **OK** (`git status` exit `0`, `bun test` exit `0`, sandboxed) | **OK** (`exit 0` via `BypassSandbox: true`, auto-approved) |
| `--dangerously-skip-permissions` | Yes | **OK** | **OK** (`exit 0`) | **OK** (`gh` exit `0`, `curl` exit `0` — **sandbox disabled!**) | **`WRITABLE`** (sandbox off; still no `write_file`/`edit_file` tools) | **OK** (`exit 0`, unsandboxed) | **OK** (`exit 0`, first attempt, unsandboxed) |

> **Account / platform availability note for `--mode auto`** ([Choose an Execution Mode](https://antigravity.google/docs/cli/modes.md), [Agent Permissions](https://antigravity.google/docs/permissions.md)): `auto` mode requires the OS terminal sandbox (macOS `sandbox-exec`, Linux unprivileged user namespaces, or Windows 11 24H2 Aug 2026+) and a personal Google account or Google Cloud pay-as-you-go project; it is not currently available on organization-managed Google Workspace or Gemini Enterprise accounts. When unavailable in headless mode, `--mode auto` prints a warning and falls back to `default` (`request-review`).

---

## 3. Q3: Parallel Sub-Agents Inside a Single `--output-format json` Turn

**Answer**: **Yes.** A single `--output-format json` print turn can spawn two sub-agents in parallel, stay alive while both execute concurrently, wake up when both send their replies, and emit their aggregated output without exiting early.

### Live Verification (`agy 1.6.4`, exact Hopper flags, `--mode auto`)

Prompt piped via `stdin`:
> Spawn TWO `research` sub-agents in parallel right now using `invoke_subagent` (`TypeName: "research"`, `Workspace: "inherit"`):
> 1. Role `"Root Package Reader"`: read `package.json` and send back its `"name"` field.
> 2. Role `"Core Package Reader"`: read `packages/core/package.json` and send back its `"name"` field.
> Do NOT read those files yourself. Wait for both sub-agents to finish and reply, then output ONLY one line: `RESULT: <root-name> | <core-name>`.

#### Observed `--output-format json` Output (`exit 0`, empty `stderr`)

```json
{
  "conversation_id": "793e4436-152c-463b-862a-23b0675bf85b",
  "status": "SUCCESS",
  "response": "I have spawned both research sub-agents and am waiting for their replies.\nWaiting for the Root Package Reader sub-agent to reply.\nRESULT: hopper | @hopper/core\n",
  "duration_seconds": 9.853772,
  "num_turns": 1,
  "usage": {
    "input_tokens": 26849,
    "output_tokens": 444,
    "thinking_tokens": 290,
    "cache_read_tokens": 53189,
    "total_tokens": 27293
  }
}
```

#### Observed `--output-format stream-json` Lifecycle (`exit 0`, `7.28s`, `num_turns: 1`)

The event stream confirmed true concurrent execution and reactive wakeup inside one turn:
1. `step_index: 0` (`user_input`, `DONE`)
2. `step_index: 1` (`agent_response`, `DONE`, `1.66s`) — issues two `invoke_subagent` tool calls in one batch
3. `step_index: 2` (`subagent`, `invoke_subagent`, `DONE`, `0.24s`) — spawns `"Root Package Reader"` (`e2b24bb2-...`, `log_uri` points to its separate `transcript.jsonl`)
4. `step_index: 3` (`subagent`, `invoke_subagent`, `DONE`, `0.13s`) — spawns `"Core Package Reader"` (`59f1c40b-...`)
5. `step_index: 4` (`agent_response`, `DONE`, `1.43s`) — `text_delta: "Waiting for both research sub-agents to finish and reply.\n"` (parent yields without exiting)
6. `step_index: 5` (`system_message`, `DONE`) — first sub-agent `send_message` wakeup delivered
7. `step_index: 6` (`system_message`, `DONE`) — second sub-agent `send_message` wakeup delivered
8. `step_index: 7` (`agent_response`, `DONE`, `1.58s`) — `text_delta: "RESULT: hopper | @hopper/core\n"`
9. `event: "result"` — `status: "SUCCESS"`, `num_turns: 1`, `duration_seconds: 7.278614`, `response: "Waiting for both research sub-agents to finish and reply.\nRESULT: hopper | @hopper/core\n"`.

### Subtle `response` Concatenation Behavior

Notice that in **both** runs, `result.response` concatenated the intermediate `"Waiting for..."` prose from step 4 (and an intermediate wakeup when only 1 of 2 sub-agents had replied in the first run!) together with the final synthesized answer. Prompts that enforce strict formatting or word budgets should explicitly instruct the parent to emit minimal or no filler text while waiting for sub-agents (and to wait until *all* sub-agents have replied before writing the final output).

---

## 4. Q4: Sandbox, Filesystem, Shell & Network Restrictions (`research` vs `self`)

### Built-in Tool Sets (Verified Directly Inside Running Sub-Agents)

| Capability | `research` Sub-Agent | `self` Sub-Agent |
| --- | --- | --- |
| **Exposed tools** | **9 tools**: `read_file`, `run_command`, `manage_task`, `search_web`, `call_mcp_tool`, `list_resources`, `read_resource`, `send_message`, `schedule` | **All 16 parent tools**: `read_file`, `write_file`, `edit_file`, `run_command`, `manage_task`, `search_web`, `invoke_subagent`, `define_subagent`, `manage_subagents`, `send_message`, `schedule`, `swarm`, `run_workflow`, `call_mcp_tool`, `list_resources`, `read_resource` |
| **File write tools (`write_file` / `edit_file`)** | **Absent** | **Present** |
| **`run_command` `BypassSandbox` parameter** | **Absent** (only `CommandLine`, `IsDaemon`, `NotificationTimeoutSeconds`, `WaitMsBeforeAsync`, `toolSummary`) | **Present** under `--mode auto` (absent under `--dangerously-skip-permissions` because sandbox is off) |
| **Workspace filesystem (`test -w .`) under `--mode auto`** | **`READONLY`** (OS Seatbelt read-only mount!) | Writable (workspace mounted read-write) |
| **`/tmp` filesystem under `--mode auto`** | **Writable** (`touch /tmp/... && rm -f ...` exited `0`) | Writable |
| **Outbound network under `--mode auto`** | **Blocked** (`curl -sS https://api.github.com/zen` -> exit `6`, `Could not resolve host`) | Blocked when `BypassSandbox: false`; allowed with `BypassSandbox: true` (auto-evaluated) |
| **`gh issue view 117 --json number` under `--mode auto`** | **Always fails (`exit 1`)**: `open ~/.config/gh/config.yml: operation not permitted` (and no network even if `GH_TOKEN` is in env) | Fails sandboxed (`exit 1`); **succeeds (`exit 0`, `{"number":117}`) with `BypassSandbox: true`** |
| **`git status --short` & `git diff --stat main` (normal `.git/` repo, `--mode auto`)** | **Succeeds (`exit 0`)** | **Succeeds (`exit 0`)** |
| **`bun test packages/core/src/template.test.ts` (normal repo, `--mode auto`)** | Untested for writes, but fails if tests write inside repo (`READONLY` mount) | **Succeeds (`exit 0`, 6 pass, 0 fail, sandboxed)** |
| **Under `--dangerously-skip-permissions`** | Sandbox **disabled**: `test -w .` -> `WRITABLE`, `curl` -> `exit 0`, `gh issue view` -> `exit 0` (still no `write_file`/`edit_file` tools) | Sandbox **disabled**: all commands succeed unsandboxed on first try |

### Git Worktree Sandbox Caveat (Observed Empirically)

When `agy` was invoked inside a **git worktree** (`/Users/robertsamarji/.gemini/antigravity-cli/worktrees/.../subagent-...`), whose `.git` file points to the main clone's `/Users/robertsamarji/Developer/hopper/.git/worktrees/...`:
- Both `research` (`task-67`) and `self` with `BypassSandbox: false` (`task-70`) failed on `git status --short` with **exit `128`**:
  ```text
  fatal: not a git repository: /Users/robertsamarji/Developer/hopper/.git/worktrees/subagent-Agy-Subagent-Print-Mode-Researcher-self-5f89d8ec
  ```
- Reason: the OS terminal sandbox only mounts the active workspace folder (`cwd`), not the external `.git/worktrees/...` directory in the parent repository ([Terminal Sandbox](https://antigravity.google/docs/sandbox.md)).
- In a **standard git clone** (`/Users/robertsamarji/Developer/hopper`, where `.git/` is inside the workspace), both `git status --short` and `git diff --stat main` exited **`0`** inside `research` and `self` under `--mode auto`.
- If Hopper is run inside a git worktree, a `research` sub-agent cannot escape the sandbox to read the external `.git` dir (`BypassSandbox` does not exist on `research`). The parent (running `--mode auto`, which *does* have `BypassSandbox: true`) can either capture the diff itself or run `git` with `BypassSandbox: true` as a fallback.

### Key Implication for `review-spec` and `verify`

- A `research` sub-agent **cannot** run `gh issue view <n>` or `gh repo view` under `--mode auto` (blocked by both `~/.config/gh` denial and no-network sandbox, with no `BypassSandbox` escape hatch).
- Therefore, the **parent** must resolve `<base>` (when `git symbolic-ref` needs a `gh repo view` fallback) and must resolve `<hopper-issue>` + `<hopper-parent-issue>` (including fetching any `Part of #<digits>` parent issue via `gh issue view <n>` using `BypassSandbox: true` if not already in the Turn 1 preamble) and pass that text inline inside the sub-agent's `Prompt`.

---

## 5. Q5: `--conversation <id>` Interactions in Hopper `shared` Pipelines

**Answer**: `--conversation <id>` works reliably with sub-agent spawning and per-turn `--mode` switching. Parent memory persists across turns, sub-agents always start with a clean slate, and automatic compaction continues to protect long shared conversations.

### Live 4-Turn Sequence (`agy 1.6.4`, conversation `9cf2e01a-1df1-4eed-a574-be0bcd06bbc5`)

| Turn | Flags | Task | Observed Result | `num_turns` | `duration_seconds` |
| --- | --- | --- | --- | --- | --- |
| **1** | `--mode auto` (new conversation) | Store secret `BLUE-FALCON-42`, reply `STORED` | `status: "SUCCESS"`, `response: "STORED\n"` | `1` | `1.71` |
| **2** | `--conversation <id> --mode auto` | Recall secret AND spawn `research` sub-agent (without telling it the secret) to check whether it knows any secret + read `package.json` | Parent recalled `BLUE-FALCON-42`; sub-agent reported **"No, I do not know any secret code word from the parent conversation"** and `"hopper"` | `2` | `234.88` *(actual cmd took ~13s)* |
| **3** | `--conversation <id> --mode plan` | Run `git status --short` | **Mode switch took effect immediately**: `warning: --mode plan has no effect...`, soft-denied `Bash` (`denied_actions: [{"action":"command","display_name":"Bash"}]`, `response: ""`) | `3` | `352.59` *(actual cmd took ~2s)* |
| **4** | `--conversation <id> --mode auto` | Run `git status --short`, call `manage_subagents(Action="list")`, recall Turn 1 secret | **Mode switch back took effect immediately**: `git status --short` exit `0`; `manage_subagents(list)` showed 1 sub-agent (`032ae0c6-...`, `"Slate Checker"`, type `"research"`, state `"unspecified"`); Turn 1 secret `BLUE-FALCON-42` still intact | `4` | `418.39` *(actual cmd took ~5s)* |

### Key Findings on Shared Conversations & Compaction

1. **Per-turn `--mode` switching works dynamically**: Each resumed `--conversation <id>` invocation applies its CLI permission flag (`--mode auto`, `--mode plan`, `--dangerously-skip-permissions`, etc.) for that turn without corrupting conversation state.
2. **Strict sub-agent context isolation on resumed threads**: Even on Turn 2 of a shared conversation, a newly spawned sub-agent receives **zero** parent conversation history ([Custom Subagents](https://antigravity.google/docs/subagents.md), verified via `BLUE-FALCON-42`). This is the exact unbiased-context guarantee Hopper wants for reviews and verification, and it also means **Turn 1's `<hopper-issue>` preamble is invisible to sub-agents unless the parent passes it in the sub-agent's `Prompt`**.
3. **Sub-agent records persist in the parent tree**: `manage_subagents(Action="list")` on Turn 4 still showed Turn 2's sub-agent (`state: "unspecified"`), matching [Managing Conversations](https://antigravity.google/docs/cli/conversations.md) (sub-agents live as separate child conversation databases under the parent conversation tree).
4. **Cumulative metadata caveat on `--conversation <id>`**: Across separate process invocations resuming the same `--conversation <id>`, `num_turns`, `usage`, and `duration_seconds` in the JSON envelope are **cumulative over the conversation's wall-clock lifetime** (`duration_seconds` jumped from `1.71` -> `234.88` -> `352.59` -> `418.39`, including idle time between invocations!). Hopper's `pipeline-runner.ts` already computes accurate per-step `durationMs` via `elapsedMsSince(ctx, startedAtMs)` for `step-finished` events, while `mainTurn.durationSeconds` and `mainTurn.numTurns` reflect `agy`'s cumulative conversation counters.
5. **Auto-compaction & context budget**:
   - Manual `/compact` is disabled when `--disable-slash-commands` is set ([Compact Command](https://antigravity.google/docs/commands/compact.md)).
   - **Automatic server-side compaction** still triggers automatically when the shared conversation approaches the model's context window ceiling, replacing older steps with a structured continuation checkpoint while preserving decisions, file paths, errors/fixes, live sub-agents, and artifacts ([Compact Command](https://antigravity.google/docs/commands/compact.md)).
   - Because sub-agent transcripts are stored in separate conversations and only their concise `send_message` summaries enter the parent thread, delegating `review-standards`, `review-spec`, and (optionally) `verify` to sub-agents dramatically slows context growth in the shared conversation and delays auto-compaction.

---

## 6. Concrete Design Implications for Hopper's `implement-and-ship-shared` Pipeline

1. **Keep `version: 1` **Hopper Config** schema and `pipeline-runner.ts` unchanged**: Prompt-level `agy` sub-agents work cleanly in Hopper's existing headless print mode without requiring engine-level step isolation.
2. **Use `permissions: "auto"` (NOT `"plan"`) for review steps in `implement-and-ship-shared`**:
   - Under `permissions: "plan"` + `--disable-slash-commands`, stock `agy` emits a warning, falls back to `request-review`, and **silently aborts sub-agent turns early** on the first `git` command (`exit 0`, `status: "SUCCESS"`, `denied_actions: [Bash]`).
   - Under `permissions: "auto"` + `TypeName: "research"` sub-agents, the parent can run `gh` (via `BypassSandbox: true`) to fetch any missing parent spec and pass it down, while the `research` sub-agents get **stronger OS-enforced read-only workspace isolation** (`test -w .` -> `READONLY`, no `write_file`/`edit_file`, no `BypassSandbox`, no network) AND can run `git status`, `git diff`, and `git ls-files` out of the box on stock `agy`.
   - *(Note for `#116` / future triage: the existing isolated Starter Config in `packages/core/src/starter-config/builder.ts` lines 205–220 currently sets `permissions: "plan"` on `review-standards` and `review-spec`, which also fails silently on stock `agy` settings without user `proceed-in-sandbox` / `command(git)` allow rules.)*
3. **Run `review-standards` and `review-spec` as two parallel `research` sub-agents inside a single shared `review` step (or keep them as separate `auto` steps)**:
   - Because one `--output-format json` print turn reliably spawns two parallel `research` sub-agents and waits for both to finish (Section 3), a single `review` step with `permissions: "auto"` can launch both `"Standards Reviewer"` (`TypeName: "research"`) and `"Spec Compliance Reviewer"` (`TypeName: "research"`) concurrently in one turn, halving review latency and keeping both full diff reads out of the shared parent context.
   - The parent prompt should:
     - Resolve `<base>` and capture/inline `<hopper-issue>` + `<hopper-parent-issue>` (fetching `Part of #<n>` via `gh issue view <n>` itself if not already in Turn 1's preamble) **before** spawning the two sub-agents, because `research` has no parent memory and no `gh`/network access.
     - Note the git-worktree fallback: if `research` reports `git` failed with exit `128` due to a worktree `.git` pointer outside the sandbox, the parent can capture the diff itself (or pass diff content into the prompt).
     - Instruct the parent to emit minimal/no status text while waiting for both sub-agents, so `result.response` isn't cluttered with intermediate `"Waiting..."` lines.
4. **`verify` sub-agent trade-off (`self` vs `research` vs inline)**:
   - `packages/core/src/starter-config/prompts/verify.md` runs `bun test`, runs live CLI commands, may fetch `Part of #<n>` via `gh`, and **fixes reproducible defects** (`write_file` / `edit_file`).
   - A `research` sub-agent **cannot** perform `verify` as written (no write tools, `READONLY` workspace mount, no `gh`/network).
   - If `verify` is delegated to a fresh sub-agent in `implement-and-ship-shared` for unbiased verification, it **must** use **`TypeName: "self"`** under parent `permissions: "auto"` (verified: `self` runs `bun test` sandboxed with `exit 0`, can run `gh` via `BypassSandbox: true`, and can fix defects in workspace), with the parent passing `<hopper-issue>` and `<hopper-parent-issue>` inline in the sub-agent prompt and forwarding the canonical `## Acceptance Criteria Verdicts` block verbatim.
5. **Non-blocking hardening opportunity noted in `agy-runner.ts`**:
   - `packages/core/src/agy-runner.ts` (`AgyJsonOutputSchema`, lines 31–39) does not inspect `denied_actions`. In a future engine ticket (out of scope for `#116`), surfacing or failing on non-empty `denied_actions` would prevent silent partial/empty turns whenever a mode lacks required permissions.
