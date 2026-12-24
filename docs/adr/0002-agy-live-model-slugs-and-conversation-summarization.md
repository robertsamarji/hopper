# Live agy model slugs and --mode plan conversation summarization

Prompt **Steps**, `isolated` summarizers, and `prompt` **Outcome Handlers** specify a single exact `model` slug validated dynamically against `agy models` during startup preflight (selected **Pipeline** only) with no separate `effort` field, and `conversation: "isolated"` **Pipelines** summarize prompt **Steps** via a built-in read-only `--mode plan` follow-up turn on the step's `conversation_id` rather than `/compact` or `agy conversations compact`. This prevents invalid `agy` flag combinations, keeps Hopper decoupled from `agy` model churn, and produces accurate cross-step handoffs grounded in actual tool calls and file edits.

## Considered Options

- **Separate `model` + `effort` fields or a static hardcoded model enum**: Rejected because `agy`'s catalog has asymmetric slugs (`gemini-helium-*` vs. `gemini-4-*`), exits `1` when a suffixed slug conflicts with `--effort`, rejects `--effort` on Orchestrator models, and silently applies a hidden default effort to bare model IDs; a static enum would break whenever Antigravity adds or renames models.
- **Validating every declared Pipeline's models at startup**: Rejected because `agy models` reflects the invoking developer's live account entitlements and command-only **Pipelines** must remain runnable without `agy` authentication.
- **Using `agy /compact` or `agy conversations compact` for Run Context**: Rejected because `/compact` only checkpoints within one conversation (breaking uniform `--disable-slash-commands`), while `agy conversations compact` is an offline SQLite vacuum rather than text summarization.
- **Summarizing only the step's final response text in a separate call**: Rejected because terse final agent replies omit concrete file edits, commands run, and verification results visible inside the step's `conversation_id`.

## Consequences

- Startup preflight for any selected **Pipeline** that references at least one model requires `agy` on `PATH`, an authenticated `agy login --status`, and a live `agy models` call (15-second timeout).
- `conversation: "shared"` **Pipelines** structurally omit prompt `addToContext` and rely on `agy`'s built-in auto-compaction instead of exposing manual `/compact`.
