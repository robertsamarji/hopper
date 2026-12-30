import { defineCommand, option } from "@bunli/core";
import { z } from "zod";

import { executeIssue } from "../issue.ts";
import { createRunHost } from "../run-host.ts";
import { createRunExitCodeHandoff } from "../run-orchestration.ts";
import type { RunExitCodeHandoff } from "../run-orchestration.ts";
import { workspaceCommandOptions } from "./workspace-options.ts";

export const createIssueCommand = (
  exitCodeHandoff: RunExitCodeHandoff = createRunExitCodeHandoff()
) =>
  defineCommand({
    name: "issue",
    description: "Run a Hopper Pipeline against a GitHub issue",
    options: {
      pipeline: option(z.string().optional(), {
        short: "p",
        description:
          "Pipeline name declared in hopper.json (defaults to config.defaultPipeline)",
      }),
      yes: option(z.boolean().default(false), {
        short: "y",
        description:
          "Proceed without prompting when an issue is closed or excluded by the Flow Filter (does not suppress mid-step Agent Questions)",
        argumentKind: "flag",
      }),
      resume: option(z.boolean().default(false), {
        description:
          "Resume a failed or interrupted Run for this issue from where it stopped",
        argumentKind: "flag",
      }),
      run: option(z.string().optional(), {
        description:
          "Target a specific Run ID to resume (requires --resume; allows omitting <target>)",
      }),
      "from-step": option(z.string().optional(), {
        description:
          "Replay the resumed Run starting from a specific Step onward (requires --resume)",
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

      const result = await executeIssue(
        positional,
        {
          pipeline: flags.pipeline,
          yes: flags.yes,
          resume: flags.resume,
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
