import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  runAgyPreflight,
  runPromptFilesystemPreflight,
  selectHopperPipeline,
} from "../hopper-config-preflight.ts";
import { HopperConfigSchema } from "../hopper-config-schema.ts";
import type { HopperConfig } from "../hopper-config-schema.ts";
import { loadHopperConfig } from "../hopper-config.ts";
import { createFakeAgyReadiness } from "../testing/fake-agy-readiness.ts";
import {
  buildStarterConfig,
  getStarterConfigPromptAssets,
  resolveStarterDefaultPipeline,
  STARTER_CONFIG_DEFAULT_PIPELINE,
  STARTER_CONFIG_FLOW_FILTER,
  STARTER_CONFIG_ISOLATED_PIPELINE,
  STARTER_CONFIG_PIPELINE_NAMES,
  STARTER_CONFIG_SCHEMA_URL,
  STARTER_CONFIG_SHARED_PIPELINE,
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

const loadShipPrompts = async (): Promise<[string | undefined, string]> => {
  const repoRoot = path.resolve(import.meta.dir, "../../../..");

  const starterShip = getStarterConfigPromptAssets().find(
    (asset) => asset.relativePath === ".hopper/prompts/ship.md"
  )?.content;

  const repoShip = await readFile(
    path.join(repoRoot, ".hopper/prompts/ship.md"),
    "utf-8"
  );

  return [starterShip, repoShip];
};

describe("resolveStarterDefaultPipeline", () => {
  it("exports canonical pipeline names and resolves exact case-sensitive aliases", () => {
    expect(STARTER_CONFIG_ISOLATED_PIPELINE).toBe(
      "implement-and-ship-isolated"
    );
    expect(STARTER_CONFIG_SHARED_PIPELINE).toBe("implement-and-ship-shared");
    expect(STARTER_CONFIG_DEFAULT_PIPELINE).toBe("implement-and-ship-isolated");
    expect(STARTER_CONFIG_PIPELINE_NAMES).toEqual([
      "implement-and-ship-isolated",
      "implement-and-ship-shared",
    ]);

    expect(resolveStarterDefaultPipeline("isolated")).toBe(
      "implement-and-ship-isolated"
    );
    expect(resolveStarterDefaultPipeline("implement-and-ship-isolated")).toBe(
      "implement-and-ship-isolated"
    );
    expect(resolveStarterDefaultPipeline("shared")).toBe(
      "implement-and-ship-shared"
    );
    expect(resolveStarterDefaultPipeline("implement-and-ship-shared")).toBe(
      "implement-and-ship-shared"
    );
  });

  it("rejects whitespace, case mismatches, and unknown pipeline values", () => {
    const invalidInputs = [
      "",
      " ",
      " isolated",
      "isolated ",
      " shared ",
      "Isolated",
      "ISOLATED",
      "Shared",
      "SHARED",
      "Implement-and-ship-isolated",
      "implement-and-ship",
      "unknown",
    ];

    for (const input of invalidInputs) {
      expect(resolveStarterDefaultPipeline(input)).toBeNull();
    }
  });
});

describe("buildStarterConfig", () => {
  it("bundles all 8 prompts as raw Markdown text starting with '# ' and no rendered HTML", () => {
    const assets = getStarterConfigPromptAssets();

    expect(assets.map((asset) => asset.relativePath)).toEqual([
      ".hopper/prompts/implement.md",
      ".hopper/prompts/fix-checks.md",
      ".hopper/prompts/review-standards.md",
      ".hopper/prompts/review-spec.md",
      ".hopper/prompts/review-and-fix-shared.md",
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

  it("builds both isolated (8-step) and shared (6-step) Pipelines, Flow Filter, 2-space JSON, and 1:1 9-file manifest", () => {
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
    expect(built.config.defaultPipeline).toBe(STARTER_CONFIG_ISOLATED_PIPELINE);
    expect(built.config.workspace).toEqual({
      mode: "worktree",
      baseBranch: { mode: "auto" },
      copyFiles: [],
      setup: { mode: "none" },
      cleanup: "on-success",
      requireCleanExit: true,
    });
    expect(Object.keys(built.config.pipelines)).toEqual([
      "implement-and-ship-isolated",
      "implement-and-ship-shared",
    ]);
    expect(built.config.flow).toEqual(STARTER_CONFIG_FLOW_FILTER);
    expect(built.config.flow).toEqual({
      includeLabels: { mode: "match-any", labels: ["ready-for-agent"] },
      excludeLabels: {
        mode: "any",
        labels: ["needs-triage", "needs-info", "ready-for-human", "wontfix"],
      },
      skipParentIssues: true,
      skipBlockedIssues: true,
      skipIssuesWithOpenPr: true,
      excludeIssueTypes: { mode: "none" },
    });

    const isolatedPipeline =
      built.config.pipelines["implement-and-ship-isolated"];

    expect(isolatedPipeline).toBeDefined();
    expect(isolatedPipeline?.conversation).toBe("isolated");

    if (
      isolatedPipeline === undefined ||
      isolatedPipeline.conversation !== "isolated"
    ) {
      throw new Error("Expected isolated implement-and-ship-isolated pipeline");
    }

    expect(isolatedPipeline.steps.map((step) => step.name)).toEqual([
      "implement",
      "checks",
      "review-standards",
      "review-spec",
      "address-review",
      "verify",
      "final-checks",
      "ship",
    ]);

    const expectedChecksOnFail = {
      action: "prompt" as const,
      model: "gemini-4-neon-high",
      permissions: "auto" as const,
      timeoutSeconds: 600,
      prompt: {
        source: "file" as const,
        path: ".hopper/prompts/fix-checks.md",
      },
      maxOutputChars: 12_000,
      // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
      then: {
        action: "retry" as const,
        maxRetries: 3,
      },
    };

    const expectedFinalChecksOnFail = {
      ...expectedChecksOnFail,
      // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
      then: {
        action: "retry" as const,
        maxRetries: 2,
      },
    };

    expect(isolatedPipeline.steps).toEqual([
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
        name: "checks",
        type: "command",
        command:
          "bun run fix && bun run check && bun run typecheck && bun run test",
        timeoutSeconds: 480,
        addToContext: { mode: "basic" },
        onSuccess: { action: "continue" },
        onFail: expectedChecksOnFail,
      },
      {
        name: "review-standards",
        type: "prompt",
        model: "gemini-4-neon-high",
        permissions: "auto",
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
        permissions: "auto",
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
        onFail: expectedFinalChecksOnFail,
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

    const sharedPipeline = built.config.pipelines["implement-and-ship-shared"];
    expect(sharedPipeline).toBeDefined();
    expect(sharedPipeline?.conversation).toBe("shared");

    if (
      sharedPipeline === undefined ||
      sharedPipeline.conversation !== "shared"
    ) {
      throw new Error("Expected shared implement-and-ship-shared pipeline");
    }

    expect(sharedPipeline.steps.map((step) => step.name)).toEqual([
      "implement",
      "checks",
      "review-and-fix",
      "verify",
      "final-checks",
      "ship",
    ]);

    expect(sharedPipeline.steps).toEqual([
      {
        name: "implement",
        type: "prompt",
        model: "gemini-4-neon-high",
        permissions: "auto",
        timeoutSeconds: 1200,
        prompt: { source: "file", path: ".hopper/prompts/implement.md" },
      },
      {
        name: "checks",
        type: "command",
        command:
          "bun run fix && bun run check && bun run typecheck && bun run test",
        timeoutSeconds: 480,
        addToContext: { mode: "basic" },
        onSuccess: { action: "continue" },
        onFail: expectedChecksOnFail,
      },
      {
        name: "review-and-fix",
        type: "prompt",
        model: "gemini-4-neon-high",
        permissions: "auto",
        timeoutSeconds: 900,
        prompt: {
          source: "file",
          path: ".hopper/prompts/review-and-fix-shared.md",
        },
      },
      {
        name: "verify",
        type: "prompt",
        model: "gemini-4-neon-high",
        permissions: "auto",
        timeoutSeconds: 600,
        prompt: { source: "file", path: ".hopper/prompts/verify.md" },
        addToContext: { mode: "response" },
      },
      {
        name: "final-checks",
        type: "command",
        command:
          "bun run fix && bun run check && bun run typecheck && bun run test",
        timeoutSeconds: 480,
        addToContext: { mode: "basic" },
        onSuccess: { action: "continue" },
        onFail: expectedFinalChecksOnFail,
      },
      {
        name: "ship",
        type: "prompt",
        conversation: "isolated",
        model: "gemini-4-neon-high",
        permissions: "dangerously-skip",
        timeoutSeconds: 600,
        prompt: { source: "file", path: ".hopper/prompts/ship.md" },
      },
    ]);

    for (const step of sharedPipeline.steps) {
      if (step.type === "prompt" && step.name !== "verify") {
        expect("addToContext" in step).toBe(false);
      }
    }

    expect(built.configJson).toBe(`${JSON.stringify(built.config, null, 2)}\n`);

    expect(built.manifest).toHaveLength(9);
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

    expect(manifestPromptPaths.size).toBe(8);
    expect(manifestPromptPaths).toEqual(configPromptPaths);
  });

  it("emits worktree workspace with explicit detected setup command", () => {
    const built = buildStarterConfig({
      primaryModel: "gemini-4-neon-high",
      summarizerModel: "gemini-helium-low",
      scripts: {
        check: "bun run check",
        typecheck: "bun run typecheck",
        test: "bun test",
      },
      workspaceSetup: {
        mode: "command",
        command: "bun install --frozen-lockfile",
        timeoutSeconds: 300,
      },
    });

    expect(built.config.workspace).toEqual({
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

    const parsedConfig = HopperConfigSchema.parse(JSON.parse(built.configJson));
    expect(parsedConfig.workspace).toEqual(built.config.workspace);
  });

  it("allows overriding defaultPipeline to implement-and-ship-shared while still declaring both Pipelines", () => {
    const built = buildStarterConfig({
      primaryModel: "gemini-4-neon-high",
      summarizerModel: "gemini-helium-low",
      defaultPipeline: STARTER_CONFIG_SHARED_PIPELINE,
      scripts: {
        check: "bun run check",
        typecheck: "bun run typecheck",
        test: "bun test",
      },
    });

    expect(built.config.defaultPipeline).toBe("implement-and-ship-shared");
    expect(Object.keys(built.config.pipelines)).toEqual([
      "implement-and-ship-isolated",
      "implement-and-ship-shared",
    ]);
    const parsedConfig = HopperConfigSchema.parse(JSON.parse(built.configJson));
    expect(parsedConfig.defaultPipeline).toBe("implement-and-ship-shared");
  });

  it("scaffolds cleanly into a temp directory and passes Phases 1-5 validation for both Pipelines", async () => {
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
        workspaceSetup: {
          mode: "command",
          command: "bun install --frozen-lockfile",
          timeoutSeconds: 300,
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

      const isolatedSelection = selectHopperPipeline(
        loadResult.config,
        location
      );

      expect(isolatedSelection.ok).toBe(true);

      if (!isolatedSelection.ok) {
        throw new Error("Expected isolated selectHopperPipeline to succeed");
      }

      expect(isolatedSelection.selectedPipelineName).toBe(
        "implement-and-ship-isolated"
      );

      const sharedSelection = selectHopperPipeline(
        loadResult.config,
        location,
        "implement-and-ship-shared"
      );

      expect(sharedSelection.ok).toBe(true);

      if (!sharedSelection.ok) {
        throw new Error("Expected shared selectHopperPipeline to succeed");
      }

      expect(sharedSelection.selectedPipelineName).toBe(
        "implement-and-ship-shared"
      );

      const fsPreflight = await runPromptFilesystemPreflight(
        loadResult.config,
        location
      );

      expect(fsPreflight.ok).toBe(true);

      if (!fsPreflight.ok) {
        throw new Error("Expected runPromptFilesystemPreflight to succeed");
      }

      expect(fsPreflight.promptSnapshot.size).toBe(8);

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

      const isolatedAgyPreflight = await runAgyPreflight(
        isolatedSelection.selectedPipelineName,
        isolatedSelection.selectedPipeline,
        location,
        { agyReadiness: fakeAgy.readiness }
      );

      expect(isolatedAgyPreflight).toEqual({ ok: true, skipped: false });

      const sharedAgyPreflight = await runAgyPreflight(
        sharedSelection.selectedPipelineName,
        sharedSelection.selectedPipeline,
        location,
        { agyReadiness: fakeAgy.readiness }
      );

      expect(sharedAgyPreflight).toEqual({ ok: true, skipped: false });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("updates Starter Config and repository review and ship prompts for worktree mode", async () => {
    const repoRoot = path.resolve(import.meta.dir, "../../../..");

    const assetsByPath = new Map(
      getStarterConfigPromptAssets().map((asset) => [
        asset.relativePath,
        asset.content,
      ])
    );

    const reviewPromptPaths = [
      ".hopper/prompts/review-standards.md",
      ".hopper/prompts/review-spec.md",
      ".hopper/prompts/review-and-fix-shared.md",
    ];

    const reviewContents = [
      ...reviewPromptPaths.map((relativePath) =>
        assetsByPath.get(relativePath)
      ),
      ...(await Promise.all(
        reviewPromptPaths.map(
          async (relativePath) =>
            await readFile(path.join(repoRoot, relativePath), "utf-8")
        )
      )),
    ];

    for (const content of reviewContents) {
      expect(content).toBeDefined();
      expect(content).toContain("HOPPER_BASE_BRANCH");
      expect(content).toContain("refs/remotes/origin/<base>");
      expect(content).toContain("origin/<base>");
      expect(content).toContain("<base-ref>");
    }

    const starterShip = assetsByPath.get(".hopper/prompts/ship.md");

    const repoShip = await readFile(
      path.join(repoRoot, ".hopper/prompts/ship.md"),
      "utf-8"
    );

    for (const content of [starterShip, repoShip]) {
      expect(content).toBeDefined();
      expect(content).toContain("HOPPER_BASE_BRANCH");
      expect(content).toContain("detached `HEAD`");
      expect(content).toContain("HOPPER_WORKSPACE_MODE=worktree");
      expect(content).toContain("HOPPER_WORKSPACE_MODE=in-place");
      expect(content).toContain("git push origin --delete <branch>");
      expect(content).toContain(
        "git fetch origin <base> && git checkout <base> && git pull --ff-only"
      );
    }
  });

  it("requires piping PR bodies via stdin (--body-file -) with a single-quoted heredoc in Starter Config and repository ship prompts", async () => {
    const [starterShip, repoShip] = await loadShipPrompts();

    for (const content of [starterShip, repoShip]) {
      expect(content).toBeDefined();
      expect(content).toContain(
        "gh pr create --base <base> --title ... --body-file -"
      );
      expect(content).toContain("gh pr edit --title ... --body-file -");
      expect(content).toContain("<<'EOF'");
      expect(content).toContain(
        "Do not write a temporary file to the workspace for the PR body."
      );
      expect(content).toContain("Never pass `--attach`.");
      expect(content).not.toContain(".pr-body.md");
      expect(content).not.toContain("--body-file <path>");
      expect(content).not.toContain("Write the PR body to a temporary file");
      expect(content).not.toContain("write_file");
    }
  });

  it("instructs best-effort triage label swap and blocker comment when ship leaves a PR unmerged", async () => {
    const [starterShip, repoShip] = await loadShipPrompts();

    for (const content of [starterShip, repoShip]) {
      expect(content).toBeDefined();

      const unmergedSection = content?.split(
        "3. **If any criterion is `BLOCKED`, or if CI/merge fails**:"
      )[1];

      expect(unmergedSection).toBeDefined();
      expect(unmergedSection).toContain("ready-for-agent");
      expect(unmergedSection).toContain("--remove-label");
      expect(unmergedSection).toContain("only if it is present on the issue");
      expect(unmergedSection).toContain("ready-for-human");
      expect(unmergedSection).toContain("--add-label");
      expect(unmergedSection).toContain("only if that label exists");
      expect(unmergedSection).toContain("best-effort");
      expect(unmergedSection).toContain("never create missing labels");
      expect(unmergedSection).toContain("never fail or abort `ship`");
      expect(unmergedSection).toContain("gh issue comment {{issue.number}}");
      expect(unmergedSection).toContain("linking the open pull request");
      expect(unmergedSection).toContain(
        "summarizing the exact blocker or failure"
      );
    }
  });

  it("instructs local/remote branch collision recovery and safe PR superseding in Starter Config and repository ship prompts", async () => {
    const [starterShip, repoShip] = await loadShipPrompts();

    for (const content of [starterShip, repoShip]) {
      expect(content).toBeDefined();

      // Force-pushing stays strictly forbidden
      expect(content).toContain(
        "never force-push (`--force` or `--force-with-lease`)"
      );
      expect(content).toContain("never use `--force` or `--force-with-lease`");

      // Inspects both local and remote <type>/ticket-<n>* refs before creating or pushing
      expect(content).toContain("refs/heads/<type>/ticket-{{issue.number}}");
      expect(content).toContain("git for-each-ref");
      expect(content).toContain("git ls-remote --heads origin");

      // Sequential integer suffix recovery and local branch rename on collision (including resumed Runs)
      expect(content).toContain("<type>/ticket-{{issue.number}}-2");
      expect(content).toContain("<type>/ticket-{{issue.number}}-3");
      expect(content).toContain("git branch -m <new-branch>");
      expect(content).toContain("git push -u origin <new-branch>");
      expect(content).toContain("not an ancestor of `HEAD`");
      expect(content).toContain("non-fast-forward");

      // Discovering colliding open PRs and cross-linking both sides
      expect(content).toContain("gh pr list --state open --limit 1000");
      expect(content).toContain("Supersedes #<old>");
      expect(content).toContain("gh pr comment");

      // Safe superseding lifecycle: wait/watch for confirmed MERGED even with --auto, then close and delete stale branch
      expect(content).toContain("confirmed `MERGED`");
      expect(content).toContain("gh pr checks <new> --watch");
      expect(content).toContain("gh pr view <new> --json state --jq .state");
      expect(content).toContain("gh pr close");
      expect(content).toContain("git push origin --delete <old-branch>");
      expect(content).toContain("leave every `#<old>` PR open");
    }
  });

  it("validates the repository hopper.json in worktree mode with bun install --frozen-lockfile", async () => {
    const repoRoot = path.resolve(import.meta.dir, "../../../..");
    const loadResult = await loadHopperConfig({ cwd: repoRoot });

    expect(loadResult.ok).toBe(true);

    if (!loadResult.ok) {
      throw new Error("Expected repository hopper.json to load cleanly");
    }

    expect(loadResult.config.workspace).toEqual({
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

    const fsPreflight = await runPromptFilesystemPreflight(loadResult.config, {
      projectRoot: loadResult.projectRoot,
      configPath: loadResult.configPath,
    });

    expect(fsPreflight.ok).toBe(true);
  });

  it("enforces modernized prompt contracts across Starter Config and repository verify prompts", async () => {
    const repoRoot = path.resolve(import.meta.dir, "../../../..");

    const assetsByPath = new Map(
      getStarterConfigPromptAssets().map((asset) => [
        asset.relativePath,
        asset.content,
      ])
    );

    const reviewAndFix = assetsByPath.get(
      ".hopper/prompts/review-and-fix-shared.md"
    );

    expect(reviewAndFix).toBeDefined();
    expect(reviewAndFix).toContain("HOPPER_BASE_BRANCH");
    expect(reviewAndFix).toContain("git symbolic-ref refs/remotes/origin/HEAD");
    expect(reviewAndFix).toContain(
      "gh repo view --json defaultBranchRef --jq .defaultBranchRef.name"
    );
    expect(reviewAndFix).toContain("':(exclude)bun.lock'");
    expect(reviewAndFix).toContain("':(exclude)bun.lockb'");
    expect(reviewAndFix).toContain("':(exclude)package-lock.json'");
    expect(reviewAndFix).toContain("':(exclude)pnpm-lock.yaml'");
    expect(reviewAndFix).toContain("':(exclude)yarn.lock'");
    expect(reviewAndFix).not.toContain("schemas/hopper.v1.schema.json");
    expect(reviewAndFix).toContain("## Review Findings Addressed");

    for (const reviewPath of [
      ".hopper/prompts/review-standards.md",
      ".hopper/prompts/review-spec.md",
    ]) {
      const content = assetsByPath.get(reviewPath);
      expect(content).toBeDefined();
      expect(content).toContain("If the caller already provided `<base-ref>`");
    }

    const starterImplement = assetsByPath.get(".hopper/prompts/implement.md");
    expect(starterImplement).toContain(
      "`review-and-fix` (`shared`) / `address-review` (`isolated`)"
    );
    expect(starterImplement).toContain("`checks`");

    const starterAddressReview = assetsByPath.get(
      ".hopper/prompts/address-review.md"
    );

    expect(starterAddressReview).toContain(
      '<step-context name="review-standards">'
    );
    expect(starterAddressReview).toContain('<step-context name="review-spec">');
    expect(starterAddressReview).not.toContain("`code-review`");

    const starterShip = assetsByPath.get(".hopper/prompts/ship.md");
    expect(starterShip).toContain("parent.number");

    const starterVerify = assetsByPath.get(".hopper/prompts/verify.md");

    const repoVerify = await readFile(
      path.join(repoRoot, ".hopper/prompts/verify.md"),
      "utf-8"
    );

    for (const content of [starterVerify, repoVerify]) {
      expect(content).toBeDefined();
      expect(content).toContain("Verify independently");
      expect(content).toContain("auto-compacted");
      expect(content).toContain(
        "gh issue view {{issue.number}} --json number,title,state,parent,body,labels,comments"
      );
      expect(content).toContain("parent.number");
    }
  });
});
