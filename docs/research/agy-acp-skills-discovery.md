# Antigravity CLI (`agy acp`) Locally Installed Skills Discovery & Invocation

- **Ticket**: [#297 — Research agy acp locally installed skills discovery and invocation](https://github.com/robertsamarji/hopper/issues/297) (Parent map: [#295 — Wayfinder: agy slash commands & locally installed skills](https://github.com/robertsamarji/hopper/issues/295), Blocking: [#300 — Design locally installed skills runtime support and optional config ergonomics](https://github.com/robertsamarji/hopper/issues/300))
- **Builds on**:
  - [ADR-0006 — Per-turn `agy acp` prompt transport with inline raw-TTY Agent Questions](../adr/0006-agy-acp-prompt-transport.md)
  - [ADR-0008 — Isolated Git Worktree Workspaces](../adr/0008-isolated-git-worktree-workspaces.md)
- **Date**: 2026-12-30
- **Local binary verified**: `agy 1.6.5` (macOS), live probe model `gemini-helium-low` (from live `agy models`)
- **Primary sources**:
  - [Agent skills (`docs/skills.md`)](https://antigravity.google/docs/skills.md)
  - [Customization discovery (`docs/customization-discovery.md`)](https://antigravity.google/docs/customization-discovery.md)
  - [Agent Client Protocol (`docs/ide/extensions/acp.md`)](https://antigravity.google/docs/ide/extensions/acp.md)
  - [CLI commands & settings reference (`docs/cli/reference.md`)](https://antigravity.google/docs/cli/reference.md)
  - [Choose an execution mode (`docs/cli/modes.md`)](https://antigravity.google/docs/cli/modes.md)
  - [Agent permissions (`docs/permissions.md`)](https://antigravity.google/docs/permissions.md)
  - [Terminal sandbox (`docs/sandbox.md`)](https://antigravity.google/docs/sandbox.md)
  - Built-in `agy-customizations` skill (`~/.gemini/antigravity-cli/builtin/skills/agy-customizations/SKILL.md`, `docs/skills.md`, `docs/json_configs.md`)
  - Local `agy 1.6.5` CLI help (`agy --version`, `agy acp --help`, `agy models`) and live JSON-RPC 2.0 empirical probes against `agy 1.6.5 acp`
  - Hopper source files: `packages/core/src/agy-turn-transport.ts`, `packages/core/src/run-orchestration.ts`, `packages/core/src/workspace.ts`, `packages/core/src/starter-config/prompts/*.md`, `.hopper/prompts/*.md`, `.agents/skills/*`

---

## Executive Summary

**Bottom line for Hopper `#295` / `#300`**: Locally installed model-invocable skills **already work out of the box in `agy 1.6.5 acp` under `permissions: "auto"` and `"dangerously-skip"` in `in-place` Workspaces**, including progressive disclosure via `<skills>`, `read_file` activation, `scripts/` execution inside `auto`'s OS sandbox, and full inheritance into `research` and `self` subagents. Hopper's `- Do not invoke slash commands.` starter prompt rule does **not** interfere with natural-language or autonomous skill activation.

However, empirical probing uncovered **four concrete runtime bugs/gaps** under Hopper's current transport (ADR-0006) and `worktree` Workspace setup (ADR-0008):

| # | Concrete Runtime Gap / Failure Mode | Severity | Affected Setups |
| --- | --- | --- | --- |
| **1** | **Worktree `--add-dir <gitCommonDir>` leaks & shadows repo-local skills (and `AGENTS.md`) from the developer's main checkout — and breaks `plan` & `accept-edits` with `permission-denied`!** Passing `--add-dir /path/to/main-repo/.git` causes `agy acp` to walk up from `.git` to `main-repo`, shadowing `worktree/.agents/skills/*` with `main-repo/.agents/skills/*` (including dirty, untracked, and gitignored skills). In `plan` and `accept-edits` modes, the agent follows `<skills>` to `main-repo/.agents/skills/...`, which is outside both `cwd` and `--add-dir <main-repo>/.git`, triggering `session/request_permission` (`read_file`), which Hopper auto-rejects per ADR-0006 (`kind: "permission-denied"`). | **High (active bug)** | All `workspace.mode: "worktree"` Runs (Hopper's default). Silent isolation breach in `auto`; hard `permission-denied` failure for every repo-local skill in `plan` / `accept-edits`. |
| **2** | **Reading `~/.agents/skills/` or `~/.gemini/skills/` (or symlinks targeting them) triggers `session/request_permission` in `plan` and `accept-edits` modes.** `agy acp` discovers all four global skill roots, but only `~/.gemini/config/skills/` and `~/.gemini/antigravity-cli/skills/` are implicitly read-allowed outside `cwd`. Reading `~/.agents/skills/` (the cross-tool Agent Skills standard) or `~/.gemini/skills/` prompts for `read_file` permission in `plan` and `accept-edits` -> auto-rejected by Hopper (`permission-denied`). Works cleanly in `auto` and `dangerously-skip`. | **Medium** | Prompt steps using `plan` or `accept-edits` with personal skills installed under `~/.agents/skills/` or `~/.gemini/skills/`. |
| **3** | **Workspace skill symlinks pointing outside `cwd` are silently ignored by discovery across all 4 Permission Modes.** A symlink inside `<repo>/.agents/skills/<name>` targeting inside `cwd` (e.g. `../../shared/foo`) is discovered and works in all modes; a symlink targeting outside `cwd` is silently excluded from both `<skills>` and `available_commands_update` (whereas global symlinks inside `~/.gemini/config/skills/` pointing to `~/.agents/skills/` *are* discovered, though still permission-checked on resolved target in `plan`/`accept-edits`). | **Medium** | Repos using symlinked `.agents/skills/` entries pointing to external directories (e.g. dotfiles / shared skill stores). |
| **4** | **Skills with `disable-model-invocation: true` are hidden from `<skills>` and only exposed as `/<skill-name>` in `available_commands_update`.** Hopper's own `.agents/skills/` has **27 of 48** skills with `disable-model-invocation: true` (e.g., `wayfinder`, `grill-me`, `implement`, `triage`). Because Hopper's `guardAcpPromptLeadingSlash` wraps leading `/` prompts in `<hopper-prompt>...</hopper-prompt>`, `agy acp` never expands `/<skill-name>` server-side. Natural-language references only work by accident when the model guesses `.agents/skills/<name>/SKILL.md`; they fail for `skills.json` / non-matching folder names or global `disable-model-invocation: true` skills. | **Medium** | Any prompt trying to invoke a `disable-model-invocation: true` skill (overlaps directly with slash-command opt-in in `#296` / `#298`). |

---

## 1. Discovery Paths, Precedence & CLI Flags

All paths below were verified both against official Antigravity primary docs (`docs/skills.md`, `docs/customization-discovery.md`, built-in `agy-customizations`) and empirically via live `agy 1.6.5 acp` sessions observing both the `available_commands_update` JSON-RPC notification and the model's `<skills>` system prompt.

### 1.1 Repo-local (Workspace) discovery paths

Tested inside a fresh git repository with one uniquely named dummy skill (`probe-*`) per candidate directory:

| Candidate path under `cwd` | Discovered by `agy 1.6.5 acp`? | Notes |
| --- | --- | --- |
| `.agents/skills/<name>/SKILL.md` | **Yes** | Primary documented workspace path (`docs/skills.md`). |
| `.agent/skills/<name>/SKILL.md` | **Yes** | Backward-compatible alias (`docs/customization-discovery.md`). |
| `_agents/skills/<name>/SKILL.md` | **Yes** | Backward-compatible alias (`docs/customization-discovery.md`). |
| `_agent/skills/<name>/SKILL.md` | **Yes** | Backward-compatible alias (`docs/customization-discovery.md`). |
| `.agents/skills.json` `entries` (e.g. `custom-skills/<name>/SKILL.md`) | **Yes** | Manifests add to standard folders; relative paths resolve against the folder containing `.agents/`, falling back to repo root (`docs/customization-discovery.md`). |
| `.gemini/skills/<name>/SKILL.md` | **No** | Not scanned as a workspace path (only `~/.gemini/skills/` globally). |
| `.claude/skills/<name>/SKILL.md` | **No** | Not scanned by `agy acp`. |
| `.codex/skills/<name>/SKILL.md` | **No** | Not scanned by `agy acp`. |
| `.cursor/skills/<name>/SKILL.md` | **No** | Not scanned by `agy acp`. |
| `.agents/skills/<group>/<name>/SKILL.md` (2 levels deep) | **No** | Scan depth is strictly **one level deep** (`skills/<name>/SKILL.md`), except SemVer versioned packages (`skills/<pkg>/<semver>/SKILL.md`) or explicit `.agents/skills.json` `include_only` entries (`docs/customization-discovery.md`). |

**Parent-directory traversal behavior (verified empirically)**:
- Inside a git repo (`cwd = <repo>/packages/sub`), `agy acp` walks **upward** from `cwd` to the repository root (the ancestor containing `.git`, including a linked git worktree's `.git` **file** — verified in Section 4), loading skills and `skills.json` manifests at every level along the path (`packages/sub/.agents/skills/` + `<repo>/.agents/skills/` + `<repo>/.agents/skills.json`).
- Outside any git/jj repository (`cwd = /tmp/.../nongit-parent/child`), `agy acp` checks **only `cwd`** and does **not** walk up to `nongit-parent`.
- `agy acp` does **not** scan subdirectories below `cwd`.
- Workspace Trust (`trustedWorkspaces` in `~/.gemini/antigravity-cli/settings.json`) does **not** gate skills: rules and skills load even in untrusted folders such as ephemeral `/tmp` or `$XDG_STATE_HOME/hopper/worktrees/...` directories (`docs/customization-discovery.md`, confirmed empirically across all temp workspaces).

### 1.2 User-global discovery paths

Tested against live `agy 1.6.5 acp` using uniquely named temporary probe skills (all cleaned up immediately):

| Candidate global path | Discovered by `agy 1.6.5 acp`? | Notes |
| --- | --- | --- |
| `~/.gemini/config/skills/<name>/SKILL.md` | **Yes** | Primary shared global path across Antigravity App, IDE, and CLI (`docs/skills.md`). Also supports `~/.gemini/config/skills.json`. |
| `~/.gemini/antigravity-cli/skills/<name>/SKILL.md` | **Yes** | CLI-specific global path (not read by Antigravity App; `docs/customization-discovery.md`). |
| `~/.gemini/skills/<name>/SKILL.md` | **Yes** | CLI shared global path (not read by Antigravity App; `docs/customization-discovery.md`). |
| `~/.agents/skills/<name>/SKILL.md` | **Yes** | Cross-tool Agent Skills global path (`docs/skills.md`). *(Directories without a direct `SKILL.md` are ignored.)* |
| `~/.gemini/config/plugins/<plugin>/skills/` | **Yes** (documented) | Bundled plugin skills, namespaced as `<plugin>:<skill>` (`docs/customization-discovery.md`). |
| `~/.gemini/antigravity/skills/<name>/SKILL.md` | **No** | Legacy standalone Antigravity IDE path; **not** scanned by `agy acp`. |
| `~/.claude/skills/<name>/SKILL.md` | **No** | Not scanned by `agy acp`. |

### 1.3 Precedence on name collision

Documented in `docs/customization-discovery.md` and **empirically verified** with a 3-way collision (`probe-collide`):

1. **`~/.gemini/antigravity-cli/skills/` and `~/.gemini/skills/`** *(CLI override — beats workspace! Empirically confirmed: `WINNER_GLOBAL_CLI` overrode `<repo>/.agents/skills/probe-collide` and `~/.gemini/config/skills/probe-collide`; manifest `exclude` lists also do not hide these per `docs/customization-discovery.md`.)*
2. **Repository personal folder** (`personal_customization_dir` in `<repo>/.gemini/config.json`, if configured).
3. **Workspace** (`.agents/skills/` and `.agents/skills.json` walking up from `cwd` to repo root — empirically confirmed to beat `~/.gemini/config/skills/`: `WINNER_WORKSPACE`).
4. **Global `~/.gemini/config/skills/`** (and `~/.gemini/config/skills.json`).
5. **Global `~/.agents/skills/`** (lower priority than `~/.gemini/config/skills/`).
6. **Built-in skills** (`~/.gemini/antigravity-cli/builtin/skills/`).

*(Also note the documented 20,000-token aggregate customization budget in `docs/skills.md`: all user skills share a 20,000-token budget with custom subagents, workflows, and MCP tools; built-in skills do not count against it. When exceeded, largest items are evicted to name-only entries.)*

### 1.4 CLI flag effects on `agy 1.6.5 acp`

From `agy acp --help` and live probes:

| Flag | Default | Empirical effect on skill discovery in `agy 1.6.5 acp` |
| --- | --- | --- |
| `--add-dir <path>` (repeatable) | `[]` | **Adds `<path>` as an active workspace folder for discovery**, scanning `<path>/.agents/skills/` **and walking upward from `<path>` to its repository root**. Verified both for a standalone folder (`--add-dir <extra-dir>` discovered `probe-add-dir`) and for `--add-dir <main-repo>/.git` (which unexpectedly walked up to `<main-repo>` — see Section 4). |
| `--include-default-customizations` | `true` | **No observed effect on skills in `agy 1.6.5 acp`.** Passing `--include-default-customizations=false` kept the exact same `available_commands_update` count (`23`) and kept all built-in skills (`agy-customizations`, `antigravity-guide`, `conversations`, `run-workflow`, `swarm_monitor`, `swarm_pane`), global skills, and repo-local skills in `<skills>`. |
| `--gemini-dir <dir>` | `.gemini` | **Redirects the global `~/.gemini` root to `~/<dir>`** for all three global Gemini skill folders (`~/<dir>/config/skills/`, `~/<dir>/antigravity-cli/skills/`, `~/<dir>/skills/`), **not** repo-local `.gemini/`. **Undocumented side effect observed empirically**: passing a non-default `--gemini-dir` also **suppressed `~/.agents/skills/`** (`probe-real-dot-agents` disappeared from both `available_commands_update` and `<skills>`). Workspace `.agents/skills/` remained unaffected. |

---

## 2. Invocation Mechanics & Frontmatter Flags

### 2.1 How `agy acp` exposes and invokes skills

Empirical probes (`Suite 2`) established the exact wire and model mechanics:

1. **No dedicated `skill` tool exists.** The model's only file-reading tools are `read_file` and `read_resource`.
2. **Progressive disclosure via `<skills>` system prompt**: On every turn, `agy acp` injects a `<skills>` block listing each eligible skill's `name`, **absolute `SKILL.md` file path**, and `description`, instructing the model: *"If a skill seems relevant to your current task, you MUST read its `SKILL.md` instructions before proceeding."*
3. **Activation is a standard `read_file` tool call**: When prompted `"Follow the \`probe-normal\` skill."`, `agy acp` emitted a single JSON-RPC `session/update` (`sessionUpdate: "tool_call"`):
   ```json
   {
     "toolCallId": "call_11788631123918880103",
     "name": "read_file",
     "kind": "read",
     "title": "File .agents/skills/probe-normal/SKILL.md",
     "rawInput": {
       "Path": "/private/tmp/.../repo/.agents/skills/probe-normal/SKILL.md"
     }
   }
   ```
   followed by the model executing the skill's instructions (`MAGIC_NORMAL_9412`).
4. **Slash-command exposure via `available_commands_update`**: Immediately after `session/new` (before any `session/prompt`), `agy acp` emits `session/update` with `sessionUpdate: "available_commands_update"`, listing both built-in ACP slash commands and discovered skills as `{ name: "<skill-name>", description: "..." }`.
5. **What raw `/<skill-name>` actually does in `agy acp`**: Sending `prompt: [{ type: "text", text: "/probe-normal" }]` does **not** silently inline the skill body without a tool call; `agy acp` expands the slash command into a prompt telling the model the exact `SKILL.md` path to read, and the model invokes `read_file` on that exact path (verified even for a hidden `disable-model-invocation: true` skill at `nonstandard-dir/folder-xyz/SKILL.md` registered via `.agents/skills.json` — single `read_file` call, zero searching!).

### 2.2 Frontmatter flags: `disable-model-invocation` vs `disable-slash-command`

Two distinct YAML frontmatter flags control the two exposure surfaces (`<skills>` system prompt vs `available_commands_update` / `/<skill-name>`):

| Frontmatter flag | In `<skills>` system prompt? | In `available_commands_update`? | Raw `/<skill-name>` prompt | Natural-language `"Follow <name> skill"` | Hopper `<hopper-prompt>\n/<name>\n</hopper-prompt>` |
| --- | --- | --- | --- | --- | --- |
| *(default — neither set)* | **Yes** | **Yes** | Direct `read_file` on exact path | Direct `read_file` on exact path | Direct `read_file` (model sees `<skills>` catalog) |
| `disable-slash-command: true` (`docs/skills.md`) | **Yes** | **No** | Not expanded by server, but model still sees `<skills>` and calls `read_file` | Direct `read_file` on exact path | Direct `read_file` (model sees `<skills>` catalog) |
| `disable-model-invocation: true` (used in 27/48 skills in Hopper's `.agents/skills/`) | **No** | **Yes** | **Works directly** (server resolves exact path -> single `read_file` call, even in nonstandard `skills.json` paths!) | **Unreliable**: not in `<skills>`; succeeds only if model guesses `.agents/skills/<name>/SKILL.md`, fails for `skills.json` / non-matching folder names / global paths | **Server expansion blocked!** Model must search with `ls`/`find` & read `skills.json` (fails in `plan` mode or for global skills) |

**Relevance to Hopper**: In this repository alone, **27 of 48** skills under `.agents/skills/` set `disable-model-invocation: true` (including `wayfinder`, `grill-me`, `implement`, `implement-spec`, `ship-ticket`, `triage`, `to-spec`, `to-tickets`). Skills without it (e.g., `tdd`, `code-review`, `codebase-design`, `diagnosing-bugs`, `domain-modeling`, `git-commit`, `bunli`, `opentui`, `ultracite`, `research`) are model-invocable and work via natural language with zero transport changes.

---

## 3. Permissions & Sandbox Matrix Across All 4 Hopper Permission Modes

Per ADR-0006, Hopper supports four `permissions` modes (`plan`, `accept-edits`, `auto`, `dangerously-skip`) and **auto-rejects all `session/request_permission` requests** with `reject_once`, classifying any rejected action as `kind: "permission-denied"`.

Every cell below was empirically verified against `agy 1.6.5 acp` (`Suite 3`, `Suite 5D`, `Suite 5B-Q1`) using Hopper's exact `reject_once` handler:

### 3.1 `SKILL.md` discovery & `read_file` matrix (in-place `cwd`)

| Skill location / type | Discovered? (`<skills>` & `available_commands`) | `plan` | `accept-edits` | `auto` | `dangerously-skip` |
| --- | --- | --- | --- | --- | --- |
| **Repo-local** `<cwd>/.agents/skills/<name>/SKILL.md` | **Yes** | **PASS** (0 prompts) | **PASS** (0 prompts) | **PASS** (0 prompts) | **PASS** (0 prompts) |
| **Repo-local symlink -> INSIDE `cwd`** (`../../shared-in/...`) | **Yes** | **PASS** (0 prompts) | **PASS** (0 prompts) | **PASS** (0 prompts) | **PASS** (0 prompts) |
| **Repo-local symlink -> OUTSIDE `cwd`** (`/tmp/.../outside/...`) | **NO** *(silently omitted!)* | **FAIL** (`session/request_permission` on resolved outside path -> `permission-denied`) | **FAIL** (`session/request_permission` -> `permission-denied`) | **Not discovered** *(direct `read_file` works only if path guessed)* | **Not discovered** *(direct `read_file` works only if path guessed)* |
| **Global `~/.gemini/config/skills/`** | **Yes** | **PASS** (0 prompts) | **PASS** (0 prompts) | **PASS** (0 prompts) | **PASS** (0 prompts) |
| **Global `~/.gemini/antigravity-cli/skills/`** | **Yes** | **PASS** (0 prompts) | **PASS** (0 prompts) | **PASS** (0 prompts) | **PASS** (0 prompts) |
| **Global `~/.gemini/skills/`** | **Yes** | **FAIL** (`session/request_permission` `read_file` -> `permission-denied`) | **FAIL** *(same outside-workspace read rule)* | **PASS** (0 prompts) | **PASS** (0 prompts) |
| **Global `~/.agents/skills/`** | **Yes** | **FAIL** (`session/request_permission` `read_file` -> `permission-denied`) | **FAIL** (`session/request_permission` `read_file` -> `permission-denied`) | **PASS** (0 prompts) | **PASS** (0 prompts) |
| **Global symlink `~/.gemini/config/skills/<name>` -> `~/.agents/skills/<target>`** | **Yes** | **FAIL** (`session/request_permission` on resolved `~/.agents/skills/...` path -> `permission-denied`) | **FAIL** *(same resolved-path check)* | **PASS** (0 prompts) | **PASS** (0 prompts) |

**Why this happens** (`docs/permissions.md`, `docs/cli/modes.md`):
- Outside `auto` and `dangerously-skip`, `read_file` defaults to **Ask** for paths outside the workspace, with an internal exemption only for Antigravity's own app-data/config directories (`~/.gemini/config/` and `~/.gemini/antigravity-cli/`).
- `~/.agents/skills/` and `~/.gemini/skills/` are **discovered** by the customization scanner, yet are **not** exempted from outside-workspace `read_file` permission checks in `plan` or `accept-edits` modes!
- Symlinks are canonicalized before permission evaluation, so a symlink inside `~/.gemini/config/skills/` pointing to `~/.agents/skills/` (a common pattern used by cross-tool skill installers) still triggers `session/request_permission` in `plan` and `accept-edits`.
- In **`auto`** mode, `docs/cli/modes.md` states *"Reading files outside your workspace is allowed without prompting"*, which matches our empirical results across every global location.

### 3.2 Bundled skill helper scripts (`scripts/*.sh`) under `auto` mode

Empirically tested running executable helper scripts via `run_command` inside `auto` mode's macOS Seatbelt OS sandbox:

| Script location | `auto` mode result | `session/request_permission`? |
| --- | --- | --- |
| Repo-local `<cwd>/.agents/skills/<name>/scripts/hello.sh` | **PASS** (`SCRIPT_LOCAL_OK_8888`) | None (`0`) |
| Global `~/.gemini/config/skills/<name>/scripts/hello.sh` | **PASS** (`SCRIPT_GLOBAL_OK_7777`) | None (`0`) |
| Global `~/.agents/skills/<name>/scripts/hello.sh` | **PASS** (`AGENTS_SCRIPT_OK_6543`) | None (`0`) |

*(Note: Under `plan` and `accept-edits`, `run_command` is denied/prompted per stock `agy` rules regardless of whether the script belongs to a skill.)*

---

## 4. Detached Git Worktree Workspaces & Subagent Inheritance

Hopper's default `workspace.mode: "worktree"` (ADR-0008, `packages/core/src/run-orchestration.ts:906`) creates a detached linked worktree (`git worktree add --detach <wtPath> origin/<base>`) under `$XDG_STATE_HOME/hopper/worktrees/<owner>-<repo>/<run-slug>` and spawns `agy acp --add-dir <gitCommonDir>` with `cwd = <wtPath>`, where `<gitCommonDir>` is `/path/to/main-repo/.git`.

### 4.1 Critical Bug: `--add-dir <gitCommonDir>` leaks & shadows skills from the main checkout

Empirical testing (`Suite 4`, `Suite 4b`, `Suite 5b`, `Suite 5d`) revealed a **major unintended interaction** between Hopper's `--add-dir <gitCommonDir>` flag and `agy acp`'s parent-directory customization discovery:

1. **Without `--add-dir`** (`cwd = <wtPath>`):
   - `agy acp` correctly treats the linked worktree's `.git` **file** as a repository root and **stops** upward traversal (a decoy skill in `<wtPath>/../.agents/skills/` was **not** discovered).
   - Git-tracked skills and relative intra-repo symlinks in `<wtPath>/.agents/skills/` resolve cleanly to `<wtPath>/.agents/skills/<name>/SKILL.md` and read cleanly in **all 4 Permission Modes** (including `plan` and `accept-edits`).
   - Untracked and gitignored skills sitting only in `main-repo` are cleanly isolated out of the worktree.
   - **Why ADR-0008 added `--add-dir <gitCommonDir>` (still true in `agy 1.6.5`!)**: When `main-repo` lives outside `/tmp` (e.g., under `$HOME`), running `git status --short && git diff` inside `auto` mode's OS sandbox **without** `--add-dir <gitCommonDir>` still fails with exit code `128`:
     ```text
     fatal: not a git repository: /Users/.../main-repo/.git/worktrees/wt-detached
     ```
     *(A control run under `/tmp` succeeded only because `/tmp` is already sandbox-writable by default.)*

2. **With `--add-dir <main-repo>/.git`** (Hopper's current production command in `worktree` mode):
   - `agy acp` treats `--add-dir <main-repo>/.git` as a workspace folder and **walks upward** from `<main-repo>/.git` to its parent repo root `<main-repo>`.
   - **Consequence A — Main checkout skills shadow worktree skills**: In our canonical-path divergence test (`Suite 4b`), `wt-detached/.agents/skills/probe-diverge/SKILL.md` contained `TOKEN_FROM_WORKTREE_COMMIT`, while the dirty `main-repo/.agents/skills/probe-diverge/SKILL.md` contained `TOKEN_FROM_MAIN_CHECKOUT_DIRTY`. `agy acp` registered **`main-repo/.agents/skills/probe-diverge/SKILL.md`** in `<skills>`, and the agent read **`TOKEN_FROM_MAIN_CHECKOUT_DIRTY`**! Untracked and gitignored skills from `main-repo` (`probe-main-only`, `probe-wt-untracked`, `probe-wt-ignored`) also leaked into `<skills>`, and **`main-repo/AGENTS.md` leaked into `<user_rules>`** alongside `wt-detached/AGENTS.md`!
   - **Consequence B — Hard `permission-denied` failure in `plan` and `accept-edits` modes**: Because `<skills>` points to `<main-repo>/.agents/skills/<name>/SKILL.md` — which is outside **both** `cwd` (`<wtPath>`) **and** `--add-dir` (`<main-repo>/.git`) — calling `read_file` on **any repo-local skill that also exists in the main checkout** immediately triggers `session/request_permission` in **`plan`** and **`accept-edits`** modes:
     ```json
     [{"name":"read_file","kind":"read","title":"File ../main-repo/.agents/skills/probe-diverge/SKILL.md"}]
     ```
     Hopper auto-rejects this per ADR-0006, failing the step with `kind: "permission-denied"`! (By contrast, `probe-wt-only`, which existed only in `wt-detached`, resolved to `wt-detached/.agents/skills/...` and succeeded in `plan` mode with zero permission prompts.)

| Worktree skill scenario (`cwd = wtPath`, `--add-dir <main-repo>/.git`) | Discovered path in `<skills>` | `plan` / `accept-edits` | `auto` / `dangerously-skip` |
| --- | --- | --- | --- |
| Git-tracked skill present in both `wt` and `main-repo` | **`main-repo/.agents/skills/...`** *(WRONG — shadows `wt`!)* | **FAIL (`permission-denied`)** | **Reads stale/dirty `main-repo` copy** |
| Git-tracked skill present ONLY in `wt` (new on `origin/<base>` or added mid-Run) | `wt/.agents/skills/...` | **PASS** | **PASS** |
| Relative symlink inside repo (`.agents/skills/x -> ../../shared/x`) | **`main-repo/.agents/skills/x`** *(shadows `wt`!)* | **FAIL (`permission-denied`)** | **Reads `main-repo` target** |
| Absolute symlink pointing outside repo | **Not discovered** *(filtered out by `agy`)* | **FAIL (`permission-denied`)** | **Not discovered** |
| Untracked / gitignored skill in `main-repo` | **`main-repo/.agents/skills/...`** *(leaked into isolated worktree!)* | **FAIL (`permission-denied`)** | **Leaks into `wt` turn** |
| Decoy skill in parent directory above `wtPath` (`wt-parent/.agents/skills/`) | **Not discovered** *(stops at `.git` file)* | N/A | N/A |

*(Note: `workspace.copyFiles` in `packages/core/src/workspace.ts` also rejects symlinks escaping the repo root per ADR-0008, which aligns with `agy`'s own refusal to discover workspace symlinks pointing outside `cwd`.)*

### 4.2 Subagent skill inheritance (`invoke_subagent`)

Empirically verified (`Suite 4D`) inside a detached worktree in `auto` mode by spawning both a `research` subagent and a `self` subagent in parallel:

- **Both `research` and `self` subagents inherited the exact same `<skills>` catalog** as the parent turn (every repo-local skill, every leaked `main-repo` skill from `--add-dir`, and every user-global skill like `~/.gemini/config/skills/probe-wt-global`).
- **Both `research` and `self` subagents successfully called `read_file`** on both `probe-wt-tracked/SKILL.md` and `~/.gemini/config/skills/probe-wt-global/SKILL.md` with **zero `session/request_permission` requests** (`WT_TRACKED_101` and `WT_GLOBAL_707`).

---

## 5. Existing Hopper Prompt Rules & Gap Assessment

### 5.1 Does `- Do not invoke slash commands.` break locally installed skills?

**No — not for model-invocable skills.**
- Hopper's starter prompts (`packages/core/src/starter-config/prompts/*.md`) and `.hopper/prompts/*.md` include `- Do not invoke slash commands.`.
- Empirically tested (`Suite 2G`) with a prompt containing both `- Do not invoke slash commands.` and `"Follow the \`probe-normal\` skill."`: the model cleanly invoked `read_file` on `.agents/skills/probe-normal/SKILL.md` and returned `MAGIC_NORMAL_9412` with zero hesitation.
- **Why**: Skills are activated via `read_file` on `SKILL.md` (progressive disclosure), not via slash commands. The rule only discourages `/<command>` invocation (and Hopper's `guardAcpPromptLeadingSlash` in `packages/core/src/agy-turn-transport.ts:925` separately wraps prompts whose trimmed text starts with `/` in `<hopper-prompt>...</hopper-prompt>`).
- **Nuance for `disable-model-invocation: true` skills**: Because `disable-model-invocation: true` skills are *only* indexed as `/<skill-name>` in `available_commands_update` (and omitted from `<skills>`), `guardAcpPromptLeadingSlash` prevents `agy acp` from expanding `/<skill-name>` server-side. If `#296` introduces opt-in slash-command allowance for a prompt step, that same mechanism will also unlock explicit `/<skill-name>` invocation for `disable-model-invocation: true` skills; alternatively, prompting with an explicit repo-relative `SKILL.md` path (e.g. *"Read `.agents/skills/<name>/SKILL.md` and follow it"*) works without slash-command expansion.

### 5.2 Summary: What already works vs real gaps for `#300`

**Already works out of the box (no Hopper changes needed)**:
- Automatic discovery of `.agents/skills/`, `.agent/skills/`, `_agents/skills/`, `_agent/skills/`, and `.agents/skills.json` manifests (one level deep, walking up to `.git`).
- Automatic discovery of global skills in `~/.gemini/config/skills/`, `~/.gemini/antigravity-cli/skills/`, `~/.gemini/skills/`, and `~/.agents/skills/` (plus installed `agy` plugins).
- Progressive disclosure via `<skills>` + `read_file` activation on `SKILL.md`, including natural-language instructions like `"Follow the tdd skill"` even alongside `- Do not invoke slash commands.`.
- Full read + `scripts/` execution for both repo-local and global skills under `permissions: "auto"` and `"dangerously-skip"` in `in-place` Workspaces.
- Full skill catalog and read inheritance by `research` and `self` subagents.

**Real gaps & design inputs for [#300](https://github.com/robertsamarji/hopper/issues/300)**:
1. **Fix or mitigate the `worktree` `--add-dir <gitCommonDir>` skill/rule leakage & `plan`/`accept-edits` breakage (highest priority)**:
   - In `plan` mode (where shell commands are already denied on stock `agy` settings per `hopper-config-schema.ts:45`), omitting `--add-dir <gitCommonDir>` immediately eliminates both skill shadowing and `permission-denied` failures on repo-local skills.
   - For `accept-edits` and `auto` in `worktree` mode, Hopper faces a real tension in `agy 1.6.5`: `auto`'s OS sandbox still requires `--add-dir <gitCommonDir>` for `git status`/`git diff` on repos outside `/tmp`, yet `--add-dir <main-repo>/.git` makes `agy` walk up to `<main-repo>`, shadowing worktree skills and breaking `accept-edits` reads. Design `#300` should evaluate: (a) omitting `--add-dir <gitCommonDir>` in `plan` (and possibly `accept-edits` / `dangerously-skip`, where sandbox isn't used), (b) documenting or warning when `main-repo/.agents/skills/` shadows worktree skills under `auto`, and/or (c) checking whether `agy` offers (or needs upstream) a non-workspace sandbox mount flag or `permissions.allow` guidance (`read_file(<gitCommonDir>)` / `write_file(<gitCommonDir>)` in `settings.json` mounts paths in the OS sandbox per `docs/sandbox.md` without registering a workspace folder!).
   - *(New fog to verify if `#300` considers option (c): `docs/sandbox.md` states `write_file(/abs/path)` in `settings.json` mounts that path read-write in the sandbox, while `agy acp` lacks a `--settings` CLI flag — so Hopper cannot inject per-Run `write_file(<gitCommonDir>)` rules without mutating global `settings.json` or an upstream `agy acp` flag.)*
2. **Global `~/.agents/skills/` and `~/.gemini/skills/` under `plan` and `accept-edits`**:
   - If a step uses `plan` or `accept-edits`, reading skills from `~/.agents/skills/` or `~/.gemini/skills/` (or symlinks pointing to them) fails with `permission-denied`. Users can either install global skills in `~/.gemini/config/skills/` (the Antigravity-recommended shared path), run the step in `auto`, or add `read_file(~/.agents/skills)` (absolute path) to `agy` `settings.json` `permissions.allow`. Hopper's permission-denied remediation hint (`agy-turn-transport.ts:624`) or docs can surface this cleanly.
3. **Symlinks pointing outside `cwd`**:
   - `agy 1.6.5` does not discover workspace `.agents/skills/<name>` symlinks whose target escapes `cwd`. Projects wanting external skills must register them via `.agents/skills.json` (which supports absolute and `~/` paths) or install them in `~/.gemini/config/skills/`.
4. **`disable-model-invocation: true` skills**:
   - Coordinates directly with `#296` (opt-in slash commands): either allow `/<skill-name>` via `#296`'s slash-command opt-in, or document referencing the skill's `SKILL.md` path directly in prompt files when slash commands remain disabled.
