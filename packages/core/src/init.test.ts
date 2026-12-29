import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { parseAgyModelsOutput } from "./agy-readiness.ts";
import { initCommand } from "./commands/init.ts";
import { HopperConfigSchema } from "./hopper-config-schema.ts";
import { executeInit } from "./init.ts";
import type { InitPrompt } from "./init.ts";
import { createFakeAgyReadiness } from "./testing/fake-agy-readiness.ts";

const tempDirs: string[] = [];

const createTempDir = async (prefix = "hopper-init-test-"): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);

  return dir;
};

const createTempGitRepo = async (): Promise<string> => {
  const dir = await createTempDir("hopper-init-git-");
  await mkdir(path.join(dir, ".git"), { recursive: true });

  return dir;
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

const TWO_MODELS_OUTPUT = [
  "gemini-4-neon-high\tGemini Neon (High)",
  "gemini-helium-low\tGemini Helium (Low)",
].join("\n");

const createReadyAgyReadiness = (modelsStdout: string = TWO_MODELS_OUTPUT) => {
  const parsed = parseAgyModelsOutput(modelsStdout);

  if (!parsed.ok) {
    throw new Error(`Invalid test models fixture: ${parsed.reason}`);
  }

  const fake = createFakeAgyReadiness({
    discoverModels: {
      ok: true,
      models: parsed.models,
      slugs: parsed.slugs,
    },
  });

  return {
    agyReadiness: fake.readiness,
  };
};

const createCancelledPromptError = (): Error => {
  const error = new Error("Prompt cancelled");
  error.name = "PromptCancelledError";

  return error;
};

afterEach(async () => {
  const dirsToRemove = tempDirs.splice(0);
  await Promise.all(
    dirsToRemove.map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    })
  );
});

