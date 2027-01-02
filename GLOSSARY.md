# Hopper

Hopper is a CLI tool (named after Grace Hopper) that runs configurable **Pipelines** of shell commands and AI agent prompts against GitHub issues and their sub-issues.

## Language

**Installation**: Putting the `hopper` executable onto a developer's machine. _Avoid_: Setup, onboarding

**Setup**: Configuring Hopper's local credentials, verifying its required external tools (`gh` and `agy`), and optionally scaffolding a **Starter Config** into the current project (distinct from standalone `hopper init`). _Avoid_: Installation

**Credentials Store**: The user-level store where **Setup** persists Hopper secrets across projects. _Avoid_: Config file, env file

**Hopper Config**: A project's configuration file declaring its **Pipelines**, default **Pipeline**, **Workspace**, and **Flow Filter**. _Avoid_: Settings, manifest, credentials store

**Starter Config**: A packaged, ready-to-use **Hopper Config** and its companion prompt files that Hopper scaffolds into a project. _Avoid_: Example config, template, preset, boilerplate

**Workspace**: The execution directory mode (`worktree` or `in-place`) declared in **Hopper Config** that determines whether each **Run** executes inside an ephemeral linked `git worktree` or directly in the main repository checkout. _Avoid_: Sandbox, workdir, checkout mode

**Pipeline**: A named ordered sequence of **Steps** that a project declares in its **Hopper Config** for working GitHub issues. _Avoid_: Workflow, script

**Conversation Mode**: A **Pipeline** setting (`isolated` or `shared`) that determines whether each prompt **Step** starts a fresh agent conversation or shares a single conversation across the **Run**; individual prompt **Steps** in a `shared` **Pipeline** may also override with `"conversation": "isolated"` to run in a fresh conversation. _Avoid_: Session mode, context mode, thread mode

**Step**: A single unit of work within a **Pipeline** — either an agent prompt or a shell command. _Avoid_: Task, job

**Outcome Handler**: A configured control-flow response on a command **Step** that defines what runs next after the command succeeds or fails. _Avoid_: Sub-step, hook, callback

**Permission Mode**: The per-turn execution policy (`plan`, `accept-edits`, `auto`, or `dangerously-skip`) configured on a prompt **Step** or prompt **Outcome Handler** to control which workspace edits and shell commands the agent may perform. _Avoid_: Sandbox mode, trust level, approval mode

**Slash Command**: An opted-in `agy` command (such as `/browser` or a local skill command) declared on a prompt **Step** or prompt **Outcome Handler** in **Hopper Config** to activate a specific agent capability for that turn. _Avoid_: Directive, macro, magic command, tool flag

**Agent Question**: A structured interactive question raised mid-turn by an agent during a prompt **Step** or prompt **Outcome Handler**, pausing the turn until it is answered, skipped, or cancelled. _Avoid_: Elicitation, clarification, interactive prompt, interrupt

**Preflight**: Hopper's ordered startup validation phases — config discovery, schema checks, prompt file verification, and live `agy` model checks — that must pass before a **Run** executes any **Step**. _Avoid_: Lint, dry run

**Run**: A single execution of a **Pipeline** against a GitHub issue, including its ordered **Step** executions and **Outcome Handlers**. _Avoid_: Execution, session, trace

**Issue Preamble**: The structured GitHub issue and parent-issue metadata automatically injected into prompt **Steps** and prompt **Outcome Handlers** during a **Run**. _Avoid_: Issue prompt, ticket header

**Flow**: A single execution of `hopper flow` that orchestrates sequential **Runs** across eligible open GitHub issues matched by the **Flow Filter**. _Avoid_: Batch, queue run, flow run

**Run Store**: The persisted store where Hopper records **Runs** for later inspection and deletion. _Avoid_: Run history, run log, cache

**Run Context**: The ordered log of **Step** summaries, direct prompt responses (`addToContext.mode: "response"`), resolved **Agent Question** exchanges, and command outcomes accumulated during a **Run** and forwarded to subsequent prompt **Steps** and prompt **Outcome Handlers** (full log on `isolated` turns — including per-step `"isolated"` overrides in `shared` **Pipelines** — and incremental entries since the prior shared prompt turn on `shared` turns). _Avoid_: History, memory, scratchpad

**Flow Filter**: The project-wide set of rules in **Hopper Config** that determines which open GitHub issues are eligible for `hopper flow` and triggers exclusion warnings on `hopper issue`. _Avoid_: Issue query, tag filter, pipeline filter

**Label**: A GitHub repository label attached to an issue, matched by a **Flow Filter** to include or exclude issues. _Avoid_: Tag

**Issue Type**: A GitHub classification assigned to an issue (such as `Bug`, `Task`, `Feature`, or `Epic`), distinct from **Labels**, that a **Flow Filter** can exclude. _Avoid_: Category, kind, issue tag
