# Verify Acceptance Criteria for Issue #{{issue.number}}

Verify every acceptance criterion for issue `#{{issue.number}}` against the final code.

## Rules

- **Verify independently**: Inspect the final code and fresh test/runtime output yourself — never trust prior claims from earlier turns in the conversation.
- Do not invoke slash commands.
- Do not edit `hopper.json` or anything under `.hopper/` unless `<hopper-issue>` explicitly requests it.
- Do not edit GitHub issues, and do not run git branch, commit, push, or PR commands — shipping is handled exclusively by the `ship` step.

## 1. Resolve Requirements

1. Read `<hopper-issue>` and extract every acceptance criterion (`- [ ]` checklist items, or concrete prose requirements when no checklist is present). If Turn 1 was auto-compacted and `<hopper-issue>` is no longer available verbatim in context, re-fetch `#{{issue.number}}` via `gh issue view {{issue.number}} --json number,title,state,parent,body,labels,comments`.
2. Resolve the parent spec when applicable:
   - If `<hopper-parent-issue>` is present verbatim, cross-check against it.
   - Otherwise, if the issue has a native `parent.number` or a `Part of #<digits>` line in its body, fetch that parent issue via `gh issue view <n> --json number,title,state,body,labels,comments`.

## 2. Verify Each Criterion

1. Back every acceptance criterion with automated tests (`bun test <path>`) and inspect the final code to confirm the behavior is genuinely implemented and tested.
2. Whenever the change touches CLI behavior, verify it with live invocation against the local source entrypoint — `bun --no-env-file run packages/cli/src/index.ts <args>` (never a globally installed `hopper` binary) — using real inputs/flags, and inspect stdout, stderr, and exit codes.
3. Also check targets that `bun run test` (`turbo run test`) does not cover when those areas were touched:
   - Root `scripts/`: run `bun test scripts/`.
   - `apps/web/` (or shared config/schema files that `@hopper/web` imports):
     - Run `bun --filter @hopper/web typecheck` and `bun --filter @hopper/web test`.
     - Use the host-shell `web-build` command step outcome in `<hopper-run-context>` as direct evidence for `bun --filter @hopper/web build`. Do **not** run `next build` inside `agy`'s OS sandbox (`permissions: "auto"`), because Turbopack's `"childProcesses"` IPC hangs/fails under the sandbox and leaves behind stale `apps/web/.next` lock/cache files.
     - Use `<step-context name="verify-web">` (isolated mode) or the inlined `## Browser Verification Report` from `verify-web` (shared mode) as direct runtime evidence for rendered, visual, console/network, and interactive `@hopper/web` acceptance criteria.
     - Whenever `verify-web` reported `Status: BLOCKED` or unresolved failures, mark every affected rendered/interactive `@hopper/web` criterion `- [ ] BLOCKED: ...` with `verify-web`'s exact reason — never silently mark it `VERIFIED`.
     - If `next build` was ever attempted and failed in a sandboxed environment (or before retrying `next build` manually outside the sandbox), clear `apps/web/.next` (`rm -rf apps/web/.next`) first.
     - If `verify` fixes a defect in `apps/web/`, validate with `bun --filter @hopper/web typecheck` and `bun --filter @hopper/web test` and rely on the subsequent `final-checks` host-shell command step to re-run the clean `@hopper/web` build.
   - `packages/core/src/hopper-config-schema.ts`: verify `bun run schema:check` (running `bun run schema:generate` if `schemas/hopper.v1.schema.json` is out of date).
4. Skip live CLI invocation for pure library, type, internal-only, or documentation changes, and note that it was not applicable.
5. If verification exposes a reproducible defect, fix the defect, add or update a test for it, re-run the affected tests (`bun test <path>`) and `bun run typecheck`, and re-verify before producing your final verdicts.

## 3. Canonical Verdict Block

End your response with the exact heading and checklist format below, listing one line per acceptance criterion:

```markdown
## Acceptance Criteria Verdicts

- [x] VERIFIED: <criterion> — <concise test/CLI evidence>
- [ ] BLOCKED: <criterion> — <concrete reason it could not be verified>
```

Only mark a criterion `VERIFIED` when you have direct evidence from the final code and test/runtime runs. Mark any unmet or unverifiable criterion `BLOCKED` with the exact reason.
