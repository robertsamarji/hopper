/* oxlint-disable unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key. */
import { afterEach, describe, expect, it } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { DEFAULT_AGY_TIMEOUT_MS } from "./external-cli.ts";
import type { AgyProcessRunner } from "./external-cli.ts";
import {
  parseAgyModelsOutput,
  pipelineUsesAgy,
  runAgyPreflight,
  runPromptFilesystemPreflight,
  selectHopperPipeline,
  validateHopperStartup,
} from "./hopper-config-preflight.ts";
import { HOPPER_CONFIG_VERSION } from "./hopper-config-schema.ts";
import type { HopperConfig } from "./hopper-config-schema.ts";
import { formatHopperConfigValidationReport } from "./hopper-config.ts";

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hopper-preflight-test-"));
  tempDirs.push(dir);

  return dir;
};

afterEach(async () => {
  const dirsToRemove = tempDirs.splice(0);
  await Promise.all(
    dirsToRemove.map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    })
  );
});

const DEFAULT_LOCATION = {
  projectRoot: "/repo",
  configPath: "/repo/hopper.json",
};

const makeValidConfig = (): HopperConfig => ({
  version: HOPPER_CONFIG_VERSION,
  defaultPipeline: "implement",
  flow: {
    includeLabels: { mode: "all" },
    excludeLabels: { mode: "none" },
    skipParentIssues: false,
    skipBlockedIssues: false,
    excludeIssueTypes: { mode: "none" },
  },
  pipelines: {
    implement: {
      conversation: "isolated",
      steps: [
        {
          name: "Implement",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 600,
          prompt: { source: "file", path: ".hopper/prompts/implement.md" },
          addToContext: {
            mode: "summarize",
            model: "gemini-helium-low",
            timeoutSeconds: 120,
          },
        },
      ],
    },
    review: {
      conversation: "shared",
      steps: [
        {
          name: "Lint",
          type: "command",
          command: "bun run check",
          timeoutSeconds: 60,
          addToContext: { mode: "basic" },
          onSuccess: { action: "continue" },
          onFail: { action: "stop", outcome: "fail" },
        },
      ],
    },
  },
});

describe("Pipeline Selection Gate (--pipeline)", () => {
  it("selects config.defaultPipeline when --pipeline is omitted", () => {
    const config = makeValidConfig();
    const result = selectHopperPipeline(config, DEFAULT_LOCATION);

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.selectedPipelineName).toBe("implement");
      expect(result.selectedPipeline.conversation).toBe("isolated");
      expect(result.selectedPipeline.steps[0]?.name).toBe("Implement");
    }
  });

  it("selects an explicit --pipeline matching a declared key case-sensitively", () => {
    const config = makeValidConfig();
    const result = selectHopperPipeline(config, DEFAULT_LOCATION, "review");

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.selectedPipelineName).toBe("review");
      expect(result.selectedPipeline.conversation).toBe("shared");
      expect(result.selectedPipeline.steps[0]?.name).toBe("Lint");
    }
  });

  it("fails immediately with all declared pipeline names on unknown, wrong-case, or prototype-named --pipeline", () => {
    const config = makeValidConfig();

    for (const invalidName of ["Review", "missing", "toString", ""]) {
      const result = selectHopperPipeline(
        config,
        DEFAULT_LOCATION,
        invalidName
      );

      expect(result.ok).toBe(false);

      if (!result.ok) {
        expect(result.phase).toBe("pipeline-selection");
        expect(result.exitCode).toBe(1);
        expect(result.issues).toHaveLength(1);
        expect(result.issues[0].path).toBe("--pipeline");
        expect(result.issues[0].message).toContain(JSON.stringify(invalidName));
        expect(result.issues[0].message).toContain('"implement"');
        expect(result.issues[0].message).toContain('"review"');

        const report = formatHopperConfigValidationReport(result);
        expect(report).toContain("Phase: Pipeline Selection Gate");
        expect(report).toContain('"implement"');
        expect(report).toContain('"review"');
      }
    }
  });
});

