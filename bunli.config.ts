import { defineConfig } from "@bunli/core";

export default defineConfig({
  name: "hopper",
  version: "0.1.0",
  description: "A CLI built with Bunli",

  commands: {
    directory: "./packages/core/src/commands",
  },

  plugins: [],

  build: {
    entry: "./packages/core/src/index.ts",
    outdir: "./packages/core/dist",
    targets: ["darwin-arm64", "darwin-x64", "linux-x64", "windows-x64"],
    minify: true,
    compress: true,
    sourcemap: true,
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
