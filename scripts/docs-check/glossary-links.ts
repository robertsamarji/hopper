import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  collectFilesWithExtension,
  forEachNonFencedLine,
  HEADING_LINE_PATTERN,
  stripFrontmatter,
} from "./fs-and-mdx.ts";

export interface GlossaryLinkIssue {
  readonly kind: "unlinked-glossary-term";
  readonly file: string;
  readonly line: number;
  readonly symbol: string;
  readonly message: string;
}

export interface GlossaryTermHome {
  readonly term: string;
  readonly learnHome: string;
  readonly learnPageUrl: string;
  readonly pattern: RegExp;
  readonly exactLabelPattern: RegExp;
}

const GLOSSARY_TERM_PATTERN = /^\*\*(?<term>[^*]+)\*\*:/gmu;

const LEARN_HOME_HEADING_PATTERN =
  /^##\s+(?<title>.+?)\s+\[#(?<anchor>[a-z0-9-]+)\]$/u;

const INLINE_CODE_SPAN_PATTERN = /`[^`\r\n]+`/gu;

const MARKDOWN_LINK_PATTERN =
  /\[(?<label>(?:[^[\]`]|`[^`]*`)*)\]\((?<href>[^)\s]+)\)/gu;

const escapeRegex = (value: string): string =>
  value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);

export const loadMultiWordGlossaryHomes = (
  glossaryPath: string,
  learnDir: string
): readonly GlossaryTermHome[] => {
  if (!existsSync(glossaryPath) || !existsSync(learnDir)) {
    return [];
  }

  const glossaryText = readFileSync(glossaryPath, "utf-8");
  const multiWordTerms: string[] = [];

  for (const match of glossaryText.matchAll(GLOSSARY_TERM_PATTERN)) {
    const term = match.groups?.term?.trim() ?? "";

    if (term.includes(" ")) {
      multiWordTerms.push(term);
    }
  }

  const headingToHome = new Map<
    string,
    { learnHome: string; learnPageUrl: string }
  >();

  for (const fullPath of collectFilesWithExtension(learnDir, ".mdx")) {
    const slug = path.basename(fullPath, ".mdx");
    const mdx = readFileSync(fullPath, "utf-8");

    forEachNonFencedLine(mdx, (line) => {
      const match = LEARN_HOME_HEADING_PATTERN.exec(line);

      if (
        match?.groups?.title !== undefined &&
        match.groups.anchor !== undefined
      ) {
        headingToHome.set(match.groups.title.trim().toLowerCase(), {
          learnHome: `/docs/learn/${slug}#${match.groups.anchor}`,
          learnPageUrl: `/docs/learn/${slug}`,
        });
      }
    });
  }

  const homes: GlossaryTermHome[] = [];

  for (const term of multiWordTerms) {
    const resolved = headingToHome.get(term.toLowerCase());

    if (resolved !== undefined) {
      const escaped = escapeRegex(term);
      homes.push({
        term,
        learnHome: resolved.learnHome,
        learnPageUrl: resolved.learnPageUrl,
        pattern: new RegExp(String.raw`\b${escaped}s?\b`, "u"),
        exactLabelPattern: new RegExp(String.raw`^${escaped}s?$`, "u"),
      });
    }
  }

  return homes;
};

interface LineSegment {
  readonly text: string;
  readonly href: string | null;
}

const splitLineIntoSegments = (line: string): LineSegment[] => {
  const segments: LineSegment[] = [];
  let cursor = 0;

  for (const match of line.matchAll(MARKDOWN_LINK_PATTERN)) {
    const start = match.index ?? 0;

    if (start > cursor) {
      segments.push({
        text: line.slice(cursor, start).replace(INLINE_CODE_SPAN_PATTERN, ""),
        href: null,
      });
    }

    segments.push({
      text: (match.groups?.label ?? "").replace(INLINE_CODE_SPAN_PATTERN, ""),
      href: match.groups?.href ?? null,
    });

    cursor = start + match[0].length;
  }

  if (cursor < line.length) {
    segments.push({
      text: line.slice(cursor).replace(INLINE_CODE_SPAN_PATTERN, ""),
      href: null,
    });
  }

  return segments;
};

export const checkGlossaryFirstMentions = (
  mdx: string,
  relFile: string,
  glossaryHomes: readonly GlossaryTermHome[]
): GlossaryLinkIssue[] => {
  if (glossaryHomes.length === 0) {
    return [];
  }

  const issues: GlossaryLinkIssue[] = [];
  const seenTerms = new Set<string>();
  const { body, lineOffset } = stripFrontmatter(mdx);

  forEachNonFencedLine(body, (line, relativeLine) => {
    const trimmed = line.trim();

    if (
      trimmed.length === 0 ||
      HEADING_LINE_PATTERN.test(trimmed) ||
      trimmed.startsWith("<")
    ) {
      return;
    }

    const lineNumber = relativeLine + lineOffset;

    for (const segment of splitLineIntoSegments(line)) {
      for (const entry of glossaryHomes) {
        if (seenTerms.has(entry.term)) {
          continue;
        }

        if (!entry.pattern.test(segment.text)) {
          continue;
        }

        if (segment.href !== null) {
          const cleanLabel = segment.text.replaceAll(/[*_]/gu, "").trim();

          if (
            !entry.exactLabelPattern.test(cleanLabel) ||
            segment.href === entry.learnPageUrl
          ) {
            continue;
          }
        }

        seenTerms.add(entry.term);

        if (segment.href !== entry.learnHome) {
          issues.push({
            kind: "unlinked-glossary-term",
            file: relFile,
            line: lineNumber,
            symbol: entry.term,
            message:
              segment.href === null
                ? `First mention of glossary term "${entry.term}" must link to its Learn Home (${entry.learnHome}).`
                : `First mention of glossary term "${entry.term}" links to "${segment.href}" instead of its Learn Home (${entry.learnHome}).`,
          });
        }
      }
    }
  });

  return issues;
};
