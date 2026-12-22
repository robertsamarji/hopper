# Hopper

Hopper is a CLI tool (named after Grace Hopper) that runs configurable **Pipelines** of shell commands and AI agent prompts against GitHub issues and their sub-issues.

## Language

**Installation**:
Putting the `hopper` executable onto a developer's machine.
_Avoid_: Setup, onboarding

**Setup**:
Configuring Hopper's local credentials and verifying its required external tools (`gh` and `agy`).
_Avoid_: Installation, init

**Credentials Store**:
The user-level store where **Setup** persists Hopper secrets across projects.
_Avoid_: Config file, env file

**Hopper Config**:
A project's configuration file declaring its **Pipelines**, default **Pipeline**, and issue-filtering rules.
_Avoid_: Settings, manifest, credentials store

**Pipeline**:
A named ordered sequence of **Steps** that a project declares in its **Hopper Config** for working GitHub issues.
_Avoid_: Workflow, script

**Step**:
A single unit of work within a **Pipeline** — an agent prompt, shell commands, or both.
_Avoid_: Task, job
