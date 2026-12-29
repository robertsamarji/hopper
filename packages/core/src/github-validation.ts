import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import { buildGitHubChildEnv, redactSensitiveTokens } from "./github-auth.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import { isAnySignalAborted, runDetachedProcess } from "./process-group.ts";
import { findGitRoot } from "./project-dotenv.ts";

const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const HOPPER_USER_AGENT = "hopper-cli";
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const DEFAULT_GH_TIMEOUT_MS = 15_000;
const DEFAULT_GH_KILL_GRACE_PERIOD_MS = 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const EXPIRATION_WARNING_WINDOW_MS = 7 * MS_PER_DAY;

const SCP_GITHUB_URL_PATTERN =
  /^git@github\.com:(?<owner>[^/\s]+)\/(?<repo>[^/\s]+?)(?:\.git)?\/?$/iu;

const GITDIR_LINE_PATTERN = /^gitdir:\s*(?<gitdir>.+)$/mu;
const SECTION_HEADER_PATTERN = /^\[(?<section>[^\]]+)\]$/u;
const URL_ENTRY_PATTERN = /^url\s*=\s*(?<url>.+)$/u;

const FALLBACK_LOGIN_PATTERN =
  /Logged in to github\.com (?:account|as)\s+(?<login>[^\s(]+)/iu;

const FALLBACK_SCOPES_PATTERN = /Token scopes:\s*(?<scopes>.+)$/imu;
const LINE_SPLIT_PATTERN = /\r?\n/u;
const EDGE_SLASHES_PATTERN = /^\/+|\/+$/gu;

const NodeErrnoSchema = z.object({
  code: z.string(),
});

const GitHubUserResponseSchema = z.object({
  login: z.string().trim().min(1),
});

const GitHubErrorResponseSchema = z.object({
  message: z.string(),
});

const GhAuthHostEntrySchema = z.looseObject({
  active: z.boolean().optional(),
  state: z.string().optional(),
  login: z.string().optional(),
  scopes: z.string().optional(),
});

const GhAuthJsonResponseSchema = z.object({
  hosts: z.record(z.string(), z.array(GhAuthHostEntrySchema)).optional(),
});

export type GitHubFetch = (
  input: string,
  init?: RequestInit
) => Promise<Response>;

export type GitHubTokenKind =
  | "classic-pat"
  | "fine-grained-pat"
  | "oauth"
  | "other";

export interface GitHubOriginRepo {
  owner: string;
  repo: string;
}

export type RepoProbeResult =
  | { status: "skipped" }
  | { status: "ok"; owner: string; repo: string }
  | { status: "warning"; owner: string; repo: string; reason: string };

export type GitHubTokenValidationResult =
  | {
      status: "valid";
      login: string;
      tokenKind: GitHubTokenKind;
      scopes: string[] | null;
      expiresAt: string | null;
      warnings: string[];
      repoProbe: RepoProbeResult;
    }
  | {
      status: "invalid";
      reason:
        | "unauthorized"
        | "missing-scopes"
        | "network"
        | "rate-limited"
        | "api-error";
      message: string;
      httpStatus: number | null;
    };

export type GhAuthSessionResult =
  | { status: "authenticated"; login: string | null; scopes: string | null }
  | { status: "unauthenticated" }
  | {
      status: "unavailable";
      reason: "missing-binary" | "error";
      message: string;
    };

export type RepoProbeTarget =
  | { mode: "auto"; cwd?: string }
  | { mode: "explicit"; repo: GitHubOriginRepo }
  | { mode: "skip" };

export interface ValidateGitHubTokenOptions {
  fetch?: GitHubFetch;
  repoProbe?: RepoProbeTarget;
  timeoutMs?: number;
  now?: Date;
}

export interface GhProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface GhProcessOptions {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}

export type GhProcessRunner = (
  args: string[],
  options: GhProcessOptions
) => Promise<GhProcessResult>;

export type GhCliStatus =
  | { status: "installed"; path: string }
  | { status: "missing"; installHint: string };

export interface DetectGhCliOptions {
  which?: (command: string) => string | null;
  platform?: NodeJS.Platform;
}

export interface CheckGhAuthSessionOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  runProcess?: GhProcessRunner;
}

export const classifyGitHubTokenKind = (token: string): GitHubTokenKind => {
  if (token.startsWith("ghp_")) {
    return "classic-pat";
  }

  if (token.startsWith("github_pat_")) {
    return "fine-grained-pat";
  }

  if (token.startsWith("gho_")) {
    return "oauth";
  }

  return "other";
};

