import { z } from "zod";

import {
  createGitHubGraphqlExecutor,
  createInterruptedGraphqlFailure,
  extractLabelNames,
  fetchRemainingIssueLabels,
  LabelsConnectionSchema,
  PageInfoSchema,
  resolveNextCursor,
} from "./github-issues.ts";
import type {
  CreateGitHubGraphqlExecutorOptions,
  FetchOpenRepositoryIssuesErrorReason,
  GraphqlExecutor,
} from "./github-issues.ts";
import type { GitHubOriginRepo } from "./github-validation.ts";
import { isAnySignalAborted } from "./process-group.ts";

const ISSUE_DETAIL_FIELDS = `
  number
  url
  title
  state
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
  labels(first: 100) {
    nodes {
      name
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
  body
  comments(first: 100) {
    nodes {
      author {
        login
      }
      createdAt
      body
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
`;

export const GITHUB_ISSUE_CONTEXT_QUERY = `query FetchGitHubIssueContext($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issueOrPullRequest(number: $number) {
      __typename
      ... on Issue {
        ${ISSUE_DETAIL_FIELDS}
        parent {
          number
          repository {
            owner {
              login
            }
            name
          }
        }
      }
      ... on PullRequest {
        number
      }
    }
  }
}`;

export const GITHUB_PARENT_ISSUE_QUERY = `query FetchGitHubParentIssue($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      ${ISSUE_DETAIL_FIELDS}
    }
  }
}`;

export const GITHUB_ISSUE_COMMENTS_PAGE_QUERY = `query FetchGitHubIssueCommentsPage($owner: String!, $repo: String!, $number: Int!, $cursor: String!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      comments(first: 100, after: $cursor) {
        nodes {
          author {
            login
          }
          createdAt
          body
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
}`;

const CommentNodeSchema = z.object({
  author: z.object({ login: z.string() }).nullable(),
  createdAt: z.string(),
  body: z.string(),
});

const CommentsConnectionSchema = z.object({
  nodes: z.array(CommentNodeSchema.nullable()).nullable(),
  pageInfo: PageInfoSchema,
});

const IssueDetailsNodeSchema = z.object({
  number: z.number().int().positive(),
  url: z.string(),
  title: z.string(),
  state: z.string(),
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
  labels: LabelsConnectionSchema.nullable(),
  body: z.string(),
  comments: CommentsConnectionSchema.nullable(),
});

const ParentIssueRefSchema = z.object({
  number: z.number().int().positive(),
  repository: z
    .object({
      owner: z.object({ login: z.string() }),
      name: z.string(),
    })
    .optional(),
});

const TargetIssueNodeSchema = IssueDetailsNodeSchema.extend({
  __typename: z.literal("Issue"),
  parent: ParentIssueRefSchema.nullable(),
});

const TargetPullRequestNodeSchema = z.object({
  __typename: z.literal("PullRequest"),
  number: z.number().int().positive(),
});

const IssueOrPullRequestSchema = z.discriminatedUnion("__typename", [
  TargetIssueNodeSchema,
  TargetPullRequestNodeSchema,
]);

const TargetIssueDataSchema = z.object({
  repository: z
    .object({
      issueOrPullRequest: IssueOrPullRequestSchema.nullable(),
    })
    .nullable(),
});

const ParentIssueDataSchema = z.object({
  repository: z
    .object({
      issue: IssueDetailsNodeSchema.nullable(),
    })
    .nullable(),
});

const IssueCommentsPageDataSchema = z.object({
  repository: z
    .object({
      issue: z
        .object({
          comments: CommentsConnectionSchema.nullable(),
        })
        .nullable(),
    })
    .nullable(),
});

export interface GitHubIssueComment {
  author: string | null;
  timestamp: string;
  body: string;
}

export interface GitHubIssueDetails {
  number: number;
  url: string;
  title: string;
  state: string;
  issueType: string | null;
  subIssuesSummary: {
    total: number;
  };
  issueDependenciesSummary: {
    blockedBy: number;
  };
  openPullRequestCount: number;
  labels: string[];
  body: string;
  comments: GitHubIssueComment[];
}

export interface GitHubIssueContext {
  issue: GitHubIssueDetails;
  parent: GitHubIssueDetails | null;
}

export type FetchGitHubIssueContextErrorReason =
  | FetchOpenRepositoryIssuesErrorReason
  | "pull-request";

