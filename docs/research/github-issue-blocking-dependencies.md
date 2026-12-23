# GitHub GraphQL Issue Blocking Dependencies & Ordering

Research note for [robertsamarji/hopper#79](https://github.com/robertsamarji/hopper/issues/79) (map: [#78](https://github.com/robertsamarji/hopper/issues/78)).

Claims below are grounded in official GitHub documentation, GitHub's August 2025 GA changelog, `gh` CLI (`gh` v2.104.0), live GraphQL schema introspection, and live read-only queries against `robertsamarji/hopper` (personal user-owned repository), `cli/cli` (organization-owned repository), `microsoft/vscode`, and public repositories with cross-repository dependencies on 2026-12-23.

---

## Executive Summary

- **An O(1) open-blocker count exists directly on GraphQL `Issue`**: `issueDependenciesSummary { blockedBy }` (`IssueDependenciesSummary!`) returns the exact count of **open** issues currently blocking the issue (1:1 parity with REST's `issue_dependencies_summary.blocked_by`). Adding `issueDependenciesSummary` to Hopper's existing `OPEN_REPOSITORY_ISSUES_QUERY` (`issues(states: [OPEN], first: 100)`) adds **0 rate-limit points** and **0 GraphQL nodes** (`cost: 1`, `nodeCount: 10,100` — identical to baseline).
- **`blockedBy` connection is heavier and includes closed blockers**: `Issue.blockedBy` accepts **no state or filter arguments** (only Relay pagination + `orderBy: IssueDependencyOrder`) and returns **both open and closed blockers**. Consequently, `blockedBy { totalCount }` equals `totalBlockedBy` (open + closed) and **cannot** be used to test whether an issue is currently blocked. Adding `blockedBy(first: 10|50|100)` inside `issues(first: 100)` doubles primary rate-limit cost from `1` to `2` points per page and raises `nodeCount` from `10,100` to `11,100` / `15,100` / `20,100` (all well under GitHub's `500,000`-node cap).
- **Cross-repository native blockers are real and can reference private repos**: Native blocking dependencies work across repositories (`blockedBy.nodes[].repository.nameWithOwner` may differ from the queried repo). Because `IssueConnection.nodes` is `[Issue]` (nullable elements), inaccessible private cross-repo blockers cannot have their `Issue` fields resolved by an unauthorized token; rely on `issueDependenciesSummary.blockedBy === 0` for eligibility rather than assuming all blockers live in the current repo's open-issues list.
- **`Repository.issues` ordering supports only `CREATED_AT`, `UPDATED_AT`, and `COMMENTS` — never `NUMBER`**: When `orderBy` is omitted, GitHub defaults to **`CREATED_AT ASC`** (empirically proven on `microsoft/vscode`, not `number ASC` or `databaseId ASC`). `CREATED_AT ASC` does **not** reliably match `number ASC` when issues have been **transferred** or **imported** (or share a 1-second timestamp): transferred issues keep their original `createdAt` while receiving a newly minted higher `number` in the destination repository. For strict `number` ordering or deterministic tie-breaking, Hopper must sort client-side.
- **Zero preview headers and zero `README.md` PAT scope changes required**: Direct `fetch` to `https://api.github.com/graphql` with Hopper's existing headers (`packages/core/src/github-issues.ts`) and `gh api graphql` both work identically on personal and organization repositories with Hopper's documented Classic (`repo`/`public_repo`) and Fine-grained (`Metadata: Read-only`, `Issues: Read-only`) PAT permissions.

---

## 1. Blocking Dependencies on GraphQL `Issue`

### Exact GraphQL Schema (Live Introspection)

Introspecting all 82 fields on `__type(name: "Issue")` on `api.github.com/graphql` confirms **exactly three** native dependency fields on `Issue` (there is no `blockedBySummary`, `isBlocked`, or `dependencies` field):

| Field on `Issue` | Return Type | Arguments | Purpose |
| --- | --- | --- | --- |
| `issueDependenciesSummary` | `IssueDependenciesSummary!` | *(none)* | O(1) scalar rollup of open and total dependency counts |
| `blockedBy` | `IssueConnection!` | `orderBy: IssueDependencyOrder = {field: DEPENDENCY_ADDED_AT, direction: DESC}`, `first: Int`, `after: String`, `last: Int`, `before: String` | Paginated list of issues blocking this issue (**open and closed**) |
| `blocking` | `IssueConnection!` | Same as `blockedBy` | Paginated list of issues this issue is blocking (**open and closed**) |

#### `IssueDependenciesSummary` (Introspected Fields)

```graphql
type IssueDependenciesSummary {
  """Count of issues this issue is blocked by"""
  blockedBy: Int!

  """Count of issues this issue is blocking"""
  blocking: Int!

  """Total count of issues this issue is blocked by (open and closed)"""
  totalBlockedBy: Int!

  """Total count of issues this issue is blocking (open and closed)"""
  totalBlocking: Int!
}
```

#### `IssueDependencyOrder` & `IssueDependencyOrderField` (Introspected)

```graphql
input IssueDependencyOrder {
  field: IssueDependencyOrderField!
  direction: OrderDirection! # ASC | DESC
}

enum IssueDependencyOrderField {
  """Order issue dependencies by time of when the dependency relationship was added"""
  DEPENDENCY_ADDED_AT

  """Order issue dependencies by the creation time of the dependent issue"""
  CREATED_AT
}
```

#### `IssueConnection` & `IssueEdge` (Introspected)

```graphql
type IssueConnection {
  edges: [IssueEdge]
  nodes: [Issue]
  pageInfo: PageInfo!
  totalCount: Int!
}

type IssueEdge {
  cursor: String!
  node: Issue
}
```

Note that `nodes` is `[Issue]` (nullable list of nullable `Issue`) and `edge.node` is nullable `Issue`.

---

### Open vs. Closed Blockers: Live Parity Verification (GraphQL vs. REST)

Verified live against `robertsamarji/hopper` issues with real native dependencies: `#66`–`#71` (all `CLOSED`, forming a closed chain `#66 -> #67 -> #68 -> {#69, #70 -> #71}`) and `#79`–`#83` (all `OPEN`, with `#81` blocked by `#79`, and `#82`/`#83` each blocked by `#80` and `#81`):

| Issue | State | GraphQL `issueDependenciesSummary` | GraphQL `blockedBy(first: 50)` | REST `issue_dependencies_summary` |
| --- | --- | --- | --- | --- |
| `#68` | `CLOSED` | `blockedBy: 0`, `totalBlockedBy: 1`, `blocking: 0`, `totalBlocking: 2` | `totalCount: 1`, `nodes: [{ number: 67, state: "CLOSED" }]` | `blocked_by: 0`, `total_blocked_by: 1`, `blocking: 0`, `total_blocking: 2` |
| `#79` | `OPEN` | `blockedBy: 0`, `totalBlockedBy: 0`, `blocking: 1`, `totalBlocking: 1` | `totalCount: 0`, `nodes: []` | *(matches)* |
| `#81` | `OPEN` | `blockedBy: 1`, `totalBlockedBy: 1`, `blocking: 2`, `totalBlocking: 2` | `totalCount: 1`, `nodes: [{ number: 79, state: "OPEN" }]` | `blocked_by: 1`, `total_blocked_by: 1`, `blocking: 2`, `total_blocking: 2` |
| `#82` | `OPEN` | `blockedBy: 2`, `totalBlockedBy: 2`, `blocking: 0`, `totalBlocking: 0` | `totalCount: 2`, `nodes: [{ #81, OPEN }, { #80, OPEN }]` | `blocked_by: 2`, `total_blocked_by: 2`, `blocking: 0`, `total_blocking: 0` |
| `#83` | `OPEN` | `blockedBy: 2`, `totalBlockedBy: 2`, `blocking: 0`, `totalBlocking: 0` | `totalCount: 2`, `nodes: [{ #80, OPEN }, { #81, OPEN }]` | `blocked_by: 2`, `total_blocked_by: 2`, `blocking: 0`, `total_blocking: 0` |

Key behavioral takeaways:

1. **`issueDependenciesSummary.blockedBy` counts OPEN blockers only** (when blocker `#67` is `CLOSED`, `#68` reports `blockedBy: 0` and `totalBlockedBy: 1`). Likewise, `issueDependenciesSummary.blocking` counts **OPEN** blocked issues only (`#68` reports `blocking: 0` and `totalBlocking: 2`).
2. **`blockedBy` connection has no `states` or `filterBy` argument** and always returns **both open and closed blockers** (verified on `#67`–`#71`, where closed blockers appear in `blockedBy.nodes` with `state: "CLOSED"`).
3. **`blockedBy.totalCount` counts open + closed blockers** (equals `totalBlockedBy`, **not** `blockedBy`). Do **not** use `blockedBy { totalCount }` to check whether an issue is blocked.
4. **Platform limit**: GitHub's GA release limits each issue to **up to 50 issues per relationship type** (up to 50 `blockedBy` and 50 `blocking`; [GitHub Changelog, 2025-08-21](https://github.blog/changelog/2025-08-21-dependencies-on-issues/)). Consequently, `blockedBy(first: 50)` (the exact page size `gh` v2.104.0 uses for `gh issue view/list --json blockedBy`, verified via `GH_DEBUG=api`) fits all current blockers in one page, though callers should still honor `pageInfo { hasNextPage endCursor }` defensively in case GitHub raises the limit.
5. **`gh` CLI `--json` parity note**: As of `gh` v2.104.0, `gh issue list --json` and `gh issue view --json` expose `blockedBy` and `blocking` (fetching `blockedBy(first: 50)`), but do **not** yet expose `issueDependenciesSummary`. Direct GraphQL (which Hopper's `packages/core/src/github-issues.ts` already uses) is the way to get `issueDependenciesSummary`.

---

### GraphQL Node-Cost & Primary Rate-Limit Impact

Per [Rate limits and query limits for the GraphQL API](https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api):

- **Primary rate limit**: 5,000 points/hour per user (1,000 points/hour/repo for `GITHUB_TOKEN` in Actions; 10,000 for GHEC apps).
- **Point calculation formula**: Sum the worst-case number of requests needed to fulfill each unique connection assuming every `first`/`last` limit is reached, divide by `100`, and round to the nearest integer (minimum `1` point).
- **Per-call node limit**: Maximum **500,000 total nodes** per GraphQL call; every connection must specify `first` or `last` in `1..100`.

Measured live on `robertsamarji/hopper` using `rateLimit(dryRun: true) { cost nodeCount limit remaining }` and confirmed with live (non-`dryRun`) `rateLimit { cost nodeCount }` on top of Hopper's exact `OPEN_REPOSITORY_ISSUES_QUERY` (`repository.issues(states: [OPEN], first: 100)` with `labels(first: 100)`, `issueType { name }`, `subIssuesSummary { total }`):

| Query Variant (inside `issues(states: [OPEN], first: 100)`) | Connection Requests | `rateLimit.cost` | `rateLimit.nodeCount` | Open-Blocker Semantic Accuracy |
| --- | --- | --- | --- | --- |
| **Baseline** (current `OPEN_REPOSITORY_ISSUES_QUERY`) | `1 + 100 = 101` | **1** | **10,100** | N/A |
| **+ `issueDependenciesSummary { blockedBy totalBlockedBy blocking totalBlocking }`** | `1 + 100 = 101` | **1** *(+0)* | **10,100** *(+0)* | **Exact** (`blockedBy === 0` means unblocked) |
| **+ `blockedBy { totalCount }`** *(no `first:`)* | `1 + 100 = 101` | **1** *(+0)* | **10,100** *(+0)* | **Wrong** (includes closed blockers!) |
| **+ `blockedBy(first: 10) { totalCount nodes { ... } pageInfo { ... } }`** | `1 + 100 + 100 = 201` | **2** *(2×)* | **11,100** *(+1,000)* | Requires client-side `state === "OPEN"` filter + pagination if `hasNextPage` |
| **+ `blockedBy(first: 50) { totalCount nodes { ... } pageInfo { ... } }`** | `1 + 100 + 100 = 201` | **2** *(2×)* | **15,100** *(+5,000)* | Requires client-side `state === "OPEN"` filter (covers 50-blocker cap in 1 page) |
| **+ `blockedBy(first: 100) { totalCount nodes { ... } pageInfo { ... } }`** | `1 + 100 + 100 = 201` | **2** *(2×)* | **20,100** *(+10,000)* | Requires client-side `state === "OPEN"` filter |

**Why `issueDependenciesSummary` is strictly superior for `hopper flow` eligibility**:
- Just like `subIssuesSummary { total }` in Hopper's existing query, `issueDependenciesSummary` is a non-connection scalar rollup object (`0` additional connection requests, `0` additional nodes, `0` additional rate-limit points).
- If `hopper flow` only needs to know whether an issue is blocked (or how many open blockers it has), `issueDependenciesSummary { blockedBy }` answers that in O(1) at zero extra GraphQL cost.
- If `hopper flow` also wants to display *which* open issues are blocking a skipped issue in verbose/dry-run/diagnostic output, Hopper can either:
  1. **Lazy-fetch `blockedBy(first: 50)` only for issues where `issueDependenciesSummary.blockedBy > 0`** (keeps list pagination at `cost: 1` / `10,100` nodes when few issues are blocked), or
  2. **Include `blockedBy(first: 50)` inline** when listing if single-round-trip blocker titles/references are always displayed (`cost: 2` / `15,100` nodes per 100 issues — 3% of the 500,000-node limit, though 2× primary rate-limit points per page).

---

### Cross-Repository & Private/Inaccessible Blockers

1. **Cross-repository native blockers are supported and occur in production**:
   - Introspecting `AddBlockedByInput` (`issueId: ID!`, `blockingIssueId: ID!`) confirms dependency edges link arbitrary global GraphQL `Issue` node IDs (matching REST's global numeric `issue_id` parameter).
   - Verified live via GitHub Advanced Search (`is:issue is:open is:blocked`) on 2026-12-23:
     - `spudossity/infra#64` has `issueDependenciesSummary: { blockedBy: 2, totalBlockedBy: 2 }` and `blockedBy.nodes` pointing to `spudossity/gitops#167` (`OPEN`) and `spudossity/gitops#158` (`OPEN`).
     - `masterlifting/mcp-store#160` has `issueDependenciesSummary: { blockedBy: 2, totalBlockedBy: 2 }` and `blockedBy.nodes` pointing to `masterlifting/devcleaner#15` (`OPEN`) and `masterlifting/devcleaner#2` (`OPEN`).
   - **Design implications**:
     - Hopper **must not** compute blocked status by checking only whether a blocker exists in the current repository's fetched `OPEN` issues array — cross-repository blockers will not be in that array.
     - When rendering blocker references from `blockedBy.nodes`, Hopper should include `repository { nameWithOwner }` and format cross-repo blockers as `owner/repo#number` (not bare `#number`).
2. **Inaccessible / private cross-repository blockers**:
   - In GitHub's GraphQL schema, `IssueConnection.nodes` is `[Issue]` (nullable elements) and `IssueEdge.node` is nullable `Issue` precisely so GitHub can omit or return `null` for nodes the viewer's token is not authorized to read (for example, a Fine-grained PAT scoped only to repo A when an issue in repo A is blocked by a private issue in repo B, or an organization requiring SAML SSO authorization that the token lacks).
   - In all 100 public blocked issues sampled live via search, no discrepancy occurred between `issueDependenciesSummary.blockedBy` and visible open `blockedBy.nodes` (`withDiscrepancy: []`), because all sampled blockers were public. However, when private cross-repo blockers exist and the caller lacks access to the blocking repo:
     - `blockedBy.nodes` cannot expose private issue details and may contain fewer visible nodes than `issueDependenciesSummary.blockedBy` or `null` entries.
     - Using **`issueDependenciesSummary.blockedBy > 0`** for eligibility is therefore safer than inspecting `blockedBy.nodes` alone, and any code reading `blockedBy.nodes` must filter out `null` elements (matching Hopper's existing `extractLabelNames` / `nonNullNodes` null-filtering pattern in `packages/core/src/github-issues.ts`) and handle the case where `issueDependenciesSummary.blockedBy` exceeds the count of visible open nodes (e.g., displaying `"+N private/inaccessible blocker(s)"`).

---

## 2. Issue Ordering on `Repository.issues`

### Exact Schema (`orderBy: IssueOrder`)

Live introspection of `Repository.issues`, `IssueOrder`, `IssueOrderField`, and `OrderDirection`:

```graphql
# On Repository:
issues(
  orderBy: IssueOrder = null
  labels: [String!] = null
  states: [IssueState!] = null
  filterBy: IssueFilters = null
  after: String = null
  before: String = null
  first: Int = null
  last: Int = null
): IssueConnection!

input IssueOrder {
  field: IssueOrderField!
  direction: OrderDirection!
}

enum IssueOrderField {
  """Order issues by creation time"""
  CREATED_AT

  """Order issues by update time"""
  UPDATED_AT

  """Order issues by comment count"""
  COMMENTS
}

enum OrderDirection {
  ASC
  DESC
}
```

- **There is no `NUMBER` value in `IssueOrderField`** (and no `PRIORITY`, `ID`, or dependency-based order field).
- Both `field` and `direction` are required (`NON_NULL`) whenever `orderBy` is supplied.

### Default Ordering When `orderBy` Is Omitted

Verified empirically across 8 repositories (`robertsamarji/hopper`, `cli/cli`, `github/docs`, `oven-sh/bun`, `facebook/react`, `vercel/next.js`, `github/roadmap`, and `microsoft/vscode`):

- Omitting `orderBy` on `repository.issues(states: [OPEN], first: 100)` returns issues in **`CREATED_AT ASC`** order (oldest creation timestamp first).
- **Definitive proof distinguishing `CREATED_AT ASC` from `number ASC` / `databaseId ASC`**:
  On `microsoft/vscode`, `issues(states: [OPEN], first: 100)` (omitting `orderBy`) returned the **exact same sequence** as `issues(states: [OPEN], first: 100, orderBy: { field: CREATED_AT, direction: ASC })`, placing issue `#86667` (`createdAt: "2016-12-03T18:14:30Z"`, `databaseId: 535774412`) **before** issue `#16998` (`createdAt: "2016-12-09T20:11:40Z"`, `databaseId: 194686174`).
- Note the contrast with `gh issue list` (verified via `GH_DEBUG=api` on `gh` v2.104.0): `gh issue list` explicitly passes `orderBy: { field: CREATED_AT, direction: DESC }` (newest first), whereas Hopper's current `OPEN_REPOSITORY_ISSUES_QUERY` omits `orderBy` and therefore receives oldest-first (`CREATED_AT ASC`).

### Does `CREATED_AT ASC` Reliably Match `number` Ascending?

**No.** While issues created directly in a repository generally receive monotonically increasing numbers with increasing `createdAt`, there are three real cases where `CREATED_AT ASC` diverges from `number ASC`:

1. **Transferred issues (proven live)**:
   Querying `microsoft/vscode#86667`'s `timelineItems(itemTypes: [TRANSFERRED_EVENT])` confirmed it was transferred from `microsoft/monaco-editor` on `2019-12-10T14:41:59Z`. GitHub assigned it a new destination issue number (`#86667`) while preserving its original creation timestamp (`2016-12-03T18:14:30Z`). Under `CREATED_AT ASC` (and default ordering), `#86667` sorts ahead of `#16998` (`2016-12-09T20:11:40Z`), violating `number ASC`.
2. **Imported / migrated issues**:
   Issues imported with historical `created_at` timestamps preserve backdated creation times while receiving sequential issue numbers at import time, similarly decoupling `createdAt` from `number`.
3. **Same-second creation ties**:
   GitHub's `DateTime` scalar has **1-second granularity** (`ISO-8601` without sub-second precision). Issues created within the same second (e.g., scripted batch creation) have identical `createdAt` values with no documented GraphQL secondary sort key.

**Implication for `hopper flow`**:
- Pass `orderBy` explicitly in GraphQL (e.g., `orderBy: { field: CREATED_AT, direction: ASC }`) rather than relying on an undocumented default.
- Because `fetchOpenRepositoryIssues` already paginates all matching open issues into memory to evaluate `FlowFilter`, **perform final ordering deterministically client-side** (e.g., sorting by `number ASC`, or by `createdAt` / `updatedAt` with `number ASC` as an explicit tie-breaker). If `hopper flow` supports ordering by `createdAt` or `updatedAt`, select `createdAt` / `updatedAt` on `Issue` (zero additional GraphQL cost or nodes).

---

## 3. Transport & Permissions Compatibility

### Direct Token `fetch` vs. `gh api graphql`

Hopper supports two GraphQL transports in `packages/core/src/github-issues.ts`:
1. **Direct token `fetch`**: `POST https://api.github.com/graphql` with headers:
   - `Authorization: Bearer <token>`
   - `Accept: application/vnd.github+json`
   - `Content-Type: application/json`
   - `X-GitHub-Api-Version: 2022-11-28`
   - `User-Agent: hopper-cli`
2. **`gh api graphql`**: `gh api graphql --method POST --input -`

Verified live on 2026-12-23 against both `robertsamarji/hopper` (personal repo) and `cli/cli` (org repo):
- Direct Bun `fetch` with Hopper's exact headers above returned `HTTP 200`, `errors: null`, and identical `issueDependenciesSummary` and `blockedBy` payloads to `gh api graphql`.
- **Preview / feature headers**: **None required.** Issue dependencies reached General Availability on August 21, 2025 ([GitHub Changelog](https://github.blog/changelog/2025-08-21-dependencies-on-issues/)). Neither `GraphQL-Features` nor preview `Accept` media types are needed on `github.com`. (Even `gh` v2.104.0 sends no dependency-specific preview header—only its default `Graphql-Features: merge_queue`.)

### PAT Permissions vs. Hopper's `README.md`

Hopper's `README.md` (`#### Required GitHub PAT Permissions`) documents:
- **Classic PAT**: `repo` (or `public_repo` for public repositories only)
- **Fine-grained PAT**: `Metadata: Read-only`, `Issues: Read-only` (or `Read and write`), `Pull requests: Read and write`, `Contents: Read and write`

Verification against official GitHub documentation ([REST API endpoints for issue dependencies](https://docs.github.com/en/rest/issues/issue-dependencies), [Permissions required for fine-grained PATs](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens), [Creating issue dependencies](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/creating-issue-dependencies)) and live response headers:

| Capability | Classic PAT Scope | Fine-Grained PAT Permission | Personal & Org Repos? | Covered by `README.md`? |
| --- | --- | --- | --- | --- |
| Read blocking dependencies (`issueDependenciesSummary`, `blockedBy`, `blocking`; REST `GET .../dependencies/blocked_by`, `.../blocking`) | `repo` (or `public_repo` for public repos; `X-Accepted-Oauth-Scopes: repo` observed live) | `Metadata: Read-only` + `Issues: Read-only` (no auth required for public repos) | **Yes** — GA on Free, Pro, Team, Enterprise Cloud; verified live on `robertsamarji/hopper` and `cli/cli` | **Yes** |
| Mutate blocking dependencies (GraphQL `addBlockedBy`/`removeBlockedBy`; REST `POST`/`DELETE .../dependencies/blocked_by`) | `repo` (or `public_repo` for public repos) | `Issues: Read and write` (+ at least triage repo role) | **Yes** | **Yes** (optional `Read and write` already noted; out of scope for `hopper flow` itself) |

**Caveats for private / organization repositories**:
- **SAML SSO organizations**: Classic PATs (and OAuth tokens) must be SSO-authorized for the organization, same as any private org repo access.
- **Cross-repository private blockers with Fine-grained PATs**: A fine-grained PAT granted `Issues: Read-only` on repo A can read `issueDependenciesSummary` and same-repo `blockedBy` nodes on repo A, but cannot resolve `blockedBy.nodes` details for a blocker located in a private repo B unless the token is also granted `Issues: Read-only` on repo B.

**Conclusion on `README.md`**: **No PAT scope additions are required.**

---

## 4. Concrete Recommendations for `hopper flow`

1. **Add `issueDependenciesSummary { blockedBy }` to `OPEN_REPOSITORY_ISSUES_QUERY`** in `packages/core/src/github-issues.ts` (and optionally `totalBlockedBy` / `blocking` if useful for UI summaries):
   - O(1) open-blocker check (`issueDependenciesSummary.blockedBy === 0`), **zero** added GraphQL cost (`cost: 1`) and **zero** added nodes (`nodeCount: 10,100`), matching `subIssuesSummary { total }`.
2. **Avoid putting `blockedBy(first: ...)` into the default list query unless blocker identities are always displayed**:
   - If blocker numbers/titles are only needed for skipped-issue diagnostics or dry-run explanations, fetch `blockedBy(first: 50)` lazily for issues with `issueDependenciesSummary.blockedBy > 0` (including `number`, `state`, `title`, `url`, and `repository { nameWithOwner }`).
   - Always filter `node !== null` and `node.state === "OPEN"` when processing `blockedBy.nodes`, format cross-repo blockers as `owner/repo#number`, and gracefully handle `visibleOpenNodes.length < issueDependenciesSummary.blockedBy` (inaccessible private cross-repo blockers).
3. **Pass an explicit `orderBy` and sort client-side for deterministic order**:
   - Pass `orderBy: { field: CREATED_AT, direction: ASC }` explicitly on `repository.issues` rather than relying on the omitted-argument default.
   - Because `IssueOrderField` has no `NUMBER` option and transferred/imported issues break `CREATED_AT ASC === number ASC`, apply deterministic client-side sorting (e.g., by `number ASC`, or by `createdAt`/`updatedAt` with `number ASC` tie-breaking) after collecting pages.
4. **Keep both GraphQL transports and existing `README.md` PAT scopes unchanged**:
   - No preview headers or additional token permissions are required.

---

## Primary Sources Cited

- GitHub Changelog — Dependencies on issues (GA, 2025-08-21, 50-issue limit per relationship type): https://github.blog/changelog/2025-08-21-dependencies-on-issues/
- GitHub Docs — Creating issue dependencies (plans, roles, `gh` CLI usage): https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/creating-issue-dependencies
- GitHub Docs — REST API endpoints for issue dependencies (`GET/POST/DELETE .../dependencies/blocked_by`, `.../blocking`, fine-grained PAT requirements): https://docs.github.com/en/rest/issues/issue-dependencies
- GitHub Docs — Permissions required for fine-grained personal access tokens (`Issues` read/write table entries for `dependencies/blocked_by` & `dependencies/blocking`): https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens
- GitHub Docs — Rate limits and query limits for the GraphQL API (primary point calculation formula, 500,000-node limit, 10s timeout): https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api
- GitHub Docs — GraphQL API reference (Objects, Input Objects, Enums): https://docs.github.com/en/graphql/reference/objects, https://docs.github.com/en/graphql/reference/input-objects, https://docs.github.com/en/graphql/reference/enums
- GitHub Docs — Transferring an issue to another repository: https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/transferring-an-issue-to-another-repository
- Live read-only GraphQL introspection and queries against `https://api.github.com/graphql` (`gh` v2.104.0 and direct Bun `fetch` on 2026-12-23) targeting `robertsamarji/hopper`, `cli/cli`, `microsoft/vscode`, `github/docs`, `oven-sh/bun`, `facebook/react`, `vercel/next.js`, `github/roadmap`, and public `is:blocked` search results.