export const parseGitHubOriginUrl = (url: string): GitHubOriginRepo | null => {
  const trimmed = url.trim();

  const scpMatch = SCP_GITHUB_URL_PATTERN.exec(trimmed);
  const scpOwner = scpMatch?.groups?.owner;
  const scpRepo = scpMatch?.groups?.repo;

  if (scpOwner !== undefined && scpRepo !== undefined) {
    return { owner: scpOwner, repo: scpRepo };
  }

  let parsed: URL;

  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const isSupportedProtocol =
    parsed.protocol === "https:" || parsed.protocol === "ssh:";

  if (!isSupportedProtocol || parsed.hostname.toLowerCase() !== "github.com") {
    return null;
  }

  const segments = parsed.pathname
    .replace(EDGE_SLASHES_PATTERN, "")
    .split("/")
    .filter((segment) => segment.length > 0);

  if (segments.length !== 2) {
    return null;
  }

  const [owner, rawRepo] = segments;

  if (owner === undefined || rawRepo === undefined) {
    return null;
  }

  const repo = rawRepo.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo;

  if (repo.length === 0) {
    return null;
  }

  return { owner, repo };
};

const extractOriginUrlFromGitConfig = (
  configContent: string
): string | null => {
  const lines = configContent.split(LINE_SPLIT_PATTERN);
  let inOriginSection = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (
      trimmed.length === 0 ||
      trimmed.startsWith("#") ||
      trimmed.startsWith(";")
    ) {
      continue;
    }

    const sectionMatch = SECTION_HEADER_PATTERN.exec(trimmed);
    const sectionName = sectionMatch?.groups?.section;

    if (sectionName !== undefined) {
      inOriginSection = sectionName.trim() === 'remote "origin"';
      continue;
    }

    if (!inOriginSection) {
      continue;
    }

    const urlMatch = URL_ENTRY_PATTERN.exec(trimmed);
    const matchedUrl = urlMatch?.groups?.url;

    if (matchedUrl !== undefined) {
      return matchedUrl.trim();
    }
  }

  return null;
};

const resolveGitDir = async (gitRoot: string): Promise<string | null> => {
  const gitMarker = path.join(gitRoot, ".git");

  try {
    const markerStats = await stat(gitMarker);

    if (markerStats.isDirectory()) {
      return gitMarker;
    }

    if (markerStats.isFile()) {
      const content = await readFile(gitMarker, "utf-8");
      const match = GITDIR_LINE_PATTERN.exec(content);
      const gitdirValue = match?.groups?.gitdir;

      if (gitdirValue !== undefined) {
        return path.resolve(gitRoot, gitdirValue.trim());
      }
    }
  } catch {
    return null;
  }

  return null;
};

const readOriginFromConfigFile = async (
  configPath: string
): Promise<GitHubOriginRepo | null> => {
  try {
    const configContent = await readFile(configPath, "utf-8");
    const originUrl = extractOriginUrlFromGitConfig(configContent);

    return originUrl === null ? null : parseGitHubOriginUrl(originUrl);
  } catch {
    return null;
  }
};

export const detectGitHubOriginRepo = async (
  cwd: string = process.cwd()
): Promise<GitHubOriginRepo | null> => {
  const gitRoot = await findGitRoot(cwd);

  if (gitRoot === null) {
    return null;
  }

  const gitDir = await resolveGitDir(gitRoot);

  if (gitDir === null) {
    return null;
  }

  const directOrigin = await readOriginFromConfigFile(
    path.join(gitDir, "config")
  );

  if (directOrigin !== null) {
    return directOrigin;
  }

  try {
    const commonDirContent = await readFile(
      path.join(gitDir, "commondir"),
      "utf-8"
    );

    const commonDirRaw = commonDirContent.trim();

    if (commonDirRaw.length > 0) {
      return await readOriginFromConfigFile(
        path.resolve(gitDir, commonDirRaw, "config")
      );
    }
  } catch {
    // Not a linked worktree; no commondir config to inspect.
  }

  return null;
};

const createGitHubHeaders = (token: string): Headers =>
  new Headers({
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
    "User-Agent": HOPPER_USER_AGENT,
  });

