/* oxlint-disable unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key. */
import { afterEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { HOPPER_CONFIG_VERSION } from "./hopper-config-schema.ts";
import {
  formatConfigJsonPath,
  formatHopperConfigValidationReport,
  loadHopperConfig,
  resolveHopperConfigLocation,
  resolveHopperConfigPath,
  validateHopperConfigObject,
  validateHopperConfigText,
} from "./hopper-config.ts";

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hopper-config-test-"));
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

const makeBaseConfig = () => ({
  version: HOPPER_CONFIG_VERSION,
  defaultPipeline: "implement",
  workspace: { mode: "in-place" as const },
  flow: {
    includeLabels: {
      mode: "match-all" as const,
      labels: ["hopper", "ready-for-agent"],
    },
    excludeLabels: { mode: "any" as const, labels: ["wontfix"] },
    skipParentIssues: true,
    skipBlockedIssues: true,
    skipIssuesWithOpenPr: true,
    excludeIssueTypes: { mode: "any" as const, types: ["Epic"] },
  },
  pipelines: {
    implement: {
      conversation: "isolated" as const,
      steps: [
        {
          name: "Implement",
          type: "prompt" as const,
          model: "gemini-4-neon-high",
          permissions: "auto" as const,
          timeoutSeconds: 600,
          prompt: {
            source: "file" as const,
            path: ".hopper/prompts/implement.md",
          },
          addToContext: {
            mode: "summarize" as const,
            model: "gemini-helium-low",
            timeoutSeconds: 120,
          },
        },
        {
          name: "Verify",
          type: "command" as const,
          command: "bun run test",
          timeoutSeconds: 180,
          addToContext: { mode: "full" as const, maxOutputChars: 8000 },
          onSuccess: { action: "continue" as const },
          onFail: {
            action: "prompt" as const,
            model: "gemini-4-neon-high",
            permissions: "auto" as const,
            timeoutSeconds: 300,
            prompt: {
              source: "inline" as const,
              text: "Fix test failure for #{{issue.number}}.",
            },
            maxOutputChars: 8000,
            then: { action: "retry" as const, maxRetries: 2 },
          },
        },
      ],
    },
  },
});

describe("formatConfigJsonPath", () => {
  it("formats root, dot/bracket paths, and special-character keys canonically", () => {
    expect(formatConfigJsonPath([])).toBe("<root>");
    expect(formatConfigJsonPath(["$schema"])).toBe("$schema");
    expect(
      formatConfigJsonPath([
        "pipelines",
        "implement",
        "steps",
        1,
        "onFail",
        "then",
        "target",
      ])
    ).toBe("pipelines.implement.steps[1].onFail.then.target");
    expect(
      formatConfigJsonPath(["pipelines", "my.pipe", "steps", 0, "name"])
    ).toBe('pipelines["my.pipe"].steps[0].name');
    expect(formatConfigJsonPath(["pipelines", "my-pipe"])).toBe(
      'pipelines["my-pipe"]'
    );
    expect(formatConfigJsonPath(["pipelines", "123", 'a"b'])).toBe(
      'pipelines["123"]["a\\"b"]'
    );
    expect(formatConfigJsonPath(["my.root"])).toBe('["my.root"]');
  });
});

describe("Phase 1: Discovery & Read", () => {
  it("resolves <git-root>/hopper.json from a nested directory and loads a valid config", async () => {
    const root = await makeTempDir();
    const nested = path.join(root, "packages", "core", "src");
    await mkdir(path.join(root, ".git"), { recursive: true });
    await mkdir(nested, { recursive: true });

    const configPath = path.join(root, "hopper.json");
    await writeFile(configPath, JSON.stringify(makeBaseConfig(), null, 2));

    expect(await resolveHopperConfigLocation(nested)).toEqual({
      projectRoot: root,
      configPath,
    });
    expect(await resolveHopperConfigPath(nested)).toBe(configPath);

    const result = await loadHopperConfig({ cwd: nested });
    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.projectRoot).toBe(root);
      expect(result.configPath).toBe(configPath);
      expect(result.config.defaultPipeline).toBe("implement");
    }
  });

  it("supports .git files for worktrees and submodules", async () => {
    const worktreeRoot = await makeTempDir();
    const nested = path.join(worktreeRoot, "sub");
    await mkdir(nested, { recursive: true });
    await writeFile(
      path.join(worktreeRoot, ".git"),
      "gitdir: /some/repo/.git/worktrees/feat\n"
    );
    await writeFile(
      path.join(worktreeRoot, "hopper.json"),
      JSON.stringify(makeBaseConfig())
    );

    const result = await loadHopperConfig({ cwd: nested });
    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.projectRoot).toBe(worktreeRoot);
    }
  });

  it("falls back to <cwd>/hopper.json outside git and does not walk upward to parent hopper.json", async () => {
    const parent = await makeTempDir();
    const child = path.join(parent, "child");
    await mkdir(child, { recursive: true });
    await writeFile(
      path.join(parent, "hopper.json"),
      JSON.stringify(makeBaseConfig())
    );

    // Child has no hopper.json and no .git; must fail in Phase 1 without merging parent
    const missingInChild = await loadHopperConfig({ cwd: child });
    expect(missingInChild.ok).toBe(false);

    if (!missingInChild.ok) {
      expect(missingInChild.phase).toBe("discovery");
      expect(missingInChild.exitCode).toBe(1);
      expect(missingInChild.configPath).toBe(path.join(child, "hopper.json"));
    }

    // Loading directly from parent succeeds
    const foundInParent = await loadHopperConfig({ cwd: parent });
    expect(foundInParent.ok).toBe(true);
  });

  it("fails in Phase 1 when hopper.json is unreadable, a directory, or invalid UTF-8", async () => {
    const dirWithUnreadable = await makeTempDir();
    const unreadablePath = path.join(dirWithUnreadable, "hopper.json");
    await writeFile(unreadablePath, JSON.stringify(makeBaseConfig()));
    await chmod(unreadablePath, 0o000);

    try {
      const result = await loadHopperConfig({ cwd: dirWithUnreadable });
      expect(result.ok).toBe(false);

      if (!result.ok) {
        expect(result.phase).toBe("discovery");
        expect(result.configPath).toBe(unreadablePath);
      }
    } finally {
      await chmod(unreadablePath, 0o600);
    }

    const dirWithFolder = await makeTempDir();
    await mkdir(path.join(dirWithFolder, "hopper.json"));
    const folderResult = await loadHopperConfig({ cwd: dirWithFolder });
    expect(folderResult.ok).toBe(false);

    if (!folderResult.ok) {
      expect(folderResult.phase).toBe("discovery");
    }

    const dirWithInvalidUtf8 = await makeTempDir();
    await writeFile(
      path.join(dirWithInvalidUtf8, "hopper.json"),
      Buffer.from([0xff, 0xfe, 0x00])
    );
    const utf8Result = await loadHopperConfig({ cwd: dirWithInvalidUtf8 });
    expect(utf8Result.ok).toBe(false);

    if (!utf8Result.ok) {
      expect(utf8Result.phase).toBe("discovery");
    }
  });
});

