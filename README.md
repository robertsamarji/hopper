# Hopper

Hopper is a CLI tool that runs configurable **Pipelines** of shell commands and AI agent prompts against GitHub issues and their sub-issues.

> [!NOTE]
>
> **Status:** **Installation**, **Setup**, upgrading (`hopper upgrade`), and uninstalling (`hopper uninstall`) are available now. `hopper.json` **Pipelines** and `hopper issue <n>` are upcoming.

## How It Works (Upcoming)

Define a project's **Pipeline** as an ordered sequence of **Steps** in `hopper.json` — combining AI agent `prompt` **Steps** and shell `run` **Steps** — and run it against a GitHub issue or iterate across a parent issue's sub-issues.

_The `hopper.json` schema and `hopper issue` CLI interface shown below are illustrative and subject to change._

```json
{
  "steps": [
    {
      "name": "implement",
      "prompt": "Read the GitHub issue, plan the change, and implement it with tests."
    },
    {
      "name": "verify",
      "run": ["bun run typecheck", "bun test"]
    },
    {
      "name": "open-pr",
      "prompt": "Review the diff and open a pull request referencing the issue."
    }
  ]
}
```

```bash
hopper issue 42
```

### Hopper Config JSON Schema

Hopper publishes a Draft 2020-12 JSON Schema for v1 **Hopper Config** (`hopper.json`) generated directly from `@hopper/core`'s canonical Zod v4 schema at `schemas/hopper.v1.schema.json`.

Add `"$schema"` at the root of your `hopper.json` for editor autocomplete and inline validation:

```json
{
  "$schema": "https://raw.githubusercontent.com/robertsamarji/hopper/main/schemas/hopper.v1.schema.json",
  "version": 1
}
```

- **Recommended `$schema` URL (tracks `main`):** `https://raw.githubusercontent.com/robertsamarji/hopper/main/schemas/hopper.v1.schema.json`
- **Release-pinned immutable URL (attached to every GitHub Release):** `https://github.com/robertsamarji/hopper/releases/download/v<x.y.z>/hopper.v1.schema.json`

#### What JSON Schema Enforces vs. Hopper Runtime Validation

- **Enforced structurally by JSON Schema:**
  - Top-level `version: 1` literal and optional root-only `"$schema"`
  - Strict objects (`additionalProperties: false`) rejecting unknown keys at every level
  - Discriminated unions across **Pipeline** `conversation` (`"isolated"` | `"shared"`), **Step** `type` (`"prompt"` | `"command"`), `prompt.source`, `addToContext.mode`, `onSuccess` / `onFail` / `then` **Outcome Handler** actions, and **Flow Filter** modes
  - Trimmed non-empty string patterns, non-blank string patterns, non-empty array `minItems`, and positive integer bounds (`>= 1`)
- **Enforced at runtime by Hopper:**
  - Cross-field referential rules: `defaultPipeline` exists in `pipelines`, `step.name` is unique within each **Pipeline**, `jump.target` resolves to a different **Step** in the same **Pipeline**, and **Flow Filter** **Labels** / **Issue Types** have no case-insensitive duplicates or include/exclude overlaps
  - Local `prompt.file` checks: project-root containment, file existence, and valid UTF-8 content
  - Live `agy` preflight: `agy` CLI availability, authentication, and exact `agy models` slug matching

## Prerequisites

### Supported Platforms

- **macOS 13.0 (Ventura) or later** — Apple Silicon (`darwin-arm64`) and Intel (`darwin-x64`), Developer ID signed and Apple notarized.
- **Linux (glibc)** — `linux-x64` and `linux-arm64`.

Alpine/musl Linux and Windows are not yet supported.

### Required External CLIs

Hopper detects missing external binaries and prints install instructions rather than auto-installing them.