describe("Phase 4: Local Filesystem Preflight (Whole-File)", () => {
  it("loads all file prompts across all pipelines into an immutable snapshot immune to disk mutation", async () => {
    const root = await makeTempDir();
    const promptsDir = path.join(root, ".hopper", "prompts");
    await mkdir(promptsDir, { recursive: true });

    const implPromptPath = path.join(promptsDir, "implement.md");
    const fixPromptPath = path.join(promptsDir, "fix.md");
    const reviewPromptPath = path.join(promptsDir, "review.md");

    await writeFile(implPromptPath, "Implement issue #{{issue.number}}\n");
    await writeFile(fixPromptPath, "Fix the failure.\n");
    await writeFile(reviewPromptPath, "Review the changes.\n");

    const config: HopperConfig = {
      version: HOPPER_CONFIG_VERSION,
      defaultPipeline: "implement",
      flow: {
        includeLabels: { mode: "all" },
        excludeLabels: { mode: "none" },
        skipParentIssues: false,
        skipBlockedIssues: false,
        excludeIssueTypes: { mode: "none" },
      },
      pipelines: {
        implement: {
          conversation: "isolated",
          steps: [
            {
              name: "Implement",
              type: "prompt",
              model: "gemini-4-neon-high",
              permissions: "auto",
              timeoutSeconds: 600,
              prompt: { source: "file", path: ".hopper/prompts/implement.md" },
              addToContext: { mode: "none" },
            },
            {
              name: "Verify",
              type: "command",
              command: "bun run test",
              timeoutSeconds: 180,
              addToContext: { mode: "basic" },
              onSuccess: {
                action: "prompt",
                model: "gemini-4-neon-high",
                permissions: "plan",
                timeoutSeconds: 120,
                prompt: { source: "file", path: ".hopper/prompts/review.md" },
                maxOutputChars: 4000,
                then: { action: "continue" },
              },
              onFail: {
                action: "prompt",
                model: "gemini-4-neon-high",
                permissions: "auto",
                timeoutSeconds: 300,
                prompt: { source: "file", path: ".hopper/prompts/fix.md" },
                maxOutputChars: 4000,
                then: { action: "retry", maxRetries: 1 },
              },
            },
          ],
        },
        other: {
          conversation: "shared",
          steps: [
            {
              name: "Review",
              type: "prompt",
              model: "gemini-4-neon-high",
              permissions: "plan",
              timeoutSeconds: 120,
              prompt: { source: "file", path: ".hopper/prompts/review.md" },
            },
          ],
        },
      },
    };

    const readCounts = new Map<string, number>();

    const result = await runPromptFilesystemPreflight(
      config,
      { projectRoot: root, configPath: path.join(root, "hopper.json") },
      {
        fs: {
          realpath,
          stat,
          readFile: async (filePath) => {
            readCounts.set(filePath, (readCounts.get(filePath) ?? 0) + 1);

            return await readFile(filePath);
          },
        },
      }
    );

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.promptSnapshot.get(".hopper/prompts/implement.md")).toBe(
        "Implement issue #{{issue.number}}\n"
      );
      expect(result.promptSnapshot.get(".hopper/prompts/fix.md")).toBe(
        "Fix the failure.\n"
      );
      expect(result.promptSnapshot.get(".hopper/prompts/review.md")).toBe(
        "Review the changes.\n"
      );
      expect(result.promptSnapshot.size).toBe(3);

      // review.md was referenced twice across pipelines; must be read once
      const reviewRealpath = await realpath(reviewPromptPath);
      expect(readCounts.get(reviewRealpath)).toBe(1);

      // Mutate and delete files on disk; snapshot must stay untouched
      await writeFile(implPromptPath, "MUTATED ON DISK");
      await rm(fixPromptPath);

      expect(result.promptSnapshot.get(".hopper/prompts/implement.md")).toBe(
        "Implement issue #{{issue.number}}\n"
      );
      expect(result.promptSnapshot.get(".hopper/prompts/fix.md")).toBe(
        "Fix the failure.\n"
      );

      // Snapshot object itself is frozen / immutable
      expect(Object.isFrozen(result.promptSnapshot)).toBe(true);
    }
  });

  it("caches disk reads when different relative forms resolve to the same file", async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, "prompts"), { recursive: true });
    const promptFile = path.join(root, "prompts", "shared.md");
    await writeFile(promptFile, "Shared prompt content");

    const config: HopperConfig = {
      version: HOPPER_CONFIG_VERSION,
      defaultPipeline: "p1",
      flow: {
        includeLabels: { mode: "all" },
        excludeLabels: { mode: "none" },
        skipParentIssues: false,
        skipBlockedIssues: false,
        excludeIssueTypes: { mode: "none" },
      },
      pipelines: {
        p1: {
          conversation: "shared",
          steps: [
            {
              name: "First",
              type: "prompt",
              model: "gemini-4-neon-high",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "file", path: "prompts/shared.md" },
            },
            {
              name: "Second",
              type: "prompt",
              model: "gemini-4-neon-high",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "file", path: "./prompts/shared.md" },
            },
          ],
        },
      },
    };

    let readCount = 0;

    const result = await runPromptFilesystemPreflight(
      config,
      { projectRoot: root, configPath: path.join(root, "hopper.json") },
      {
        fs: {
          realpath,
          stat,
          readFile: async (filePath) => {
            readCount += 1;

            return await readFile(filePath);
          },
        },
      }
    );

    expect(result.ok).toBe(true);
    expect(readCount).toBe(1);

    if (result.ok) {
      expect(result.promptSnapshot.get("prompts/shared.md")).toBe(
        "Shared prompt content"
      );
      expect(result.promptSnapshot.get("./prompts/shared.md")).toBe(
        "Shared prompt content"
      );
    }
  });

  it("allows symlinks that resolve strictly within the project root", async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, "prompts"), { recursive: true });
    await writeFile(path.join(root, "prompts", "real.md"), "Real prompt");
    await symlink(
      path.join(root, "prompts", "real.md"),
      path.join(root, "prompts", "link.md")
    );

    const config: HopperConfig = {
      version: HOPPER_CONFIG_VERSION,
      defaultPipeline: "p1",
      flow: {
        includeLabels: { mode: "all" },
        excludeLabels: { mode: "none" },
        skipParentIssues: false,
        skipBlockedIssues: false,
        excludeIssueTypes: { mode: "none" },
      },
      pipelines: {
        p1: {
          conversation: "shared",
          steps: [
            {
              name: "Step",
              type: "prompt",
              model: "gemini-4-neon-high",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "file", path: "prompts/link.md" },
            },
          ],
        },
      },
    };

    const result = await runPromptFilesystemPreflight(config, {
      projectRoot: root,
      configPath: path.join(root, "hopper.json"),
    });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.promptSnapshot.get("prompts/link.md")).toBe("Real prompt");
    }
  });

  it("aggregates symlink escapes, directories, FIFOs, invalid UTF-8, whitespace-only, and missing files across all pipelines", async () => {
    const root = await makeTempDir();
    const outsideDir = await makeTempDir();
    const outsideFile = path.join(outsideDir, "secret.md");
    await writeFile(outsideFile, "Outside secret");

    const promptsDir = path.join(root, "prompts");
    await mkdir(promptsDir, { recursive: true });
    await symlink(outsideFile, path.join(promptsDir, "escape.md"));
    await mkdir(path.join(promptsDir, "a-dir"));
    await writeFile(
      path.join(promptsDir, "bad-utf8.md"),
      Buffer.from([0xff, 0xfe, 0x80])
    );
    await writeFile(path.join(promptsDir, "blank.md"), "   \n\t \n");

    const fifoPath = path.join(promptsDir, "pipe.fifo");
    const fifoResult = Bun.spawnSync(["mkfifo", fifoPath]);
    expect(fifoResult.exitCode).toBe(0);

    const config: HopperConfig = {
      version: HOPPER_CONFIG_VERSION,
      defaultPipeline: "main",
      flow: {
        includeLabels: { mode: "all" },
        excludeLabels: { mode: "none" },
        skipParentIssues: false,
        skipBlockedIssues: false,
        excludeIssueTypes: { mode: "none" },
      },
      pipelines: {
        main: {
          conversation: "shared",
          steps: [
            {
              name: "Escape",
              type: "prompt",
              model: "gemini-4-neon-high",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "file", path: "prompts/escape.md" },
            },
            {
              name: "Dir",
              type: "prompt",
              model: "gemini-4-neon-high",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "file", path: "prompts/a-dir" },
            },
            {
              name: "Fifo",
              type: "prompt",
              model: "gemini-4-neon-high",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "file", path: "prompts/pipe.fifo" },
            },
          ],
        },
        secondary: {
          conversation: "isolated",
          steps: [
            {
              name: "BadEncoding",
              type: "prompt",
              model: "gemini-4-neon-high",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "file", path: "prompts/bad-utf8.md" },
              addToContext: { mode: "none" },
            },
            {
              name: "Verify",
              type: "command",
              command: "true",
              timeoutSeconds: 60,
              addToContext: { mode: "none" },
              onSuccess: {
                action: "prompt",
                model: "gemini-4-neon-high",
                permissions: "plan",
                timeoutSeconds: 60,
                prompt: { source: "file", path: "prompts/blank.md" },
                maxOutputChars: 1000,
                then: { action: "continue" },
              },
              onFail: {
                action: "prompt",
                model: "gemini-4-neon-high",
                permissions: "plan",
                timeoutSeconds: 60,
                prompt: { source: "file", path: "prompts/missing.md" },
                maxOutputChars: 1000,
                then: { action: "stop", outcome: "fail" },
              },
            },
          ],
        },
      },
    };

    const result = await runPromptFilesystemPreflight(config, {
      projectRoot: root,
      configPath: path.join(root, "hopper.json"),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.phase).toBe("filesystem");
      expect(result.exitCode).toBe(1);
      expect(result.issues.map((issue) => issue.path)).toEqual([
        "pipelines.main.steps[0].prompt.path",
        "pipelines.main.steps[1].prompt.path",
        "pipelines.main.steps[2].prompt.path",
        "pipelines.secondary.steps[0].prompt.path",
        "pipelines.secondary.steps[1].onSuccess.prompt.path",
        "pipelines.secondary.steps[1].onFail.prompt.path",
      ]);

      expect(result.issues[0].message.toLowerCase()).toContain("escap");
      expect(result.issues[1]?.message.toLowerCase()).toContain("regular file");
      expect(result.issues[2]?.message.toLowerCase()).toContain("regular file");
      expect(result.issues[3]?.message.toLowerCase()).toContain("utf-8");
      expect(result.issues[4]?.message.toLowerCase()).toContain("empty");
      expect(result.issues[5]?.message.toLowerCase()).toContain("not found");
    }
  });
});

