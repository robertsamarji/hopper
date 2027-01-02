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

import {
  createAgyReadiness,
  DEFAULT_AGY_TIMEOUT_MS,
  parseAgyModelsOutput,
} from "./agy-readiness.ts";
import type { AgyProcessRunner } from "./agy-readiness.ts";
import {
  pipelineUsesAgy,
  runAgyPreflight,
  runLocalStartupPreflight,
  runPromptFilesystemPreflight,
  selectHopperPipeline,
} from "./hopper-config-preflight.ts";
import { HOPPER_CONFIG_VERSION } from "./hopper-config-schema.ts";
import type { HopperConfig, Pipeline } from "./hopper-config-schema.ts";
import { formatHopperConfigValidationReport } from "./hopper-config.ts";
import { createFakeAgyHarness } from "./testing/fake-agy-harness.ts";
import type { FakeAgyHarness } from "./testing/fake-agy-harness.ts";
import { createFakeAgyReadiness } from "./testing/fake-agy-readiness.ts";

const tempDirs: string[] = [];
const activeHarnesses: FakeAgyHarness[] = [];

const trackHarness = (harness: FakeAgyHarness): FakeAgyHarness => {
  activeHarnesses.push(harness);

  return harness;
};

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hopper-preflight-test-"));
  tempDirs.push(dir);

  return dir;
};