export interface FetchGitHubIssueContextFailure {
  ok: false;
  reason: FetchGitHubIssueContextErrorReason;
  message: string;
  httpStatus: number | null;
}

export type FetchGitHubIssueContextResult =
  | {
      ok: true;
      context: GitHubIssueContext;
    }
  | FetchGitHubIssueContextFailure;

export interface FetchGitHubIssueContextOptions extends CreateGitHubGraphqlExecutorOptions {
  repo: GitHubOriginRepo;
  issueNumber: number;
}

const extractComments = (
  connection: z.infer<typeof CommentsConnectionSchema> | null
): GitHubIssueComment[] => {
  if (connection === null || connection.nodes === null) {
    return [];
  }

  const comments: GitHubIssueComment[] = [];

  for (const node of connection.nodes) {
    if (node !== null) {
      comments.push({
        author: node.author?.login ?? null,
        timestamp: node.createdAt,
        body: node.body,
      });
    }
  }

  return comments;
};

const fetchRemainingIssueComments = async (
  executeGraphql: GraphqlExecutor,
  repo: GitHubOriginRepo,
  issueNumber: number,
  initialPageInfo: z.infer<typeof PageInfoSchema>,
  signal?: AbortSignal
): Promise<
  { ok: true; comments: GitHubIssueComment[] } | FetchGitHubIssueContextFailure
> => {
  if (isAnySignalAborted(signal)) {
    return createInterruptedGraphqlFailure();
  }

  const seenCursors = new Set<string>();

  const firstStep = resolveNextCursor(
    initialPageInfo,
    seenCursors,
    `comments for issue #${issueNumber}`
  );

  if (!firstStep.ok) {
    return firstStep;
  }

  let cursor = firstStep.nextCursor;
  const extraComments: GitHubIssueComment[] = [];

  while (cursor !== null) {
    if (isAnySignalAborted(signal)) {
      return createInterruptedGraphqlFailure();
    }

    // oxlint-disable-next-line no-await-in-loop -- Cursor-based GraphQL pagination requires each page's endCursor before fetching the next page.
    const response = await executeGraphql(GITHUB_ISSUE_COMMENTS_PAGE_QUERY, {
      owner: repo.owner,
      repo: repo.repo,
      number: issueNumber,
      cursor,
    });

    if (!response.ok) {
      return response;
    }

    const parsed = IssueCommentsPageDataSchema.safeParse(response.data);

    if (!parsed.success) {
      return {
        ok: false,
        reason: "invalid-response",
        message: `GitHub GraphQL comment pagination response for issue #${issueNumber} had an unexpected shape.`,
        httpStatus: null,
      };
    }

    const commentsConnection = parsed.data.repository?.issue?.comments ?? null;

    if (commentsConnection === null) {
      return {
        ok: false,
        reason: "invalid-response",
        message: `GitHub GraphQL comment pagination response did not return comments for issue #${issueNumber}.`,
        httpStatus: null,
      };
    }

    extraComments.push(...extractComments(commentsConnection));

    const nextStep = resolveNextCursor(
      commentsConnection.pageInfo,
      seenCursors,
      `comments for issue #${issueNumber}`
    );

    if (!nextStep.ok) {
      return nextStep;
    }

    cursor = nextStep.nextCursor;
  }

  return { ok: true, comments: extraComments };
};

const normalizeIssueDetails = async (
  node: z.infer<typeof IssueDetailsNodeSchema>,
  executeGraphql: GraphqlExecutor,
  repo: GitHubOriginRepo,
  signal?: AbortSignal
): Promise<
  { ok: true; details: GitHubIssueDetails } | FetchGitHubIssueContextFailure
