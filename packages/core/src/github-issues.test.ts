import { describe, expect, test } from "bun:test";

import { z } from "zod";

import { evaluateFlowFilter } from "./flow-filter.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import {
  fetchOpenRepositoryIssues,
  ISSUE_LABELS_PAGE_QUERY,
  OPEN_REPOSITORY_ISSUES_QUERY,
} from "./github-issues.ts";
import type { GhGraphqlProcessRunner } from "./github-issues.ts";
import type { GitHubFetch } from "./github-validation.ts";
import type { FlowFilter } from "./hopper-config-schema.ts";

const TOKEN_AUTH: ResolvedGitHubAuth = {
  kind: "token",
  token: "ghp_test_secret_token_12345",
  source: "hopper-env",
};

const TEST_REPO = { owner: "robertsamarji", repo: "hopper" };

const CapturedGraphqlPayloadSchema = z.object({
  query: z.string(),
  variables: z.union([
    z.strictObject({
      owner: z.string(),
      repo: z.string(),
      cursor: z.string().nullable(),
    }),
    z.strictObject({
      owner: z.string(),
      repo: z.string(),
      number: z.number().int(),
      cursor: z.string(),
    }),
  ]),
});

type CapturedGraphqlPayload = z.infer<typeof CapturedGraphqlPayloadSchema>;

interface CapturedGraphqlRequest {
  url: string;
  method: string | null;
  authorization: string | null;
  contentType: string | null;
  query: string;
  variables: CapturedGraphqlPayload["variables"];
}

interface MockPageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

interface MockLabelsConnection {
  nodes: { name: string }[];
  pageInfo: MockPageInfo;
}

interface MockIssueNode {
  number: number;
  title: string;
  url: string;
  labels: MockLabelsConnection;
  issueType: { name: string } | null;
  subIssuesSummary: { total: number };
  issueDependenciesSummary: { blockedBy: number };
}

type MockGraphqlResponseBody =
  | {
      data: {
        repository: {
          issues: {
            nodes: MockIssueNode[];
            pageInfo: MockPageInfo;
          };
        } | null;
      };
    }
  | {
      data: {
        repository: {
          issue: {
            labels: MockLabelsConnection;
          };
        };
      };
    }
  | {
      message: string;
    };

const createJsonResponse = (
  body: MockGraphqlResponseBody,
  status = 200,
  headers: Record<string, string> = {}
): Response =>
  Response.json(body, {
    status,
    headers,
  });

const createStaticFetch =
  (
    body: MockGraphqlResponseBody,
    status = 200,
    headers: Record<string, string> = {}
  ): GitHubFetch =>
  async () =>
    await Promise.resolve(createJsonResponse(body, status, headers));

const parseRequest = (
  url: string,
  init: RequestInit | undefined
): CapturedGraphqlRequest => {
  const headers = new Headers(init?.headers);
  const rawBody = z.string().parse(init?.body);
  const parsed = CapturedGraphqlPayloadSchema.parse(JSON.parse(rawBody));

  return {
    url,
    method: init?.method ?? null,
    authorization: headers.get("Authorization"),
    contentType: headers.get("Content-Type"),
    query: parsed.query,
    variables: parsed.variables,
  };
};

const createQueuedFetch =
  (responses: Response[], requests: CapturedGraphqlRequest[]): GitHubFetch =>
  async (url, init) => {
    requests.push(parseRequest(url, init));
    const next = responses.shift();

    if (next === undefined) {
      throw new Error("Unexpected extra GraphQL request");
    }

    return await Promise.resolve(next);
  };