describe("Phase 5: Live agy Preflight (Selected Pipeline Only)", () => {
  it("parses valid <slug>\\t<label> agy models output in order with slug label fallback and rejects malformed output", () => {
    const valid = parseAgyModelsOutput(
      "gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-helium-low\tGemini Helium (Low)\n"
    );

    expect(valid.ok).toBe(true);

    if (valid.ok) {
      expect(valid.slugs.has("gemini-4-neon-high")).toBe(true);
      expect(valid.slugs.has("gemini-helium-low")).toBe(true);
      expect(valid.slugs.has("Gemini-4-Neon-High")).toBe(false);
      expect(valid.models).toEqual([
        { slug: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
        { slug: "gemini-helium-low", label: "Gemini Helium (Low)" },
      ]);
    }

    const fallbackAndDedup = parseAgyModelsOutput(
      "model-z\tModel Z\nslug-only\t   \nmodel-a\t\nmodel-z\tModel Z Duplicate\n"
    );

    expect(fallbackAndDedup.ok).toBe(true);

    if (fallbackAndDedup.ok) {
      expect([...fallbackAndDedup.slugs]).toEqual([
        "model-z",
        "slug-only",
        "model-a",
      ]);
      expect(fallbackAndDedup.models).toEqual([
        { slug: "model-z", label: "Model Z" },
        { slug: "slug-only", label: "slug-only" },
        { slug: "model-a", label: "model-a" },
      ]);
    }

    expect(parseAgyModelsOutput("").ok).toBe(false);
    expect(parseAgyModelsOutput("   \n\t\n").ok).toBe(false);
    expect(parseAgyModelsOutput("not-a-tab-separated-line\n").ok).toBe(false);
    expect(parseAgyModelsOutput("\tMissing Slug\n").ok).toBe(false);
    expect(parseAgyModelsOutput("bad slug\tLabel\n").ok).toBe(false);
  });

  it("skips Phase 5 completely for command-only pipelines without calling agy", async () => {
    const config = makeValidConfig();
    let detectCalled = false;
    let authCalled = false;
    let modelsCalled = false;

    const result = await runAgyPreflight(config, "review", DEFAULT_LOCATION, {
      detectAgy: async () => {
        detectCalled = true;

        return await Promise.resolve({
          status: "missing",
          installHint: "install",
        });
      },
      checkAuth: async () => {
        authCalled = true;

        return await Promise.resolve({
          status: "unauthenticated",
          detail: "no",
        });
      },
      runProcess: async () => {
        modelsCalled = true;

        return await Promise.resolve({ exitCode: 1, stdout: "", stderr: "" });
      },
    });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.skipped).toBe(true);
    }

    expect(detectCalled).toBe(false);
    expect(authCalled).toBe(false);
    expect(modelsCalled).toBe(false);
  });

  it("runs detectAgyCli, checkAgyAuthStatus, and a single agy models call with 15s timeout sequentially", async () => {
    const config = makeValidConfig();
    const callOrder: string[] = [];
    let observedArgs: string[] = [];
    let observedTimeoutMs = 0;

    const result = await runAgyPreflight(
      config,
      "implement",
      DEFAULT_LOCATION,
      {
        detectAgy: async () => {
          callOrder.push("detect");

          return await Promise.resolve({
            status: "installed",
            path: "/usr/local/bin/agy",
          });
        },
        checkAuth: async () => {
          callOrder.push("auth");

          return await Promise.resolve({
            status: "authenticated",
            detail: "Signed in",
          });
        },
        runProcess: async (args, options) => {
          callOrder.push("models");
          observedArgs = args;
          observedTimeoutMs = options.timeoutMs;

          return await Promise.resolve({
            exitCode: 0,
            stdout:
              "gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-helium-low\tGemini Helium (Low)\n",
            stderr: "",
          });
        },
      }
    );

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.skipped).toBe(false);
    }

    expect(callOrder).toEqual(["detect", "auth", "models"]);
    expect(observedArgs).toEqual(["agy", "models"]);
    expect(observedTimeoutMs).toBe(DEFAULT_AGY_TIMEOUT_MS);
  });

  it("stops immediately on missing/off-PATH agy or unauthenticated/outdated auth", async () => {
    const config = makeValidConfig();

    const missingResult = await runAgyPreflight(
      config,
      "implement",
      DEFAULT_LOCATION,
      {
        detectAgy: async () =>
          await Promise.resolve({
            status: "missing",
            installHint: "Install with: curl ...",
          }),
        checkAuth: async () =>
          await Promise.reject(
            new Error("checkAuth should not run when agy is missing")
          ),
      }
    );

    expect(missingResult.ok).toBe(false);

    if (!missingResult.ok && !("interrupted" in missingResult)) {
      expect(missingResult.phase).toBe("agy");
      expect(missingResult.issues[0].path).toBe("<root>");
      expect(formatHopperConfigValidationReport(missingResult)).toContain(
        "Install with: curl ..."
      );
    }

    const offPathResult = await runAgyPreflight(
      config,
      "implement",
      DEFAULT_LOCATION,
      {
        detectAgy: async () =>
          await Promise.resolve({
            status: "off-path",
            detectedPath: "/Users/dev/.local/bin/agy",
            pathHint: 'Add to PATH with: export PATH="$HOME/.local/bin:$PATH"',
          }),
      }
    );

    expect(offPathResult.ok).toBe(false);

    if (!offPathResult.ok && !("interrupted" in offPathResult)) {
      expect(offPathResult.phase).toBe("agy");
      expect(offPathResult.issues[0].message).toContain(
        "/Users/dev/.local/bin/agy"
      );
    }

    const unauthResult = await runAgyPreflight(
      config,
      "implement",
      DEFAULT_LOCATION,
      {
        detectAgy: async () =>
          await Promise.resolve({
            status: "installed",
            path: "/usr/local/bin/agy",
          }),
        checkAuth: async () =>
          await Promise.resolve({
            status: "unauthenticated",
            detail: "Not signed in",
          }),
        runProcess: async () =>
          await Promise.reject(
            new Error("agy models should not run when unauthenticated")
          ),
      }
    );

    expect(unauthResult.ok).toBe(false);

    if (!unauthResult.ok && !("interrupted" in unauthResult)) {
      expect(unauthResult.phase).toBe("agy");
      expect(unauthResult.issues[0].path).toBe("<root>");
      expect(unauthResult.issues[0].message).toContain("Not signed in");
    }
  });

  it("treats non-zero exit, timeout, and empty/unparseable agy models output as operational failures (never invalid slugs)", async () => {
    const config = makeValidConfig();

    const cases: { name: string; runner: AgyProcessRunner }[] = [
      {
        name: "non-zero exit",
        runner: async () =>
          await Promise.resolve({
            exitCode: 3,
            stdout: "",
            stderr: "backend unavailable",
          }),
      },
      {
        name: "timeout",
        runner: async () =>
          await Promise.reject(new Error("Command timed out after 15000ms.")),
      },
      {
        name: "empty stdout",
        runner: async () =>
          await Promise.resolve({
            exitCode: 0,
            stdout: "   \n",
            stderr: "",
          }),
      },
      {
        name: "unparseable stdout",
        runner: async () =>
          await Promise.resolve({
            exitCode: 0,
            stdout: "Unexpected error banner without tabs\n",
            stderr: "",
          }),
      },
    ];

    const results = await Promise.all(
      cases.map(
        async (testCase) =>
          await runAgyPreflight(config, "implement", DEFAULT_LOCATION, {
            detectAgy: async () =>
              await Promise.resolve({
                status: "installed",
                path: "/usr/local/bin/agy",
              }),
            checkAuth: async () =>
              await Promise.resolve({
                status: "authenticated",
                detail: "Signed in",
              }),
            runProcess: testCase.runner,
          })
      )
    );

    for (const result of results) {
      expect(result.ok).toBe(false);

      if (!result.ok && !("interrupted" in result)) {
        expect(result.phase).toBe("agy");
        expect(result.issues).toHaveLength(1);
        expect(result.issues[0].path).toBe("<root>");
        expect(result.issues[0].message).not.toContain("gemini-4-neon-high");
      }
    }
  });

  it("aggregates case-sensitive invalid model paths across prompt steps, summarizers, and prompt handlers in the selected pipeline only", async () => {
    const config: HopperConfig = {
      version: HOPPER_CONFIG_VERSION,
      defaultPipeline: "implement",
      flow: {
        includeLabels: { mode: "all" },
        excludeLabels: { mode: "none" },
        skipParentIssues: false,
        skipBlockedIssues: false,
        excludeIssueTypes: { mode: "none" },
      },
      pipelines: {
        implement: {
          conversation: "isolated",
          steps: [
            {
              name: "Implement",
              type: "prompt",
              // Intentionally wrong casing to verify case-sensitive slug check
              model: "Gemini-4-Neon-High",
              permissions: "auto",
              timeoutSeconds: 600,
              prompt: { source: "inline", text: "Implement" },
              addToContext: {
                mode: "summarize",
                model: "bad-summarizer-slug",
                timeoutSeconds: 120,
              },
            },
            {
              name: "Verify",
              type: "command",
              command: "bun run test",
              timeoutSeconds: 60,
              addToContext: { mode: "basic" },
              onSuccess: {
                action: "prompt",
                model: "bad-success-handler-slug",
                permissions: "plan",
                timeoutSeconds: 60,
                prompt: { source: "inline", text: "Check" },
                maxOutputChars: 1000,
                then: { action: "continue" },
              },
              onFail: {
                action: "prompt",
                model: "bad-fail-handler-slug",
                permissions: "auto",
                timeoutSeconds: 60,
                prompt: { source: "inline", text: "Fix" },
                maxOutputChars: 1000,
                then: { action: "retry", maxRetries: 1 },
              },
            },
          ],
        },
        unselected: {
          conversation: "shared",
          steps: [
            {
              name: "Other",
              type: "prompt",
              model: "should-be-ignored-in-phase-5",
              permissions: "plan",
              timeoutSeconds: 60,
              prompt: { source: "inline", text: "Other" },
            },
          ],
        },
      },
    };

    const result = await runAgyPreflight(
      config,
      "implement",
      DEFAULT_LOCATION,
      {
        detectAgy: async () =>
          await Promise.resolve({
            status: "installed",
            path: "/usr/local/bin/agy",
          }),
        checkAuth: async () =>
          await Promise.resolve({
            status: "authenticated",
            detail: "Signed in",
          }),
        runProcess: async () =>
          await Promise.resolve({
            exitCode: 0,
            stdout:
              "gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-helium-low\tGemini Helium (Low)\n",
            stderr: "",
          }),
      }
    );

    expect(result.ok).toBe(false);

    if (!result.ok && !("interrupted" in result)) {
      expect(result.phase).toBe("agy");
      expect(result.exitCode).toBe(1);
      expect(result.issues.map((issue) => issue.path)).toEqual([
        "pipelines.implement.steps[0].model",
        "pipelines.implement.steps[0].addToContext.model",
        "pipelines.implement.steps[1].onSuccess.model",
        "pipelines.implement.steps[1].onFail.model",
      ]);

      const report = formatHopperConfigValidationReport(result);
      expect(report).toContain("Run `agy models` to see available model slugs");
      // Must not dump the full catalog inline
      expect(report).not.toContain("gemini-helium-low");
      expect(report).not.toContain("should-be-ignored-in-phase-5");
    }
  });

  it("surfaces outdated agy and auth error diagnostics in Phase 5", async () => {
    const config = makeValidConfig();

    const outdated = await runAgyPreflight(
      config,
      "implement",
      DEFAULT_LOCATION,
      {
        detectAgy: async () =>
          await Promise.resolve({
            status: "installed",
            path: "/usr/local/bin/agy",
          }),
        checkAuth: async () =>
          await Promise.resolve({
            status: "outdated",
            detail: "unknown flag --status",
            upgradeHint: "agy >= 1.5.28 is required.",
          }),
      }
    );

    expect(outdated.ok).toBe(false);

    if (!outdated.ok && !("interrupted" in outdated)) {
      expect(outdated.phase).toBe("agy");
      expect(formatHopperConfigValidationReport(outdated)).toContain(
        "agy >= 1.5.28 is required."
      );
    }

    const authError = await runAgyPreflight(
      config,
      "implement",
      DEFAULT_LOCATION,
      {
        detectAgy: async () =>
          await Promise.resolve({
            status: "installed",
            path: "/usr/local/bin/agy",
          }),
        checkAuth: async () =>
          await Promise.resolve({
            status: "error",
            detail: "spawn ENOENT",
          }),
      }
    );

    expect(authError.ok).toBe(false);

    if (!authError.ok && !("interrupted" in authError)) {
      expect(authError.phase).toBe("agy");
      expect(authError.issues[0].message).toContain("spawn ENOENT");
    }
  });
});

