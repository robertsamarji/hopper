import { afterEach, describe, expect, it } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createAgyReadiness, parseAgyModelsOutput } from "./agy-readiness.ts";
import type { AgyAuthStatus, AgyReadiness } from "./agy-readiness.ts";
import {
  readCredentialsStore,
  saveGitHubToken,
  writeCredentialsStore,
} from "./credentials-store.ts";
import type { GhProcessRunner, GitHubFetch } from "./github-validation.ts";
import { HopperConfigSchema } from "./hopper-config-schema.ts";
import { executeSetup, parseSetupMode } from "./setup.ts";
import type { SetupPrompt } from "./setup.ts";
import { createFakeAgyReadiness } from "./testing/fake-agy-readiness.ts";

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hopper-setup-test-"));
  tempDirs.push(dir);

  return dir;
};

const makeTempGitRepo = async (): Promise<string> => {
  const dir = await makeTempDir();
  await mkdir(path.join(dir, ".git"));

  return dir;
};

const AGY_MODELS_TWO_ENTRIES = [
  "gemini-3-pro\tGemini 3 Pro",
  "gemini-3-flash\tGemini 3 Flash",
].join("\n");

const parseFixtureModels = (stdout: string) => {
  const parsed = parseAgyModelsOutput(stdout);

  if (!parsed.ok) {
    throw new Error(`Invalid test models fixture: ${parsed.reason}`);
  }

  return {
    ok: true as const,
    models: parsed.models,
    slugs: parsed.slugs,
  };
};

const createReadyAgyReadiness = (options?: {
  auth?: AgyAuthStatus;
  modelsStdout?: string;
  modelsFailureMessage?: string;
}) =>
  createFakeAgyReadiness({
    detectCli: { status: "installed", path: "/usr/local/bin/agy" },
    checkAuth: options?.auth ?? {
      status: "authenticated",
      detail: "Signed in as grace@example.com (Google OAuth).",
    },
    fetchModels:
      options?.modelsFailureMessage === undefined
        ? parseFixtureModels(options?.modelsStdout ?? AGY_MODELS_TWO_ENTRIES)
        : {
            ok: false,
            interrupted: false,
            failure: {
              kind: "models-error",
              message: options.modelsFailureMessage,
            },
          },
  });

const runInteractiveStep4Setup = async (options: {
  cwd: string;
  credentialsFilePath: string;
  prompt: SetupPrompt;
  agyReadiness?: AgyReadiness;
}) => {
  const out = createOutputCapture();
  const agy = createReadyAgyReadiness();

  const result = await executeSetup(
    {},
    {
      cwd: options.cwd,
      env: {},
      credentialsFilePath: options.credentialsFilePath,
      stdinIsTTY: true,
      which: (cmd) => `/usr/local/bin/${cmd}`,
      runGhProcess: createGhAuthRunner("grace", true),
      agyReadiness: options.agyReadiness ?? agy.readiness,
      prompt: options.prompt,
      stdout: out.stdout,
      stderr: out.stderr,
    }
  );

  return { result, out, agy };
};

const fileExists = async (filePath: string): Promise<boolean> => {
  try {
    await stat(filePath);

    return true;
  } catch {
    return false;
  }
};

const createOutputCapture = () => {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];

  return {
    stdoutLines,
    stderrLines,
    stdout: (line: string) => {
      stdoutLines.push(line);
    },
    stderr: (line: string) => {
      stderrLines.push(line);
    },
    allText: () => [...stdoutLines, ...stderrLines].join("\n"),
  };
};

const createValidGitHubFetch =
  (login = "octocat", scopes = "repo"): GitHubFetch =>
  async (input) => {
    if (input === "https://api.github.com/user") {
      return await Promise.resolve(
        Response.json(
          { login },
          {
            status: 200,
            headers: { "x-oauth-scopes": scopes },
          }
        )
      );
    }

    return await Promise.resolve(new Response("Not Found", { status: 404 }));
  };

const createAgyAuthReadiness = (auth: AgyAuthStatus): AgyReadiness =>
  createFakeAgyReadiness({
    detectCli: { status: "installed", path: "/usr/local/bin/agy" },
    checkAuth: auth,
  }).readiness;

const createGhAuthRunner =
  (login: string | null, authenticated = true): GhProcessRunner =>
  async () => {
    if (!authenticated) {
      return await Promise.resolve({
        exitCode: 1,
        stdout: "",
        stderr: "You are not logged into any GitHub hosts.",
      });
    }

    return await Promise.resolve({
      exitCode: 0,
      stdout: JSON.stringify({
        hosts: {
          "github.com": [
            {
              active: true,
              state: "success",
              login: login ?? "octocat",
              scopes: "repo",
            },
          ],
        },
      }),
      stderr: "",
    });
  };

const createMockPrompt = (responses: {
  confirm?: (boolean | Error)[];
  select?: (string | Error)[];
  password?: (string | Error)[];
}) => {
  const confirmQueue = [...(responses.confirm ?? [])];
  const selectQueue = [...(responses.select ?? [])];
  const passwordQueue = [...(responses.password ?? [])];
  const confirmCalls: { message: string; default?: boolean }[] = [];
  const selectOptionsSeen: { message: string; labels: string[] }[] = [];

  const prompt: SetupPrompt = {
    confirm: async (message, options) => {
      confirmCalls.push({ message, default: options?.default });
      const next = confirmQueue.shift();

      if (next === undefined) {
        throw new Error("Unexpected prompt.confirm call");
      }

      if (next instanceof Error) {
        throw next;
      }

      return await Promise.resolve(next);
    },
    select: async <T = string>(
      message: string,
      options: { options: { label: string; value: T }[] }
    ): Promise<T> => {
      selectOptionsSeen.push({
        message,
        labels: options.options.map((opt) => opt.label),
      });

      const nextValue = selectQueue.shift();

      if (nextValue === undefined) {
        throw new Error("Unexpected prompt.select call");
      }

      if (nextValue instanceof Error) {
        throw nextValue;
      }

      const matched = options.options.find(
        (opt) => String(opt.value) === nextValue
      );

      if (matched === undefined) {
        throw new Error(`Mock select value "${nextValue}" not in options`);
      }

      return await Promise.resolve(matched.value);
    },
    password: async () => {
      const next = passwordQueue.shift();

      if (next === undefined) {
        throw new Error("Unexpected prompt.password call");
      }

      if (next instanceof Error) {
        throw next;
      }

      return await Promise.resolve(next);
    },
  };

  return { prompt, confirmCalls, selectOptionsSeen };
};

