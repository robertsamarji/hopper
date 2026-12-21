#!/usr/bin/env bun
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

const packageDir = path.resolve(import.meta.dir, "..");
const outdir = path.join(packageDir, "dist");

await rm(outdir, { recursive: true, force: true });

await mkdir(outdir, { recursive: true });

const result = await Bun.build({
  entrypoints: [path.join(packageDir, "src/index.ts")],
  outdir,
  target: "bun",
  format: "esm",
  minify: false,
});

if (!result.success) {
  const details = result.logs.map((log) => log.message).join("\n");
  throw new Error(`@hopper/cli build failed:\n${details}`);
}