- **GitHub CLI (`gh`)**:
  - **macOS**: `brew install gh` (or see [cli.github.com](https://cli.github.com))
  - **Linux**: follow the [GitHub CLI Linux install guide](https://github.com/cli/cli/blob/trunk/docs/install_linux.md)
- **Antigravity CLI (`agy` `>= 1.5.28`)**:
  ```bash
  curl -fsSL https://antigravity.google/cli/install.sh | bash
  ```
  Ensure `~/.local/bin` is on your `PATH` (for example, `export PATH="$HOME/.local/bin:$PATH"`).

## Installation

Install the standalone `hopper` binary:

```sh
curl -fsSL https://raw.githubusercontent.com/robertsamarji/hopper/main/install.sh | sh
```

By default, `install.sh` installs to `~/.local/bin/hopper`, verifies the download's SHA-256 digest against `checksums.txt`, atomically replaces any existing binary, and never modifies your shell rc files. If `~/.local/bin` is not already on your `PATH`, add `export PATH="$HOME/.local/bin:$PATH"` to your shell profile.

| Environment Variable | Default | Description |
| --- | --- | --- |
| `HOPPER_VERSION` | Latest stable release | Pin a specific release version (`0.1.0` or `v0.1.0`). |
| `HOPPER_INSTALL_DIR` | `~/.local/bin` | Override the target installation directory. |

### Upgrading

Run `hopper upgrade` to update to the latest stable GitHub Release with SHA-256 verification and atomic binary replacement:

```bash
hopper upgrade
```

| Flag | Description |
| --- | --- |
| `--to <version>` | Install a specific release version (supports downgrades and prereleases, e.g. `0.2.0`, `v0.2.0`, or `v0.2.0-rc.1`). |
| `--check` | Check for updates without downloading or modifying the binary. |
| `--force` | Reinstall even if already running the target version. |

Standalone binaries perform a non-blocking, cached 24-hour update check (stored in `$XDG_CACHE_HOME/hopper/update-check.json`, fallback `~/.cache/hopper/update-check.json`). Update notices are printed to `stderr` only on a TTY and are automatically skipped in CI (`CI` set) or when `HOPPER_NO_UPDATE_CHECK=1` is set.

### Uninstalling

Run `hopper uninstall` to remove the installed standalone binary and Hopper's update cache (`$XDG_CACHE_HOME/hopper/`) after interactive confirmation. It prompts separately before deleting the **Credentials Store**, and never touches `gh`, `agy`, project `.env` files, or shell rc files.

```bash
hopper uninstall
```

| Flag | Description |
| --- | --- |
| `--purge` | Also remove Hopper's **Credentials Store** (`$XDG_DATA_HOME/hopper/`, fallback `~/.local/share/hopper/`). |
| `-y`, `--yes` | Skip interactive confirmation prompts (required for non-TTY execution). |

## Setup

1. Run interactive **Setup** to verify `gh` and `agy`, configure GitHub authentication (preferring an active `gh auth` session or saving a validated personal access token to the **Credentials Store**), and sign in to Antigravity via `agy login`:
   ```bash
   hopper setup
   ```
2. Run a read-only readiness check anytime across `gh`, `agy`, GitHub auth, and Antigravity auth (exits `0` when ready, `1` otherwise):
   ```bash
   hopper setup --status
   ```

### Setup Commands & Flags

| Command | Description |
| --- | --- |
| `hopper setup` | Interactive **Setup** (requires a TTY). |
| `hopper setup --no-browser` | Interactive **Setup** forwarding `--no-browser` to `agy login` (for SSH or headless machines). |
| `hopper setup --status` | Read-only 4-section readiness check across `gh`, `agy`, GitHub auth, and Antigravity auth (CI/script safe). |
| `hopper setup --reset` | Clear the stored GitHub token from the **Credentials Store** (does not touch `gh auth` or `agy login`). |
| `hopper setup --github-token-stdin` | Non-interactive piped token write (`printf '%s' "$TOKEN" \| hopper setup --github-token-stdin`), validated live before saving. |

### GitHub Authentication & Precedence

Hopper targets `github.com` only in v1 (GitHub Enterprise Server and `GH_HOST` are not supported).

Tokens saved by `hopper setup` are stored in the **Credentials Store** at `$XDG_DATA_HOME/hopper/credentials.json` (fallback `~/.local/share/hopper/credentials.json`) with `0600` file permissions.

Hopper resolves GitHub authentication in the following order (first non-empty value wins):

1. `HOPPER_GH_TOKEN` in the shell environment
2. `HOPPER_GH_TOKEN` in `<git-root>/.env` (fallback `<cwd>/.env`; Hopper reads **only** `HOPPER_GH_TOKEN` from `.env` and ignores `GH_TOKEN` and `GITHUB_TOKEN` in `.env`)
3. Stored token in the **Credentials Store** (`$XDG_DATA_HOME/hopper/credentials.json`)
4. `GH_TOKEN` in the shell environment
5. `GITHUB_TOKEN` in the shell environment
6. Active `gh auth` session (`github.com`)

For CI and automation, set `HOPPER_GH_TOKEN` in the environment or pre-seed the **Credentials Store** with `hopper setup --github-token-stdin`.

#### Required GitHub PAT Permissions

Create tokens at [github.com/settings/tokens](https://github.com/settings/tokens):

| Token Type | Required Permissions |
| --- | --- |
| **Classic PAT** | `repo` (or `public_repo` for public repositories only) |
| **Fine-grained PAT** | `Metadata: Read-only`, `Issues: Read-only` (or `Read and write`), `Pull requests: Read and write`, `Contents: Read and write` |

### Antigravity Authentication

Antigravity authentication is delegated entirely to `agy login` and `agy login --status` — Hopper never stores an Antigravity API key.

- On SSH or headless machines, run `hopper setup --no-browser` to forward `--no-browser` to `agy login`.
- To switch Antigravity accounts, run `agy login` directly.

## Development

Requires **Bun 1.4.4+**. Contributors should review [GLOSSARY.md](GLOSSARY.md) for domain terminology and [CODING_STANDARDS.md](CODING_STANDARDS.md) for code standards before making changes.

### Structure

This is a monorepo managed with Bun workspaces and Turborepo.

```
.
├── packages/
│   ├── cli/          # Main CLI package
│   ├── core/         # Core functionality
│   └── utils/        # Shared utilities
├── package.json      # Root package.json
└── turbo.json        # Turborepo configuration
```

### Getting Started

```bash
# Install dependencies
bun install

# Run all packages in development mode
bun run dev

# Build all packages
bun run build

# Compile the standalone CLI binary
bun run build:binary

# Run tests
bun run test

# Type check
bun run typecheck

# Check formatting and lint rules
bun run check

# Auto-fix formatting and lint issues
bun run fix
```

### Local CLI Linking

Link the workspace CLI globally for zero-rebuild local execution against `packages/cli/src/index.ts`:

```bash
# Link `hopper` into ~/.bun/bin/hopper
bun run link

# Remove the global link
bun run unlink
```

If you also have a standalone binary installed at `~/.local/bin/hopper`, check `which hopper` to confirm which executable appears first on your `PATH`. As a safety guard, `hopper upgrade` and `hopper uninstall` refuse to modify `bun link` development installs.

### Scripts

- `dev` — Run all packages in development mode
- `build` — Build all packages
- `build:binary` — Compile the standalone `hopper` executable
- `link` — Link `packages/cli` globally via `bun link`
- `unlink` — Unlink `packages/cli` via `bun unlink`
- `test` — Run all tests via Turborepo
- `typecheck` — Type check all packages
- `check` — Check formatting and linting with Ultracite
- `fix` — Auto-fix formatting and linting with Ultracite
- `lint` — Run `bun lint`
- `rules:sync` — Synchronize agent rule files
- `rules:check` — Verify agent rule files are in sync
- `schema:generate` — Generate `schemas/hopper.v1.schema.json` from `@hopper/core`
- `schema:check` — Verify `schemas/hopper.v1.schema.json` has no drift
- `clean` — Clean build artifacts and `node_modules`
- `changeset` — Create a new changeset
- `version` — Update package versions and changelogs from changesets

### Releasing

Hopper uses [Changesets](https://github.com/changesets/changesets) for local versioning and changelogs only (packages are not published to npm).

```bash
# Create a changeset
bun run changeset

# Apply version bumps and update changelogs
bun run version
```

To cut a release, commit the version changes from `bun run version` and push a matching `v*` tag (for example, `v0.1.0`; tags containing `-`, such as `v0.1.0-rc.1`, are automatically published as GitHub prereleases).

Pushing a `v*` tag triggers `.github/workflows/release.yml`, which validates the tag against `packages/cli/package.json#version`, verifies `bun run schema:check`, builds and smoke-tests all 4 targets (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`), signs and notarizes the macOS binaries, and publishes `hopper-<os>-<arch>.tar.gz` archives, `checksums.txt`, and `hopper.v1.schema.json` to GitHub Releases.

macOS signing and notarization require 6 GitHub Actions repository secrets:

- `APPLE_DEVELOPER_CERTIFICATE_P12`
- `APPLE_DEVELOPER_CERTIFICATE_PASSWORD`
- `APPLE_SIGNING_IDENTITY`
- `APPLE_NOTARY_KEY`
- `APPLE_NOTARY_KEY_ID`
- `APPLE_NOTARY_ISSUER_ID`

### Creating a New Package

1. Create a new directory under `packages/`
2. Add a `package.json` with the package name and dependencies
3. Add the package to the workspace in root `package.json` if needed
4. Run `bun install` to link the workspace

## License

MIT
