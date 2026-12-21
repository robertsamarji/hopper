import crypto from "node:crypto";
import {
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { z } from "zod";

const CREDENTIALS_DIR_MODE = 0o700;
const CREDENTIALS_FILE_MODE = 0o600;
const GROUP_AND_OTHER_MODE_MODULUS = 0o100;
const KNOWN_TOP_LEVEL_KEYS = new Set(["version", "github", "providers"]);

const NodeErrnoSchema = z.object({
  code: z.string(),
});

const VersionEnvelopeSchema = z
  .object({
    version: z.union([z.number(), z.string()]).optional(),
  })
  .passthrough();

export const CredentialsStoreSchema = z
  .object({
    version: z.literal(1),
    github: z
      .object({
        token: z.string().trim().min(1),
      })
      .optional(),
    providers: z
      .record(
        z.string().min(1),
        z.record(z.string().min(1), z.string().trim().min(1))
      )
      .optional(),
  })
  .passthrough();

export type CredentialsStore = z.infer<typeof CredentialsStoreSchema>;

export type CredentialsStoreErrorReason =
  | "malformed-json"
  | "unsupported-version"
  | "invalid-schema"
  | "io-error";

export class CredentialsStoreError extends Error {
  readonly filePath: string;
  readonly reason: CredentialsStoreErrorReason;

  constructor(
    filePath: string,
    reason: CredentialsStoreErrorReason,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "CredentialsStoreError";
    this.filePath = filePath;
    this.reason = reason;
  }
}

export interface CredentialsStorePathOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface CredentialsStoreOptions extends CredentialsStorePathOptions {
  filePath?: string;
  onWarning?: (message: string) => void;
}

export interface ClearGitHubTokenResult {
  cleared: boolean;
  deletedFile: boolean;
  filePath: string;
}

const defaultWarningWriter = (message: string): void => {
  process.stderr.write(`${message}\n`);
};

export const resolveCredentialsStorePath = (
  options: CredentialsStorePathOptions = {}
): string => {
  const env = options.env ?? process.env;
  const xdgDataHome = env.XDG_DATA_HOME;

  if (
    xdgDataHome !== undefined &&
    xdgDataHome.length > 0 &&
    path.isAbsolute(xdgDataHome)
  ) {
    return path.join(xdgDataHome, "hopper", "credentials.json");
  }

  const homeDir = options.homeDir ?? os.homedir();

  return path.join(homeDir, ".local", "share", "hopper", "credentials.json");
};

const getStoreFilePath = (options: CredentialsStoreOptions): string =>
  options.filePath ?? resolveCredentialsStorePath(options);

const formatSchemaIssues = (issues: z.ZodIssue[]): string =>
  issues
    .map((issue) => {
      const fieldPath = issue.path.length > 0 ? issue.path.join(".") : "root";

      return `${fieldPath}: ${issue.message}`;
    })
    .join("; ");

const parseCredentialsStoreDocument = (
  rawText: string,
  filePath: string
): CredentialsStore => {
  let parsed: unknown;

  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new CredentialsStoreError(
      filePath,
      "malformed-json",
      `Credentials Store at ${filePath} contains malformed JSON. Fix the file or re-run \`hopper setup\`.`
    );
  }

  const envelope = VersionEnvelopeSchema.safeParse(parsed);

  if (!envelope.success) {
    throw new CredentialsStoreError(
      filePath,
      "invalid-schema",
      `Credentials Store at ${filePath} must be a JSON object. Fix the file or re-run \`hopper setup\`.`
    );
  }

  if (envelope.data.version !== 1) {
    const versionDescription =
      envelope.data.version === undefined
        ? "missing"
        : String(envelope.data.version);

    throw new CredentialsStoreError(
      filePath,
      "unsupported-version",
      `Credentials Store at ${filePath} has unsupported version (${versionDescription}); expected version 1. Fix the file or re-run \`hopper setup\`.`
    );
  }

  const result = CredentialsStoreSchema.safeParse(parsed);

  if (!result.success) {
    throw new CredentialsStoreError(
      filePath,
      "invalid-schema",
      `Credentials Store at ${filePath} failed schema validation (${formatSchemaIssues(result.error.issues)}). Fix the file or re-run \`hopper setup\`.`
    );
  }

  return result.data;
};