afterEach(async () => {
  const dirsToRemove = tempDirs.splice(0);
  await Promise.all(
    dirsToRemove.map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    })
  );
});

describe("parseSetupMode", () => {
  it("defaults to interactive mode with noBrowser=false", () => {
    expect(parseSetupMode({})).toEqual({
      ok: true,
      mode: { kind: "interactive", noBrowser: false },
    });
  });

  it("parses interactive mode with --no-browser", () => {
    expect(parseSetupMode({ noBrowser: true })).toEqual({
      ok: true,
      mode: { kind: "interactive", noBrowser: true },
    });
  });

  it("parses each single non-interactive mode", () => {
    expect(parseSetupMode({ status: true })).toEqual({
      ok: true,
      mode: { kind: "status" },
    });
    expect(parseSetupMode({ reset: true })).toEqual({
      ok: true,
      mode: { kind: "reset" },
    });
    expect(parseSetupMode({ githubTokenStdin: true })).toEqual({
      ok: true,
      mode: { kind: "github-token-stdin" },
    });
  });

  it("rejects mutually exclusive mode flags", () => {
    expect(parseSetupMode({ status: true, reset: true }).ok).toBe(false);
    expect(parseSetupMode({ status: true, githubTokenStdin: true }).ok).toBe(
      false
    );
    expect(parseSetupMode({ reset: true, githubTokenStdin: true }).ok).toBe(
      false
    );
  });

  it("rejects --no-browser combined with non-interactive modes", () => {
    expect(parseSetupMode({ status: true, noBrowser: true }).ok).toBe(false);
    expect(parseSetupMode({ reset: true, noBrowser: true }).ok).toBe(false);
    expect(parseSetupMode({ githubTokenStdin: true, noBrowser: true }).ok).toBe(
      false
    );
  });
});

