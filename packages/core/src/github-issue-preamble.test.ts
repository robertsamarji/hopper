import { describe, expect, it } from "bun:test";

import { z } from "zod";

import { evaluateFlowFilter } from "./flow-filter.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import {
  fetchGitHubIssueContext,
  formatGitHubIssuePreamble,
  GITHUB_ISSUE_COMMENTS_PAGE_QUERY,
  GITHUB_ISSUE_CONTEXT_QUERY,
  GITHUB_PARENT_ISSUE_QUERY,
} from "./github-issue-preamble.ts";
import type {
  GitHubIssueContext,
  GitHubIssueDetails,
} from "./github-issue-preamble.ts";
import type { GhGraphqlProcessRunner } from "./github-issues.ts";
import type { GitHubFetch } from "./github-validation.ts";

const TOKEN_AUTH: ResolvedGitHubAuth = {
  kind: "token",
  token: "ghp_preamble_test_token_12345",
  source: "hopper-env",
};

const TEST_REPO = { owner: "robertsamarji", repo: "hopper" };

const GraphqlBodySchema = z.object({
  query: z.string(),
  variables: z.union([
    z.strictObject({
      owner: z.string(),
      repo: z.string(),
      number: z.number().int(),
      cursor: z.string(),
    }),
    z.strictObject({
      owner: z.string(),
      repo: z.string(),
      number: z.number().int(),
    }),
  ]),
});

type CapturedGraphqlBody = z.infer<typeof GraphqlBodySchema>;

