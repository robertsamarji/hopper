import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  checkGhAuthSession,
  classifyGitHubTokenKind,
  detectGhCli,
  detectGitHubOriginRepo,
  parseGitHubOriginUrl,
  validateGitHubToken,
} from "./github-validation.ts";
import type {
  GhProcessResult,
  GhProcessRunner,
  GitHubFetch,
} from "./github-validation.ts";

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hopper-gh-val-test-"));
  tempDirs.push(dir);

  return dir;
};

type JsonPayload = Record<string, string | number | boolean | null>;

const jsonResponse = (
  body: JsonPayload,
  init: { status?: number; headers?: Record<string, string> } = {}
): Response =>
  Response.json(body, {
    status: init.status ?? 200,
    headers: init.headers,
  });

const publicScopeFetch: GitHubFetch = async () =>
  await Promise.resolve(
    jsonResponse(
      { login: "octocat" },
      { headers: { "x-oauth-scopes": "public_repo, gist" } }
    )
  );

const missingScopeFetch: GitHubFetch = async () =>
  await Promise.resolve(
    jsonResponse(
      { login: "octocat" },
      { headers: { "x-oauth-scopes": "read:user, gist" } }
    )
  );

const probe403Fetch: GitHubFetch = async (input) => {
  if (input === "https://api.github.com/user") {
    return await Promise.resolve(jsonResponse({ login: "grace" }));
  }

  if (input === "https://api.github.com/repos/grace/hopper") {
    return await Promise.resolve(jsonResponse({ id: 1 }));
  }

  return await Promise.resolve(
    jsonResponse(
      { message: "Resource not accessible by personal access token" },
      { status: 403 }
    )
  );
};

const unauthenticatedRunner: GhProcessRunner =
  async (): Promise<GhProcessResult> =>
    await Promise.resolve({
      exitCode: 0,
      stdout: JSON.stringify({
        hosts: {
          "github.com": [
            { active: true, state: "error", login: "expired-user" },
          ],
        },
      }),
      stderr: "",
    });

const missingBinaryRunner: GhProcessRunner =
  async (): Promise<GhProcessResult> => {
    const error = Object.assign(new Error("spawn gh ENOENT"), {
      code: "ENOENT",
    });

    return await Promise.reject(error);
  };

const malformedJsonRunner: GhProcessRunner =
  async (): Promise<GhProcessResult> =>
    await Promise.resolve({
      exitCode: 1,
      stdout: "not-json",
      stderr: "unexpected internal error",
    });

const fallbackCliErrorRunner: GhProcessRunner = async (
  args
): Promise<GhProcessResult> => {
  if (args.includes("--json")) {
    return await Promise.resolve({
      exitCode: 1,
      stdout: "",
      stderr: "unknown flag: --json",
    });
  }

  return await Promise.resolve({
    exitCode: 1,
    stdout: "",
    stderr: "unknown flag: --active",
  });
};

afterEach(async () => {
  const dirsToRemove = tempDirs.splice(0);
  await Promise.all(
    dirsToRemove.map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    })
  );
});

