import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { EXPECTED_ROOT_DOCS_PAGES } from "./docs-test-utils.ts";

const ROOT_DOCS_META_PATH = path.resolve(
  import.meta.dir,
  "../content/docs/meta.json"
);

describe("docs root navigation", () => {
  it("lists top-level docs sections in curriculum order", async () => {
    const raw = await readFile(ROOT_DOCS_META_PATH, "utf-8");

    expect(JSON.parse(raw)).toEqual({
      pages: [...EXPECTED_ROOT_DOCS_PAGES],
    });
  });
});
