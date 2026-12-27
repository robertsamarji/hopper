import { defineCommand, option } from "@bunli/core";
import { z } from "zod";

import { executeIssue } from "../issue.ts";
import { createRunHost } from "../run-host.ts";
import { createRunExitCodeHandoff } from "../run-orchestration.ts";
import type { RunExitCodeHandoff } from "../run-orchestration.ts";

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
    },
    handler: async ({
      positional,
      flags,
      cwd,
      env,
      prompt,
      spinner,
      signal,
    }) => {
      const host = createRunHost({
        cwd,
        env,
        tty: {
          prompt,
          spinner,
        },
        signals: {
          externalSignal: signal,
        },
      });

      const result = await executeIssue(
        positional,
        {
          pipeline: flags.pipeline,
          yes: flags.yes,
        },
        host
      );

      exitCodeHandoff.applyCommandExitCode(result.exitCode);
    },
  });