const readApiErrorMessage = async (
  response: Response,
  token: string
): Promise<string> => {
  try {
    const body: unknown = await response.json();
    const parsed = GitHubErrorResponseSchema.safeParse(body);

    if (parsed.success) {
      return redactSensitiveTokens(parsed.data.message, token);
    }
  } catch {
    // Ignore non-JSON error body.
  }

  return `GitHub API returned HTTP ${response.status}.`;
};

const isRateLimited403 = (response: Response, errorMessage: string): boolean =>
  response.headers.get("x-ratelimit-remaining") === "0" ||
  response.headers.has("retry-after") ||
  errorMessage.toLowerCase().includes("rate limit");

const probeSingleEndpoint = async (
  token: string,
  originRepo: GitHubOriginRepo,
  label: string,
  url: string,
  fetchImpl: GitHubFetch,
  timeoutMs: number
): Promise<RepoProbeResult | null> => {
  const { owner, repo } = originRepo;
  let response: Response;

  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: createGitHubHeaders(token),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);

    return {
      status: "warning",
      owner,
      repo,
      reason: redactSensitiveTokens(
        `Could not probe ${label} for ${owner}/${repo}: ${rawMessage}`,
        token
      ),
    };
  }

  if (!response.ok) {
    return {
      status: "warning",
      owner,
      repo,
      reason: `Probe for ${label} on ${owner}/${repo} returned HTTP ${response.status}. Verify fine-grained PAT repository access and permissions.`,
    };
  }

  return null;
};

const runFineGrainedRepoProbes = async (
  token: string,
  originRepo: GitHubOriginRepo,
  fetchImpl: GitHubFetch,
  timeoutMs: number
): Promise<RepoProbeResult> => {
  const { owner, repo } = originRepo;
  const repoBaseUrl = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  const metadataWarning = await probeSingleEndpoint(
    token,
    originRepo,
    "repository metadata",
    repoBaseUrl,
    fetchImpl,
    timeoutMs
  );

  if (metadataWarning !== null) {
    return metadataWarning;
  }

  const issuesWarning = await probeSingleEndpoint(
    token,
    originRepo,
    "repository issues",
    `${repoBaseUrl}/issues?per_page=1`,
    fetchImpl,
    timeoutMs
  );

  if (issuesWarning !== null) {
    return issuesWarning;
  }

  return { status: "ok", owner, repo };
};

const evaluateExpirationWarning = (
  expiresAt: string | null,
  now: Date
): string | null => {
  if (expiresAt === null) {
    return null;
  }

  const parsedMs = Date.parse(expiresAt);

  if (Number.isNaN(parsedMs)) {
    return null;
  }

  const remainingMs = parsedMs - now.getTime();

  if (remainingMs > EXPIRATION_WARNING_WINDOW_MS) {
    return null;
  }

  if (remainingMs <= 0) {
    return `GitHub token expired on ${expiresAt}.`;
  }

  const remainingDays = Math.max(1, Math.ceil(remainingMs / MS_PER_DAY));

  return `GitHub token expires within ${remainingDays} day(s) (${expiresAt}).`;
};

const mapFailedUserResponse = async (
  response: Response,
  token: string
): Promise<Extract<GitHubTokenValidationResult, { status: "invalid" }>> => {
  const apiMessage = await readApiErrorMessage(response, token);

  if (response.status === 401) {
    return {
      status: "invalid",
      reason: "unauthorized",
      message: apiMessage,
      httpStatus: 401,
    };
  }

  if (
    response.status === 429 ||
    (response.status === 403 && isRateLimited403(response, apiMessage))
  ) {
    return {
      status: "invalid",
      reason: "rate-limited",
      message: apiMessage,
      httpStatus: response.status,
    };
  }

  return {
    status: "invalid",
    reason: "api-error",
    message: apiMessage,
    httpStatus: response.status,
  };
};

const parseUserLogin = async (
  response: Response
): Promise<
  | { ok: true; login: string }
  | {
      ok: false;
      result: Extract<GitHubTokenValidationResult, { status: "invalid" }>;
    }
> => {
  let body: unknown;

  try {
    body = await response.json();
  } catch {
    return {
      ok: false,
      result: {
        status: "invalid",
        reason: "api-error",
        message: "GitHub API /user response was not valid JSON.",
        httpStatus: response.status,
      },
    };
  }

  const parsed = GitHubUserResponseSchema.safeParse(body);

  if (!parsed.success) {
    return {
      ok: false,
      result: {
        status: "invalid",
        reason: "api-error",
        message: "GitHub API /user response did not include a valid login.",
        httpStatus: response.status,
      },
    };
  }

  return { ok: true, login: parsed.data.login };
};