const runStaticGhIssueProcess: GhGraphqlProcessRunner = async () =>
  await Promise.resolve({
    exitCode: 0,
    stderr: "",
    stdout: JSON.stringify({
      data: {
        repository: {
          issueOrPullRequest: {
            __typename: "Issue",
            number: 44,
            url: "https://github.com/robertsamarji/hopper/issues/44",
            title: "CLI issue",
            state: "OPEN",
            issueType: null,
            subIssuesSummary: { total: 0 },
            issueDependenciesSummary: { blockedBy: 0 },
            closedByPullRequestsReferences: { totalCount: 0 },
            labels: {
              nodes: [],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
            body: "",
            comments: {
              nodes: [],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
            parent: null,
          },
        },
      },
    }),
  });

const fetchMissingIssue: GitHubFetch = async () =>
  await Promise.resolve(
    Response.json({
      data: {
        repository: {
          issueOrPullRequest: null,
        },
      },
    })
  );

const fetchPullRequest: GitHubFetch = async () =>
  await Promise.resolve(
    Response.json({
      data: {
        repository: {
          issueOrPullRequest: {
            __typename: "PullRequest",
            number: 77,
          },
        },
      },
    })
  );

const makeIssueDetails = (
  overrides: Partial<GitHubIssueDetails> = {}
): GitHubIssueDetails => ({
  number: 44,
  url: "https://github.com/robertsamarji/hopper/issues/44",
  title: "Implement Prompt Step execution",
  state: "OPEN",
  issueType: "Task",
  subIssuesSummary: { total: 0 },
  issueDependenciesSummary: { blockedBy: 0 },
  openPullRequestCount: 0,
  labels: ["ready-for-agent", "core"],
  body: "Build prompt step execution.\n\n```ts\nconst x = 1;\n```",
  comments: [
    {
      author: "alice",
      timestamp: "2026-12-22T18:00:00Z",
      body: "Looks good to start.",
    },
    {
      author: null,
      timestamp: "2026-12-22T18:30:00Z",
      body: "Follow-up from deleted user.",
    },
  ],
  ...overrides,
});

describe("formatGitHubIssuePreamble", () => {
  it("formats target issue XML without parent when parent is null", () => {
    const context: GitHubIssueContext = {
      issue: makeIssueDetails(),
      parent: null,
    };

    const xml = formatGitHubIssuePreamble(context);

    expect(xml).toContain(
      '<hopper-issue number="44" url="https://github.com/robertsamarji/hopper/issues/44" state="OPEN" issue-type="Task">'
    );
    expect(xml).toContain("<title>Implement Prompt Step execution</title>");
    expect(xml).toContain("<label>ready-for-agent</label>");
    expect(xml).toContain("<label>core</label>");
    expect(xml).toContain("```ts\nconst x = 1;\n```");
    expect(xml).toContain(
      '<comment author="alice" timestamp="2026-12-22T18:00:00Z">'
    );
    expect(xml).toContain(
      '<comment author="unknown" timestamp="2026-12-22T18:30:00Z">'
    );
    expect(xml).toContain("</hopper-issue>");
    expect(xml).not.toContain("<hopper-parent-issue");
  });

  it("formats target issue and immediate parent issue XML when parent is present", () => {
    const context: GitHubIssueContext = {
      issue: makeIssueDetails({ issueType: null, labels: [], comments: [] }),
      parent: makeIssueDetails({
        number: 38,
        url: "https://github.com/robertsamarji/hopper/issues/38",
        title: "Spec: Hopper Config & Pipeline",
        state: "OPEN",
        issueType: "Feature",
        labels: ["spec"],
        body: "Parent spec body",
        comments: [],
      }),
    };

    const xml = formatGitHubIssuePreamble(context);

    expect(xml).toContain(
      '<hopper-issue number="44" url="https://github.com/robertsamarji/hopper/issues/44" state="OPEN">'
    );
    expect(xml).not.toContain(
      'number="44" url="https://github.com/robertsamarji/hopper/issues/44" state="OPEN" issue-type='
    );
    expect(xml).toContain("<labels />");
    expect(xml).toContain("<comments />");
    expect(xml).toContain(
      '<hopper-parent-issue number="38" url="https://github.com/robertsamarji/hopper/issues/38" state="OPEN" issue-type="Feature">'
    );
    expect(xml).toContain("<title>Spec: Hopper Config & Pipeline</title>");
    expect(xml).toContain("</hopper-parent-issue>");
  });

  it("escapes special XML attribute characters", () => {
    const context: GitHubIssueContext = {
      issue: makeIssueDetails({
        url: 'https://example.com/issues/44?a=1&b="2"',
        issueType: 'Bug <"urgent">',
        comments: [
          {
            author: 'bot&"x"',
            timestamp: "2026-12-22T18:00:00Z",
            body: "note",
          },
        ],
      }),
      parent: null,
    };

    const xml = formatGitHubIssuePreamble(context);

    expect(xml).toContain(
      'url="https://example.com/issues/44?a=1&amp;b=&quot;2&quot;"'
    );
    expect(xml).toContain('issue-type="Bug &lt;&quot;urgent&quot;&gt;"');
    expect(xml).toContain('author="bot&amp;&quot;x&quot;"');
  });
});

describe("fetchGitHubIssueContext", () => {
  it("fetches target issue without parent follow-up when parent is null", async () => {
    const queries: string[] = [];

    const mockFetch: GitHubFetch = async (_url, init) => {
      const payload = GraphqlBodySchema.parse(
        JSON.parse(z.string().parse(init?.body))
      );

      queries.push(payload.query);

      return await Promise.resolve(
        Response.json({
          data: {
            repository: {
              issueOrPullRequest: {
                __typename: "Issue",
                number: 44,
                url: "https://github.com/robertsamarji/hopper/issues/44",
                title: "Target issue",
                state: "OPEN",
                issueType: { name: "Task" },
                subIssuesSummary: { total: 2 },
                issueDependenciesSummary: { blockedBy: 1 },
                closedByPullRequestsReferences: { totalCount: 2 },
                labels: {
                  nodes: [{ name: "ready-for-agent" }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                body: "Target body",
                comments: {
                  nodes: [
                    {
                      author: { login: "alice" },
                      createdAt: "2026-12-22T18:00:00Z",
                      body: "First comment",
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                parent: null,
              },
            },
          },
        })
      );
    };

    const result = await fetchGitHubIssueContext({
      repo: TEST_REPO,
      issueNumber: 44,
      auth: TOKEN_AUTH,
      fetch: mockFetch,
    });

    expect(result.ok).toBe(true);
    expect(GITHUB_ISSUE_CONTEXT_QUERY).toContain("issueDependenciesSummary");
    expect(GITHUB_ISSUE_CONTEXT_QUERY).toContain("blockedBy");
    expect(GITHUB_ISSUE_CONTEXT_QUERY).toContain(
      "closedByPullRequestsReferences(includeClosedPrs: false)"
    );
    expect(GITHUB_ISSUE_CONTEXT_QUERY).toContain("totalCount");
    expect(GITHUB_PARENT_ISSUE_QUERY).toContain("issueDependenciesSummary");
    expect(GITHUB_PARENT_ISSUE_QUERY).toContain("blockedBy");
    expect(GITHUB_PARENT_ISSUE_QUERY).toContain(
      "closedByPullRequestsReferences(includeClosedPrs: false)"
    );
    expect(queries).toEqual([GITHUB_ISSUE_CONTEXT_QUERY]);

    if (result.ok) {
      expect(result.context.parent).toBeNull();
      expect(result.context.issue).toEqual({
        number: 44,
        url: "https://github.com/robertsamarji/hopper/issues/44",
        title: "Target issue",
        state: "OPEN",
        issueType: "Task",
        subIssuesSummary: { total: 2 },
        issueDependenciesSummary: { blockedBy: 1 },
        openPullRequestCount: 2,
        labels: ["ready-for-agent"],
        body: "Target body",
        comments: [
          {
            author: "alice",
            timestamp: "2026-12-22T18:00:00Z",
            body: "First comment",
          },
        ],
      });
    }
  });

  it("performs a follow-up fetch for the immediate parent issue (1 level up) and paginates comments", async () => {
    const requests: CapturedGraphqlBody[] = [];

    const mockFetch: GitHubFetch = async (_url, init) => {
      const payload = GraphqlBodySchema.parse(
        JSON.parse(z.string().parse(init?.body))
      );

      requests.push(payload);

      if (payload.query === GITHUB_ISSUE_CONTEXT_QUERY) {
        return await Promise.resolve(
          Response.json({
            data: {
              repository: {
                issueOrPullRequest: {
                  __typename: "Issue",
                  number: 44,
                  url: "https://github.com/robertsamarji/hopper/issues/44",
                  title: "Child issue",
                  state: "OPEN",
                  issueType: null,
                  subIssuesSummary: { total: 0 },
                  issueDependenciesSummary: { blockedBy: 2 },
                  closedByPullRequestsReferences: { totalCount: 1 },
                  labels: {
                    nodes: [{ name: "ready-for-agent" }],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                  body: "Child body",
                  comments: {
                    nodes: [
                      {
                        author: { login: "alice" },
                        createdAt: "2026-12-22T18:00:00Z",
                        body: "Page 1 comment",
                      },
                    ],
                    pageInfo: { hasNextPage: true, endCursor: "c1" },
                  },
                  parent: { number: 38 },
                },
              },
            },
          })
        );
      }

      if (payload.query === GITHUB_ISSUE_COMMENTS_PAGE_QUERY) {
        return await Promise.resolve(
          Response.json({
            data: {
              repository: {
                issue: {
                  comments: {
                    nodes: [
                      {
                        author: null,
                        createdAt: "2026-12-22T19:00:00Z",
                        body: "Page 2 comment",
                      },
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            },
          })
        );
      }

      return await Promise.resolve(
        Response.json({
          data: {
            repository: {
              issue: {
                number: 38,
                url: "https://github.com/robertsamarji/hopper/issues/38",
                title: "Parent spec",
                state: "OPEN",
                issueType: { name: "Feature" },
                subIssuesSummary: { total: 3 },
                issueDependenciesSummary: { blockedBy: 0 },
                closedByPullRequestsReferences: { totalCount: 0 },
                labels: {
                  nodes: [{ name: "spec" }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                body: "Parent body",
                comments: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        })
      );
    };

    const result = await fetchGitHubIssueContext({
      repo: TEST_REPO,
      issueNumber: 44,
      auth: TOKEN_AUTH,
      fetch: mockFetch,
    });

    expect(result.ok).toBe(true);
    expect(requests.map((req) => req.query)).toEqual([
      GITHUB_ISSUE_CONTEXT_QUERY,
      GITHUB_ISSUE_COMMENTS_PAGE_QUERY,
      GITHUB_PARENT_ISSUE_QUERY,
    ]);
    expect(requests[2]?.variables).toEqual({
      owner: "robertsamarji",
      repo: "hopper",
      number: 38,
    });

    if (result.ok) {
      expect(result.context.issue.comments).toHaveLength(2);
      expect(result.context.issue.comments[1]).toEqual({
        author: null,
        timestamp: "2026-12-22T19:00:00Z",
        body: "Page 2 comment",
      });
      expect(result.context.parent?.number).toBe(38);
      expect(result.context.parent?.title).toBe("Parent spec");
      expect(result.context.parent?.issueType).toBe("Feature");
      expect(result.context.parent?.issueDependenciesSummary).toEqual({
        blockedBy: 0,
      });
    }
  });

  it("fetches a cross-repository parent issue using parent.repository owner and name", async () => {
    const requests: CapturedGraphqlBody[] = [];

    const mockFetch: GitHubFetch = async (_url, init) => {
      const payload = GraphqlBodySchema.parse(
        JSON.parse(z.string().parse(init?.body))
      );

      requests.push(payload);

      if (payload.query === GITHUB_ISSUE_CONTEXT_QUERY) {
        return await Promise.resolve(
          Response.json({
            data: {
              repository: {
                issueOrPullRequest: {
                  __typename: "Issue",
                  number: 44,
                  url: "https://github.com/robertsamarji/hopper/issues/44",
                  title: "Child issue",
                  state: "OPEN",
                  issueType: null,
                  subIssuesSummary: { total: 0 },
                  issueDependenciesSummary: { blockedBy: 0 },
                  closedByPullRequestsReferences: { totalCount: 0 },
                  labels: {
                    nodes: [],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                  body: "Child body",
                  comments: {
                    nodes: [],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                  parent: {
                    number: 12,
                    repository: {
                      owner: { login: "acme-org" },
                      name: "roadmap",
                    },
                  },
                },
              },
            },
          })
        );
      }

      return await Promise.resolve(
        Response.json({
          data: {
            repository: {
              issue: {
                number: 12,
                url: "https://github.com/acme-org/roadmap/issues/12",
                title: "Cross-repo Epic",
                state: "OPEN",
                issueType: { name: "Epic" },
                subIssuesSummary: { total: 1 },
                issueDependenciesSummary: { blockedBy: 0 },
                closedByPullRequestsReferences: { totalCount: 0 },
                labels: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                body: "Roadmap epic",
                comments: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        })
      );
    };

    const result = await fetchGitHubIssueContext({
      repo: TEST_REPO,
      issueNumber: 44,
      auth: TOKEN_AUTH,
      fetch: mockFetch,
    });

    expect(result.ok).toBe(true);
    expect(requests[1]?.variables).toEqual({
      owner: "acme-org",
      repo: "roadmap",
      number: 12,
    });

    if (result.ok) {
      expect(result.context.parent?.url).toBe(
        "https://github.com/acme-org/roadmap/issues/12"
      );
    }
  });

  it("supports gh-cli auth via injected runGhProcess seam", async () => {
    const result = await fetchGitHubIssueContext({
      repo: TEST_REPO,
      issueNumber: 44,
      auth: { kind: "gh-cli" },
      runGhProcess: runStaticGhIssueProcess,
    });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.context.issue.title).toBe("CLI issue");
      expect(result.context.parent).toBeNull();
    }
  });

  it("returns not-found when the target issue does not exist", async () => {
    const result = await fetchGitHubIssueContext({
      repo: TEST_REPO,
      issueNumber: 9999,
      auth: TOKEN_AUTH,
      fetch: fetchMissingIssue,
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.reason).toBe("not-found");
      expect(result.message).toContain("#9999");
    }
  });

  it("returns pull-request when issueOrPullRequest resolves to a PullRequest", async () => {
    const result = await fetchGitHubIssueContext({
      repo: TEST_REPO,
      issueNumber: 77,
      auth: TOKEN_AUTH,
      fetch: fetchPullRequest,
    });

    expect(result).toEqual({
      ok: false,
      reason: "pull-request",
      message:
        "Issue #77 in robertsamarji/hopper is a pull request, not an issue.",
      httpStatus: null,
    });
  });

  it("populates subIssuesSummary, issueDependenciesSummary, and openPullRequestCount so context.issue satisfies FlowFilterIssueInput without changing XML preamble", () => {
    const issue = makeIssueDetails({
      subIssuesSummary: { total: 3 },
      issueDependenciesSummary: { blockedBy: 2 },
      openPullRequestCount: 1,
      labels: ["ready-for-agent"],
      issueType: "Task",
    });

    const evaluation = evaluateFlowFilter(issue, {
      includeLabels: { mode: "all" },
      excludeLabels: { mode: "none" },
      skipParentIssues: true,
      skipBlockedIssues: false,
      skipIssuesWithOpenPr: true,
      excludeIssueTypes: { mode: "none" },
    });

    expect(evaluation).toEqual({
      eligible: false,
      reasons: [
        { kind: "parent-issue", subIssueCount: 3 },
        { kind: "open-pull-request", openPullRequestCount: 1 },
      ],
    });

    const xml = formatGitHubIssuePreamble({ issue, parent: null });
    expect(xml).not.toContain("subIssuesSummary");
    expect(xml).not.toContain("sub-issues");
    expect(xml).not.toContain("issueDependenciesSummary");
    expect(xml).not.toContain("blockedBy");
    expect(xml).not.toContain("closedByPullRequestsReferences");
    expect(xml).not.toContain("openPullRequestCount");
  });

  it("returns invalid-response when closedByPullRequestsReferences is missing or malformed", async () => {
    const result = await fetchGitHubIssueContext({
      repo: TEST_REPO,
      issueNumber: 44,
      auth: TOKEN_AUTH,
      fetch: async () =>
        await Promise.resolve(
          Response.json({
            data: {
              repository: {
                issueOrPullRequest: {
                  __typename: "Issue",
                  number: 44,
                  url: "https://github.com/robertsamarji/hopper/issues/44",
                  title: "Malformed PR count",
                  state: "OPEN",
                  issueType: null,
                  subIssuesSummary: { total: 0 },
                  issueDependenciesSummary: { blockedBy: 0 },
                  closedByPullRequestsReferences: { totalCount: -1 },
                  labels: {
                    nodes: [],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                  body: "",
                  comments: {
                    nodes: [],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                  parent: null,
                },
              },
            },
          })
        ),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.reason).toBe("invalid-response");
    }
  });

  it("returns interrupted when signal aborts before parent fetch or between comment pages", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let preAbortedCalls = 0;

    const preAbortedResult = await fetchGitHubIssueContext({
      repo: TEST_REPO,
      issueNumber: 42,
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

    const beforeParentController = new AbortController();
    let parentFlowCalls = 0;

    const beforeParentResult = await fetchGitHubIssueContext({
      repo: TEST_REPO,
      issueNumber: 42,
      auth: TOKEN_AUTH,
      signal: beforeParentController.signal,
      fetch: async () => {
        parentFlowCalls += 1;

        const payload = {
          data: {
            repository: {
              issueOrPullRequest: {
                __typename: "Issue",
                number: 42,
                url: "https://github.com/robertsamarji/hopper/issues/42",
                title: "Child issue",
                state: "OPEN",
                issueType: null,
                subIssuesSummary: { total: 0 },
                issueDependenciesSummary: { blockedBy: 0 },
                closedByPullRequestsReferences: { totalCount: 0 },
                labels: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                body: "Body",
                comments: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                parent: { number: 10 },
              },
            },
          },
        };

        beforeParentController.abort();

        return await Promise.resolve(Response.json(payload, { status: 200 }));
      },
    });

    expect(parentFlowCalls).toBe(1);
    expect(beforeParentResult.ok).toBe(false);

    if (!beforeParentResult.ok) {
      expect(beforeParentResult.reason).toBe("interrupted");
    }

    const betweenCommentsController = new AbortController();
    let commentFlowCalls = 0;

    const betweenCommentsResult = await fetchGitHubIssueContext({
      repo: TEST_REPO,
      issueNumber: 42,
      auth: TOKEN_AUTH,
      signal: betweenCommentsController.signal,
      fetch: async () => {
        commentFlowCalls += 1;

        if (commentFlowCalls === 1) {
          return await Promise.resolve(
            Response.json(
              {
                data: {
                  repository: {
                    issueOrPullRequest: {
                      __typename: "Issue",
                      number: 42,
                      url: "https://github.com/robertsamarji/hopper/issues/42",
                      title: "Many comments",
                      state: "OPEN",
                      issueType: null,
                      subIssuesSummary: { total: 0 },
                      issueDependenciesSummary: { blockedBy: 0 },
                      closedByPullRequestsReferences: { totalCount: 0 },
                      labels: {
                        nodes: [],
                        pageInfo: { hasNextPage: false, endCursor: null },
                      },
                      body: "Body",
                      comments: {
                        nodes: [
                          {
                            author: { login: "grace" },
                            createdAt: "2026-01-01T00:00:00Z",
                            body: "First",
                          },
                        ],
                        pageInfo: { hasNextPage: true, endCursor: "c1" },
                      },
                      parent: null,
                    },
                  },
                },
              },
              { status: 200 }
            )
          );
        }

        betweenCommentsController.abort();

        return await Promise.resolve(
          Response.json(
            {
              data: {
                repository: {
                  issue: {
                    comments: {
                      nodes: [
                        {
                          author: { login: "grace" },
                          createdAt: "2026-01-01T00:01:00Z",
                          body: "Second",
                        },
                      ],
                      pageInfo: { hasNextPage: true, endCursor: "c2" },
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

    expect(commentFlowCalls).toBe(2);
    expect(betweenCommentsResult.ok).toBe(false);

    if (!betweenCommentsResult.ok) {
      expect(betweenCommentsResult.reason).toBe("interrupted");
    }
  });

  it("throws a RangeError for non-positive or non-integer issue numbers", async () => {
    const errors = await Promise.all(
      [0, -5, 1.5, Number.NaN].map(async (invalidIssueNumber) => {
        try {
          await fetchGitHubIssueContext({
            repo: TEST_REPO,
            issueNumber: invalidIssueNumber,
            auth: TOKEN_AUTH,
            fetch: fetchMissingIssue,
          });
        } catch (error) {
          return error;
        }

        return null;
      })
    );

    for (const error of errors) {
      expect(error).toBeInstanceOf(RangeError);
    }
  });
});
