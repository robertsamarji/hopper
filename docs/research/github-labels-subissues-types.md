# GitHub Labels, Sub-issues, and Issue Types Querying (`gh`, REST, Search, GraphQL)

Research note for [robertsamarji/hopper#30](https://github.com/robertsamarji/hopper/issues/30) (map: [#28](https://github.com/robertsamarji/hopper/issues/28)).

Claims below are grounded in official GitHub documentation, `gh` CLI documentation (`gh` v2.104.0), and live read-only API/CLI verification against `robertsamarji/hopper` (personal user-owned repository) and `cli/cli` (organization-owned repository) on 2026-12-22.

---

## Executive Summary

- **No single endpoint satisfies every filter natively without tradeoffs.**
  - **GitHub Advanced Search** (REST `GET /search/issues?advanced_search=true` or GraphQL `search(type: ISSUE_ADVANCED, ...)`, which `gh issue list` uses whenever `--label`, `--type`, or `--search` is passed) is the only server-side path supporting **label AND**, **label OR**, **label exclusion (`-label:...`)**, **type exclusion (`-type:...` / `no:type`)**, and **PR exclusion (`type:issue` / `is:issue`)** together — but search is capped at **1,000 results** per query.
  - **REST `GET /repos/{owner}/{repo}/issues`** and **GraphQL `repository.issues`** have **no 1,000-result cap**, but REST `labels=` only supports **AND** (no OR, no exclusion) and mixes PRs into the response, while GraphQL `repository.issues` `labels` / `filterBy.labels` only supports **OR** (no AND, no exclusion) and `filterBy.type` cannot express `none` or `*`.
- **Sub-issue detection (`has children?`) is O(1) and works identically on personal and org repos.** Both REST (`sub_issues_summary.total` on list and single-issue payloads) and GraphQL (`subIssuesSummary { total }`) expose the child count directly without extra queries or preview headers on `github.com`.
- **Issue Types are now GA on both organization and personal user-owned repositories** (default `Task`, `Bug`, `Feature`, plus up to 25 custom types). However, account-level enumeration differs (`/orgs/{org}/issue-types` requires org permissions; `/user/issue-types` requires `read:user` and fails on other users), so Hopper should **always enumerate issue types at the repository level** (`GET /repos/{owner}/{repo}/issue-types` or GraphQL `repository.issueTypes`).
- **Hopper's existing PAT scopes in `README.md` already cover all three features** (Labels, Sub-issues, Issue Types) as long as issue types are read from repository endpoints rather than `/orgs/{org}/issue-types` or `/user/issue-types`.

---

## 1. GitHub Labels

### Comparison Matrix

| Interface | Multiple Positive Labels | Negative / Excluded Labels | Case Sensitivity | Pagination & Cap | Pull Requests Returned? |
| --- | --- | --- | --- | --- | --- |
| **`gh issue list`** | `--label a --label b` (or `--label "a,b"`) -> **AND**; `--search 'label:a,b'` or `OR` -> **OR** | No dedicated flag; use `--search '-label:foo'` | Case-insensitive | `--limit N` (default `30`); cursor-paginated internally; 1,000 cap when search is triggered | **No** (always issues only) |
| **REST `/repos/{owner}/{repo}/issues`** | `labels=a,b` -> **AND** | **Not supported** | Case-insensitive | `per_page` (default `30`, max `100`), `page` / `Link` header; no 1,000 cap | **Yes** (must filter out items with `pull_request` key) |
| **REST `/search/issues`** | `label:a label:b` -> **AND**; `label:a,b` or `(label:a OR label:b)` with `advanced_search=true` -> **OR** | `-label:foo` / `-label:"foo bar"` | Case-insensitive | `per_page` (max `100`), `page`; **hard cap of 1,000 results** | **Yes** unless `is:issue` or `type:issue` is in `q` |
| **GraphQL `repository.issues`** | `labels: [...]` or `filterBy: { labels: [...] }` -> **OR** | **Not supported** | Case-insensitive | Relay cursor (`first`/`last` max `100`, `after`/`before`); no 1,000 cap | **No** (`Issue` type only) |
| **GraphQL `search`** | `type: ISSUE_ADVANCED` supports space (`AND`), `,` (`OR`), and boolean `AND`/`OR` + `(...)` | `-label:foo` | Case-insensitive | Relay cursor (`first`/`last` max `100`, `after`/`before`); **hard cap of 1,000 results** | **Yes** unless `is:issue` or `type:issue` is in `query` |

### Verified Details & Primary Sources

1. **`gh issue list` (`GH_DEBUG=api` verified on `gh` v2.104.0)**
   - Without `--label`, `--type`, or `--search`, `gh issue list` runs GraphQL `repository.issues(first: $limit, states: $states, filterBy: ...)`.
   - With `--label`, `--type`, or `--search`, `gh issue list` switches to GraphQL `search(type: ISSUE_ADVANCED, last: $limit, after: $after, query: $query)`.
   - Because `--label` uses Cobra's repeatable slice flag, both `--label "wayfinder:map" --label "wayfinder:research"` and `--label "wayfinder:map,wayfinder:research"` produce `label:wayfinder:map label:wayfinder:research repo:robertsamarji/hopper state:open type:issue` (**AND**).
   - No `--exclude-label` flag exists ([`gh issue list` manual](https://cli.github.com/manual/gh_issue_list)); exclusions require `--search '-label:"wayfinder:map"'` (which `gh` wraps in `( -label:"wayfinder:map" ) repo:... state:open type:issue`).
   - Case-insensitivity verified live: `gh issue list --repo robertsamarji/hopper --label "WAYFINDER:MAP"` returned `#28`.

2. **REST `GET /repos/{owner}/{repo}/issues`** ([List repository issues](https://docs.github.com/en/rest/issues/issues#list-repository-issues))
   - `labels` is a comma-separated list of label names (`labels=bug,ui,@high`) with **AND** semantics. Verified live on `robertsamarji/hopper`: `?labels=wayfinder:map,wayfinder:research&state=all` returned `[]`, while `?labels=WAYFINDER:MAP&state=all` returned `[28, 1]` (case-insensitive).
   - **Pull-request gotcha**: GitHub's REST API considers every pull request an issue, so `/repos/{owner}/{repo}/issues` returns both issues and pull requests. Pull requests carry a `"pull_request"` object key; regular issues do not (verified live on `robertsamarji/hopper`: PRs `#26` and `#27` had `"pull_request"`, issues `#28`–`#35` did not).
   - **Pagination**: `per_page` (default `30`, max `100`) and `page`, following `Link` header `rel="next"` ([Using pagination in the REST API](https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api)).

3. **GitHub Search (`GET /search/issues` & GraphQL `search`)** ([Searching issues and pull requests](https://docs.github.com/en/search-github/searching-on-github/searching-issues-and-pull-requests), [Filtering and searching issues and pull requests](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/filtering-and-searching-issues-and-pull-requests))
   - **AND vs. OR**: Space-separated qualifiers (`label:a label:b`) are implicit **AND**; comma-separated values (`label:a,b` or `label:"help wanted",bug`) are **OR**. Explicit `AND` / `OR` operators and parentheses (up to 5 nesting levels) require advanced search: `advanced_search=true` on REST `GET /search/issues` ([REST Search docs](https://docs.github.com/en/rest/search/search#search-issues-and-pull-requests)) or `type: ISSUE_ADVANCED` in GraphQL `search`. Verified live on `robertsamarji/hopper`: `(label:wayfinder:map OR label:wayfinder:research)` returned `issueCount: 0` under `type: ISSUE`, and `issueCount: 7` under `type: ISSUE_ADVANCED` and REST `advanced_search=true`.
   - **Exclusions**: `-label:foo` or `-label:"foo bar"` excludes items with that label (note: issues with zero labels still match `-label:foo`). Note from GitHub docs: `-` exclusion does not work on `no:` missing-metadata qualifiers.
   - **PR exclusion**: Always include `is:issue` or `type:issue`; otherwise search returns both issues and PRs.
   - **1,000-result cap**: Search endpoints return at most **1,000 results** per query ([REST Search docs](https://docs.github.com/en/rest/search/search)).

4. **GraphQL `Repository.issues`** ([GraphQL Objects](https://docs.github.com/en/graphql/reference/objects), [GraphQL Input Objects](https://docs.github.com/en/graphql/reference/input-objects))
   - Both the top-level `labels` argument and `filterBy: { labels: [...] }` use **OR** semantics (verified live on `robertsamarji/hopper`: `["wayfinder:map", "wayfinder:research"]` returned `totalCount: 7` for both).
   - Case-insensitive (`filterBy: { labels: ["WAYFINDER:MAP"] }` returned `totalCount: 2`).
   - Schema introspection of `IssueFilters` confirms there is no label-exclusion field (`assignee`, `createdBy`, `labels`, `mentioned`, `milestone`, `milestoneNumber`, `since`, `states`, `type`, `issueFieldValues`, `viewerSubscribed`).

---

## 2. Sub-issues (Detecting Child Sub-issues)

### Detection Surfaces

| Surface | Field / Endpoint | Output for Parent (`#28`, 7 children) | Output for Leaf (`#30`, 0 children) | Output for PR (`#27`) | Preview Header Needed? |
| --- | --- | --- | --- | --- | --- |
| **REST List & Single Issue** (`GET /repos/{owner}/{repo}/issues`, `.../issues/{n}`) | `sub_issues_summary` | `{"completed":0,"percent_completed":0,"total":7}` | `{"completed":0,"percent_completed":0,"total":0}` | Field omitted (`has("sub_issues_summary") == false`) | **No** |
| **REST Sub-issues Endpoint** (`GET /repos/{owner}/{repo}/issues/{n}/sub_issues`) | Array of child issue objects (also `parent_issue_url` on each child) | Paginated list (`per_page` max `100`) | `[]` | N/A | **No** |
| **GraphQL `Issue`** | `subIssuesSummary { total completed percentCompleted }` | `{"total":7,"completed":0,"percentCompleted":0}` | `{"total":0,"completed":0,"percentCompleted":0}` | N/A (`Issue` type only) | **No** on live `github.com` (see note) |
| **GraphQL `Issue`** | `subIssues(first: N) { totalCount nodes { number } }` | `totalCount: 7` | `totalCount: 0` | N/A | **No** on live `github.com` |
| **`gh issue list --json` / `gh issue view --json`** | `subIssuesSummary`, `subIssues`, `parent` | `subIssuesSummary.total == 7` | `subIssuesSummary.total == 0` | N/A | Managed by `gh` (`gh` 2.94+ for sub-issue CLI support; verified on `2.104.0`) |

### Key Findings & Caveats

1. **Best way to check "has child sub-issues?"**:
   - **REST**: Read `.sub_issues_summary.total > 0` directly from `GET /repos/{owner}/{repo}/issues` or `GET /repos/{owner}/{repo}/issues/{n}` — **no extra API call per issue** is needed.
   - **GraphQL / `gh`**: Request `subIssuesSummary { total }` (or `--json subIssuesSummary`) rather than `subIssues { totalCount }`. Querying `subIssues(first: ...)` inflates GraphQL node-cost calculations for every issue in the list, whereas `subIssuesSummary` is a scalar rollup object.
   - **To fetch the children themselves**: Use `GET /repos/{owner}/{repo}/issues/{n}/sub_issues` (REST, [Sub-issues REST docs](https://docs.github.com/en/rest/issues/sub-issues)) or `issue.subIssues(first: 100, after: ...)` (GraphQL).
2. **Preview header status (`GraphQL-Features: sub_issues`)**:
   - During public preview, GitHub required `GraphQL-Features: sub_issues` for GraphQL sub-issue queries.
   - Live testing on 2026-12-22 confirmed that GraphQL `subIssuesSummary`, `subIssues`, and `parent` all succeed **without** `GraphQL-Features: sub_issues` (and `gh issue list --json subIssuesSummary` only sends `Graphql-Features: merge_queue`). Since Hopper targets `github.com` only, the header is not required in production (sending it remains harmless).
3. **Personal vs. organization repositories**:
   - Sub-issues work **identically** on personal user-owned repositories and organization-owned repositories (verified live on personal repo `robertsamarji/hopper`; [Adding sub-issues](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/adding-sub-issues) documents the same limits across accounts: up to **100 sub-issues per parent** and **8 nesting levels**).

---

## 3. GitHub Issue Types

### Exact Representations & Untyped Behavior

- **REST (`GET /repos/{owner}/{repo}/issues`, `.../issues/{n}`, `GET /search/issues`)**:
  - Exposed on the `type` field of each issue object ([List repository issues](https://docs.github.com/en/rest/issues/issues#list-repository-issues)).
  - **Typed issue** (verified on `cli/cli#10756`):
    ```json
    {
      "id": 11829048,
      "node_id": "IT_kwDOA48Fh84AtH84",
      "name": "Bug",
      "description": "An unexpected problem or behavior",
      "color": "red",
      "created_at": "2024-02-04T05:12:26Z",
      "updated_at": "2024-07-26T13:07:15Z",
      "is_enabled": true
    }
    ```
  - **Untyped issue** (verified on `robertsamarji/hopper#28`–`#35`): `"type": null`.
- **GraphQL (`Issue.issueType`)**:
  - `IssueType` fields (schema-introspected): `id`, `name`, `description`, `color` (`IssueTypeColor`), `isEnabled`, `pinnedFields`, `issues`.
  - **Untyped issue**: `"issueType": null` (verified on `robertsamarji/hopper#28`, `#30`).
- **`gh` CLI**:
  - Filtering: `gh issue list --type <name>` (switches to `search(type: ISSUE_ADVANCED, query: "... type:<name> type:issue")`).
  - Output: `--json issueType` (returns `null` when untyped, or `{ id, name, description, color }`).

### Filtering & Search Syntax

| Surface | Match by Name | Case-Sensitive? | Match Any Typed | Match Untyped Only | Exclude a Type |
| --- | --- | --- | --- | --- | --- |
| **REST `/repos/{owner}/{repo}/issues`** | `type=Bug` | **No** (`type=bug` == `type=Bug`, verified on `cli/cli`) | `type=*` | `type=none` | **Not supported** |
| **GraphQL `repository.issues(filterBy: ...)`** | `filterBy: { type: "Bug" }` | **No** (`"bug"` == `"Bug"`, verified on `cli/cli`) | **Not supported** (`"*"` returned `0`) | **Not supported** (`"none"` returned `0`) | **Not supported** |
| **Search API / `gh --search`** | `type:Bug` / `type:"Feature"` | **No** (`type:bug` == `type:Bug`, verified on `cli/cli`) | `-no:type` (advanced/search) | `no:type` (verified on `hopper`: `8`) | `-type:Bug` (matches other types **and** untyped issues — verified on `cli/cli`: `no:type` = 6864, `-type:Bug` = 6860) |
| **`gh issue list --type`** | `--type Bug` | **No** (delegates to `type:Bug` in `ISSUE_ADVANCED` search) | Use `--search '-no:type'` | Use `--search 'no:type'` | Use `--search '-type:Bug'` |

Note on reserved search tokens: in GitHub Search, `type:issue` and `type:pr` select item kind (issue vs. pull request), whereas `type:<issue_type_name>` selects Issue Type.

### Organization vs. Personal User-Owned Repositories & Enumeration

- **Availability**: Per [Managing issue types](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/managing-issue-types), Issue Types are available across **both organization-owned and personal user-owned repositories** on `github.com`. Every organization and personal user account includes three default types (**Task**, **Bug**, **Feature**) and supports up to **25** issue types (editable, disableable, or deletable in Settings -> Planning -> Issue types). Verified live on personal repo `robertsamarji/hopper`.
- **Critical enumeration difference**:
  - **Repository-level (works everywhere)**:
    - REST: `GET /repos/{owner}/{repo}/issue-types` ([REST Repos Issue Types](https://docs.github.com/en/rest/repos/issue-types)) returns **enabled** issue types inherited from the owner (verified `200 OK` on both `robertsamarji/hopper` and `cli/cli`).
    - GraphQL: `repository(owner, name) { issueTypes(first: 25) { nodes { id name isEnabled } } }` (verified `200 OK` on `robertsamarji/hopper`).
  - **Account-level (asymmetric)**:
    - Organizations: `GET /orgs/{org}/issue-types` ([REST Orgs Issue Types](https://docs.github.com/en/rest/orgs/issue-types)) and GraphQL `organization.issueTypes` exist and return all org types (including disabled), requiring `read:org` / `Issue Types (org): read`.
    - Personal users: `GET /users/{username}/issue-types` does **not** exist (`404`). Only `GET /user/issue-types` (authenticated user only, [REST Users Issue Types](https://docs.github.com/en/rest/users/issue-types)) exists and requires `read:user` / `Issue Types (user): read` (returned `403` without `read:user`). GraphQL `user(login) { issueTypes }` returned `FORBIDDEN` (`"does not have permission to retrieve issueType information"`).
  - **Recommendation for Hopper**: Always use `GET /repos/{owner}/{repo}/issue-types` (or GraphQL `repository.issueTypes`) rather than `/orgs/...` or `/user/...`.

---

## 4. Pagination, Rate Limits, and Token Scopes

### Rate-Limit Budgets & Query Efficiency

| API / Tool | Primary Rate Limit (User PAT) | `GITHUB_TOKEN` (Actions) | Secondary Limits & Hard Caps | Efficiency Tradeoffs |
| --- | --- | --- | --- | --- |
| **REST Core** (`/repos/{owner}/{repo}/issues`) | **5,000 requests/hr** (`60/hr` unauthenticated) ([REST rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)) | `1,000 req/hr/repo` (`15,000` GHEC) | Max `100` concurrent requests; `900 pts/min` single REST endpoint; no 1,000-result cap | Includes PRs (wasted bandwidth/pages on PR-heavy repos); no label OR/exclusion; already includes `sub_issues_summary` and `type` per item |
| **REST Search** (`/search/issues`) | **30 requests/min** (`10/min` unauthenticated; `10/min` for `search_type=semantic\|hybrid`) ([REST Search docs](https://docs.github.com/en/rest/search/search)) | Subject to search limits | **1,000-result cap** (`10 x 100`) | Full server-side filtering (`is:issue`, `OR`, `-label:`, `no:type`), but tight 30 req/min burst ceiling |
| **GraphQL `repository.issues`** | **5,000 points/hr** (`10,000` via GHEC-owned app) ([GraphQL rate limits](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api)) | `1,000 pts/hr/repo` (`15,000` GHEC) | Min `1 pt`/query (`first`/`last` `1..100`, max `500,000` nodes/call); `2,000 pts/min`; no 1,000-result cap | **1 point per 100 issues** with `labels(first:20)`, `issueType`, and `subIssuesSummary` (verified live `cost: 1`); no PR noise; weak server-side filters (OR-only labels, no exclusions, no `type:none`) |
| **GraphQL `search(type: ISSUE_ADVANCED)`** | Shares **5,000 points/hr** GraphQL budget | Shares `1,000 pts/hr/repo` | **1,000-result cap**; `2,000 pts/min`; `90s` CPU/`60s` real | Best combined filter expressiveness without hitting REST Search's 30 req/min limit; ideal for interactive/filtered Hopper runs under 1,000 matches |
| **`gh issue list`** | Uses GraphQL (`5,000 points/hr`) | Uses GraphQL | `--limit` default `30`; 1,000 cap whenever `--label`, `--type`, or `--search` is passed | Easiest CLI wrapper, but no incremental cursor resumption and spawns an external process |

### Required PAT Permissions vs. Hopper's `README.md`

Hopper's `README.md` (`#### Required GitHub PAT Permissions`) currently documents:
- **Classic PAT**: `repo` (or `public_repo` for public repositories only)
- **Fine-grained PAT**: `Metadata: Read-only`, `Issues: Read-only` (or `Read and write`), `Pull requests: Read and write`, `Contents: Read and write`

Checking each capability against GitHub's official docs and observed `X-Accepted-OAuth-Scopes` headers:

| Capability | Classic PAT Scope | Fine-Grained PAT Permission | Covered by `README.md`? |
| --- | --- | --- | --- |
| Read/filter issues & labels (`REST /issues`, Search, GraphQL `issues`, `gh issue list`) | `repo` (or `public_repo` for public repos; `X-Accepted-OAuth-Scopes: repo`) | `Metadata: Read-only` + `Issues: Read-only` ([List repository issues](https://docs.github.com/en/rest/issues/issues#list-repository-issues)) | **Yes** |
| Read sub-issues (`sub_issues_summary`, `subIssuesSummary`, `GET .../sub_issues`, `.../parent`) | `repo` (or `public_repo` for public repos) | `Issues: Read-only` (+ `Metadata: Read-only`) ([Sub-issues REST docs](https://docs.github.com/en/rest/issues/sub-issues)) | **Yes** |
| Read Issue Type on issues (`issue.type`, `issue.issueType`, `--type`) | `repo` (or `public_repo` for public repos) | `Issues: Read-only` (+ `Metadata: Read-only`) | **Yes** |
| Enumerate available Issue Types for a repo (`GET /repos/{owner}/{repo}/issue-types`, GraphQL `repository.issueTypes`) | `repo` (`X-Accepted-OAuth-Scopes: repo` verified live) | `Metadata: Read-only` ([REST Repos Issue Types](https://docs.github.com/en/rest/repos/issue-types)) | **Yes** |
| Edit labels, sub-issues, or issue type on an issue | `repo` (or `public_repo`) | `Issues: Read and write` | **Yes** (already listed as optional `Read and write`) |
| *Avoided:* Enumerate org-level Issue Types (`GET /orgs/{org}/issue-types`) | `read:org` | Organization `Issue Types: Read-only` ([REST Orgs Issue Types](https://docs.github.com/en/rest/orgs/issue-types)) | **No** — not needed if using `/repos/{owner}/{repo}/issue-types` |
| *Avoided:* Enumerate user-level Issue Types (`GET /user/issue-types`) | `read:user` (`403` without it, verified live) | User `Issue Types: Read-only` ([REST Users Issue Types](https://docs.github.com/en/rest/users/issue-types)) | **No** — not needed if using `/repos/{owner}/{repo}/issue-types` |

**Conclusion on `README.md`**: No PAT permission updates are required in `README.md`, provided Hopper enumerates issue types via `/repos/{owner}/{repo}/issue-types` (or GraphQL `repository.issueTypes`) and avoids `/orgs/{org}/issue-types` and `/user/issue-types`.

---

## Primary Sources Cited

- GitHub CLI Manual — `gh issue list`: https://cli.github.com/manual/gh_issue_list
- GitHub REST API — Issues: https://docs.github.com/en/rest/issues/issues
- GitHub REST API — Sub-issues: https://docs.github.com/en/rest/issues/sub-issues
- GitHub REST API — Repository Issue Types: https://docs.github.com/en/rest/repos/issue-types
- GitHub REST API — Organization Issue Types: https://docs.github.com/en/rest/orgs/issue-types
- GitHub REST API — User Issue Types: https://docs.github.com/en/rest/users/issue-types
- GitHub REST API — Search (`search/issues` & 1,000-result limit): https://docs.github.com/en/rest/search/search
- GitHub REST API — Pagination: https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api
- GitHub REST API — Rate limits: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
- GitHub GraphQL API — Objects, Input Objects, Rate & Query Limits: https://docs.github.com/en/graphql/reference/objects, https://docs.github.com/en/graphql/reference/input-objects, https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api
- GitHub Issues Docs — Filtering & searching, Adding sub-issues, Managing issue types: https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/filtering-and-searching-issues-and-pull-requests, https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/adding-sub-issues, https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/managing-issue-types, https://docs.github.com/en/search-github/searching-on-github/searching-issues-and-pull-requests
