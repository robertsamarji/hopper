import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  runAgyPreflight,
  runPromptFilesystemPreflight,
  selectHopperPipeline,
} from "../hopper-config-preflight.ts";
import type { HopperConfig } from "../hopper-config-schema.ts";
import { loadHopperConfig } from "../hopper-config.ts";
import {
  buildStarterConfig,
  getStarterConfigPromptAssets,
  STARTER_CONFIG_DEFAULT_PIPELINE,
  STARTER_CONFIG_FLOW_FILTER,
  STARTER_CONFIG_SCHEMA_URL,
} from "./builder.ts";

const collectConfigFilePromptPaths = (config: HopperConfig): Set<string> => {
  const paths = new Set<string>();

  for (const pipeline of Object.values(config.pipelines)) {
    for (const step of pipeline.steps) {
      if (step.type === "prompt") {
        if (step.prompt.source === "file") {
          paths.add(step.prompt.path);
        }

        continue;
      }

      if (
        step.onSuccess.action === "prompt" &&
        step.onSuccess.prompt.source === "file"
      ) {
        paths.add(step.onSuccess.prompt.path);
      }

      if (
        step.onFail.action === "prompt" &&
        step.onFail.prompt.source === "file"
      ) {
        paths.add(step.onFail.prompt.path);
      }
    }
  }

  return paths;
};

