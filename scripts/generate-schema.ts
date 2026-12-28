#!/usr/bin/env bun
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  HOPPER_CONFIG_SCHEMA_FILENAME,
  serializeHopperConfigJsonSchema,
} from "../packages/core/src/hopper-config-schema.ts";

export interface SyncHopperSchemaOptions {
  outputPath: string;
  check?: boolean;
}

export type SyncHopperSchemaStatus =
  | "created"
  | "updated"
  | "unchanged"
  | "missing"
  | "outdated";

export interface SyncHopperSchemaResult {
  ok: boolean;
  status: SyncHopperSchemaStatus;
  outputPath: string;
}

const readExistingFile = async (filePath: string): Promise<string | null> => {
  try {
    return await readFile(filePath, "utf-8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return null;
    }

    throw error;
  }
};

export const syncHopperSchema = async (
  options: SyncHopperSchemaOptions
): Promise<SyncHopperSchemaResult> => {
  const { outputPath, check = false } = options;
  const expected = serializeHopperConfigJsonSchema();
  const existing = await readExistingFile(outputPath);

  if (existing === expected) {
    return { ok: true, status: "unchanged", outputPath };
  }

  if (check) {
    return {
      ok: false,
      status: existing === null ? "missing" : "outdated",
      outputPath,
    };
  }

  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, expected, "utf-8");

  return {
    ok: true,
    status: existing === null ? "created" : "updated",
    outputPath,
  };
};

const toDisplayPath = (repoRoot: string, outputPath: string): string =>
  path.relative(repoRoot, outputPath).split(path.sep).join("/");

const main = async (): Promise<void> => {
  const args = new Set(process.argv.slice(2));
  const check = args.has("--check");
  const unknownArgs = [...args].filter((arg) => arg !== "--check");

  if (unknownArgs.length > 0) {
    console.error(`Unknown argument(s): ${unknownArgs.join(", ")}`);
    console.error("Usage: bun scripts/generate-schema.ts [--check]");
    process.exit(1);
  }

  const repoRoot = path.resolve(import.meta.dir, "..");

  const outputPath = path.join(
    repoRoot,
    "schemas",
    HOPPER_CONFIG_SCHEMA_FILENAME
  );

  const displayPath = toDisplayPath(repoRoot, outputPath);
  const result = await syncHopperSchema({ outputPath, check });

  if (check) {
    if (!result.ok) {
      console.error(
        `Hopper Config JSON Schema at ${displayPath} is ${result.status}.`
      );
      console.error("Run `bun run schema:generate` to update.");
      process.exit(1);
    }

    console.log(`Hopper Config JSON Schema at ${displayPath} is up to date.`);

    return;
  }

  console.log(`Hopper Config JSON Schema at ${displayPath}: ${result.status}.`);
};

if (import.meta.main) {
  await main();
}
