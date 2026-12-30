import { afterEach, describe, expect, it } from "bun:test";
import path from "node:path";

import {
  createAgyReadiness,
  DEFAULT_AGY_TIMEOUT_MS,
  parseAgyModelsOutput,
} from "./agy-readiness.ts";
import type { AgyProcessOptions, AgyProcessRunner } from "./agy-readiness.ts";
import { AbortableProcessInterruptedError } from "./process-group.ts";
import { createFakeAgyHarness } from "./testing/fake-agy-harness.ts";
import type { FakeAgyHarness } from "./testing/fake-agy-harness.ts";
import { createFakeAgyReadiness } from "./testing/fake-agy-readiness.ts";

const activeHarnesses: FakeAgyHarness[] = [];

const trackHarness = (harness: FakeAgyHarness): FakeAgyHarness => {
  activeHarnesses.push(harness);

  return harness;
};

afterEach(() => {
  for (const harness of activeHarnesses.splice(0)) {
    harness.cleanup();
  }
});

const makeProcessRunner =
  (exitCode: number, stdout: string, stderr: string): AgyProcessRunner =>
  async () =>
    await Promise.resolve({ exitCode, stdout, stderr });

const captureError = async (
  run: () => Promise<void>
): Promise<string | null> => {
  try {
    await run();

    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

describe("createAgyReadiness.detectCli", () => {
  it("reports installed when agy is on PATH", async () => {
    const readiness = createAgyReadiness({
      which: (cmd) => (cmd === "agy" ? "/usr/local/bin/agy" : null),
      fileExists: async () => await Promise.resolve(false),
    });

    const result = await readiness.detectCli({ homeDir: "/Users/grace" });

    expect(result).toEqual({
      status: "installed",
      path: "/usr/local/bin/agy",
    });
  });

  it("reports off-path with PATH export hint when ~/.local/bin/agy exists but is not on PATH", async () => {
    const expectedLocalPath = path.join("/Users/grace", ".local", "bin", "agy");

    const readiness = createAgyReadiness({
      which: () => null,
      fileExists: async (candidate) =>
        await Promise.resolve(candidate === expectedLocalPath),
    });

    const result = await readiness.detectCli({ homeDir: "/Users/grace" });

    expect(result).toEqual({
      status: "off-path",
      detectedPath: expectedLocalPath,
      pathHint: 'Add to PATH with: export PATH="$HOME/.local/bin:$PATH"',
    });
  });

  it("reports missing with official install script when agy is absent everywhere", async () => {
    const readiness = createAgyReadiness({
      which: () => null,
      fileExists: async () => await Promise.resolve(false),
    });

    const result = await readiness.detectCli({ homeDir: "/Users/grace" });

    expect(result).toEqual({
      status: "missing",
      installHint:
        "Install with: curl -fsSL https://antigravity.google/cli/install.sh | bash",
    });
  });
});

describe("createAgyReadiness.checkAuth", () => {
  it("runs agy login --status with default 15s timeout and returns authenticated", async () => {
    const calls: { args: string[]; options: AgyProcessOptions }[] = [];

    const readiness = createAgyReadiness({
      runProcess: async (args, options) => {
        calls.push({ args, options });

        return await Promise.resolve({
          exitCode: 0,
          stdout: "Signed in as grace@example.com (Google OAuth).\n",
          stderr: "",
        });
      },
    });

    const result = await readiness.checkAuth();

    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(["agy", "login", "--status"]);
    expect(calls[0]?.options.timeoutMs).toBe(DEFAULT_AGY_TIMEOUT_MS);
    expect(DEFAULT_AGY_TIMEOUT_MS).toBe(15_000);
    expect(result).toEqual({
      status: "authenticated",
      detail: "Signed in as grace@example.com (Google OAuth).",
    });
  });

  it("forwards custom env and timeoutMs and falls back when stdout is empty on exit 0", async () => {
    let capturedOptions: AgyProcessOptions | undefined;
    const customEnv = { PATH: "/custom/bin", AGY_PROFILE: "ci" };

    const readiness = createAgyReadiness({
      runProcess: async (_args, options) => {
        capturedOptions = options;

        return await Promise.resolve({
          exitCode: 0,
          stdout: "   ",
          stderr: "",
        });
      },
    });

    const result = await readiness.checkAuth({
      env: customEnv,
      timeoutMs: 4200,
    });

    expect(capturedOptions?.env).toBe(customEnv);
    expect(capturedOptions?.timeoutMs).toBe(4200);
    expect(result).toEqual({
      status: "authenticated",
      detail: "Signed in to agy.",
    });
  });

  it("returns unauthenticated when agy login --status exits 1", async () => {
    const withOutput = createAgyReadiness({
      runProcess: makeProcessRunner(
        1,
        "",
        "Error: not signed in; run 'agy login' to sign in\n"
      ),
    });

    expect(await withOutput.checkAuth()).toEqual({
      status: "unauthenticated",
      detail: "Error: not signed in; run 'agy login' to sign in",
    });

    const emptyOutput = createAgyReadiness({
      runProcess: makeProcessRunner(1, "", ""),
    });

    expect(await emptyOutput.checkAuth()).toEqual({
      status: "unauthenticated",
      detail: "Not signed in; run `agy login` to sign in.",
    });
  });

  it("returns outdated when agy login --status exits 2 or reports unknown command/flag", async () => {
    const exit2 = createAgyReadiness({
      runProcess: makeProcessRunner(
        2,
        "",
        "error: unexpected argument '--status' found\n"
      ),
    });

    const exit2Result = await exit2.checkAuth();
    expect(exit2Result.status).toBe("outdated");

    if (exit2Result.status === "outdated") {
      expect(exit2Result.detail).toBe(
        "error: unexpected argument '--status' found"
      );
      expect(exit2Result.upgradeHint).toContain("1.6.4");
      expect(exit2Result.upgradeHint).toContain(
        "curl -fsSL https://antigravity.google/cli/install.sh | bash"
      );
    }

    const unknownCmd = createAgyReadiness({
      runProcess: makeProcessRunner(
        1,
        "",
        'Error: unknown command "login" for "agy"\n'
      ),
    });

    const unknownCmdResult = await unknownCmd.checkAuth();
    expect(unknownCmdResult.status).toBe("outdated");
  });

  it("returns error on unexpected exit code or thrown process error", async () => {
    const exit3 = createAgyReadiness({
      runProcess: makeProcessRunner(3, "", ""),
    });

    expect(await exit3.checkAuth()).toEqual({
      status: "error",
      detail: "`agy login --status` exited with code 3.",
    });

    const throwing = createAgyReadiness({
      runProcess: async () => await Promise.reject(new Error("spawn ENOENT")),
    });

    expect(await throwing.checkAuth()).toEqual({
      status: "error",
      detail: "Failed to run `agy login --status`: spawn ENOENT",
    });
  });

  it("returns interrupted on pre-abort, mid-flight abort, and AbortableProcessInterruptedError", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let invoked = false;

    const preReadiness = createAgyReadiness({
      runProcess: async () => {
        invoked = true;

        return await Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
      },
    });

    expect(await preReadiness.checkAuth({ signal: preAborted.signal })).toEqual(
      { status: "interrupted" }
    );
    expect(invoked).toBe(false);

    const midController = new AbortController();
    let receivedSignal: AbortSignal | undefined;

    const midReadiness = createAgyReadiness({
      runProcess: async (_args, options) => {
        receivedSignal = options.signal;
        midController.abort();

        return await Promise.reject(new DOMException("Aborted", "AbortError"));
      },
    });

    expect(
      await midReadiness.checkAuth({ signal: midController.signal })
    ).toEqual({ status: "interrupted" });
    expect(receivedSignal).toBe(midController.signal);

    const interruptedErrorReadiness = createAgyReadiness({
      runProcess: async () =>
        await Promise.reject(new AbortableProcessInterruptedError()),
    });

    expect(await interruptedErrorReadiness.checkAuth()).toEqual({
      status: "interrupted",
    });
  });
});

describe("parseAgyModelsOutput", () => {
  it("parses slug/label lines, deduplicates slugs, and falls back to slug when label is blank", () => {
    const parsed = parseAgyModelsOutput(
      [
        "",
        "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
        "gemini-4-hydrogen-low\tDuplicate Label Ignored",
        "claude-sonnet-4\t   ",
        "gpt-5\tGPT-5\r",
      ].join("\n")
    );

    expect(parsed.ok).toBe(true);

    if (parsed.ok) {
      expect(parsed.models).toEqual([
        { slug: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)" },
        { slug: "claude-sonnet-4", label: "claude-sonnet-4" },
        { slug: "gpt-5", label: "GPT-5" },
      ]);
      expect([...parsed.slugs]).toEqual([
        "gemini-4-hydrogen-low",
        "claude-sonnet-4",
        "gpt-5",
      ]);
    }
  });

  it("rejects empty output, missing tabs, and slugs with whitespace", () => {
    expect(parseAgyModelsOutput("  \n\t\n")).toEqual({
      ok: false,
      reason: "`agy models` returned empty output.",
    });

    const noTab = parseAgyModelsOutput("gemini-4-hydrogen-low Gemini 4");
    expect(noTab.ok).toBe(false);

    if (!noTab.ok) {
      expect(noTab.reason).toContain('expected "<slug>\\t<label>"');
    }

    const leadingTab = parseAgyModelsOutput("\tMissing Slug");
    expect(leadingTab.ok).toBe(false);

    const spaceInSlug = parseAgyModelsOutput("bad slug\tLabel");
    expect(spaceInSlug.ok).toBe(false);

    if (!spaceInSlug.ok) {
      expect(spaceInSlug.reason).toContain("Unparseable `agy models` entry");
    }
  });
});

describe("createAgyReadiness.fetchModels", () => {
  it("runs agy models with forwarded env/timeout and returns parsed catalog", async () => {
    const calls: { args: string[]; options: AgyProcessOptions }[] = [];
    const customEnv = { PATH: "/custom/bin" };

    const readiness = createAgyReadiness({
      runProcess: async (args, options) => {
        calls.push({ args, options });

        return await Promise.resolve({
          exitCode: 0,
          stdout: "gemini-4-hydrogen-low\tGemini 4 Hydrogen\n",
          stderr: "",
        });
      },
    });

    const result = await readiness.fetchModels({
      env: customEnv,
      timeoutMs: 7500,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(["agy", "models"]);
    expect(calls[0]?.options.env).toBe(customEnv);
    expect(calls[0]?.options.timeoutMs).toBe(7500);
    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.models).toEqual([
        { slug: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen" },
      ]);
      expect(result.slugs.has("gemini-4-hydrogen-low")).toBe(true);
    }
  });

  it("returns models-error on non-zero exit code or thrown process error", async () => {
    const nonZeroWithDetail = createAgyReadiness({
      runProcess: makeProcessRunner(1, "", "backend unavailable\n"),
    });

    expect(await nonZeroWithDetail.fetchModels()).toEqual({
      ok: false,
      interrupted: false,
      failure: {
        kind: "models-error",
        message: "`agy models` failed with exit code 1: backend unavailable",
      },
    });

    const nonZeroEmpty = createAgyReadiness({
      runProcess: makeProcessRunner(2, "", ""),
    });

    expect(await nonZeroEmpty.fetchModels()).toEqual({
      ok: false,
      interrupted: false,
      failure: {
        kind: "models-error",
        message: "`agy models` failed with exit code 2.",
      },
    });

    const throwing = createAgyReadiness({
      runProcess: async () => await Promise.reject(new Error("timed out")),
    });

    expect(await throwing.fetchModels()).toEqual({
      ok: false,
      interrupted: false,
      failure: {
        kind: "models-error",
        message: "Failed to run `agy models`: timed out",
      },
    });
  });

  it("returns models-parse-error on empty or malformed agy models output", async () => {
    const empty = createAgyReadiness({
      runProcess: makeProcessRunner(0, "   \n", ""),
    });

    expect(await empty.fetchModels()).toEqual({
      ok: false,
      interrupted: false,
      failure: {
        kind: "models-parse-error",
        message: "`agy models` returned empty output.",
      },
    });

    const malformed = createAgyReadiness({
      runProcess: makeProcessRunner(0, "not-tab-separated\n", ""),
    });

    const malformedResult = await malformed.fetchModels();
    expect(malformedResult.ok).toBe(false);

    if (!malformedResult.ok && !malformedResult.interrupted) {
      expect(malformedResult.failure.kind).toBe("models-parse-error");
      expect(malformedResult.failure.message).toContain("not-tab-separated");
    }
  });

  it("returns interrupted on pre-abort, mid-flight abort, and AbortableProcessInterruptedError", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let invoked = false;

    const preReadiness = createAgyReadiness({
      runProcess: async () => {
        invoked = true;

        return await Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
      },
    });

    expect(
      await preReadiness.fetchModels({ signal: preAborted.signal })
    ).toEqual({ ok: false, interrupted: true });
    expect(invoked).toBe(false);

    const midController = new AbortController();

    const midReadiness = createAgyReadiness({
      runProcess: async () => {
        midController.abort();

        return await Promise.resolve({
          exitCode: 0,
          stdout: "gemini-4-hydrogen-low\tGemini\n",
          stderr: "",
        });
      },
    });

    expect(
      await midReadiness.fetchModels({ signal: midController.signal })
    ).toEqual({ ok: false, interrupted: true });

    const interruptedErrReadiness = createAgyReadiness({
      runProcess: async () =>
        await Promise.reject(new AbortableProcessInterruptedError()),
    });

    expect(await interruptedErrReadiness.fetchModels()).toEqual({
      ok: false,
      interrupted: true,
    });
  });
});

describe("createAgyReadiness.discoverModels", () => {
  it("runs detectCli, checkAuth, and fetchModels sequentially and returns catalog", async () => {
    const order: string[] = [];
    const customEnv = { PATH: "/custom/bin" };

    const readiness = createAgyReadiness({
      which: (cmd) => {
        order.push(`which:${cmd}`);

        return cmd === "agy" ? "/usr/local/bin/agy" : null;
      },
      fileExists: async () => {
        order.push("fileExists");

        return await Promise.resolve(false);
      },
      runProcess: async (args, options) => {
        order.push(args.join(" "));
        expect(options.env).toBe(customEnv);
        expect(options.timeoutMs).toBe(5000);

        if (args[1] === "login") {
          return await Promise.resolve({
            exitCode: 0,
            stdout: "Signed in as grace@example.com\n",
            stderr: "",
          });
        }

        return await Promise.resolve({
          exitCode: 0,
          stdout: "gemini-4-hydrogen-low\tGemini 4 Hydrogen\n",
          stderr: "",
        });
      },
    });

    const result = await readiness.discoverModels({
      env: customEnv,
      homeDir: "/Users/grace",
      timeoutMs: 5000,
    });

    expect(order).toEqual(["which:agy", "agy login --status", "agy models"]);
    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.models).toEqual([
        { slug: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen" },
      ]);
      expect(result.slugs.has("gemini-4-hydrogen-low")).toBe(true);
    }
  });

  it("short-circuits on cli-missing and cli-off-path without invoking runProcess", async () => {
    let processCalls = 0;

    const missingReadiness = createAgyReadiness({
      which: () => null,
      fileExists: async () => await Promise.resolve(false),
      runProcess: async () => {
        processCalls += 1;

        return await Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
      },
    });

    expect(
      await missingReadiness.discoverModels({ homeDir: "/Users/grace" })
    ).toEqual({
      ok: false,
      interrupted: false,
      failure: {
        kind: "cli-missing",
        message: "`agy` CLI is not installed or not found on PATH.",
        installHint:
          "Install with: curl -fsSL https://antigravity.google/cli/install.sh | bash",
      },
    });
    expect(processCalls).toBe(0);

    const expectedLocalPath = path.join("/Users/grace", ".local", "bin", "agy");

    const offPathReadiness = createAgyReadiness({
      which: () => null,
      fileExists: async (candidate) =>
        await Promise.resolve(candidate === expectedLocalPath),
      runProcess: async () => {
        processCalls += 1;

        return await Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
      },
    });

    expect(
      await offPathReadiness.discoverModels({ homeDir: "/Users/grace" })
    ).toEqual({
      ok: false,
      interrupted: false,
      failure: {
        kind: "cli-off-path",
        detectedPath: expectedLocalPath,
        message: `\`agy\` CLI was found at ${expectedLocalPath} but is not on PATH.`,
        pathHint: 'Add to PATH with: export PATH="$HOME/.local/bin:$PATH"',
      },
    });
    expect(processCalls).toBe(0);
  });

  it("short-circuits on cli-outdated, unauthenticated, and auth-error without running agy models", async () => {
    const outdatedCalls: string[][] = [];

    const outdatedReadiness = createAgyReadiness({
      which: () => "/usr/local/bin/agy",
      runProcess: async (args) => {
        outdatedCalls.push(args);

        return await Promise.resolve({
          exitCode: 2,
          stdout: "",
          stderr: "unexpected argument '--status'",
        });
      },
    });

    const outdatedResult = await outdatedReadiness.discoverModels();
    expect(outdatedCalls).toEqual([["agy", "login", "--status"]]);
    expect(outdatedResult).toEqual({
      ok: false,
      interrupted: false,
      failure: {
        kind: "cli-outdated",
        detail: "unexpected argument '--status'",
        message: "`agy` CLI is outdated: unexpected argument '--status'",
        upgradeHint:
          "agy >= 1.6.4 is required. Upgrade with: curl -fsSL https://antigravity.google/cli/install.sh | bash",
      },
    });

    const unauthCalls: string[][] = [];

    const unauthReadiness = createAgyReadiness({
      which: () => "/usr/local/bin/agy",
      runProcess: async (args) => {
        unauthCalls.push(args);

        return await Promise.resolve({
          exitCode: 1,
          stdout: "",
          stderr: "not signed in",
        });
      },
    });

    expect(await unauthReadiness.discoverModels()).toEqual({
      ok: false,
      interrupted: false,
      failure: {
        kind: "unauthenticated",
        detail: "not signed in",
        message: "`agy` CLI is not signed in: not signed in",
        loginHint: "Run `agy login` to sign in to agy.",
      },
    });
    expect(unauthCalls).toEqual([["agy", "login", "--status"]]);

    const authErrorCalls: string[][] = [];

    const authErrorReadiness = createAgyReadiness({
      which: () => "/usr/local/bin/agy",
      runProcess: async (args) => {
        authErrorCalls.push(args);

        return await Promise.resolve({
          exitCode: 3,
          stdout: "",
          stderr: "network failure",
        });
      },
    });

    expect(await authErrorReadiness.discoverModels()).toEqual({
      ok: false,
      interrupted: false,
      failure: {
        kind: "auth-error",
        detail: "network failure",
        message: "Failed to verify `agy` authentication: network failure",
      },
    });
    expect(authErrorCalls).toEqual([["agy", "login", "--status"]]);
  });

  it("short-circuits immediately on pre-abort or mid-flight abort between stages", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let whichCalled = false;

    const preReadiness = createAgyReadiness({
      which: () => {
        whichCalled = true;

        return "/usr/local/bin/agy";
      },
    });

    expect(
      await preReadiness.discoverModels({ signal: preAborted.signal })
    ).toEqual({ ok: false, interrupted: true });
    expect(whichCalled).toBe(false);

    const afterDetectController = new AbortController();
    let runProcessCalls = 0;

    const afterDetectReadiness = createAgyReadiness({
      which: () => null,
      fileExists: async () => {
        afterDetectController.abort();

        return await Promise.resolve(false);
      },
      runProcess: async () => {
        runProcessCalls += 1;

        return await Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
      },
    });

    expect(
      await afterDetectReadiness.discoverModels({
        homeDir: "/Users/grace",
        signal: afterDetectController.signal,
      })
    ).toEqual({ ok: false, interrupted: true });
    expect(runProcessCalls).toBe(0);

    const duringAuthController = new AbortController();
    const authThenModelsCalls: string[][] = [];

    const duringAuthReadiness = createAgyReadiness({
      which: () => "/usr/local/bin/agy",
      runProcess: async (args) => {
        authThenModelsCalls.push(args);
        duringAuthController.abort();

        return await Promise.resolve({ exitCode: 0, stdout: "ok", stderr: "" });
      },
    });

    expect(
      await duringAuthReadiness.discoverModels({
        signal: duringAuthController.signal,
      })
    ).toEqual({ ok: false, interrupted: true });
    expect(authThenModelsCalls).toEqual([["agy", "login", "--status"]]);
  });
});