> => {
  if (isAnySignalAborted(signal)) {
    return createInterruptedGraphqlFailure();
  }

  const labels = extractLabelNames(node.labels);

  if (node.labels !== null && node.labels.pageInfo.hasNextPage) {
    const remainingLabels = await fetchRemainingIssueLabels(
      executeGraphql,
      repo,
      node.number,
      node.labels.pageInfo,
      signal
    );

    if (!remainingLabels.ok) {
      return remainingLabels;
    }

    labels.push(...remainingLabels.labels);
  }

  if (isAnySignalAborted(signal)) {
    return createInterruptedGraphqlFailure();
  }

  const comments = extractComments(node.comments);

  if (node.comments !== null && node.comments.pageInfo.hasNextPage) {
    const remainingComments = await fetchRemainingIssueComments(
      executeGraphql,
      repo,
      node.number,
      node.comments.pageInfo,
      signal
    );

    if (!remainingComments.ok) {
      return remainingComments;
    }

    comments.push(...remainingComments.comments);
  }

  return {
    ok: true,
    details: {
      number: node.number,
      url: node.url,
      title: node.title,
      state: node.state,
      issueType: node.issueType?.name ?? null,
      subIssuesSummary: {
        total: node.subIssuesSummary.total,
      },
      issueDependenciesSummary: {
        blockedBy: node.issueDependenciesSummary.blockedBy,
      },
      openPullRequestCount: node.closedByPullRequestsReferences.totalCount,
      labels,
      body: node.body,
      comments,
    },
  };
};

const resolveParsedRepository = <TRepository>(
  parsed: z.ZodSafeParseResult<{ repository: TRepository | null }>,
  repo: GitHubOriginRepo,
  issueNumber: number,
  label: "issue" | "parent issue"
): { ok: true; repository: TRepository } | FetchGitHubIssueContextFailure => {
  if (!parsed.success) {
    return {
      ok: false,
      reason: "invalid-response",
      message: `GitHub GraphQL ${label} response for #${issueNumber} had an unexpected shape.`,
      httpStatus: null,
    };
  }

  if (parsed.data.repository === null) {
    return {
      ok: false,
      reason: "not-found",
      message: `Repository ${repo.owner}/${repo.repo} was not found or is not accessible.`,
      httpStatus: null,
    };
  }

  return { ok: true, repository: parsed.data.repository };
};

const resolveTargetIssueNode = (
  parsed: z.ZodSafeParseResult<z.infer<typeof TargetIssueDataSchema>>,
  repo: GitHubOriginRepo,
  issueNumber: number
):
  | { ok: true; node: z.infer<typeof TargetIssueNodeSchema> }
  | FetchGitHubIssueContextFailure => {
  const resolvedRepo = resolveParsedRepository(
    parsed,
    repo,
    issueNumber,
    "issue"
  );

  if (!resolvedRepo.ok) {
    return resolvedRepo;
  }

  const entry = resolvedRepo.repository.issueOrPullRequest;

  if (entry === null) {
    return {
      ok: false,
      reason: "not-found",
      message: `Issue #${issueNumber} was not found in ${repo.owner}/${repo.repo}.`,
      httpStatus: null,
    };
  }

  if (entry.__typename === "PullRequest") {
    return {
      ok: false,
      reason: "pull-request",
      message: `Issue #${issueNumber} in ${repo.owner}/${repo.repo} is a pull request, not an issue.`,
      httpStatus: null,
    };
  }

  return { ok: true, node: entry };
};

const resolveParentIssueNode = (
  parsed: z.ZodSafeParseResult<z.infer<typeof ParentIssueDataSchema>>,
  repo: GitHubOriginRepo,
  issueNumber: number
):
  | { ok: true; node: z.infer<typeof IssueDetailsNodeSchema> }
  | FetchGitHubIssueContextFailure => {
  const resolvedRepo = resolveParsedRepository(
    parsed,
    repo,
    issueNumber,
    "parent issue"
  );

  if (!resolvedRepo.ok) {
    return resolvedRepo;
  }

  if (resolvedRepo.repository.issue === null) {
    return {
      ok: false,
      reason: "not-found",
      message: `Parent issue #${issueNumber} was not found in ${repo.owner}/${repo.repo}.`,
      httpStatus: null,
    };
  }

  return { ok: true, node: resolvedRepo.repository.issue };
};

const fetchParentIssueDetails = async (
  executeGraphql: GraphqlExecutor,
  repo: GitHubOriginRepo,
  parentIssueNumber: number,
  signal?: AbortSignal
): Promise<
  { ok: true; details: GitHubIssueDetails } | FetchGitHubIssueContextFailure
