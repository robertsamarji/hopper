import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { serializeHopperConfigJsonSchema } from "../packages/core/src/hopper-config-schema.ts";
import { syncHopperSchema } from "./generate-schema.ts";

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hopper-schema-test-"));
  tempDirs.push(dir);

  return dir;
};

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    })
  );
});

describe("syncHopperSchema", () => {
  it("creates the schema file when missing and reports unchanged on subsequent runs", async () => {
    const dir = await makeTempDir();
    const outputPath = path.join(dir, "schemas", "hopper.v1.schema.json");

    const first = await syncHopperSchema({ outputPath });
    expect(first).toEqual({ ok: true, status: "created", outputPath });

    const written = await readFile(outputPath, "utf-8");
    expect(written).toBe(serializeHopperConfigJsonSchema());

    const second = await syncHopperSchema({ outputPath });
    expect(second).toEqual({ ok: true, status: "unchanged", outputPath });
  });

  it("updates an outdated schema file in generate mode", async () => {
    const dir = await makeTempDir();
    const outputPath = path.join(dir, "hopper.v1.schema.json");
    await writeFile(outputPath, '{"stale": true}\n', "utf-8");

    const result = await syncHopperSchema({ outputPath });
    expect(result).toEqual({ ok: true, status: "updated", outputPath });

    const written = await readFile(outputPath, "utf-8");
    expect(written).toBe(serializeHopperConfigJsonSchema());
  });

  it("reports missing without creating files in check mode", async () => {
    const dir = await makeTempDir();
    const outputPath = path.join(dir, "schemas", "hopper.v1.schema.json");

    const result = await syncHopperSchema({ outputPath, check: true });
    expect(result).toEqual({ ok: false, status: "missing", outputPath });

    expect(await Bun.file(outputPath).exists()).toBe(false);
  });

  it("reports outdated without mutating the file in check mode", async () => {
    const dir = await makeTempDir();
    const outputPath = path.join(dir, "hopper.v1.schema.json");
    const staleContent = '{"stale": true}\n';
    await writeFile(outputPath, staleContent, "utf-8");

    const result = await syncHopperSchema({ outputPath, check: true });
    expect(result).toEqual({ ok: false, status: "outdated", outputPath });

    const afterCheck = await readFile(outputPath, "utf-8");
    expect(afterCheck).toBe(staleContent);
  });

  it("reports ok and unchanged in check mode when the file matches", async () => {
    const dir = await makeTempDir();
    const outputPath = path.join(dir, "hopper.v1.schema.json");
    await syncHopperSchema({ outputPath });

    const result = await syncHopperSchema({ outputPath, check: true });
    expect(result).toEqual({ ok: true, status: "unchanged", outputPath });
  });
});
