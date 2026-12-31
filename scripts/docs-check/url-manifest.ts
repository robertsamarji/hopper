import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { z } from "../../packages/core/node_modules/zod";
import type { DocsLinkPage } from "./links.ts";

export interface DocsRedirectEntry {
  readonly source: string;
  readonly destination: string;
}

export type UrlManifestIssueKind =
  | "manifest-unsorted"
  | "manifest-duplicate"
  | "manifest-missing-url"
  | "dropped-url"
  | "dropped-anchor"
  | "redirect-duplicate-source"
  | "redirect-self-loop"
  | "redirect-active-collision"
  | "redirect-chain"
  | "redirect-broken-destination";

export interface UrlManifestIssue {
  readonly kind: UrlManifestIssueKind;
  readonly target: string;
  readonly message: string;
}

export interface ValidateUrlManifestOptions {
  readonly committedUrls: readonly string[];
  readonly currentPages: readonly DocsLinkPage[];
  readonly redirects: readonly DocsRedirectEntry[];
}

const UrlManifestSchema = z.array(z.string());

const DocsRedirectsSchema = z.array(
  z.object({
    source: z.string(),
    destination: z.string(),
  })
);

export const compareUrls = (a: string, b: string): number => {
  if (a < b) {
    return -1;
  }

  if (a > b) {
    return 1;
  }

  return 0;
};

export const buildCurrentUrlManifest = (
  pages: readonly DocsLinkPage[]
): string[] => {
  const urls = new Set<string>();

  for (const page of pages) {
    urls.add(page.url);

    for (const hash of page.tocHashes) {
      urls.add(`${page.url}#${hash}`);
    }

    for (const alias of page.anchorAliases) {
      urls.add(`${page.url}#${alias}`);
    }
  }

  const sorted = [...urls];
  sorted.sort(compareUrls);

  return sorted;
};

export const mergeAppendOnlyUrlManifest = (
  committedUrls: readonly string[],
  currentUrls: readonly string[]
): string[] => {
  const merged = [...new Set([...committedUrls, ...currentUrls])];
  merged.sort(compareUrls);

  return merged;
};

export const readUrlManifestFile = (manifestPath: string): string[] => {
  if (!existsSync(manifestPath)) {
    return [];
  }

  return UrlManifestSchema.parse(
    JSON.parse(readFileSync(manifestPath, "utf-8"))
  );
};

export const writeUrlManifestFile = (
  manifestPath: string,
  urls: readonly string[]
): void => {
  const sorted = [...new Set(urls)];
  sorted.sort(compareUrls);
  writeFileSync(manifestPath, `${JSON.stringify(sorted, null, 2)}\n`, "utf-8");
};

export const readDocsRedirectsFile = (
  redirectsPath: string
): DocsRedirectEntry[] => {
  if (!existsSync(redirectsPath)) {
    return [];
  }

  return DocsRedirectsSchema.parse(
    JSON.parse(readFileSync(redirectsPath, "utf-8"))
  );
};

const stripFragment = (url: string): string => {
  const hashIndex = url.indexOf("#");

  return hashIndex === -1 ? url : url.slice(0, hashIndex);
};

const validateManifestOrdering = (
  committedUrls: readonly string[],
  issues: UrlManifestIssue[]
): void => {
  const seen = new Set<string>();

  for (let i = 0; i < committedUrls.length; i += 1) {
    const current = committedUrls[i];

    if (current === undefined) {
      continue;
    }

    if (seen.has(current)) {
      issues.push({
        kind: "manifest-duplicate",
        target: current,
        message: `Duplicate URL "${current}" in docs-urls.json. Run "bun run docs:urls:update".`,
      });
    } else {
      seen.add(current);
    }

    const previous = committedUrls[i - 1];

    if (previous !== undefined && compareUrls(previous, current) > 0) {
      issues.push({
        kind: "manifest-unsorted",
        target: current,
        message: `docs-urls.json is not sorted ("${previous}" precedes "${current}"). Run "bun run docs:urls:update".`,
      });
    }
  }
};