> => {
  if (isAnySignalAborted(signal)) {
    return createInterruptedGraphqlFailure();
  }

  const response = await executeGraphql(GITHUB_PARENT_ISSUE_QUERY, {
    owner: repo.owner,
    repo: repo.repo,
    number: parentIssueNumber,
  });

  if (!response.ok) {
    return response;
  }

  const resolved = resolveParentIssueNode(
    ParentIssueDataSchema.safeParse(response.data),
    repo,
    parentIssueNumber
  );

  if (!resolved.ok) {
    return resolved;
  }

  return await normalizeIssueDetails(
    resolved.node,
    executeGraphql,
    repo,
    signal
  );
};

export const fetchGitHubIssueContext = async (
  options: FetchGitHubIssueContextOptions
): Promise<FetchGitHubIssueContextResult> => {
  if (!Number.isInteger(options.issueNumber) || options.issueNumber < 1) {
    throw new RangeError(
      `Issue number must be a positive integer (>= 1); received ${String(options.issueNumber)}.`
    );
  }

  if (isAnySignalAborted(options.signal)) {
    return createInterruptedGraphqlFailure();
  }

  const executeGraphql = createGitHubGraphqlExecutor(options);

  const response = await executeGraphql(GITHUB_ISSUE_CONTEXT_QUERY, {
    owner: options.repo.owner,
    repo: options.repo.repo,
    number: options.issueNumber,
  });

  if (!response.ok) {
    return response;
  }

  const resolvedTarget = resolveTargetIssueNode(
    TargetIssueDataSchema.safeParse(response.data),
    options.repo,
    options.issueNumber
  );

  if (!resolvedTarget.ok) {
    return resolvedTarget;
  }

  const targetNode = resolvedTarget.node;

  const targetDetails = await normalizeIssueDetails(
    targetNode,
    executeGraphql,
    options.repo,
    options.signal
  );

  if (!targetDetails.ok) {
    return targetDetails;
  }

  let parentDetails: GitHubIssueDetails | null = null;

  if (targetNode.parent !== null) {
    if (isAnySignalAborted(options.signal)) {
      return createInterruptedGraphqlFailure();
    }

    const parentRepo: GitHubOriginRepo =
      targetNode.parent.repository === undefined
        ? options.repo
        : {
            owner: targetNode.parent.repository.owner.login,
            repo: targetNode.parent.repository.name,
          };

    const parentResult = await fetchParentIssueDetails(
      executeGraphql,
      parentRepo,
      targetNode.parent.number,
      options.signal
    );

    if (!parentResult.ok) {
      return parentResult;
    }

    parentDetails = parentResult.details;
  }

  return {
    ok: true,
    context: {
      issue: targetDetails.details,
      parent: parentDetails,
    },
  };
};

const escapeXmlAttribute = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const formatIssueXmlElement = (
  tagName: "hopper-issue" | "hopper-parent-issue",
  issue: GitHubIssueDetails
): string => {
  const attributes = [
    `number="${issue.number}"`,
    `url="${escapeXmlAttribute(issue.url)}"`,
    `state="${escapeXmlAttribute(issue.state)}"`,
  ];

  if (issue.issueType !== null) {
    attributes.push(`issue-type="${escapeXmlAttribute(issue.issueType)}"`);
  }

  const labelsBlock =
    issue.labels.length === 0
      ? "<labels />"
      : [
          "<labels>",
          ...issue.labels.map((label) => `<label>${label}</label>`),
          "</labels>",
        ].join("\n");

  const bodyBlock =
    issue.body.length === 0 ? "<body />" : `<body>\n${issue.body}\n</body>`;

  const commentsBlock =
    issue.comments.length === 0
      ? "<comments />"
      : [
          "<comments>",
          ...issue.comments.map((comment) => {
            const author = escapeXmlAttribute(comment.author ?? "unknown");
            const timestamp = escapeXmlAttribute(comment.timestamp);

            return `<comment author="${author}" timestamp="${timestamp}">\n${comment.body}\n</comment>`;
          }),
          "</comments>",
        ].join("\n");

  return [
    `<${tagName} ${attributes.join(" ")}>`,
    `<title>${issue.title}</title>`,
    labelsBlock,
    bodyBlock,
    commentsBlock,
    `</${tagName}>`,
  ].join("\n");
};

export const formatGitHubIssuePreamble = (
  context: GitHubIssueContext
): string => {
  const blocks = [formatIssueXmlElement("hopper-issue", context.issue)];

  if (context.parent !== null) {
    blocks.push(formatIssueXmlElement("hopper-parent-issue", context.parent));
  }

  return blocks.join("\n\n");
};
