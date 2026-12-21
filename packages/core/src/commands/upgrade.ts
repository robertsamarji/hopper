import { defineCommand, option } from "@bunli/core";
import { z } from "zod";

import { executeUpgrade } from "../upgrade.ts";

export const createUpgradeCommand = (currentVersion: string) =>
  defineCommand({
    name: "upgrade",
    description: "Upgrade Hopper to the latest or a specific GitHub Release",
    options: {
      to: option(z.string().optional(), {
        description:
          "Install a specific release version (e.g. 0.2.0 or v0.2.0)",
      }),
      check: option(z.boolean().default(false), {
        description:
          "Check for updates without downloading or modifying the binary",
        argumentKind: "flag",
      }),
      force: option(z.boolean().default(false), {
        description: "Reinstall even if already running the target version",
        argumentKind: "flag",
      }),
    },
    handler: async ({ flags, env, signal }) => {
      const result = await executeUpgrade(
        {
          to: flags.to,
          check: flags.check,
          force: flags.force,
        },
        {
          currentVersion,
          env,
          signal,
        }
      );

      if (result.exitCode !== 0) {
        process.exitCode = result.exitCode;
      }
    },
  });