describe("createFakeAgyReadiness", () => {
  it("supports declarative value and function stubs, records calls across all four methods, and throws loudly on unstubbed methods", async () => {
    const models = [
      { slug: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen" },
    ];

    const slugs = new Set(["gemini-4-hydrogen-low"]);

    const slashCommands = [{ name: "browser", description: "Browser tools" }];
    const slashNames = new Set(["browser"]);

    const fake = createFakeAgyReadiness({
      detectCli: { status: "installed", path: "/usr/local/bin/agy" },
      checkAuth: async (options) =>
        await Promise.resolve({
          status: "authenticated",
          detail: `timeout=${options.timeoutMs ?? 0}`,
        }),
      fetchModels: { ok: true, models, slugs },
      discoverModels: () => ({ ok: true, models, slugs }),
      discoverSlashCommands: () => ({
        ok: true,
        commands: slashCommands,
        names: slashNames,
      }),
    });

    const cliResult = await fake.readiness.detectCli({
      homeDir: "/Users/grace",
    });

    const authResult = await fake.readiness.checkAuth({ timeoutMs: 3000 });
    const fetchResult = await fake.readiness.fetchModels();

    const discoverResult = await fake.readiness.discoverModels({
      homeDir: "/Users/grace",
      timeoutMs: 4000,
    });

    const slashResult = await fake.readiness.discoverSlashCommands({
      cwd: "/repo",
      timeoutMs: 4000,
    });

    expect(cliResult).toEqual({
      status: "installed",
      path: "/usr/local/bin/agy",
    });
    expect(authResult).toEqual({
      status: "authenticated",
      detail: "timeout=3000",
    });
    expect(fetchResult).toEqual({ ok: true, models, slugs });
    expect(discoverResult).toEqual({ ok: true, models, slugs });
    expect(slashResult).toEqual({
      ok: true,
      commands: slashCommands,
      names: slashNames,
    });

    expect(fake.detectCliCalls).toEqual([{ homeDir: "/Users/grace" }]);
    expect(fake.checkAuthCalls).toEqual([{ timeoutMs: 3000 }]);
    expect(fake.fetchModelsCalls).toEqual([{}]);
    expect(fake.discoverModelsCalls).toEqual([
      { homeDir: "/Users/grace", timeoutMs: 4000 },
    ]);
    expect(fake.discoverSlashCommandsCalls).toEqual([
      { cwd: "/repo", timeoutMs: 4000 },
    ]);
    expect(fake.calls.map((entry) => entry.method)).toEqual([
      "detectCli",
      "checkAuth",
      "fetchModels",
      "discoverModels",
      "discoverSlashCommands",
    ]);

    const emptyFake = createFakeAgyReadiness();

    expect(
      await captureError(async () => {
        await emptyFake.readiness.detectCli();
      })
    ).toContain("detectCli was called without a stub");
    expect(
      await captureError(async () => {
        await emptyFake.readiness.checkAuth();
      })
    ).toContain("checkAuth was called without a stub");
    expect(
      await captureError(async () => {
        await emptyFake.readiness.fetchModels();
      })
    ).toContain("fetchModels was called without a stub");
    expect(
      await captureError(async () => {
        await emptyFake.readiness.discoverModels();
      })
    ).toContain("discoverModels was called without a stub");
    expect(
      await captureError(async () => {
        await emptyFake.readiness.discoverSlashCommands({ cwd: "/repo" });
      })
    ).toContain("discoverSlashCommands was called without a stub");
  });
});

describe("createAgyReadiness.discoverSlashCommands (fake-agy subprocess)", () => {
  it("runs a single agy acp initialize + session/new probe and deduplicates multi-notification available_commands_update with first-entry precedence", async () => {
    const harness = trackHarness(
      createFakeAgyHarness({
        acpTurns: [
          {
            availableCommandsDelayMs: 15,
            availableCommandUpdates: [
              [
                { name: "browser", description: "Built-in browser first" },
                { name: "tdd", description: "First TDD skill" },
              ],
              [
                { name: "browser", description: "Duplicate browser ignored" },
                { name: "tdd", description: "Duplicate TDD ignored" },
                { name: "review", description: "Code review skill" },
              ],
            ],
          },
        ],
      })
    );

    const readiness = createAgyReadiness();

    const result = await readiness.discoverSlashCommands({
      cwd: harness.rootDir,
      env: harness.env(),
      timeoutMs: 5000,
    });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.commands).toEqual([
        { name: "browser", description: "Built-in browser first" },
        { name: "tdd", description: "First TDD skill" },
        { name: "review", description: "Code review skill" },
      ]);
      expect([...result.names]).toEqual(["browser", "tdd", "review"]);
    }

    const transcript = harness.readTranscript();

    const acpInvocations = transcript.filter(
      (entry) => entry.kind === "invocation" && entry.mode === "acp"
    );

    expect(acpInvocations).toHaveLength(1);
    expect(acpInvocations[0]?.args).toEqual(["acp"]);

    const inboundMethods = transcript.flatMap((entry) =>
      entry.kind === "wire" && entry.direction === "in"
        ? [entry.message.method]
        : []
    );

    expect(inboundMethods).toEqual(["initialize", "session/new"]);
  });

  it("returns rpc-error when agy acp responds with a JSON-RPC error on session/new", async () => {
    const harness = trackHarness(
      createFakeAgyHarness({
        acpTurns: [
          {
            rpcErrorOnMethod: {
              method: "session/new",
              code: -32_000,
              message: "Workspace trust rejected",
            },
          },
        ],
      })
    );

    const readiness = createAgyReadiness();

    const result = await readiness.discoverSlashCommands({
      cwd: harness.rootDir,
      env: harness.env(),
      timeoutMs: 5000,
    });

    expect(result.ok).toBe(false);

    if (!result.ok && !result.interrupted) {
      expect(result.failure.kind).toBe("rpc-error");
      expect(result.failure.message).toContain("Workspace trust rejected");
    }
  });

  it("returns timeout when session/new stalls or available_commands_update exceeds timeoutMs", async () => {
    const stalledHarness = trackHarness(
      createFakeAgyHarness({
        acpTurns: [{ stallOnMethod: "session/new" }],
      })
    );

    const readiness = createAgyReadiness();

    const stalledResult = await readiness.discoverSlashCommands({
      cwd: stalledHarness.rootDir,
      env: stalledHarness.env(),
      timeoutMs: 150,
    });

    expect(stalledResult.ok).toBe(false);

    if (!stalledResult.ok && !stalledResult.interrupted) {
      expect(stalledResult.failure.kind).toBe("timeout");
    }

    const delayedHarness = trackHarness(
      createFakeAgyHarness({
        acpTurns: [
          {
            availableCommandsDelayMs: 2000,
            availableCommandUpdates: [[{ name: "browser" }]],
          },
        ],
      })
    );

    const delayedResult = await readiness.discoverSlashCommands({
      cwd: delayedHarness.rootDir,
      env: delayedHarness.env(),
      timeoutMs: 150,
    });

    expect(delayedResult.ok).toBe(false);

    if (!delayedResult.ok && !delayedResult.interrupted) {
      expect(delayedResult.failure.kind).toBe("timeout");
    }
  });

  it("returns interrupted on pre-abort and mid-flight abort", async () => {
    const preAborted = new AbortController();
    preAborted.abort();

    const readiness = createAgyReadiness();

    expect(
      await readiness.discoverSlashCommands({
        cwd: process.cwd(),
        signal: preAborted.signal,
      })
    ).toEqual({ ok: false, interrupted: true });

    const harness = trackHarness(
      createFakeAgyHarness({
        acpTurns: [{ stallOnMethod: "session/new" }],
      })
    );

    const midController = new AbortController();
    setTimeout(() => {
      midController.abort();
    }, 50);

    expect(
      await readiness.discoverSlashCommands({
        cwd: harness.rootDir,
        env: harness.env(),
        timeoutMs: 5000,
        signal: midController.signal,
      })
    ).toEqual({ ok: false, interrupted: true });
  });
});
