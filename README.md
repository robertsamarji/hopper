# Hopper

[![GitHub Release](https://img.shields.io/github/v/release/robertsamarji/hopper)](https://github.com/robertsamarji/hopper/releases) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) [![Platforms](<https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20(glibc)-lightgrey>)](#supported-platforms)

**Compose your own software factory. Run configurable Pipelines of shell commands and AI agent prompts against GitHub issues — even while you sleep.**

Hopper is a standalone CLI that turns your engineering workflow into an explicit, repeatable **Pipeline** declared in `hopper.json`. Combine focused AI agent prompts with deterministic shell commands (linters, type-checkers, test suites, build scripts), wire up automatic fix-and-retry loops, and run the whole sequence against a single GitHub issue (`hopper issue 42`) or across your entire eligible backlog (`hopper flow`).

> [!NOTE] **v1 Stack:** Hopper targets **GitHub (`github.com`)** and **Google Antigravity CLI (`agy >= 1.6.4`)** on **macOS** (`arm64`, `x64`) and **glibc Linux** (`x64`, `arm64`). Your project itself can use any language or toolchain.

---

## Table of Contents

- [Why Hopper](#why-hopper)
- [How It Works](#how-it-works)
- [Quick Start](#quick-start)
- [Prerequisites & Installation](#prerequisites--installation)
- [Setup & Authentication](#setup--authentication)
- [Starter Config (`hopper init`)](#starter-config-hopper-init)
- [CLI Reference](#cli-reference)
- [Configuring `hopper.json`](#configuring-hopperjson)
- [Agent Questions & Overnight Safety](#agent-questions--overnight-safety)
- [Local Data & Paths](#local-data--paths)
- [Current Scope & Limitations (v1)](#current-scope--limitations-v1)
- [Contributing & License](#contributing--license)

---

## Why Hopper

Asking a single AI agent session to read a ticket, write tests, implement the change, remember to lint and type-check, review its own diff against coding standards, and open a pull request is fragile. Long sessions drift, checks get skipped, and failures require manual babysitting.

Hopper splits the work into explicit **Steps** inside a version-controlled **Hopper Config** (`hopper.json`):

- **Deterministic shell gates**: Linters, type-checkers, and test suites run as real shell commands — not polite suggestions in a prompt.
- **Self-healing loops**: When a shell check fails, an **Outcome Handler** feeds the failing output directly to a fix prompt and automatically retries the command (or jumps to another Step).
- **Explicit context control**: Choose between fresh agent conversations with summarized handoffs (`isolated`) or a single shared conversation (`shared`), with GitHub issue metadata, parent issue context, and step outputs injected automatically.
- **Isolated git worktree Workspaces**: By default, each **Run** executes in an ephemeral linked `git worktree` under `$XDG_STATE_HOME/hopper/worktrees/`, leaving your main checkout untouched while you work and enforcing post-**Run** git hygiene before teardown.
- **Unattended execution**: Queue labeled issues, filter out parent specs and blocked tickets with a **Flow Filter**, run `hopper flow`, step away from your computer and return to reviewed commits, pull requests, and a structured local **Run Store** you can inspect in an interactive terminal UI.

### Example Workflow: Automating `Implement → Ship`

Hopper is general-purpose — you can compose Pipelines for bug triage, refactors, migrations, documentation, or feature delivery.

As one concrete example, Hopper's built-in **Starter Config** is modeled around a 5-stage GitHub issue workflow inspired by Matt Pocock (`Grill → To Spec → To Tickets → Implement`), extended with a `Ship` stage. You handle the high-leverage product and architecture decisions up front, then hand the ticket backlog to Hopper to run the `Implement → Ship` loop autonomously:

```mermaid
flowchart LR
    G["Grill"] --> S["To Spec"] --> T["To Tickets"]
    T --> I

    subgraph Hopper ["Automated by Hopper"]
        direction LR
        I["Implement"] --> C["Checks & Tests"] --> R["Review & Verify"] --> P["Ship"]
    end
```

---

## How It Works

Each execution of a Pipeline against a GitHub issue is a **Run**. Hopper fetches the issue (and its parent issue, if it is a sub-issue), injects it automatically into prompt turns, executes each Step in order, forwards configured summaries and command results via **Run Context**, and persists every Step, retry, and Outcome Handler progressively to a local SQLite Run Store.

```mermaid
flowchart TD
    GH["GitHub Issue #42 + Parent Issue"] --> Prompt["Prompt Step (agy acp)"]
    Prompt -->|"addToContext: summarize / shared session"| Ctx["Run Context"]
    Prompt --> Cmd["Command Step (/bin/sh)"]
    Cmd -->|"exit 0 (onSuccess)"| Next["Continue / Jump / Stop"]
    Cmd -->|"non-zero (onFail)"| Fix["Outcome Handler: Fix Prompt"]
    Fix -->|"then: retry (up to maxRetries)"| Cmd
    Next --> Store["SQLite Run Store (hopper runs)"]
```

---

## Quick Start

```bash
# 1. Install the standalone hopper binary
curl -fsSL https://raw.githubusercontent.com/robertsamarji/hopper/main/install.sh | sh

# 2. Verify gh & agy, sign in, and scaffold hopper.json + .hopper/prompts/
hopper setup

# 3. Run the default Pipeline against a single GitHub issue (attended)
hopper issue 42

# 4. Preview which open issues match your Flow Filter, then run them sequentially
hopper flow --dry-run
hopper flow

# 5. Inspect past Runs, Step outputs, and summaries in the interactive TUI
hopper runs
```

> [!TIP] Already ran `hopper setup` in another repo? Run `hopper init` inside any new project to scaffold a Starter Config with live model selection and script auto-detection.

---

## Prerequisites & Installation

### Supported Platforms

- **macOS 13.0 (Ventura) or later** — Apple Silicon (`darwin-arm64`) and Intel (`darwin-x64`), Developer ID signed and Apple notarized.
- **Linux (glibc)** — `linux-x64` and `linux-arm64`.

Windows and Alpine/musl Linux are not supported in v1.

### Required External CLIs

Hopper detects missing binaries and prints install guidance rather than auto-installing them:

- **GitHub CLI (`gh`)** — used for `gh auth` session discovery and GitHub operations in prompts:
  - **macOS**: `brew install gh` (or see [cli.github.com](https://cli.github.com))
  - **Linux**: follow the [GitHub CLI Linux install guide](https://github.com/cli/cli/blob/trunk/docs/install_linux.md)
- **Antigravity CLI (`agy >= 1.6.4`)** — required for any Pipeline containing prompt Steps or prompt Outcome Handlers (command-only Pipelines skip `agy` preflight):
  ```bash
  curl -fsSL https://antigravity.google/cli/install.sh | bash
  ```
  Ensure `~/.local/bin` is on your `PATH` (for example, `export PATH="$HOME/.local/bin:$PATH"`).
- **Git** — `hopper issue` and `hopper flow` resolve the target repository from your `origin` remote on `github.com`.

### Installation

**Installation** downloads the standalone `hopper` binary from GitHub Releases, verifies its SHA-256 checksum against `checksums.txt`, atomically replaces any existing binary at `~/.local/bin/hopper`, and never modifies your shell rc files:

```sh
curl -fsSL https://raw.githubusercontent.com/robertsamarji/hopper/main/install.sh | sh
```

| Environment Variable | Default | Description |
| --- | --- | --- |
| `HOPPER_VERSION` | Latest stable release | Pin a specific release version (`0.1.0` or `v0.1.0`). |
| `HOPPER_INSTALL_DIR` | `~/.local/bin` | Override the target installation directory. |

If `~/.local/bin` is not already on your `PATH`, add `export PATH="$HOME/.local/bin:$PATH"` to your shell profile.

### Upgrading & Uninstalling

- Run `hopper upgrade` to update to the latest stable release (or `--to <version>` for a specific release/prerelease). Standalone binaries also run a non-blocking, cached 24-hour update check on TTYs (skipped when `CI` is set or `HOPPER_NO_UPDATE_CHECK=1`).
- Run `hopper uninstall` to remove the binary and update cache (with separate interactive prompts — or `--purge` — to also remove the **Credentials Store** and Run Store).

See [CLI Reference](#cli-reference) for full `upgrade` and `uninstall` flags.

---

## Setup & Authentication

Run interactive **Setup** once on your machine to check `gh` and `agy`, configure GitHub auth, sign in to Antigravity, and (if inside a git repo without `hopper.json`) optionally scaffold a Starter Config:

```bash
hopper setup
```

Check readiness anytime (safe for scripts and CI — exits `0` when ready, `1` otherwise):

```bash
hopper setup --status
```

### GitHub Authentication Precedence

Hopper targets `github.com` only in v1. Tokens saved by `hopper setup` live in the Credentials Store at `$XDG_DATA_HOME/hopper/credentials.json` (fallback `~/.local/share/hopper/credentials.json`, permissions `0600`).

Hopper resolves GitHub authentication in this exact order (first non-empty value wins):

1. `HOPPER_GH_TOKEN` in the shell environment
2. `HOPPER_GH_TOKEN` in `<git-root>/.env` (fallback `<cwd>/.env`; Hopper reads **only** `HOPPER_GH_TOKEN` from `.env` and ignores `GH_TOKEN` / `GITHUB_TOKEN` in `.env`)
3. Stored token in the Credentials Store
4. `GH_TOKEN` in the shell environment
5. `GITHUB_TOKEN` in the shell environment
6. Active `gh auth` session (`github.com`)

When Hopper resolves a token from sources 1–5, it injects `GH_TOKEN` into child shell commands and `agy` sessions so `gh` commands inside Steps authenticate consistently. For headless/CI environments, set `HOPPER_GH_TOKEN` or pipe a PAT with `printf '%s' "$TOKEN" | hopper setup --github-token-stdin`.

#### Required GitHub PAT Permissions

Create personal access tokens at [github.com/settings/tokens](https://github.com/settings/tokens):

| Token Type | Required Permissions |
| --- | --- |
| **Classic PAT** | `repo` (or `public_repo` for public repositories only) |
| **Fine-grained PAT** | `Metadata: Read-only`, `Issues: Read and write` (or `Read-only` if your Pipeline never edits issues), `Pull requests: Read and write`, `Contents: Read and write` |

### Antigravity Authentication

Antigravity authentication is delegated entirely to `agy login` and `agy login --status` — Hopper never stores an Antigravity API key.

- On SSH or headless machines, run `hopper setup --no-browser` to forward `--no-browser` to `agy login`.
- To switch Antigravity accounts, run `agy login` directly.

---

## Starter Config (`hopper init`)

Run `hopper init` (or accept Step 4 of `hopper setup`) to scaffold a ready-to-use `hopper.json` and 9 self-contained prompt files under `.hopper/prompts/` (no repo skills or slash commands required).

During `hopper init`, Hopper:

1. Explains the tradeoffs between `isolated` and `shared` **Conversation Modes** and asks which Pipeline to set as `defaultPipeline`.
2. Queries your live `agy models` catalog so you choose exact valid slugs for your primary model and (for `isolated`) summarizer model.
3. Auto-detects `check`/`lint`, `typecheck`, and `test` scripts from `package.json` if present (falling back to `bun run check`, `bun run typecheck`, `bun test`), and configures `workspace.mode: "worktree"` with lockfile-detected `workspace.setup` (`bun.lock`/`bun.lockb`, `pnpm-lock.yaml`, `yarn.lock`, `package-lock.json`, or `package.json`, falling back to `{ "mode": "none" }`).

### Language-Agnostic by Design

Hopper itself has **zero** dependency on Bun or TypeScript — command Steps run any `/bin/sh` command. Only `hopper init`'s script auto-detection inspects `package.json`. For Python, Go, Rust, Ruby, or any other stack, scaffold with `hopper init` and swap the `check`, `typecheck`, `test`, and `final-checks` commands in `hopper.json`:

```json
"command": "ruff check . && mypy . && pytest"
```

```json
"command": "golangci-lint run && go test ./..."
```

```json
"command": "cargo clippy --all-targets -- -D warnings && cargo test"
```

### Included Pipelines: `isolated` vs. `shared`

The Starter Config declares **both** Pipelines in `hopper.json` so you can switch at runtime with `--pipeline`:

| Aspect | `implement-and-ship-isolated` (Default) | `implement-and-ship-shared` |
| --- | --- | --- |
| **Conversation Mode** | `isolated` — fresh `agy` conversation per prompt Step | `shared` — single `agy` conversation reused across the Run |
| **Context Handoff** | Explicit `summarize` follow-up turn after each prompt Step | Native `agy` conversation memory + auto-compaction |
| **Step Sequence** | `implement` → `check` → `typecheck` → `test` → `review-standards` → `review-spec` → `address-review` → `verify` → `final-checks` → `ship` (10 Steps) | `implement` → `check` → `typecheck` → `test` → `code-review` → `address-review` → `verify` → `final-checks` → `ship` (9 Steps) |
| **Review & Verify Style** | Fresh, unbiased review/verify sessions driven by Run Context | Parallel read-only sub-agents for `code-review` and a fresh sub-agent for `verify` |
| **Best For** | Strict context hygiene, clean separation between author and reviewer, predictable token budgets | Faster Runs with full in-session continuity and no separate summarizer turn |

Every command Step (`check`, `typecheck`, `test`, `final-checks`) attaches a `fix-checks.md` `onFail` prompt handler that inspects up to 12,000 characters of tail output and retries up to 2 times.

The final `ship` Step (`.hopper/prompts/ship.md`) creates a Conventional Commit on `<type>/ticket-{{issue.number}}`, refuses to stage secret files, pushes and opens/updates a PR referencing `Closes #{{issue.number}}` (plus the parent spec if it is the last open sub-issue), checks off verified issue checklist items, and merges the PR when zero acceptance criteria are `BLOCKED` (otherwise leaves the PR open). See [Agent Questions & Overnight Safety](#agent-questions--overnight-safety) for why `ship` uses `permissions: "dangerously-skip"` and how to customize it if you prefer manual PR merges.

---

## CLI Reference

### `hopper setup`

Configure credentials, verify `gh` and `agy`, and optionally scaffold a Starter Config. Mode flags (`--status`, `--reset`, `--github-token-stdin`) are mutually exclusive.

| Flag | Description |
| --- | --- |
| `--status` | Read-only 4-section readiness check (`gh`, `agy`, GitHub auth, Antigravity auth). Exits `0` if ready, `1` otherwise. CI-safe. |
| `--reset` | Clear the stored GitHub token from the Credentials Store (leaves `gh auth` and `agy login` untouched). |
| `--github-token-stdin` | Read a GitHub PAT from `stdin`, validate it live against GitHub, and save it to the Credentials Store. |
| `--no-browser` | Forward `--no-browser` to `agy login` during interactive Setup (SSH/headless machines). |

### `hopper init`

Scaffold a Starter Config (`hopper.json` and `.hopper/prompts/*.md`) into `<git-root>` (or `<cwd>` with confirmation outside git).

| Flag | Description |
| --- | --- |
| `-y`, `--yes` | Skip interactive prompts (required for writes in non-TTY environments). |
| `--dry-run` | Preview files, resolved models, and detected scripts without writing to disk. |
| `--force` | Overwrite existing Starter Config files. |
| `--default-pipeline <name>` | Set `defaultPipeline` (`isolated`, `implement-and-ship-isolated`, `shared`, or `implement-and-ship-shared`). |
| `--model <slug>` | Primary `agy` model slug (validated live against `agy models`). |
| `--summarizer-model <slug>` | Summarizer `agy` model slug for the `isolated` Pipeline (validated live against `agy models`). |

### `hopper issue <target>`

Execute a Pipeline against a single GitHub issue. `<target>` accepts an issue number (`42`), hash-prefixed number (`#42`), or same-repo GitHub issue URL (`https://github.com/<owner>/<repo>/issues/42`). Pull request URLs and cross-repo URLs are rejected.

```bash
hopper issue 42
hopper issue #42 --pipeline implement-and-ship-shared
hopper issue https://github.com/owner/repo/issues/42 --yes
```

| Flag | Description |
| --- | --- |
| `-p`, `--pipeline <name>` | Pipeline declared in `hopper.json` (defaults to `defaultPipeline`). |
| `-y`, `--yes` | Proceed without prompting if the issue is closed or excluded by your Flow Filter. Does **not** suppress mid-step Agent Questions. |
| `--in-place` | Run directly in the main repository checkout instead of an isolated worktree (cannot be combined with `--keep-worktree`). |
| `--keep-worktree` | Preserve the worktree after completion instead of removing it (valid only when the resolved Workspace mode is `worktree`). |

### `hopper flow`

Execute a **Flow** — running a Pipeline sequentially across all open GitHub issues matched by your Flow Filter (ordered by issue number ascending). Between Runs, Hopper re-checks issue eligibility for drift and refreshes the open queue so newly unblocked or newly labeled issues are discovered automatically.

```bash
# Always preview your queue first
hopper flow --dry-run

# Run up to 5 eligible issues overnight, continuing past single-issue failures
hopper flow --limit 5 --continue-on-error --yes
```

| Flag | Description |
| --- | --- |
| `-p`, `--pipeline <name>` | Pipeline declared in `hopper.json` (defaults to `defaultPipeline`). |
| `--dry-run` | Preview the eligible issue queue and exclusion breakdown without running Steps, `agy` preflight, or writing to the Run Store. |
| `--limit <n>` | Maximum number of Pipeline Runs to execute (`>= 1`). |
| `-y`, `--yes` | Skip the interactive start confirmation prompt (required in non-TTY mode). |
| `--continue-on-error` | Continue processing remaining issues after a non-systemic issue or Run failure (default is fail-fast; systemic GitHub auth or rate-limit errors still stop the Flow). |
| `--in-place` | Run directly in the main repository checkout instead of an isolated worktree (cannot be combined with `--keep-worktree`). |
| `--keep-worktree` | Preserve each Run's worktree after completion instead of removing it (valid only when the resolved Workspace mode is `worktree`). |

### `hopper runs`

List, inspect, and delete recorded Runs stored in the local Run Store. By default, `hopper runs` scopes to the current repository's `origin` (`owner/repo`), or shows all repositories when run outside a GitHub git repo.

In an interactive terminal (TTY, non-CI, without an explicit `--format`), `hopper runs` opens a full-screen keyboard-driven **OpenTUI** viewer with a live preview drawer and a collapsible Step/Outcome Handler/Agent Question detail accordion. When piped or given `--format`, it emits plain text or structured output (`--format json|yaml|md|toon`).

```bash
hopper runs                                # Launch interactive TUI for current repo
hopper runs --status failed --limit 10     # Filter Runs
hopper runs show <run-id>                  # Print full Run details to stdout
hopper runs show <run-id> --format json    # Structured JSON output
hopper runs delete <run-id> [<run-id>...]  # Delete one or more Runs
hopper runs delete --flow <flow-id> -y     # Delete all Runs from a Flow
```

#### `hopper runs` Flags

| Flag | Description |
| --- | --- |
| `--all` | Show Runs across all repositories (mutually exclusive with `--repo`). |
| `--repo <owner/repo>` | Filter Runs by repository (mutually exclusive with `--all`). |
| `--status <status>` | Filter by status (`running`, `succeeded`, `failed`, or `interrupted`). |
| `--issue <n\|#n>` | Filter by GitHub issue number. |
| `--pipeline <name>` | Filter by Pipeline name. |
| `--flow <flow-id>` | Filter by exact Flow ID. |
| `--trigger <trigger>` | Filter by trigger (`issue` or `flow`). |
| `--limit <n>` | Maximum number of Runs to return (unlimited when omitted). |
| `--format <fmt>` | Output format (`json`, `yaml`, `md`, `toon`); disables the interactive TUI. |

#### `hopper runs delete` Flags

| Flag | Description |
| --- | --- |
| `--flow <flow-id>` | Delete all Runs belonging to a Flow ID (mutually exclusive with `<run-id...>`). |
| `-y`, `--yes` | Delete without confirmation prompt. |

#### Interactive TUI Keybindings

| View | Keys | Action |
| --- | --- | --- |
| **List** | `j` / `k`, `↑` / `↓`, `PgUp` / `PgDn`, `g` / `G`, `Home` / `End` | Navigate Runs |
| **List** | `Enter` | Open highlighted Run detail view |
| **Detail** | `j` / `k`, `↑` / `↓`, `Ctrl+d` / `Ctrl+u`, `PgUp` / `PgDn` | Scroll detail lines |
| **Detail** | `Tab` / `Shift+Tab` or `]` / `[` | Jump to next / previous collapsible node |
| **Detail** | `Enter` / `Space`, `l` / `→`, `h` / `←` | Toggle, expand, or collapse / jump to parent |
| **Detail** | `e` / `c` | Expand all / collapse all nodes |
| **Detail** | `Esc` / `Backspace` | Return to Run list |
| **Both** | `d` / `F4` (then `y` or `n` / `Esc`) | Delete Run with confirmation |
| **Both** | `r` | Reload Runs from the Run Store |
| **Both** | `q` | Quit |

### `hopper upgrade`

Upgrade the standalone binary with SHA-256 verification and atomic replacement (refuses `bun link` dev installs).

| Flag | Description |
| --- | --- |
| `--to <version>` | Install a specific release version, including downgrades and prereleases (e.g., `0.2.0`, `v0.2.0`, `v0.2.0-rc.1`). |
| `--check` | Check for updates without downloading or modifying the binary (mutually exclusive with `--to` and `--force`). |
| `--force` | Reinstall even if already running the target version. |

### `hopper uninstall`

Remove the standalone binary and Hopper's cache directory (`$XDG_CACHE_HOME/hopper/`). Never touches `gh`, `agy`, project `.env` files, or shell rc files.

| Flag | Description |
| --- | --- |
| `--purge` | Also remove the Credentials Store (`$XDG_DATA_HOME/hopper/`), Run Store, and preserved worktrees (`$XDG_STATE_HOME/hopper/`). |
| `-y`, `--yes` | Skip interactive confirmation prompts (required in non-TTY execution). |

---

## Configuring `hopper.json`

Hopper looks for a single project-scoped config file at `<git-root>/hopper.json` (fallback `<cwd>/hopper.json` outside git). By design, **there are no hidden defaults and no global config merges** — every setting is explicit in `hopper.json` so your team can read the file and know exactly what will run.

### JSON Schema & Editor Autocomplete

Hopper publishes a Draft 2020-12 JSON Schema generated directly from `@hopper/core`'s Zod v4 schema at `schemas/hopper.v1.schema.json`. Add `"$schema"` at the root of `hopper.json` for editor autocomplete and inline validation:

- **Tracks `main` (recommended):** `https://raw.githubusercontent.com/robertsamarji/hopper/main/schemas/hopper.v1.schema.json`
- **Release-pinned immutable URL:** `https://github.com/robertsamarji/hopper/releases/download/v<x.y.z>/hopper.v1.schema.json`

<details>
<summary><strong>View a complete, schema-valid <code>hopper.json</code> example</strong></summary>

Replace `<primary-model-slug>` and `<summarizer-model-slug>` with exact model slugs from `agy models`:

```json
{
  "$schema": "https://raw.githubusercontent.com/robertsamarji/hopper/main/schemas/hopper.v1.schema.json",
  "version": 1,
  "defaultPipeline": "implement-and-ship",
  "workspace": {
    "mode": "worktree",
    "baseBranch": {
      "mode": "auto"
    },
    "copyFiles": [],
    "setup": {
      "mode": "command",
      "command": "bun install --frozen-lockfile",
      "timeoutSeconds": 300
    },
    "cleanup": "on-success",
    "requireCleanExit": true
  },
  "flow": {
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
    "excludeIssueTypes": {
      "mode": "none"
    }
  },
  "pipelines": {
    "implement-and-ship": {
      "conversation": "isolated",
      "steps": [
        {
          "name": "implement",
          "type": "prompt",
          "model": "<primary-model-slug>",
          "permissions": "auto",
          "timeoutSeconds": 1200,
          "prompt": {
            "source": "file",
            "path": ".hopper/prompts/implement.md"
          },
          "addToContext": {
            "mode": "summarize",
            "model": "<summarizer-model-slug>",
            "timeoutSeconds": 120
          }
        },
        {
          "name": "test",
          "type": "command",
          "command": "bun test",
          "timeoutSeconds": 300,
          "addToContext": {
            "mode": "basic"
          },
          "onSuccess": {
            "action": "continue"
          },
          "onFail": {
            "action": "prompt",
            "model": "<primary-model-slug>",
            "permissions": "auto",
            "timeoutSeconds": 300,
            "prompt": {
              "source": "inline",
              "text": "Fix the failing tests for issue #{{issue.number}}."
            },
            "maxOutputChars": 12000,
            "then": {
              "action": "retry",
              "maxRetries": 2
            }
          }
        },
        {
          "name": "ship",
          "type": "prompt",
          "model": "<primary-model-slug>",
          "permissions": "dangerously-skip",
          "timeoutSeconds": 600,
          "prompt": {
            "source": "file",
            "path": ".hopper/prompts/ship.md"
          },
          "addToContext": {
            "mode": "none"
          }
        }
      ]
    }
  }
}
```

</details>

### Workspace (`worktree` vs `in-place`)

Every `hopper.json` requires a top-level `workspace` object selecting how each **Run** executes:

- **`"mode": "worktree"` (recommended)**: Before executing **Steps**, Hopper resolves the base branch, runs `git fetch origin <base>` and `git worktree prune`, creates a detached linked worktree at `$XDG_STATE_HOME/hopper/worktrees/<owner>-<repo>/<run-slug>` pointing at `origin/<base>`, copies any present `copyFiles`, and runs `setup`. Every command **Step** and `agy` turn executes inside the worktree with `HOPPER_WORKSPACE_MODE=worktree` and `HOPPER_BASE_BRANCH=<base>` set, and `agy` receives `--add-dir <gitCommonDir>` so sandboxed `auto` turns can run `git status` and `git diff` without accessing your main checkout.
- **`"mode": "in-place"`**: Opt-out mode that executes directly in the main repository checkout with `HOPPER_WORKSPACE_MODE=in-place` (without setting `HOPPER_BASE_BRANCH`), skipping worktree creation and post-**Run** git hygiene checks.

| Field (`worktree` only) | Options | Behavior |
| --- | --- | --- |
| `baseBranch` | `{ "mode": "auto" }` or `{ "mode": "branch", "name": "<branch>" }` | Resolves `origin/HEAD` → GitHub default branch → `"main"` in `auto` mode, or pins an explicit branch on `origin`. |
| `copyFiles` | `string[]` (e.g., `[".env.local"]`) | Project-relative files or directories copied from the main checkout before `setup` (missing entries are skipped with a notice; path traversal and symlink escapes are rejected). |
| `setup` | `{ "mode": "none" }` or `{ "mode": "command", "command": "...", "timeoutSeconds": 300 }` | Optional `/bin/sh -c` bootstrap command executed in the new worktree before the first **Step**. |
| `cleanup` | `"on-success"` \| `"always"` \| `"never"` | Controls when clean, remote-safe worktrees (and their local ticket branches) are removed. Hopper **never** deletes dirty or unpushed worktrees, even under `"always"`. |
| `requireCleanExit` | `true` \| `false` | When `true`, marks a **Run** as `failed` if the worktree exits with uncommitted changes or unpushed commits relative to `origin/<base>` or upstream. |

When Hopper preserves a worktree (dirty/unpushed exit, failed **Run** under `"on-success"`, `cleanup: "never"`, or `--keep-worktree`), it prints the exact path and removal command (`git worktree remove <path>`). Inspect or rescue your changes there, then run `git worktree remove <path>` (or `git worktree remove --force <path>` to discard dirty changes).

### Conversation Modes

Every Pipeline declares `"conversation": "isolated" | "shared"`:

- **`isolated`**: Every prompt Step runs in a fresh `agy acp` session. Each prompt Step **must** declare `addToContext`:
  - `{ "mode": "none" }` — discard output after the Step.
  - `{ "mode": "summarize", "model": "<slug>", "timeoutSeconds": 120 }` — runs a built-in handoff summarization turn and appends the summary (plus any Agent Question Q&A) to Run Context for subsequent prompt Steps.
- **`shared`**: Prompt Steps share one `agy acp` conversation across the Run, relying on `agy`'s built-in auto-compaction. Prompt Steps **must omit** `addToContext` (command Step `addToContext` entries since the previous prompt turn are still delivered incrementally).

### Prompt Steps

Each prompt Step requires:

| Field | Description |
| --- | --- |
| `name` | Unique Step name within the Pipeline. |
| `type` | `"prompt"`. |
| `model` | Exact case-sensitive slug from `agy models` (models encode their own reasoning/thinking tier). |
| `permissions` | `"plan"`, `"accept-edits"`, `"auto"`, or `"dangerously-skip"`. |
| `timeoutSeconds` | Positive integer (`>= 1`). Active execution time — pauses while awaiting human input on a mid-step Agent Question. |
| `prompt` | `{ "source": "inline", "text": "..." }` or `{ "source": "file", "path": "relative/path.md" }` (must stay inside the project root). |
| `addToContext` | Required on `isolated` Pipelines (`none` or `summarize`); forbidden on `shared` Pipelines. |

Payloads whose trimmed text starts with `/` are automatically wrapped in `<hopper-prompt>` so leading slashes never trigger `agy` slash commands unintentionally.

### Command Steps & Outcome Handlers

Each command Step runs via `/bin/sh -c <command>` with a wall-clock `timeoutSeconds` and requires explicit `addToContext`, `onSuccess`, and `onFail` fields:

- **`addToContext`**:
  - `{ "mode": "none" }` — omit from Run Context.
  - `{ "mode": "basic" }` — record command, attempts, and exit code/outcome.
  - `{ "mode": "full", "maxOutputChars": 12000 }` — also include redacted, tail-truncated `stdout`/`stderr`.
- **Outcome Handler actions**:

| Action | Allowed In | Behavior |
| --- | --- | --- |
| `{ "action": "continue" }` | `onSuccess`, `then` | Proceed to the next Step. |
| `{ "action": "stop", "outcome": "success" \| "fail" }` | `onSuccess`, `onFail`, `then` | End the Run immediately with the specified outcome. |
| `{ "action": "retry", "maxRetries": <n> }` | `onFail`, `onFail.*.then` | Re-run the command Step up to `maxRetries` times. |
| `{ "action": "jump", "target": "<step-name>", "maxJumps": <n> }` | `onSuccess`, `onFail`, `then` | Jump forward or backward to another Step in the same Pipeline (bounded by `maxJumps`). |
| `{ "action": "prompt", "model", "permissions", "timeoutSeconds", "prompt", "maxOutputChars", "then" }` | `onSuccess`, `onFail` | Run an agent prompt (with redacted tail output up to `maxOutputChars`), then execute `then`. |
| `{ "action": "command", "command", "timeoutSeconds", "then" }` | `onSuccess`, `onFail` | Run a follow-up shell command (stops the Run if the handler command itself fails), then execute `then`. |

### Template Variables & Automatic Issue Context

- **Template variable**: `{{issue.number}}` is substituted in inline prompts, prompt files, and shell commands.
- **Automatic XML injection**: You do not need to write boilerplate prompts telling the agent to fetch the ticket. On prompt turns, Hopper automatically injects:
  - `<hopper-issue>` containing the issue's number, URL, state, Issue Type, title, Labels, body, and all paginated comments.
  - `<hopper-parent-issue>` whenever the target issue is a native GitHub sub-issue.
  - `<hopper-run-context>` containing ordered `<step-context>` blocks from prior Steps (summaries, Agent Question Q&A, and command outcomes).
  - Triggering command output XML inside prompt Outcome Handlers.
- **Secret redaction**: Hopper automatically redacts detected secrets before writing Run Context or persisting Run Store records.

### Flow Filter

The top-level `flow` object controls which open GitHub issues are eligible for `hopper flow` and triggers exclusion warnings on `hopper issue`:

| Field | Options | Behavior |
| --- | --- | --- |
| `includeLabels` | `{ "mode": "all" }`, `{ "mode": "match-all", "labels": [...] }`, `{ "mode": "match-any", "labels": [...] }` | Controls which **Labels** an issue must have to be included (case-insensitive). |
| `excludeLabels` | `{ "mode": "none" }`, `{ "mode": "any", "labels": [...] }` | Excludes issues carrying any matching Label. Always takes precedence over `includeLabels`. |
| `skipParentIssues` | `true` \| `false` | When `true`, skips issues that have native GitHub sub-issues (useful for skipping parent Spec/Epic issues so Hopper works only their child tickets). |
| `skipBlockedIssues` | `true` \| `false` | When `true`, skips issues that have open native GitHub `blockedBy` dependencies. |
| `excludeIssueTypes` | `{ "mode": "none" }`, `{ "mode": "any", "types": [...] }` | Excludes issues matching native GitHub **Issue Types** (for example, `["Epic", "Feature"]`). |

### Validation Phases

Every `hopper issue` and `hopper flow` invocation validates your configuration before executing a single Step:

1. **Discovery & UTF-8 read** — locates `hopper.json` at `<git-root>` (or `<cwd>`).
2. **Strict JSON parse & `version: 1` gate** — rejects malformed JSON and unsupported versions.
3. **Static schema & referential integrity** — strict object keys (`additionalProperties: false`), `defaultPipeline` exists, unique Step names, valid non-self `jump.target`, no duplicate or overlapping Flow Filter Labels/Issue Types, lexical prompt path and `workspace.copyFiles` containment.
4. **Local filesystem preflight** — resolves symlinks to verify every prompt file stays inside the project root, exists, and is non-empty UTF-8.
5. **Live `agy` preflight** (selected Pipeline only; skipped for command-only Pipelines and `hopper flow --dry-run`) — verifies `agy >= 1.6.4`, active `agy login`, and exact `agy models` slug matches.

---

## Agent Questions & Overnight Safety

### Mid-Step Agent Questions

Sometimes an agent raises a structured **Agent Question** mid-turn to clarify an ambiguity:

- **Attended (`hopper issue <n>` in a local TTY)**: Hopper pauses the active Step timer and renders the question inline in your terminal (single-select, multi-select, optional "Other" free text, Skip, or `Esc`/`Ctrl-C` to cancel). Your answer is delivered back to the agent and recorded in Run Context and the Run Store.
- **Unattended (`hopper flow`, CI, or non-TTY)**: Hopper never guesses or auto-accepts. It fails that issue's Run cleanly with `unattended-agent-question` and instructs you to inspect or run `hopper issue <n>` interactively.

### Permission Modes & Tool Denials

| Mode | Behavior | Recommended Use |
| --- | --- | --- |
| `plan` | Read-only ACP mode; stock `agy` denies shell commands (including `git` and `gh`). | Pure analysis or planning Steps. |
| `accept-edits` | Auto-accepts file edits inside the workspace. | Focused code-editing Steps that do not need shell tools. |
| `auto` | Runs edits and shell commands (`git`, `gh`, test runners) inside `agy`'s OS sandbox. | Default for `implement`, `review`, `verify`, and fix handlers. |
| `dangerously-skip` | Spawns `agy acp --dangerously-skip-permissions`, bypassing the OS sandbox. | Steps that require outbound network access blocked by the sandbox (such as `git push` and `gh pr create` in `ship`). |

If `agy` requests an interactive tool permission that is not allowed by the configured mode, Hopper auto-rejects the request and fails the turn with `permission-denied` instead of silently succeeding.

> [!WARNING] **Running Overnight Safely:** In the Starter Config, the `ship` Step uses `permissions: "dangerously-skip"` so it can push branches and open/merge PRs via `gh`. Before running `hopper flow` unattended overnight:
>
> 1. Keep `workspace.mode: "worktree"` with `requireCleanExit: true` and `cleanup: "on-success"` so overnight **Flows** never collide with your main checkout and never silently lose uncommitted or unpushed work.
> 2. Preview your queue with `hopper flow --dry-run` and start small with `--limit 1` or `--limit 3`.
> 3. Protect your default branch (`main`) with required status checks and/or pull request reviews on GitHub.
> 4. If you want to wake up to **open PRs for human review** instead of auto-merged PRs, edit `.hopper/prompts/ship.md` to remove the merge section (Section 6).
> 5. Keep secrets out of the repo (the Starter Config's `ship.md` refuses to commit `.env*`, keys, or credentials, and Hopper redacts secrets from Run Context and the Run Store).

---

## Local Data & Paths

Hopper follows XDG Base Directory conventions for all machine-local state:

| Store | Default Path | Override Env Var | Contents |
| --- | --- | --- | --- |
| **Credentials Store** | `~/.local/share/hopper/credentials.json` (`0600`) | `XDG_DATA_HOME` | Optional GitHub PAT saved via `hopper setup` |
| **Run Store** | `~/.local/state/hopper/runs.db` (`0600`, SQLite WAL) | `XDG_STATE_HOME` | Persisted Runs, Steps, Outcome Handlers, Agent Questions, and Flow links |
| **Worktrees** | `~/.local/state/hopper/worktrees/` (`0700`) | `XDG_STATE_HOME` | Isolated per-Run linked git worktrees (cleaned automatically when clean/remote-safe, or preserved for inspection) |
| **Update Cache** | `~/.cache/hopper/update-check.json` | `XDG_CACHE_HOME` | Cached 24-hour GitHub Release check for standalone binaries |

---

## Current Scope & Limitations (v1)

- **Agent runtime**: Supports Google Antigravity CLI (`agy >= 1.6.4`) only.
- **Git host**: Targets `github.com` only (GitHub Enterprise Server, `GH_HOST`, and cross-repo issue targets are not supported).
- **Platforms**: macOS (`darwin-arm64`, `darwin-x64`) and glibc Linux (`linux-x64`, `linux-arm64`) only (no Windows or Alpine/musl).
- **Template variables**: Only `{{issue.number}}` is expanded; rich issue fields, comments, and parent issues are injected automatically via XML.
- **Config validation**: No standalone `hopper validate` command — validation runs automatically on `hopper issue` and `hopper flow` (and `hopper flow --dry-run` validates everything except live `agy` preflight).
- **Unattended Flows**: `hopper flow` always runs unattended for mid-step Agent Questions; use `hopper issue <n>` for interactive turns.

---

## Contributing & License

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for monorepo setup, scripts, testing, and releasing, and review [GLOSSARY.md](GLOSSARY.md) and [CODING_STANDARDS.md](CODING_STANDARDS.md) before opening a pull request.

Licensed under the [MIT License](LICENSE).
