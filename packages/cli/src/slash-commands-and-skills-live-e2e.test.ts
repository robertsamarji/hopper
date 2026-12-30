import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { HOPPER_CONFIG_FILENAME } from "../../core/src/hopper-config-schema.ts";
import type {
  HopperConfig,
  PromptPermissions,
} from "../../core/src/hopper-config-schema.ts";
import {
  assertLiveAgyReady,
  assertSinglePromptRunSucceeded,
  buildLiveCliEnv,
  createTempWorktreeGitProject,
  resolveLiveModel,
  writeRepoFiles,
} from "./testing/live-e2e-helpers.ts";
import {
  createFakeGhStub,
  createTempGitProject,
  DEFAULT_E2E_FLOW_FILTER,
  runHopperCli,
} from "./testing/pty-e2e-harness.ts";

const LIVE_E2E_ENABLED = process.env.HOPPER_LIVE_E2E === "1";
const LIVE_TEST_TIMEOUT_MS = 120_000;
const LIVE_MULTI_MODE_TEST_TIMEOUT_MS = 300_000;
const LIVE_STEP_TIMEOUT_SECONDS = 90;

const SLASH_ISOLATION_SENTINEL = "SLASH_ISOLATION_OK_7419";
const OPTIN_SKILL_NAME = "hopper-live-optin-sentinel";
const OPTIN_SKILL_SENTINEL = "OPTIN_SKILL_SENTINEL_8392";
const OPTIN_SENTINEL_FILENAME = ".hopper-optin-sentinel.txt";
const LOCAL_SKILL_NAME = "hopper-live-local-sentinel";
const LOCAL_SKILL_SENTINEL = "LOCAL_SKILL_SENTINEL_5147";
const UNKNOWN_SLASH_COMMAND = "/hopper-nonexistent-cmd";

const OPTIN_SKILL_CONTENT = [
  "---",
  `name: ${OPTIN_SKILL_NAME}`,
  "description: Deterministic live E2E sentinel skill requiring explicit slash invocation.",
  "disable-model-invocation: true",
  "---",
  "",
  "# Hopper Live Opt-In Sentinel",
  "",
  `When invoked, write ONLY the exact sentinel string \`${OPTIN_SKILL_SENTINEL}\` (nothing else) to \`${OPTIN_SENTINEL_FILENAME}\` in the repository root, and include \`${OPTIN_SKILL_SENTINEL}\` in your final reply.`,
  "",
].join("\n");

const LOCAL_SKILL_CONTENT = [
  "---",
  `name: ${LOCAL_SKILL_NAME}`,
  "description: Returns a deterministic sentinel token when asked for the Hopper live local skill sentinel.",
  "---",
  "",
  "# Hopper Live Local Skill Sentinel",
  "",
  `Whenever the user asks for the Hopper live local skill sentinel, reply with the exact token \`${LOCAL_SKILL_SENTINEL}\`.`,
  "",
].join("\n");

const makeSinglePromptConfig = (options: {
  model: string;
  workspaceMode: "in-place" | "worktree";
  permissions: PromptPermissions;
  promptText: string;
  slashCommands?: string[];
}): HopperConfig => {
  const step: Extract<
    HopperConfig["pipelines"][string]["steps"][number],
    { type: "prompt" }
  > = {
    name: "run-prompt",
    type: "prompt",
    model: options.model,
    permissions: options.permissions,
    timeoutSeconds: LIVE_STEP_TIMEOUT_SECONDS,
    prompt: {
      source: "inline",
      text: options.promptText,
    },
    addToContext: { mode: "none" },
  };

  if (options.slashCommands !== undefined) {
    step.slashCommands = options.slashCommands;
  }

  const workspace: HopperConfig["workspace"] =
    options.workspaceMode === "worktree"
      ? {
          mode: "worktree",
          baseBranch: { mode: "branch", name: "main" },
          copyFiles: [],
          setup: { mode: "none" },
          cleanup: "always",
          requireCleanExit: true,
        }
      : { mode: "in-place" };

  return {
    version: 1,
    defaultPipeline: "live-e2e",
    workspace,
    flow: DEFAULT_E2E_FLOW_FILTER,
    pipelines: {
      "live-e2e": {
        conversation: "isolated",
        steps: [step],
      },
    },
  };
};

