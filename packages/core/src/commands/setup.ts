import { defineCommand, option } from "@bunli/core";
import { z } from "zod";

import { executeSetup } from "../setup.ts";

export const setupCommand = defineCommand({
  name: "setup",
  description:
    "Configure Hopper's GitHub and Antigravity credentials and verify required CLIs",
  options: {
    status: option(z.boolean().default(false), {
      description: "Check gh, agy, GitHub auth, and Antigravity auth readiness",
      argumentKind: "flag",
    }),
    reset: option(z.boolean().default(false), {
      description:
        "Clear the stored GitHub token from Hopper's Credentials Store",
      argumentKind: "flag",
    }),
    "github-token-stdin": option(z.boolean().default(false), {
      description:
        "Read and validate a GitHub token from stdin and save it to Credentials Store",
      argumentKind: "flag",
    }),
    "no-browser": option(z.boolean().default(false), {
      description: "Pass --no-browser to `agy login` during interactive setup",
      argumentKind: "flag",
    }),
  },
  handler: async ({ flags, cwd, env, prompt, spinner, signal }) => {
    const result = await executeSetup(
      {
        status: flags.status,
        reset: flags.reset,
        githubTokenStdin: flags["github-token-stdin"],
        noBrowser: flags["no-browser"],
      },
      {
        cwd,
        env,
        prompt,
        spinner,
        signal,
      }
    );

    if (result.exitCode !== 0) {
      process.exitCode = result.exitCode;
    }
  },
});
