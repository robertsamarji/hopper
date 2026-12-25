# Explicit, project-scoped Hopper Config in strict JSON

Hopper uses a single project-owned strict JSON file at `<git-root>/hopper.json` (falling back to `<cwd>/hopper.json` outside git) with required `version: 1`, `.strict()` on every object schema, and explicit `z.discriminatedUnion` variants for every behavioral choice (including `onSuccess`, `addToContext`, and **Flow Filter** rules) — with no user-level global config, no upward multi-file merge, and no omitted-key fallback defaults (root `"$schema"` is the sole optional metadata key). This makes every **Pipeline** run reproducible across machines and CI and prevents ambiguous `null`/`[]` values or hidden defaults from causing unintended agent or shell actions.

## Considered Options

- **User-level global config with per-project overrides**: Rejected because **Pipelines** couple tightly to a repository's scripts, prompt files, and **Labels**; splitting config across machine and repo breaks team reproducibility.
- **Optional keys with hidden defaults or `null`/`[]` shorthands**: Rejected because omitted keys (e.g., `onSuccess`) and empty arrays obscure whether an author intended "match all", "skip none", or "skip all", and conflict with `docs/standards/typescript/optional-nullability.md`.
- **JSONC, YAML, or TypeScript config files**: Rejected in favor of standard `JSON.parse` paired with Draft 2020-12 JSON Schema (`$schema`) generated from Zod v4, avoiding custom parsers, comment-stripping edge cases, and arbitrary code execution during config validation.

## Consequences

- Authors write slightly more verbose `hopper.json` files (such as explicit `"onSuccess": { "action": "continue" }`), mitigated by editor completion via `schemas/hopper.v1.schema.json` and the packaged **Starter Config** (`hopper init` / `hopper setup`).
- Introducing breaking schema changes later requires bumping the envelope to `version: 2` (`schemas/hopper.v2.schema.json`).
