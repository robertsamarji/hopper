import { readCredentialsStore } from "./credentials-store.ts";
import type { CredentialsStore } from "./credentials-store.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import { defaultStderr } from "./runtime.ts";

const MIN_SECRET_LITERAL_LENGTH = 8;
const REDACTED_PLACEHOLDER = "[REDACTED]";

const GITHUB_SECRET_ENV_KEYS = [
  "HOPPER_GH_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
] as const;

export interface SecretRedactor {
  redact: (text: string) => string;
}

export interface CreateSecretRedactorOptions {
  literals: readonly string[];
}

export interface CollectKnownSecretsOptions {
  auth: ResolvedGitHubAuth;
  env: NodeJS.ProcessEnv;
  credentialsStore?: CredentialsStore;
  homeDir?: string;
  credentialsFilePath?: string;
  onWarning?: (message: string) => void;
}

const normalizeSecretLiterals = (literals: readonly string[]): string[] => {
  const unique = new Set<string>();

  for (const literal of literals) {
    const trimmed = literal.trim();

    if (trimmed.length >= MIN_SECRET_LITERAL_LENGTH) {
      unique.add(trimmed);
    }
  }

  return [...unique].toSorted((left, right) => right.length - left.length);
};

export const createSecretRedactor = (
  options: CreateSecretRedactorOptions
): SecretRedactor => {
  const sortedLiterals = normalizeSecretLiterals(options.literals);

  return {
    redact: (text: string): string => {
      let sanitized = text;

      for (const literal of sortedLiterals) {
        sanitized = sanitized.replaceAll(literal, REDACTED_PLACEHOLDER);
      }

      return sanitized
        .replaceAll(
          /(?<prefix>\bAuthorization[ \t]*:[ \t]*(?:Bearer|Basic)[ \t]+)[^\s"'`<>]+/giu,
          `$<prefix>${REDACTED_PLACEHOLDER}`
        )
        .replaceAll(/github_pat_[A-Za-z0-9_]+/gu, REDACTED_PLACEHOLDER)
        .replaceAll(/gh[pousr]_[A-Za-z0-9_]+/gu, REDACTED_PLACEHOLDER)
        .replaceAll(/sk-[A-Za-z0-9_-]{16,}/gu, REDACTED_PLACEHOLDER)
        .replaceAll(/AIza[0-9A-Za-z_-]{35}/gu, REDACTED_PLACEHOLDER)
        .replaceAll(/xox[baprs]-[0-9A-Za-z-]+/gu, REDACTED_PLACEHOLDER)
        .replaceAll(/AKIA[0-9A-Z]{16}/gu, REDACTED_PLACEHOLDER);
    },
  };
};

export const createFallbackSecretRedactor = (
  auth: ResolvedGitHubAuth,
  env: NodeJS.ProcessEnv = process.env
): SecretRedactor => {
  const literals: string[] = [];

  if (auth.kind === "token") {
    literals.push(auth.token);
  }

  for (const key of GITHUB_SECRET_ENV_KEYS) {
    const value = env[key];

    if (value !== undefined) {
      literals.push(value);
    }
  }

  return createSecretRedactor({ literals });
};

const collectCredentialsStoreLiterals = (store: CredentialsStore): string[] => {
  const collected: string[] = [];

  if (store.github !== undefined) {
    collected.push(store.github.token);
  }

  if (store.providers !== undefined) {
    for (const providerEntries of Object.values(store.providers)) {
      for (const value of Object.values(providerEntries)) {
        collected.push(value);
      }
    }
  }

  return collected;
};

export const collectKnownSecrets = async (
  options: CollectKnownSecretsOptions
): Promise<string[]> => {
  const rawLiterals: string[] = [];

  if (options.auth.kind === "token") {
    rawLiterals.push(options.auth.token);
  }

  for (const key of GITHUB_SECRET_ENV_KEYS) {
    const value = options.env[key];

    if (value !== undefined) {
      rawLiterals.push(value);
    }
  }

  let store: CredentialsStore | null = null;

  if (options.credentialsStore === undefined) {
    try {
      store = await readCredentialsStore({
        env: options.env,
        homeDir: options.homeDir,
        filePath: options.credentialsFilePath,
        onWarning: options.onWarning,
      });
    } catch (error) {
      const warn = options.onWarning ?? defaultStderr;
      const detail = error instanceof Error ? error.message : String(error);

      warn(
        `Warning: Failed to read Credentials Store while collecting secrets for redaction: ${detail}`
      );
    }
  } else {
    store = options.credentialsStore;
  }

  if (store !== null) {
    rawLiterals.push(...collectCredentialsStoreLiterals(store));
  }

  return normalizeSecretLiterals(rawLiterals);
};
