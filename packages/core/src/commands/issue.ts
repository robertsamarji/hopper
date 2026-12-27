import { defineCommand, option } from "@bunli/core";
import { z } from "zod";

import { executeIssue } from "../issue.ts";
import { EXIT_TERMINATED, recordInterruptedExitCode } from "../runtime.ts";

export const issueCommand = defineCommand({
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
  handler: async ({ positional, flags, cwd, env, prompt, spinner, signal }) => {
    const result = await executeIssue(
      positional,
      {
        pipeline: flags.pipeline,
        yes: flags.yes,
      },
      {
        cwd,
        env,
        prompt,
        spinner,
        signal,
      }
    );

    if (result.exitCode === EXIT_TERMINATED) {
      recordInterruptedExitCode(result.exitCode);
      process.exit(EXIT_TERMINATED);
    }

    if (result.exitCode !== 0) {
      recordInterruptedExitCode(result.exitCode);
      process.exitCode = result.exitCode;
    }
  },
});
