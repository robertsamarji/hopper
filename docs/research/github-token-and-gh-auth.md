# GitHub Token Scopes, `gh` CLI Auth Precedence, and Token Validation for Hopper

Research for [robertsamarji/hopper#4](https://github.com/robertsamarji/hopper/issues/4). All claims below are verified against primary sources: GitHub's official REST/GraphQL documentation (`docs.github.com`), the GitHub CLI manual (`cli.github.com`), the `cli/cli` and `cli/go-gh` Go source code, and empirical runs against `gh` v2.104.0 and `api.github.com`.

---

## Executive Summary

1. **Classic PAT scopes:** Use **`repo`** for private + public repos (or **`public_repo`** for public-only repos). Add `read:org` if you want `gh auth status` to report zero scope warnings (or if targeting org-scoped metadata), and `workflow` only if agents modify `.github/workflows/*`.
2. **Fine-grained PAT permissions:** Configure **`Metadata: Read-only`** (automatic/mandatory), **`Issues: Read-only`** (or **Read and write** if commenting/labeling/closing issues), **`Pull requests: Read and write`**, and **`Contents: Read-only`** minimum — or **`Contents: Read and write`** (recommended) if pushing branches over HTTPS with the token. Notably, `gh pr create` **requires `Contents: Read-only` even when the branch is already pushed**, because it queries GraphQL `repository.defaultBranchRef`.
3. **`GH_TOKEN` precedence:** For `github.com` (and `*.ghe.com` / `github.localhost`), `gh` resolves tokens in strict order: **`GH_TOKEN` > `GITHUB_TOKEN` > stored `gh auth login` (`hosts.yml` / OS keyring)**. Injecting `GH_TOKEN` into a child process overrides stored auth strictly for that process and its descendants without mutating the user's `gh auth login` session — and `gh auth git-credential` honors the same precedence for HTTPS `git push`. An empty string (`GH_TOKEN=""`) is ignored and falls through to stored credentials.
4. **Token validation during `hopper setup`:** Validate user-provided tokens directly with **`GET https://api.github.com/user`** (`Authorization: Bearer <token>`), not `gh auth login --with-token` and not `gh auth status` alone. Classic PATs (`ghp_`) return `X-OAuth-Scopes` so scopes can be verified upfront; fine-grained PATs (`github_pat_`) omit `X-OAuth-Scopes` and have no permission-introspection API, so `GET /user` validates liveness/identity and optional read-only repo probes (`GET /repos/{owner}/{repo}`, `GET /repos/{owner}/{repo}/issues?per_page=1`) check read access when a target repo is known.
5. **Detecting an existing `gh auth login` session:** Run `gh auth status --active --hostname github.com --json hosts` (available since `gh` v2.81.0) with `GH_NO_UPDATE_NOTIFIER=1`, `GH_PROMPT_DISABLED=1`, and `GH_TOKEN`/`GITHUB_TOKEN` **removed** from the child env. Because `--json` **always exits `0`** even on auth failures, parse `hosts["github.com"]` and check `active === true && state === "success"`. Fall back to `gh auth status --active --hostname github.com` (exit `0` on stdout vs exit `1` on stderr) on older `gh` versions.

---

## 1. Required Classic PAT Scopes & Fine-Grained PAT Permissions

### Operation-by-operation matrix

| Operation | Underlying API / `gh` mechanism | Classic PAT scope (Public repo) | Classic PAT scope (Private repo) | Fine-grained PAT permissions (Public repo) | Fine-grained PAT permissions (Private repo) |
| --- | --- | --- | --- | --- | --- |
| **Read issues** (`gh issue view` / `GET /repos/{owner}/{repo}/issues/{n}`) | `gh issue view` uses **GraphQL** `repository.issueOrPullRequest` (`cli/cli` [`pkg/cmd/issue/shared/lookup.go`](https://github.com/cli/cli/blob/trunk/pkg/cmd/issue/shared/lookup.go)); REST uses `GET /repos/{owner}/{repo}/issues/{issue_number}` | `public_repo` (required for GraphQL public repo access; REST works unauthenticated) | `repo` (verified via live `X-Accepted-OAuth-Scopes: repo`) | `Metadata: Read-only` (all fine-grained PATs include public repo read in GraphQL; `Issues: Read-only` recommended) | `Issues: Read-only`, `Metadata: Read-only` (auto) |
| **List native sub-issues** (`GET /repos/{owner}/{repo}/issues/{n}/sub_issues`) | REST API (`gh api repos/{owner}/{repo}/issues/{n}/sub_issues`) | None required (unauthenticated works) or `public_repo` | `repo` | None required for public resources; `Issues: Read-only` recommended | `Issues: Read-only`, `Metadata: Read-only` (auto) |
| **Create pull request via REST** (`POST /repos/{owner}/{repo}/pulls`) | REST API | `public_repo` | `repo` | `Pull requests: Read and write`, `Metadata: Read-only` (auto) | `Pull requests: Read and write`, `Metadata: Read-only` (auto) |
| **Create pull request via `gh pr create`** | **GraphQL** `RepositoryNetwork` (fetches `defaultBranchRef`) + `createPullRequest` mutation (`cli/cli` [`api/queries_repo.go`](https://github.com/cli/cli/blob/trunk/api/queries_repo.go), [`api/queries_pr.go`](https://github.com/cli/cli/blob/trunk/api/queries_pr.go)) | `public_repo` | `repo` | `Pull requests: Read and write`, **`Contents: Read-only`**, `Metadata: Read-only` (auto) | `Pull requests: Read and write`, **`Contents: Read-only`**, `Metadata: Read-only` (auto) |
| **Push branch over HTTPS** (`git push` / `gh pr create` push step) | Git Smart HTTP via `gh auth git-credential` | `public_repo` | `repo` | `Contents: Read and write`, `Metadata: Read-only` (auto) | `Contents: Read and write`, `Metadata: Read-only` (auto) |
| **Optional: comment / label / close issues or add/remove sub-issues** | `POST`/`PATCH`/`DELETE` on issues or `sub_issues` | `public_repo` | `repo` | `Issues: Read and write`, `Metadata: Read-only` (auto) | `Issues: Read and write`, `Metadata: Read-only` (auto) |
| **Optional: push changes to `.github/workflows/*`** | Git push modifying workflow YAML | `public_repo`, `workflow` | `repo`, `workflow` | `Contents: Read and write`, `Workflows: Read and write`, `Metadata: Read-only` (auto) | `Contents: Read and write`, `Workflows: Read and write`, `Metadata: Read-only` (auto) |

### Key nuances & gotchas

1. **`gh issue view` uses GraphQL, which always requires authentication:**
   - GitHub's REST `GET /repos/{owner}/{repo}/issues/{issue_number}` and `GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues` can be accessed without authentication on public repositories ([REST API endpoints for issues](https://docs.github.com/en/rest/issues/issues), [REST API endpoints for sub-issues](https://docs.github.com/en/rest/issues/sub-issues)).
   - However, `gh issue view` queries the GraphQL API (`issueOrPullRequest` in `cli/cli` [`pkg/cmd/issue/shared/lookup.go`](https://github.com/cli/cli/blob/trunk/pkg/cmd/issue/shared/lookup.go)). GraphQL always requires an authenticated token: GitHub Docs ([Forming calls with GraphQL](https://docs.github.com/en/graphql/guides/forming-calls-with-graphql)) specifies that **classic PATs need `public_repo`** to access public repos via GraphQL, while **all fine-grained PATs automatically include read access to public repositories**.
2. **`gh pr create` needs `Contents: Read-only` on fine-grained PATs (even if the branch is already pushed):**
   - Although the REST endpoint `POST /repos/{owner}/{repo}/pulls` only lists **`Pull requests: Read and write`** (plus automatic **`Metadata: Read-only`**) ([REST API endpoints for pull requests](https://docs.github.com/en/rest/pulls/pulls), [Permissions required for fine-grained personal access tokens](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens)), `gh pr create` calls `RepositoryNetwork` in `cli/cli` [`api/queries_repo.go`](https://github.com/cli/cli/blob/trunk/api/queries_repo.go), which selects `defaultBranchRef { name }`.
   - As `cli/cli` itself notes in `api/queries_repo.go` (lines 318–320: *"avoiding fields like `defaultBranchRef` that require additional token permissions"*), querying `defaultBranchRef` with a fine-grained PAT that lacks `Contents: Read-only` fails with:
     `GraphQL: Resource not accessible by personal access token (repository.defaultBranchRef)`.
   - If the token is also used to push commits/branches over HTTPS, **`Contents: Read and write`** is required.
3. **`gh` CLI's `MinimumScopes` vs what Hopper actually needs:**
   - `gh auth login --with-token` enforces `shared.HasMinimumScopes` (`cli/cli` [`pkg/cmd/auth/shared/oauth_scopes.go`](https://github.com/cli/cli/blob/trunk/pkg/cmd/auth/shared/oauth_scopes.go)), which requires **`repo`** AND one of **`read:org` / `write:org` / `admin:org`** on classic PATs (`gh auth login --help` also lists `gist` as a default browser-login scope).
   - Passing a token via `GH_TOKEN` **bypasses** `gh auth login`'s scope gate. A classic PAT with only `repo` (or `public_repo` for public repos) works for `gh issue view`, `gh api .../sub_issues`, and `gh pr create` — though `gh auth status` will print a non-fatal warning (`! Missing required token scopes: 'read:org'`).
4. **Known GitHub limitations of fine-grained PATs:**
   - Per [Managing your personal access tokens](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens), fine-grained PATs are scoped to a **single user or organization** and currently **cannot** be used to:
     - contribute to public repositories you do not own (or belonging to an org you are not a member of),
     - access repositories where you are an **outside/repository collaborator**, or
     - access multiple organizations with one token.
   - Users hitting those scenarios must use a **classic PAT** (`repo`) or an existing **`gh auth login`** OAuth session.

### Recommended setup guidance for Hopper users

- **Option A — Reuse `gh auth login` (easiest):** Browser OAuth flow grants `repo`, `read:org`, `gist` by default (`gh auth login --help`), covering all Hopper operations on public and private repos across organizations.
- **Option B — Fine-grained PAT (least privilege, single owner/org):**
  - Repository access: Selected repositories (or All repositories under the owner/org)
  - Permissions: **`Metadata: Read-only`** (automatic), **`Issues: Read-only`** (or **Read and write** if agents comment/close/label), **`Pull requests: Read and write`**, **`Contents: Read and write`** (or **Read-only** if git pushes always use SSH).
- **Option C — Classic PAT:**
  - **`repo`** (for private + public repos; optionally add `read:org` to avoid `gh auth status` warnings, and `workflow` if editing `.github/workflows/*`), or **`public_repo`** (public repos only).

---

## 2. `gh` CLI Auth Precedence & Child-Process `GH_TOKEN` Behavior

### Exact precedence order

Verified from `gh help environment` ([manual](https://cli.github.com/manual/gh_help_environment)), `cli/go-gh` [`pkg/auth/auth.go`](https://github.com/cli/go-gh/blob/trunk/pkg/auth/auth.go), and `cli/cli` [`internal/config/config.go`](https://github.com/cli/cli/blob/trunk/internal/config/config.go):

**For `github.com`, any `*.ghe.com` subdomain, or `github.localhost`:**
1. `GH_TOKEN` (if non-empty)
2. `GITHUB_TOKEN` (if non-empty)
3. Stored credentials from `gh auth login`:
   - Plain-text `hosts.<host>.oauth_token` in `$GH_CONFIG_DIR/hosts.yml` (where `GH_CONFIG_DIR` defaults to `$XDG_CONFIG_HOME/gh`, `%AppData%\GitHub CLI` on Windows, or `$HOME/.config/gh`)
   - OS system keyring (`keyring`) for the host's active user (`hosts.<host>.user`), falling back to a legacy unkeyed keyring entry.

**For GitHub Enterprise Server (any other hostname):**
1. `GH_ENTERPRISE_TOKEN` (if non-empty)
2. `GITHUB_ENTERPRISE_TOKEN` (if non-empty)
3. Stored credentials (`hosts.yml` / OS keyring).

### How `GH_TOKEN` in a child process interacts with `gh auth login`

- **Process-scoped & non-destructive:** Setting `GH_TOKEN` in the `env` passed to a spawned `gh` child process overrides stored credentials strictly for that process and its descendants. It never writes to `~/.config/gh/hosts.yml` or the OS keyring, and leaves the user's global `gh auth login` session untouched.
- **Official recommendation for fine-grained PATs:** `gh auth login --help` ([manual](https://cli.github.com/manual/gh_auth_login)) explicitly advises:
  > *"Take care when passing a fine-grained personal access token to `--with-token` as the inherent scoping to certain resources may cause confusing behaviour when interacting with other resources. Favour setting `GH_TOKEN` for fine-grained personal access token usage."*
- **Empty-string fallthrough pitfall:** In `cli/go-gh` [`pkg/auth/auth.go`](https://github.com/cli/go-gh/blob/trunk/pkg/auth/auth.go):
  ```go
  if token := os.Getenv(ghToken); token != "" {
      return token, ghToken
  }
  if token := os.Getenv(githubToken); token != "" {
      return token, githubToken
  }
  ```
  Verified empirically on `gh` v2.104.0: running `GH_TOKEN="" GITHUB_TOKEN="" gh auth status --active --hostname github.com --json hosts` returned `"tokenSource": "keyring"`. **Setting `GH_TOKEN=""` does NOT suppress stored credentials** — it silently falls through to `GITHUB_TOKEN` and then to `gh auth login`.
- **Interaction with `git push` (`gh auth git-credential`):** If the user configured git via `gh auth setup-git`, git invokes `gh auth git-credential get`. Verified in `cli/cli` [`pkg/cmd/auth/gitcredential/helper.go`](https://github.com/cli/cli/blob/trunk/pkg/cmd/auth/gitcredential/helper.go), the helper calls `cfg.ActiveTokenWithRefresh(lookupHost)` and returns `username=x-access-token` + `password=<token>` whenever the active token source ends with `_TOKEN`. Therefore:
  - For **HTTPS remotes** with `gh` as credential helper, setting `GH_TOKEN` in a child process environment makes both `gh` AND `git` authenticate with Hopper's token.
  - For **SSH remotes**, `GH_TOKEN` has no effect on `git push` (git uses the user's SSH keys/agent).
- **Ambient shell env caveat:** When Hopper is configured to reuse `gh auth login` (no Hopper-configured token), an ambient `GH_TOKEN` or `GITHUB_TOKEN` exported in the user's shell will silently take precedence over `gh auth login`. Decide explicitly whether Hopper should honor ambient `GH_TOKEN` (standard `gh` UX) or strip it when explicitly bound to stored `gh auth login`.

---

## 3. Validating a User-Provided GitHub Token During `hopper setup`

### Comparing validation approaches

| Approach | Validates liveness & user login? | Inspects classic PAT scopes? | Inspects fine-grained PAT permissions? | Side effects / caveats |
| --- | --- | --- | --- | --- |
| **Direct `GET https://api.github.com/user`** (`Authorization: Bearer <token>`) | Yes (`200` + `login`, `401` on bad/expired/revoked) | Yes — reads **`X-OAuth-Scopes`** header | No — GitHub omits `X-OAuth-Scopes` for `github_pat_` | Zero `gh` dependency, zero risk of fallback to stored `gh` creds, also exposes `GitHub-Authentication-Token-Expiration` header |
| **`gh auth status --active --hostname github.com`** with `GH_TOKEN=<token>` | Yes (runs GraphQL `viewer { login }` + `GET /`) | Partial — prints warning for missing `repo`/`read:org` on `ghp_`/`gho_`, **still exits `0`**; `--json` exposes `scopes` | No — skips scope check (`expectScopes` only checks `ghp_`/`gho_`, and `HeaderHasMinimumScopes("")` returns `nil`) | Requires `gh` installed; empty `GH_TOKEN=""` falls through to keyring; `--json` requires `gh` ≥ v2.81.0 and always exits `0` |
| **`gh auth login --with-token`** | Yes | Enforces `repo` + `read:org` | No (and `gh` docs discourage it for fine-grained PATs) | **Destructive** — overwrites the user's global `gh` config/keyring; **do not use** for Hopper token setup |

### Classic PAT vs Fine-Grained PAT introspection differences

- **Token prefixes** ([About authentication to GitHub](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/about-authentication-to-github)):
  - `ghp_` — Personal access token (classic)
  - `github_pat_` — Fine-grained personal access token
  - `gho_` — OAuth app access token
  - (`ghu_` / `ghs_` / `ghr_` — GitHub App user, installation, and refresh tokens)
- **Classic PATs (`ghp_`) and OAuth tokens (`gho_`):** `GET https://api.github.com/user` succeeds with `200 OK` even with zero scopes (returning the public user response; [REST API endpoints for users](https://docs.github.com/en/rest/users/users)) and includes the **`X-OAuth-Scopes`** response header listing all granted scopes (verified live on `api.github.com`: `X-OAuth-Scopes: gist, read:org, repo, workflow`).
- **Fine-grained PATs (`github_pat_`):** `GET https://api.github.com/user` also succeeds with `200 OK` and requires **no permissions** to return the basic user object, **but GitHub does NOT return `X-OAuth-Scopes`**. GitHub currently provides **no API endpoint or response header to introspect the repository list or granular permissions** granted to a fine-grained PAT.
- **Expiration header (both types):** When a token has an expiration date, GitHub includes the **`GitHub-Authentication-Token-Expiration`** response header (e.g., `YYYY-MM-DD HH:MM:SS UTC`), which `hopper setup` can surface to the user.

### Recommended validation algorithm for `hopper setup`

1. **Sanitize first:** Trim whitespace and reject empty input before any API/CLI call (prevents accidental empty-string fallthrough).
2. **Classify by prefix:** Detect `github_pat_` (fine-grained), `ghp_` (classic), or `gho_` (OAuth).
3. **Call `GET https://api.github.com/user`** directly with headers:
   - `Authorization: Bearer <token>`
   - `Accept: application/vnd.github+json`
   - `X-GitHub-Api-Version: 2022-11-28`
   - On `401`: fail with a clear "invalid, expired, or revoked token" message.
   - On `200`: capture `login`, `X-OAuth-Scopes`, and `GitHub-Authentication-Token-Expiration`.
4. **Scope check (classic / OAuth tokens):**
   - Parse `X-OAuth-Scopes` (split on `,`, trim each entry).
   - Require `repo` (for private + public repos). If only `public_repo` is present, accept with a warning that private repositories will fail. If neither `repo` nor `public_repo` is present, fail and show the required scopes.
5. **Best-effort probe (fine-grained PATs):**
   - Tell the user explicitly that GitHub does not allow automatic permission inspection for fine-grained PATs and display the required checklist (`Metadata: Read-only`, `Issues: Read-only` [or `Read and write`], `Pull requests: Read and write`, `Contents: Read and write`).
   - If a target `{owner}/{repo}` is already known (for example, parsed from the current workspace's `origin` remote), run safe read-only probes:
     - `GET /repos/{owner}/{repo}` — `200` confirms the repository is in the token's selected repository list (`Metadata: Read-only`); `404` on a private repo indicates the repo wasn't granted.
     - `GET /repos/{owner}/{repo}/issues?per_page=1` — `200` confirms `Issues: Read-only` on a private repo (note: on public repos this succeeds regardless of `Issues` permission).
   - **Never attempt mutating probes** (e.g., creating dummy branches/PRs) during setup; surface clear runtime error messages if `gh pr create` or `git push` later returns `403` / `Resource not accessible by personal access token`.

---

## 4. Detecting an Existing `gh auth login` Session Cleanly

Verified from `cli/cli` [`pkg/cmd/auth/status/status.go`](https://github.com/cli/cli/blob/trunk/pkg/cmd/auth/status/status.go), `gh auth status --help` ([manual](https://cli.github.com/manual/gh_auth_status)), and live testing on `gh` v2.104.0.

### Behavior matrix (`gh auth status`)

| Scenario | Command | Exit code | `stdout` | `stderr` |
| --- | --- | --- | --- | --- |
| Logged in, active account valid | `gh auth status --active --hostname github.com` | **`0`** | Human-readable status block (`✓ Logged in to github.com account <login> (...)`) | Empty (with `GH_NO_UPDATE_NOTIFIER=1`) |
| Not logged in (no hosts or host missing) | `gh auth status --active --hostname github.com` | **`1`** | Empty | `You are not logged into any GitHub hosts...` or `You are not logged into any accounts on github.com` |
| Active token invalid / expired / timeout | `gh auth status --active --hostname github.com` | **`1`** | Empty | Full status block (`X Failed to log in...`, `- Error: ...`) |
| Valid classic PAT missing `repo`/`read:org` | `gh auth status --active --hostname github.com` | **`0`** | Status block + `! Missing required token scopes: ...` warning | Empty |
| Logged in, active account valid (`--json`) | `gh auth status --active --hostname github.com --json hosts` | **`0`** | `{"hosts":{"github.com":[{"state":"success","active":true,"host":"github.com","login":"...","tokenSource":"keyring","scopes":"...","gitProtocol":"https"}]}}` | Empty |
| Not logged in (`--json`) | `gh auth status --active --hostname github.com --json hosts` | **`0`** | `{"hosts":{}}` | `You are not logged into any GitHub hosts...` |
| Invalid `GH_TOKEN` (`--json`) | `gh auth status --active --hostname github.com --json hosts` | **`0`** | `{"hosts":{"github.com":[{"state":"error","error":"non-200 OK status code: 401...","active":true,"host":"github.com","login":"","tokenSource":"GH_TOKEN","gitProtocol":"https"}]}}` | Empty |

### Implementation rules for Hopper

1. **Always pass `--active --hostname github.com`** (or the target host):
   - Without `--active`, `statusRun` validates **every** stored account on **every** host (`status.go` lines 349–369). A single expired inactive account or unrelated enterprise host causes exit `1` even when the active `github.com` account is healthy.
2. **Strip `GH_TOKEN` and `GITHUB_TOKEN` when specifically probing for stored `gh auth login`:**
   - If the user has an ambient `GH_TOKEN` or `GITHUB_TOKEN` exported, `gh auth status` reports that env var (`tokenSource: "GH_TOKEN"` / `"GITHUB_TOKEN"`) instead of their stored keyring/`hosts.yml` login. Remove `GH_TOKEN` and `GITHUB_TOKEN` from the child process `env` when checking whether `gh auth login` is configured.
3. **Always set `GH_NO_UPDATE_NOTIFIER=1` and `GH_PROMPT_DISABLED=1`:**
   - Without `GH_NO_UPDATE_NOTIFIER=1`, `gh` checks for new releases every 24h and writes an upgrade notice to `stderr` (observed directly during testing on `gh` v2.104.0).
4. **Handle `--json hosts` version compatibility and exit-0 semantics:**
   - `gh auth status --json hosts` was added in **`gh` v2.81.0** (released 2025-10-01).
   - **Never rely on exit code alone with `--json`:** `status.go` explicitly returns `nil` (exit `0`) in machine-readable mode even when unauthenticated or when `state` is `"error"`, `"timeout"`, or `"refresh_expired"`. Always parse `stdout` JSON and require `entry.active === true && entry.state === "success"`.
   - If running on `gh` < v2.81.0 (stderr contains `unknown flag: --json`), fall back to `gh auth status --active --hostname github.com` and check `exitCode === 0` (or `gh auth token --hostname github.com` + `GET /user` if you also need the login name and scopes).
5. **Be careful with timeouts & refreshable tokens (`--no-refresh`):**
   - `cli/cli` [`pkg/cmd/auth/status/status.go`](https://github.com/cli/cli/blob/trunk/pkg/cmd/auth/status/status.go) warns that `gh auth status` automatically refreshes expired or near-expiry refreshable tokens unless `--no-refresh` is passed, and killing the process mid-refresh can lose a rotating refresh token. Use a generous timeout (e.g., ≥ 15s) rather than aggressively killing `gh auth status`, or pass `--no-refresh` for read-only checks if you are willing to treat expired-but-refreshable tokens as needing a refresh.

---

## Primary Sources

- **GitHub REST API — Sub-issues:** <https://docs.github.com/en/rest/issues/sub-issues>
- **GitHub REST API — Issues:** <https://docs.github.com/en/rest/issues/issues>
- **GitHub REST API — Pull Requests:** <https://docs.github.com/en/rest/pulls/pulls>
- **GitHub REST API — Users (`GET /user`):** <https://docs.github.com/en/rest/users/users>
- **GitHub Docs — Permissions required for fine-grained personal access tokens:** <https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens>
- **GitHub Docs — Scopes for OAuth apps (classic PAT scopes):** <https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps>
- **GitHub Docs — Managing your personal access tokens (fine-grained PAT limitations):** <https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens>
- **GitHub Docs — About authentication to GitHub (token prefixes):** <https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/about-authentication-to-github>
- **GitHub GraphQL API — Forming calls with GraphQL:** <https://docs.github.com/en/graphql/guides/forming-calls-with-graphql>
- **GitHub CLI Manual — Environment (`gh help environment`):** <https://cli.github.com/manual/gh_help_environment>
- **GitHub CLI Manual — `gh auth status`:** <https://cli.github.com/manual/gh_auth_status>
- **GitHub CLI Manual — `gh auth login`:** <https://cli.github.com/manual/gh_auth_login>
- **GitHub CLI Manual — `gh auth token`:** <https://cli.github.com/manual/gh_auth_token>
- **`cli/cli` source — `gh auth status` implementation:** <https://github.com/cli/cli/blob/trunk/pkg/cmd/auth/status/status.go>
- **`cli/cli` source — OAuth scope checking (`GetScopes`, `HeaderHasMinimumScopes`):** <https://github.com/cli/cli/blob/trunk/pkg/cmd/auth/shared/oauth_scopes.go>
- **`cli/cli` source — `gh auth git-credential` helper:** <https://github.com/cli/cli/blob/trunk/pkg/cmd/auth/gitcredential/helper.go>
- **`cli/cli` source — `gh issue view` GraphQL query (`FindIssueOrPR`):** <https://github.com/cli/cli/blob/trunk/pkg/cmd/issue/shared/lookup.go>
- **`cli/cli` source — `gh pr create` GraphQL queries (`RepositoryNetwork`, `CreatePullRequest`):** <https://github.com/cli/cli/blob/trunk/api/queries_repo.go>, <https://github.com/cli/cli/blob/trunk/api/queries_pr.go>
- **`cli/go-gh` source — token precedence (`tokenForHost`):** <https://github.com/cli/go-gh/blob/trunk/pkg/auth/auth.go>
- **`cli/cli` release introducing `gh auth status --json` (`v2.81.0`):** <https://github.com/cli/cli/releases/tag/v2.81.0>
