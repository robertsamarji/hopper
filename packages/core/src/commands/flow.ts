import { defineCommand, option } from "@bunli/core";
import { z } from "zod";

import { executeFlow } from "../flow.ts";
import { EXIT_TERMINATED, recordInterruptedExitCode } from "../runtime.ts";

export const flowCommand = defineCommand({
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
  },
  handler: async ({ positional, flags, cwd, env, prompt, spinner, signal }) => {
    const result = await executeFlow(
      positional,
      {
        pipeline: flags.pipeline,
        dryRun: flags["dry-run"],
        limit: flags.limit,
        yes: flags.yes,
        continueOnError: flags["continue-on-error"],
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
