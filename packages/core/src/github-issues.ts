import { z } from "zod";

import type { OpenRepositoryIssue } from "./flow-filter.ts";
import { buildGitHubChildEnv, redactSensitiveTokens } from "./github-auth.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type {
  GhProcessResult,
  GitHubFetch,
  GitHubOriginRepo,
} from "./github-validation.ts";
import {
  AbortableProcessInterruptedError,
  isAnySignalAborted,
  runAbortableProcessOrThrow,
} from "./process-group.ts";

const GITHUB_GRAPHQL_URL = "https://api.github.com/graphql";
const GITHUB_API_VERSION = "2022-11-28";
const HOPPER_USER_AGENT = "hopper-cli";
const DEFAULT_GRAPHQL_TIMEOUT_MS = 15_000;

const GH_HTTP_STATUS_PATTERN = /\bHTTP\s+(?<status>\d{3})\b/iu;

const GH_UNAUTHORIZED_PATTERN =
  /bad credentials|requires authentication|gh auth login|not logged into any github hosts|authentication failed|\bunauthorized\b/iu;

const GH_RATE_LIMIT_PATTERN = /rate limit/iu;

export const OPEN_REPOSITORY_ISSUES_QUERY = `query FetchOpenRepositoryIssues($owner: String!, $repo: String!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    issues(states: [OPEN], first: 100, after: $cursor, orderBy: { field: CREATED_AT, direction: ASC }) {
      nodes {
        number
        title
        url
        labels(first: 100) {
          nodes {
            name
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
        issueType {
          name
        }
        subIssuesSummary {
          total
        }
        issueDependenciesSummary {
          blockedBy
        }
        closedByPullRequestsReferences(includeClosedPrs: false) {
          totalCount
        }
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
}`;

export const ISSUE_LABELS_PAGE_QUERY = `query FetchIssueLabelsPage($owner: String!, $repo: String!, $number: Int!, $cursor: String!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      labels(first: 100, after: $cursor) {
        nodes {
          name
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
}`;

const GraphqlErrorEntrySchema = z.object({
  message: z.string(),
  type: z.string().optional(),
});

const GraphqlEnvelopeSchema = z.object({
  data: z.unknown().optional(),
  errors: z.array(GraphqlErrorEntrySchema).optional(),
});

const GitHubErrorMessageSchema = z.object({
  message: z.string(),
});

export const PageInfoSchema = z.object({
  hasNextPage: z.boolean(),
  endCursor: z.string().nullable(),
});

const LabelNodeSchema = z.object({
  name: z.string(),
});

export const LabelsConnectionSchema = z.object({
  nodes: z.array(LabelNodeSchema.nullable()).nullable(),
  pageInfo: PageInfoSchema,
});

const IssueNodeSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string(),
  labels: LabelsConnectionSchema.nullable(),
  issueType: z.object({ name: z.string() }).nullable(),
  subIssuesSummary: z.object({
    total: z.number().int().min(0),
  }),
  issueDependenciesSummary: z.object({
    blockedBy: z.number().int().min(0),
  }),
  closedByPullRequestsReferences: z.object({
    totalCount: z.number().int().min(0),
  }),
});

const OpenIssuesPageDataSchema = z.object({
  repository: z
    .object({
      issues: z.object({
        nodes: z.array(IssueNodeSchema.nullable()).nullable(),
        pageInfo: PageInfoSchema,
      }),
    })
    .nullable(),
});

const IssueLabelsPageDataSchema = z.object({
  repository: z
    .object({
      issue: z
        .object({
          labels: LabelsConnectionSchema.nullable(),
        })
        .nullable(),
    })
    .nullable(),
});

