import crypto from "node:crypto";
import { realpathSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  createLinkedAbortController,
  defaultStderr,
  defaultStdout,
  EXIT_CANCELLED,
  EXIT_FAILURE,
  EXIT_OK,
  getErrnoCodeFromError,
  HOPPER_RELEASES_BASE_URL,
  isStandaloneBinary,
  PERMISSION_ERROR_CODES,
  resolveUpdateCheckCachePath,
} from "./runtime.ts";
import type { XdgPathOptions } from "./runtime.ts";
import {
  isNewerStableVersion,
  isStableSemver,
  isValidSemver,
  normalizeVersion,
  readUpdateCheckCacheSync,
  resolveLatestStableVersion,
  writeUpdateCheckCache,
} from "./update-check.ts";
import type { FetchFn } from "./update-check.ts";

const EXECUTABLE_MODE = 0o755;

const CHECKSUM_LINE_PATTERN =
  /^(?<hash>[a-fA-F0-9]{64})\s+\*?(?<filename>.+)$/u;

const LINE_SPLIT_PATTERN = /\r?\n/u;
const TRAILING_SLASHES_PATTERN = /\/+$/u;

export type UpgradeMode =
  | { kind: "check" }
  | { kind: "latest"; force: boolean }
  | { kind: "pin"; targetVersion: string; force: boolean };

export interface UpgradeFlagInput {
  to?: string;
  check?: boolean;
  force?: boolean;
}

export type UpgradeModeParseResult =
  | { ok: true; mode: UpgradeMode }
  | { ok: false; error: string };

export interface UpgradeRunOptions extends XdgPathOptions {
  currentVersion: string;
  isStandalone?: boolean;
  execPath?: string;
  realpath?: (filePath: string) => string;
  platform?: NodeJS.Platform;
  arch?: string;
  cachePath?: string;
  releasesBaseUrl?: string;
  now?: Date;
  fetch?: FetchFn;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  signal?: AbortSignal;
}

export interface UpgradeResult {
  exitCode: number;
}

interface UpgradeExecutionContext {
  currentVersion: string;
  fetchFn: FetchFn;
  releasesBaseUrl: string;
  cachePath: string;
  now: Date;
  platform: NodeJS.Platform;
  arch: string;
  execPath: string;
  resolveRealpath: (filePath: string) => string;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  signal: AbortSignal;
}

interface TempCleanupState {
  stagingDir: string | null;
  tempBinaryPath: string | null;
  targetDirForError: string | null;
}

const createAbortError = (): Error => {
  const err = new Error("Upgrade cancelled");
  err.name = "AbortError";

  return err;
};

export const parseUpgradeMode = (
  flags: UpgradeFlagInput
): UpgradeModeParseResult => {
  const check = flags.check === true;
  const force = flags.force === true;
  const hasTo = flags.to !== undefined;

  if (check && (hasTo || force)) {
    return {
      ok: false,
      error: "Cannot combine --check with --to or --force.",
    };
  }

  if (check) {
    return { ok: true, mode: { kind: "check" } };
  }

  if (flags.to !== undefined) {
    const normalized = normalizeVersion(flags.to);

    if (normalized.length === 0 || !isValidSemver(normalized)) {
      return {
        ok: false,
        error: `Invalid version "${flags.to}". Expected semver like 0.2.0 or v0.2.0.`,
      };
    }

    return {
      ok: true,
      mode: { kind: "pin", targetVersion: normalized, force },
    };
  }

  return { ok: true, mode: { kind: "latest", force } };
};

export const resolveArchiveFilename = (
  platform: NodeJS.Platform,
  arch: string
): string | null => {
  if (platform === "darwin" && arch === "arm64") {
    return "hopper-darwin-arm64.tar.gz";
  }

  if (platform === "darwin" && arch === "x64") {
    return "hopper-darwin-x64.tar.gz";
  }

  if (platform === "linux" && arch === "x64") {
    return "hopper-linux-x64.tar.gz";
  }

  if (platform === "linux" && arch === "arm64") {
    return "hopper-linux-arm64.tar.gz";
  }

  return null;
};