describe("Phase 2: JSON Parse & Version Gate", () => {
  it("fails in Phase 2 on invalid JSON syntax or JSONC comments", () => {
    const result = validateHopperConfigText(
      '{ /* comment */ "version": 1 }',
      DEFAULT_LOCATION
    );

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.phase).toBe("parse");
      expect(result.exitCode).toBe(1);
      expect(result.issues[0].path).toBe("<root>");
    }
  });

  it("fails in Phase 2 when root is null, an array, or a primitive", () => {
    for (const raw of ["null", "[]", '"hello"', "42", "true"]) {
      const result = validateHopperConfigText(raw, DEFAULT_LOCATION);
      expect(result.ok).toBe(false);

      if (!result.ok) {
        expect(result.phase).toBe("parse");
        expect(result.issues[0].path).toBe("<root>");
      }
    }
  });

  it("fails cleanly in Phase 2 on missing or unsupported version before running Phase 3", () => {
    const missingVersion = validateHopperConfigObject(
      { unexpectedField: true },
      DEFAULT_LOCATION
    );

    expect(missingVersion.ok).toBe(false);

    if (!missingVersion.ok) {
      expect(missingVersion.phase).toBe("parse");
      expect(missingVersion.issues).toHaveLength(1);
      expect(missingVersion.issues[0].path).toBe("version");
    }

    const versionTwo = validateHopperConfigObject(
      { version: 2, futureField: "ignored-by-phase-2" },
      DEFAULT_LOCATION
    );

    expect(versionTwo.ok).toBe(false);

    if (!versionTwo.ok) {
      expect(versionTwo.phase).toBe("parse");
      expect(versionTwo.issues).toHaveLength(1);
      expect(versionTwo.issues[0].path).toBe("version");
      expect(versionTwo.issues[0].message).toContain("2");
    }
  });

  it("does not misclassify nested undefined or NaN values as a Phase 2 non-object root", () => {
    const withUndefinedSchema = validateHopperConfigObject(
      { ...makeBaseConfig(), $schema: undefined },
      DEFAULT_LOCATION
    );

    expect(withUndefinedSchema.ok).toBe(true);

    const base = makeBaseConfig();
    const [firstStep] = base.pipelines.implement.steps;

    if (firstStep === undefined) {
      throw new Error("Expected first step");
    }

    const withNaNTimeout = validateHopperConfigObject(
      {
        ...base,
        pipelines: {
          implement: {
            conversation: "isolated",
            steps: [{ ...firstStep, timeoutSeconds: Number.NaN }],
          },
        },
      },
      DEFAULT_LOCATION
    );

    expect(withNaNTimeout.ok).toBe(false);

    if (!withNaNTimeout.ok) {
      expect(withNaNTimeout.phase).toBe("schema");
      expect(withNaNTimeout.issues.map((i) => i.path)).toContain(
        "pipelines.implement.steps[0].timeoutSeconds"
      );
    }
  });
});

