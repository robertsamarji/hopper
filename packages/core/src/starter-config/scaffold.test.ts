import { afterEach, describe, expect, it } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { parseAgyModelsOutput } from "../agy-readiness.ts";
import { HopperConfigSchema } from "../hopper-config-schema.ts";
import { createFakeAgyReadiness } from "../testing/fake-agy-readiness.ts";
import type { FakeAgyReadinessHandlers } from "../testing/fake-agy-readiness.ts";
import {
  formatStarterConfigSummary,
  scaffoldStarterConfig,
} from "./scaffold.ts";
import type {
  StarterConfigScaffoldPrompt,
  StarterConfigSelectOption,
} from "./scaffold.ts";

const tempDirs: string[] = [];

const createTempProjectDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hopper-starter-scaffold-"));
  tempDirs.push(dir);

  return dir;
};

const pathExists = async (filePath: string): Promise<boolean> => {
  try {
    await lstat(filePath);

    return true;
  } catch {
    return false;
  }
};

const resolveFixedLocation = (projectRoot: string) => async () =>
  await Promise.resolve({
    projectRoot,
    configPath: path.join(projectRoot, "hopper.json"),
  });

const createReadyAgyReadiness = (
  modelsStdout: string,
  overrides?: FakeAgyReadinessHandlers
) => {
  const parsed = parseAgyModelsOutput(modelsStdout);

  const catalogResult = parsed.ok
    ? ({
        ok: true,
        models: parsed.models,
        slugs: parsed.slugs,
      } as const)
    : ({
        ok: false,
        interrupted: false,
        failure: {
          kind: "models-parse-error",
          message: parsed.reason,
        },
      } as const);

  return createFakeAgyReadiness({
    discoverModels: catalogResult,
    fetchModels: catalogResult,
    ...overrides,
  });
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
    stdoutText: () => stdoutLines.join("\n"),
    stderrText: () => stderrLines.join("\n"),
  };
};

afterEach(async () => {
  const dirsToRemove = tempDirs.splice(0);
  await Promise.all(
    dirsToRemove.map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    })
  );
});

