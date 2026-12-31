import path from "node:path";

import { validateFiles } from "next-validate-link";
import type { ScanResult, UrlMeta } from "next-validate-link";

import { createMdxPlugin } from "../../apps/web/node_modules/fumadocs-mdx/dist/bun/index.js";
import { forEachNonFencedLine } from "./fs-and-mdx.ts";

export interface DocsLinkPage {
  readonly path: string;
  readonly url: string;
  readonly processedMarkdown: string;
  readonly tocHashes: readonly string[];
  readonly anchorAliases: readonly string[];
}

export interface LinkValidationIssue {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly url: string;
  readonly reason: string;
  readonly message: string;
}

export interface ValidateLinksOptions {
  readonly extraStaticUrls?: readonly string[];
}

const ANCHOR_ALIAS_PATTERN = /<AnchorAlias\b[^>]*\bid=["'](?<id>[^"']+)["']/gu;

export const extractAnchorAliasIds = (rawMdx: string): string[] => {
  const ids: string[] = [];

  forEachNonFencedLine(rawMdx, (line) => {
    for (const match of line.matchAll(ANCHOR_ALIAS_PATTERN)) {
      const id = match.groups?.id?.trim();

      if (id !== undefined && id.length > 0 && !ids.includes(id)) {
        ids.push(id);
      }
    }
  });

  return ids;
};

interface TocEntryLike {
  readonly url: string;
}

interface LoadedPageDataLike {
  readonly toc?: readonly TocEntryLike[];
}

interface FumadocsPageLike {
  readonly path: string;
  readonly url: string;
  readonly data: {
    readonly getText: (type: "processed" | "raw") => Promise<string>;
    readonly load: () => Promise<LoadedPageDataLike>;
  };
}

interface FumadocsSourceModuleLike {
  readonly source: {
    readonly getPages: () => readonly FumadocsPageLike[];
  };
}

const isFumadocsSourceModule = (
  value: unknown
): value is FumadocsSourceModuleLike =>
  typeof value === "object" &&
  value !== null &&
  "source" in value &&
  typeof value.source === "object" &&
  value.source !== null &&
  "getPages" in value.source &&
  typeof value.source.getPages === "function";

let registeredWebDir: string | null = null;

export const loadFumadocsPages = async (
  webDir: string
): Promise<DocsLinkPage[]> => {
  const resolvedWebDir = path.resolve(webDir);
  const previousCwd = process.cwd();

  try {
    process.chdir(resolvedWebDir);

    if (registeredWebDir !== resolvedWebDir) {
      await Bun.plugin(
        createMdxPlugin({
          outDir: ".next/fumadocs-mdx-eval",
        })
      );
      registeredWebDir = resolvedWebDir;
    }

    const sourceModule: unknown = await import(
      path.join(resolvedWebDir, "lib/source.ts")
    );

    if (!isFumadocsSourceModule(sourceModule)) {
      throw new Error(
        `Failed to load Fumadocs source from "${path.join(resolvedWebDir, "lib/source.ts")}".`
      );
    }

    const pages = await Promise.all(
      sourceModule.source
        .getPages()
        .map(async (page): Promise<DocsLinkPage> => {
          const [loaded, processedMarkdown, rawMarkdown] = await Promise.all([
            page.data.load(),
            page.data.getText("processed"),
            page.data.getText("raw"),
          ]);

          const tocHashes: string[] = [];

          for (const item of loaded.toc ?? []) {
            const hash = item.url.replace(/^#/u, "").trim();

            if (hash.length > 0 && !tocHashes.includes(hash)) {
              tocHashes.push(hash);
            }
          }

          return {
            path: page.path,
            url: page.url,
            processedMarkdown,
            tocHashes,
            anchorAliases: extractAnchorAliasIds(rawMarkdown),
          };
        })
    );

    pages.sort((a, b) => a.url.localeCompare(b.url));

    return pages;
  } finally {
    process.chdir(previousCwd);
  }
};

export const validateLinksAndAnchors = async (
  pages: readonly DocsLinkPage[],
  options: ValidateLinksOptions = {}
): Promise<LinkValidationIssue[]> => {
  const urls = new Map<string, UrlMeta>([
    ["/", {}],
    ["/docs", {}],
  ]);

  for (const extraUrl of options.extraStaticUrls ?? []) {
    if (!urls.has(extraUrl)) {
      urls.set(extraUrl, {});
    }
  }

  for (const page of pages) {
    const hashes = [...new Set([...page.tocHashes, ...page.anchorAliases])];

    urls.set(page.url, { hashes });
  }

  const scanned: ScanResult = {
    urls,
    fallbackUrls: [],
  };

  const results = await validateFiles(
    pages.map((page) => ({
      path: page.path,
      url: page.url,
      content: page.processedMarkdown,
    })),
    {
      scanned,
      checkExternal: false,
      checkRelativeUrls: true,
      ignoreFragment: false,
    }
  );

  const issues: LinkValidationIssue[] = [];

  for (const result of results) {
    for (const error of result.errors) {
      const reason =
        error.reason instanceof Error ? error.reason.message : error.reason;

      issues.push({
        file: result.file,
        line: error.line,
        column: error.column,
        url: error.url,
        reason,
        message: `Broken link "${error.url}" (${reason}).`,
      });
    }
  }

  return issues;
};