describe("validateHopperStartup (5-Phase Orchestrator)", () => {
  it("runs Phases 1-5 end-to-end in a git repo and returns selected pipeline + immutable prompt snapshot", async () => {
    const root = await makeTempDir();
    const nested = path.join(root, "packages", "app");
    await mkdir(path.join(root, ".git"), { recursive: true });
    await mkdir(path.join(root, ".hopper", "prompts"), { recursive: true });
    await mkdir(nested, { recursive: true });

    await writeFile(
      path.join(root, ".hopper", "prompts", "implement.md"),
      "Work on #{{issue.number}}"
    );
    await writeFile(
      path.join(root, "hopper.json"),
      JSON.stringify(makeValidConfig(), null, 2)
    );

    const result = await validateHopperStartup({
      cwd: nested,
      agy: {
        detectAgy: async () =>
          await Promise.resolve({
            status: "installed",
            path: "/usr/local/bin/agy",
          }),
        checkAuth: async () =>
          await Promise.resolve({
            status: "authenticated",
            detail: "Signed in",
          }),
        runProcess: async () =>
          await Promise.resolve({
            exitCode: 0,
            stdout:
              "gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-helium-low\tGemini Helium (Low)\n",
            stderr: "",
          }),
      },
    });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.projectRoot).toBe(root);
      expect(result.selectedPipelineName).toBe("implement");
      expect(result.promptSnapshot.get(".hopper/prompts/implement.md")).toBe(
        "Work on #{{issue.number}}"
      );
    }
  });

  it("stops at --pipeline selection gate before touching prompt files or spawning agy", async () => {
    const root = await makeTempDir();
    // Intentionally do NOT create .hopper/prompts/implement.md!
    await writeFile(
      path.join(root, "hopper.json"),
      JSON.stringify(makeValidConfig(), null, 2)
    );

    let agyTouched = false;
    let fsTouched = false;

    const result = await validateHopperStartup({
      cwd: root,
      pipeline: "nonexistent",
      fs: {
        realpath: () => {
          fsTouched = true;

          throw new Error("Phase 4 should not run");
        },
        stat: () => {
          fsTouched = true;

          throw new Error("Phase 4 should not run");
        },
        readFile: () => {
          fsTouched = true;

          throw new Error("Phase 4 should not run");
        },
      },
      agy: {
        detectAgy: async () => {
          agyTouched = true;

          return await Promise.resolve({
            status: "missing",
            installHint: "install",
          });
        },
      },
    });

    expect(result.ok).toBe(false);

    if (!result.ok && !("interrupted" in result)) {
      expect(result.phase).toBe("pipeline-selection");
      expect(result.exitCode).toBe(1);
    }

    expect(fsTouched).toBe(false);
    expect(agyTouched).toBe(false);
  });

  it("stops at Phase 4 before spawning agy, even when selected pipeline is command-only", async () => {
    const root = await makeTempDir();
    // implement pipeline references missing .hopper/prompts/implement.md; review is command-only
    await writeFile(
      path.join(root, "hopper.json"),
      JSON.stringify(makeValidConfig(), null, 2)
    );

    let agyTouched = false;

    const result = await validateHopperStartup({
      cwd: root,
      pipeline: "review",
      agy: {
        detectAgy: async () => {
          agyTouched = true;

          return await Promise.resolve({
            status: "missing",
            installHint: "install",
          });
        },
      },
    });

    expect(result.ok).toBe(false);

    if (!result.ok && !("interrupted" in result)) {
      // Phase 4 checks whole-file across all declared pipelines
      expect(result.phase).toBe("filesystem");
      expect(result.issues[0].path).toBe(
        "pipelines.implement.steps[0].prompt.path"
      );
    }

    expect(agyTouched).toBe(false);
  });

  it("runs end-to-end in a non-git directory and skips Phase 5 for command-only --pipeline", async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, ".hopper", "prompts"), { recursive: true });
    await writeFile(
      path.join(root, ".hopper", "prompts", "implement.md"),
      "Prompt body"
    );
    await writeFile(
      path.join(root, "hopper.json"),
      JSON.stringify(makeValidConfig(), null, 2)
    );

    let agyTouched = false;

    const result = await validateHopperStartup({
      cwd: root,
      pipeline: "review",
      agy: {
        detectAgy: async () => {
          agyTouched = true;

          return await Promise.resolve({
            status: "missing",
            installHint: "install",
          });
        },
      },
    });

    expect(result.ok).toBe(true);
    expect(agyTouched).toBe(false);

    if (result.ok) {
      expect(result.projectRoot).toBe(root);
      expect(result.selectedPipelineName).toBe("review");
      expect(result.promptSnapshot.get(".hopper/prompts/implement.md")).toBe(
        "Prompt body"
      );
    }
  });

  it("stops at Phase 1-3 failures without running selection gate, Phase 4, or Phase 5", async () => {
    const root = await makeTempDir();
    await writeFile(
      path.join(root, "hopper.json"),
      JSON.stringify({ version: 2 })
    );

    let agyTouched = false;

    const result = await validateHopperStartup({
      cwd: root,
      pipeline: "nonexistent",
      agy: {
        detectAgy: async () => {
          agyTouched = true;

          return await Promise.resolve({
            status: "missing",
            installHint: "install",
          });
        },
      },
    });

    expect(result.ok).toBe(false);
    expect(agyTouched).toBe(false);

    if (!result.ok && !("interrupted" in result)) {
      expect(result.phase).toBe("parse");
      expect(result.exitCode).toBe(1);
    }
  });

  it("propagates { ok: false, interrupted: true } when agy preflight is aborted", async () => {
    const root = await makeTempDir();
    const config = makeValidConfig();
    await mkdir(path.join(root, ".hopper", "prompts"), { recursive: true });
    await writeFile(
      path.join(root, ".hopper", "prompts", "implement.md"),
      "Prompt body"
    );
    await writeFile(path.join(root, "hopper.json"), JSON.stringify(config));

    const controller = new AbortController();

    const result = await validateHopperStartup({
      cwd: root,
      pipeline: "implement",
      agy: {
        signal: controller.signal,
        detectAgy: async () =>
          await Promise.resolve({
            status: "installed",
            path: "/usr/local/bin/agy",
          }),
        checkAuth: async () => {
          controller.abort();

          return await Promise.resolve({ status: "interrupted" });
        },
      },
    });

    expect(result).toEqual({ ok: false, interrupted: true });
  });
});