describe("classifyGitHubTokenKind & parseGitHubOriginUrl", () => {
  it("classifies GitHub token prefixes", () => {
    expect(classifyGitHubTokenKind("ghp_abc")).toBe("classic-pat");
    expect(classifyGitHubTokenKind("github_pat_abc")).toBe("fine-grained-pat");
    expect(classifyGitHubTokenKind("gho_abc")).toBe("oauth");
    expect(classifyGitHubTokenKind("custom_token")).toBe("other");
  });

  it("parses HTTPS and SSH github.com origin URLs and rejects non-github hosts", () => {
    expect(
      parseGitHubOriginUrl("https://github.com/octocat/hopper.git")
    ).toEqual({
      owner: "octocat",
      repo: "hopper",
    });
    expect(parseGitHubOriginUrl("https://github.com/octocat/hopper")).toEqual({
      owner: "octocat",
      repo: "hopper",
    });
    expect(parseGitHubOriginUrl("git@github.com:octocat/hopper.git")).toEqual({
      owner: "octocat",
      repo: "hopper",
    });
    expect(
      parseGitHubOriginUrl("ssh://git@github.com/octocat/hopper.git")
    ).toEqual({
      owner: "octocat",
      repo: "hopper",
    });
    expect(
      parseGitHubOriginUrl("https://gitlab.com/octocat/hopper.git")
    ).toBeNull();
    expect(
      parseGitHubOriginUrl("https://github.example.com/octocat/hopper.git")
    ).toBeNull();
  });

  it("detects github.com origin from both standard .git dirs and worktree .git files", async () => {
    const dir = await makeTempDir();
    const repoDir = path.join(dir, "repo");
    const nested = path.join(repoDir, "src");
    await mkdir(path.join(repoDir, ".git"), { recursive: true });
    await mkdir(nested, { recursive: true });
    await writeFile(
      path.join(repoDir, ".git", "config"),
      '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = git@github.com:grace/hopper.git\n'
    );

    expect(await detectGitHubOriginRepo(nested)).toEqual({
      owner: "grace",
      repo: "hopper",
    });

    const worktreeDir = path.join(dir, "worktree");
    const worktreeGitDir = path.join(repoDir, ".git", "worktrees", "wt1");
    await mkdir(worktreeDir, { recursive: true });
    await mkdir(worktreeGitDir, { recursive: true });
    await writeFile(path.join(worktreeGitDir, "commondir"), "../..\n");
    await writeFile(
      path.join(worktreeDir, ".git"),
      `gitdir: ${worktreeGitDir}\n`
    );

    expect(await detectGitHubOriginRepo(worktreeDir)).toEqual({
      owner: "grace",
      repo: "hopper",
    });
  });
});

