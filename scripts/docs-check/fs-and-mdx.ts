import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

export const FENCE_OPEN_PATTERN = /^[ \t]*```(?<header>[^\r\n]*)$/u;
export const FENCE_CLOSE_PATTERN = /^[ \t]*```[ \t]*$/u;

export const forEachNonFencedLine = (
  mdx: string,
  visitor: (line: string, lineNumber: number) => void
): void => {
  let inFence = false;

  for (const [index, line] of mdx.split(/\r?\n/u).entries()) {
    if (inFence) {
      if (FENCE_CLOSE_PATTERN.test(line)) {
        inFence = false;
      }

      continue;
    }

    if (FENCE_OPEN_PATTERN.test(line)) {
      inFence = true;
      continue;
    }

    visitor(line, index + 1);
  }
};

export const collectFilesWithExtension = (
  dir: string,
  extension: string
): string[] => {
  if (!existsSync(dir)) {
    return [];
  }

  const files: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      files.push(...collectFilesWithExtension(fullPath, extension));
      continue;
    }

    if (entry.name.endsWith(extension)) {
      files.push(fullPath);
    }
  }

  files.sort();

  return files;
};
