#!/usr/bin/env bun
import path from "node:path";

import { buildLiveCliCatalog } from "./cli-validator.ts";
import { validateReferenceCoverage } from "./coverage.ts";
import { validateCrossLinks } from "./cross-links.ts";
import { validateExamplesInDirectory } from "./examples.ts";
import { loadFumadocsPages, validateLinksAndAnchors } from "./links.ts";
import { validateReadmeFile } from "./readme-guard.ts";
import {
  readDocsRedirectsFile,
  readUrlManifestFile,
  validateUrlManifestAndRedirects,
} from "./url-manifest.ts";

export interface DocsCheckPaths {
  readonly repoRoot: string;
  readonly webDir: string;
  readonly docsDir: string;
  readonly referenceDir: string;
  readonly examplesDir: string;
  readonly schemaPath: string;
  readonly glossaryPath: string;
  readonly urlManifestPath: string;
  readonly redirectsPath: string;
  readonly readmePath: string;
}

export const resolveDefaultDocsCheckPaths = (
  repoRoot: string = path.resolve(import.meta.dir, "../..")
): DocsCheckPaths => {
  const webDir = path.join(repoRoot, "apps/web");
  const docsDir = path.join(webDir, "content/docs");

  return {
    repoRoot,
    webDir,
    docsDir,
    referenceDir: path.join(docsDir, "reference"),
    examplesDir: path.join(webDir, "content/examples"),
    schemaPath: path.join(repoRoot, "schemas/hopper.v1.schema.json"),
    glossaryPath: path.join(repoRoot, "GLOSSARY.md"),
    urlManifestPath: path.join(webDir, "docs-urls.json"),
    redirectsPath: path.join(webDir, "docs-redirects.json"),
    readmePath: path.join(repoRoot, "README.md"),
  };
};

interface CheckSummary {
  readonly name: string;
  readonly messages: readonly string[];
}

export const runAllDocsChecks = async (
  paths: DocsCheckPaths = resolveDefaultDocsCheckPaths()
): Promise<readonly CheckSummary[]> => {
  const catalog = buildLiveCliCatalog();

  const exampleIssues = validateExamplesInDirectory({
    docsDir: paths.docsDir,
    examplesDir: paths.examplesDir,
    catalog,
  });

  const coverageIssues = validateReferenceCoverage({
    referenceDir: paths.referenceDir,
    schemaPath: paths.schemaPath,
    catalog,
  });

  const crossLinkIssues = validateCrossLinks({
    docsDir: paths.docsDir,
    schemaPath: paths.schemaPath,
    glossaryPath: paths.glossaryPath,
    catalog,
  });

  const pages = await loadFumadocsPages(paths.webDir);
  const linkIssues = await validateLinksAndAnchors(pages);

  const manifestIssues = validateUrlManifestAndRedirects({
    committedUrls: readUrlManifestFile(paths.urlManifestPath),
    currentPages: pages,
    redirects: readDocsRedirectsFile(paths.redirectsPath),
  });

  const readmeIssues = validateReadmeFile(paths.readmePath);

  return [
    {
      name: "Examples",
      messages: exampleIssues.map(
        (issue) => `${issue.file}:${issue.line} ${issue.message}`
      ),
    },
    {
      name: "Reference Coverage",
      messages: coverageIssues.map(
        (issue) => `${issue.page} [${issue.kind}] ${issue.message}`
      ),
    },
    {
      name: "Cross-Links & Learn Order",
      messages: crossLinkIssues.map(
        (issue) =>
          `${issue.file}:${issue.line} [${issue.kind}] ${issue.message}`
      ),
    },
    {
      name: "Links & Anchors",
      messages: linkIssues.map(
        (issue) =>
          `${issue.file}:${issue.line}:${issue.column} ${issue.message}`
      ),
    },
    {
      name: "URL Manifest & Redirects",
      messages: manifestIssues.map(
        (issue) => `${issue.target} [${issue.kind}] ${issue.message}`
      ),
    },
    {
      name: "README Live Docs URL",
      messages: readmeIssues.map(
        (issue) =>
          `${issue.file}:${issue.line} [${issue.kind}] ${issue.message}`
      ),
    },
  ];
};

const main = async (): Promise<void> => {
  const summaries = await runAllDocsChecks();
  let totalErrors = 0;

  for (const summary of summaries) {
    if (summary.messages.length === 0) {
      console.log(`✓ ${summary.name}`);
      continue;
    }

    totalErrors += summary.messages.length;
    console.error(`✗ ${summary.name} (${summary.messages.length} issue(s)):`);

    for (const message of summary.messages) {
      console.error(`  - ${message}`);
    }
  }

  if (totalErrors > 0) {
    console.error(`\ndocs:check failed with ${totalErrors} issue(s).`);
    process.exit(1);
  }

  console.log(`\ndocs:check passed (all ${summaries.length} checks green).`);
};

if (import.meta.main) {
  await main();
}
