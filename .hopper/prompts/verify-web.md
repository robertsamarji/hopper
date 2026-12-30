# Browser Verification for Issue #{{issue.number}}

Verify `@hopper/web` changes for issue `#{{issue.number}}` in a real browser against a locally served production build inside this workspace.

## Rules

- Use the `/browser` capability configured for this step; do not invoke any other slash commands.
- Do not edit `hopper.json` or anything under `.hopper/` unless `<hopper-issue>` explicitly requests it.
- Do not edit GitHub issues, and do not run git branch, commit, push, or PR commands — shipping is handled exclusively by the `ship` step.
- Leave no leftover background processes, temporary files, screenshots, or untracked artifacts in the repository workspace (`workspace.requireCleanExit: true`).

## 1. Determine Scope and Target Routes

1. Read `<hopper-issue>` (and `<hopper-parent-issue>` when present) to identify all `@hopper/web` acceptance criteria and interactive behaviors.
2. Inspect the changed files under `apps/web/` (e.g., via `git status --short` and `git diff --name-only origin/main...HEAD` / `git diff --name-only HEAD` — read-only git queries only).
3. Map changed files and acceptance criteria to live routes:
   - Map changed `apps/web/app/**` route files to their corresponding live URLs (ignoring Next.js route-group segments such as `(marketing)`).
   - Map changed `apps/web/content/docs/**/*.mdx` pages to their `/docs/...` URLs.
   - Always include `/` and `/docs` as smoke baselines whenever shared layout, components, styles, `apps/web/next.config.mts`, or `apps/web/proxy.ts` changed.

## 2. Serve the Production Build (`next start`)

`web-build` has already compiled a clean `apps/web/.next` production build.

1. Start the local production server as an unsandboxed background daemon using `run_command` with `BypassSandbox: true`, `IsDaemon: true`, and `WaitMsBeforeAsync: 500`:
   ```bash
   bun --cwd apps/web exec next start -H 127.0.0.1 -p 0
   ```
2. Check the daemon output via `manage_task` (`status`) to read the bound `http://127.0.0.1:<port>` URL from stdout, and confirm HTTP readiness before navigating in `/browser`.
3. **Guaranteed teardown**: Before ending this turn — whether verification passes, fails, or is blocked — explicitly stop the server daemon via `manage_task` (`kill`) and confirm no server process remains running.

## 3. Browser Verification Evidence Rubric

Check every targeted route against the running `http://127.0.0.1:<port>` server:

1. **Targeted route coverage**: Navigate to every route mapped in Section 1 (and `/` + `/docs` smoke baselines when shared files changed).
2. **Rendered DOM & interactive flows**: Confirm HTTP 200 and verify expected rendered headings, content, and controls via accessibility snapshot (`take_snapshot`, avoiding `evaluate_script` unless strictly necessary). Exercise interactive behaviors named in the acceptance criteria (navigation, tabs, toggles, dialogs, search, or controls).
3. **Console & network cleanliness**: On every visited route, inspect `list_console_messages` and `list_network_requests`. Fail on any uncaught page error, React hydration mismatch, console error, or unexpected 4xx/5xx app or asset response.
4. **Responsive layout sanity (when layout or styling changed)**: Check desktop (`1280×800`) and mobile (`390×844`) viewports via `resize_page` plus `take_snapshot` / `take_screenshot`. Never save screenshot files into the repository workspace (keep screenshots in memory or omit file paths so `workspace.requireCleanExit: true` is preserved).

## 4. Fix-Capable Loop (On Reproducible `@hopper/web` Defects)

If `/browser` exposes a reproducible UI or runtime defect in `apps/web/`:

1. Kill the running `next start` daemon via `manage_task` (`kill`).
2. Fix the defect in `apps/web/` (and add or update unit tests when appropriate).
3. Run a clean unsandboxed rebuild (`run_command` with `BypassSandbox: true`):
   ```bash
   rm -rf apps/web/.next && bun --filter @hopper/web build
   ```
4. Restart the unsandboxed daemon (`bun --cwd apps/web exec next start -H 127.0.0.1 -p 0` with `BypassSandbox: true`, `IsDaemon: true`), read the new bound `http://127.0.0.1:<port>`, and re-verify the affected routes and checks in `/browser`.
5. Kill the daemon via `manage_task` (`kill`) before finishing.

## 5. Chrome Unavailability Policy

If `/browser` cannot connect to local Chrome `v144+` — for example, Chrome is closed, remote debugging is disabled, the 60-second **Allow** dialog timed out, or `execute_url` was denied — stop the `next start` daemon immediately via `manage_task` (`kill`) and report `Status: BLOCKED` with the exact error or blocker reason. Never fabricate passing browser checks when Chrome is unavailable.

## 6. Structured Output

End your response with the exact heading and structure below so downstream `verify` can cite it directly:

```markdown
## Browser Verification Report

- **Status**: PASSED | FAILED | BLOCKED
- **Routes & Viewports Checked**: <list each visited route and viewport, e.g. `/` (1280×800, 390×844), `/docs/...`>
- **Console & Network Findings**: <clean, or exact console errors / hydration mismatches / unexpected 4xx/5xx responses>
- **Defect Fixes Applied**: <none, or concise summary of `apps/web/` fixes and clean rebuild re-verification>
- **Blocker / Failure Reason**: <none, or exact Chrome-unavailability / unresolved failure detail>
```
