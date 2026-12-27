import { defineCommand, option } from "@bunli/core";
import { z } from "zod";

import { executeRunsDelete, executeRunsShow } from "../runs.ts";

export const runsShowCommand = defineCommand({
  name: "show",
  description: "Show full details of a recorded Run by ID",
  handler: ({ positional, cwd, env, formatExplicit, output }) => {
    const result = executeRunsShow(positional, {
      cwd,
      env,
      formatExplicit,
      output,
    });

    if (result.exitCode !== 0) {
      process.exitCode = result.exitCode;
    }
  },
});

export const runsDeleteCommand = defineCommand({
  name: "delete",
  description: "Delete recorded Runs by ID or by Flow ID",
  options: {
    flow: option(z.string().optional(), {
      description:
        "Delete all Runs belonging to a Flow ID (mutually exclusive with <run-id...>)",
    }),
    yes: option(z.boolean().default(false), {
      short: "y",
      description: "Delete without prompting for confirmation",
      argumentKind: "flag",
    }),
  },
  handler: async ({
    positional,
    flags,
    cwd,
    env,
    prompt,
    formatExplicit,
    output,
  }) => {
    const result = await executeRunsDelete(
      positional,
      {
        flow: flags.flow,
        yes: flags.yes,
      },
      {
        cwd,
        env,
        prompt,
        formatExplicit,
        output,
      }
    );

    if (result.exitCode !== 0) {
      process.exitCode = result.exitCode;
    }
  },
});

export const runsCommandOptions = {
  all: option(z.boolean().default(false), {
    description:
      "Show Runs across all repositories (mutually exclusive with --repo)",
    argumentKind: "flag",
  }),
  repo: option(z.string().optional(), {
    description:
      "Filter Runs by GitHub repository (<owner/repo>, mutually exclusive with --all)",
  }),
  status: option(z.string().optional(), {
    description: "Filter Runs by status (running|succeeded|failed|interrupted)",
  }),
  issue: option(z.string().optional(), {
    description: "Filter Runs by GitHub issue number (<n|#n>)",
  }),
  pipeline: option(z.string().optional(), {
    description: "Filter Runs by Pipeline name",
  }),
  flow: option(z.string().optional(), {
    description: "Filter Runs by Flow ID (exact match)",
  }),
  trigger: option(z.string().optional(), {
    description: "Filter Runs by trigger (issue|flow)",
  }),
  limit: option(z.string().optional(), {
    description: "Maximum number of Runs to show (no limit when omitted)",
  }),
};
