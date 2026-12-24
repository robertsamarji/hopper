# Paginated GraphQL and client-side pure predicate for Flow Filter

`hopper flow` fetches open repository issues via paginated GraphQL `repository.issues(states: [OPEN], first: 100, orderBy: { field: CREATED_AT, direction: ASC })` (requesting `labels`, `issueType { name }`, `subIssuesSummary { total }`, and `issueDependenciesSummary { blockedBy }`), evaluates the **Flow Filter** with a single shared pure predicate also used by `hopper issue <n>`'s exclusion warning, and sorts eligible issues deterministically client-side by `number ASC`, while startup validation checks **Flow Filter** rules statically without querying GitHub's live **Label** or **Issue Type** catalogs. This guarantees unbounded issue evaluation, O(1) open-blocker eligibility, deterministic ordering, and identical eligibility decisions across both commands without hitting GitHub Search's 1,000-result cap or adding unnecessary network calls.

## Considered Options

- **GitHub Advanced Search (`gh issue list --label` / `--search` / `ISSUE_ADVANCED`)**: Rejected because Search caps results at 1,000 issues and cannot filter on `subIssuesSummary.total > 0` or native `issueDependenciesSummary.blockedBy > 0` server-side, requiring client-side post-filtering anyway while risking behavior drift between `hopper flow` and `hopper issue <n>`.
- **REST `GET /repos/{owner}/{repo}/issues`**: Rejected because it mixes pull requests into issue pages, supports AND-only label queries, and lacks label/type exclusions.
- **Querying `blockedBy(first: 50)` connections or relying on server-side `CREATED_AT ASC` order**: Rejected because `blockedBy` connections multiply GraphQL node cost (and risk truncation on large dependency graphs) whereas `issueDependenciesSummary { blockedBy }` is O(1) for open blockers (including cross-repo/private blockers), and `IssueOrderField` has no `NUMBER` option while `CREATED_AT ASC` diverges from `number ASC` on transferred or imported issues.
- **Live GitHub catalog validation of configured Labels and Issue Types at startup**: Rejected because it adds network latency and failure modes to `hopper issue <n>` and would fail packaged or shared **Hopper Configs** before a repository creates every optional **Label** or **Issue Type**.

## Consequences

- Repositories with many open issues paginate in 100-issue GraphQL pages; using `subIssuesSummary { total }` and `issueDependenciesSummary { blockedBy }` (both O(1), avoiding `subIssues` / `blockedBy` connection traversal) keeps GraphQL node cost low and stays within Hopper's existing `README.md` PAT permissions.
- Misspelled **Label** or **Issue Type** names in `flow` match zero issues at runtime rather than failing startup validation (mitigated by static trimmed-string, case-insensitive duplicate, and include/exclude overlap checks).