describe("executeInit positional arguments and non-TTY contracts", () => {
  it("rejects unexpected positional arguments fast with exit 1 and a clear usage message", async () => {
    const output = createOutputCapture();
    const fakeAgy = createFakeAgyReadiness();

    const result = await executeInit(
      ["./some-dir"],
      { yes: true },
      {
        stdinIsTTY: false,
        stdout: output.stdout,
        stderr: output.stderr,
        agyReadiness: fakeAgy.readiness,
      }
    );

    expect(result.exitCode).toBe(1);
    expect(fakeAgy.calls).toEqual([]);
    expect(output.stderrText()).toContain("./some-dir");
    expect(output.stderrText()).toContain("hopper init");
    expect(output.stderrText()).toContain("[--default-pipeline <name>]");
  });

  it("exits 1 with an actionable hint in non-TTY mode when --yes is omitted for writes", async () => {
    const repoDir = await createTempGitRepo();
    const output = createOutputCapture();

    const result = await executeInit(
      [],
      {},
      {
        cwd: repoDir,
        stdinIsTTY: false,
        stdout: output.stdout,
        stderr: output.stderr,
        ...createReadyAgyReadiness(),
      }
    );

    expect(result.exitCode).toBe(1);
    expect(output.stderrText()).toContain("--yes");
    expect(output.stderrText()).toContain("--dry-run");
  });

  it("allows --dry-run in non-TTY mode without requiring --yes and writes nothing to disk", async () => {
    const repoDir = await createTempGitRepo();
    const output = createOutputCapture();

    const result = await executeInit(
      [],
      { dryRun: true },
      {
        cwd: repoDir,
        stdinIsTTY: false,
        stdout: output.stdout,
        stderr: output.stderr,
        ...createReadyAgyReadiness(),
      }
    );

    expect(result.exitCode).toBe(0);
    expect(output.stdoutText()).toContain("Starter Config dry run");
    expect(output.stdoutText()).toContain(
      "implement-and-ship-isolated (isolated) [default]"
    );
    expect(output.stdoutText()).toContain("gemini-4-neon-high");
    expect(await Bun.file(path.join(repoDir, "hopper.json")).exists()).toBe(
      false
    );

    const ttyYesOutput = createOutputCapture();
    let ttyYesSelectCalled = false;

    const ttyYesResult = await executeInit(
      [],
      { dryRun: true, yes: true },
      {
        cwd: repoDir,
        stdinIsTTY: true,
        prompt: {
          confirm: async () => await Promise.resolve(true),
          select: async () => {
            ttyYesSelectCalled = true;

            return await Promise.resolve("gemini-4-neon-high");
          },
        },
        stdout: ttyYesOutput.stdout,
        stderr: ttyYesOutput.stderr,
        ...createReadyAgyReadiness(),
      }
    );

    expect(ttyYesResult.exitCode).toBe(0);
    expect(ttyYesSelectCalled).toBe(false);
    expect(ttyYesOutput.stdoutText()).toContain(
      "implement-and-ship-isolated (isolated) [default]"
    );
    expect(ttyYesOutput.stdoutText()).not.toContain(
      "Choose your default Pipeline"
    );
  });

  it("coerces undefined process.stdin.isTTY to interactive=false for --dry-run", async () => {
    const repoDir = await createTempGitRepo();
    const output = createOutputCapture();
    let observedInteractive: boolean | undefined;

    const originalDescriptor = Object.getOwnPropertyDescriptor(
      process.stdin,
      "isTTY"
    );

    Object.defineProperty(process.stdin, "isTTY", {
      value: undefined,
      configurable: true,
    });

    try {
      const result = await executeInit(
        [],
        { dryRun: true },
        {
          cwd: repoDir,
          stdout: output.stdout,
          stderr: output.stderr,
          scaffold: async (scaffoldOptions) => {
            observedInteractive = scaffoldOptions?.interactive;

            return await Promise.resolve({
              ok: true,
              exitCode: 0,
              dryRun: true,
              projectRoot: repoDir,
              configPath: path.join(repoDir, "hopper.json"),
              defaultPipeline: "implement-and-ship-isolated" as const,
              primaryModel: "gemini-4-neon-high",
              summarizerModel: "gemini-4-neon-high",
              plan: [],
              scriptDetection: {
                packageJson: {
                  status: "missing" as const,
                  packageJsonPath: path.join(repoDir, "package.json"),
                },
                scripts: {
                  check: {
                    command: "bun run check",
                    source: "fallback" as const,
                    matchedScripts: [],
                  },
                  typecheck: {
                    command: "bun run typecheck",
                    source: "fallback" as const,
                    matchedScripts: [],
                  },
                  test: {
                    command: "bun test",
                    source: "fallback" as const,
                    matchedScripts: [],
                  },
                  finalChecksCommand:
                    "bun run check && bun run typecheck && bun test",
                },
                warnings: [],
              },
              workspaceSetup: {
                setup: { mode: "none" as const },
                detectedFile: null,
              },
            });
          },
        }
      );

      expect(result.exitCode).toBe(0);
      expect(observedInteractive).toBe(false);
    } finally {
      if (originalDescriptor === undefined) {
        Reflect.deleteProperty(process.stdin, "isTTY");
      } else {
        Object.defineProperty(process.stdin, "isTTY", originalDescriptor);
      }
    }
  });

  it("scaffolds Starter Config in non-TTY mode when --yes is passed", async () => {
    const repoDir = await createTempGitRepo();
    await writeFile(path.join(repoDir, "bun.lock"), "", "utf-8");
    await writeFile(
      path.join(repoDir, "package.json"),
      JSON.stringify({
        scripts: {
          fix: "ultracite fix",
          check: "ultracite check",
          typecheck: "bun check",
          test: "bun test",
        },
      })
    );
    const output = createOutputCapture();

    const result = await executeInit(
      [],
      { yes: true },
      {
        cwd: repoDir,
        stdinIsTTY: false,
        stdout: output.stdout,
        stderr: output.stderr,
        ...createReadyAgyReadiness(),
      }
    );

    expect(result.exitCode).toBe(0);
    expect(output.stdoutText()).toContain("Starter Config created");
    expect(output.stdoutText()).toContain(
      "    mode: worktree (baseBranch: auto, cleanup: on-success, requireCleanExit: true)"
    );
    expect(output.stdoutText()).toContain(
      "    setup: bun install --frozen-lockfile (from bun.lock)"
    );

    const writtenConfig = HopperConfigSchema.parse(
      JSON.parse(await readFile(path.join(repoDir, "hopper.json"), "utf-8"))
    );

    expect(writtenConfig.defaultPipeline).toBe("implement-and-ship-isolated");
    expect(writtenConfig.workspace).toEqual({
      mode: "worktree",
      baseBranch: { mode: "auto" },
      copyFiles: [],
      setup: {
        mode: "command",
        command: "bun install --frozen-lockfile",
        timeoutSeconds: 300,
      },
      cleanup: "on-success",
      requireCleanExit: true,
    });

    const firstStep =
      writtenConfig.pipelines["implement-and-ship-isolated"]?.steps[0];

    expect(firstStep?.type).toBe("prompt");

    if (firstStep?.type === "prompt") {
      expect(firstStep.model).toBe("gemini-4-neon-high");
    }
  });
});

