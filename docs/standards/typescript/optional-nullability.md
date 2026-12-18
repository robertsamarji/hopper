# Optional and null typing

Choose one of three shapes deliberately rather than defaulting to `prop?: T | null`.

## The three shapes

| Shape | Meaning |
|-------|---------|
| `prop: T \| null` | Key is always present. `null` is a valid **answer** (explicitly empty, absent, or unavailable). |
| `prop?: T` | Key may be absent. When present, value must be `T`. |
| `prop?: T \| null` | **Rare.** Omit = unchanged; `null` = clear; value = set. Partial-update / PATCH inputs only. |

Keep "not yet selected" and "still loading" states outside typed contracts (caller gating, local UI state, `enabled` flags) — never model them as `null` or `undefined` in narrow domain or callee types.

## Decision guide

1. **Pending or loading state** — keep unresolved state outside the narrow type (parent/caller gating, local state, `enabled` flags) rather than passing `null` or `undefined` into domain types or callees.
2. **Variant write / submit paths** — use discriminated unions on a discriminant field (`kind`, `mode`, `type`). Keep each variant's fields narrow with no nullable siblings and no runtime presence guards compensating for loose types.
3. **Functions and hooks** — gate async or missing prerequisites at the call site so the callee accepts narrow types (`config: AppConfig`, not `AppConfig | undefined`).
4. **Request / command inputs** — use discriminated unions for variants; omit keys that do not apply to a variant.
5. **Response / output payloads** — use `?: T` when a field does not apply to a given record; use `T | null` when the field is always returned but the value may be unavailable (e.g. `latencyMs: number | null`).
6. **Read / display DTOs** — flat `?: T` is fine; reserve discriminated unions for write paths. Keep `?: T | null` off read shapes.
7. **PATCH / partial updates** — use `?: T | null` only when omit (unchanged) must differ from `null` (clear).

## Zod mapping

| Intent | Zod |
|--------|-----|
| Optional, may omit | `.optional()` |
| Required, may be null | `.nullable()` |
| Partial update: omit vs clear vs set | `.optional().nullable()` — PATCH / partial-update inputs only |
| Valid input with variants | `z.discriminatedUnion(...)` — instead of `.nullable()` + `superRefine` |

## Migration

Follow this convention in **new code** and fix **adjacent** types touched by the same behaviour. Leave unrelated legacy `?: T | null` usages for a dedicated migration.

## Examples

```ts
// Bad: null means "not selected yet"
interface ExportOptions {
  outputPath: string | null
}
const defaults: ExportOptions = { outputPath: null }

// Good: pending choice stays in caller/UI state; valid input is a discriminated union
type ExportInput =
  | { target: "stdout"; format: "json" | "text" }
  | { target: "file"; outputPath: string; format: "json" | "text" }

// Bad: callee accepts unresolved/loading prerequisite
function buildReport({ config }: { config: AppConfig | undefined }) {}

// Good: caller gates; callee requires narrow type
function buildReport({ config }: { config: AppConfig }) {}

// Bad: tri-state on a non-PATCH request
interface SyncRequest {
  remoteUrl?: string | null
}

// Good: variant payload omits inapplicable keys
type SyncRequest =
  | { mode: "local"; dirPath: string }
  | { mode: "remote"; remoteUrl: string }

// Good: response field always present, value may be unavailable
interface HealthCheckResult {
  latencyMs: number | null
}

// Good: PATCH / partial-update input only
interface PatchProfileInput {
  displayName?: string | null // omit = unchanged, null = cleared
}
```
