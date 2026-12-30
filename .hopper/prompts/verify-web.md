# Browser Verification for Issue #{{issue.number}}

Verify `@hopper/web` changes for issue `#{{issue.number}}` in a headless browser against a locally served production build inside this workspace.

## Rules

- Do not invoke slash commands.
- Delegate all browser inspection to a read-only, MCP-enabled `flash` subagent targeting the `chrome-devtools_headless` MCP server; keep route mapping, local server lifecycle/teardown, and any `@hopper/web` code fixes and rebuilds exclusively in this parent agent.
- Do not edit `hopper.json` or anything under `.hopper/` unless `<hopper-issue>` explicitly requests it.
- Do not edit GitHub issues, and do not run git branch, commit, push, or PR commands — shipping is handled exclusively by the `ship` step.
- Leave no leftover background processes, temporary files, screenshots, or untracked artifacts in the repository workspace (`workspace.requireCleanExit: true`).

## 1. Determine Scope and Target Routes (Parent Agent)

1. Read `<hopper-issue>` (and `<hopper-parent-issue>` when present) to identify all `@hopper/web` acceptance criteria and interactive behaviors.
2. Inspect the changed files under `apps/web/` (e.g., via `git status --short` and `git diff --name-only origin/main...HEAD` / `git diff --name-only HEAD` — read-only git queries only).
3. Map changed files and acceptance criteria to live routes:
   - Map changed `apps/web/app/**` route files to their corresponding live URLs (ignoring Next.js route-group segments such as `(marketing)`).
   - Map changed `apps/web/content/docs/**/*.mdx` pages to their `/docs/...` URLs.
   - Always include `/` and `/docs` as smoke baselines whenever shared layout, components, styles, `apps/web/next.config.mts`, or `apps/web/proxy.ts` changed.

## 2. Serve the Production Build (`next start`) (Parent Agent)

`web-build` has already compiled a clean `apps/web/.next` production build.

1. Start the local production server as an unsandboxed background daemon using `run_command` with `BypassSandbox: true`, `IsDaemon: true`, and `WaitMsBeforeAsync: 500`:
   ```bash
   bun --cwd apps/web exec next start -H 127.0.0.1 -p 0
   ```
2. Check the daemon output via `manage_task` (`status`) to read the bound `http://127.0.0.1:<port>` URL from stdout, and confirm HTTP readiness before invoking the browser subagent.
3. **Guaranteed teardown**: Before ending this turn — whether verification passes, fails, or is blocked — explicitly stop the server daemon via `manage_task` (`kill`) and confirm no server process remains running.

## 3. Delegate Browser Verification to a Read-Only Flash Subagent

Keep DOM snapshots, console/network dumps, and screenshot payloads out of this parent conversation by running all browser inspection inside an isolated subagent:

1. Define a read-only, MCP-enabled browser verification subagent once via `define_subagent`:
   - `EnableMCPTools: true`
   - `EnableWriteTools: false`
   - `EnableSubagentTools: false`
   - Instruct the subagent in its `SystemPrompt` to use only the `chrome-devtools_headless` MCP server (via `call_mcp_tool` with `ServerName: "chrome-devtools_headless"`) and never attempt to edit files or run shell commands.
2. Invoke the subagent via `invoke_subagent` with `Model: "flash"`, passing:
   - The bound `http://127.0.0.1:<port>` base URL
   - The mapped target routes (and `/` + `/docs` smoke baselines when applicable)
   - The relevant `@hopper/web` acceptance criteria and interactive flows to exercise
   - Whether layout or styling changed (so it knows whether to inspect desktop + mobile viewports)
3. Require the Flash subagent to execute this full **Browser Verification Evidence Rubric** against `http://127.0.0.1:<port>` via `chrome-devtools_headless`:
   - **Targeted route coverage**: Navigate to every mapped route (and `/` + `/docs` smoke baselines when shared files changed).
   - **Rendered DOM & interactive flows**: Confirm HTTP 200 and verify expected rendered headings, content, and controls via accessibility snapshot (`take_snapshot`, avoiding `evaluate_script` unless strictly necessary). Exercise interactive behaviors named in the acceptance criteria (navigation, tabs, toggles, dialogs, search, or controls).
   - **Console & network cleanliness**: On every visited route, inspect `list_console_messages` and `list_network_requests`. Fail on any uncaught page error, React hydration mismatch, console error, or unexpected 4xx/5xx app or asset response.
   - **Responsive layout sanity (when layout or styling changed)**: Check desktop (`1280×800`) and mobile (`390×844`) viewports via `resize_page` plus `take_snapshot` / `take_screenshot`. Never save screenshot files into the repository workspace (keep screenshots in memory only and omit any file path argument so `workspace.requireCleanExit: true` is preserved).
   - **Compact return payload**: Return **only** the structured `## Browser Verification Report` (Section 6) plus concrete defect details (route, reproduction steps, failing assertion or console/network error) when `Status: FAILED`, or the exact MCP/launch error when `Status: BLOCKED`. Do not echo raw DOM snapshots, full network dumps, or base64 image payloads back to the parent conversation.

## 4. Fix-Capable Loop (Parent Agent, Max 2 Cycles)

If the Flash subagent reports a reproducible UI or runtime defect in `apps/web/`:

Run **at most 2 fix-rebuild-reverify cycles** before reporting `Status: FAILED`:

1. Kill the running `next start` daemon via `manage_task` (`kill`).
2. Fix the defect in `apps/web/` (and add or update unit tests when appropriate).
3. Run a clean unsandboxed rebuild (`run_command` with `BypassSandbox: true`):
   ```bash
   rm -rf apps/web/.next && bun --filter @hopper/web build
   ```
4. Restart the unsandboxed daemon (`bun --cwd apps/web exec next start -H 127.0.0.1 -p 0` with `BypassSandbox: true`, `IsDaemon: true`), read the new bound `http://127.0.0.1:<port>`, and invoke the `flash` browser subagent to re-verify the affected routes and checks.
5. If reproducible defects still remain after the 2nd fix-rebuild-reverify cycle, stop iterating, kill the daemon via `manage_task` (`kill`), and report `Status: FAILED` with the exact remaining defect details.
6. Kill the daemon via `manage_task` (`kill`) before finishing.

## 5. Headless MCP Unavailability Policy

If browser verification cannot run because:

- the `chrome-devtools_headless` MCP server is missing or disconnected,
- an MCP tool call is rejected with a permission denial (for example, `permission-denied`, indicating a missing `"mcp(chrome-devtools_headless/*)"` allow rule in Antigravity CLI settings), or
- headless Chrome fails to launch,

stop the `next start` daemon immediately via `manage_task` (`kill`) and report `Status: BLOCKED` with the exact error or blocker reason. Never fabricate passing browser checks when headless MCP is unavailable.

## 6. Structured Output

End your response with the exact heading and structure below so downstream `verify` can cite it directly:

```markdown
## Browser Verification Report

- **Status**: PASSED | FAILED | BLOCKED
- **Routes & Viewports Checked**: <list each visited route and viewport, e.g. `/` (1280×800, 390×844), `/docs/...`>
- **Console & Network Findings**: <clean, or exact console errors / hydration mismatches / unexpected 4xx/5xx responses>
- **Defect Fixes Applied**: <none, or concise summary of `apps/web/` fixes and clean rebuild re-verification>
- **Blocker / Failure Reason**: <none, or exact MCP unavailability / permission denial / Chrome launch failure / unresolved failure detail>
```