export interface GhGraphqlProcessOptions {
  env: NodeJS.ProcessEnv;
  stdin: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export type GhGraphqlProcessRunner = (
  args: string[],
  options: GhGraphqlProcessOptions
) => Promise<GhProcessResult>;

export interface FetchOpenRepositoryIssuesOptions {
  repo: GitHubOriginRepo;
  auth: ResolvedGitHubAuth;
  fetch?: GitHubFetch;
  runGhProcess?: GhGraphqlProcessRunner;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type FetchOpenRepositoryIssuesErrorReason =
  | "unauthorized"
  | "rate-limited"
  | "not-found"
  | "graphql-error"
  | "network"
  | "gh-cli-error"
  | "invalid-response"
  | "interrupted";

export interface FetchOpenRepositoryIssuesFailure {
  ok: false;
  reason: FetchOpenRepositoryIssuesErrorReason;
  message: string;
  httpStatus: number | null;
}

export type FetchOpenRepositoryIssuesResult =
  | {
      ok: true;
      issues: OpenRepositoryIssue[];
    }
  | FetchOpenRepositoryIssuesFailure;

export type GraphqlVariables =
  | { owner: string; repo: string; cursor: string | null }
  | { owner: string; repo: string; number: number; cursor: string }
  | { owner: string; repo: string; number: number };

type GraphqlTransportResult =
  | { ok: true; data: unknown }
  | FetchOpenRepositoryIssuesFailure;

export type GraphqlExecutor = (
  query: string,
  variables: GraphqlVariables
) => Promise<GraphqlTransportResult>;

export const isSystemicGitHubFetchFailure = (
  reason: FetchOpenRepositoryIssuesErrorReason | "pull-request"
): boolean => reason === "unauthorized" || reason === "rate-limited";

export const createInterruptedGraphqlFailure =
  (): FetchOpenRepositoryIssuesFailure => ({
    ok: false,
    reason: "interrupted",
    message: "GitHub GraphQL request was interrupted.",
    httpStatus: null,
  });

const defaultGhGraphqlProcessRunner: GhGraphqlProcessRunner = async (
  args,
  { env, stdin, timeoutMs, signal }
): Promise<GhProcessResult> =>
  await runAbortableProcessOrThrow({
    args,
    env,
    stdin,
    timeoutMs,
    signal,
  });

const createGraphqlHeaders = (token: string): Headers =>
  new Headers({
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
    "User-Agent": HOPPER_USER_AGENT,
  });

const isRateLimited403 = (response: Response, errorMessage: string): boolean =>
  response.headers.get("x-ratelimit-remaining") === "0" ||
  response.headers.has("retry-after") ||
  errorMessage.toLowerCase().includes("rate limit");

const readHttpErrorMessage = async (
  response: Response,
  token: string
): Promise<string> => {
  try {
    const body: unknown = await response.json();
    const parsed = GitHubErrorMessageSchema.safeParse(body);

    if (parsed.success) {
      return redactSensitiveTokens(parsed.data.message, token);
    }
  } catch {
    // Ignore non-JSON HTTP error body.
  }

  return `GitHub GraphQL API returned HTTP ${response.status}.`;
};

const mapHttpError = async (
  response: Response,
  token: string
): Promise<FetchOpenRepositoryIssuesFailure> => {
  const message = await readHttpErrorMessage(response, token);

  if (response.status === 401) {
    return {
      ok: false,
      reason: "unauthorized",
      message,
      httpStatus: 401,
    };
  }

  if (
    response.status === 429 ||
    (response.status === 403 && isRateLimited403(response, message))
  ) {
    return {
      ok: false,
      reason: "rate-limited",
      message,
      httpStatus: response.status,
    };
  }

  if (response.status === 404) {
    return {
      ok: false,
      reason: "not-found",
      message,
      httpStatus: 404,
    };
  }

  return {
    ok: false,
    reason: "graphql-error",
    message,
    httpStatus: response.status,
  };
};

const mapGraphqlErrors = (
  errors: readonly z.infer<typeof GraphqlErrorEntrySchema>[],
  httpStatus: number | null,
  knownToken?: string
): FetchOpenRepositoryIssuesFailure => {
  const combinedMessage = redactSensitiveTokens(
    errors.map((entry) => entry.message).join("; "),
    knownToken
  );

  if (errors.some((entry) => entry.type === "NOT_FOUND")) {
    return {
      ok: false,
      reason: "not-found",
      message: combinedMessage,
      httpStatus,
    };
  }

  if (errors.some((entry) => entry.type === "RATE_LIMITED")) {
    return {
      ok: false,
      reason: "rate-limited",
      message: combinedMessage,
      httpStatus,
    };
  }

  return {
    ok: false,
    reason: "graphql-error",
    message: combinedMessage,
    httpStatus,
  };
};

const parseGraphqlEnvelopeText = (
  rawJson: string,
  httpStatus: number | null,
  invalidJsonMessage: string,
  knownToken?: string
): GraphqlTransportResult => {
  let body: unknown;

  try {
    body = JSON.parse(rawJson);
  } catch {
    return {
      ok: false,
      reason: "invalid-response",
      message: invalidJsonMessage,
      httpStatus,
    };
  }

  const parsed = GraphqlEnvelopeSchema.safeParse(body);

  if (!parsed.success) {
    return {
      ok: false,
      reason: "invalid-response",
      message: "GitHub GraphQL response was not a valid GraphQL object.",
      httpStatus,
    };
  }

  if (parsed.data.errors !== undefined && parsed.data.errors.length > 0) {
    return mapGraphqlErrors(parsed.data.errors, httpStatus, knownToken);
  }

  return {
    ok: true,
    data: parsed.data.data,
  };
};

const createTokenGraphqlExecutor = (
  token: string,
  fetchImpl: GitHubFetch,
  timeoutMs: number,
  signal?: AbortSignal
): GraphqlExecutor => {
  const trimmedToken = token.trim();

  return async (query, variables) => {
    if (isAnySignalAborted(signal)) {
      return createInterruptedGraphqlFailure();
    }

    if (trimmedToken.length === 0) {
      return {
        ok: false,
        reason: "unauthorized",
        message: "GitHub token must not be empty.",
        httpStatus: null,
      };
    }

    const requestSignal =
      signal === undefined
        ? AbortSignal.timeout(timeoutMs)
        : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);

    let response: Response;

    try {
      response = await fetchImpl(GITHUB_GRAPHQL_URL, {
        method: "POST",
        headers: createGraphqlHeaders(trimmedToken),
        body: JSON.stringify({ query, variables }),
        signal: requestSignal,
      });
    } catch (error) {
      if (isAnySignalAborted(signal)) {
        return createInterruptedGraphqlFailure();
      }

      const rawMessage = error instanceof Error ? error.message : String(error);

      return {
        ok: false,
        reason: "network",
        message: redactSensitiveTokens(
          `Failed to reach GitHub GraphQL API: ${rawMessage}`,
          trimmedToken
        ),
        httpStatus: null,
      };
    }

    if (isAnySignalAborted(signal)) {
      return createInterruptedGraphqlFailure();
    }

    if (!response.ok) {
      const httpFailure = await mapHttpError(response, trimmedToken);

      if (isAnySignalAborted(signal)) {
        return createInterruptedGraphqlFailure();
      }

      return httpFailure;
    }

    let rawText: string;

    try {
      rawText = await response.text();
    } catch (error) {
      if (isAnySignalAborted(signal)) {
        return createInterruptedGraphqlFailure();
      }

      const rawMessage = error instanceof Error ? error.message : String(error);

      return {
        ok: false,
        reason: "network",
        message: redactSensitiveTokens(
          `Failed to read GitHub GraphQL response: ${rawMessage}`,
          trimmedToken
        ),
        httpStatus: response.status,
      };
    }

    if (isAnySignalAborted(signal)) {
      return createInterruptedGraphqlFailure();
    }

    return parseGraphqlEnvelopeText(
      rawText,
      response.status,
      "GitHub GraphQL response was not valid JSON.",
      trimmedToken
    );
  };
};

const buildGhCliEnv = (
  auth: ResolvedGitHubAuth,
  baseEnv: NodeJS.ProcessEnv
): NodeJS.ProcessEnv => {
  const childEnv = buildGitHubChildEnv(auth, baseEnv);
  childEnv.GH_NO_UPDATE_NOTIFIER = "1";
  childEnv.GH_PROMPT_DISABLED = "1";

  return childEnv;
};

const tryParseGhGraphqlErrorStdout = (
  stdout: string
): FetchOpenRepositoryIssuesFailure | null => {
  if (stdout.trim().length === 0) {
    return null;
  }

  const parsed = parseGraphqlEnvelopeText(
    stdout,
    null,
    "gh api graphql error output was not valid JSON."
  );

  if (!parsed.ok && parsed.reason !== "invalid-response") {
    return parsed;
  }

  return null;
};

const parseGhHttpStatus = (text: string): number | null => {
  const match = GH_HTTP_STATUS_PATTERN.exec(text);
  const statusText = match?.groups?.status;

  if (statusText === undefined) {
    return null;
  }

  const parsed = Math.trunc(Number(statusText));

  return Number.isNaN(parsed) ? null : parsed;
};

const classifyGhCliFailure = (
  exitCode: number,
  stdout: string,
  stderr: string
): FetchOpenRepositoryIssuesFailure => {
  const stderrTrimmed = stderr.trim();
  const stdoutTrimmed = stdout.trim();
  const detail = stderrTrimmed || stdoutTrimmed;

  const message =
    detail.length > 0
      ? redactSensitiveTokens(detail)
      : `gh api graphql exited with code ${exitCode}.`;

  const combined = [stderrTrimmed, stdoutTrimmed]
    .filter((part) => part.length > 0)
    .join("\n");

  const httpStatus = parseGhHttpStatus(combined);

  if (httpStatus === 401 || GH_UNAUTHORIZED_PATTERN.test(combined)) {
    return {
      ok: false,
      reason: "unauthorized",
      message,
      httpStatus,
    };
  }

  if (httpStatus === 429 || GH_RATE_LIMIT_PATTERN.test(combined)) {
    return {
      ok: false,
      reason: "rate-limited",
      message,
      httpStatus,
    };
  }

  return {
    ok: false,
    reason: "gh-cli-error",
    message,
    httpStatus,
  };
};

const createGhCliGraphqlExecutor = (
  auth: ResolvedGitHubAuth,
  runGhProcess: GhGraphqlProcessRunner,
  baseEnv: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal?: AbortSignal
): GraphqlExecutor => {
  const env = buildGhCliEnv(auth, baseEnv);

  return async (query, variables) => {
    if (isAnySignalAborted(signal)) {
      return createInterruptedGraphqlFailure();
    }

    let result: GhProcessResult;

    try {
      result = await runGhProcess(
        ["gh", "api", "graphql", "--method", "POST", "--input", "-"],
        {
          env,
          stdin: JSON.stringify({ query, variables }),
          timeoutMs,
          signal,
        }
      );
    } catch (error) {
      if (
        isAnySignalAborted(signal) ||
        error instanceof AbortableProcessInterruptedError
      ) {
        return createInterruptedGraphqlFailure();
      }

      const rawMessage = error instanceof Error ? error.message : String(error);

      return {
        ok: false,
        reason: "gh-cli-error",
        message: redactSensitiveTokens(
          `Failed to execute gh api graphql: ${rawMessage}`
        ),
        httpStatus: null,
      };
    }

    if (isAnySignalAborted(signal)) {
      return createInterruptedGraphqlFailure();
    }

    if (result.exitCode !== 0) {
      const graphqlFailure = tryParseGhGraphqlErrorStdout(result.stdout);

      if (graphqlFailure !== null) {
        return graphqlFailure;
      }

      return classifyGhCliFailure(
        result.exitCode,
        result.stdout,
        result.stderr
      );
    }

    return parseGraphqlEnvelopeText(
      result.stdout,
      null,
      "gh api graphql output was not valid JSON."
    );
  };
};

export const extractLabelNames = (
  connection: z.infer<typeof LabelsConnectionSchema> | null
): string[] => {
  if (connection === null || connection.nodes === null) {
    return [];
  }

  const labels: string[] = [];

  for (const node of connection.nodes) {
    if (node !== null) {
      labels.push(node.name);
    }
  }

  return labels;
};

export const resolveNextCursor = (
  pageInfo: z.infer<typeof PageInfoSchema>,
  seenCursors: Set<string>,
  contextLabel: string
):
  | { ok: true; nextCursor: string | null }
  | FetchOpenRepositoryIssuesFailure => {
  if (!pageInfo.hasNextPage) {
    return { ok: true, nextCursor: null };
  }

  const cursor = pageInfo.endCursor;

  if (cursor === null || cursor.length === 0) {
    return {
      ok: false,
      reason: "invalid-response",
      message: `GitHub GraphQL ${contextLabel} indicated hasNextPage without a valid endCursor.`,
      httpStatus: null,
    };
  }

  if (seenCursors.has(cursor)) {
    return {
      ok: false,
      reason: "invalid-response",
      message: `GitHub GraphQL ${contextLabel} returned a repeated pagination cursor.`,
      httpStatus: null,
    };
  }

  seenCursors.add(cursor);

  return { ok: true, nextCursor: cursor };
};

export const fetchRemainingIssueLabels = async (
  executeGraphql: GraphqlExecutor,
  repo: GitHubOriginRepo,
  issueNumber: number,
  initialPageInfo: z.infer<typeof PageInfoSchema>,
  signal?: AbortSignal
): Promise<
  { ok: true; labels: string[] } | FetchOpenRepositoryIssuesFailure
> => {
  if (isAnySignalAborted(signal)) {
    return createInterruptedGraphqlFailure();
  }

  const seenCursors = new Set<string>();

  const firstStep = resolveNextCursor(
    initialPageInfo,
    seenCursors,
    `labels for issue #${issueNumber}`
  );

  if (!firstStep.ok) {
    return firstStep;
  }

  let cursor = firstStep.nextCursor;
  const extraLabels: string[] = [];

  while (cursor !== null) {
    if (isAnySignalAborted(signal)) {
      return createInterruptedGraphqlFailure();
    }

    // oxlint-disable-next-line no-await-in-loop -- Cursor-based GraphQL pagination requires each page's endCursor before fetching the next page.
    const response = await executeGraphql(ISSUE_LABELS_PAGE_QUERY, {
      owner: repo.owner,
      repo: repo.repo,
      number: issueNumber,
      cursor,
    });

    if (!response.ok) {
      return response;
    }

    const parsed = IssueLabelsPageDataSchema.safeParse(response.data);

    if (!parsed.success) {
      return {
        ok: false,
        reason: "invalid-response",
        message: `GitHub GraphQL label pagination response for issue #${issueNumber} had an unexpected shape.`,
        httpStatus: null,
      };
    }

    const labelsConnection = parsed.data.repository?.issue?.labels ?? null;

    if (labelsConnection === null) {
      return {
        ok: false,
        reason: "invalid-response",
        message: `GitHub GraphQL label pagination response did not return labels for issue #${issueNumber}.`,
        httpStatus: null,
      };
    }

    extraLabels.push(...extractLabelNames(labelsConnection));

    const nextStep = resolveNextCursor(
      labelsConnection.pageInfo,
      seenCursors,
      `labels for issue #${issueNumber}`
    );

    if (!nextStep.ok) {
      return nextStep;
    }

    cursor = nextStep.nextCursor;
  }

  return { ok: true, labels: extraLabels };
};

const normalizeIssueNode = async (
  node: z.infer<typeof IssueNodeSchema>,
  executeGraphql: GraphqlExecutor,
  repo: GitHubOriginRepo,
  signal?: AbortSignal
): Promise<
  { ok: true; issue: OpenRepositoryIssue } | FetchOpenRepositoryIssuesFailure
> => {
  if (isAnySignalAborted(signal)) {
    return createInterruptedGraphqlFailure();
  }

  const labels = extractLabelNames(node.labels);

  if (node.labels !== null && node.labels.pageInfo.hasNextPage) {
    const remaining = await fetchRemainingIssueLabels(
      executeGraphql,
      repo,
      node.number,
      node.labels.pageInfo,
      signal
    );

    if (!remaining.ok) {
      return remaining;
    }

    labels.push(...remaining.labels);
  }

  return {
    ok: true,
    issue: {
      number: node.number,
      title: node.title,
      url: node.url,
      labels,
      issueType: node.issueType?.name ?? null,
      subIssuesSummary: {
        total: node.subIssuesSummary.total,
      },
      issueDependenciesSummary: {
        blockedBy: node.issueDependenciesSummary.blockedBy,
      },
      openPullRequestCount: node.closedByPullRequestsReferences.totalCount,
    },
  };
};

export interface CreateGitHubGraphqlExecutorOptions {
  auth: ResolvedGitHubAuth;
  fetch?: GitHubFetch;
  runGhProcess?: GhGraphqlProcessRunner;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export const createGitHubGraphqlExecutor = (
  options: CreateGitHubGraphqlExecutorOptions
): GraphqlExecutor => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GRAPHQL_TIMEOUT_MS;

