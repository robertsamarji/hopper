import { defineConfig } from "@bunli/core";

import cliPkg from "./packages/cli/package.json" with { type: "json" };

export default defineConfig({
  name: "hopper",
  version: cliPkg.version,
  description: cliPkg.description,

  commands: {
    entry: "./packages/cli/src/index.ts",
  },

  plugins: [],

  build: {
    entry: "./packages/cli/src/index.ts",
    outdir: "./packages/cli/dist",
    targets: ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"],
    minify: true,
    compress: true,
    sourcemap: false,
  },

  dev: {
    watch: true,
    inspect: false,
  },

  test: {
    pattern: ["**/*.test.ts", "**/*.spec.ts"],
    coverage: true,
    watch: false,
  },

  workspace: {
    packages: ["./packages/*"],
    versionStrategy: "fixed",
  },
});