export const parseChecksumForAsset = (
  checksumsText: string,
  assetName: string
): string | null => {
  for (const rawLine of checksumsText.split(LINE_SPLIT_PATTERN)) {
    const line = rawLine.trim();

    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }

    const match = CHECKSUM_LINE_PATTERN.exec(line);
    const hash = match?.groups?.hash;
    const filename = match?.groups?.filename;

    if (
      hash !== undefined &&
      filename !== undefined &&
      (filename === assetName || path.basename(filename) === assetName)
    ) {
      return hash.toLowerCase();
    }
  }

  return null;
};

const assertNotAborted = (signal: AbortSignal): void => {
  if (signal.aborted) {
    throw createAbortError();
  }
};

const fetchAssetResponse = async (
  fetchFn: FetchFn,
  url: string,
  signal: AbortSignal
): Promise<Response> => {
  assertNotAborted(signal);
  const response = await fetchFn(url, { signal });

  if (!response.ok) {
    throw new Error(`Failed to download ${url} (HTTP ${response.status}).`);
  }

  return response;
};

const extractHopperBinary = async (
  archiveBytes: Uint8Array,
  stagingDir: string,
  signal: AbortSignal
): Promise<Uint8Array> => {
  assertNotAborted(signal);
  const archivePath = path.join(stagingDir, "archive.tar.gz");
  const extractDir = path.join(stagingDir, "extracted");

  await writeFile(archivePath, archiveBytes);
  await mkdir(extractDir, { recursive: true });

  const proc = Bun.spawn(["tar", "-xzf", archivePath, "-C", extractDir], {
    stdout: "ignore",
    stderr: "pipe",
  });

  const onAbort = (): void => {
    proc.kill();
  };

  signal.addEventListener("abort", onAbort, { once: true });

  try {
    const exitCode = await proc.exited;
    assertNotAborted(signal);

    if (exitCode !== 0) {
      const stderrText = await new Response(proc.stderr).text();
      throw new Error(
        `Failed to extract archive (tar exited ${exitCode}): ${stderrText.trim()}`
      );
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
  }

  const extractedPath = path.join(extractDir, "hopper");

  return new Uint8Array(await readFile(extractedPath));
};

const refreshCacheBestEffort = async (
  cachePath: string,
  latestVersion: string,
  now: Date
): Promise<void> => {
  try {
    await writeUpdateCheckCache(cachePath, {
      lastCheckedAt: now.toISOString(),
      latestVersion,
    });
  } catch {
    // Cache refresh is best-effort; never fail an otherwise successful command.
  }
};

const updateCacheAfterInstall = async (
  mode: Extract<UpgradeMode, { kind: "latest" | "pin" }>,
  cachePath: string,
  targetVersion: string,
  now: Date
): Promise<void> => {
  if (mode.kind === "latest") {
    await refreshCacheBestEffort(cachePath, targetVersion, now);

    return;
  }

  if (!isStableSemver(targetVersion)) {
    return;
  }

  const existing = readUpdateCheckCacheSync(cachePath);

  if (
    existing === null ||
    isNewerStableVersion(existing.latestVersion, targetVersion)
  ) {
    await refreshCacheBestEffort(cachePath, targetVersion, now);
  }
};

const runCheckMode = async (
  ctx: UpgradeExecutionContext
): Promise<UpgradeResult> => {
  assertNotAborted(ctx.signal);

  const latestVersion = await resolveLatestStableVersion({
    fetch: ctx.fetchFn,
    releasesBaseUrl: ctx.releasesBaseUrl,
    signal: ctx.signal,
  });

  await refreshCacheBestEffort(ctx.cachePath, latestVersion, ctx.now);

  if (isNewerStableVersion(ctx.currentVersion, latestVersion)) {
    ctx.stdout(
      `Current version: ${ctx.currentVersion}\nLatest version:  ${latestVersion}\nUpdate available. Run \`hopper upgrade\` to install ${latestVersion}.`
    );
  } else {
    ctx.stdout(
      `Current version: ${ctx.currentVersion}\nLatest version:  ${latestVersion}\nHopper is up to date.`
    );
  }

  return { exitCode: EXIT_OK };
};

const shouldSkipInstall = (
  mode: Extract<UpgradeMode, { kind: "latest" | "pin" }>,
  currentVersion: string,
  targetVersion: string
): boolean => {
  if (mode.force) {
    return false;
  }

  if (mode.kind === "latest") {
    return !isNewerStableVersion(currentVersion, targetVersion);
  }

  return targetVersion === currentVersion;
};

const runInstallMode = async (
  mode: Extract<UpgradeMode, { kind: "latest" | "pin" }>,
  ctx: UpgradeExecutionContext,
  cleanup: TempCleanupState
): Promise<UpgradeResult> => {
  const archiveFilename = resolveArchiveFilename(ctx.platform, ctx.arch);

  if (archiveFilename === null) {
    ctx.stderr(
      `Unsupported platform/architecture: ${ctx.platform}/${ctx.arch}. Supported targets: darwin-arm64, darwin-x64, linux-x64, linux-arm64.`
    );

    return { exitCode: EXIT_FAILURE };
  }

  const targetVersion =
    mode.kind === "latest"
      ? await resolveLatestStableVersion({
          fetch: ctx.fetchFn,
          releasesBaseUrl: ctx.releasesBaseUrl,
          signal: ctx.signal,
        })
      : mode.targetVersion;

  if (shouldSkipInstall(mode, ctx.currentVersion, targetVersion)) {
    if (mode.kind === "latest") {
      await refreshCacheBestEffort(ctx.cachePath, targetVersion, ctx.now);
    }

    ctx.stdout(
      `Hopper is already up to date (current: ${ctx.currentVersion}, target: ${targetVersion}).`
    );

    return { exitCode: EXIT_OK };
  }

  const resolvedExecPath = ctx.resolveRealpath(ctx.execPath);
  const targetDir = path.dirname(resolvedExecPath);
  cleanup.targetDirForError = targetDir;

  const tag = `v${targetVersion}`;
  const checksumsUrl = `${ctx.releasesBaseUrl}/download/${tag}/checksums.txt`;
  const archiveUrl = `${ctx.releasesBaseUrl}/download/${tag}/${archiveFilename}`;

  const [checksumsResponse, archiveResponse] = await Promise.all([
    fetchAssetResponse(ctx.fetchFn, checksumsUrl, ctx.signal),
    fetchAssetResponse(ctx.fetchFn, archiveUrl, ctx.signal),
  ]);

  const [checksumsText, archiveBuffer] = await Promise.all([
    checksumsResponse.text(),
    archiveResponse.arrayBuffer(),
  ]);

  const archiveBytes = new Uint8Array(archiveBuffer);

  assertNotAborted(ctx.signal);

  const expectedSha256 = parseChecksumForAsset(checksumsText, archiveFilename);

  if (expectedSha256 === null) {
    ctx.stderr(
      `Checksum verification failed: ${archiveFilename} not found in checksums.txt for ${tag}.`
    );

    return { exitCode: EXIT_FAILURE };
  }

  const actualSha256 = crypto
    .createHash("sha256")
    .update(archiveBytes)
    .digest("hex");

  if (actualSha256 !== expectedSha256) {
    ctx.stderr(
      `Checksum mismatch for ${archiveFilename} (${tag}): expected ${expectedSha256}, got ${actualSha256}. Aborting upgrade.`
    );

    return { exitCode: EXIT_FAILURE };
  }

  cleanup.stagingDir = await mkdtemp(path.join(os.tmpdir(), "hopper-upgrade-"));

  const binaryBytes = await extractHopperBinary(
    archiveBytes,
    cleanup.stagingDir,
    ctx.signal
  );

  assertNotAborted(ctx.signal);

  cleanup.tempBinaryPath = path.join(
    targetDir,
    `.hopper-upgrade.${process.pid}.${crypto.randomUUID()}.tmp`
  );

  await writeFile(cleanup.tempBinaryPath, binaryBytes);
  await chmod(cleanup.tempBinaryPath, EXECUTABLE_MODE);
  await rename(cleanup.tempBinaryPath, resolvedExecPath);
  cleanup.tempBinaryPath = null;

  await updateCacheAfterInstall(mode, ctx.cachePath, targetVersion, ctx.now);
  ctx.stdout(`Upgraded Hopper: ${ctx.currentVersion} → ${targetVersion}.`);

  return { exitCode: EXIT_OK };
};

const handleUpgradeError = (
  error: Error,
  signal: AbortSignal,
  cleanup: TempCleanupState,
  stderr: (line: string) => void
): UpgradeResult => {
  if (signal.aborted || error.name === "AbortError") {
    stderr("Upgrade cancelled.");

    return { exitCode: EXIT_CANCELLED };
  }

  const errnoCode = getErrnoCodeFromError(error);

  if (errnoCode !== null && PERMISSION_ERROR_CODES.has(errnoCode)) {
    const location = cleanup.targetDirForError ?? "the binary directory";
    stderr(
      `Permission denied writing to ${location}. Check directory permissions or reinstall Hopper into a user-writable directory.`
    );

    return { exitCode: EXIT_FAILURE };
  }

  stderr(`Upgrade failed: ${error.message}`);

  return { exitCode: EXIT_FAILURE };
};

const cleanupUpgradeTemps = async (
  cleanup: TempCleanupState
): Promise<void> => {
  if (cleanup.tempBinaryPath !== null) {
    await unlink(cleanup.tempBinaryPath).catch(() => {
      // Ignore cleanup failure.
    });
  }

  if (cleanup.stagingDir !== null) {
    await rm(cleanup.stagingDir, { recursive: true, force: true }).catch(() => {
      // Ignore cleanup failure.
    });
  }
};

export const runUpgrade = async (
  mode: UpgradeMode,
  options: UpgradeRunOptions
): Promise<UpgradeResult> => {
  const stdout = options.stdout ?? defaultStdout;
  const stderr = options.stderr ?? defaultStderr;
  const standalone = options.isStandalone ?? isStandaloneBinary();

  if (!standalone) {
    stderr(
      "Cannot run `hopper upgrade` from a development install. Pull the latest changes and rebuild in the Hopper repo instead."
    );

    return { exitCode: EXIT_FAILURE };
  }

  const env = options.env ?? process.env;
  const { controller, dispose } = createLinkedAbortController(options.signal);

  const cleanup: TempCleanupState = {
    stagingDir: null,
    tempBinaryPath: null,
    targetDirForError: null,
  };

  const ctx: UpgradeExecutionContext = {
    currentVersion: normalizeVersion(options.currentVersion),
    fetchFn: options.fetch ?? fetch,
    releasesBaseUrl: (
      options.releasesBaseUrl ?? HOPPER_RELEASES_BASE_URL
    ).replace(TRAILING_SLASHES_PATTERN, ""),
    cachePath:
      options.cachePath ??
      resolveUpdateCheckCachePath({ env, homeDir: options.homeDir }),
    now: options.now ?? new Date(),
    platform: options.platform ?? process.platform,
    arch: options.arch ?? process.arch,
    execPath: options.execPath ?? process.execPath,
    resolveRealpath: options.realpath ?? realpathSync,
    stdout,
    stderr,
    signal: controller.signal,
  };

  try {
    assertNotAborted(controller.signal);

    if (mode.kind === "check") {
      return await runCheckMode(ctx);
    }

    return await runInstallMode(mode, ctx, cleanup);
  } catch (error) {
    const normalizedError =
      error instanceof Error ? error : new Error(String(error));

    return handleUpgradeError(
      normalizedError,
      controller.signal,
      cleanup,
      stderr
    );
  } finally {
    dispose();
    await cleanupUpgradeTemps(cleanup);
  }
};

export const executeUpgrade = async (
  flags: UpgradeFlagInput,
  options: UpgradeRunOptions
): Promise<UpgradeResult> => {
  const parsed = parseUpgradeMode(flags);

  if (!parsed.ok) {
    const stderr = options.stderr ?? defaultStderr;
    stderr(parsed.error);

    return { exitCode: EXIT_FAILURE };
  }

  return await runUpgrade(parsed.mode, options);
};