describe("validateGitHubToken", () => {
  it("rejects empty or whitespace-only tokens without making network calls", async () => {
    let called = false;

    const mockFetch: GitHubFetch = async () => {
      called = true;

      return await Promise.resolve(jsonResponse({}));
    };

    const result = await validateGitHubToken("   ", { fetch: mockFetch });
    expect(called).toBe(false);
    expect(result.status).toBe("invalid");

    if (result.status === "invalid") {
      expect(result.reason).toBe("unauthorized");
      expect(result.httpStatus).toBeNull();
      expect(result.message.length).toBeGreaterThan(0);
    }
  });

  it("validates classic PAT with repo scope and sends required headers", async () => {
    const token = "ghp_classicValidToken123456";

    let capturedUrl = "";
    let capturedHeaders = new Headers();

    const mockFetch: GitHubFetch = async (input, init) => {
      capturedUrl = input;
      capturedHeaders = new Headers(init?.headers);

      return await Promise.resolve(
        jsonResponse(
          { login: "octocat" },
          {
            headers: {
              "x-oauth-scopes": "repo, read:org",
            },
          }
        )
      );
    };

    const result = await validateGitHubToken(token, { fetch: mockFetch });

    expect(capturedUrl).toBe("https://api.github.com/user");
    expect(capturedHeaders.get("authorization")).toBe(`Bearer ${token}`);
    expect(capturedHeaders.get("accept")).toBe("application/vnd.github+json");
    expect(capturedHeaders.get("x-github-api-version")).toBe("2022-11-28");
    expect(capturedHeaders.get("user-agent")).toBe("hopper-cli");
    expect(result).toEqual({
      status: "valid",
      login: "octocat",
      tokenKind: "classic-pat",
      scopes: ["repo", "read:org"],
      expiresAt: null,
      warnings: [],
      repoProbe: { status: "skipped" },
    });
  });

  it("accepts public_repo with warning and rejects classic PAT lacking repo/public_repo", async () => {
    const publicResult = await validateGitHubToken("ghp_publicOnly123", {
      fetch: publicScopeFetch,
    });

    expect(publicResult).toEqual({
      status: "valid",
      login: "octocat",
      tokenKind: "classic-pat",
      scopes: ["public_repo", "gist"],
      expiresAt: null,
      warnings: [
        "Token only has 'public_repo' scope — private repositories will fail.",
      ],
      repoProbe: { status: "skipped" },
    });

    const missingResult = await validateGitHubToken("ghp_noRepoScope123", {
      fetch: missingScopeFetch,
    });

    expect(missingResult.status).toBe("invalid");

    if (missingResult.status === "invalid") {
      expect(missingResult.reason).toBe("missing-scopes");
      expect(missingResult.message).toContain("repo");
      expect(missingResult.message).not.toContain("ghp_noRepoScope123");
    }
  });

  it("runs read-only repo and issues probes for fine-grained PATs inside a github.com repo and warns on 403/404 and 7-day expiry", async () => {
    const token = "github_pat_fineGrainedSecret999";
    const dir = await makeTempDir();
    await mkdir(path.join(dir, ".git"), { recursive: true });
    await writeFile(
      path.join(dir, ".git", "config"),
      '[remote "origin"]\n\turl = https://github.com/grace/hopper.git\n'
    );

    const requestedUrls: string[] = [];

    const okFetch: GitHubFetch = async (input) => {
      requestedUrls.push(input);

      if (input === "https://api.github.com/user") {
        return await Promise.resolve(
          jsonResponse(
            { login: "grace" },
            {
              headers: {
                "github-authentication-token-expiration":
                  "2026-12-25 12:00:00 UTC",
              },
            }
          )
        );
      }

      return await Promise.resolve(jsonResponse({}));
    };

    const okResult = await validateGitHubToken(token, {
      fetch: okFetch,
      repoProbe: { mode: "auto", cwd: dir },
      now: new Date("2026-12-21T12:00:00Z"),
    });

    expect(requestedUrls).toEqual([
      "https://api.github.com/user",
      "https://api.github.com/repos/grace/hopper",
      "https://api.github.com/repos/grace/hopper/issues?per_page=1",
    ]);
    expect(okResult.status).toBe("valid");

    if (okResult.status === "valid") {
      expect(okResult.login).toBe("grace");
      expect(okResult.tokenKind).toBe("fine-grained-pat");
      expect(okResult.scopes).toBeNull();
      expect(okResult.expiresAt).toBe("2026-12-25 12:00:00 UTC");
      expect(okResult.warnings).toHaveLength(1);
      expect(okResult.warnings[0]).toContain("2026-12-25 12:00:00 UTC");
      expect(okResult.repoProbe).toEqual({
        status: "ok",
        owner: "grace",
        repo: "hopper",
      });
    }

    const warnResult = await validateGitHubToken(token, {
      fetch: probe403Fetch,
      repoProbe: { mode: "auto", cwd: dir },
    });

    expect(warnResult.status).toBe("valid");

    if (warnResult.status === "valid") {
      expect(warnResult.repoProbe.status).toBe("warning");

      if (warnResult.repoProbe.status === "warning") {
        expect(warnResult.repoProbe.owner).toBe("grace");
        expect(warnResult.repoProbe.repo).toBe("hopper");
        expect(warnResult.repoProbe.reason).toContain("403");
      }

      expect(warnResult.warnings.length).toBeGreaterThan(0);
      expect(JSON.stringify(warnResult)).not.toContain(token);
    }
  });

  it("maps 401, 403/429 rate-limited, other HTTP errors, and network failures while redacting tokens", async () => {
    const secretToken = "ghp_superSecretDoNotLeak777";

    const unauth = await validateGitHubToken(secretToken, {
      fetch: async () =>
        await Promise.resolve(
          jsonResponse(
            { message: `Bad credentials for ${secretToken}` },
            { status: 401 }
          )
        ),
    });

    expect(unauth.status).toBe("invalid");

    if (unauth.status === "invalid") {
      expect(unauth.reason).toBe("unauthorized");
      expect(unauth.httpStatus).toBe(401);
      expect(unauth.message).not.toContain(secretToken);
    }

    const rateLimited403 = await validateGitHubToken(secretToken, {
      fetch: async () =>
        await Promise.resolve(
          jsonResponse(
            { message: "API rate limit exceeded" },
            { status: 403, headers: { "x-ratelimit-remaining": "0" } }
          )
        ),
    });

    expect(rateLimited403.status).toBe("invalid");

    if (rateLimited403.status === "invalid") {
      expect(rateLimited403.reason).toBe("rate-limited");
      expect(rateLimited403.httpStatus).toBe(403);
    }

    const rateLimited429 = await validateGitHubToken(secretToken, {
      fetch: async () =>
        await Promise.resolve(
          jsonResponse({ message: "Too many requests" }, { status: 429 })
        ),
    });

    expect(rateLimited429.status).toBe("invalid");

    if (rateLimited429.status === "invalid") {
      expect(rateLimited429.reason).toBe("rate-limited");
      expect(rateLimited429.httpStatus).toBe(429);
    }

    const forbidden403 = await validateGitHubToken(secretToken, {
      fetch: async () =>
        await Promise.resolve(
          jsonResponse({ message: "Forbidden" }, { status: 403 })
        ),
    });

    expect(forbidden403.status).toBe("invalid");

    if (forbidden403.status === "invalid") {
      expect(forbidden403.reason).toBe("api-error");
      expect(forbidden403.httpStatus).toBe(403);
    }

    const serverError500 = await validateGitHubToken(secretToken, {
      fetch: async () =>
        await Promise.resolve(
          jsonResponse({ message: "Internal Server Error" }, { status: 500 })
        ),
    });

    expect(serverError500.status).toBe("invalid");

    if (serverError500.status === "invalid") {
      expect(serverError500.reason).toBe("api-error");
      expect(serverError500.httpStatus).toBe(500);
    }

    const networkErr = await validateGitHubToken(secretToken, {
      fetch: async () =>
        await Promise.reject(
          new Error(`Request failed with bearer ${secretToken}`)
        ),
    });

    expect(networkErr.status).toBe("invalid");

    if (networkErr.status === "invalid") {
      expect(networkErr.reason).toBe("network");
      expect(networkErr.httpStatus).toBeNull();
      expect(networkErr.message).not.toContain(secretToken);
    }
  });
});

