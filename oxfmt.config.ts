import { defineConfig } from "ultracite/bun";
import ultracite from "ultracite/oxfmt";

export default defineConfig({
  ...ultracite,
  ignorePatterns: [
    ...(ultracite.ignorePatterns ?? []),
    "schemas/*.schema.json",
  ],
});