export const readCredentialsStore = async (
  options: CredentialsStoreOptions = {}
): Promise<CredentialsStore | null> => {
  const filePath = getStoreFilePath(options);
  const warn = options.onWarning ?? defaultWarningWriter;

  let fileStats: Awaited<ReturnType<typeof stat>>;

  try {
    fileStats = await stat(filePath);
  } catch (error) {
    const errno = NodeErrnoSchema.safeParse(error);

    if (errno.success && errno.data.code === "ENOENT") {
      return null;
    }

    throw new CredentialsStoreError(
      filePath,
      "io-error",
      `Failed to access Credentials Store at ${filePath}.`,
      { cause: error }
    );
  }

  if (fileStats.mode % GROUP_AND_OTHER_MODE_MODULUS !== 0) {
    warn(
      `Warning: Credentials Store at ${filePath} has overly permissive file permissions. Run: chmod 600 ${filePath}`
    );
  }

  let rawText: string;

  try {
    rawText = await readFile(filePath, "utf-8");
  } catch (error) {
    throw new CredentialsStoreError(
      filePath,
      "io-error",
      `Failed to read Credentials Store at ${filePath}.`,
      { cause: error }
    );
  }

  return parseCredentialsStoreDocument(rawText, filePath);
};

export const writeCredentialsStore = async (
  store: CredentialsStore,
  options: CredentialsStoreOptions = {}
): Promise<string> => {
  const filePath = getStoreFilePath(options);
  const parsed = CredentialsStoreSchema.safeParse(store);

  if (!parsed.success) {
    throw new CredentialsStoreError(
      filePath,
      "invalid-schema",
      `Cannot write invalid Credentials Store to ${filePath} (${formatSchemaIssues(parsed.error.issues)}).`
    );
  }

  const parentDir = path.dirname(filePath);
  await mkdir(parentDir, { recursive: true, mode: CREDENTIALS_DIR_MODE });
  await chmod(parentDir, CREDENTIALS_DIR_MODE);

  const tempPath = path.join(
    parentDir,
    `.credentials.${process.pid}.${crypto.randomUUID()}.tmp`
  );

  const serialized = `${JSON.stringify(parsed.data, null, 2)}\n`;

  try {
    const handle = await open(tempPath, "wx", CREDENTIALS_FILE_MODE);

    try {
      await handle.writeFile(serialized, "utf-8");
    } finally {
      await handle.close();
    }

    await chmod(tempPath, CREDENTIALS_FILE_MODE);
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => {
      // Ignore cleanup error if temp file was never created.
    });
    throw new CredentialsStoreError(
      filePath,
      "io-error",
      `Failed to write Credentials Store at ${filePath}.`,
      { cause: error }
    );
  }

  return filePath;
};

export const saveGitHubToken = async (
  token: string,
  options: CredentialsStoreOptions = {}
): Promise<string> => {
  const trimmedToken = token.trim();
  const filePath = getStoreFilePath(options);

  if (trimmedToken.length === 0) {
    throw new CredentialsStoreError(
      filePath,
      "invalid-schema",
      `Cannot save an empty GitHub token to ${filePath}.`
    );
  }

  const existing = await readCredentialsStore(options);

  const nextStore: CredentialsStore = existing
    ? {
        ...existing,
        version: 1,
        github: { token: trimmedToken },
      }
    : {
        version: 1,
        github: { token: trimmedToken },
      };

  return await writeCredentialsStore(nextStore, options);
};

const hasPreservedEntries = (store: CredentialsStore): boolean => {
  if (
    store.providers !== undefined &&
    Object.keys(store.providers).length > 0
  ) {
    return true;
  }

  for (const key of Object.keys(store)) {
    if (!KNOWN_TOP_LEVEL_KEYS.has(key)) {
      return true;
    }
  }

  return false;
};

export const clearGitHubToken = async (
  options: CredentialsStoreOptions = {}
): Promise<ClearGitHubTokenResult> => {
  const filePath = getStoreFilePath(options);
  const existing = await readCredentialsStore(options);

  if (!existing) {
    return { cleared: false, deletedFile: false, filePath };
  }

  const hadGithub = existing.github !== undefined;
  const { github: _removed, ...rest } = existing;
  const nextStore: CredentialsStore = { ...rest, version: 1 };

  if (!hasPreservedEntries(nextStore)) {
    await unlink(filePath);

    return { cleared: hadGithub, deletedFile: true, filePath };
  }

  if (hadGithub) {
    await writeCredentialsStore(nextStore, options);
  }

  return { cleared: hadGithub, deletedFile: false, filePath };
};