describe("checkGhAuthSession", () => {
  it("runs gh auth status --json with GH_TOKEN and GITHUB_TOKEN stripped and timeout >= 15s", async () => {
    const calls: {
      args: string[];
      env: NodeJS.ProcessEnv;
      timeoutMs: number;
    }[] = [];

    const runner: GhProcessRunner = async (
      args,
      options
    ): Promise<GhProcessResult> => {
      calls.push({ args, env: options.env, timeoutMs: options.timeoutMs });

      return await Promise.resolve({
        exitCode: 0,
        stdout: JSON.stringify({
          hosts: {
            "github.com": [
              {
                active: true,
                state: "success",
                login: "octocat",
                scopes: "gist, read:org, repo",
              },
            ],
          },
        }),
        stderr: "",
      });
    };

    const result = await checkGhAuthSession({
      env: {
        PATH: "/usr/bin",
        GH_TOKEN: "ghp_shouldBeStripped1",
        GITHUB_TOKEN: "ghp_shouldBeStripped2",
      },
      runProcess: runner,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual([
      "gh",
      "auth",
      "status",
      "--active",
      "--hostname",
      "github.com",
      "--json",
      "hosts",
    ]);
    expect(calls[0]?.env.GH_TOKEN).toBeUndefined();
    expect(calls[0]?.env.GITHUB_TOKEN).toBeUndefined();
    expect(calls[0]?.env.GH_NO_UPDATE_NOTIFIER).toBe("1");
    expect(calls[0]?.env.GH_PROMPT_DISABLED).toBe("1");
    expect(calls[0]?.timeoutMs).toBeGreaterThanOrEqual(15_000);

    expect(result).toEqual({
      status: "authenticated",
      login: "octocat",
      scopes: "gist, read:org, repo",
    });
  });

  it("returns unauthenticated when no active success entry exists for github.com", async () => {
    expect(
      await checkGhAuthSession({ runProcess: unauthenticatedRunner })
    ).toEqual({
      status: "unauthenticated",
    });
  });

  it("falls back to non---json gh auth status on gh < 2.81.0", async () => {
    const calls: string[][] = [];

    const runner: GhProcessRunner = async (args): Promise<GhProcessResult> => {
      calls.push(args);

      if (args.includes("--json")) {
        return await Promise.resolve({
          exitCode: 1,
          stdout: "",
          stderr: "unknown flag: --json",
        });
      }

      return await Promise.resolve({
        exitCode: 0,
        stdout: [
          "github.com",
          "  ✓ Logged in to github.com account grace (keyring)",
          "  - Active account: true",
          "  - Token scopes: 'gist', 'read:org', 'repo'",
        ].join("\n"),
        stderr: "",
      });
    };

    const result = await checkGhAuthSession({ runProcess: runner });

    expect(calls).toEqual([
      [
        "gh",
        "auth",
        "status",
        "--active",
        "--hostname",
        "github.com",
        "--json",
        "hosts",
      ],
      ["gh", "auth", "status", "--active", "--hostname", "github.com"],
    ]);
    expect(result).toEqual({
      status: "authenticated",
      login: "grace",
      scopes: "'gist', 'read:org', 'repo'",
    });
  });

  it("returns unavailable with missing-binary when gh is not installed", async () => {
    const result = await checkGhAuthSession({
      runProcess: missingBinaryRunner,
    });

    expect(result.status).toBe("unavailable");

    if (result.status === "unavailable") {
      expect(result.reason).toBe("missing-binary");
      expect(result.message.length).toBeGreaterThan(0);
    }
  });

  it("returns unavailable with reason 'error' on invalid JSON or non-auth fallback CLI failures", async () => {
    const malformedResult = await checkGhAuthSession({
      runProcess: malformedJsonRunner,
    });

    expect(malformedResult.status).toBe("unavailable");

    if (malformedResult.status === "unavailable") {
      expect(malformedResult.reason).toBe("error");
      expect(malformedResult.message).toContain("unexpected internal error");
    }

    const fallbackErrorResult = await checkGhAuthSession({
      runProcess: fallbackCliErrorRunner,
    });

    expect(fallbackErrorResult.status).toBe("unavailable");

    if (fallbackErrorResult.status === "unavailable") {
      expect(fallbackErrorResult.reason).toBe("error");
      expect(fallbackErrorResult.message).toContain("unknown flag: --active");
    }
  });
});

describe("detectGhCli", () => {
  it("reports installed with resolved binary path when gh is on PATH", () => {
    const result = detectGhCli({
      which: (cmd) => (cmd === "gh" ? "/opt/homebrew/bin/gh" : null),
      platform: "darwin",
    });

    expect(result).toEqual({
      status: "installed",
      path: "/opt/homebrew/bin/gh",
    });
  });

  it("returns macOS install instructions when gh is missing on darwin", () => {
    const result = detectGhCli({
      which: () => null,
      platform: "darwin",
    });

    expect(result.status).toBe("missing");

    if (result.status === "missing") {
      expect(result.installHint).toContain("brew install gh");
      expect(result.installHint).toContain("https://cli.github.com");
    }
  });

  it("returns Linux install instructions when gh is missing on linux", () => {
    const result = detectGhCli({
      which: () => null,
      platform: "linux",
    });

    expect(result.status).toBe("missing");

    if (result.status === "missing") {
      expect(result.installHint).toContain(
        "https://github.com/cli/cli/blob/trunk/docs/install_linux.md"
      );
    }
  });

  it("returns generic install instructions when gh is missing on other platforms", () => {
    const result = detectGhCli({
      which: () => null,
      platform: "win32",
    });

    expect(result).toEqual({
      status: "missing",
      installHint: "Install instructions: https://cli.github.com",
    });
  });
});
