import { defineCommand, option } from "@bunli/core";
import { z } from "zod";

import { executeUninstall } from "../uninstall.ts";

export const uninstallCommand = defineCommand({
  name: "uninstall",
  description: "Remove the standalone Hopper binary and local Hopper cache",
  options: {
    purge: option(z.boolean().default(false), {
      description:
        "Also remove Hopper's Credentials Store ($XDG_DATA_HOME/hopper), Run Store ($XDG_STATE_HOME/hopper), and preserved worktrees ($XDG_STATE_HOME/hopper/worktrees)",
      argumentKind: "flag",
    }),
    yes: option(z.boolean().default(false), {
      short: "y",
      description: "Skip interactive confirmation prompts",
      argumentKind: "flag",
    }),
  },
  handler: async ({ flags, env, signal }) => {
    const result = await executeUninstall(
      {
        purge: flags.purge,
        yes: flags.yes,
      },
      {
        env,
        signal,
      }
    );

    if (result.exitCode !== 0) {
      process.exitCode = result.exitCode;
    }
  },
});