describe("pipelineUsesAgy", () => {
  it("returns false for command-only pipelines without prompt outcome handlers", () => {
    const config = makeValidConfig();
    const reviewPipeline = config.pipelines.review;

    expect(reviewPipeline).toBeDefined();

    if (reviewPipeline !== undefined) {
      expect(pipelineUsesAgy(reviewPipeline)).toBe(false);
    }
  });

  it("returns true for pipelines with prompt steps or prompt outcome handlers", () => {
    const config = makeValidConfig();
    const implementPipeline = config.pipelines.implement;

    expect(implementPipeline).toBeDefined();

    if (implementPipeline !== undefined) {
      expect(pipelineUsesAgy(implementPipeline)).toBe(true);
    }

    expect(
      pipelineUsesAgy({
        conversation: "isolated",
        steps: [
          {
            name: "test",
            type: "command",
            command: "bun test",
            timeoutSeconds: 30,
            addToContext: { mode: "none" },
            onSuccess: { action: "continue" },
            onFail: {
              action: "prompt",
              model: "gemini-4-neon-high",
              permissions: "plan",
              timeoutSeconds: 30,
              maxOutputChars: 1000,
              prompt: { source: "inline", text: "Fix failures" },
              then: { action: "stop", outcome: "fail" },
            },
          },
        ],
      })
    ).toBe(true);
  });
});