describe("executeInit outside-git warning and confirmation", () => {
  it("warns and requires explicit confirmation with default false in interactive mode, exiting 0 cleanly without writing on decline", async () => {
    const nonGitDir = await createTempDir("hopper-init-nogit-");
    const output = createOutputCapture();
    const confirmCalls: { message: string; defaultValue?: boolean }[] = [];

    const prompt: InitPrompt = {
      confirm: async (message, opts) => {
        confirmCalls.push({ message, defaultValue: opts?.default });

        return await Promise.resolve(false);
      },
      select: async () => await Promise.resolve("gemini-4-neon-high"),
    };

    const result = await executeInit(
      [],
      {},
      {
        cwd: nonGitDir,
        stdinIsTTY: true,
        prompt,
        stdout: output.stdout,
        stderr: output.stderr,
        ...createReadyAgyReadiness(),
      }
    );

    expect(result.exitCode).toBe(0);
    expect(output.stdoutText()).toContain(
      `Not inside a git repository — Hopper will scaffold into ${path.resolve(nonGitDir)}.`
    );
    expect(confirmCalls).toHaveLength(1);
    expect(confirmCalls[0]?.defaultValue).toBe(false);
    expect(await Bun.file(path.join(nonGitDir, "hopper.json")).exists()).toBe(
      false
    );
  });

  it("proceeds with scaffolding outside git when interactive confirmation is accepted", async () => {
    const nonGitDir = await createTempDir("hopper-init-nogit-accept-");
    const output = createOutputCapture();
    const selectCalls: string[] = [];

    const prompt: InitPrompt = {
      confirm: async () => await Promise.resolve(true),
      select: async (message) => {
        selectCalls.push(message);

        if (selectCalls.length === 1) {
          return await Promise.resolve("implement-and-ship-isolated");
        }

        return await Promise.resolve(
          selectCalls.length === 2 ? "gemini-4-neon-high" : "gemini-helium-low"
        );
      },
    };

    const result = await executeInit(
      [],
      {},
      {
        cwd: nonGitDir,
        stdinIsTTY: true,
        prompt,
        stdout: output.stdout,
        stderr: output.stderr,
        ...createReadyAgyReadiness(),
      }
    );

    expect(result.exitCode).toBe(0);
    expect(output.stdoutText()).toContain(
      `Not inside a git repository — Hopper will scaffold into ${path.resolve(nonGitDir)}.`
    );
    expect(selectCalls).toEqual([
      "Select default Pipeline",
      "Select Primary model",
      "Select Summarizer model (used by implement-and-ship-isolated)",
    ]);
    expect(await Bun.file(path.join(nonGitDir, "hopper.json")).exists()).toBe(
      true
    );
  });

  it("prints outside-git warning and proceeds without prompting under --yes and --dry-run", async () => {
    const nonGitDir = await createTempDir("hopper-init-nogit-flags-");
    const dryRunOutput = createOutputCapture();
    let confirmCalled = false;

    const dryRunSelectCalls: string[] = [];

    const prompt: InitPrompt = {
      confirm: async () => {
        confirmCalled = true;

        return await Promise.resolve(false);
      },
      select: async (message) => {
        dryRunSelectCalls.push(message);

        if (message === "Select default Pipeline") {
          return await Promise.resolve("implement-and-ship-isolated");
        }

        return await Promise.resolve("gemini-4-neon-high");
      },
    };

    const dryRunResult = await executeInit(
      [],
      { dryRun: true },
      {
        cwd: nonGitDir,
        stdinIsTTY: true,
        prompt,
        stdout: dryRunOutput.stdout,
        stderr: dryRunOutput.stderr,
        ...createReadyAgyReadiness(),
      }
    );

    expect(dryRunResult.exitCode).toBe(0);
    expect(confirmCalled).toBe(false);
    expect(dryRunSelectCalls).toEqual([
      "Select default Pipeline",
      "Select Primary model",
      "Select Summarizer model (used by implement-and-ship-isolated)",
    ]);
    expect(dryRunOutput.stdoutText()).toContain(
      `Not inside a git repository — Hopper will scaffold into ${path.resolve(nonGitDir)}.`
    );

    const yesOutput = createOutputCapture();

    const yesResult = await executeInit(
      [],
      { yes: true },
      {
        cwd: nonGitDir,
        stdinIsTTY: false,
        prompt,
        stdout: yesOutput.stdout,
        stderr: yesOutput.stderr,
        ...createReadyAgyReadiness(),
      }
    );

    expect(yesResult.exitCode).toBe(0);
    expect(confirmCalled).toBe(false);
    expect(yesOutput.stdoutText()).toContain(
      `Not inside a git repository — Hopper will scaffold into ${path.resolve(nonGitDir)}.`
    );
    expect(await Bun.file(path.join(nonGitDir, "hopper.json")).exists()).toBe(
      true
    );
  });
});