const validateRedirectGraph = (
  redirects: readonly DocsRedirectEntry[],
  currentPageUrls: ReadonlySet<string>,
  currentAnchorUrls: ReadonlySet<string>,
  issues: UrlManifestIssue[]
): ReadonlyMap<string, string> => {
  const redirectBySource = new Map<string, string>();

  for (const entry of redirects) {
    if (redirectBySource.has(entry.source)) {
      issues.push({
        kind: "redirect-duplicate-source",
        target: entry.source,
        message: `Duplicate redirect source "${entry.source}" in docs-redirects.json.`,
      });
      continue;
    }

    redirectBySource.set(entry.source, entry.destination);
  }

  for (const entry of redirects) {
    const { source, destination } = entry;
    const destinationPath = stripFragment(destination);

    if (
      source === destination ||
      source.toLowerCase() === destinationPath.toLowerCase()
    ) {
      issues.push({
        kind: "redirect-self-loop",
        target: source,
        message: `Redirect "${source}" -> "${destination}" is a self-loop or case-only self-loop.`,
      });
    }

    if (currentPageUrls.has(source)) {
      issues.push({
        kind: "redirect-active-collision",
        target: source,
        message: `Redirect source "${source}" collides with an active docs page.`,
      });
    }

    if (redirectBySource.has(destinationPath)) {
      issues.push({
        kind: "redirect-chain",
        target: source,
        message: `Redirect "${source}" -> "${destination}" forms a redirect chain (destination is also a redirect source).`,
      });
    }

    const destinationExists = destination.includes("#")
      ? currentAnchorUrls.has(destination)
      : currentPageUrls.has(destination);

    if (!destinationExists) {
      issues.push({
        kind: "redirect-broken-destination",
        target: destination,
        message: `Redirect "${source}" -> "${destination}" points to a missing page or anchor.`,
      });
    }
  }

  return redirectBySource;
};

export const validateUrlManifestAndRedirects = (
  options: ValidateUrlManifestOptions
): UrlManifestIssue[] => {
  const issues: UrlManifestIssue[] = [];
  const currentUrls = buildCurrentUrlManifest(options.currentPages);
  const currentPageUrls = new Set(options.currentPages.map((page) => page.url));

  const currentAnchorUrls = new Set(
    currentUrls.filter((url) => url.includes("#"))
  );

  validateManifestOrdering(options.committedUrls, issues);

  const redirectBySource = validateRedirectGraph(
    options.redirects,
    currentPageUrls,
    currentAnchorUrls,
    issues
  );

  const committedSet = new Set(options.committedUrls);

  for (const url of currentUrls) {
    if (!committedSet.has(url)) {
      issues.push({
        kind: "manifest-missing-url",
        target: url,
        message: `Published URL "${url}" is missing from docs-urls.json. Run "bun run docs:urls:update".`,
      });
    }
  }

  for (const committedUrl of options.committedUrls) {
    const hashIndex = committedUrl.indexOf("#");

    if (hashIndex === -1) {
      if (
        !currentPageUrls.has(committedUrl) &&
        !redirectBySource.has(committedUrl)
      ) {
        issues.push({
          kind: "dropped-url",
          target: committedUrl,
          message: `Published page URL "${committedUrl}" was removed without a matching redirect in docs-redirects.json.`,
        });
      }

      continue;
    }

    const pageUrl = committedUrl.slice(0, hashIndex);

    if (
      !currentAnchorUrls.has(committedUrl) &&
      !redirectBySource.has(pageUrl)
    ) {
      issues.push({
        kind: "dropped-anchor",
        target: committedUrl,
        message: `Published anchor "${committedUrl}" was removed without an <AnchorAlias id="${committedUrl.slice(hashIndex + 1)}" /> or page redirect in docs-redirects.json.`,
      });
    }
  }

  return issues;
};