describe("scaffoldStarterConfig", () => {
  it("prompts for default Pipeline before auto-selecting 1 model and writes all 9 files with Pipelines summary", async () => {
    const projectRoot = await createTempProjectDir();
    await writeFile(
      path.join(projectRoot, "package.json"),
      JSON.stringify({
        scripts: {
          fix: "bunx ultracite fix",
          check: "bunx ultracite check",
          typecheck: "tsc --noEmit",
          test: "bun test",
        },
      }),
      "utf-8"
    );

    const agy = createReadyAgyReadiness("gemini-3-pro\tGemini 3 Pro\n");
    const output = createOutputCapture();

    const promptCalls: {
      message: string;
      options: StarterConfigSelectOption[];
      defaultValue: string | undefined;
    }[] = [];

    const prompt: StarterConfigScaffoldPrompt = {
      select: async (message, opts) => {
        promptCalls.push({
          message,
          options: opts.options,
          defaultValue: opts.default,
        });

        return await Promise.resolve("implement-and-ship-isolated");
      },
    };

    const result = await scaffoldStarterConfig({
      cwd: projectRoot,
      resolveConfigLocation: resolveFixedLocation(projectRoot),
      interactive: true,
      prompt,
      agyReadiness: agy.readiness,
      stdout: output.stdout,
      stderr: output.stderr,
    });

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]).toEqual({
      message: "Select default Pipeline",
      defaultValue: "implement-and-ship-isolated",
      options: [
        {
          label: "Isolated (recommended)",
          value: "implement-and-ship-isolated",
          hint: "fresh conversation per Step",
        },
        {
          label: "Shared",
          value: "implement-and-ship-shared",
          hint: "shared conversation + fresh review/verify sub-agents",
        },
      ],
    });
    expect(result.exitCode).toBe(0);
    expect(result.defaultPipeline).toBe("implement-and-ship-isolated");
    expect(result.primaryModel).toBe("gemini-3-pro");
    expect(result.summarizerModel).toBe("gemini-3-pro");
    expect(agy.calls.map((call) => call.method)).toEqual(["discoverModels"]);

    const summary = output.stdoutText();
    expect(summary).toContain(
      [
        "Choose your default Pipeline (both are added to hopper.json; switch anytime via defaultPipeline or --pipeline):",
        "  - implement-and-ship-isolated (isolated): Fresh agent conversation per Step with a Summarizer forwarding Run Context. Best isolation against context drift and predictable per-step context size; slower and uses more tokens across the Run.",
        "  - implement-and-ship-shared (shared): One shared conversation across the Run, while code-review spawns two parallel fresh read-only sub-agents (standards + spec) and verify spawns a fresh sub-agent to verify and fix defects. Faster and uses fewer tokens with full working memory; relies on agy auto-compaction on long Runs.",
      ].join("\n")
    );
    expect(summary).toContain(
      "Auto-selected model (only available): Gemini 3 Pro (gemini-3-pro)"
    );
    expect(summary).toContain("  Pipelines:\n");
    expect(summary).toContain(
      "    implement-and-ship-isolated (isolated) [default]\n    implement-and-ship-shared (shared)"
    );
    expect(summary).toContain("    Primary: gemini-3-pro");
    expect(summary).toContain("    Summarizer (isolated): gemini-3-pro");
    expect(summary).toContain("bun run fix && bun run check");
    expect(summary).toContain("detected");
    expect(summary).toContain("  Workspace:\n");
    expect(summary).toContain(
      "    mode: worktree (baseBranch: auto, cleanup: on-success, requireCleanExit: true)"
    );
    expect(summary).toContain("    setup: bun install (from package.json)");
    expect(summary).toContain("ready-for-agent");
    expect(summary).not.toContain("VS Code");
    expect(output.stderrLines).toEqual([]);

    const rawConfig = await readFile(
      path.join(projectRoot, "hopper.json"),
      "utf-8"
    );

    const writtenConfig = HopperConfigSchema.parse(JSON.parse(rawConfig));
    expect(writtenConfig.defaultPipeline).toBe("implement-and-ship-isolated");
    expect(writtenConfig.workspace).toEqual({
      mode: "worktree",
      baseBranch: { mode: "auto" },
      copyFiles: [],
      setup: {
        mode: "command",
        command: "bun install",
        timeoutSeconds: 300,
      },
      cleanup: "on-success",
      requireCleanExit: true,
    });
  });

  it("prompts for default Pipeline before Primary and Summarizer when 2+ models are returned, defaulting Summarizer to chosen Primary", async () => {
    const projectRoot = await createTempProjectDir();

    const agy = createReadyAgyReadiness(
      "gemini-3-pro\tGemini 3 Pro\ngemini-3-flash\tGemini 3 Flash\n"
    );

    const output = createOutputCapture();

    const promptCalls: {
      message: string;
      options: StarterConfigSelectOption[];
      defaultValue: string | undefined;
    }[] = [];

    const answers = [
      "implement-and-ship-shared",
      "gemini-3-flash",
      "gemini-3-pro",
    ];

    const prompt: StarterConfigScaffoldPrompt = {
      select: async (message, opts) => {
        promptCalls.push({
          message,
          options: opts.options,
          defaultValue: opts.default,
        });
        const next = answers.shift();

        if (next === undefined) {
          throw new Error("Unexpected extra prompt call");
        }

        return await Promise.resolve(next);
      },
    };

    const result = await scaffoldStarterConfig({
      cwd: projectRoot,
      resolveConfigLocation: resolveFixedLocation(projectRoot),
      interactive: true,
      prompt,
      agyReadiness: agy.readiness,
      stdout: output.stdout,
      stderr: output.stderr,
    });

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    expect(promptCalls).toHaveLength(3);
    expect(promptCalls[0]?.message).toBe("Select default Pipeline");
    expect(promptCalls[0]?.defaultValue).toBe("implement-and-ship-isolated");
    expect(promptCalls[1]?.message).toBe("Select Primary model");
    expect(promptCalls[1]?.defaultValue).toBe("gemini-3-pro");
    expect(promptCalls[1]?.options).toEqual([
      { label: "Gemini 3 Pro", value: "gemini-3-pro", hint: "gemini-3-pro" },
      {
        label: "Gemini 3 Flash",
        value: "gemini-3-flash",
        hint: "gemini-3-flash",
      },
    ]);
    expect(promptCalls[2]?.message).toBe(
      "Select Summarizer model (used by implement-and-ship-isolated)"
    );
    expect(promptCalls[2]?.defaultValue).toBe("gemini-3-flash");
    expect(result.defaultPipeline).toBe("implement-and-ship-shared");
    expect(result.primaryModel).toBe("gemini-3-flash");
    expect(result.summarizerModel).toBe("gemini-3-pro");

    const summary = output.stdoutText();
    expect(summary).toContain(
      "    implement-and-ship-isolated (isolated)\n    implement-and-ship-shared (shared) [default]"
    );

    const writtenConfig = HopperConfigSchema.parse(
      JSON.parse(await readFile(path.join(projectRoot, "hopper.json"), "utf-8"))
    );

    expect(writtenConfig.defaultPipeline).toBe("implement-and-ship-shared");
  });

  it("skips only the pre-selected role prompt and validates supplied slugs case-sensitively", async () => {
    const projectRoot = await createTempProjectDir();

    const agy = createReadyAgyReadiness(
      "gemini-3-pro\tGemini 3 Pro\ngemini-3-flash\tGemini 3 Flash\n"
    );

    const output = createOutputCapture();
    const promptedMessages: string[] = [];

    const prompt: StarterConfigScaffoldPrompt = {
      select: async (message) => {
        promptedMessages.push(message);

        return await Promise.resolve("gemini-3-flash");
      },
    };

    const okResult = await scaffoldStarterConfig({
      cwd: projectRoot,
      resolveConfigLocation: resolveFixedLocation(projectRoot),
      interactive: true,
      defaultPipeline: "isolated",
      model: "gemini-3-pro",
      prompt,
      dryRun: true,
      agyReadiness: agy.readiness,
      stdout: output.stdout,
      stderr: output.stderr,
    });

    expect(okResult.ok).toBe(true);
    expect(promptedMessages).toEqual([
      "Select Summarizer model (used by implement-and-ship-isolated)",
    ]);
    expect(output.stdoutText()).not.toContain("Choose your default Pipeline");

    const badOutput = createOutputCapture();

    const badResult = await scaffoldStarterConfig({
      cwd: projectRoot,
      resolveConfigLocation: resolveFixedLocation(projectRoot),
      interactive: false,
      model: "Gemini-3-Pro",
      agyReadiness: agy.readiness,
      stdout: badOutput.stdout,
      stderr: badOutput.stderr,
    });

    expect(badResult.ok).toBe(false);

    if (!badResult.ok && !badResult.cancelled) {
      expect(badResult.exitCode).toBe(1);
      expect(badResult.reason).toBe("invalid-model");
    }

    expect(badOutput.stderrText()).toContain("Gemini-3-Pro");
    expect(badOutput.stderrText()).toContain("agy models");
  });

  it("supports models-only agyCheckMode (calling fetchModels without discoverModels) and non-interactive defaults", async () => {
    const projectRoot = await createTempProjectDir();

    const agy = createReadyAgyReadiness(
      "gemini-3-pro\tGemini 3 Pro\ngemini-3-flash\tGemini 3 Flash\n"
    );

    const output = createOutputCapture();

    const result = await scaffoldStarterConfig({
      cwd: projectRoot,
      resolveConfigLocation: resolveFixedLocation(projectRoot),
      interactive: false,
      agyCheckMode: "models-only",
      agyReadiness: agy.readiness,
      stdout: output.stdout,
      stderr: output.stderr,
    });

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    expect(agy.calls.map((call) => call.method)).toEqual(["fetchModels"]);
    expect(result.primaryModel).toBe("gemini-3-pro");
    expect(result.summarizerModel).toBe("gemini-3-pro");
  });

  it("maps AgyReadinessFailure variants with Setup hints and maps interrupted results to exit 130", async () => {
    const projectRoot = await createTempProjectDir();

    const failureCases = [
      {
        failure: {
          kind: "cli-missing" as const,
          message: "`agy` CLI is not installed or not found on PATH.",
          installHint: "Install agy",
        },
        expectedStderr: ["Install agy", "hopper setup"],
      },
      {
        failure: {
          kind: "cli-off-path" as const,
          detectedPath: "/Users/grace/.local/bin/agy",
          message:
            "`agy` CLI was found at /Users/grace/.local/bin/agy but is not on PATH.",
          pathHint: 'Add to PATH with: export PATH="$HOME/.local/bin:$PATH"',
        },
        expectedStderr: [
          "/Users/grace/.local/bin/agy",
          'export PATH="$HOME/.local/bin:$PATH"',
          "hopper setup",
        ],
      },
      {
        failure: {
          kind: "cli-outdated" as const,
          detail: "unknown flag --status",
          message: "`agy` CLI is outdated: unknown flag --status",
          upgradeHint: "agy >= 1.6.4 is required.",
        },
        expectedStderr: [
          "outdated",
          "agy >= 1.6.4 is required.",
          "hopper setup",
        ],
      },
      {
        failure: {
          kind: "unauthenticated" as const,
          detail: "Not signed in",
          message: "`agy` CLI is not signed in: Not signed in",
          loginHint: "Run `agy login` to sign in to agy.",
        },
        expectedStderr: ["not signed in", "agy login", "hopper setup"],
      },
      {
        failure: {
          kind: "auth-error" as const,
          detail: "auth probe failed",
          message: "Failed to verify `agy` authentication: auth probe failed",
        },
        expectedStderr: ["auth probe failed", "hopper setup"],
      },
      {
        failure: {
          kind: "models-error" as const,
          message: "`agy models` failed with exit code 1: boom",
        },
        expectedStderr: ["agy models", "boom", "hopper setup"],
      },
      {
        failure: {
          kind: "models-parse-error" as const,
          message: "`agy models` returned empty output.",
        },
        expectedStderr: ["empty output", "hopper setup"],
      },
    ];

    await Promise.all(
      failureCases.map(async (testCase) => {
        const out = createOutputCapture();

        const fakeAgy = createFakeAgyReadiness({
          discoverModels: {
            ok: false,
            interrupted: false,
            failure: testCase.failure,
          },
        });

        const res = await scaffoldStarterConfig({
          cwd: projectRoot,
          resolveConfigLocation: resolveFixedLocation(projectRoot),
          interactive: false,
          agyReadiness: fakeAgy.readiness,
          stdout: out.stdout,
          stderr: out.stderr,
        });

        expect(res.ok).toBe(false);

        if (!res.ok && !res.cancelled) {
          expect(res.exitCode).toBe(1);
          expect(res.reason).toBe("agy-unavailable");
        }

        for (const expectedText of testCase.expectedStderr) {
          expect(out.stderrText()).toContain(expectedText);
        }
      })
    );

    const interruptedOut = createOutputCapture();

    const interruptedAgy = createFakeAgyReadiness({
      discoverModels: { ok: false, interrupted: true },
    });

    const interruptedResult = await scaffoldStarterConfig({
      cwd: projectRoot,
      resolveConfigLocation: resolveFixedLocation(projectRoot),
      interactive: false,
      agyReadiness: interruptedAgy.readiness,
      stdout: interruptedOut.stdout,
      stderr: interruptedOut.stderr,
    });

    expect(interruptedResult).toEqual({
      ok: false,
      cancelled: true,
      exitCode: 130,
    });
    expect(interruptedOut.stderrLines).toEqual([]);
  });

  it("exits 130 on Ctrl+C prompt cancellation or AbortSignal", async () => {
    const projectRoot = await createTempProjectDir();

    const agy = createReadyAgyReadiness(
      "gemini-3-pro\tGemini 3 Pro\ngemini-3-flash\tGemini 3 Flash\n"
    );

    const output = createOutputCapture();

    const cancelledPrompt: StarterConfigScaffoldPrompt = {
      select: async () => {
        await Promise.resolve();
        const err = new Error("User cancelled");
        err.name = "PromptCancelledError";

        throw err;
      },
    };

    const promptCancelResult = await scaffoldStarterConfig({
      cwd: projectRoot,
      resolveConfigLocation: resolveFixedLocation(projectRoot),
      interactive: true,
      prompt: cancelledPrompt,
      agyReadiness: agy.readiness,
      stdout: output.stdout,
      stderr: output.stderr,
    });

    expect(promptCancelResult).toEqual({
      ok: false,
      cancelled: true,
      exitCode: 130,
    });

    const controller = new AbortController();
    controller.abort();

    const abortResult = await scaffoldStarterConfig({
      cwd: projectRoot,
      resolveConfigLocation: resolveFixedLocation(projectRoot),
      interactive: false,
      signal: controller.signal,
      agyReadiness: agy.readiness,
      stdout: output.stdout,
      stderr: output.stderr,
    });

    expect(abortResult).toEqual({
      ok: false,
      cancelled: true,
      exitCode: 130,
    });
  });

  it("handles --dry-run with and without conflicts and --force without touching disk", async () => {
    const projectRoot = await createTempProjectDir();
    await writeFile(
      path.join(projectRoot, "hopper.json"),
      '{"existing":true}\n',
      "utf-8"
    );
    const agy = createReadyAgyReadiness("gemini-3-pro\tGemini 3 Pro\n");

    const conflictOutput = createOutputCapture();

    const conflictResult = await scaffoldStarterConfig({
      cwd: projectRoot,
      resolveConfigLocation: resolveFixedLocation(projectRoot),
      dryRun: true,
      force: false,
      interactive: false,
      agyReadiness: agy.readiness,
      stdout: conflictOutput.stdout,
      stderr: conflictOutput.stderr,
    });

    expect(conflictResult.ok).toBe(false);
    expect(conflictResult.exitCode).toBe(1);
    expect(conflictOutput.stdoutText()).toContain("gemini-3-pro");
    expect(conflictOutput.stdoutText()).toContain("overwrite");
    expect(conflictOutput.stdoutText()).toContain("create");
    expect(conflictOutput.stderrText()).toContain("hopper.json");
    expect(conflictOutput.stderrText()).toContain(
      "Re-run with --force to overwrite existing Starter Config files."
    );
    expect(await pathExists(path.join(projectRoot, ".hopper"))).toBe(false);

    const forceOutput = createOutputCapture();

    const forceResult = await scaffoldStarterConfig({
      cwd: projectRoot,
      resolveConfigLocation: resolveFixedLocation(projectRoot),
      dryRun: true,
      force: true,
      interactive: false,
      agyReadiness: agy.readiness,
      stdout: forceOutput.stdout,
      stderr: forceOutput.stderr,
    });

    expect(forceResult.ok).toBe(true);
    expect(forceResult.exitCode).toBe(0);
    expect(forceOutput.stdoutText()).toContain("overwrite");
    expect(forceOutput.stdoutText()).toContain("create");
    expect(forceOutput.stderrLines).toEqual([]);
    expect(await pathExists(path.join(projectRoot, ".hopper"))).toBe(false);
  });

  it("emits targeted warnings when package.json is missing, malformed, or check/typecheck fall back", async () => {
    const projectRoot = await createTempProjectDir();
    await mkdir(projectRoot, { recursive: true });
    await writeFile(
      path.join(projectRoot, "package.json"),
      JSON.stringify({ scripts: { test: "bun test" } }),
      "utf-8"
    );
    const agy = createReadyAgyReadiness("gemini-3-pro\tGemini 3 Pro\n");
    const output = createOutputCapture();

    const result = await scaffoldStarterConfig({
      cwd: projectRoot,
      resolveConfigLocation: resolveFixedLocation(projectRoot),
      dryRun: true,
      interactive: false,
      agyReadiness: agy.readiness,
      stdout: output.stdout,
      stderr: output.stderr,
    });

    expect(result.ok).toBe(true);
    const summary = output.stdoutText();
    expect(summary).toContain("bun run check (fallback)");
    expect(summary).toContain("bun run typecheck (fallback)");
    expect(summary).toContain("bun run test (detected)");
    expect(summary).toContain("Warnings:");
    expect(summary).toContain("package.json");
    expect(summary).toContain("hopper.json");

    const missingPkgRoot = await createTempProjectDir();
    const missingPkgOutput = createOutputCapture();

    const missingPkgResult = await scaffoldStarterConfig({
      cwd: missingPkgRoot,
      resolveConfigLocation: resolveFixedLocation(missingPkgRoot),
      dryRun: true,
      interactive: false,
      agyReadiness: agy.readiness,
      stdout: missingPkgOutput.stdout,
      stderr: missingPkgOutput.stderr,
    });

    expect(missingPkgResult.ok).toBe(true);
    expect(missingPkgOutput.stdoutText()).toContain("No package.json found");
    expect(missingPkgOutput.stdoutText()).toContain("bun test (fallback)");

    const malformedPkgRoot = await createTempProjectDir();
    await writeFile(
      path.join(malformedPkgRoot, "package.json"),
      "{not-valid-json",
      "utf-8"
    );
    const malformedOutput = createOutputCapture();

    const malformedResult = await scaffoldStarterConfig({
      cwd: malformedPkgRoot,
      resolveConfigLocation: resolveFixedLocation(malformedPkgRoot),
      dryRun: true,
      interactive: false,
      agyReadiness: agy.readiness,
      stdout: malformedOutput.stdout,
      stderr: malformedOutput.stderr,
    });

    expect(malformedResult.ok).toBe(true);
    expect(malformedOutput.stdoutText()).toContain("Could not parse");

    const unreadablePkgRoot = await createTempProjectDir();
    const unreadableOutput = createOutputCapture();

    const unreadableResult = await scaffoldStarterConfig({
      cwd: unreadablePkgRoot,
      resolveConfigLocation: resolveFixedLocation(unreadablePkgRoot),
      dryRun: true,
      interactive: false,
      readPackageJsonFile: async () => {
        await Promise.resolve();
        const err = new Error("EACCES: permission denied");
        throw err;
      },
      agyReadiness: agy.readiness,
      stdout: unreadableOutput.stdout,
      stderr: unreadableOutput.stderr,
    });

    expect(unreadableResult.ok).toBe(true);
    expect(unreadableOutput.stdoutText()).toContain("Could not read");
    expect(unreadableOutput.stdoutText()).toContain("EACCES");
  });

  it("validates --summarizer-model case-sensitively and skips only Summarizer prompt when pre-selected", async () => {
    const projectRoot = await createTempProjectDir();

    const agy = createReadyAgyReadiness(
      "gemini-3-pro\tGemini 3 Pro\ngemini-3-flash\tGemini 3 Flash\n"
    );

    const output = createOutputCapture();
    const promptedMessages: string[] = [];

    const result = await scaffoldStarterConfig({
      cwd: projectRoot,
      resolveConfigLocation: resolveFixedLocation(projectRoot),
      interactive: true,
      defaultPipeline: "isolated",
      summarizerModel: "gemini-3-flash",
      prompt: {
        select: async (message) => {
          promptedMessages.push(message);

          return await Promise.resolve("gemini-3-pro");
        },
      },
      dryRun: true,
      agyReadiness: agy.readiness,
      stdout: output.stdout,
      stderr: output.stderr,
    });

    expect(result.ok).toBe(true);
    expect(promptedMessages).toEqual(["Select Primary model"]);

    const badSumOutput = createOutputCapture();

    const badSumResult = await scaffoldStarterConfig({
      cwd: projectRoot,
      resolveConfigLocation: resolveFixedLocation(projectRoot),
      interactive: false,
      summarizerModel: "GEMINI-3-FLASH",
      agyReadiness: agy.readiness,
      stdout: badSumOutput.stdout,
      stderr: badSumOutput.stderr,
    });

    expect(badSumResult.ok).toBe(false);
    expect(badSumResult.exitCode).toBe(1);
    expect(badSumOutput.stderrText()).toContain("GEMINI-3-FLASH");
  });

  it("refuses conflicts without --force in normal write mode and writes zero bytes", async () => {
    const projectRoot = await createTempProjectDir();
    await writeFile(
      path.join(projectRoot, "hopper.json"),
      '{"existing":true}\n',
      "utf-8"
    );
    const agy = createReadyAgyReadiness("gemini-3-pro\tGemini 3 Pro\n");
    const output = createOutputCapture();

    const result = await scaffoldStarterConfig({
      cwd: projectRoot,
      resolveConfigLocation: resolveFixedLocation(projectRoot),
      force: false,
      interactive: false,
      agyReadiness: agy.readiness,
      stdout: output.stdout,
      stderr: output.stderr,
    });

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(agy.calls).toEqual([]);
    expect(output.stderrText()).toContain("hopper.json");
    expect(output.stderrText()).toContain(
      "Re-run with --force to overwrite existing Starter Config files."
    );
    expect(await pathExists(path.join(projectRoot, ".hopper"))).toBe(false);
  });

  it("reuses resolveHopperConfigLocation(cwd) by default when resolveConfigLocation is omitted", async () => {
    const projectRoot = await createTempProjectDir();
    const agy = createReadyAgyReadiness("gemini-3-pro\tGemini 3 Pro\n");
    const output = createOutputCapture();

    const result = await scaffoldStarterConfig({
      cwd: projectRoot,
      dryRun: true,
      interactive: false,
      agyReadiness: agy.readiness,
      stdout: output.stdout,
      stderr: output.stderr,
    });

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    expect(result.projectRoot).toBe(path.resolve(projectRoot));
    expect(result.configPath).toBe(
      path.join(path.resolve(projectRoot), "hopper.json")
    );
  });

  it("validates defaultPipeline fail-fast before location, conflict, or agy calls", async () => {
    const projectRoot = await createTempProjectDir();
    await writeFile(
      path.join(projectRoot, "hopper.json"),
      '{"existing":true}\n',
      "utf-8"
    );
    const agy = createReadyAgyReadiness("gemini-3-pro\tGemini 3 Pro\n");
    const output = createOutputCapture();
    let resolveLocationCalled = false;

    const result = await scaffoldStarterConfig({
      cwd: projectRoot,
      defaultPipeline: "Shared",
      interactive: false,
      resolveConfigLocation: async () => {
        resolveLocationCalled = true;

        return await resolveFixedLocation(projectRoot)();
      },
      agyReadiness: agy.readiness,
      stdout: output.stdout,
      stderr: output.stderr,
    });

    expect(result.ok).toBe(false);

    if (!result.ok && !result.cancelled) {
      expect(result.exitCode).toBe(1);
      expect(result.reason).toBe("invalid-default-pipeline");
    }

    expect(resolveLocationCalled).toBe(false);
    expect(agy.calls).toEqual([]);
    expect(output.stdoutLines).toEqual([]);
    expect(output.stderrText()).toContain("Shared");
    expect(output.stderrText()).toContain("isolated");
    expect(output.stderrText()).toContain("implement-and-ship-isolated");
    expect(output.stderrText()).toContain("shared");
    expect(output.stderrText()).toContain("implement-and-ship-shared");
  });

  it("accepts all 4 defaultPipeline aliases/full names and skips trade-offs and prompt when provided", async () => {
    const cases: {
      input: string;
      expected: "implement-and-ship-isolated" | "implement-and-ship-shared";
    }[] = [
      { input: "isolated", expected: "implement-and-ship-isolated" },
      {
        input: "implement-and-ship-isolated",
        expected: "implement-and-ship-isolated",
      },
      { input: "shared", expected: "implement-and-ship-shared" },
      {
        input: "implement-and-ship-shared",
        expected: "implement-and-ship-shared",
      },
    ];

    await Promise.all(
      cases.map(async (testCase) => {
        const projectRoot = await createTempProjectDir();
        const agy = createReadyAgyReadiness("gemini-3-pro\tGemini 3 Pro\n");
        const output = createOutputCapture();
        let selectCalled = false;

        const result = await scaffoldStarterConfig({
          cwd: projectRoot,
          resolveConfigLocation: resolveFixedLocation(projectRoot),
          interactive: true,
          defaultPipeline: testCase.input,
          prompt: {
            select: async () => {
              await Promise.resolve();
              selectCalled = true;

              throw new Error(
                "Should not prompt when defaultPipeline is provided and only 1 model exists"
              );
            },
          },
          agyReadiness: agy.readiness,
          stdout: output.stdout,
          stderr: output.stderr,
        });

        expect(result.ok).toBe(true);

        if (!result.ok) {
          return;
        }

        expect(selectCalled).toBe(false);
        expect(result.defaultPipeline).toBe(testCase.expected);
        expect(output.stdoutText()).not.toContain(
          "Choose your default Pipeline"
        );

        const writtenConfig = HopperConfigSchema.parse(
          JSON.parse(
            await readFile(path.join(projectRoot, "hopper.json"), "utf-8")
          )
        );

        expect(writtenConfig.defaultPipeline).toBe(testCase.expected);
      })
    );
  });

  it("exits 130 on Ctrl+C during default Pipeline selection even when only 1 model exists", async () => {
    const projectRoot = await createTempProjectDir();
    const agy = createReadyAgyReadiness("gemini-3-pro\tGemini 3 Pro\n");
    const output = createOutputCapture();
    const promptedMessages: string[] = [];

    const result = await scaffoldStarterConfig({
      cwd: projectRoot,
      resolveConfigLocation: resolveFixedLocation(projectRoot),
      interactive: true,
      prompt: {
        select: async (message) => {
          promptedMessages.push(message);
          await Promise.resolve();
          const err = new Error("User cancelled");
          err.name = "PromptCancelledError";

          throw err;
        },
      },
      agyReadiness: agy.readiness,
      stdout: output.stdout,
      stderr: output.stderr,
    });

    expect(promptedMessages).toEqual(["Select default Pipeline"]);
    expect(result).toEqual({
      ok: false,
      cancelled: true,
      exitCode: 130,
    });
  });

  it("formats Pipelines summary section between Files and Models with [default] marker", () => {
    const baseInput = {
      dryRun: false,
      projectRoot: "/repo",
      primaryModel: "gemini-3-pro",
      summarizerModel: "gemini-3-flash",
      plan: [
        {
          relativePath: ".hopper/prompts/implement.md",
          absolutePath: "/repo/.hopper/prompts/implement.md",
          content: "",
          kind: "prompt" as const,
          action: "create" as const,
        },
        {
          relativePath: "hopper.json",
          absolutePath: "/repo/hopper.json",
          content: "",
          kind: "config" as const,
          action: "create" as const,
        },
      ],
      scriptDetection: {
        packageJson: {
          status: "ok" as const,
          packageJsonPath: "/repo/package.json",
        },
        scripts: {
          check: {
            command: "bun run check",
            source: "detected" as const,
            matchedScripts: ["check"],
          },
          typecheck: {
            command: "bun run typecheck",
            source: "detected" as const,
            matchedScripts: ["typecheck"],
          },
          test: {
            command: "bun test",
            source: "detected" as const,
            matchedScripts: ["test"],
          },
          finalChecksCommand: "bun run check && bun run typecheck && bun test",
        },
        warnings: [],
      },
      workspaceSetup: {
        setup: {
          mode: "command" as const,
          command: "bun install --frozen-lockfile",
          timeoutSeconds: 300,
        },
        detectedFile: "bun.lock",
      },
    };

    const isolatedSummary = formatStarterConfigSummary({
      ...baseInput,
      defaultPipeline: "implement-and-ship-isolated",
    });

    const sharedSummary = formatStarterConfigSummary({
      ...baseInput,
      defaultPipeline: "implement-and-ship-shared",
      workspaceSetup: {
        setup: { mode: "none" },
        detectedFile: null,
      },
    });

    expect(isolatedSummary).toContain(
      [
        "    create    hopper.json",
        "  Pipelines:",
        "    implement-and-ship-isolated (isolated) [default]",
        "    implement-and-ship-shared (shared)",
        "  Models:",
        "    Primary: gemini-3-pro",
        "    Summarizer (isolated): gemini-3-flash",
      ].join("\n")
    );

    expect(isolatedSummary).toContain(
      [
        "  Workspace:",
        "    mode: worktree (baseBranch: auto, cleanup: on-success, requireCleanExit: true)",
        "    setup: bun install --frozen-lockfile (from bun.lock)",
      ].join("\n")
    );

    expect(sharedSummary).toContain(
      [
        "    create    hopper.json",
        "  Pipelines:",
        "    implement-and-ship-isolated (isolated)",
        "    implement-and-ship-shared (shared) [default]",
        "  Models:",
        "    Primary: gemini-3-pro",
        "    Summarizer (isolated): gemini-3-flash",
      ].join("\n")
    );

    expect(sharedSummary).toContain(
      [
        "  Workspace:",
        "    mode: worktree (baseBranch: auto, cleanup: on-success, requireCleanExit: true)",
        "    setup: none",
      ].join("\n")
    );
  });

  it("scaffolds worktree workspace with lockfile-detected setup command into hopper.json", async () => {
    const projectRoot = await createTempProjectDir();
    await writeFile(path.join(projectRoot, "pnpm-lock.yaml"), "", "utf-8");
    await writeFile(
      path.join(projectRoot, "package.json"),
      JSON.stringify({
        scripts: { check: "pnpm lint", typecheck: "tsc", test: "vitest" },
      }),
      "utf-8"
    );

    const agy = createReadyAgyReadiness("gemini-3-pro\tGemini 3 Pro\n");
    const output = createOutputCapture();

    const result = await scaffoldStarterConfig({
      cwd: projectRoot,
      resolveConfigLocation: resolveFixedLocation(projectRoot),
      interactive: false,
      agyReadiness: agy.readiness,
      stdout: output.stdout,
      stderr: output.stderr,
    });

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    expect(result.workspaceSetup).toEqual({
      setup: {
        mode: "command",
        command: "pnpm install --frozen-lockfile",
        timeoutSeconds: 300,
      },
      detectedFile: "pnpm-lock.yaml",
    });

    expect(output.stdoutText()).toContain(
      "    setup: pnpm install --frozen-lockfile (from pnpm-lock.yaml)"
    );

    const writtenConfig = HopperConfigSchema.parse(
      JSON.parse(await readFile(path.join(projectRoot, "hopper.json"), "utf-8"))
    );

    expect(writtenConfig.workspace).toEqual({
      mode: "worktree",
      baseBranch: { mode: "auto" },
      copyFiles: [],
      setup: {
        mode: "command",
        command: "pnpm install --frozen-lockfile",
        timeoutSeconds: 300,
      },
      cleanup: "on-success",
      requireCleanExit: true,
    });
  });

  it("overwrites the 8-prompt manifest and hopper.json with --force while leaving legacy shared prompt files untouched", async () => {
    const projectRoot = await createTempProjectDir();

    await mkdir(path.join(projectRoot, ".hopper", "prompts"), {
      recursive: true,
    });
    await writeFile(
      path.join(projectRoot, "hopper.json"),
      '{"legacy":true}\n',
      "utf-8"
    );
    await writeFile(
      path.join(projectRoot, ".hopper", "prompts", "code-review-shared.md"),
      "# Legacy code-review-shared\n",
      "utf-8"
    );
    await writeFile(
      path.join(projectRoot, ".hopper", "prompts", "verify-shared.md"),
      "# Legacy verify-shared\n",
      "utf-8"
    );

    const agy = createReadyAgyReadiness("gemini-3-pro\tGemini 3 Pro\n");
    const output = createOutputCapture();

    const result = await scaffoldStarterConfig({
      cwd: projectRoot,
      resolveConfigLocation: resolveFixedLocation(projectRoot),
      interactive: false,
      force: true,
      agyReadiness: agy.readiness,
      stdout: output.stdout,
      stderr: output.stderr,
    });

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    expect(result.plan).toHaveLength(9);
    expect(
      await readFile(
        path.join(projectRoot, ".hopper", "prompts", "code-review-shared.md"),
        "utf-8"
      )
    ).toBe("# Legacy code-review-shared\n");
    expect(
      await readFile(
        path.join(projectRoot, ".hopper", "prompts", "verify-shared.md"),
        "utf-8"
      )
    ).toBe("# Legacy verify-shared\n");
    expect(
      await readFile(
        path.join(
          projectRoot,
          ".hopper",
          "prompts",
          "review-and-fix-shared.md"
        ),
        "utf-8"
      )
    ).toContain("# Review and Address Findings (Shared)");
  });
});