describe("Phase 3: Cross-Field & Referential Integrity", () => {
  it("enforces case-sensitive defaultPipeline matching a declared key in pipelines", () => {
    const badCase = { ...makeBaseConfig(), defaultPipeline: "Implement" };
    const result = validateHopperConfigObject(badCase, DEFAULT_LOCATION);

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.phase).toBe("schema");
      expect(result.issues.map((i) => i.path)).toContain("defaultPipeline");
    }
  });

  it("enforces case-sensitive unique step.name within each pipeline while allowing duplicates across pipelines", () => {
    const base = makeBaseConfig();
    const [firstStep, secondStep] = base.pipelines.implement.steps;

    if (firstStep === undefined || secondStep === undefined) {
      throw new Error("Expected two steps in base config");
    }

    const dupSamePipeline = {
      ...base,
      pipelines: {
        implement: {
          conversation: "isolated" as const,
          steps: [
            firstStep,
            {
              ...secondStep,
              name: "Implement",
            },
          ],
        },
      },
    };

    const dupResult = validateHopperConfigObject(
      dupSamePipeline,
      DEFAULT_LOCATION
    );

    expect(dupResult.ok).toBe(false);

    if (!dupResult.ok) {
      expect(dupResult.phase).toBe("schema");
      expect(dupResult.issues.map((i) => i.path)).toContain(
        "pipelines.implement.steps[1].name"
      );
    }

    // Distinct casing in same pipeline and identical name in another pipeline both pass
    const distinctCaseAndCrossPipeline = {
      ...base,
      pipelines: {
        implement: {
          conversation: "isolated" as const,
          steps: [
            firstStep,
            {
              ...secondStep,
              name: "implement",
            },
          ],
        },
        review: {
          conversation: "shared" as const,
          steps: [
            {
              name: "Implement",
              type: "prompt" as const,
              model: "gemini-4-neon-high",
              permissions: "plan" as const,
              timeoutSeconds: 60,
              prompt: { source: "inline" as const, text: "Review" },
            },
          ],
        },
      },
    };

    expect(
      validateHopperConfigObject(distinctCaseAndCrossPipeline, DEFAULT_LOCATION)
        .ok
    ).toBe(true);
  });

  it("validates case-sensitive jump.target across onSuccess, onFail, and handler then, rejecting self-jumps while allowing unreachable steps", () => {
    const base = makeBaseConfig();

    const withBadJumps = {
      ...base,
      pipelines: {
        "my.pipe": {
          conversation: "isolated" as const,
          steps: [
            {
              name: "StepA",
              type: "command" as const,
              command: "echo a",
              timeoutSeconds: 30,
              addToContext: { mode: "none" as const },
              onSuccess: {
                action: "jump" as const,
                target: "stepa",
                maxJumps: 1,
              },
              onFail: {
                action: "command" as const,
                command: "echo fix",
                timeoutSeconds: 30,
                then: {
                  action: "jump" as const,
                  target: "StepA",
                  maxJumps: 1,
                },
              },
            },
            {
              name: "StepB",
              type: "command" as const,
              command: "echo b",
              timeoutSeconds: 30,
              addToContext: { mode: "none" as const },
              onSuccess: {
                action: "prompt" as const,
                model: "gemini-4-neon-high",
                permissions: "plan" as const,
                timeoutSeconds: 30,
                prompt: { source: "inline" as const, text: "Summarize" },
                maxOutputChars: 1000,
                then: {
                  action: "jump" as const,
                  target: "MissingStep",
                  maxJumps: 1,
                },
              },
              onFail: {
                action: "jump" as const,
                target: "StepB",
                maxJumps: 1,
              },
            },
          ],
        },
      },
      defaultPipeline: "my.pipe",
    };

    const result = validateHopperConfigObject(withBadJumps, DEFAULT_LOCATION);
    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.phase).toBe("schema");
      const paths = result.issues.map((i) => i.path);
      expect(paths).toContain('pipelines["my.pipe"].steps[0].onSuccess.target');
      expect(paths).toContain(
        'pipelines["my.pipe"].steps[0].onFail.then.target'
      );
      expect(paths).toContain(
        'pipelines["my.pipe"].steps[1].onSuccess.then.target'
      );
      expect(paths).toContain('pipelines["my.pipe"].steps[1].onFail.target');
    }

    // Valid backward jump + unreachable step after unconditional stop is allowed
    const withValidJumpAndUnreachable = {
      ...base,
      defaultPipeline: "loop",
      pipelines: {
        loop: {
          conversation: "isolated" as const,
          steps: [
            {
              name: "First",
              type: "command" as const,
              command: "echo 1",
              timeoutSeconds: 30,
              addToContext: { mode: "none" as const },
              onSuccess: {
                action: "stop" as const,
                outcome: "success" as const,
              },
              onFail: { action: "stop" as const, outcome: "fail" as const },
            },
            {
              name: "Unreachable",
              type: "command" as const,
              command: "echo 2",
              timeoutSeconds: 30,
              addToContext: { mode: "none" as const },
              onSuccess: {
                action: "jump" as const,
                target: "First",
                maxJumps: 2,
              },
              onFail: { action: "stop" as const, outcome: "fail" as const },
            },
          ],
        },
      },
    };

    expect(
      validateHopperConfigObject(withValidJumpAndUnreachable, DEFAULT_LOCATION)
        .ok
    ).toBe(true);
  });

  it("enforces lexical project-relative POSIX prompt.file.path on prompt steps and prompt Outcome Handlers", () => {
    const base = makeBaseConfig();

    for (const badPath of [
      "/etc/passwd",
      "/prompts/implement.md",
      "../outside.md",
      "prompts/../../outside.md",
      "..",
      ".",
      "./",
      "prompts/dir/",
      "prompts/bad\0file.md",
    ]) {
      const withBadStepPath = {
        ...base,
        pipelines: {
          implement: {
            conversation: "isolated" as const,
            steps: [
              {
                ...base.pipelines.implement.steps[0],
                prompt: { source: "file" as const, path: badPath },
              },
            ],
          },
        },
      };

      const stepResult = validateHopperConfigObject(
        withBadStepPath,
        DEFAULT_LOCATION
      );

      expect(stepResult.ok).toBe(false);

      if (!stepResult.ok) {
        expect(stepResult.issues.map((i) => i.path)).toContain(
          "pipelines.implement.steps[0].prompt.path"
        );
      }
    }

    // Also checks prompt Outcome Handler file path on both onSuccess and onFail
    const [, verifyStep] = base.pipelines.implement.steps;

    if (verifyStep === undefined || verifyStep.type !== "command") {
      throw new Error("Expected command step at index 1");
    }

    const withBadHandlerPath = {
      ...base,
      pipelines: {
        implement: {
          conversation: "isolated" as const,
          steps: [
            {
              ...verifyStep,
              onSuccess: {
                action: "prompt" as const,
                model: "gemini-4-neon-high",
                permissions: "dangerously-skip" as const,
                timeoutSeconds: 60,
                prompt: { source: "file" as const, path: "/abs/on-success.md" },
                maxOutputChars: 1000,
                then: { action: "continue" as const },
              },
              onFail: {
                ...verifyStep.onFail,
                prompt: { source: "file" as const, path: "../escape.md" },
              },
            },
          ],
        },
      },
    };

    const handlerResult = validateHopperConfigObject(
      withBadHandlerPath,
      DEFAULT_LOCATION
    );

    expect(handlerResult.ok).toBe(false);

    if (!handlerResult.ok) {
      const paths = handlerResult.issues.map((i) => i.path);
      expect(paths).toContain(
        "pipelines.implement.steps[0].onSuccess.prompt.path"
      );
      expect(paths).toContain(
        "pipelines.implement.steps[0].onFail.prompt.path"
      );
    }

    // Valid relative paths including internal '..' staying inside root and '..hidden.md'
    for (const goodPath of [
      ".hopper/prompts/implement.md",
      "./prompts/implement.md",
      "prompts/sub/../implement.md",
      "..hidden.md",
    ]) {
      const withGoodPath = {
        ...base,
        pipelines: {
          implement: {
            conversation: "isolated" as const,
            steps: [
              {
                ...base.pipelines.implement.steps[0],
                prompt: { source: "file" as const, path: goodPath },
              },
            ],
          },
        },
      };

      expect(
        validateHopperConfigObject(withGoodPath, DEFAULT_LOCATION).ok
      ).toBe(true);
    }
  });

  it("enforces case-insensitive Flow Filter intra-array deduplication and include/exclude overlap rejection", () => {
    const base = makeBaseConfig();

    const withFlowErrors = {
      ...base,
      flow: {
        includeLabels: {
          mode: "match-any" as const,
          labels: ["Bug", "bug", "Ready"],
        },
        excludeLabels: {
          mode: "any" as const,
          labels: ["Wontfix", "wontfix", "READY"],
        },
        skipParentIssues: true,
        skipBlockedIssues: true,
        skipIssuesWithOpenPr: true,
        excludeIssueTypes: {
          mode: "any" as const,
          types: ["Epic", "epic"],
        },
      },
    };

    const result = validateHopperConfigObject(withFlowErrors, DEFAULT_LOCATION);
    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.phase).toBe("schema");
      const paths = result.issues.map((i) => i.path);
      expect(paths).toContain("flow.includeLabels.labels[1]");
      expect(paths).toContain("flow.excludeLabels.labels[1]");
      expect(paths).toContain("flow.excludeLabels.labels[2]");
      expect(paths).toContain("flow.excludeIssueTypes.types[1]");
    }
  });

  it("aggregates Zod schema errors and cross-field errors together within Phase 3", () => {
    const base = makeBaseConfig();

    const withMixedErrors = {
      ...base,
      defaultPipeline: "nonexistent",
      extraKey: 123,
      flow: {
        includeLabels: { mode: "match-all" as const, labels: ["hopper"] },
        excludeLabels: { mode: "any" as const, labels: ["HOPPER"] },
        skipParentIssues: true,
        skipBlockedIssues: true,
        skipIssuesWithOpenPr: true,
        excludeIssueTypes: { mode: "none" as const },
      },
    };

    const result = validateHopperConfigObject(
      withMixedErrors,
      DEFAULT_LOCATION
    );

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.phase).toBe("schema");
      const paths = result.issues.map((i) => i.path);
      expect(paths).toContain("<root>");
      expect(paths).toContain("defaultPipeline");
      expect(paths).toContain("flow.excludeLabels.labels[0]");
    }
  });

  it("rejects workspace.copyFiles entries that are absolute or escape via ..", () => {
    const base = makeBaseConfig();

    const withEscapingCopyFiles = {
      ...base,
      workspace: {
        mode: "worktree" as const,
        baseBranch: { mode: "auto" as const },
        copyFiles: [".env", "/etc/passwd", "../secret.txt", "nested/../../out"],
        setup: { mode: "none" as const },
        cleanup: "on-success" as const,
        requireCleanExit: true,
      },
    };

    const result = validateHopperConfigObject(
      withEscapingCopyFiles,
      DEFAULT_LOCATION
    );

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.phase).toBe("schema");
      const paths = result.issues.map((i) => i.path);
      expect(paths).toContain("workspace.copyFiles[1]");
      expect(paths).toContain("workspace.copyFiles[2]");
      expect(paths).toContain("workspace.copyFiles[3]");
      expect(paths).not.toContain("workspace.copyFiles[0]");
    }
  });

  it("reports Phase 3 validation issues with exact paths for invalid, duplicate, and disallowed slashCommands on steps and outcome handlers", () => {
    const base = makeBaseConfig();
    const [implementStep, verifyStep] = base.pipelines.implement.steps;

    if (
      implementStep === undefined ||
      implementStep.type !== "prompt" ||
      verifyStep === undefined ||
      verifyStep.type !== "command"
    ) {
      throw new Error("Expected prompt step 0 and command step 1");
    }

    const withSlashCommandErrors = {
      ...base,
      pipelines: {
        implement: {
          conversation: "isolated" as const,
          steps: [
            {
              ...implementStep,
              slashCommands: ["/browser", "/BROWSER", "/GOAL", "bad cmd"],
            },
            {
              ...verifyStep,
              onSuccess: {
                action: "prompt" as const,
                model: "gemini-4-neon-high",
                permissions: "auto" as const,
                timeoutSeconds: 60,
                slashCommands: ["/grill-me"],
                prompt: { source: "inline" as const, text: "Check" },
                maxOutputChars: 1000,
                // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
                then: { action: "continue" as const },
              },
              onFail: {
                ...verifyStep.onFail,
                slashCommands: ["/tdd", "/TDD", "/plan"],
              },
            },
          ],
        },
      },
    };

    const result = validateHopperConfigObject(
      withSlashCommandErrors,
      DEFAULT_LOCATION
    );

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.phase).toBe("schema");
      const paths = result.issues.map((i) => i.path);
      expect(paths).toContain("pipelines.implement.steps[0].slashCommands[1]");
      expect(paths).toContain("pipelines.implement.steps[0].slashCommands[2]");
      expect(paths).toContain("pipelines.implement.steps[0].slashCommands[3]");
      expect(paths).toContain(
        "pipelines.implement.steps[1].onSuccess.slashCommands[0]"
      );
      expect(paths).toContain(
        "pipelines.implement.steps[1].onFail.slashCommands[1]"
      );
      expect(paths).toContain(
        "pipelines.implement.steps[1].onFail.slashCommands[2]"
      );
    }
  });
});