afterEach(async () => {
  for (const harness of activeHarnesses.splice(0)) {
    harness.cleanup();
  }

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
  workspace: { mode: "in-place" },
  flow: {
    includeLabels: { mode: "all" },
    excludeLabels: { mode: "none" },
    skipParentIssues: false,
    skipBlockedIssues: false,
    skipIssuesWithOpenPr: false,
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
      workspace: { mode: "in-place" },
      flow: {
        includeLabels: { mode: "all" },
        excludeLabels: { mode: "none" },
        skipParentIssues: false,
        skipBlockedIssues: false,
        skipIssuesWithOpenPr: false,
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
      workspace: { mode: "in-place" },
      flow: {
        includeLabels: { mode: "all" },
        excludeLabels: { mode: "none" },
        skipParentIssues: false,
        skipBlockedIssues: false,
        skipIssuesWithOpenPr: false,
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
      workspace: { mode: "in-place" },
      flow: {
        includeLabels: { mode: "all" },
        excludeLabels: { mode: "none" },
        skipParentIssues: false,
        skipBlockedIssues: false,
        skipIssuesWithOpenPr: false,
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
      workspace: { mode: "in-place" },
      flow: {
        includeLabels: { mode: "all" },
        excludeLabels: { mode: "none" },
        skipParentIssues: false,
        skipBlockedIssues: false,
        skipIssuesWithOpenPr: false,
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

  it("skips Phase 5 completely for command-only pipelines without calling agyReadiness", async () => {
    const config = makeValidConfig();
    const reviewPipeline = config.pipelines.review;
    expect(reviewPipeline).toBeDefined();

    if (reviewPipeline === undefined) {
      return;
    }

    const fakeAgy = createFakeAgyReadiness({
      discoverModels: () => {
        throw new Error(
          "discoverModels should not run for command-only pipeline"
        );
      },
    });

    const result = await runAgyPreflight(
      "review",
      reviewPipeline,
      DEFAULT_LOCATION,
      { agyReadiness: fakeAgy.readiness }
    );

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.skipped).toBe(true);
    }

    expect(fakeAgy.calls).toEqual([]);
  });

  it("delegates live probing through agyReadiness.discoverModels with 15s timeout and forwards options", async () => {
    const config = makeValidConfig();
    const implementPipeline = config.pipelines.implement;
    expect(implementPipeline).toBeDefined();

    if (implementPipeline === undefined) {
      return;
    }

    const callOrder: string[] = [];
    let observedArgs: string[] = [];
    let observedTimeoutMs = 0;

    const agyReadiness = createAgyReadiness({
      which: () => {
        callOrder.push("detect");

        return "/usr/local/bin/agy";
      },
      runProcess: async (args, options) => {
        if (args[1] === "login") {
          callOrder.push("auth");

          return await Promise.resolve({
            exitCode: 0,
            stdout: "Signed in",
            stderr: "",
          });
        }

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
    });

    const result = await runAgyPreflight(
      "implement",
      implementPipeline,
      DEFAULT_LOCATION,
      { agyReadiness }
    );

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.skipped).toBe(false);
    }

    expect(callOrder).toEqual(["detect", "auth", "models"]);
    expect(observedArgs).toEqual(["agy", "models"]);
    expect(observedTimeoutMs).toBe(DEFAULT_AGY_TIMEOUT_MS);
  });

  it("maps cli-missing, cli-off-path, unauthenticated, cli-outdated, and auth-error failures into Phase 5 reports preserving hints", async () => {
    const config = makeValidConfig();
    const implementPipeline = config.pipelines.implement;
    expect(implementPipeline).toBeDefined();

    if (implementPipeline === undefined) {
      return;
    }

    const missingFake = createFakeAgyReadiness({
      discoverModels: {
        ok: false,
        interrupted: false,
        failure: {
          kind: "cli-missing",
          message: "`agy` CLI is not installed or not found on PATH.",
          installHint: "Install with: curl ...",
        },
      },
    });

    const missingResult = await runAgyPreflight(
      "implement",
      implementPipeline,
      DEFAULT_LOCATION,
      { agyReadiness: missingFake.readiness }
    );

    expect(missingResult.ok).toBe(false);

    if (!missingResult.ok && !("interrupted" in missingResult)) {
      expect(missingResult.phase).toBe("agy");
      expect(missingResult.issues[0].path).toBe("<root>");
      expect(formatHopperConfigValidationReport(missingResult)).toContain(
        "Install with: curl ..."
      );
    }

    const offPathFake = createFakeAgyReadiness({
      discoverModels: {
        ok: false,
        interrupted: false,
        failure: {
          kind: "cli-off-path",
          detectedPath: "/Users/dev/.local/bin/agy",
          message:
            "`agy` CLI was found at /Users/dev/.local/bin/agy but is not on PATH.",
          pathHint: 'Add to PATH with: export PATH="$HOME/.local/bin:$PATH"',
        },
      },
    });

    const offPathResult = await runAgyPreflight(
      "implement",
      implementPipeline,
      DEFAULT_LOCATION,
      { agyReadiness: offPathFake.readiness }
    );

    expect(offPathResult.ok).toBe(false);

    if (!offPathResult.ok && !("interrupted" in offPathResult)) {
      expect(offPathResult.phase).toBe("agy");
      expect(offPathResult.issues[0].message).toContain(
        "/Users/dev/.local/bin/agy"
      );
      expect(formatHopperConfigValidationReport(offPathResult)).toContain(
        'Add to PATH with: export PATH="$HOME/.local/bin:$PATH"'
      );
    }

    const unauthFake = createFakeAgyReadiness({
      discoverModels: {
        ok: false,
        interrupted: false,
        failure: {
          kind: "unauthenticated",
          detail: "Not signed in",
          message: "`agy` CLI is not signed in: Not signed in",
          loginHint: "Run `agy login` to sign in to agy.",
        },
      },
    });

    const unauthResult = await runAgyPreflight(
      "implement",
      implementPipeline,
      DEFAULT_LOCATION,
      { agyReadiness: unauthFake.readiness }
    );

    expect(unauthResult.ok).toBe(false);

    if (!unauthResult.ok && !("interrupted" in unauthResult)) {
      expect(unauthResult.phase).toBe("agy");
      expect(unauthResult.issues[0].path).toBe("<root>");
      expect(unauthResult.issues[0].message).toContain("Not signed in");
      expect(formatHopperConfigValidationReport(unauthResult)).toContain(
        "Run `agy login` to sign in to agy."
      );
    }

    const outdatedFake = createFakeAgyReadiness({
      discoverModels: {
        ok: false,
        interrupted: false,
        failure: {
          kind: "cli-outdated",
          detail: "unknown flag --status",
          message: "`agy` CLI is outdated: unknown flag --status",
          upgradeHint: "agy >= 1.6.4 is required.",
        },
      },
    });

    const outdated = await runAgyPreflight(
      "implement",
      implementPipeline,
      DEFAULT_LOCATION,
      { agyReadiness: outdatedFake.readiness }
    );

    expect(outdated.ok).toBe(false);

    if (!outdated.ok && !("interrupted" in outdated)) {
      expect(outdated.phase).toBe("agy");
      expect(formatHopperConfigValidationReport(outdated)).toContain(
        "agy >= 1.6.4 is required."
      );
    }

    const authErrorFake = createFakeAgyReadiness({
      discoverModels: {
        ok: false,
        interrupted: false,
        failure: {
          kind: "auth-error",
          detail: "spawn ENOENT",
          message: "Failed to verify `agy` authentication: spawn ENOENT",
        },
      },
    });

    const authError = await runAgyPreflight(
      "implement",
      implementPipeline,
      DEFAULT_LOCATION,
      { agyReadiness: authErrorFake.readiness }
    );

    expect(authError.ok).toBe(false);

    if (!authError.ok && !("interrupted" in authError)) {
      expect(authError.phase).toBe("agy");
      expect(authError.issues[0].message).toContain("spawn ENOENT");
    }
  });

  it("treats non-zero exit, timeout, and empty/unparseable agy models output as operational failures (never invalid slugs)", async () => {
    const config = makeValidConfig();
    const implementPipeline = config.pipelines.implement;
    expect(implementPipeline).toBeDefined();

    if (implementPipeline === undefined) {
      return;
    }

    const cases: { name: string; runner: AgyProcessRunner }[] = [
      {
        name: "non-zero exit",
        runner: async (args) =>
          args[1] === "login"
            ? await Promise.resolve({
                exitCode: 0,
                stdout: "Signed in",
                stderr: "",
              })
            : await Promise.resolve({
                exitCode: 3,
                stdout: "",
                stderr: "backend unavailable",
              }),
      },
      {
        name: "timeout",
        runner: async (args) =>
          args[1] === "login"
            ? await Promise.resolve({
                exitCode: 0,
                stdout: "Signed in",
                stderr: "",
              })
            : await Promise.reject(
                new Error("Command timed out after 15000ms.")
              ),
      },
      {
        name: "empty stdout",
        runner: async (args) =>
          args[1] === "login"
            ? await Promise.resolve({
                exitCode: 0,
                stdout: "Signed in",
                stderr: "",
              })
            : await Promise.resolve({
                exitCode: 0,
                stdout: "   \n",
                stderr: "",
              }),
      },
      {
        name: "unparseable stdout",
        runner: async (args) =>
          args[1] === "login"
            ? await Promise.resolve({
                exitCode: 0,
                stdout: "Signed in",
                stderr: "",
              })
            : await Promise.resolve({
                exitCode: 0,
                stdout: "Unexpected error banner without tabs\n",
                stderr: "",
              }),
      },
    ];

    const results = await Promise.all(
      cases.map(
        async (testCase) =>
          await runAgyPreflight(
            "implement",
            implementPipeline,
            DEFAULT_LOCATION,
            {
              agyReadiness: createAgyReadiness({
                which: () => "/usr/local/bin/agy",
                runProcess: testCase.runner,
              }),
            }
          )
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

  it("aggregates case-sensitive invalid model paths across prompt steps, summarizers, and prompt handlers in the selected pipeline", async () => {
    const selectedPipeline: Pipeline = {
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
    };

    const fakeAgy = createFakeAgyReadiness({
      discoverModels: {
        ok: true,
        models: [
          { slug: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
          { slug: "gemini-helium-low", label: "Gemini Helium (Low)" },
        ],
        slugs: new Set(["gemini-4-neon-high", "gemini-helium-low"]),
      },
    });

    const result = await runAgyPreflight(
      "implement",
      selectedPipeline,
      DEFAULT_LOCATION,
      { agyReadiness: fakeAgy.readiness }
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
    }
  });
});

describe("Stage 1: runLocalStartupPreflight", () => {
  it("runs local Phases 1-4 in a git repo and returns location, selected pipeline, and immutable prompt snapshot", async () => {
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

    const result = await runLocalStartupPreflight({ cwd: nested });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.projectRoot).toBe(root);
      expect(result.configPath).toBe(path.join(root, "hopper.json"));
      expect(result.location).toEqual({
        projectRoot: root,
        configPath: path.join(root, "hopper.json"),
      });
      expect(result.selectedPipelineName).toBe("implement");
      expect(result.promptSnapshot.get(".hopper/prompts/implement.md")).toBe(
        "Work on #{{issue.number}}"
      );
      expect(Object.isFrozen(result.promptSnapshot)).toBe(true);
    }
  });

  it("stops at --pipeline selection gate before touching prompt files", async () => {
    const root = await makeTempDir();
    // Intentionally do NOT create .hopper/prompts/implement.md!
    await writeFile(
      path.join(root, "hopper.json"),
      JSON.stringify(makeValidConfig(), null, 2)
    );

    let fsTouched = false;

    const result = await runLocalStartupPreflight({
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
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.phase).toBe("pipeline-selection");
      expect(result.exitCode).toBe(1);
    }

    expect(fsTouched).toBe(false);
  });

  it("validates prompt files across all pipelines in Phase 4 even when selecting a command-only pipeline", async () => {
    const root = await makeTempDir();
    // implement pipeline references missing .hopper/prompts/implement.md; review is command-only
    await writeFile(
      path.join(root, "hopper.json"),
      JSON.stringify(makeValidConfig(), null, 2)
    );

    const result = await runLocalStartupPreflight({
      cwd: root,
      pipeline: "review",
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      // Phase 4 checks whole-file across all declared pipelines
      expect(result.phase).toBe("filesystem");
      expect(result.issues[0].path).toBe(
        "pipelines.implement.steps[0].prompt.path"
      );
    }
  });

  it("succeeds in a non-git directory when selecting an explicit --pipeline", async () => {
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

    const result = await runLocalStartupPreflight({
      cwd: root,
      pipeline: "review",
    });

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.projectRoot).toBe(root);
      expect(result.selectedPipelineName).toBe("review");
      expect(result.promptSnapshot.get(".hopper/prompts/implement.md")).toBe(
        "Prompt body"
      );
    }
  });

  it("stops at Phase 1-3 failures without running selection gate or Phase 4", async () => {
    const root = await makeTempDir();
    await writeFile(
      path.join(root, "hopper.json"),
      JSON.stringify({ version: 2 })
    );

    const result = await runLocalStartupPreflight({
      cwd: root,
      pipeline: "nonexistent",
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.phase).toBe("parse");
      expect(result.exitCode).toBe(1);
    }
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
  it("returns { ok: false, interrupted: true } when signal aborts before or during discoverModels", async () => {
    const config = makeValidConfig();
    const implementPipeline = config.pipelines.implement;
    expect(implementPipeline).toBeDefined();

    if (implementPipeline === undefined) {
      return;
    }

    const preAborted = new AbortController();
    preAborted.abort();

    const preAbortedFake = createFakeAgyReadiness({
      discoverModels: () => {
        throw new Error("discoverModels should not run when pre-aborted");
      },
    });

    const preAbortedResult = await runAgyPreflight(
      "implement",
      implementPipeline,
      DEFAULT_LOCATION,
      {
        signal: preAborted.signal,
        agyReadiness: preAbortedFake.readiness,
      }
    );

    expect(preAbortedFake.calls).toEqual([]);
    expect(preAbortedResult).toEqual({ ok: false, interrupted: true });

    const midFlightAbort = new AbortController();

    const midFlightFake = createFakeAgyReadiness({
      discoverModels: (opts) => {
        expect(opts.signal).toBe(midFlightAbort.signal);
        midFlightAbort.abort();

        return { ok: false, interrupted: true };
      },
    });

    const midFlightResult = await runAgyPreflight(
      "implement",
      implementPipeline,
      DEFAULT_LOCATION,
      {
        signal: midFlightAbort.signal,
        agyReadiness: midFlightFake.readiness,
      }
    );

    expect(midFlightResult).toEqual({ ok: false, interrupted: true });

    const modelsAbort = new AbortController();

    const modelsAbortResult = await runAgyPreflight(
      "implement",
      implementPipeline,
      DEFAULT_LOCATION,
      {
        signal: modelsAbort.signal,
        agyReadiness: createAgyReadiness({
          which: () => "/usr/local/bin/agy",
          runProcess: async (args, opts) => {
            if (args[1] === "login") {
              return await Promise.resolve({
                exitCode: 0,
                stdout: "Signed in",
                stderr: "",
              });
            }

            expect(opts.signal).toBe(modelsAbort.signal);
            modelsAbort.abort();

            return await Promise.reject(
              new DOMException("Aborted", "AbortError")
            );
          },
        }),
      }
    );

    expect(modelsAbortResult).toEqual({ ok: false, interrupted: true });
  });
});

const makeModelsReadyResult = () => ({
  ok: true as const,
  models: [
    { slug: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
    { slug: "gemini-helium-low", label: "Gemini Helium (Low)" },
  ],
  slugs: new Set(["gemini-4-neon-high", "gemini-helium-low"]),
});

const makeBrowserPipeline = (
  permissions: "plan" | "accept-edits" | "auto" | "dangerously-skip"
): Pipeline => ({
  conversation: "shared",
  steps: [
    {
      name: "VerifyWeb",
      type: "prompt",
      model: "gemini-4-neon-high",
      permissions,
      timeoutSeconds: 600,
      slashCommands: ["/browser"],
      prompt: { source: "inline", text: "Verify web" },
    },
  ],
});

const makeBrowserFakeReadiness = () =>
  createFakeAgyReadiness({
    discoverModels: makeModelsReadyResult(),
    discoverSlashCommands: {
      ok: true,
      commands: [{ name: "browser" }],
      names: new Set(["browser"]),
    },
  });

describe("Phase 5: Conditional Slash-Command and /browser Preflight", () => {
  it("performs zero extra agy acp probes when slashCommands are omitted or empty []", async () => {
    const pipeline: Pipeline = {
      conversation: "isolated",
      steps: [
        {
          name: "Implement",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 600,
          slashCommands: [],
          prompt: { source: "inline", text: "Implement" },
          addToContext: { mode: "none" },
        },
        {
          name: "Verify",
          type: "command",
          command: "bun run test",
          timeoutSeconds: 60,
          addToContext: { mode: "none" },
          onSuccess: {
            action: "prompt",
            model: "gemini-4-neon-high",
            permissions: "plan",
            timeoutSeconds: 60,
            prompt: { source: "inline", text: "Review" },
            maxOutputChars: 1000,
            then: { action: "continue" },
          },
          onFail: {
            action: "prompt",
            model: "gemini-4-neon-high",
            permissions: "auto",
            timeoutSeconds: 60,
            slashCommands: [],
            prompt: { source: "inline", text: "Fix" },
            maxOutputChars: 1000,
            then: { action: "stop", outcome: "fail" },
          },
        },
      ],
    };

    const fakeAgy = createFakeAgyReadiness({
      discoverModels: makeModelsReadyResult(),
      discoverSlashCommands: () => {
        throw new Error(
          "discoverSlashCommands must not run when no non-empty slashCommands are declared"
        );
      },
    });

    let whichCalled = false;

    const result = await runAgyPreflight(
      "implement",
      pipeline,
      DEFAULT_LOCATION,
      {
        agyReadiness: fakeAgy.readiness,
        which: () => {
          whichCalled = true;

          return null;
        },
      }
    );

    expect(result).toEqual({ ok: true, skipped: false });
    expect(fakeAgy.discoverSlashCommandsCalls).toEqual([]);
    expect(whichCalled).toBe(false);
  });

  it("runs a single discoverSlashCommands probe across steps and handlers and hard-fails on unadvertised commands", async () => {
    const pipeline: Pipeline = {
      conversation: "shared",
      steps: [
        {
          name: "Implement",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 600,
          slashCommands: ["/tdd", "/missing-step-cmd"],
          prompt: { source: "inline", text: "Implement" },
        },
        {
          name: "Verify",
          type: "command",
          command: "bun run test",
          timeoutSeconds: 60,
          addToContext: { mode: "none" },
          onSuccess: {
            action: "prompt",
            model: "gemini-4-neon-high",
            permissions: "plan",
            timeoutSeconds: 60,
            slashCommands: ["/missing-success-cmd"],
            prompt: { source: "inline", text: "Review" },
            maxOutputChars: 1000,
            then: { action: "continue" },
          },
          onFail: {
            action: "prompt",
            model: "gemini-4-neon-high",
            permissions: "auto",
            timeoutSeconds: 60,
            slashCommands: ["/tdd", "/missing-fail-cmd"],
            prompt: { source: "inline", text: "Fix" },
            maxOutputChars: 1000,
            then: { action: "stop", outcome: "fail" },
          },
        },
      ],
    };

    const fakeAgy = createFakeAgyReadiness({
      discoverModels: makeModelsReadyResult(),
      discoverSlashCommands: {
        ok: true,
        commands: [{ name: "tdd", description: "TDD skill" }],
        names: new Set(["tdd"]),
      },
    });

    const result = await runAgyPreflight(
      "implement",
      pipeline,
      DEFAULT_LOCATION,
      {
        agyReadiness: fakeAgy.readiness,
        which: () => null,
      }
    );

    expect(fakeAgy.discoverSlashCommandsCalls).toHaveLength(1);
    expect(fakeAgy.discoverSlashCommandsCalls[0]?.cwd).toBe(
      DEFAULT_LOCATION.projectRoot
    );
    expect(result.ok).toBe(false);

    if (!result.ok && !("interrupted" in result)) {
      expect(result.phase).toBe("agy");
      expect(result.issues.map((issue) => issue.path)).toEqual([
        "pipelines.implement.steps[0].slashCommands[1]",
        "pipelines.implement.steps[1].onSuccess.slashCommands[0]",
        "pipelines.implement.steps[1].onFail.slashCommands[1]",
      ]);
      expect(result.issues[0].message).toContain("/missing-step-cmd");
    }
  });

  it("hard-fails when /browser is configured and npx is missing on PATH", async () => {
    const pipeline: Pipeline = {
      conversation: "shared",
      steps: [
        {
          name: "VerifyWeb",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "dangerously-skip",
          timeoutSeconds: 600,
          slashCommands: ["/browser"],
          prompt: { source: "inline", text: "Verify web" },
        },
      ],
    };

    const fakeAgy = createFakeAgyReadiness({
      discoverModels: makeModelsReadyResult(),
      discoverSlashCommands: {
        ok: true,
        commands: [{ name: "browser", description: "Browser tools" }],
        names: new Set(["browser"]),
      },
    });

    const lookedUp: string[] = [];

    const result = await runAgyPreflight("web", pipeline, DEFAULT_LOCATION, {
      agyReadiness: fakeAgy.readiness,
      which: (cmd) => {
        lookedUp.push(cmd);

        return null;
      },
    });

    expect(lookedUp).toEqual(["npx"]);
    expect(result.ok).toBe(false);

    if (!result.ok && !("interrupted" in result)) {
      expect(result.phase).toBe("agy");
      expect(result.issues).toHaveLength(1);
      expect(result.issues[0].message).toContain("npx");
      expect(result.issues[0].message).toContain("/browser");
    }
  });

  it("emits a concise non-blocking execute_url warning under plan/accept-edits/auto when settings.json lacks execute_url(...), and stays silent when configured or under dangerously-skip", async () => {
    const tempDir = await makeTempDir();
    const missingSettingsPath = path.join(tempDir, "missing-settings.json");
    const emptyAllowSettingsPath = path.join(tempDir, "empty-allow.json");
    const configuredSettingsPath = path.join(tempDir, "configured.json");

    await writeFile(
      emptyAllowSettingsPath,
      JSON.stringify({ permissions: { allow: ["read_file"] } })
    );
    await writeFile(
      configuredSettingsPath,
      JSON.stringify({
        permissions: {
          allow: ["execute_url(localhost)", "execute_url(127.0.0.1)"],
        },
      })
    );

    const modeChecks = await Promise.all(
      (["plan", "accept-edits", "auto"] as const).map(async (mode) => {
        const [missingRes, emptyAllowRes, configuredRes] = await Promise.all([
          runAgyPreflight("web", makeBrowserPipeline(mode), DEFAULT_LOCATION, {
            agyReadiness: makeBrowserFakeReadiness().readiness,
            which: () => "/usr/local/bin/npx",
            settingsPath: missingSettingsPath,
          }),
          runAgyPreflight("web", makeBrowserPipeline(mode), DEFAULT_LOCATION, {
            agyReadiness: makeBrowserFakeReadiness().readiness,
            which: () => "/usr/local/bin/npx",
            settingsPath: emptyAllowSettingsPath,
          }),
          runAgyPreflight("web", makeBrowserPipeline(mode), DEFAULT_LOCATION, {
            agyReadiness: makeBrowserFakeReadiness().readiness,
            which: () => "/usr/local/bin/npx",
            settingsPath: configuredSettingsPath,
          }),
        ]);

        return { missingRes, emptyAllowRes, configuredRes };
      })
    );

    for (const { missingRes, emptyAllowRes, configuredRes } of modeChecks) {
      expect(missingRes.ok).toBe(true);

      if (missingRes.ok) {
        expect(missingRes.warnings).toHaveLength(1);
        expect(missingRes.warnings?.[0]).toContain("execute_url");
        expect(missingRes.warnings?.[0]).toContain("permissions.allow");
      }

      expect(emptyAllowRes.ok).toBe(true);

      if (emptyAllowRes.ok) {
        expect(emptyAllowRes.warnings).toHaveLength(1);
      }

      expect(configuredRes).toEqual({ ok: true, skipped: false });
    }

    const skipRes = await runAgyPreflight(
      "web",
      makeBrowserPipeline("dangerously-skip"),
      DEFAULT_LOCATION,
      {
        agyReadiness: makeBrowserFakeReadiness().readiness,
        which: () => "/usr/local/bin/npx",
        settingsPath: missingSettingsPath,
      }
    );

    expect(skipRes).toEqual({ ok: true, skipped: false });
  });

  it("verifies real fake-agy subprocess probe for multi-notification deduplication, RPC error, and probe timeout", async () => {
    const pipeline: Pipeline = {
      conversation: "shared",
      steps: [
        {
          name: "VerifyWeb",
          type: "prompt",
          model: "gemini-4-hydrogen-low",
          permissions: "dangerously-skip",
          timeoutSeconds: 600,
          slashCommands: ["/browser", "/tdd"],
          prompt: { source: "inline", text: "Verify web" },
        },
      ],
    };

    const okHarness = trackHarness(
      createFakeAgyHarness({
        acpTurns: [
          {
            availableCommandUpdates: [
              [{ name: "browser", description: "first" }],
              [
                { name: "browser", description: "second" },
                { name: "tdd", description: "skill" },
              ],
            ],
          },
        ],
      })
    );

    const okResult = await runAgyPreflight(
      "web",
      pipeline,
      {
        projectRoot: okHarness.rootDir,
        configPath: path.join(okHarness.rootDir, "hopper.json"),
      },
      {
        agyReadiness: createAgyReadiness({
          which: () => okHarness.agyPath,
        }),
        env: okHarness.env(),
        which: () => "/usr/local/bin/npx",
      }
    );

    expect(okResult).toEqual({ ok: true, skipped: false });

    const rpcErrHarness = trackHarness(
      createFakeAgyHarness({
        acpTurns: [
          {
            rpcErrorOnMethod: {
              method: "session/new",
              code: -32_001,
              message: "ACP session creation failed",
            },
          },
        ],
      })
    );

    const rpcErrResult = await runAgyPreflight(
      "web",
      pipeline,
      {
        projectRoot: rpcErrHarness.rootDir,
        configPath: path.join(rpcErrHarness.rootDir, "hopper.json"),
      },
      {
        agyReadiness: createAgyReadiness({
          which: () => rpcErrHarness.agyPath,
        }),
        env: rpcErrHarness.env(),
        which: () => "/usr/local/bin/npx",
      }
    );

    expect(rpcErrResult.ok).toBe(false);

    if (!rpcErrResult.ok && !("interrupted" in rpcErrResult)) {
      expect(rpcErrResult.phase).toBe("agy");
      expect(rpcErrResult.issues[0].message).toContain(
        "ACP session creation failed"
      );
    }

    const timeoutHarness = trackHarness(
      createFakeAgyHarness({
        acpTurns: [{ stallOnMethod: "session/new" }],
      })
    );

    const timeoutResult = await runAgyPreflight(
      "web",
      pipeline,
      {
        projectRoot: timeoutHarness.rootDir,
        configPath: path.join(timeoutHarness.rootDir, "hopper.json"),
      },
      {
        agyReadiness: createAgyReadiness({
          which: () => timeoutHarness.agyPath,
        }),
        env: timeoutHarness.env(),
        timeoutMs: 150,
        which: () => "/usr/local/bin/npx",
      }
    );

    expect(timeoutResult.ok).toBe(false);

    if (!timeoutResult.ok && !("interrupted" in timeoutResult)) {
      expect(timeoutResult.phase).toBe("agy");
      expect(timeoutResult.issues[0].message).toContain("timed out");
    }
  });

  it("validates addToContext.model against live agy models for isolated-override prompt steps in shared pipelines", async () => {
    const pipeline: Pipeline = {
      conversation: "shared",
      steps: [
        {
          name: "Implement",
          type: "prompt",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 600,
          prompt: { source: "inline", text: "Implement #{{issue.number}}" },
        },
        {
          name: "Audit",
          type: "prompt",
          conversation: "isolated",
          model: "gemini-4-neon-high",
          permissions: "plan",
          timeoutSeconds: 300,
          prompt: { source: "inline", text: "Audit #{{issue.number}}" },
          addToContext: {
            mode: "summarize",
            model: "nonexistent-summarizer-slug",
            timeoutSeconds: 60,
          },
        },
      ],
    };

    const fakeAgy = createFakeAgyReadiness({
      discoverModels: makeModelsReadyResult(),
    });

    const result = await runAgyPreflight(
      "implement",
      pipeline,
      DEFAULT_LOCATION,
      {
        agyReadiness: fakeAgy.readiness,
      }
    );

    expect(result.ok).toBe(false);

    if (!result.ok && !("interrupted" in result)) {
      expect(result.phase).toBe("agy");
      expect(result.issues.map((issue) => issue.path)).toEqual([
        "pipelines.implement.steps[1].addToContext.model",
      ]);
      expect(result.issues[0].message).toContain("nonexistent-summarizer-slug");
    }
  });
});