describe("runAgyPreflight abort handling", () => {
  it("returns { ok: false, interrupted: true } when signal aborts before detect, during auth, or during agy models", async () => {
    const config = makeValidConfig();

    const preAborted = new AbortController();
    preAborted.abort();
    let detectCalls = 0;

    const preAbortedResult = await runAgyPreflight(
      config,
      "implement",
      DEFAULT_LOCATION,
      {
        signal: preAborted.signal,
        detectAgy: async () => {
          detectCalls += 1;

          return await Promise.resolve({
            status: "installed",
            path: "/usr/local/bin/agy",
          });
        },
      }
    );

    expect(detectCalls).toBe(0);
    expect(preAbortedResult).toEqual({ ok: false, interrupted: true });

    const authAbort = new AbortController();
    let modelsCalls = 0;

    const authAbortResult = await runAgyPreflight(
      config,
      "implement",
      DEFAULT_LOCATION,
      {
        signal: authAbort.signal,
        detectAgy: async () =>
          await Promise.resolve({
            status: "installed",
            path: "/usr/local/bin/agy",
          }),
        checkAuth: async (opts) => {
          expect(opts?.signal).toBe(authAbort.signal);
          authAbort.abort();

          return await Promise.resolve({ status: "interrupted" });
        },
        runProcess: async () => {
          modelsCalls += 1;

          return await Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
        },
      }
    );

    expect(modelsCalls).toBe(0);
    expect(authAbortResult).toEqual({ ok: false, interrupted: true });

    const modelsAbort = new AbortController();

    const modelsAbortResult = await runAgyPreflight(
      config,
      "implement",
      DEFAULT_LOCATION,
      {
        signal: modelsAbort.signal,
        detectAgy: async () =>
          await Promise.resolve({
            status: "installed",
            path: "/usr/local/bin/agy",
          }),
        checkAuth: async () =>
          await Promise.resolve({
            status: "authenticated",
            detail: "Signed in",
          }),
        runProcess: async (_args, opts) => {
          expect(opts.signal).toBe(modelsAbort.signal);
          modelsAbort.abort();

          return await Promise.reject(
            new DOMException("Aborted", "AbortError")
          );
        },
      }
    );

    expect(modelsAbortResult).toEqual({ ok: false, interrupted: true });
  });
});