const resolveRepoProbeOrigin = async (
  target: RepoProbeTarget
): Promise<GitHubOriginRepo | null> => {
  if (target.mode === "skip") {
    return null;
  }

  if (target.mode === "explicit") {
    return target.repo;
  }

  return await detectGitHubOriginRepo(target.cwd ?? process.cwd());
};

const verifyOAuthScopes = (
  rawScopes: string,
  httpStatus: number
):
  | { ok: true; scopes: string[]; warnings: string[] }
  | {
      ok: false;
      result: Extract<GitHubTokenValidationResult, { status: "invalid" }>;
    } => {
  const scopes = rawScopes
    .split(",")
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);

  const hasRepo = scopes.includes("repo");
  const hasPublicRepo = scopes.includes("public_repo");

  if (!hasRepo && !hasPublicRepo) {
    return {
      ok: false,
      result: {
        status: "invalid",
        reason: "missing-scopes",
        message:
          "GitHub token is missing required scopes. Required: 'repo' (or 'public_repo' for public repositories only).",
        httpStatus,
      },
    };
  }

  const warnings: string[] = [];

  if (!hasRepo && hasPublicRepo) {
    warnings.push(
      "Token only has 'public_repo' scope — private repositories will fail."
    );
  }

  return { ok: true, scopes, warnings };
};