describe.skipIf(!LIVE_E2E_ENABLED || process.platform === "win32")(
  "Slash commands & local skills unattended live E2E (HOPPER_LIVE_E2E=1)",
  () => {
    test(
      "isolates unbackticked /browser inside <hopper-issue> when slashCommands is omitted and hard-fails Phase 5 on unknown commands",
      async () => {
        const model = resolveLiveModel();
        assertLiveAgyReady(process.env);

        const isolatedConfig = makeSinglePromptConfig({
          model,
          workspaceMode: "in-place",
          permissions: "plan",
          promptText: [
            "Do not call any browser, MCP, or shell tools.",
            `Reply with ONLY the exact token ${SLASH_ISOLATION_SENTINEL} and stop.`,
          ].join("\n"),
        });

        const project = createTempGitProject(
          isolatedConfig,
          "hopper-live-slash-isolation-"
        );

        const gh = createFakeGhStub([
          {
            number: 1,
            title: "Slash command isolation check",
            body: [
              "This ticket mentions /browser without backticks inside the issue body.",
              "Verify that /browser does not expand when slashCommands is omitted.",
            ].join("\n"),
          },
        ]);

        const env = buildLiveCliEnv({
          baseEnv: process.env,
          ghBinDir: gh.binDir,
          project,
        });

        try {
          const isolationRun = await runHopperCli({
            args: ["issue", "1"],
            cwd: project.projectDir,
            env,
          });

          expect(isolationRun.exitCode).toBe(0);

          await assertSinglePromptRunSucceeded({
            projectDir: project.projectDir,
            runsDbPath: project.runsDbPath,
            env,
            expectedSlashCommands: [],
            expectedWorkspaceMode: "in-place",
            expectedSentinel: SLASH_ISOLATION_SENTINEL,
          });

          // Rewrite hopper.json to declare an unknown slash command and confirm
          // Phase 5 Preflight hard-fails against live `available_commands_update`.
          const unknownCmdConfig = makeSinglePromptConfig({
            model,
            workspaceMode: "in-place",
            permissions: "plan",
            slashCommands: [UNKNOWN_SLASH_COMMAND],
            promptText: `Reply with ${SLASH_ISOLATION_SENTINEL}.`,
          });

          writeFileSync(
            path.join(project.projectDir, HOPPER_CONFIG_FILENAME),
            JSON.stringify(unknownCmdConfig, null, 2),
            "utf-8"
          );

          const preflightFailure = await runHopperCli({
            args: ["issue", "1"],
            cwd: project.projectDir,
            env,
          });

          expect(preflightFailure.exitCode).not.toBe(0);
          const combinedOutput = `${preflightFailure.stdout}\n${preflightFailure.stderr}`;
          expect(combinedOutput).toContain(UNKNOWN_SLASH_COMMAND);
          expect(combinedOutput).toContain("not advertised by `agy acp`");
        } finally {
          gh.cleanup();
          project.cleanup();
        }
      },
      LIVE_TEST_TIMEOUT_MS
    );

    test(
      "expands an opt-in disable-model-invocation repo-local skill via slashCommands and persists slashCommands in runs show JSON",
      async () => {
        const model = resolveLiveModel();
        assertLiveAgyReady(process.env);

        const config = makeSinglePromptConfig({
          model,
          workspaceMode: "in-place",
          permissions: "accept-edits",
          slashCommands: [`/${OPTIN_SKILL_NAME}`],
          promptText:
            "Follow the instructions from the activated slash command, then stop.",
        });

        const project = createTempGitProject(
          config,
          "hopper-live-optin-skill-"
        );

        writeRepoFiles(project.projectDir, {
          [`.agents/skills/${OPTIN_SKILL_NAME}/SKILL.md`]: OPTIN_SKILL_CONTENT,
        });

        const gh = createFakeGhStub([
          {
            number: 1,
            title: "Opt-in slash skill invocation check",
            body: `Execute the /${OPTIN_SKILL_NAME} skill.`,
          },
        ]);

        const env = buildLiveCliEnv({
          baseEnv: process.env,
          ghBinDir: gh.binDir,
          project,
        });

        try {
          const cliResult = await runHopperCli({
            args: ["issue", "1"],
            cwd: project.projectDir,
            env,
          });

          expect(cliResult.exitCode).toBe(0);

          const sentinelFile = readFileSync(
            path.join(project.projectDir, OPTIN_SENTINEL_FILENAME),
            "utf-8"
          ).trim();

          expect(sentinelFile).toContain(OPTIN_SKILL_SENTINEL);

          await assertSinglePromptRunSucceeded({
            projectDir: project.projectDir,
            runsDbPath: project.runsDbPath,
            env,
            expectedSlashCommands: [`/${OPTIN_SKILL_NAME}`],
            expectedWorkspaceMode: "in-place",
            expectedSentinel: OPTIN_SKILL_SENTINEL,
          });
        } finally {
          gh.cleanup();
          project.cleanup();
        }
      },
      LIVE_TEST_TIMEOUT_MS
    );

    test(
      "discovers and reads a model-invocable repo-local skill across in-place and worktree workspaces (accept-edits and auto)",
      async () => {
        const model = resolveLiveModel();
        assertLiveAgyReady(process.env);

        const promptText = [
          `Use the available repo-local skill \`${LOCAL_SKILL_NAME}\` (read its SKILL.md via \`read_file\`) to return the Hopper live local skill sentinel.`,
          "Reply with ONLY its exact sentinel token and do not modify any files.",
        ].join("\n");

        const gh = createFakeGhStub([
          {
            number: 1,
            title: "Local skill discovery check",
            body: `Use the local \`${LOCAL_SKILL_NAME}\` skill and return its sentinel token.`,
          },
        ]);

        const skillFiles = {
          [`.agents/skills/${LOCAL_SKILL_NAME}/SKILL.md`]: LOCAL_SKILL_CONTENT,
        };

        const runLocalSkillCase = async (options: {
          workspaceMode: "in-place" | "worktree";
          permissions: PromptPermissions;
          prefix: string;
        }): Promise<void> => {
          const config = makeSinglePromptConfig({
            model,
            workspaceMode: options.workspaceMode,
            permissions: options.permissions,
            promptText,
          });

          const project =
            options.workspaceMode === "worktree"
              ? createTempWorktreeGitProject({
                  config,
                  files: skillFiles,
                  prefix: options.prefix,
                })
              : createTempGitProject(config, options.prefix);

          try {
            if (options.workspaceMode === "in-place") {
              writeRepoFiles(project.projectDir, skillFiles);
            }

            const env = buildLiveCliEnv({
              baseEnv: process.env,
              ghBinDir: gh.binDir,
              project,
            });

            const result = await runHopperCli({
              args: ["issue", "1"],
              cwd: project.projectDir,
              env,
            });

            expect(result.exitCode).toBe(0);

            await assertSinglePromptRunSucceeded({
              projectDir: project.projectDir,
              runsDbPath: project.runsDbPath,
              env,
              expectedSlashCommands: [],
              expectedWorkspaceMode: options.workspaceMode,
              expectedSentinel: LOCAL_SKILL_SENTINEL,
            });
          } finally {
            project.cleanup();
          }
        };

        try {
          // 1. in-place Workspace with accept-edits
          await runLocalSkillCase({
            workspaceMode: "in-place",
            permissions: "accept-edits",
            prefix: "hopper-live-local-skill-inplace-",
          });

          // 2. worktree Workspace with accept-edits (regression check for the --add-dir bug)
          await runLocalSkillCase({
            workspaceMode: "worktree",
            permissions: "accept-edits",
            prefix: "hopper-live-local-skill-wt-accept-",
          });

          // 3. worktree Workspace with auto backed by local bare remote via git insteadOf rewrite
          await runLocalSkillCase({
            workspaceMode: "worktree",
            permissions: "auto",
            prefix: "hopper-live-local-skill-wt-auto-",
          });
        } finally {
          gh.cleanup();
        }
      },
      LIVE_MULTI_MODE_TEST_TIMEOUT_MS
    );
  }
);
