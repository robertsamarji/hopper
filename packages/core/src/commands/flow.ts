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
          inPlace: flags["in-place"],
          keepWorktree: flags["keep-worktree"],
        },
        host
      );

      exitCodeHandoff.applyCommandExitCode(result.exitCode);
    },
  });