export const validateGitHubToken = async (
  token: string,
  options: ValidateGitHubTokenOptions = {}
): Promise<GitHubTokenValidationResult> => {
  const trimmedToken = token.trim();

  if (trimmedToken.length === 0) {
    return {
      status: "invalid",
      reason: "unauthorized",
      message: "GitHub token must not be empty.",
      httpStatus: null,
    };
  }

  const fetchImpl: GitHubFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const now = options.now ?? new Date();
  const tokenKind = classifyGitHubTokenKind(trimmedToken);

  let userResponse: Response;

  try {
    userResponse = await fetchImpl(`${GITHUB_API_BASE}/user`, {
      method: "GET",
      headers: createGitHubHeaders(trimmedToken),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);

    return {
      status: "invalid",
      reason: "network",
      message: redactSensitiveTokens(
        `Failed to reach GitHub API: ${rawMessage}`,
        trimmedToken
      ),
      httpStatus: null,
    };
  }

  if (!userResponse.ok) {
    return await mapFailedUserResponse(userResponse, trimmedToken);
  }

  const loginOutcome = await parseUserLogin(userResponse);

  if (!loginOutcome.ok) {
    return loginOutcome.result;
  }

  const warnings: string[] = [];
  let scopes: string[] | null = null;
  let repoProbe: RepoProbeResult = { status: "skipped" };

  if (userResponse.headers.has("x-oauth-scopes")) {
    const scopeCheck = verifyOAuthScopes(
      userResponse.headers.get("x-oauth-scopes") ?? "",
      userResponse.status
    );

    if (!scopeCheck.ok) {
      return scopeCheck.result;
    }

    ({ scopes } = scopeCheck);
    warnings.push(...scopeCheck.warnings);
  } else {
    const resolvedOrigin = await resolveRepoProbeOrigin(
      options.repoProbe ?? { mode: "auto" }
    );

    if (resolvedOrigin !== null) {
      repoProbe = await runFineGrainedRepoProbes(
        trimmedToken,
        resolvedOrigin,
        fetchImpl,
        timeoutMs
      );

      if (repoProbe.status === "warning") {
        warnings.push(repoProbe.reason);
      }
    }
  }

  const rawExpiration = userResponse.headers.get(
    "github-authentication-token-expiration"
  );

  const expiresAt =
    rawExpiration !== null && rawExpiration.trim().length > 0
      ? rawExpiration.trim()
      : null;

  const expirationWarning = evaluateExpirationWarning(expiresAt, now);

  if (expirationWarning !== null) {
    warnings.push(expirationWarning);
  }

  return {
    status: "valid",
    login: loginOutcome.login,
    tokenKind,
    scopes,
    expiresAt,
    warnings,
    repoProbe,
  };
};

const defaultGhProcessRunner: GhProcessRunner = async (
  args,
  { env, timeoutMs }
): Promise<GhProcessResult> => {
  const proc = Bun.spawn(args, {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    if (timedOut) {
      throw new Error(`Command timed out after ${timeoutMs}ms.`);
    }

    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
};

const buildGhStatusEnv = (baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const sanitized: NodeJS.ProcessEnv = { ...baseEnv };
  delete sanitized.GH_TOKEN;
  delete sanitized.GITHUB_TOKEN;
  sanitized.GH_NO_UPDATE_NOTIFIER = "1";
  sanitized.GH_PROMPT_DISABLED = "1";

  return sanitized;
};

const parseGhAuthJsonOutput = (stdout: string): GhAuthSessionResult | null => {
  let parsedJson: unknown;

  try {
    parsedJson = JSON.parse(stdout);
  } catch {
    return null;
  }

  const parsed = GhAuthJsonResponseSchema.safeParse(parsedJson);

  if (!parsed.success) {
    return null;
  }

  const githubEntries = parsed.data.hosts?.["github.com"];

  if (githubEntries === undefined) {
    return { status: "unauthenticated" };
  }

  for (const hostEntry of githubEntries) {
    if (hostEntry.active === true && hostEntry.state === "success") {
      const login =
        hostEntry.login !== undefined && hostEntry.login.trim().length > 0
          ? hostEntry.login.trim()
          : null;

      const scopes =
        hostEntry.scopes !== undefined && hostEntry.scopes.trim().length > 0
          ? hostEntry.scopes.trim()
          : null;

      return { status: "authenticated", login, scopes };
    }
  }

  return { status: "unauthenticated" };
};

const parseGhAuthTextOutput = (output: string): GhAuthSessionResult => {
  const loginMatch = FALLBACK_LOGIN_PATTERN.exec(output);
  const scopesMatch = FALLBACK_SCOPES_PATTERN.exec(output);
  const login = loginMatch?.groups?.login;
  const scopes = scopesMatch?.groups?.scopes;

  return {
    status: "authenticated",
    login: login === undefined ? null : login.trim(),
    scopes: scopes === undefined ? null : scopes.trim(),
  };
};

const formatGhSpawnError = (
  errnoCode: string | null,
  rawMessage: string
): GhAuthSessionResult => {
  if (errnoCode === "ENOENT") {
    return {
      status: "unavailable",
      reason: "missing-binary",
      message: "GitHub CLI (`gh`) is not installed or not found on PATH.",
    };
  }

  return {
    status: "unavailable",
    reason: "error",
    message: redactSensitiveTokens(
      `Failed to run \`gh auth status\`: ${rawMessage}`
    ),
  };
};

const isUnauthenticatedOutput = (stdout: string, stderr: string): boolean => {
  const combined = `${stdout}\n${stderr}`.toLowerCase();

  return (
    combined.includes("not logged into") ||
    combined.includes("not logged in") ||
    combined.includes("no oauth token")
  );
};

const runGhStatusCommand = async (
  runProcess: GhProcessRunner,
  args: string[],
  options: GhProcessOptions
): Promise<
  | { ok: true; result: GhProcessResult }
  | { ok: false; error: GhAuthSessionResult }
> => {
  try {
    const result = await runProcess(args, options);

    return { ok: true, result };
  } catch (error) {
    const errno = NodeErrnoSchema.safeParse(error);
    const rawMessage = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      error: formatGhSpawnError(
        errno.success ? errno.data.code : null,
        rawMessage
      ),
    };
  }
};

export const checkGhAuthSession = async (
  options: CheckGhAuthSessionOptions = {}
): Promise<GhAuthSessionResult> => {
  const runProcess = options.runProcess ?? defaultGhProcessRunner;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GH_TIMEOUT_MS;
  const childEnv = buildGhStatusEnv(options.env ?? process.env);

  const jsonOutcome = await runGhStatusCommand(
    runProcess,
    [
      "gh",
      "auth",
      "status",
      "--active",
      "--hostname",
      "github.com",
      "--json",
      "hosts",
    ],
    { env: childEnv, timeoutMs }
  );

  if (!jsonOutcome.ok) {
    return jsonOutcome.error;
  }

  const jsonResult = jsonOutcome.result;

  if (jsonResult.stderr.toLowerCase().includes("unknown flag: --json")) {
    const fallbackOutcome = await runGhStatusCommand(
      runProcess,
      ["gh", "auth", "status", "--active", "--hostname", "github.com"],
      { env: childEnv, timeoutMs }
    );

    if (!fallbackOutcome.ok) {
      return fallbackOutcome.error;
    }

    const fallbackResult = fallbackOutcome.result;

    if (fallbackResult.exitCode === 0) {
      return parseGhAuthTextOutput(
        `${fallbackResult.stdout}\n${fallbackResult.stderr}`
      );
    }

    if (isUnauthenticatedOutput(fallbackResult.stdout, fallbackResult.stderr)) {
      return { status: "unauthenticated" };
    }

    return {
      status: "unavailable",
      reason: "error",
      message: redactSensitiveTokens(
        `\`gh auth status\` failed (exit ${fallbackResult.exitCode}): ${fallbackResult.stderr.trim() || "unknown error"}`
      ),
    };
  }

  const parsedJson = parseGhAuthJsonOutput(jsonResult.stdout);

  if (parsedJson !== null) {
    return parsedJson;
  }

  if (
    jsonResult.exitCode !== 0 &&
    isUnauthenticatedOutput(jsonResult.stdout, jsonResult.stderr)
  ) {
    return { status: "unauthenticated" };
  }

  return {
    status: "unavailable",
    reason: "error",
    message: redactSensitiveTokens(
      `Failed to parse \`gh auth status --json\` output: ${jsonResult.stderr.trim() || "invalid JSON"}`
    ),
  };
};

const defaultGhBinaryLookup = (command: string): string | null =>
  Bun.which(command);

const getGhInstallHint = (platform: NodeJS.Platform): string => {
  if (platform === "darwin") {
    return "Install with `brew install gh` or see https://cli.github.com";
  }

  if (platform === "linux") {
    return "Install instructions: https://github.com/cli/cli/blob/trunk/docs/install_linux.md";
  }

  return "Install instructions: https://cli.github.com";
};

export interface FetchGitHubDefaultBranchOptions {
  repo: GitHubOriginRepo;
  auth: ResolvedGitHubAuth;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  fetch?: GitHubFetch;
}

const GitHubRepoDefaultBranchSchema = z.object({
  default_branch: z.string().trim().min(1),
});

export const fetchGitHubDefaultBranch = async (
  options: FetchGitHubDefaultBranchOptions
): Promise<string | null> => {
  const { repo, auth, signal } = options;

  if (isAnySignalAborted(signal)) {
    return null;
  }

  if (auth.kind === "token") {
    const fetchImpl: GitHubFetch =
      options.fetch ?? (async (input, init) => await fetch(input, init));

    const timeoutSignal = AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS);

    const requestSignal =
      signal === undefined
        ? timeoutSignal
        : AbortSignal.any([signal, timeoutSignal]);

    try {
      const response = await fetchImpl(
        `${GITHUB_API_BASE}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`,
        {
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${auth.token}`,
            "User-Agent": HOPPER_USER_AGENT,
            "X-GitHub-Api-Version": GITHUB_API_VERSION,
          },
          signal: requestSignal,
        }
      );

      if (response.ok) {
        const body: unknown = await response.json();
        const parsed = GitHubRepoDefaultBranchSchema.safeParse(body);

        if (parsed.success) {
          return parsed.data.default_branch;
        }
      }
    } catch {
      if (isAnySignalAborted(signal)) {
        return null;
      }
    }
  }

  const ghResult = await runDetachedProcess({
    command: "gh",
    args: [
      "repo",
      "view",
      `${repo.owner}/${repo.repo}`,
      "--json",
      "defaultBranchRef",
      "--jq",
      ".defaultBranchRef.name",
    ],
    cwd: process.cwd(),
    env: buildGitHubChildEnv(auth, options.env ?? process.env),
    timeoutMs: DEFAULT_GH_TIMEOUT_MS,
    timeoutGracePeriodMs: DEFAULT_GH_KILL_GRACE_PERIOD_MS,
    signal,
  });

  if (ghResult.status === "exited" && ghResult.exitCode === 0) {
    const branch = ghResult.stdout.trim();

    if (branch.length > 0) {
      return branch;
    }
  }

  return null;
};

export const detectGhCli = (options: DetectGhCliOptions = {}): GhCliStatus => {
  const which = options.which ?? defaultGhBinaryLookup;
  const platform = options.platform ?? process.platform;
  const resolved = which("gh");

  if (resolved !== null) {
    return { status: "installed", path: resolved };
  }

  return {
    status: "missing",
    installHint: getGhInstallHint(platform),
  };
};