describe("hopper setup --reset", () => {
  it("clears stored GitHub token and deletes credentials.json when empty", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    await saveGitHubToken("ghp_resetSecret123456", { filePath: credsPath });

    const out = createOutputCapture();
    let invokedProcess = false;
    const fakeAgy = createFakeAgyReadiness();

    const result = await executeSetup(
      { reset: true },
      {
        credentialsFilePath: credsPath,
        stdout: out.stdout,
        stderr: out.stderr,
        runGhProcess: async () => {
          invokedProcess = true;

          return await Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
        },
        agyReadiness: fakeAgy.readiness,
      }
    );

    expect(result.exitCode).toBe(0);
    expect(invokedProcess).toBe(false);
    expect(fakeAgy.calls).toEqual([]);
    expect(out.stdoutLines.join("\n")).toContain("Cleared stored GitHub token");
    expect(await fileExists(credsPath)).toBe(false);
  });

  it("preserves providers and unknown keys when clearing github", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    await writeCredentialsStore(
      {
        version: 1,
        github: { token: "ghp_preserveSecret123456" },
        providers: { openai: { apiKey: "sk-test" } },
      },
      { filePath: credsPath }
    );

    const out = createOutputCapture();

    const result = await executeSetup(
      { reset: true },
      {
        credentialsFilePath: credsPath,
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(0);
    const remaining = await readCredentialsStore({ filePath: credsPath });
    expect(remaining).toEqual({
      version: 1,
      providers: { openai: { apiKey: "sk-test" } },
    });
  });

  it("is idempotent and exits 0 when no stored token exists", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    const out = createOutputCapture();

    const result = await executeSetup(
      { reset: true },
      {
        credentialsFilePath: credsPath,
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(0);
    expect(out.stdoutLines.join("\n")).toContain(
      "No stored GitHub token to clear"
    );
  });

  it("refuses with exit 1 naming file path when credentials.json is malformed or unsupported version", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    await writeFile(credsPath, "{ invalid json", { mode: 0o600 });

    const out = createOutputCapture();

    const result = await executeSetup(
      { reset: true },
      {
        credentialsFilePath: credsPath,
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(1);
    expect(out.stderrLines.join("\n")).toContain(credsPath);
    expect(await readFile(credsPath, "utf-8")).toBe("{ invalid json");

    const unsupportedContent = JSON.stringify({
      version: 2,
      github: { token: "ghp_futureVersionToken123456" },
    });

    await writeFile(credsPath, unsupportedContent, { mode: 0o600 });

    const versionOut = createOutputCapture();

    const versionResult = await executeSetup(
      { reset: true },
      {
        credentialsFilePath: credsPath,
        stdout: versionOut.stdout,
        stderr: versionOut.stderr,
      }
    );

    expect(versionResult.exitCode).toBe(1);
    expect(versionOut.stderrLines.join("\n")).toContain(credsPath);
    expect(await readFile(credsPath, "utf-8")).toBe(unsupportedContent);
  });
});

describe("hopper setup --github-token-stdin", () => {
  it("rejects TTY stdin with usage hint", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    const out = createOutputCapture();

    const result = await executeSetup(
      { githubTokenStdin: true },
      {
        credentialsFilePath: credsPath,
        stdinIsTTY: true,
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(1);
    expect(out.stderrLines.join("\n")).toContain("--github-token-stdin");
  });

  it("reads, trims, validates, and atomically writes valid token while skipping gh/agy checks", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    const secretToken = "ghp_superSecretStdinToken987654321";
    const out = createOutputCapture();

    const result = await executeSetup(
      { githubTokenStdin: true },
      {
        credentialsFilePath: credsPath,
        cwd: dir,
        stdinIsTTY: false,
        readStdin: async () => await Promise.resolve(`  ${secretToken}\n`),
        which: () => null,
        fetch: createValidGitHubFetch("grace", "public_repo"),
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(0);
    expect(out.stdoutLines.join("\n")).toContain("@grace");
    expect(out.allText()).toContain("public_repo");
    expect(out.allText()).not.toContain(secretToken);
    expect(out.allText()).not.toContain("superSecretStdinToken");

    const saved = await readCredentialsStore({ filePath: credsPath });
    expect(saved?.github?.token).toBe(secretToken);
    const fileStats = await stat(credsPath);
    expect(fileStats.mode % 0o1000).toBe(0o600);
  });

  it("fails without writing on empty or invalid token and redacts token", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    const badToken = "ghp_invalidTokenLeakCheck123456";
    const out = createOutputCapture();

    const emptyResult = await executeSetup(
      { githubTokenStdin: true },
      {
        credentialsFilePath: credsPath,
        stdinIsTTY: false,
        readStdin: async () => await Promise.resolve("   \n"),
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(emptyResult.exitCode).toBe(1);

    const invalidResult = await executeSetup(
      { githubTokenStdin: true },
      {
        credentialsFilePath: credsPath,
        cwd: dir,
        stdinIsTTY: false,
        readStdin: async () => await Promise.resolve(badToken),
        fetch: async () =>
          await Promise.resolve(
            Response.json(
              { message: `Bad credentials for ${badToken}` },
              { status: 401 }
            )
          ),
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(invalidResult.exitCode).toBe(1);
    expect(out.allText()).not.toContain(badToken);
    expect(out.allText()).not.toContain("invalidTokenLeakCheck");
    expect(await fileExists(credsPath)).toBe(false);
  });
});

describe("hopper setup --status", () => {
  it("prints 4-section report and exits 0 when all checks pass (even with warnings)", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    const secretToken = "ghp_statusSecretToken1234567890";
    await saveGitHubToken(secretToken, { filePath: credsPath });
    await chmod(credsPath, 0o644);

    const out = createOutputCapture();

    const result = await executeSetup(
      { status: true },
      {
        cwd: dir,
        env: {},
        credentialsFilePath: credsPath,
        which: (cmd) => `/usr/local/bin/${cmd}`,
        fetch: createValidGitHubFetch("grace", "public_repo"),
        agyReadiness: createAgyAuthReadiness({
          status: "authenticated",
          detail: "Signed in as grace@example.com (Google OAuth).",
        }),
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(0);
    const text = out.allText();
    expect(text).toContain("gh CLI");
    expect(text).toContain("agy CLI");
    expect(text).toContain("GitHub auth");
    expect(text).toContain("Antigravity auth");
    expect(text).toContain("credentials-store");
    expect(text).toContain("@grace");
    expect(text).toContain("public_repo");
    expect(text).toContain("chmod 600");
    expect(text).toContain("grace@example.com");
    expect(text).not.toContain(secretToken);
  });

  it("reports shadowing notice when HOPPER_GH_TOKEN shadows stored credentials", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    const envToken = "ghp_envShadowToken999999";
    const storedToken = "ghp_storedShadowedToken111111";
    await saveGitHubToken(storedToken, { filePath: credsPath });

    const out = createOutputCapture();

    const result = await executeSetup(
      { status: true },
      {
        cwd: dir,
        env: { HOPPER_GH_TOKEN: envToken },
        credentialsFilePath: credsPath,
        which: (cmd) => `/usr/local/bin/${cmd}`,
        fetch: createValidGitHubFetch("ci-bot", "repo"),
        agyReadiness: createAgyAuthReadiness({
          status: "authenticated",
          detail: "Signed in as bot@example.com",
        }),
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(0);
    const text = out.allText();
    expect(text).toContain("hopper-env");
    expect(text).toContain("shadow");
    expect(text).not.toContain(envToken);
    expect(text).not.toContain(storedToken);
  });

  it("exits 1 when agy is off-path or outdated, or gh is missing, or auth fails", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    const out = createOutputCapture();

    const result = await executeSetup(
      { status: true },
      {
        cwd: dir,
        env: {},
        homeDir: "/Users/grace",
        platform: "darwin",
        credentialsFilePath: credsPath,
        which: (cmd) => (cmd === "gh" ? "/opt/homebrew/bin/gh" : null),
        agyReadiness: createAgyReadiness({
          which: () => null,
          fileExists: async (candidate) =>
            await Promise.resolve(
              candidate === path.join("/Users/grace", ".local", "bin", "agy")
            ),
        }),
        runGhProcess: createGhAuthRunner("grace", true),
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(1);
    const text = out.allText();
    expect(text).toContain('export PATH="$HOME/.local/bin:$PATH"');
    expect(text).toContain("gh-cli");
    expect(text).toContain("@grace");
  });

  it("exits 1 and reports corruption when credentials.json is malformed", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    await writeFile(credsPath, "not-json", { mode: 0o600 });

    const out = createOutputCapture();

    const result = await executeSetup(
      { status: true },
      {
        cwd: dir,
        env: {},
        credentialsFilePath: credsPath,
        which: (cmd) => `/usr/local/bin/${cmd}`,
        agyReadiness: createAgyAuthReadiness({
          status: "authenticated",
          detail: "Signed in as grace@example.com",
        }),
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(1);
    expect(out.allText()).toContain(credsPath);
  });
});

describe("hopper setup (interactive)", () => {
  it("fails fast with exit 1 and guidance in non-TTY mode", async () => {
    const out = createOutputCapture();

    const result = await executeSetup(
      {},
      {
        stdinIsTTY: false,
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(1);
    const err = out.stderrLines.join("\n");
    expect(err).toContain("hopper setup --status");
    expect(err).toContain("HOPPER_GH_TOKEN");
  });

  it("uses existing gh auth session and auto-skips signed-in agy to exit 0", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    const out = createOutputCapture();

    const { prompt, selectOptionsSeen } = createMockPrompt({
      select: ["use-gh"],
    });

    const result = await executeSetup(
      {},
      {
        cwd: dir,
        env: {},
        credentialsFilePath: credsPath,
        stdinIsTTY: true,
        which: (cmd) => `/usr/local/bin/${cmd}`,
        runGhProcess: createGhAuthRunner("grace", true),
        agyReadiness: createAgyAuthReadiness({
          status: "authenticated",
          detail: "Signed in as grace@example.com (Google OAuth).",
        }),
        prompt,
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(0);
    expect(selectOptionsSeen[0]?.labels).toContain(
      "Use existing gh CLI session (@grace)"
    );
    expect(out.stdoutLines.join("\n")).toContain("Setup summary:");
    expect(out.stdoutLines.join("\n")).toContain("grace@example.com");
  });

  it("handles valid stored token with switch-to-gh label and shadowing/permission notices", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    const storedSecret = "ghp_validStoredTokenSecret123456";
    await saveGitHubToken(storedSecret, { filePath: credsPath });
    await chmod(credsPath, 0o644);

    const out = createOutputCapture();

    const { prompt, selectOptionsSeen } = createMockPrompt({
      select: ["clear"],
    });

    const result = await executeSetup(
      {},
      {
        cwd: dir,
        env: { HOPPER_GH_TOKEN: "ghp_shadowingEnvToken654321" },
        credentialsFilePath: credsPath,
        stdinIsTTY: true,
        which: (cmd) => `/usr/local/bin/${cmd}`,
        fetch: createValidGitHubFetch("grace", "repo"),
        runGhProcess: createGhAuthRunner("gh-grace", true),
        agyReadiness: createAgyAuthReadiness({
          status: "authenticated",
          detail: "Signed in as grace@example.com",
        }),
        prompt,
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(0);
    expect(selectOptionsSeen[0]?.labels).toContain(
      "Switch to gh auth (@gh-grace) and clear stored token"
    );
    expect(out.allText()).toContain("chmod 600");
    expect(out.allText()).toContain("shadows");
    expect(out.allText()).not.toContain(storedSecret);
    expect(await fileExists(credsPath)).toBe(false);
  });

  it("retries masked PAT entry on invalid token, redacts bad token, and saves valid replacement", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    const badToken = "ghp_badRetryToken999999";
    const goodToken = "ghp_goodRetryToken111111";

    const out = createOutputCapture();

    const { prompt } = createMockPrompt({
      select: ["pat", "retry"],
      password: [badToken, goodToken],
    });

    const fetchMock: GitHubFetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization") ?? "";

      if (auth.includes(badToken)) {
        return await Promise.resolve(
          Response.json(
            { message: `Invalid token ${badToken}` },
            { status: 401 }
          )
        );
      }

      return await Promise.resolve(
        Response.json(
          { login: "grace" },
          {
            status: 200,
            headers: { "x-oauth-scopes": "public_repo" },
          }
        )
      );
    };

    const result = await executeSetup(
      {},
      {
        cwd: dir,
        env: {},
        credentialsFilePath: credsPath,
        stdinIsTTY: true,
        which: (cmd) => `/usr/local/bin/${cmd}`,
        fetch: fetchMock,
        runGhProcess: createGhAuthRunner(null, false),
        agyReadiness: createAgyAuthReadiness({
          status: "authenticated",
          detail: "Signed in as grace@example.com",
        }),
        prompt,
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(0);
    expect(out.allText()).toContain("https://github.com/settings/tokens");
    expect(out.allText()).toContain("public_repo");
    expect(out.allText()).not.toContain(badToken);
    expect(out.allText()).not.toContain(goodToken);

    const saved = await readCredentialsStore({ filePath: credsPath });
    expect(saved?.github?.token).toBe(goodToken);
  });

  it("asks confirmation before resetting a corrupted Credentials Store", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    await writeFile(credsPath, "{ broken", { mode: 0o600 });

    const declineOut = createOutputCapture();
    const declinePrompt = createMockPrompt({ confirm: [false] });

    const declined = await executeSetup(
      {},
      {
        cwd: dir,
        env: {},
        credentialsFilePath: credsPath,
        stdinIsTTY: true,
        which: (cmd) => `/usr/local/bin/${cmd}`,
        agyReadiness: createAgyAuthReadiness({
          status: "authenticated",
          detail: "Signed in as grace@example.com",
        }),
        prompt: declinePrompt.prompt,
        stdout: declineOut.stdout,
        stderr: declineOut.stderr,
      }
    );

    expect(declined.exitCode).toBe(1);
    expect(declineOut.stderrLines.join("\n")).toContain(credsPath);
    expect(await readFile(credsPath, "utf-8")).toBe("{ broken");

    const confirmOut = createOutputCapture();

    const confirmPrompt = createMockPrompt({
      confirm: [true],
      select: ["use-gh"],
    });

    const confirmed = await executeSetup(
      {},
      {
        cwd: dir,
        env: {},
        credentialsFilePath: credsPath,
        stdinIsTTY: true,
        which: (cmd) => `/usr/local/bin/${cmd}`,
        runGhProcess: createGhAuthRunner("grace", true),
        agyReadiness: createAgyAuthReadiness({
          status: "authenticated",
          detail: "Signed in as grace@example.com",
        }),
        prompt: confirmPrompt.prompt,
        stdout: confirmOut.stdout,
        stderr: confirmOut.stderr,
      }
    );

    expect(confirmed.exitCode).toBe(0);
    expect(await fileExists(credsPath)).toBe(false);
  });

  it("spawns gh auth login stripping GH_TOKEN/GITHUB_TOKEN and re-verifies", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    const out = createOutputCapture();
    const { prompt } = createMockPrompt({ select: ["gh-login"] });

    let ghAuthenticated = false;
    const spawnedCalls: { args: string[]; env: NodeJS.ProcessEnv }[] = [];

    const result = await executeSetup(
      {},
      {
        cwd: dir,
        env: {
          PATH: "/usr/bin",
          GH_TOKEN: "ghp_ambientGhToken123",
          GITHUB_TOKEN: "ghp_ambientGithubToken456",
        },
        credentialsFilePath: credsPath,
        stdinIsTTY: true,
        which: (cmd) => `/usr/local/bin/${cmd}`,
        runGhProcess: async () =>
          await createGhAuthRunner("grace", ghAuthenticated)([], {
            env: {},
            timeoutMs: 1000,
          }),
        runInteractiveProcess: async (args, opts) => {
          spawnedCalls.push({ args, env: opts.env });
          ghAuthenticated = true;

          return await Promise.resolve(0);
        },
        agyReadiness: createAgyAuthReadiness({
          status: "authenticated",
          detail: "Signed in as grace@example.com",
        }),
        prompt,
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(0);
    expect(spawnedCalls).toHaveLength(1);
    expect(spawnedCalls[0]?.args).toEqual([
      "gh",
      "auth",
      "login",
      "--hostname",
      "github.com",
    ]);
    expect(spawnedCalls[0]?.env.GH_TOKEN).toBeUndefined();
    expect(spawnedCalls[0]?.env.GITHUB_TOKEN).toBeUndefined();
  });

  it("spawns agy login --no-browser when unauthenticated and re-checks status", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    const out = createOutputCapture();

    const { prompt } = createMockPrompt({
      select: ["use-gh"],
      confirm: [true],
    });

    let agySignedIn = false;
    const spawnedArgs: string[][] = [];

    const result = await executeSetup(
      { noBrowser: true },
      {
        cwd: dir,
        env: {},
        credentialsFilePath: credsPath,
        stdinIsTTY: true,
        which: (cmd) => `/usr/local/bin/${cmd}`,
        runGhProcess: createGhAuthRunner("grace", true),
        agyReadiness: createFakeAgyReadiness({
          detectCli: { status: "installed", path: "/usr/local/bin/agy" },
          checkAuth: () =>
            agySignedIn
              ? {
                  status: "authenticated",
                  detail: "Signed in as grace@example.com (Google OAuth).",
                }
              : {
                  status: "unauthenticated",
                  detail: "Error: not signed in",
                },
        }).readiness,
        runInteractiveProcess: async (args) => {
          spawnedArgs.push(args);
          agySignedIn = true;

          return await Promise.resolve(0);
        },
        prompt,
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(0);
    expect(spawnedArgs).toEqual([["agy", "login", "--no-browser"]]);
  });

  it("continues usable steps when gh is missing and agy is off-PATH, exiting 1 at summary", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    const token = "ghp_usableStepToken123456";
    const out = createOutputCapture();

    const { prompt } = createMockPrompt({
      select: ["pat"],
      password: [token],
    });

    const result = await executeSetup(
      {},
      {
        cwd: dir,
        env: {},
        homeDir: "/Users/grace",
        platform: "darwin",
        credentialsFilePath: credsPath,
        stdinIsTTY: true,
        which: () => null,
        agyReadiness: createAgyReadiness({
          which: () => null,
          fileExists: async (candidate) =>
            await Promise.resolve(
              candidate === path.join("/Users/grace", ".local", "bin", "agy")
            ),
        }),
        fetch: createValidGitHubFetch("grace", "repo"),
        prompt,
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(1);
    const saved = await readCredentialsStore({ filePath: credsPath });
    expect(saved?.github?.token).toBe(token);
    expect(out.stdoutLines.join("\n")).toContain("brew install gh");
    expect(out.stdoutLines.join("\n")).toContain(
      'export PATH="$HOME/.local/bin:$PATH"'
    );
  });

  it("handles PromptCancelledError cleanly with exit 130 and preserves completed steps", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    const token = "ghp_preservedBeforeCancel123456";
    const out = createOutputCapture();

    const cancelError = new Error("User cancelled");
    cancelError.name = "PromptCancelledError";

    const prompt: SetupPrompt = {
      select: async <T = string>(
        _message: string,
        options: { options: { label: string; value: T }[] }
      ): Promise<T> => {
        const [first] = options.options;

        if (first === undefined) {
          throw new Error("Empty select options");
        }

        return await Promise.resolve(first.value);
      },
      password: async () => await Promise.resolve(token),
      confirm: async () => await Promise.reject(cancelError),
    };

    const result = await executeSetup(
      {},
      {
        cwd: dir,
        env: {},
        credentialsFilePath: credsPath,
        stdinIsTTY: true,
        which: (cmd) => `/usr/local/bin/${cmd}`,
        fetch: createValidGitHubFetch("grace", "repo"),
        runGhProcess: createGhAuthRunner(null, false),
        agyReadiness: createAgyAuthReadiness({
          status: "unauthenticated",
          detail: "Error: not signed in",
        }),
        prompt,
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(130);
    expect(out.stdoutLines.join("\n")).toContain("Setup cancelled.");
    const saved = await readCredentialsStore({ filePath: credsPath });
    expect(saved?.github?.token).toBe(token);
  });

  it("handles invalid stored token branch, starts spinner, and switches to gh auth", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    const staleToken = "ghp_staleStoredToken123456";
    await saveGitHubToken(staleToken, { filePath: credsPath });

    const out = createOutputCapture();
    const spinnerEvents: string[] = [];

    const { prompt, selectOptionsSeen } = createMockPrompt({
      select: ["clear-use-gh"],
    });

    const result = await executeSetup(
      {},
      {
        cwd: dir,
        env: {},
        credentialsFilePath: credsPath,
        stdinIsTTY: true,
        which: (cmd) => `/usr/local/bin/${cmd}`,
        fetch: async () =>
          await Promise.resolve(
            Response.json(
              { message: `Bad credentials ${staleToken}` },
              { status: 401 }
            )
          ),
        runGhProcess: createGhAuthRunner("grace", true),
        agyReadiness: createAgyAuthReadiness({
          status: "authenticated",
          detail: "Signed in as grace@example.com",
        }),
        prompt,
        spinner: () => ({
          start: () => {
            spinnerEvents.push("start");
          },
          stop: () => {
            spinnerEvents.push("stop");
          },
          succeed: () => {
            spinnerEvents.push("succeed");
          },
          fail: () => {
            spinnerEvents.push("fail");
          },
          warn: () => {
            spinnerEvents.push("warn");
          },
          info: () => {
            spinnerEvents.push("info");
          },
          update: () => {
            spinnerEvents.push("update");
          },
        }),
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(0);
    expect(spinnerEvents).toEqual(["start", "fail"]);
    expect(selectOptionsSeen[0]?.labels).toContain(
      "Switch to gh auth (@grace) and clear stored token"
    );
    expect(out.allText()).not.toContain(staleToken);
    expect(await fileExists(credsPath)).toBe(false);
  });

  it("treats child exit 130 during interactive agy login as Setup cancelled", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    const out = createOutputCapture();

    const { prompt } = createMockPrompt({
      select: ["use-gh"],
      confirm: [true],
    });

    const result = await executeSetup(
      {},
      {
        cwd: dir,
        env: {},
        credentialsFilePath: credsPath,
        stdinIsTTY: true,
        which: (cmd) => `/usr/local/bin/${cmd}`,
        runGhProcess: createGhAuthRunner("grace", true),
        agyReadiness: createAgyAuthReadiness({
          status: "unauthenticated",
          detail: "Error: not signed in",
        }),
        runInteractiveProcess: async () => await Promise.resolve(130),
        prompt,
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(130);
    expect(out.stdoutLines.join("\n")).toContain("Setup cancelled.");
  });

  it("offers Step 4 with default:true, delegates to starter-config scaffolder reusing agy readiness, and reports created in summary", async () => {
    const repoDir = await makeTempGitRepo();
    const credsPath = path.join(repoDir, "credentials.json");
    await writeFile(
      path.join(repoDir, "package.json"),
      JSON.stringify({
        name: "demo-bun-app",
        scripts: {
          fix: "oxlint --fix",
          check: "oxlint",
          typecheck: "tsc --noEmit",
          test: "bun test",
        },
      })
    );

    const { prompt, confirmCalls, selectOptionsSeen } = createMockPrompt({
      select: [
        "use-gh",
        "implement-and-ship-isolated",
        "gemini-3-pro",
        "gemini-3-flash",
      ],
      confirm: [true],
    });

    const { result, out, agy } = await runInteractiveStep4Setup({
      cwd: repoDir,
      credentialsFilePath: credsPath,
      prompt,
    });

    expect(result.exitCode).toBe(0);
    expect(confirmCalls).toHaveLength(1);
    expect(confirmCalls[0]?.default).toBe(true);
    expect(confirmCalls[0]?.message.toLowerCase()).toContain("recommended");
    expect(selectOptionsSeen.slice(1).map((call) => call.message)).toEqual([
      "Select default Pipeline",
      "Select Primary model",
      "Select Summarizer model (used by implement-and-ship-isolated)",
    ]);
    expect(agy.calls.map((call) => call.method)).toEqual([
      "detectCli",
      "checkAuth",
      "fetchModels",
    ]);

    const configPath = path.join(repoDir, "hopper.json");
    expect(await fileExists(configPath)).toBe(true);
    expect(
      await fileExists(path.join(repoDir, ".hopper", "prompts", "implement.md"))
    ).toBe(true);

    const stdout = out.stdoutLines.join("\n");
    expect(stdout).toContain("Step 4:");
    expect(stdout).toContain("Choose your default Pipeline");
    expect(stdout).toContain("  Pipelines:\n");
    expect(stdout).toContain(
      "    implement-and-ship-isolated (isolated) [default]\n    implement-and-ship-shared (shared)"
    );
    expect(stdout).toContain(`  Starter Config: created (${configPath})`);
  });

  it("supports selecting shared default Pipeline in Step 4 while keeping Setup summary concise", async () => {
    const repoDir = await makeTempGitRepo();
    const credsPath = path.join(repoDir, "credentials.json");

    const { prompt } = createMockPrompt({
      select: [
        "use-gh",
        "implement-and-ship-shared",
        "gemini-3-pro",
        "gemini-3-flash",
      ],
      confirm: [true],
    });

    const { result, out } = await runInteractiveStep4Setup({
      cwd: repoDir,
      credentialsFilePath: credsPath,
      prompt,
    });

    expect(result.exitCode).toBe(0);

    const configPath = path.join(repoDir, "hopper.json");

    const parsed = HopperConfigSchema.parse(
      JSON.parse(await readFile(configPath, "utf-8"))
    );

    expect(parsed.defaultPipeline).toBe("implement-and-ship-shared");
    expect(parsed.workspace).toEqual({
      mode: "worktree",
      baseBranch: { mode: "auto" },
      copyFiles: [],
      setup: { mode: "none" },
      cleanup: "on-success",
      requireCleanExit: true,
    });

    const stdout = out.stdoutLines.join("\n");
    expect(stdout).toContain("Choose your default Pipeline");
    expect(stdout).toContain(
      "    implement-and-ship-isolated (isolated)\n    implement-and-ship-shared (shared) [default]"
    );
    expect(stdout).toContain("  Workspace:\n");
    expect(stdout).toContain(
      "    mode: worktree (baseBranch: auto, cleanup: on-success, requireCleanExit: true)"
    );
    expect(stdout).toContain("    setup: none");
    expect(stdout).toContain(`  Starter Config: created (${configPath})`);
  });

  it("declining Step 4 preserves exit 0, writes no files, and reports Starter Config: skipped", async () => {
    const repoDir = await makeTempGitRepo();
    const credsPath = path.join(repoDir, "credentials.json");

    const { prompt, confirmCalls } = createMockPrompt({
      select: ["use-gh"],
      confirm: [false],
    });

    const { result, out, agy } = await runInteractiveStep4Setup({
      cwd: repoDir,
      credentialsFilePath: credsPath,
      prompt,
    });

    expect(result.exitCode).toBe(0);
    expect(confirmCalls).toHaveLength(1);
    expect(agy.calls.map((call) => call.method)).toEqual([
      "detectCli",
      "checkAuth",
    ]);
    expect(await fileExists(path.join(repoDir, "hopper.json"))).toBe(false);
    expect(out.stdoutLines.join("\n")).toContain("Starter Config: skipped");
  });

  it("skips Step 4 silently outside a git repository with a hopper init note and exit 0", async () => {
    const nonGitDir = await makeTempDir();
    const credsPath = path.join(nonGitDir, "credentials.json");

    const { prompt, confirmCalls } = createMockPrompt({
      select: ["use-gh"],
    });

    const { result, out } = await runInteractiveStep4Setup({
      cwd: nonGitDir,
      credentialsFilePath: credsPath,
      prompt,
    });

    expect(result.exitCode).toBe(0);
    expect(confirmCalls).toHaveLength(0);
    const stdout = out.stdoutLines.join("\n");
    expect(stdout).toContain("hopper init");
    expect(stdout).toContain("Starter Config: skipped (not in a git repo)");
  });

  it("skips Step 4 silently when <git-root>/hopper.json already exists with a hopper init --force note", async () => {
    const repoDir = await makeTempGitRepo();
    const nestedDir = path.join(repoDir, "packages", "app");
    await mkdir(nestedDir, { recursive: true });
    const configPath = path.join(repoDir, "hopper.json");
    await writeFile(configPath, '{"version":1}\n', "utf-8");

    const credsPath = path.join(repoDir, "credentials.json");

    const { prompt, confirmCalls } = createMockPrompt({
      select: ["use-gh"],
    });

    const { result, out } = await runInteractiveStep4Setup({
      cwd: nestedDir,
      credentialsFilePath: credsPath,
      prompt,
    });

    expect(result.exitCode).toBe(0);
    expect(confirmCalls).toHaveLength(0);
    const stdout = out.stdoutLines.join("\n");
    expect(stdout).toContain("hopper init --force");
    expect(stdout).toContain(`Starter Config: already exists (${configPath})`);
    expect(await readFile(configPath, "utf-8")).toBe('{"version":1}\n');
  });

  it("skips Step 4 silently when agy is not ready with a hopper init note", async () => {
    const repoDir = await makeTempGitRepo();
    const credsPath = path.join(repoDir, "credentials.json");

    const { prompt, confirmCalls } = createMockPrompt({
      select: ["use-gh"],
      confirm: [false],
    });

    const { result, out } = await runInteractiveStep4Setup({
      cwd: repoDir,
      credentialsFilePath: credsPath,
      prompt,
      agyReadiness: createAgyAuthReadiness({
        status: "unauthenticated",
        detail: "Error: not signed in",
      }),
    });

    expect(result.exitCode).toBe(1);
    expect(confirmCalls).toHaveLength(1);
    expect(confirmCalls[0]?.message).toContain("agy login");
    const stdout = out.stdoutLines.join("\n");
    expect(stdout).toContain("hopper init");
    expect(stdout).toContain("Starter Config: skipped (agy not ready)");
  });

  it("reports Starter Config: failed and exits 1 on orphaned .hopper/prompts/*.md conflict when Step 4 is accepted", async () => {
    const repoDir = await makeTempGitRepo();
    const orphanPath = path.join(repoDir, ".hopper", "prompts", "implement.md");
    await mkdir(path.dirname(orphanPath), { recursive: true });
    await writeFile(orphanPath, "# existing custom prompt\n", "utf-8");

    const credsPath = path.join(repoDir, "credentials.json");

    const { prompt } = createMockPrompt({
      select: ["use-gh"],
      confirm: [true],
    });

    const { result, out } = await runInteractiveStep4Setup({
      cwd: repoDir,
      credentialsFilePath: credsPath,
      prompt,
    });

    expect(result.exitCode).toBe(1);
    expect(out.stderrLines.join("\n")).toContain(
      ".hopper/prompts/implement.md"
    );
    expect(out.stderrLines.join("\n")).toContain("--force");
    expect(out.stdoutLines.join("\n")).toContain("Starter Config: failed");
    expect(await fileExists(path.join(repoDir, "hopper.json"))).toBe(false);
    expect(await readFile(orphanPath, "utf-8")).toBe(
      "# existing custom prompt\n"
    );
  });

  it("reports Starter Config: failed and exits 1 on orphaned shared prompt conflict (.hopper/prompts/review-and-fix-shared.md) when Step 4 is accepted", async () => {
    const repoDir = await makeTempGitRepo();

    const orphanPath = path.join(
      repoDir,
      ".hopper",
      "prompts",
      "review-and-fix-shared.md"
    );

    await mkdir(path.dirname(orphanPath), { recursive: true });
    await writeFile(orphanPath, "# existing shared review prompt\n", "utf-8");

    const credsPath = path.join(repoDir, "credentials.json");

    const { prompt } = createMockPrompt({
      select: ["use-gh"],
      confirm: [true],
    });

    const { result, out } = await runInteractiveStep4Setup({
      cwd: repoDir,
      credentialsFilePath: credsPath,
      prompt,
    });

    expect(result.exitCode).toBe(1);
    expect(out.stderrLines.join("\n")).toContain(
      ".hopper/prompts/review-and-fix-shared.md"
    );
    expect(out.stderrLines.join("\n")).toContain("--force");
    expect(out.stdoutLines.join("\n")).toContain("Starter Config: failed");
    expect(await fileExists(path.join(repoDir, "hopper.json"))).toBe(false);
    expect(await readFile(orphanPath, "utf-8")).toBe(
      "# existing shared review prompt\n"
    );
  });

  it("reports Starter Config: failed and exits 1 when scaffolding fails during Step 4", async () => {
    const repoDir = await makeTempGitRepo();
    const credsPath = path.join(repoDir, "credentials.json");

    const agy = createReadyAgyReadiness({
      modelsFailureMessage:
        "`agy models` failed with exit code 1: agy models failed",
    });

    const { prompt } = createMockPrompt({
      select: ["use-gh"],
      confirm: [true],
    });

    const { result, out } = await runInteractiveStep4Setup({
      cwd: repoDir,
      credentialsFilePath: credsPath,
      prompt,
      agyReadiness: agy.readiness,
    });

    expect(result.exitCode).toBe(1);
    expect(out.stderrLines.join("\n")).toContain("agy models");
    expect(out.stdoutLines.join("\n")).toContain("Starter Config: failed");
  });

  it("forwards cancellation signal into agyReadiness.checkAuth and aborts cleanly with exit 130", async () => {
    const dir = await makeTempDir();
    const credsPath = path.join(dir, "credentials.json");
    const out = createOutputCapture();
    const controller = new AbortController();

    const { prompt } = createMockPrompt({
      select: ["use-gh"],
    });

    const agy = createFakeAgyReadiness({
      detectCli: { status: "installed", path: "/usr/local/bin/agy" },
      checkAuth: (options) => {
        expect(options.signal).toBe(controller.signal);
        controller.abort();

        return { status: "interrupted" };
      },
    });

    const result = await executeSetup(
      {},
      {
        cwd: dir,
        env: {},
        credentialsFilePath: credsPath,
        stdinIsTTY: true,
        which: (cmd) => `/usr/local/bin/${cmd}`,
        runGhProcess: createGhAuthRunner("grace", true),
        agyReadiness: agy.readiness,
        signal: controller.signal,
        prompt,
        stdout: out.stdout,
        stderr: out.stderr,
      }
    );

    expect(result.exitCode).toBe(130);
    expect(agy.checkAuthCalls).toHaveLength(1);
    expect(agy.checkAuthCalls[0]?.signal).toBe(controller.signal);
    expect(out.stdoutLines.join("\n")).toContain("Setup cancelled.");
    expect(out.stdoutLines.join("\n")).not.toContain("Setup summary:");
  });

  it("prints Setup cancelled. and exits 130 on Ctrl+C during Step 4 confirmation or model selection", async () => {
    const repoDir = await makeTempGitRepo();
    const credsPath = path.join(repoDir, "credentials.json");

    const cancelError = new Error("User cancelled");
    cancelError.name = "PromptCancelledError";

    const confirmCancelPrompt = createMockPrompt({
      select: ["use-gh"],
      confirm: [cancelError],
    });

    const { result: confirmCancelResult, out: confirmCancelOut } =
      await runInteractiveStep4Setup({
        cwd: repoDir,
        credentialsFilePath: credsPath,
        prompt: confirmCancelPrompt.prompt,
      });

    expect(confirmCancelResult.exitCode).toBe(130);
    expect(confirmCancelOut.stdoutLines.join("\n")).toContain(
      "Setup cancelled."
    );
    expect(confirmCancelOut.stdoutLines.join("\n")).not.toContain(
      "Setup summary:"
    );

    const modelCancelPrompt = createMockPrompt({
      select: ["use-gh", cancelError],
      confirm: [true],
    });

    const { result: modelCancelResult, out: modelCancelOut } =
      await runInteractiveStep4Setup({
        cwd: repoDir,
        credentialsFilePath: credsPath,
        prompt: modelCancelPrompt.prompt,
      });

    expect(modelCancelResult.exitCode).toBe(130);
    expect(modelCancelOut.stdoutLines.join("\n")).toContain("Setup cancelled.");
    expect(modelCancelOut.stdoutLines.join("\n")).not.toContain(
      "Setup summary:"
    );
  });

  it("keeps --status, --reset, and --github-token-stdin strictly CLI/credential-only inside a git repository", async () => {
    const repoDir = await makeTempGitRepo();
    const credsPath = path.join(repoDir, "credentials.json");
    let findGitRootCalled = false;

    const trackedFindGitRoot = async (): Promise<string | null> => {
      findGitRootCalled = true;

      return await Promise.resolve(repoDir);
    };

    const statusOut = createOutputCapture();

    const statusResult = await executeSetup(
      { status: true },
      {
        cwd: repoDir,
        env: {},
        credentialsFilePath: credsPath,
        which: (cmd) => `/usr/local/bin/${cmd}`,
        runGhProcess: createGhAuthRunner("grace", true),
        agyReadiness: createAgyAuthReadiness({
          status: "authenticated",
          detail: "Signed in as grace@example.com",
        }),
        findGitRoot: trackedFindGitRoot,
        stdout: statusOut.stdout,
        stderr: statusOut.stderr,
      }
    );

    expect(statusResult.exitCode).toBe(0);
    const statusText = statusOut.allText();
    expect(statusText).toContain("1. gh CLI");
    expect(statusText).toContain("2. agy CLI");
    expect(statusText).toContain("3. GitHub auth");
    expect(statusText).toContain("4. Antigravity auth");
    expect(statusText).not.toContain("5.");
    expect(statusText).not.toContain("Starter Config");
    expect(statusText).not.toContain("hopper.json");
    expect(findGitRootCalled).toBe(false);

    const stdinOut = createOutputCapture();

    const stdinResult = await executeSetup(
      { githubTokenStdin: true },
      {
        cwd: repoDir,
        env: {},
        credentialsFilePath: credsPath,
        stdinIsTTY: false,
        readStdin: async () =>
          await Promise.resolve("ghp_nonInteractiveOnlyToken123456\n"),
        fetch: createValidGitHubFetch("grace", "repo"),
        findGitRoot: trackedFindGitRoot,
        stdout: stdinOut.stdout,
        stderr: stdinOut.stderr,
      }
    );

    expect(stdinResult.exitCode).toBe(0);
    expect(stdinOut.allText()).not.toContain("Starter Config");
    expect(await fileExists(path.join(repoDir, "hopper.json"))).toBe(false);
    expect(findGitRootCalled).toBe(false);

    const resetOut = createOutputCapture();

    const resetResult = await executeSetup(
      { reset: true },
      {
        cwd: repoDir,
        env: {},
        credentialsFilePath: credsPath,
        findGitRoot: trackedFindGitRoot,
        stdout: resetOut.stdout,
        stderr: resetOut.stderr,
      }
    );

    expect(resetResult.exitCode).toBe(0);
    expect(resetOut.allText()).not.toContain("Starter Config");
    expect(await fileExists(path.join(repoDir, "hopper.json"))).toBe(false);
    expect(findGitRootCalled).toBe(false);
  });
});
