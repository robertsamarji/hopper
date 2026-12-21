import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

const EXPORT_PREFIX_PATTERN = /^export\s+/u;
const INLINE_COMMENT_PATTERN = /\s+#/u;
const LINE_SPLIT_PATTERN = /\r?\n/u;

const NodeErrnoSchema = z.object({
  code: z.string(),
});

const parseDoubleQuotedValue = (rawValue: string): string => {
  let result = "";
  let index = 1;

  while (index < rawValue.length) {
    const ch = rawValue[index];

    if (ch === '"') {
      return result;
    }

    if (ch === "\\" && index + 1 < rawValue.length) {
      const next = rawValue[index + 1];

      switch (next) {
        case "n": {
          result += "\n";
          break;
        }

        case "r": {
          result += "\r";
          break;
        }

        case "t": {
          result += "\t";
          break;
        }

        case '"': {
          result += '"';
          break;
        }

        case "\\": {
          result += "\\";
          break;
        }

        case undefined: {
          break;
        }

        default: {
          result += `\\${next}`;
          break;
        }
      }

      index += 2;
      continue;
    }

    result += ch ?? "";
    index += 1;
  }

  return result;
};

const parseSingleQuotedValue = (rawValue: string): string => {
  const closingIndex = rawValue.indexOf("'", 1);

  if (closingIndex === -1) {
    return rawValue.slice(1);
  }

  return rawValue.slice(1, closingIndex);
};

const parseDotenvValue = (rawValue: string): string => {
  const trimmedStart = rawValue.trimStart();

  if (trimmedStart.startsWith("'")) {
    return parseSingleQuotedValue(trimmedStart);
  }

  if (trimmedStart.startsWith('"')) {
    return parseDoubleQuotedValue(trimmedStart);
  }

  const commentMatch = INLINE_COMMENT_PATTERN.exec(trimmedStart);

  const withoutComment =
    commentMatch === null
      ? trimmedStart
      : trimmedStart.slice(0, commentMatch.index);

  return withoutComment.trimEnd();
};

export const parseDotenv = (content: string): Map<string, string> => {
  const normalized = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const lines = normalized.split(LINE_SPLIT_PATTERN);
  const result = new Map<string, string>();

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }

    const withoutExport = trimmed.replace(EXPORT_PREFIX_PATTERN, "");
    const equalsIndex = withoutExport.indexOf("=");

    if (equalsIndex <= 0) {
      continue;
    }

    const key = withoutExport.slice(0, equalsIndex).trim();

    if (key.length === 0) {
      continue;
    }

    const rawValue = withoutExport.slice(equalsIndex + 1);
    result.set(key, parseDotenvValue(rawValue));
  }

  return result;
};

const searchGitRoot = async (current: string): Promise<string | null> => {
  const gitMarkerPath = path.join(current, ".git");

  try {
    const markerStats = await stat(gitMarkerPath);

    if (markerStats.isDirectory() || markerStats.isFile()) {
      return current;
    }
  } catch {
    // Marker absent or inaccessible at this level; continue walking upward.
  }

  const parent = path.dirname(current);

  if (parent === current) {
    return null;
  }

  return await searchGitRoot(parent);
};

export const findGitRoot = async (cwd: string): Promise<string | null> =>
  await searchGitRoot(path.resolve(cwd));

export const resolveProjectDotenvPath = async (
  cwd: string = process.cwd()
): Promise<string> => {
  const gitRoot = await findGitRoot(cwd);

  return path.join(gitRoot ?? path.resolve(cwd), ".env");
};

export interface ReadProjectDotenvOptions {
  cwd?: string;
}

export const readProjectDotenvToken = async (
  options: ReadProjectDotenvOptions = {}
): Promise<string | null> => {
  const envPath = await resolveProjectDotenvPath(options.cwd ?? process.cwd());

  let content: string;

  try {
    content = await readFile(envPath, "utf-8");
  } catch (error) {
    const errno = NodeErrnoSchema.safeParse(error);

    if (errno.success && errno.data.code === "ENOENT") {
      return null;
    }

    throw new Error(`Failed to read project .env file at ${envPath}.`, {
      cause: error,
    });
  }

  const parsed = parseDotenv(content);
  const rawToken = parsed.get("HOPPER_GH_TOKEN");

  if (rawToken === undefined) {
    return null;
  }

  const trimmed = rawToken.trim();

  return trimmed.length > 0 ? trimmed : null;
};
