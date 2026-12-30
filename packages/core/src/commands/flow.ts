import { defineCommand, option } from "@bunli/core";
import { z } from "zod";

import { executeFlow } from "../flow.ts";
import { createRunHost } from "../run-host.ts";
import { createRunExitCodeHandoff } from "../run-orchestration.ts";
import type { RunExitCodeHandoff } from "../run-orchestration.ts";
import { workspaceCommandOptions } from "./workspace-options.ts";

export const createFlowCommand = (
  exitCodeHandoff: RunExitCodeHandoff = createRunExitCodeHandoff()
) =>
  defineCommand({
    name: "flow",
    description:
      "Run a Hopper Pipeline sequentially across eligible open GitHub issues (unattended for mid-step Agent Questions)",
    options: {
      pipeline: option(z.string().optional(), {
        short: "p",
        description:
          "Pipeline name declared in hopper.json (defaults to config.defaultPipeline)",
      }),
      "dry-run": option(z.boolean().default(false), {
        description:
          "Preview eligible issues matched by the Flow Filter without executing Runs",
        argumentKind: "flag",
      }),
      limit: option(z.string().optional(), {
        description: "Maximum number of Pipeline Runs to execute (>= 1)",
      }),
      yes: option(z.boolean().default(false), {
        short: "y",
        description:
          "Skip the interactive confirmation prompt (required in non-interactive mode)",
        argumentKind: "flag",
      }),
      "continue-on-error": option(z.boolean().default(false), {
        description:
          "Continue processing remaining issues after a non-systemic issue or Run failure",
        argumentKind: "flag",
      }),
      resume: option(z.boolean().default(false), {
        description:
          "Resume an incomplete Flow from its unresolved failed or interrupted Runs",
        argumentKind: "flag",
      }),
      flow: option(z.string().optional(), {
        description: "Target a specific Flow ID to resume (requires --resume)",
      }),
      run: option(z.string().optional(), {
        description:
          "Target a specific Run ID within the resumed Flow (requires --resume)",
      }),
      "from-step": option(z.string().optional(), {
        description:
          "Replay the targeted resumed Run starting from a specific Step onward (requires --resume)",
      }),
      ...workspaceCommandOptions,
    },
    handler: async ({ positional, flags, cwd, env, signal }) => {
      const host = createRunHost({
        cwd,
        env,
        signals: {
          externalSignal: signal,
        },
      });

      const result = await executeFlow(
        positional,
        {
          pipeline: flags.pipeline,
          dryRun: flags["dry-run"],
          limit: flags.limit,
          yes: flags.yes,
          continueOnError: flags["continue-on-error"],
          resume: flags.resume,
          flow: flags.flow,
          run: flags.run,
          fromStep: flags["from-step"],
          inPlace: flags["in-place"],
          keepWorktree: flags["keep-worktree"],
        },
        host
      );

      exitCodeHandoff.applyCommandExitCode(result.exitCode);
    },
  });
