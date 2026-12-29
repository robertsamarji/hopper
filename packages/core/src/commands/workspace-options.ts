import { option } from "@bunli/core";
import { z } from "zod";

export const workspaceCommandOptions = {
  "in-place": option(z.boolean().default(false), {
    description:
      "Run directly in the main repository checkout instead of an isolated worktree",
    argumentKind: "flag",
  }),
  "keep-worktree": option(z.boolean().default(false), {
    description:
      "Preserve the worktree after completion instead of removing it",
    argumentKind: "flag",
  }),
};
