import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { CredentialsStoreError, saveGitHubToken } from "./credentials-store.ts";
import {
  buildGitHubChildEnv,
  redactSensitiveTokens,
  resolveGitHubAuth,
} from "./github-auth.ts";

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hopper-gh-auth-test-"));
  tempDirs.push(dir);

  return dir;
};

const expectRejection = async (promise: Promise<unknown>): Promise<Error> => {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }

  throw new Error("Expected promise to reject");
};

afterEach(async () => {
  const dirsToRemove = tempDirs.splice(0);
  await Promise.all(
    dirsToRemove.map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    })
  );
});

describe("resolveGitHubAuth", () => {
  it("resolves all 6 precedence tiers in strict order and treats empty/whitespace values as unset", async () => {
    const dir = await makeTempDir();
    const repoDir = path.join(dir, "repo");
    const xdgDir = path.join(dir, "xdg");

    await mkdir(path.join(repoDir, ".git"), { recursive: true });
    await writeFile(
      path.join(repoDir, ".env"),
      "HOPPER_GH_TOKEN=ghp_dotenvToken\nGH_TOKEN=ghp_ignoredDotenvGh\n"
    );
    await saveGitHubToken("ghp_storeToken", {
      env: { XDG_DATA_HOME: xdgDir },
    });

    const baseEnv = {
      XDG_DATA_HOME: xdgDir,
      HOPPER_GH_TOKEN: "  ghp_hopperEnvToken  ",
      GH_TOKEN: "ghp_ghTokenEnv",
      GITHUB_TOKEN: "ghp_githubTokenEnv",
    };

    expect(await resolveGitHubAuth({ env: baseEnv, cwd: repoDir })).toEqual({
      kind: "token",
      token: "ghp_hopperEnvToken",
      source: "hopper-env",
    });

    expect(
      await resolveGitHubAuth({
        env: { ...baseEnv, HOPPER_GH_TOKEN: "   " },
        cwd: repoDir,
      })
    ).toEqual({
      kind: "token",
      token: "ghp_dotenvToken",
      source: "project-dotenv",
    });

    await writeFile(path.join(repoDir, ".env"), 'HOPPER_GH_TOKEN="  "\n');
    expect(
      await resolveGitHubAuth({
        env: { ...baseEnv, HOPPER_GH_TOKEN: "" },
        cwd: repoDir,
      })
    ).toEqual({
      kind: "token",
      token: "ghp_storeToken",
      source: "credentials-store",
    });

    const emptyXdg = path.join(dir, "empty-xdg");
    expect(
      await resolveGitHubAuth({
        env: {
          XDG_DATA_HOME: emptyXdg,
          GH_TOKEN: "  ghp_ghTokenEnv  ",
          GITHUB_TOKEN: "ghp_githubTokenEnv",
        },
        cwd: repoDir,
      })
    ).toEqual({
      kind: "token",
      token: "ghp_ghTokenEnv",
      source: "gh-token-env",
    });

    expect(
      await resolveGitHubAuth({
        env: {
          XDG_DATA_HOME: emptyXdg,
          GH_TOKEN: "   ",
          GITHUB_TOKEN: " ghp_githubTokenEnv ",
        },
        cwd: repoDir,
      })
    ).toEqual({
      kind: "token",
      token: "ghp_githubTokenEnv",
      source: "github-token-env",
    });

    expect(
      await resolveGitHubAuth({
        env: {
          XDG_DATA_HOME: emptyXdg,
          GH_TOKEN: "",
          GITHUB_TOKEN: "   ",
        },
        cwd: repoDir,
      })
    ).toEqual({
      kind: "gh-cli",
    });
  });

  it("hard-fails instead of falling back to GH_TOKEN or gh-cli when Credentials Store is corrupted", async () => {
    const dir = await makeTempDir();
    const xdgDir = path.join(dir, "xdg");
    const storePath = path.join(xdgDir, "hopper", "credentials.json");
    await mkdir(path.dirname(storePath), { recursive: true });
    await writeFile(storePath, "{ corrupted", { mode: 0o600 });

    const error = await expectRejection(
      resolveGitHubAuth({
        env: {
          XDG_DATA_HOME: xdgDir,
          GH_TOKEN: "ghp_shouldNotFallback",
        },
        cwd: dir,
      })
    );

    expect(error).toBeInstanceOf(CredentialsStoreError);
  });
});

describe("buildGitHubChildEnv", () => {
  it("injects GH_TOKEN only when resolved auth is kind 'token'", () => {
    const baseEnv = {
      PATH: "/usr/bin",
      GITHUB_TOKEN: "ghp_oldGithubToken",
    };

    const withToken = buildGitHubChildEnv(
      {
        kind: "token",
        token: "ghp_resolvedToken",
        source: "credentials-store",
      },
      baseEnv
    );

    expect(withToken.GH_TOKEN).toBe("ghp_resolvedToken");
    expect(withToken.PATH).toBe("/usr/bin");
    expect(baseEnv).not.toHaveProperty("GH_TOKEN");

    const withGhCli = buildGitHubChildEnv({ kind: "gh-cli" }, baseEnv);
    expect(withGhCli.GH_TOKEN).toBeUndefined();
    expect(withGhCli.PATH).toBe("/usr/bin");
  });
});

describe("redactSensitiveTokens", () => {
  it("redacts explicit token values and GitHub token patterns", () => {
    const raw =
      "Failed for ghp_abc123XYZ789 and github_pat_11AAA_bbbCCC and custom-secret-token";

    const redacted = redactSensitiveTokens(raw, "custom-secret-token");

    expect(redacted).not.toContain("ghp_abc123XYZ789");
    expect(redacted).not.toContain("github_pat_11AAA_bbbCCC");
    expect(redacted).not.toContain("custom-secret-token");
    expect(redacted).toContain("[REDACTED]");
  });
});
