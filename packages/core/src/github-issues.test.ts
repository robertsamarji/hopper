import { describe, expect, test } from "bun:test";

import { z } from "zod";

import { evaluateFlowFilter } from "./flow-filter.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import {
  fetchOpenRepositoryIssues,
  ISSUE_LABELS_PAGE_QUERY,
  isSystemicGitHubFetchFailure,
  OPEN_REPOSITORY_ISSUES_QUERY,
} from "./github-issues.ts";
import type { GhGraphqlProcessRunner } from "./github-issues.ts";
import type { GitHubFetch } from "./github-validation.ts";
import type { FlowFilter } from "./hopper-config-schema.ts";

const createTimingOutFetch = (): GitHubFetch => async (_url, init) => {
  const { promise, reject } = Promise.withResolvers<Response>();

  init?.signal?.addEventListener(
    "abort",
    () => {
      reject(new DOMException("Timed out", "TimeoutError"));
    },
    { once: true }
  );

  return await promise;
};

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
  closedByPullRequestsReferences: { totalCount: number };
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
                  closedByPullRequestsReferences: { totalCount: 0 },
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
                  closedByPullRequestsReferences: { totalCount: 2 },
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
          openPullRequestCount: 0,
        },
        {
          number: 11,
          title: "Second issue",
          url: "https://github.com/robertsamarji/hopper/issues/11",
          labels: [],
          issueType: null,
          subIssuesSummary: { total: 2 },
          issueDependenciesSummary: { blockedBy: 3 },
          openPullRequestCount: 2,
        },
      ],
    });

    expect(OPEN_REPOSITORY_ISSUES_QUERY).toContain(
      "orderBy: { field: CREATED_AT, direction: ASC }"
    );
    expect(OPEN_REPOSITORY_ISSUES_QUERY).toContain("issueDependenciesSummary");
    expect(OPEN_REPOSITORY_ISSUES_QUERY).toContain("blockedBy");
    expect(OPEN_REPOSITORY_ISSUES_QUERY).toContain(
      "closedByPullRequestsReferences(includeClosedPrs: false)"
    );
    expect(OPEN_REPOSITORY_ISSUES_QUERY).toContain("totalCount");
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
                  closedByPullRequestsReferences: { totalCount: 0 },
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
          openPullRequestCount: 0,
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
                  closedByPullRequestsReferences: { totalCount: 1 },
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
          openPullRequestCount: 1,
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
                  closedByPullRequestsReferences: { totalCount: 0 },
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
                  closedByPullRequestsReferences: { totalCount: 1 },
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
      skipIssuesWithOpenPr: true,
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
            { kind: "open-pull-request", openPullRequestCount: 1 },
            { kind: "excluded-issue-type", issueType: "Epic" },
          ],
        },
      },
    ]);
  });

  test("returns invalid-response when closedByPullRequestsReferences is missing or malformed", async () => {
    const missingPrRefs = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      fetch: async () =>
        await Promise.resolve(
          Response.json({
            data: {
              repository: {
                issues: {
                  nodes: [
                    {
                      number: 10,
                      title: "Missing PR refs",
                      url: "https://github.com/robertsamarji/hopper/issues/10",
                      labels: {
                        nodes: [],
                        pageInfo: { hasNextPage: false, endCursor: null },
                      },
                      issueType: null,
                      subIssuesSummary: { total: 0 },
                      issueDependenciesSummary: { blockedBy: 0 },
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          })
        ),
    });

    expect(missingPrRefs.ok).toBe(false);

    if (!missingPrRefs.ok) {
      expect(missingPrRefs.reason).toBe("invalid-response");
    }

    const negativePrRefs = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      fetch: async () =>
        await Promise.resolve(
          Response.json({
            data: {
              repository: {
                issues: {
                  nodes: [
                    {
                      number: 10,
                      title: "Negative PR refs",
                      url: "https://github.com/robertsamarji/hopper/issues/10",
                      labels: {
                        nodes: [],
                        pageInfo: { hasNextPage: false, endCursor: null },
                      },
                      issueType: null,
                      subIssuesSummary: { total: 0 },
                      issueDependenciesSummary: { blockedBy: 0 },
                      closedByPullRequestsReferences: { totalCount: -1 },
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          })
        ),
    });

    expect(negativePrRefs.ok).toBe(false);

    if (!negativePrRefs.ok) {
      expect(negativePrRefs.reason).toBe("invalid-response");
    }
  });

  test("returns interrupted on token fetch AbortSignal abort and preserves network on timeoutMs expiry", async () => {
    const controller = new AbortController();
    let observedSignalAborted = false;

    const abortingFetch: GitHubFetch = async (_url, init) => {
      const requestSignal = init?.signal;
      const { promise, reject } = Promise.withResolvers<Response>();

      const onAbort = () => {
        observedSignalAborted = requestSignal?.aborted === true;
        reject(new DOMException("Aborted", "AbortError"));
      };

      requestSignal?.addEventListener("abort", onAbort, { once: true });
      controller.abort();

      return await promise;
    };

    const aborted = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      fetch: abortingFetch,
      signal: controller.signal,
      timeoutMs: 10_000,
    });

    expect(observedSignalAborted).toBe(true);
    expect(aborted.ok).toBe(false);

    if (!aborted.ok) {
      expect(aborted.reason).toBe("interrupted");
      expect(aborted.httpStatus).toBeNull();
    }

    const activeController = new AbortController();

    const timedOut = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      fetch: createTimingOutFetch(),
      signal: activeController.signal,
      timeoutMs: 40,
    });

    expect(activeController.signal.aborted).toBe(false);
    expect(timedOut.ok).toBe(false);

    if (!timedOut.ok) {
      expect(timedOut.reason).toBe("network");
    }
  });

  test("returns interrupted on gh subprocess abort and preserves gh-cli-error on timeoutMs expiry", async () => {
    const controller = new AbortController();
    let receivedSignal: AbortSignal | undefined;

    const aborted = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: { kind: "gh-cli" },
      signal: controller.signal,
      runGhProcess: async (_args, options) => {
        receivedSignal = options.signal;
        controller.abort();

        return await Promise.reject(new DOMException("Aborted", "AbortError"));
      },
    });

    expect(receivedSignal).toBe(controller.signal);
    expect(aborted.ok).toBe(false);

    if (!aborted.ok) {
      expect(aborted.reason).toBe("interrupted");
    }

    const activeController = new AbortController();

    const timedOut = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: { kind: "gh-cli" },
      signal: activeController.signal,
      runGhProcess: async () =>
        await Promise.reject(new Error("Command timed out after 50ms.")),
    });

    expect(timedOut.ok).toBe(false);

    if (!timedOut.ok) {
      expect(timedOut.reason).toBe("gh-cli-error");
    }
  });

  test("stops before and between issue and label pagination pages when signal aborts", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let preAbortedCalls = 0;

    const preAbortedResult = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      signal: preAborted.signal,
      fetch: async () => {
        preAbortedCalls += 1;

        return await Promise.resolve(new Response("{}"));
      },
    });

    expect(preAbortedCalls).toBe(0);
    expect(preAbortedResult.ok).toBe(false);

    if (!preAbortedResult.ok) {
      expect(preAbortedResult.reason).toBe("interrupted");
    }

    const betweenIssuePages = new AbortController();
    let issuePageCalls = 0;

    const betweenIssuePagesResult = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      signal: betweenIssuePages.signal,
      fetch: async () => {
        issuePageCalls += 1;

        const body = {
          data: {
            repository: {
              issues: {
                nodes: [
                  {
                    number: 1,
                    title: "Page 1 issue",
                    url: "https://github.com/robertsamarji/hopper/issues/1",
                    labels: {
                      nodes: [],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                    issueType: null,
                    subIssuesSummary: { total: 0 },
                    issueDependenciesSummary: { blockedBy: 0 },
                    closedByPullRequestsReferences: { totalCount: 0 },
                  },
                ],
                pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
              },
            },
          },
        };

        betweenIssuePages.abort();

        return await Promise.resolve(Response.json(body, { status: 200 }));
      },
    });

    expect(issuePageCalls).toBe(1);
    expect(betweenIssuePagesResult.ok).toBe(false);

    if (!betweenIssuePagesResult.ok) {
      expect(betweenIssuePagesResult.reason).toBe("interrupted");
    }

    const betweenLabelPages = new AbortController();
    let labelPageCalls = 0;

    const betweenLabelPagesResult = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: TOKEN_AUTH,
      signal: betweenLabelPages.signal,
      fetch: async () => {
        labelPageCalls += 1;

        if (labelPageCalls === 1) {
          return await Promise.resolve(
            Response.json(
              {
                data: {
                  repository: {
                    issues: {
                      nodes: [
                        {
                          number: 2,
                          title: "Many labels",
                          url: "https://github.com/robertsamarji/hopper/issues/2",
                          labels: {
                            nodes: [{ name: "l1" }],
                            pageInfo: {
                              hasNextPage: true,
                              endCursor: "label-c1",
                            },
                          },
                          issueType: null,
                          subIssuesSummary: { total: 0 },
                          issueDependenciesSummary: { blockedBy: 0 },
                          closedByPullRequestsReferences: { totalCount: 0 },
                        },
                      ],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                },
              },
              { status: 200 }
            )
          );
        }

        betweenLabelPages.abort();

        return await Promise.resolve(
          Response.json(
            {
              data: {
                repository: {
                  issue: {
                    labels: {
                      nodes: [{ name: "l2" }],
                      pageInfo: { hasNextPage: true, endCursor: "label-c2" },
                    },
                  },
                },
              },
            },
            { status: 200 }
          )
        );
      },
    });

    expect(labelPageCalls).toBe(2);
    expect(betweenLabelPagesResult.ok).toBe(false);

    if (!betweenLabelPagesResult.ok) {
      expect(betweenLabelPagesResult.reason).toBe("interrupted");
    }
  });

  test("classifies non-GraphQL-envelope gh HTTP 401/auth and HTTP 403/429 rate-limit failures", async () => {
    const http401 = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: { kind: "gh-cli" },
      runGhProcess: async () =>
        await Promise.resolve({
          exitCode: 1,
          stdout: JSON.stringify({ message: "Bad credentials" }),
          stderr: "gh: Bad credentials (HTTP 401)\n",
        }),
    });

    expect(http401).toEqual({
      ok: false,
      reason: "unauthorized",
      message: "gh: Bad credentials (HTTP 401)",
      httpStatus: 401,
    });

    const notLoggedIn = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: { kind: "gh-cli" },
      runGhProcess: async () =>
        await Promise.resolve({
          exitCode: 4,
          stdout: "",
          stderr:
            "To get started with GitHub CLI, please run:  gh auth login\n",
        }),
    });

    expect(notLoggedIn.ok).toBe(false);

    if (!notLoggedIn.ok) {
      expect(notLoggedIn.reason).toBe("unauthorized");
      expect(notLoggedIn.httpStatus).toBeNull();
    }

    const rateLimited403 = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: { kind: "gh-cli" },
      runGhProcess: async () =>
        await Promise.resolve({
          exitCode: 1,
          stdout: "",
          stderr: "gh: API rate limit exceeded for user ID 12345. (HTTP 403)\n",
        }),
    });

    expect(rateLimited403).toEqual({
      ok: false,
      reason: "rate-limited",
      message: "gh: API rate limit exceeded for user ID 12345. (HTTP 403)",
      httpStatus: 403,
    });

    const rateLimited429 = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: { kind: "gh-cli" },
      runGhProcess: async () =>
        await Promise.resolve({
          exitCode: 1,
          stdout: "",
          stderr: "gh: Too Many Requests (HTTP 429)\n",
        }),
    });

    expect(rateLimited429).toEqual({
      ok: false,
      reason: "rate-limited",
      message: "gh: Too Many Requests (HTTP 429)",
      httpStatus: 429,
    });

    const forbiddenNonRateLimit = await fetchOpenRepositoryIssues({
      repo: TEST_REPO,
      auth: { kind: "gh-cli" },
      runGhProcess: async () =>
        await Promise.resolve({
          exitCode: 1,
          stdout: "",
          stderr: "gh: Resource not accessible by integration (HTTP 403)\n",
        }),
    });

    expect(forbiddenNonRateLimit.ok).toBe(false);

    if (!forbiddenNonRateLimit.ok) {
      expect(forbiddenNonRateLimit.reason).toBe("gh-cli-error");
      expect(forbiddenNonRateLimit.httpStatus).toBe(403);
    }
  });

  test("isSystemicGitHubFetchFailure returns true only for unauthorized and rate-limited", () => {
    expect(isSystemicGitHubFetchFailure("unauthorized")).toBe(true);
    expect(isSystemicGitHubFetchFailure("rate-limited")).toBe(true);
    expect(isSystemicGitHubFetchFailure("not-found")).toBe(false);
    expect(isSystemicGitHubFetchFailure("graphql-error")).toBe(false);
    expect(isSystemicGitHubFetchFailure("network")).toBe(false);
    expect(isSystemicGitHubFetchFailure("gh-cli-error")).toBe(false);
    expect(isSystemicGitHubFetchFailure("invalid-response")).toBe(false);
    expect(isSystemicGitHubFetchFailure("interrupted")).toBe(false);
    expect(isSystemicGitHubFetchFailure("pull-request")).toBe(false);
  });
});