describe("formatHopperConfigValidationReport", () => {
  it("renders resolved config path, failing phase name, bulleted <path>: <message> lines, and actionable hints across Phases 1–3", async () => {
    const emptyDir = await makeTempDir();
    const phase1Failure = await loadHopperConfig({ cwd: emptyDir });
    expect(phase1Failure.ok).toBe(false);

    if (!phase1Failure.ok) {
      const report = formatHopperConfigValidationReport(phase1Failure);
      expect(report).toContain(path.join(emptyDir, "hopper.json"));
      expect(report).toContain("Phase 1 (Discovery & Read)");
      expect(report).toContain("- <root>:");
      expect(report).toContain(
        "Hint: Run `hopper init` or create `hopper.json` at your project root."
      );
      expect(phase1Failure.issues[0].hint).toBe(
        "Run `hopper init` or create `hopper.json` at your project root."
      );
    }

    const failure = validateHopperConfigObject(
      { version: 2 },
      DEFAULT_LOCATION
    );

    expect(failure.ok).toBe(false);

    if (!failure.ok) {
      const report = formatHopperConfigValidationReport(failure);
      expect(report).toContain("/repo/hopper.json");
      expect(report).toContain("Phase 2 (JSON Parse & Version Gate)");
      expect(report).toContain("- version:");
      expect(report).toContain("Hint:");
    }

    const phase3Failure = validateHopperConfigObject(
      { ...makeBaseConfig(), defaultPipeline: "missing" },
      DEFAULT_LOCATION
    );

    expect(phase3Failure.ok).toBe(false);

    if (!phase3Failure.ok) {
      const report = formatHopperConfigValidationReport(phase3Failure);
      expect(report).toContain("/repo/hopper.json");
      expect(report).toContain(
        "Phase 3 (Static Schema & Referential Integrity)"
      );
      expect(report).toContain("- defaultPipeline:");
      expect(report).toContain("Hint:");
    }
  });
});