describe("buildStarterConfig", () => {
  it("bundles all 7 prompts as raw Markdown text starting with '# ' and no rendered HTML", () => {
    const assets = getStarterConfigPromptAssets();

    expect(assets.map((asset) => asset.relativePath)).toEqual([
      ".hopper/prompts/implement.md",
      ".hopper/prompts/fix-checks.md",
      ".hopper/prompts/review-standards.md",
      ".hopper/prompts/review-spec.md",
      ".hopper/prompts/address-review.md",
      ".hopper/prompts/verify.md",
      ".hopper/prompts/ship.md",
    ]);

    for (const asset of assets) {
      expect(asset.content.startsWith("# ")).toBe(true);
      expect(asset.content).not.toContain("<h1>");
      expect(asset.content).not.toContain("<!DOCTYPE");
      expect(asset.content.endsWith("\n")).toBe(true);
    }
  });

  it("builds the exact 10-step HopperConfig, Flow Filter, 2-space JSON, and 1:1 8-file manifest", () => {
    const built = buildStarterConfig({
      primaryModel: "gemini-4-neon-high",
      summarizerModel: "gemini-helium-low",
      scripts: {
        check: "bun run fix && bun run check",
        typecheck: "bun run typecheck",
        test: "bun run test",
      },
    });

    expect(built.config.$schema).toBe(STARTER_CONFIG_SCHEMA_URL);
    expect(built.config.version).toBe(1);
    expect(built.config.defaultPipeline).toBe(STARTER_CONFIG_DEFAULT_PIPELINE);
    expect(built.config.flow).toEqual(STARTER_CONFIG_FLOW_FILTER);
    expect(built.config.flow).toEqual({
      includeLabels: { mode: "match-any", labels: ["ready-for-agent"] },
      excludeLabels: {
        mode: "any",
        labels: ["needs-triage", "needs-info", "ready-for-human", "wontfix"],
      },
      skipParentIssues: true,
      skipBlockedIssues: true,
      excludeIssueTypes: { mode: "none" },
    });

    const pipeline = built.config.pipelines["implement-and-ship"];
    expect(pipeline).toBeDefined();
    expect(pipeline?.conversation).toBe("isolated");

    if (pipeline === undefined || pipeline.conversation !== "isolated") {
      throw new Error("Expected isolated implement-and-ship pipeline");
    }

    expect(pipeline.steps.map((step) => step.name)).toEqual([
      "implement",
      "check",
      "typecheck",
      "test",
      "review-standards",
      "review-spec",
      "address-review",
      "verify",
      "final-checks",
      "ship",
    ]);

    const expectedOnFail = {
      action: "prompt" as const,
      model: "gemini-4-neon-high",
      permissions: "auto" as const,
      timeoutSeconds: 300,
      prompt: {
        source: "file" as const,
        path: ".hopper/prompts/fix-checks.md",
      },
      maxOutputChars: 12_000,
      // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
      then: {
        action: "retry" as const,
        maxRetries: 2,
      },
    };

    expect(pipeline.steps).toEqual([
      {
        name: "implement",
        type: "prompt",
        model: "gemini-4-neon-high",
        permissions: "auto",
        timeoutSeconds: 1200,
        prompt: { source: "file", path: ".hopper/prompts/implement.md" },
        addToContext: {
          mode: "summarize",
          model: "gemini-helium-low",
          timeoutSeconds: 120,
        },
      },
      {
        name: "check",
        type: "command",
        command: "bun run fix && bun run check",
        timeoutSeconds: 120,
        addToContext: { mode: "basic" },
        onSuccess: { action: "continue" },
        onFail: expectedOnFail,
      },
      {
        name: "typecheck",
        type: "command",
        command: "bun run typecheck",
        timeoutSeconds: 180,
        addToContext: { mode: "basic" },
        onSuccess: { action: "continue" },
        onFail: expectedOnFail,
      },
      {
        name: "test",
        type: "command",
        command: "bun run test",
        timeoutSeconds: 300,
        addToContext: { mode: "basic" },
        onSuccess: { action: "continue" },
        onFail: expectedOnFail,
      },
      {
        name: "review-standards",
        type: "prompt",
        model: "gemini-4-neon-high",
        permissions: "plan",
        timeoutSeconds: 300,
        prompt: {
          source: "file",
          path: ".hopper/prompts/review-standards.md",
        },
        addToContext: {
          mode: "summarize",
          model: "gemini-helium-low",
          timeoutSeconds: 120,
        },
      },
      {
        name: "review-spec",
        type: "prompt",
        model: "gemini-4-neon-high",
        permissions: "plan",
        timeoutSeconds: 300,
        prompt: { source: "file", path: ".hopper/prompts/review-spec.md" },
        addToContext: {
          mode: "summarize",
          model: "gemini-helium-low",
          timeoutSeconds: 120,
        },
      },
      {
        name: "address-review",
        type: "prompt",
        model: "gemini-4-neon-high",
        permissions: "auto",
        timeoutSeconds: 600,
        prompt: { source: "file", path: ".hopper/prompts/address-review.md" },
        addToContext: {
          mode: "summarize",
          model: "gemini-helium-low",
          timeoutSeconds: 120,
        },
      },
      {
        name: "verify",
        type: "prompt",
        model: "gemini-4-neon-high",
        permissions: "auto",
        timeoutSeconds: 600,
        prompt: { source: "file", path: ".hopper/prompts/verify.md" },
        addToContext: {
          mode: "summarize",
          model: "gemini-helium-low",
          timeoutSeconds: 120,
        },
      },
      {
        name: "final-checks",
        type: "command",
        command:
          "bun run fix && bun run check && bun run typecheck && bun run test",
        timeoutSeconds: 480,
        addToContext: { mode: "basic" },
        onSuccess: { action: "continue" },
        onFail: expectedOnFail,
      },
      {
        name: "ship",
        type: "prompt",
        model: "gemini-4-neon-high",
        permissions: "dangerously-skip",
        timeoutSeconds: 600,
        prompt: { source: "file", path: ".hopper/prompts/ship.md" },
        addToContext: { mode: "none" },
      },
    ]);

    expect(built.configJson).toBe(`${JSON.stringify(built.config, null, 2)}\n`);

    expect(built.manifest).toHaveLength(8);
    expect(built.manifest.at(-1)).toEqual({
      relativePath: "hopper.json",
      content: built.configJson,
      kind: "config",
    });

    const manifestPromptPaths = new Set(
      built.manifest
        .filter((entry) => entry.kind === "prompt")
        .map((entry) => entry.relativePath)
    );

    const configPromptPaths = collectConfigFilePromptPaths(built.config);

    expect(manifestPromptPaths.size).toBe(7);
    expect(manifestPromptPaths).toEqual(configPromptPaths);
  });

  it("scaffolds cleanly into a temp directory and passes Phases 1-5 validation", async () => {
    const tempDir = await mkdtemp(
      path.join(os.tmpdir(), "hopper-starter-builder-")
    );

    try {
      const built = buildStarterConfig({
        primaryModel: "gemini-4-neon-high",
        summarizerModel: "gemini-helium-low",
        scripts: {
          check: "bun run check",
          typecheck: "bun run typecheck",
          test: "bun test",
        },
      });

      await Promise.all(
        built.manifest.map(async (entry) => {
          const destination = path.join(tempDir, entry.relativePath);
          await mkdir(path.dirname(destination), { recursive: true });
          await writeFile(destination, entry.content, "utf-8");
        })
      );

      const loadResult = await loadHopperConfig({ cwd: tempDir });
      expect(loadResult.ok).toBe(true);

      if (!loadResult.ok) {
        throw new Error("Expected loadHopperConfig to succeed");
      }

      const location = {
        projectRoot: loadResult.projectRoot,
        configPath: loadResult.configPath,
      };

      const selectionResult = selectHopperPipeline(loadResult.config, location);
      expect(selectionResult.ok).toBe(true);

      if (!selectionResult.ok) {
        throw new Error("Expected selectHopperPipeline to succeed");
      }

      expect(selectionResult.selectedPipelineName).toBe("implement-and-ship");

      const fsPreflight = await runPromptFilesystemPreflight(
        loadResult.config,
        location
      );

      expect(fsPreflight.ok).toBe(true);

      if (!fsPreflight.ok) {
        throw new Error("Expected runPromptFilesystemPreflight to succeed");
      }

      expect(fsPreflight.promptSnapshot.size).toBe(7);

      const agyPreflight = await runAgyPreflight(
        loadResult.config,
        selectionResult.selectedPipelineName,
        location,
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

      expect(agyPreflight).toEqual({ ok: true, skipped: false });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
