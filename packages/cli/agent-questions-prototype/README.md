# Throwaway Prototype: Two-Step Interactive Flow (`agy acp` + Inline Bunli Prompts)

Throwaway prototype for [Prototype two-step interactive flow with agy acp and inline Bunli prompts](https://github.com/robertsamarji/hopper/issues/143) (parent map: [Wayfinder: Mid-step interactive agent questions](https://github.com/robertsamarji/hopper/issues/138)).

## Question Being Answered

Does the `agy acp` + inline Bunli prompt interaction model decided in [#140](https://github.com/robertsamarji/hopper/issues/140) feel clean, reliable, and glitch-free in a real terminal across:

1. **Terminal handoff**: Pausing Bunli's `spinner`, printing buffered `agent_message_chunk` context, rendering inline `prompt.select` / `prompt.multiselect` / `"Other"` (`prompt.text`) across single-question, multi-question (`q1..qN`), and multi-round batches, printing concise Q→A scrollback lines, and resuming the spinner with no raw-mode or ANSI cursor glitches.
2. **Partial-batch skip semantics**: Omitting skipped `q{i}` keys in `{ action: "accept", content }` vs whole-batch `{ action: "decline" }`.
3. **Cancellation & timeout pause**: `Ctrl+C` / `Esc` sending `session/cancel`, tearing down `agy acp`, surfacing an interruption (exit `130`, not `stopReason: "end_turn"`), and pausing `timeoutSeconds` during user wait time.
4. **End-to-end two-step feel**: Answering a mid-step question, watching the same `session/prompt` turn continue using the answer, and seeing Step 2's shell command print its output cleanly.

## Verdict

Carry forward the `agy acp` transport, pauseable active-execution timer, partial-batch omit semantics, and inline scrollback flow — **with a dedicated lightweight raw-TTY inline prompt driver (`--engine plain` pattern)** for mid-step **Agent Questions** rather than `@bunli/runtime`'s OpenTUI-backed `prompt.select` / `multiselect` / `text`:

- **Partial-batch skip verified on `agy 1.6.4`**: Omitting skipped `q{i}` keys from `{ action: "accept", content }` cleanly passes `A{i}: User Skipped` for only the skipped questions (`{ q1: "2" }` → `A1: Large`, `A2: User Skipped`; `{ q2: ["1","3"] }` → `A1: User Skipped`, `A2: Cheese, Olives`; `{ q1_other: "Extra Large", q2: ["1"], q2_other: "Jalapenos" }` → `A1: Extra Large`, `A2: Cheese, Jalapenos`). Whole-batch skip uses `{ action: "decline" }`.
- **Pauseable timeout & `session/cancel` verified**: Pausing the timer during user input cleanly separated `activeExecutionMs` from `humanWaitMs`, and `session/cancel` resolved `session/prompt` with `stopReason: "cancelled"` and clean exit `0`.
- **Three `@bunli/runtime` (`0.3.2`) / `@bunli/core` (`0.9.1`) hazards surfaced**:
  1. Sequential Bunli OpenTUI prompts in one `PromptSession` accumulate `useKeyboard` listeners on `InternalKeyHandler` past `MaxListeners` (`10`) on the 3rd prompt (`select` → `multiselect` → `"Other"` `text`), printing `Possible EventEmitter memory leak detected` to the terminal.
  2. `@bunli/runtime`'s `open-tui-session.tsx` listens for `SIGINT` only, ignoring `SIGTERM` while a prompt is open.
  3. `@bunli/core`'s `interruptController` overwrites `process.exitCode = 0` on `SIGINT` (`PromptCancelledError`) after `command.handler` returns; `packages/cli/src/index.ts` must preserve Hopper's `130`/`143` exit code.
  4. `sessionSpinner.stop()` with no arguments echoes the spinner's last text line; pausing the spinner must call `spinner.stop("")`.

Updated [ADR-0003](../../../docs/adr/0003-agy-acp-prompt-transport.md) accordingly.

## Running

From the repository root (no install step required):

```bash
# 1. Default live agy acp two-step flow (2-question batch: single-select + multi-select)
bun packages/cli/agent-questions-prototype/index.ts

# 2. Live agy acp multi-round flow (2 separate ask_question rounds in one Step)
bun packages/cli/agent-questions-prototype/index.ts --scenario multi-round

# 3. Live agy acp paused-timeout test (12s active budget — wait 15+ seconds before answering!)
bun packages/cli/agent-questions-prototype/index.ts --scenario timeout-pause

# 4. Zero-latency mock mode (great for rapidly testing Ctrl+C, Esc, Other, partial skip)
bun packages/cli/agent-questions-prototype/index.ts --scenario mock

# 5. Compare Bunli's OpenTUI-backed inline prompt (--engine bunli, default) vs plain raw-TTY inline (--engine plain)
bun packages/cli/agent-questions-prototype/index.ts --scenario mock --engine plain
```
