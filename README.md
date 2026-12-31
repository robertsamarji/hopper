# Hopper

[![GitHub Release](https://img.shields.io/github/v/release/robertsamarji/hopper)](https://github.com/robertsamarji/hopper/releases) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE) [![Platforms](<https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20(glibc)-lightgrey>)](https://hopper-two-weld.vercel.app/docs/quick-start#prerequisites)

**Compose your own software factory. Run configurable Pipelines of shell commands and AI agent prompts against GitHub issues — even while you sleep.**

Hopper is a standalone CLI that turns your engineering process into explicit, repeatable **Pipelines** declared in a version-controlled **Hopper Config** (`hopper.json`). Combine focused AI agent prompt **Steps** with deterministic shell command **Steps** and self-healing **Outcome Handlers**, then execute a single **Run** (`hopper issue 42`) or an unattended **Flow** across your eligible backlog (`hopper flow`).

> [!NOTE] **v1 Stack:** Hopper targets **GitHub (`github.com`)** and **Google Antigravity CLI (`agy >= 1.6.4`)** on **macOS** (`arm64`, `x64`) and **glibc Linux** (`x64`, `arm64`). Your project itself can use any language or toolchain.

---

## Automating `Implement → Ship`

You handle the high-leverage product and architecture decisions up front, then hand the eligible backlog to Hopper to run the `Implement → Ship` **Pipeline** autonomously:

```mermaid
flowchart LR
    G["Grill"] --> S["To Spec"] --> T["To Tickets"]
    T --> I

    subgraph Hopper ["Automated by Hopper"]
        direction LR
        I["Implement"] --> C["Checks & Tests"] --> R["Review & Verify"] --> P["Ship"]
    end
```

- **Deterministic shell gates & self-healing retries**: Run linters, type-checkers, and tests as real shell command **Steps**, feeding failures into prompt **Outcome Handlers** that fix and retry automatically.
- **Explicit context & permissions**: Choose `isolated` or `shared` **Conversation Modes** and per-**Step** **Permission Modes**, with **Issue Preambles** and **Run Context** injected automatically.
- **Isolated Workspaces & overnight safety**: Execute each **Run** in a clean `git worktree` **Workspace**, guard unattended **Flows** with **Flow Filters** and `unattended-agent-question` fail-safes, and inspect everything in the local SQLite **Run Store** (`hopper runs`).

---

## Quick Start

```bash
# 1. Install the standalone hopper binary
curl -fsSL https://raw.githubusercontent.com/robertsamarji/hopper/main/install.sh | sh

# 2. Verify gh & agy, sign in, and scaffold a Starter Config (hopper.json + .hopper/prompts/)
hopper setup

# 3. Execute the default Pipeline against a single GitHub issue (attended)
hopper issue 42

# 4. Preview which open issues match your Flow Filter, then run them sequentially
hopper flow --dry-run
hopper flow

# 5. Inspect past Runs, Step outputs, and summaries in the interactive TUI
hopper runs
```

Follow the full walkthrough in the [Quick Start guide](https://hopper-two-weld.vercel.app/docs/quick-start).

> [!TIP] Already completed **Setup** in another repository? Run `hopper init` inside any new project to scaffold a **Starter Config** with live `agy` model selection and script auto-detection.

---

## Documentation

Full documentation lives at **[hopper-two-weld.vercel.app](https://hopper-two-weld.vercel.app)**:

| Section | Start Here | What You'll Find |
| --- | --- | --- |
| **Quick Start** | [Quick Start](https://hopper-two-weld.vercel.app/docs/quick-start) | End-to-end **Installation**, **Setup**, first **Run**, bounded **Flow**, and `hopper runs` inspection in 5 steps. |
| **Learn** | [Why Hopper](https://hopper-two-weld.vercel.app/docs/learn/why-hopper) | Ordered conceptual guides covering **Pipelines**, **Steps**, **Outcome Handlers**, **Conversation Modes**, **Preflight**, **Flows**, the **Run Store**, and **Starter Config**. |
| **Guides** | [Run Overnight Flows Safely](https://hopper-two-weld.vercel.app/docs/guides/run-overnight-flows-safely) | Task recipes for overnight safety, [non-JS stacks](https://hopper-two-weld.vercel.app/docs/guides/configure-non-js-stacks) (Python, Go, Rust), [customizing Starter Config](https://hopper-two-weld.vercel.app/docs/guides/customize-starter-config), [headless & CI Setup](https://hopper-two-weld.vercel.app/docs/guides/headless-and-ci-setup), [Slash Commands & skills](https://hopper-two-weld.vercel.app/docs/guides/use-slash-commands-and-skills), and [debugging failed Runs](https://hopper-two-weld.vercel.app/docs/guides/debug-failed-runs). |
| **Reference** | [CLI Overview](https://hopper-two-weld.vercel.app/docs/reference/cli/overview) | Authoritative lookup for all CLI commands and flags, [`hopper.json`](https://hopper-two-weld.vercel.app/docs/reference/config/hopper-json), [Environment & Paths](https://hopper-two-weld.vercel.app/docs/reference/environment-and-paths), and [Templates & XML](https://hopper-two-weld.vercel.app/docs/reference/templates-and-xml). |

AI coding agents can read the docs directly via [`/llms.txt`](https://hopper-two-weld.vercel.app/llms.txt) and [`/llms-full.txt`](https://hopper-two-weld.vercel.app/llms-full.txt).

---

## Contributing & License

Contributions are welcome:

- Read [CONTRIBUTING.md](CONTRIBUTING.md) for monorepo setup, development commands, testing, and releasing.
- Follow [GLOSSARY.md](GLOSSARY.md) for canonical domain terminology and [CODING_STANDARDS.md](CODING_STANDARDS.md) for code conventions before opening a pull request.

Licensed under the [MIT License](LICENSE).
