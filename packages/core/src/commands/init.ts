import { defineCommand, option } from "@bunli/core";
import { z } from "zod";

import { executeInit } from "../init.ts";

export const initCommand = defineCommand({
  name: "init",
  description:
    "Scaffold a Starter Config (hopper.json and .hopper/prompts/*.md) into the current project",
  options: {
    yes: option(z.boolean().default(false), {
      short: "y",
      description:
        "Skip interactive prompts (required for writes in non-interactive terminals)",
      argumentKind: "flag",
    }),
    "dry-run": option(z.boolean().default(false), {
      description:
        "Preview files, resolved models, and detected scripts without writing to disk",
      argumentKind: "flag",
    }),
    force: option(z.boolean().default(false), {
      description: "Overwrite existing Starter Config files",
      argumentKind: "flag",
    }),
    "default-pipeline": option(z.string().optional(), {
      description:
        "Default Pipeline name or alias (isolated, implement-and-ship-isolated, shared, implement-and-ship-shared)",
    }),
    model: option(z.string().optional(), {
      description:
        "Primary Antigravity model slug (validated against live `agy models`)",
    }),
    "summarizer-model": option(z.string().optional(), {
      description:
        "Summarizer Antigravity model slug (validated against live `agy models`)",
    }),
  },
  handler: async ({ positional, flags, cwd, env, prompt, signal }) => {
    const result = await executeInit(
      positional,
      {
        yes: flags.yes,
        dryRun: flags["dry-run"],
        force: flags.force,
        defaultPipeline: flags["default-pipeline"],
        model: flags.model,
        summarizerModel: flags["summarizer-model"],
      },
      {
        cwd,
        env,
        prompt,
        signal,
      }
    );

    if (result.exitCode !== 0) {
      process.exitCode = result.exitCode;
    }
  },
});