describe("executeInit flag pass-through and cancellation", () => {
  it("passes --model, --summarizer-model, and --force through to scaffolding", async () => {
    const repoDir = await createTempGitRepo();
    await writeFile(path.join(repoDir, "hopper.json"), '{"old": true}\n');
    const output = createOutputCapture();

    const conflictResult = await executeInit(
      [],
      {
        yes: true,
        model: "gemini-4-neon-high",
        summarizerModel: "gemini-helium-low",
      },
      {
        cwd: repoDir,
        stdinIsTTY: false,
        stdout: output.stdout,
        stderr: output.stderr,
        ...createReadyAgyReadiness(),
      }
    );

    expect(conflictResult.exitCode).toBe(1);
    expect(output.stderrText()).toContain("--force");

    const forceOutput = createOutputCapture();

    const forceResult = await executeInit(
      [],
      {
        yes: true,
        force: true,
        model: "gemini-4-neon-high",
        summarizerModel: "gemini-helium-low",
      },
      {
        cwd: repoDir,
        stdinIsTTY: false,
        stdout: forceOutput.stdout,
        stderr: forceOutput.stderr,
        ...createReadyAgyReadiness(),
      }
    );

    expect(forceResult.exitCode).toBe(0);

    const writtenConfig = HopperConfigSchema.parse(
      JSON.parse(await readFile(path.join(repoDir, "hopper.json"), "utf-8"))
    );

    const pipeline = writtenConfig.pipelines["implement-and-ship-isolated"];
    const firstStep = pipeline?.steps[0];
    expect(pipeline?.conversation).toBe("isolated");
    expect(firstStep?.type).toBe("prompt");

    if (
      pipeline?.conversation === "isolated" &&
      firstStep?.type === "prompt" &&
      "addToContext" in firstStep
    ) {
      expect(firstStep.model).toBe("gemini-4-neon-high");
      expect(firstStep.addToContext).toEqual({
        mode: "summarize",
        model: "gemini-helium-low",
        timeoutSeconds: 120,
      });
    }
  });

  it("handles PromptCancelledError during outside-git confirmation with exit 130", async () => {
    const nonGitDir = await createTempDir("hopper-init-cancel-confirm-");
    const output = createOutputCapture();

    const prompt: InitPrompt = {
      confirm: async () => await Promise.reject(createCancelledPromptError()),
      select: async () => await Promise.resolve("gemini-4-neon-high"),
    };

    const result = await executeInit(
      [],
      {},
      {
        cwd: nonGitDir,
        stdinIsTTY: true,
        prompt,
        stdout: output.stdout,
        stderr: output.stderr,
        ...createReadyAgyReadiness(),
      }
    );

    expect(result.exitCode).toBe(130);
  });

  it("handles PromptCancelledError during model selection and pre-aborted signal with exit 130", async () => {
    const repoDir = await createTempGitRepo();
    const output = createOutputCapture();

    const prompt: InitPrompt = {
      confirm: async () => await Promise.resolve(true),
      select: async () => await Promise.reject(createCancelledPromptError()),
    };

    const promptCancelResult = await executeInit(
      [],
      {},
      {
        cwd: repoDir,
        stdinIsTTY: true,
        prompt,
        stdout: output.stdout,
        stderr: output.stderr,
        ...createReadyAgyReadiness(),
      }
    );

    expect(promptCancelResult.exitCode).toBe(130);

    const abortController = new AbortController();
    abortController.abort();

    const abortResult = await executeInit(
      [],
      { yes: true },
      {
        cwd: repoDir,
        stdinIsTTY: false,
        signal: abortController.signal,
        stdout: output.stdout,
        stderr: output.stderr,
        ...createReadyAgyReadiness(),
      }
    );

    expect(abortResult.exitCode).toBe(130);
  });

  it("exposes initCommand with exact flags and no --dir flag", () => {
    expect(initCommand.name).toBe("init");
    expect(Object.keys(initCommand.options ?? {}).toSorted()).toEqual([
      "default-pipeline",
      "dry-run",
      "force",
      "model",
      "summarizer-model",
      "yes",
    ]);
    expect(initCommand.options?.yes?.short).toBe("y");
  });

  it("supports --default-pipeline aliases and full names in non-interactive mode", async () => {
    const cases: {
      flag: string;
      expected: "implement-and-ship-isolated" | "implement-and-ship-shared";
    }[] = [
      { flag: "isolated", expected: "implement-and-ship-isolated" },
      {
        flag: "implement-and-ship-isolated",
        expected: "implement-and-ship-isolated",
      },
      { flag: "shared", expected: "implement-and-ship-shared" },
      {
        flag: "implement-and-ship-shared",
        expected: "implement-and-ship-shared",
      },
    ];

    await Promise.all(
      cases.map(async (testCase) => {
        const repoDir = await createTempGitRepo();
        const output = createOutputCapture();

        const result = await executeInit(
          [],
          { yes: true, defaultPipeline: testCase.flag },
          {
            cwd: repoDir,
            stdinIsTTY: false,
            stdout: output.stdout,
            stderr: output.stderr,
            ...createReadyAgyReadiness(),
          }
        );

        expect(result.exitCode).toBe(0);

        const writtenConfig = HopperConfigSchema.parse(
          JSON.parse(await readFile(path.join(repoDir, "hopper.json"), "utf-8"))
        );

        expect(writtenConfig.defaultPipeline).toBe(testCase.expected);
      })
    );
  });

  it("validates --default-pipeline fail-fast before outside-git, conflict, or agy checks", async () => {
    const nonGitDir = await createTempDir("hopper-init-invalid-pipeline-");
    await writeFile(path.join(nonGitDir, "hopper.json"), '{"old":true}\n');
    const output = createOutputCapture();
    let findGitRootCalled = false;
    const fakeAgy = createFakeAgyReadiness();

    const result = await executeInit(
      [],
      { yes: true, defaultPipeline: "invalid" },
      {
        cwd: nonGitDir,
        stdinIsTTY: false,
        stdout: output.stdout,
        stderr: output.stderr,
        findGitRoot: async () => {
          findGitRootCalled = true;

          return await Promise.resolve(null);
        },
        agyReadiness: fakeAgy.readiness,
      }
    );

    expect(result.exitCode).toBe(1);
    expect(findGitRootCalled).toBe(false);
    expect(fakeAgy.calls).toEqual([]);
    expect(output.stdoutLines).toEqual([]);
    expect(output.stderrText()).toContain("invalid");
    expect(output.stderrText()).toContain("isolated");
    expect(output.stderrText()).toContain("implement-and-ship-isolated");
    expect(output.stderrText()).toContain("shared");
    expect(output.stderrText()).toContain("implement-and-ship-shared");
  });

  it("skips default Pipeline prompt when --default-pipeline is passed in TTY and skips all prompts when models are also provided", async () => {
    const repoDir = await createTempGitRepo();
    const partialOutput = createOutputCapture();
    const partialSelectMessages: string[] = [];

    const partialResult = await executeInit(
      [],
      { dryRun: true, defaultPipeline: "shared" },
      {
        cwd: repoDir,
        stdinIsTTY: true,
        prompt: {
          confirm: async () => await Promise.resolve(true),
          select: async (message) => {
            partialSelectMessages.push(message);

            return await Promise.resolve("gemini-4-neon-high");
          },
        },
        stdout: partialOutput.stdout,
        stderr: partialOutput.stderr,
        ...createReadyAgyReadiness(),
      }
    );

    expect(partialResult.exitCode).toBe(0);
    expect(partialSelectMessages).toEqual([
      "Select Primary model",
      "Select Summarizer model (used by implement-and-ship-isolated)",
    ]);
    expect(partialOutput.stdoutText()).not.toContain(
      "Choose your default Pipeline"
    );
    expect(partialOutput.stdoutText()).toContain(
      "implement-and-ship-shared (shared) [default]"
    );

    const fullOutput = createOutputCapture();
    let fullSelectCalled = false;

    const fullResult = await executeInit(
      [],
      {
        dryRun: true,
        defaultPipeline: "shared",
        model: "gemini-4-neon-high",
        summarizerModel: "gemini-helium-low",
      },
      {
        cwd: repoDir,
        stdinIsTTY: true,
        prompt: {
          confirm: async () => await Promise.resolve(true),
          select: async () => {
            fullSelectCalled = true;

            return await Promise.resolve("gemini-4-neon-high");
          },
        },
        stdout: fullOutput.stdout,
        stderr: fullOutput.stderr,
        ...createReadyAgyReadiness(),
      }
    );

    expect(fullResult.exitCode).toBe(0);
    expect(fullSelectCalled).toBe(false);
    expect(fullOutput.stdoutText()).not.toContain(
      "Choose your default Pipeline"
    );
    expect(fullOutput.stdoutText()).toContain(
      "implement-and-ship-shared (shared) [default]"
    );
  });
});
