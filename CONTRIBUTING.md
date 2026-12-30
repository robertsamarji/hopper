# Contributing to Hopper

Thanks for your interest in contributing to Hopper. Before making changes, review:

- [GLOSSARY.md](GLOSSARY.md) — Canonical domain terminology used across code, CLI output, and docs.
- [CODING_STANDARDS.md](CODING_STANDARDS.md) — TypeScript, testing, and Ultracite formatting/linting standards.
- [docs/adr/](docs/adr/) — Architecture Decision Records documenting Hopper's config, `agy` transport, Flow Filter, Run Store, and OpenTUI design.

## Prerequisites

- **Bun 1.5.0+** (pinned in root `package.json` via `packageManager`)
- **GitHub CLI (`gh`)** and **Antigravity CLI (`agy >= 1.6.4`)** if running live end-to-end tests

## Repository Structure

This is a monorepo managed with Bun workspaces and Turborepo.

```text
.
├── apps/
│   └── web/            # Unified Next.js marketing site and Fumadocs documentation site (@hopper/web)
├── docs/
│   ├── adr/            # Architecture Decision Records
│   ├── agents/         # Agent workflow guides
│   └── standards/      # Language-specific coding guides
├── packages/
│   ├── cli/            # Standalone CLI entrypoint, OpenTUI Run viewer, binary compiler
│   └── core/           # Domain logic, Zod config schema, agy/GitHub integrations, Run Store, Starter Config
├── schemas/
│   └── hopper.v1.schema.json  # Generated Draft 2020-12 JSON Schema
├── scripts/            # Schema generation and rule synchronization scripts
├── install.sh          # Standalone binary installer
├── package.json        # Root workspace scripts
└── turbo.json          # Turborepo pipeline configuration
```

## Getting Started

```bash
# Install dependencies
bun install

# Run all packages in development mode
bun run dev

# Build all packages
bun run build

# Compile the standalone CLI binary
bun run build:binary

# Run unit and integration tests
bun run test

# Run unattended live Antigravity end-to-end tests (Agent Questions, Slash Commands & local skills; requires authenticated `agy >= 1.6.4`)
bun run test:e2e:live

# Run attended `/browser` live smoke test (requires local Chrome v144+ with remote debugging and `npx`)
bun run test:e2e:live:browser

# Type-check all packages
bun run typecheck

# Check formatting and lint rules (Ultracite)
bun run check

# Auto-fix formatting and lint issues
bun run fix
```

## Local CLI Linking

Link the workspace CLI globally for zero-rebuild local execution against `packages/cli/src/index.ts`:

```bash
# Link `hopper` into ~/.bun/bin/hopper
bun run link

# Remove the global link
bun run unlink
```

If you also have a standalone binary installed at `~/.local/bin/hopper`, run `which hopper` to confirm which executable appears first on your `PATH`. As a safety guard, `hopper upgrade` and `hopper uninstall` refuse to modify `bun link` development installs.

## Scripts

| Script | Description |
| --- | --- |
| `dev` | Run all packages in development mode |
| `dev:web` | Run `@hopper/web` in development mode |
| `build` | Build all packages |
| `build:binary` | Compile the standalone `hopper` executable (`--target <t>`, `--all`, `--outfile <p>`) |
| `link` | Link `packages/cli` globally via `bun link` |
| `unlink` | Unlink `packages/cli` via `bun unlink` |
| `test` | Run all tests via Turborepo |
| `test:e2e:live` | Run unattended Chrome-free live E2E suites — Agent Questions, Slash Commands, and local skills (`HOPPER_LIVE_E2E=1`) |
| `test:e2e:live:browser` | Run attended `/browser` live smoke test against a local sentinel page (`HOPPER_LIVE_E2E=1 HOPPER_LIVE_BROWSER_E2E=1`; requires local Chrome `v144+` with remote debugging) |
| `typecheck` | Type-check all packages |
| `check` | Check formatting and linting with Ultracite |
| `fix` | Auto-fix formatting and linting with Ultracite |
| `lint` | Run `bun lint` |
| `rules:sync` | Synchronize agent rule files |
| `rules:check` | Verify agent rule files are in sync |
| `schema:generate` | Regenerate `schemas/hopper.v1.schema.json` from `@hopper/core` |
| `schema:check` | Verify `schemas/hopper.v1.schema.json` has no drift |
| `clean` | Clean build artifacts and `node_modules` |
| `changeset` | Create a new changeset |
| `version` | Update package versions and changelogs from changesets |

If you modify `packages/core/src/hopper-config-schema.ts`, run `bun run schema:generate` and verify with `bun run schema:check`.

## Releasing

Hopper uses [Changesets](https://github.com/changesets/changesets) for local versioning and changelogs only (packages are not published to npm).

```bash
# Create a changeset
bun run changeset

# Apply version bumps and update changelogs
bun run version
```

To cut a release, commit the version changes from `bun run version` and push a matching `v*` tag (for example, `v0.1.0`; tags containing `-`, such as `v0.1.0-rc.1`, are automatically published as GitHub prereleases).

Pushing a `v*` tag triggers `.github/workflows/release.yml`, which:

1. Validates the tag against `packages/cli/package.json#version`.
2. Verifies `bun run schema:check`.
3. Builds and smoke-tests all 4 targets (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`).
4. Signs and notarizes the macOS binaries.
5. Publishes `hopper-<os>-<arch>.tar.gz` archives, `checksums.txt`, and `hopper.v1.schema.json` to GitHub Releases.

macOS signing and notarization require 6 GitHub Actions repository secrets:

- `APPLE_DEVELOPER_CERTIFICATE_P12`
- `APPLE_DEVELOPER_CERTIFICATE_PASSWORD`
- `APPLE_SIGNING_IDENTITY`
- `APPLE_NOTARY_KEY`
- `APPLE_NOTARY_KEY_ID`
- `APPLE_NOTARY_ISSUER_ID`

## Creating a New Package

1. Create a new directory under `packages/` or `apps/`.
2. Add a `package.json` with the package name and dependencies.
3. Add the package to the workspace in root `package.json` if needed.
4. Run `bun install` to link the workspace.