  return options.auth.kind === "token"
    ? createTokenGraphqlExecutor(
        options.auth.token,
        options.fetch ?? globalThis.fetch,
        timeoutMs,
        options.signal
      )
    : createGhCliGraphqlExecutor(
        options.auth,
        options.runGhProcess ?? defaultGhGraphqlProcessRunner,
        options.env ?? process.env,
        timeoutMs,
        options.signal
      );
};

export const fetchOpenRepositoryIssues = async (
  options: FetchOpenRepositoryIssuesOptions
): Promise<FetchOpenRepositoryIssuesResult> => {
  const executeGraphql = createGitHubGraphqlExecutor(options);

  const issues: OpenRepositoryIssue[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;

  for (;;) {
    if (isAnySignalAborted(options.signal)) {
      return createInterruptedGraphqlFailure();
    }

    // oxlint-disable-next-line no-await-in-loop -- Cursor-based GraphQL pagination requires each page's endCursor before fetching the next page.
    const response = await executeGraphql(OPEN_REPOSITORY_ISSUES_QUERY, {
      owner: options.repo.owner,
      repo: options.repo.repo,
      cursor,
    });

    if (!response.ok) {
      return response;
    }

    const parsed = OpenIssuesPageDataSchema.safeParse(response.data);

    if (!parsed.success) {
      return {
        ok: false,
        reason: "invalid-response",
        message: "GitHub GraphQL issues response had an unexpected shape.",
        httpStatus: null,
      };
    }

    if (parsed.data.repository === null) {
      return {
        ok: false,
        reason: "not-found",
        message: `Repository ${options.repo.owner}/${options.repo.repo} was not found or is not accessible.`,
        httpStatus: null,
      };
    }

    const nonNullNodes = (parsed.data.repository.issues.nodes ?? []).filter(
      (node): node is z.infer<typeof IssueNodeSchema> => node !== null
    );

    // oxlint-disable-next-line no-await-in-loop -- Each page's issues are normalized in parallel before advancing to the next page cursor.
    const normalizedResults = await Promise.all(
      nonNullNodes.map(
        async (node) =>
          await normalizeIssueNode(
            node,
            executeGraphql,
            options.repo,
            options.signal
          )
      )
    );

    for (const normalized of normalizedResults) {
      if (!normalized.ok) {
        return normalized;
      }

      issues.push(normalized.issue);
    }

    const nextStep = resolveNextCursor(
      parsed.data.repository.issues.pageInfo,
      seenCursors,
      "issues pagination"
    );

    if (!nextStep.ok) {
      return nextStep;
    }

    if (nextStep.nextCursor === null) {
      return { ok: true, issues };
    }

    cursor = nextStep.nextCursor;
  }
};