describe("fetchOpenRepositoryIssues", () => {
  test("paginates open repository issues across multiple GraphQL pages using token auth", async () => {
    const requests: CapturedGraphqlRequest[] = [];

    const responses = [
      createJsonResponse({
        data: {
          repository: {
            issues: {
              nodes: [
                {
                  number: 10,
                  title: "First issue",
                  url: "https://github.com/robertsamarji/hopper/issues/10",
                  labels: {
                    nodes: [{ name: "hopper" }, { name: "ready-for-agent" }],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                  issueType: { name: "Task" },
                  subIssuesSummary: { total: 0 },
                  issueDependenciesSummary: { blockedBy: 0 },
                },
              ],
              pageInfo: { hasNextPage: true, endCursor: "cursor-page-1" },
            },
          },
        },
      }),
      createJsonResponse({
        data: {
          repository: {
            issues: {
              nodes: [
                {
                  number: 11,
                  title: "Second issue",
                  url: "https://github.com/robertsamarji/hopper/issues/11",
                  labels: {
                    nodes: [],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                  issueType: null,
                  subIssuesSummary: { total: 2 },
                  issueDependenciesSummary: { blockedBy: 3 },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: "cursor-page-2" },
            },
          },
        },
      }),
    ];

    const result = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      fetch: createQueuedFetch(responses, requests),
    });

    expect(result).toEqual({
      ok: true,
      issues: [
        {
          number: 10,
          title: "First issue",
          url: "https://github.com/robertsamarji/hopper/issues/10",
          labels: ["hopper", "ready-for-agent"],
          issueType: "Task",
          subIssuesSummary: { total: 0 },
          issueDependenciesSummary: { blockedBy: 0 },
        },
        {
          number: 11,
          title: "Second issue",
          url: "https://github.com/robertsamarji/hopper/issues/11",
          labels: [],
          issueType: null,
          subIssuesSummary: { total: 2 },
          issueDependenciesSummary: { blockedBy: 3 },
        },
      ],
    });

    expect(OPEN_REPOSITORY_ISSUES_QUERY).toContain(
      "orderBy: { field: CREATED_AT, direction: ASC }"
    );
    expect(OPEN_REPOSITORY_ISSUES_QUERY).toContain("issueDependenciesSummary");
    expect(OPEN_REPOSITORY_ISSUES_QUERY).toContain("blockedBy");
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      url: "https://api.github.com/graphql",
      method: "POST",
      authorization: "Bearer ghp_test_secret_token_12345",
      contentType: "application/json",
      query: OPEN_REPOSITORY_ISSUES_QUERY,
      variables: { owner: "robertsamarji", repo: "hopper", cursor: null },
    });
    expect(requests[1]?.variables).toEqual({
      owner: "robertsamarji",
      repo: "hopper",
      cursor: "cursor-page-1",
    });
  });

  test("paginates labels when an issue has more than 100 labels", async () => {
    const requests: CapturedGraphqlRequest[] = [];

    const responses = [
      createJsonResponse({
        data: {
          repository: {
            issues: {
              nodes: [
                {
                  number: 43,
                  title: "Many labels",
                  url: "https://github.com/robertsamarji/hopper/issues/43",
                  labels: {
                    nodes: [{ name: "label-1" }, { name: "label-2" }],
                    pageInfo: {
                      hasNextPage: true,
                      endCursor: "label-cursor-1",
                    },
                  },
                  issueType: { name: "Feature" },
                  subIssuesSummary: { total: 0 },
                  issueDependenciesSummary: { blockedBy: 0 },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      }),
      createJsonResponse({
        data: {
          repository: {
            issue: {
              labels: {
                nodes: [{ name: "label-3" }],
                pageInfo: { hasNextPage: true, endCursor: "label-cursor-2" },
              },
            },
          },
        },
      }),
      createJsonResponse({
        data: {
          repository: {
            issue: {
              labels: {
                nodes: [{ name: "label-4" }],
                pageInfo: { hasNextPage: false, endCursor: "label-cursor-3" },
              },
            },
          },
        },
      }),
    ];

    const result = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      fetch: createQueuedFetch(responses, requests),
    });

    expect(result).toEqual({
      ok: true,
      issues: [
        {
          number: 43,
          title: "Many labels",
          url: "https://github.com/robertsamarji/hopper/issues/43",
          labels: ["label-1", "label-2", "label-3", "label-4"],
          issueType: "Feature",
          subIssuesSummary: { total: 0 },
          issueDependenciesSummary: { blockedBy: 0 },
        },
      ],
    });

    expect(requests).toHaveLength(3);
    expect(requests[1]?.query).toBe(ISSUE_LABELS_PAGE_QUERY);
    expect(requests[1]?.variables).toEqual({
      owner: "robertsamarji",
      repo: "hopper",
      number: 43,
      cursor: "label-cursor-1",
    });
    expect(requests[2]?.variables).toEqual({
      owner: "robertsamarji",
      repo: "hopper",
      number: 43,
      cursor: "label-cursor-2",
    });
  });

  test("executes GraphQL queries via gh CLI runner when auth kind is 'gh-cli'", async () => {
    const calls: {
      args: string[];
      stdin: string;
      env: NodeJS.ProcessEnv;
      timeoutMs: number;
    }[] = [];

    const outputs = [
      JSON.stringify({
        data: {
          repository: {
            issues: {
              nodes: [
                {
                  number: 1,
                  title: "CLI issue",
                  url: "https://github.com/robertsamarji/hopper/issues/1",
                  labels: {
                    nodes: [{ name: "hopper" }],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                  issueType: null,
                  subIssuesSummary: { total: 0 },
                  issueDependenciesSummary: { blockedBy: 1 },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      }),
    ];

    const runGhProcess: GhGraphqlProcessRunner = async (args, options) => {
      calls.push({ args, ...options });
      const stdout = outputs.shift();

      if (stdout === undefined) {
        throw new Error("Unexpected extra gh invocation");
      }

      return await Promise.resolve({ exitCode: 0, stdout, stderr: "" });
    };

    const result = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: { kind: "gh-cli" },
      runGhProcess,
      env: { PATH: "/usr/bin" },
      timeoutMs: 9000,
    });

    expect(result).toEqual({
      ok: true,
      issues: [
        {
          number: 1,
          title: "CLI issue",
          url: "https://github.com/robertsamarji/hopper/issues/1",
          labels: ["hopper"],
          issueType: null,
          subIssuesSummary: { total: 0 },
          issueDependenciesSummary: { blockedBy: 1 },
        },
      ],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual([
      "gh",
      "api",
      "graphql",
      "--method",
      "POST",
      "--input",
      "-",
    ]);
    expect(calls[0]?.timeoutMs).toBe(9000);
    expect(calls[0]?.env.GH_NO_UPDATE_NOTIFIER).toBe("1");
    expect(calls[0]?.env.GH_PROMPT_DISABLED).toBe("1");
    expect(
      CapturedGraphqlPayloadSchema.parse(JSON.parse(calls[0]?.stdin ?? "{}"))
    ).toEqual({
      query: OPEN_REPOSITORY_ISSUES_QUERY,
      variables: { owner: "robertsamarji", repo: "hopper", cursor: null },
    });
  });

  test("redacts sensitive tokens on HTTP and network errors", async () => {
    const unauthorized = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      fetch: createStaticFetch(
        { message: `Bad credentials for ${TOKEN_AUTH.token}` },
        401
      ),
    });

    expect(unauthorized).toEqual({
      ok: false,
      reason: "unauthorized",
      message: "Bad credentials for [REDACTED]",
      httpStatus: 401,
    });

    const networkError = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      fetch: async () =>
        await Promise.reject(
          new Error(`Socket failed with ${TOKEN_AUTH.token}`)
        ),
    });

    expect(networkError).toEqual({
      ok: false,
      reason: "network",
      message:
        "Failed to reach GitHub GraphQL API: Socket failed with [REDACTED]",
      httpStatus: null,
    });
  });

  test("maps rate-limit HTTP responses, GraphQL errors, and missing repositories", async () => {
    expect(
      await fetchOpenRepositoryIssues({
        repo: TEST_REPO,
        auth: TOKEN_AUTH,
        fetch: createStaticFetch({ message: "API rate limit exceeded" }, 403, {
          "x-ratelimit-remaining": "0",
        }),
      })
    ).toEqual({
      ok: false,
      reason: "rate-limited",
      message: "API rate limit exceeded",
      httpStatus: 403,
    });

    expect(
      await fetchOpenRepositoryIssues({
        repo: TEST_REPO,
        auth: TOKEN_AUTH,
        fetch: createStaticFetch({ data: { repository: null } }),
      })
    ).toEqual({
      ok: false,
      reason: "not-found",
      message:
        "Repository robertsamarji/hopper was not found or is not accessible.",
      httpStatus: null,
    });

    expect(
      await fetchOpenRepositoryIssues({
        repo: TEST_REPO,
        auth: { kind: "gh-cli" },
        runGhProcess: async () =>
          await Promise.resolve({
            exitCode: 1,
            stdout: JSON.stringify({
              errors: [
                {
                  type: "NOT_FOUND",
                  message:
                    "Could not resolve to a Repository with the name 'robertsamarji/hopper'.",
                },
              ],
            }),
            stderr: "gh: Could not resolve to a Repository",
          }),
      })
    ).toEqual({
      ok: false,
      reason: "not-found",
      message:
        "Could not resolve to a Repository with the name 'robertsamarji/hopper'.",
      httpStatus: null,
    });
  });

  test("guards against invalid or repeated pagination cursors", async () => {
    expect(
      await fetchOpenRepositoryIssues({
        repo: TEST_REPO,
        auth: TOKEN_AUTH,
        fetch: createStaticFetch({
          data: {
            repository: {
              issues: {
                nodes: [],
                pageInfo: { hasNextPage: true, endCursor: null },
              },
            },
          },
        }),
      })
    ).toEqual({
      ok: false,
      reason: "invalid-response",
      message:
        "GitHub GraphQL issues pagination indicated hasNextPage without a valid endCursor.",
      httpStatus: null,
    });

    expect(
      await fetchOpenRepositoryIssues({
        repo: TEST_REPO,
        auth: TOKEN_AUTH,
        fetch: createStaticFetch({
          data: {
            repository: {
              issues: {
                nodes: [],
                pageInfo: { hasNextPage: true, endCursor: "stuck-cursor" },
              },
            },
          },
        }),
      })
    ).toEqual({
      ok: false,
      reason: "invalid-response",
      message:
        "GitHub GraphQL issues pagination returned a repeated pagination cursor.",
      httpStatus: null,
    });
  });

  test("fetched issues feed directly into evaluateFlowFilter", async () => {
    const fetched = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      fetch: createStaticFetch({
        data: {
          repository: {
            issues: {
              nodes: [
                {
                  number: 43,
                  title: "Eligible child issue",
                  url: "https://github.com/robertsamarji/hopper/issues/43",
                  labels: {
                    nodes: [{ name: "hopper" }, { name: "ready-for-agent" }],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                  issueType: { name: "Task" },
                  subIssuesSummary: { total: 0 },
                  issueDependenciesSummary: { blockedBy: 0 },
                },
                {
                  number: 38,
                  title: "Parent epic",
                  url: "https://github.com/robertsamarji/hopper/issues/38",
                  labels: {
                    nodes: [{ name: "hopper" }, { name: "ready-for-agent" }],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                  issueType: { name: "Epic" },
                  subIssuesSummary: { total: 4 },
                  issueDependenciesSummary: { blockedBy: 0 },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      }),
    });

    expect(fetched.ok).toBe(true);

    if (!fetched.ok) {
      return;
    }

    const filter: FlowFilter = {
      includeLabels: {
        mode: "match-all",
        labels: ["hopper", "ready-for-agent"],
      },
      excludeLabels: { mode: "none" },
      skipParentIssues: true,
      skipBlockedIssues: false,
      excludeIssueTypes: { mode: "any", types: ["Epic"] },
    };

    const evaluations = fetched.issues.map((issue) => ({
      number: issue.number,
      evaluation: evaluateFlowFilter(issue, filter),
    }));

    expect(evaluations).toEqual([
      { number: 43, evaluation: { eligible: true } },
      {
        number: 38,
        evaluation: {
          eligible: false,
          reasons: [
            { kind: "parent-issue", subIssueCount: 4 },
            { kind: "excluded-issue-type", issueType: "Epic" },
          ],
        },
      },
    ]);
  });
});
