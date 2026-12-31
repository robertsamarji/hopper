import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import {
  HOPPER_RELEASES_BASE_URL,
  isStandaloneBinary,
  resolveUpdateCheckCachePath,
} from "./runtime.ts";
import type { XdgPathOptions } from "./runtime.ts";

export const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;
export const BACKGROUND_REFRESH_TIMEOUT_MS = 3000;
export const INTERNAL_UPDATE_CHECK_ENV = "HOPPER_INTERNAL_UPDATE_CHECK";

const STABLE_SEMVER_PATTERN =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;

const FULL_SEMVER_PATTERN =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+(?:[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;

const RELEASE_TAG_PATTERN = /\/releases\/tag\/(?<tag>[^/?#]+)/u;
const TRAILING_SLASHES_PATTERN = /\/+$/u;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SUPPRESSED_COMMANDS = new Set(["upgrade", "uninstall"]);

export const normalizeVersion = (raw: string): string => {
  const trimmed = raw.trim();

  return trimmed.startsWith("v") ? trimmed.slice(1) : trimmed;
};

export const isStableSemver = (version: string): boolean =>
  STABLE_SEMVER_PATTERN.test(version);

export const isValidSemver = (version: string): boolean =>
  FULL_SEMVER_PATTERN.test(version);

export const isNewerStableVersion = (
  currentVersion: string,
  candidateVersion: string
): boolean => {
  const current = normalizeVersion(currentVersion);
  const candidate = normalizeVersion(candidateVersion);

  if (!isValidSemver(current) || !isStableSemver(candidate)) {
    return false;
  }

  return Bun.semver.order(candidate, current) > 0;
};

export const UpdateCheckCacheSchema = z.object({
  lastCheckedAt: z
    .string()
    .refine((value) => !Number.isNaN(Date.parse(value)), {
      error: "Invalid ISO-8601 timestamp",
    }),
  latestVersion: z.string().refine((value) => isValidSemver(value), {
    error: "Invalid semver version",
  }),
});

export interface UpdateCheckCache {
  lastCheckedAt: string;
  latestVersion: string;
}

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface ResolveLatestStableVersionOptions {
  fetch?: FetchFn;
  releasesBaseUrl?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

const buildRequestSignal = (
  signal?: AbortSignal,
  timeoutMs?: number
): AbortSignal | undefined => {
  if (signal !== undefined && timeoutMs !== undefined) {
    return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  }

  if (timeoutMs !== undefined) {
    return AbortSignal.timeout(timeoutMs);
  }

  return signal;
};

const extractTagFromLocation = (location: string): string | null => {
  const match = RELEASE_TAG_PATTERN.exec(location);
  const rawTag = match?.groups?.tag;

  if (rawTag === undefined) {
    return null;
  }

  try {
    return decodeURIComponent(rawTag);
  } catch {
    return rawTag;
  }
};

export const resolveLatestStableVersion = async (
  options: ResolveLatestStableVersionOptions = {}
): Promise<string> => {
  const fetchFn: FetchFn = options.fetch ?? fetch;

  const baseUrl = (options.releasesBaseUrl ?? HOPPER_RELEASES_BASE_URL).replace(
    TRAILING_SLASHES_PATTERN,
    ""
  );

  const latestUrl = `${baseUrl}/latest`;
  const requestSignal = buildRequestSignal(options.signal, options.timeoutMs);

  const response = await fetchFn(latestUrl, {
    method: "HEAD",
    redirect: "manual",
    signal: requestSignal,
  });

  let rawLocation: string | null = null;

  if (REDIRECT_STATUSES.has(response.status)) {
    rawLocation = response.headers.get("location");
  } else if (response.ok && response.url.length > 0) {
    rawLocation = response.url;
  }

  if (rawLocation === null || rawLocation.length === 0) {
    throw new Error(
      `Failed to resolve latest release from ${latestUrl} (HTTP ${response.status}).`
    );
  }

  const tag = extractTagFromLocation(rawLocation);

  if (tag === null) {
    throw new Error(
      `Could not parse release tag from redirect location "${rawLocation}".`
    );
  }

  const normalized = normalizeVersion(tag);

  if (!isStableSemver(normalized)) {
    throw new Error(
      `Latest release tag "${tag}" is not a valid stable semver.`
    );
  }

  return normalized;
};

export const readUpdateCheckCacheSync = (
  cachePath: string
): UpdateCheckCache | null => {
  let rawText: string;

  try {
    rawText = readFileSync(cachePath, "utf-8");
  } catch {
    return null;
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }

  const result = UpdateCheckCacheSchema.safeParse(parsed);

  if (!result.success) {
    return null;
  }

  return result.data;
};

export const writeUpdateCheckCache = async (
  cachePath: string,
  cache: UpdateCheckCache
): Promise<void> => {
  const parentDir = path.dirname(cachePath);
  await mkdir(parentDir, { recursive: true });

  const tempPath = path.join(
    parentDir,
    `.update-check.${process.pid}.${crypto.randomUUID()}.tmp`
  );

  const serialized = `${JSON.stringify(cache, null, 2)}\n`;

  try {
    await writeFile(tempPath, serialized, "utf-8");
    await rename(tempPath, cachePath);
  } catch (error) {
    await unlink(tempPath).catch(() => {
      // Ignore cleanup error if temp file was never created.
    });
    throw error;
  }
};

export const isCacheStale = (
  cache: UpdateCheckCache,
  now: Date = new Date(),
  ttlMs: number = UPDATE_CHECK_TTL_MS
): boolean => {
  const checkedAt = Date.parse(cache.lastCheckedAt);

  if (Number.isNaN(checkedAt)) {
    return true;
  }

  return now.getTime() - checkedAt >= ttlMs;
};

export const formatUpdateNotice = (
  currentVersion: string,
  latestVersion: string
): string =>
  `Update available: ${normalizeVersion(currentVersion)} → ${normalizeVersion(latestVersion)}. Run \`hopper upgrade\` to update.`;

export interface UpdateCheckSuppressionOptions {
  commandName?: string;
  env?: NodeJS.ProcessEnv;
  isStandalone?: boolean;
  stderrIsTTY?: boolean;
}

const isNonEmptyEnv = (env: NodeJS.ProcessEnv, key: string): boolean => {
  const value = env[key];

  return value !== undefined && value.length > 0;
};

export const shouldSuppressUpdateCheck = (
  options: UpdateCheckSuppressionOptions = {}
): boolean => {
  const env = options.env ?? process.env;
  const standalone = options.isStandalone ?? isStandaloneBinary();
  const stderrIsTTY = options.stderrIsTTY ?? process.stderr.isTTY;

  if (!standalone || !stderrIsTTY) {
    return true;
  }

  if (
    isNonEmptyEnv(env, "CI") ||
    isNonEmptyEnv(env, "HOPPER_NO_UPDATE_CHECK")
  ) {
    return true;
  }

  if (
    options.commandName !== undefined &&
    SUPPRESSED_COMMANDS.has(options.commandName)
  ) {
    return true;
  }

  return false;
};

export type BackgroundRefreshSpawner = () => void;

const createDefaultBackgroundRefreshSpawner =
  (execPath: string, env: NodeJS.ProcessEnv): BackgroundRefreshSpawner =>
  () => {
    try {
      const child = spawn(execPath, [], {
        env: {
          ...env,
          [INTERNAL_UPDATE_CHECK_ENV]: "1",
        },
        stdio: "ignore",
        detached: true,
      });

      child.on("error", () => {
        // Swallow asynchronous background spawn errors so user commands never fail.
      });

      child.unref();
    } catch {
      // Swallow background spawn failures so user commands never fail.
    }
  };

export interface PeriodicUpdateCheckOptions
  extends UpdateCheckSuppressionOptions, XdgPathOptions {
  currentVersion: string;
  cachePath?: string;
  now?: Date;
  ttlMs?: number;
  execPath?: string;
  spawnBackgroundRefresh?: BackgroundRefreshSpawner;
}

export interface PeriodicUpdateCheckResult {
  notice: string | null;
  refreshed: boolean;
}

export const runPeriodicUpdateCheck = (
  options: PeriodicUpdateCheckOptions
): PeriodicUpdateCheckResult => {
  if (shouldSuppressUpdateCheck(options)) {
    return { notice: null, refreshed: false };
  }

  const env = options.env ?? process.env;

  const cachePath =
    options.cachePath ??
    resolveUpdateCheckCachePath({ env, homeDir: options.homeDir });

  const now = options.now ?? new Date();
  const ttlMs = options.ttlMs ?? UPDATE_CHECK_TTL_MS;

  const cache = readUpdateCheckCacheSync(cachePath);

  const notice =
    cache !== null &&
    isNewerStableVersion(options.currentVersion, cache.latestVersion)
      ? formatUpdateNotice(options.currentVersion, cache.latestVersion)
      : null;

  const needsRefresh = cache === null || isCacheStale(cache, now, ttlMs);

  if (needsRefresh) {
    const spawner =
      options.spawnBackgroundRefresh ??
      createDefaultBackgroundRefreshSpawner(
        options.execPath ?? process.execPath,
        env
      );

    spawner();
  }

  return { notice, refreshed: needsRefresh };
};

export interface RefreshUpdateCheckCacheOptions extends XdgPathOptions {
  cachePath?: string;
  fetch?: FetchFn;
  releasesBaseUrl?: string;
  now?: Date;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export const refreshUpdateCheckCache = async (
  options: RefreshUpdateCheckCacheOptions = {}
): Promise<void> => {
  try {
    const latestVersion = await resolveLatestStableVersion({
      fetch: options.fetch,
      releasesBaseUrl: options.releasesBaseUrl,
      timeoutMs: options.timeoutMs ?? BACKGROUND_REFRESH_TIMEOUT_MS,
      signal: options.signal,
    });

    const cachePath =
      options.cachePath ??
      resolveUpdateCheckCachePath({
        env: options.env,
        homeDir: options.homeDir,
      });

    const now = options.now ?? new Date();

    await writeUpdateCheckCache(cachePath, {
      lastCheckedAt: now.toISOString(),
      latestVersion,
    });
  } catch {
    // Swallow all network and filesystem errors during background refresh.
  }
};
