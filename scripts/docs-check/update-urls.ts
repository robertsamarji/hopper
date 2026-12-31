#!/usr/bin/env bun
import path from "node:path";

import { resolveDefaultDocsCheckPaths } from "./index.ts";
import { loadFumadocsPages } from "./links.ts";
import {
  buildCurrentUrlManifest,
  mergeAppendOnlyUrlManifest,
  readUrlManifestFile,
  writeUrlManifestFile,
} from "./url-manifest.ts";

const main = async (): Promise<void> => {
  const paths = resolveDefaultDocsCheckPaths();
  const pages = await loadFumadocsPages(paths.webDir);
  const committed = readUrlManifestFile(paths.urlManifestPath);
  const current = buildCurrentUrlManifest(pages);
  const merged = mergeAppendOnlyUrlManifest(committed, current);

  writeUrlManifestFile(paths.urlManifestPath, merged);

  const relManifestPath = path
    .relative(paths.repoRoot, paths.urlManifestPath)
    .split(path.sep)
    .join("/");

  const addedCount = merged.length - committed.length;

  console.log(
    `Updated ${relManifestPath}: ${merged.length} URL(s) total (${addedCount} added).`
  );
};

if (import.meta.main) {
  await main();
}
