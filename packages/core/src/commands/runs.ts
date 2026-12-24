import { defineCommand, option } from "@bunli/core";
import { z } from "zod";

import { pickRunsListFlags } from "../runs-query.ts";
import {
  executeRunsDelete,
  executeRunsList,
  executeRunsShow,
} from "../runs.ts";
import { defaultStderr, EXIT_FAILURE } from "../runtime.ts";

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

const baseRunsCommand = defineCommand({
  name: "runs",
  description: "List and inspect recorded Pipeline Runs",
  options: runsCommandOptions,
  handler: async ({ positional, flags, cwd, env, formatExplicit, output }) => {
    if (positional.length > 0) {
      defaultStderr(
        `Unknown subcommand or argument "${positional[0]}". Expected "hopper runs [options]", "hopper runs show <run-id>", or "hopper runs delete <run-id...> | --flow <flow-id>".`
      );
      process.exitCode = EXIT_FAILURE;

      return;
    }

    const result = await executeRunsList(pickRunsListFlags(flags), {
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

Object.defineProperty(baseRunsCommand, "commands", {
  value: [runsShowCommand, runsDeleteCommand],
  enumerable: true,
  configurable: true,
});

export const runsCommand = baseRunsCommand;
