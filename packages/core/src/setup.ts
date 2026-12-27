import { lstat, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { PromptSpinnerFactory } from "@bunli/core";
import { z } from "zod";

import { createAgyReadiness } from "./agy-readiness.ts";
import type {
  AgyAuthStatus,
  AgyCliStatus,
  AgyReadiness,
  BinaryLookup,
} from "./agy-readiness.ts";
import {
  clearGitHubToken,
  CredentialsStoreError,
  readCredentialsStore,
  resolveCredentialsStorePath,
  saveGitHubToken,
} from "./credentials-store.ts";
import { redactSensitiveTokens, resolveGitHubAuth } from "./github-auth.ts";
import type { GitHubTokenSource } from "./github-auth.ts";
import {
  checkGhAuthSession,
  detectGhCli,
  validateGitHubToken,
} from "./github-validation.ts";
import type {
  GhAuthSessionResult,
  GhCliStatus,
  GhProcessRunner,
  GitHubFetch,
  GitHubTokenValidationResult,
} from "./github-validation.ts";
import { HOPPER_CONFIG_FILENAME } from "./hopper-config-schema.ts";
import { findGitRoot, readProjectDotenvToken } from "./project-dotenv.ts";
import { scaffoldStarterConfig } from "./starter-config/scaffold.ts";

const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_CANCELLED = 130;

const NodeErrnoSchema = z.object({
  code: z.string(),
});

const PAT_INLINE_HINT = [
  "Create a GitHub Personal Access Token at https://github.com/settings/tokens",
  "  - Classic PAT: select the `repo` scope",
  "  - Fine-grained PAT: Metadata: Read, Issues: Read, Pull requests: Read & write, Contents: Read & write",
].join("\n");

const SOURCE_LABELS: Record<GitHubTokenSource | "gh-cli", string> = {
  "hopper-env": "HOPPER_GH_TOKEN (shell env)",
  "project-dotenv": "HOPPER_GH_TOKEN (project .env)",
  "credentials-store": "Credentials Store",
  "gh-token-env": "GH_TOKEN (shell env)",
  "github-token-env": "GITHUB_TOKEN (shell env)",
  "gh-cli": "gh CLI session",
};

export type SetupMode =
  | { kind: "interactive"; noBrowser: boolean }
  | { kind: "status" }
  | { kind: "reset" }
  | { kind: "github-token-stdin" };

export interface SetupFlagInput {
  status?: boolean;
  reset?: boolean;
  githubTokenStdin?: boolean;
  noBrowser?: boolean;
}

export type SetupModeParseResult =
  | { ok: true; mode: SetupMode }
  | { ok: false; error: string };

export interface SetupSpinner {
  start: (text?: string) => void;
  stop: (text?: string) => void;
  succeed: (text?: string) => void;
  fail: (text?: string) => void;
  warn: (text?: string) => void;
  info: (text?: string) => void;
  update: (text: string) => void;
}

export type SetupSpinnerFactory = (text?: string) => SetupSpinner;

export interface SetupSelectOption<T = string> {
  label: string;
  value: T;
  hint?: string;
  disabled?: boolean;
}

export interface SetupPrompt {
  confirm: (
    message: string,
    options?: { default?: boolean }
  ) => Promise<boolean>;
  select: <T = string>(
    message: string,
    options: { options: SetupSelectOption<T>[]; default?: T }
  ) => Promise<T>;
  password: (message: string) => Promise<string>;
}

export type InteractiveProcessRunner = (
  args: string[],
  options: { env: NodeJS.ProcessEnv }
) => Promise<number>;

export interface SetupRunOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  credentialsFilePath?: string;
  stdinIsTTY?: boolean;
  readStdin?: () => Promise<string>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  which?: BinaryLookup;
  fetch?: GitHubFetch;
  now?: Date;
  runGhProcess?: GhProcessRunner;
  agyReadiness?: AgyReadiness;
  runInteractiveProcess?: InteractiveProcessRunner;
  findGitRoot?: (cwd: string) => Promise<string | null>;
  prompt?: SetupPrompt;
  spinner?: SetupSpinnerFactory | PromptSpinnerFactory;
  signal?: AbortSignal;
}

export interface SetupResult {
  exitCode: number;
}

interface SetupContext {
  env: NodeJS.ProcessEnv;
  cwd: string;
  homeDir: string;
  platform: NodeJS.Platform;
  credentialsFilePath: string;
  stdinIsTTY: boolean;
  readStdin: () => Promise<string>;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  which?: BinaryLookup;
  fetch?: GitHubFetch;
  now?: Date;
  runGhProcess?: GhProcessRunner;
  agyReadiness: AgyReadiness;
  runInteractiveProcess: InteractiveProcessRunner;
  findGitRoot: (cwd: string) => Promise<string | null>;
  prompt?: SetupPrompt;
  spinner: SetupSpinnerFactory;
  signal?: AbortSignal;
}

type CredentialsInspection =
  | { status: "missing"; warnings: string[] }
  | { status: "present"; token: string | null; warnings: string[] }
  | { status: "corrupted"; error: CredentialsStoreError; warnings: string[] };

type AgyProbeState =
  | { status: "missing"; installHint: string }
  | { status: "off-path"; detectedPath: string; pathHint: string }
  | { status: "installed"; path: string; auth: AgyAuthStatus };

type GhProbeState =
  | { status: "missing"; installHint: string }
  | { status: "installed"; path: string; auth: GhAuthSessionResult };

type InvalidStoredTokenChoice =
  | "replace"
  | "clear-use-gh"
  | "clear-gh-login"
  | "clear"
  | "skip";

type StarterConfigStepResult =
  | { status: "created"; configPath: string }
  | { status: "already-exists"; configPath: string }
  | { status: "skipped" }
  | { status: "skipped-not-git" }
  | { status: "skipped-agy-not-ready" }
  | { status: "failed" };

const createCancelledError = (): Error => {
  const err = new Error("Setup cancelled");
  err.name = "PromptCancelledError";

  return err;
};

const assertNotAborted = (ctx: SetupContext): void => {
  if (ctx.signal?.aborted === true) {
    throw createCancelledError();
  }
};

const defaultStdout = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const defaultStderr = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

const defaultReadStdin = async (): Promise<string> => await Bun.stdin.text();

const defaultInteractiveProcessRunner: InteractiveProcessRunner = async (
  args,
  { env }
): Promise<number> => {
  const proc = Bun.spawn(args, {
    env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });

  return await proc.exited;
};

const createFallbackSpinner =
  (
    stdout: (line: string) => void,
    stderr: (line: string) => void
  ): SetupSpinnerFactory =>
  (initialText?: string): SetupSpinner => {
    let started = false;

    return {
      start: (text) => {
        const display = text ?? initialText;

        if (!started && display !== undefined && display.length > 0) {
          stdout(display);
        }

        started = true;
      },
      stop: () => {
        // No-op for plain line output.
      },
      succeed: (text) => {
        if (text !== undefined && text.length > 0) {
          stdout(text);
        }
      },
      fail: (text) => {
        if (text !== undefined && text.length > 0) {
          stderr(text);
        }
      },
      warn: (text) => {
        if (text !== undefined && text.length > 0) {
          stderr(text);
        }
      },
      info: (text) => {
        if (text !== undefined && text.length > 0) {
          stdout(text);
        }
      },
      update: () => {
        // No-op for plain line output.
      },
    };
  };

const createSetupContext = (options: SetupRunOptions): SetupContext => {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const stdout = options.stdout ?? defaultStdout;
  const stderr = options.stderr ?? defaultStderr;

  const credentialsFilePath =
    options.credentialsFilePath ??
    resolveCredentialsStorePath({ env, homeDir });

  const providedSpinner = options.spinner;

  const spinner: SetupSpinnerFactory =
    providedSpinner === undefined
      ? createFallbackSpinner(stdout, stderr)
      : (text) => providedSpinner(text);

  return {
    env,
    cwd: options.cwd ?? process.cwd(),
    homeDir,
    platform: options.platform ?? process.platform,
    credentialsFilePath,
    stdinIsTTY: options.stdinIsTTY ?? process.stdin.isTTY,
    readStdin: options.readStdin ?? defaultReadStdin,
    stdout,
    stderr,
    which: options.which,
    fetch: options.fetch,
    now: options.now,
    runGhProcess: options.runGhProcess,
    agyReadiness: options.agyReadiness ?? createAgyReadiness(),
    runInteractiveProcess:
      options.runInteractiveProcess ?? defaultInteractiveProcessRunner,
    findGitRoot: options.findGitRoot ?? findGitRoot,
    prompt: options.prompt,
    spinner,
    signal: options.signal,
  };
};

const clearStoredGitHubToken = async (ctx: SetupContext) =>
  await clearGitHubToken({
    env: ctx.env,
    homeDir: ctx.homeDir,
    filePath: ctx.credentialsFilePath,
    onWarning: ctx.stderr,
  });

const validateToken = async (
  ctx: SetupContext,
  token: string
): Promise<GitHubTokenValidationResult> =>
  await validateGitHubToken(token, {
    fetch: ctx.fetch,
    repoProbe: { mode: "auto", cwd: ctx.cwd },
    now: ctx.now,
  });

const checkGhAuth = async (ctx: SetupContext): Promise<GhAuthSessionResult> =>
  await checkGhAuthSession({
    env: ctx.env,
    runProcess: ctx.runGhProcess,
  });

const checkAgyAuth = async (ctx: SetupContext): Promise<AgyAuthStatus> =>
  await ctx.agyReadiness.checkAuth({
    env: ctx.env,
    signal: ctx.signal,
  });

export const parseSetupMode = (flags: SetupFlagInput): SetupModeParseResult => {
  const status = flags.status === true;
  const reset = flags.reset === true;
  const githubTokenStdin = flags.githubTokenStdin === true;
  const noBrowser = flags.noBrowser === true;

  const selectedModes: string[] = [];

  if (status) {
    selectedModes.push("--status");
  }

  if (reset) {
    selectedModes.push("--reset");
  }

  if (githubTokenStdin) {
    selectedModes.push("--github-token-stdin");
  }

  if (selectedModes.length > 1) {
    return {
      ok: false,
      error: `Flags ${selectedModes.join(" and ")} are mutually exclusive. Pass only one mode flag.`,
    };
  }

  if (noBrowser && selectedModes.length > 0) {
    return {
      ok: false,
      error: `--no-browser can only be used in interactive mode (cannot combine with ${selectedModes[0]}).`,
    };
  }

  if (status) {
    return { ok: true, mode: { kind: "status" } };
  }

  if (reset) {
    return { ok: true, mode: { kind: "reset" } };
  }

  if (githubTokenStdin) {
    return { ok: true, mode: { kind: "github-token-stdin" } };
  }

  return { ok: true, mode: { kind: "interactive", noBrowser } };
};

const inspectCredentialsStore = async (
  ctx: SetupContext
): Promise<CredentialsInspection> => {
  const warnings: string[] = [];

  try {
    const store = await readCredentialsStore({
      env: ctx.env,
      homeDir: ctx.homeDir,
      filePath: ctx.credentialsFilePath,
      onWarning: (warning) => {
        warnings.push(warning);
      },
    });

    if (store === null) {
      return { status: "missing", warnings };
    }

    const token = store.github?.token.trim();

    return {
      status: "present",
      token: token !== undefined && token.length > 0 ? token : null,
      warnings,
    };
  } catch (error) {
    if (error instanceof CredentialsStoreError) {
      return { status: "corrupted", error, warnings };
    }

    throw error;
  }
};

const removeCorruptedCredentialsFile = async (
  filePath: string
): Promise<void> => {
  try {
    await unlink(filePath);
  } catch (error) {
    const errno = NodeErrnoSchema.safeParse(error);

    if (errno.success && errno.data.code === "ENOENT") {
      return;
    }

    throw error;
  }
};

const getNonEmptyEnvValue = (
  env: NodeJS.ProcessEnv,
  key: string
): string | null => {
  const value = env[key];

  if (value === undefined) {
    return null;
  }

  const trimmed = value.trim();

  return trimmed.length > 0 ? trimmed : null;
};

const detectShadowingEnvSource = async (
  ctx: SetupContext
): Promise<Exclude<GitHubTokenSource, "credentials-store"> | null> => {
  if (getNonEmptyEnvValue(ctx.env, "HOPPER_GH_TOKEN") !== null) {
    return "hopper-env";
  }

  const dotenvToken = await readProjectDotenvToken({ cwd: ctx.cwd });

  if (dotenvToken !== null) {
    return "project-dotenv";
  }

  if (getNonEmptyEnvValue(ctx.env, "GH_TOKEN") !== null) {
    return "gh-token-env";
  }

  if (getNonEmptyEnvValue(ctx.env, "GITHUB_TOKEN") !== null) {
    return "github-token-env";
  }

  return null;
};

const buildCleanGhLoginEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const childEnv: NodeJS.ProcessEnv = { ...env };
  delete childEnv.GH_TOKEN;
  delete childEnv.GITHUB_TOKEN;

  return childEnv;
};

const runResetMode = async (ctx: SetupContext): Promise<SetupResult> => {
  try {
    const result = await clearStoredGitHubToken(ctx);

    if (!result.cleared) {
      ctx.stdout("No stored GitHub token to clear.");

      return { exitCode: EXIT_OK };
    }

    if (result.deletedFile) {
      ctx.stdout(
        `Cleared stored GitHub token and removed empty Credentials Store at ${result.filePath}.`
      );
    } else {
      ctx.stdout(`Cleared stored GitHub token from ${result.filePath}.`);
    }

    return { exitCode: EXIT_OK };
  } catch (error) {
    if (error instanceof CredentialsStoreError) {
      ctx.stderr(error.message);

      return { exitCode: EXIT_FAILURE };
    }

    throw error;
  }
};

const runGitHubTokenStdinMode = async (
  ctx: SetupContext
): Promise<SetupResult> => {
  if (ctx.stdinIsTTY) {
    ctx.stderr(
      "Cannot use --github-token-stdin with an interactive TTY. Pipe a token via stdin:\n  printf '%s' \"$TOKEN\" | hopper setup --github-token-stdin"
    );

    return { exitCode: EXIT_FAILURE };
  }

  const rawStdin = await ctx.readStdin();
  const token = rawStdin.trim();

  if (token.length === 0) {
    ctx.stderr("No GitHub token provided on stdin.");

    return { exitCode: EXIT_FAILURE };
  }

  const validation = await validateToken(ctx, token);

  if (validation.status === "invalid") {
    ctx.stderr(
      `GitHub token validation failed: ${redactSensitiveTokens(validation.message, token)}`
    );

    return { exitCode: EXIT_FAILURE };
  }

  try {
    const savedPath = await saveGitHubToken(token, {
      env: ctx.env,
      homeDir: ctx.homeDir,
      filePath: ctx.credentialsFilePath,
      onWarning: ctx.stderr,
    });

    ctx.stdout(
      `Saved GitHub token for @${validation.login} (${validation.tokenKind}) to ${savedPath}.`
    );

    for (const warning of validation.warnings) {
      ctx.stderr(`Warning: ${warning}`);
    }

    return { exitCode: EXIT_OK };
  } catch (error) {
    if (error instanceof CredentialsStoreError) {
      ctx.stderr(error.message);

      return { exitCode: EXIT_FAILURE };
    }

    throw error;
  }
};

const renderStatusGhSection = (
  ctx: SetupContext,
  ghStatus: GhCliStatus
): boolean => {
  ctx.stdout("1. gh CLI");

  if (ghStatus.status === "installed") {
    ctx.stdout(`   Status: ok (${ghStatus.path})`);

    return true;
  }

  ctx.stdout("   Status: missing");
  ctx.stdout(`   Hint: ${ghStatus.installHint}`);

  return false;
};

const renderStatusAgyCliSection = (
  ctx: SetupContext,
  agyState: AgyProbeState
): boolean => {
  ctx.stdout("2. agy CLI");

  if (agyState.status === "missing") {
    ctx.stdout("   Status: missing");
    ctx.stdout(`   Hint: ${agyState.installHint}`);

    return false;
  }

  if (agyState.status === "off-path") {
    ctx.stdout(`   Status: found at ${agyState.detectedPath}, but not on PATH`);
    ctx.stdout(`   Hint: ${agyState.pathHint}`);

    return false;
  }

  if (agyState.auth.status === "outdated") {
    ctx.stdout(`   Status: outdated (${agyState.path})`);
    ctx.stdout(`   Hint: ${agyState.auth.upgradeHint}`);

    return false;
  }

  ctx.stdout(`   Status: ok (${agyState.path})`);

  return true;
};

const renderStatusGitHubTokenValidation = (
  ctx: SetupContext,
  source: GitHubTokenSource,
  token: string,
  validation: GitHubTokenValidationResult
): boolean => {
  ctx.stdout(`   Source: ${source} (${SOURCE_LABELS[source]})`);

  if (validation.status === "valid") {
    ctx.stdout(`   Status: ok (@${validation.login}, ${validation.tokenKind})`);

    for (const warning of validation.warnings) {
      ctx.stdout(`   Warning: ${warning}`);
    }

    return true;
  }

  ctx.stdout(
    `   Status: invalid (${redactSensitiveTokens(validation.message, token)})`
  );

  return false;
};

const renderStatusGitHubSection = async (
  ctx: SetupContext,
  ghStatus: GhCliStatus
): Promise<boolean> => {
  ctx.stdout("3. GitHub auth");

  const storeInspection = await inspectCredentialsStore(ctx);

  for (const warning of storeInspection.warnings) {
    ctx.stderr(warning);
  }

  let resolved: Awaited<ReturnType<typeof resolveGitHubAuth>>;

  try {
    resolved = await resolveGitHubAuth({
      env: ctx.env,
      cwd: ctx.cwd,
      homeDir: ctx.homeDir,
      credentialsFilePath: ctx.credentialsFilePath,
      onWarning: () => {
        // Warnings already surfaced via inspectCredentialsStore above.
      },
    });
  } catch (error) {
    if (error instanceof CredentialsStoreError) {
      ctx.stdout(`   Status: error (${error.message})`);

      return false;
    }

    throw error;
  }

  let githubReady = false;

  if (resolved.kind === "token") {
    const validation = await validateToken(ctx, resolved.token);

    githubReady = renderStatusGitHubTokenValidation(
      ctx,
      resolved.source,
      resolved.token,
      validation
    );

    if (
      (resolved.source === "hopper-env" ||
        resolved.source === "project-dotenv") &&
      storeInspection.status === "present" &&
      storeInspection.token !== null
    ) {
      ctx.stdout(
        `   Note: ${SOURCE_LABELS[resolved.source]} currently shadows the token stored in Credentials Store.`
      );
    }
  } else if (ghStatus.status === "installed") {
    const ghAuth = await checkGhAuth(ctx);

    ctx.stdout("   Source: gh-cli");

    if (ghAuth.status === "authenticated") {
      const loginDisplay =
        ghAuth.login === null ? "authenticated" : `@${ghAuth.login}`;

      ctx.stdout(`   Status: ok (${loginDisplay})`);
      githubReady = true;
    } else if (ghAuth.status === "unauthenticated") {
      ctx.stdout(
        "   Status: not authenticated (run `hopper setup` or `gh auth login`)."
      );
    } else {
      ctx.stdout(`   Status: error (${ghAuth.message})`);
    }
  } else {
    ctx.stdout("   Source: gh-cli");
    ctx.stdout(
      "   Status: not configured (`gh` is missing; run `hopper setup` to store a GitHub PAT)."
    );
  }

  if (storeInspection.status === "corrupted") {
    ctx.stdout(`   Credentials Store error: ${storeInspection.error.message}`);
  }

  return githubReady;
};

const renderStatusAgyAuthSection = (
  ctx: SetupContext,
  agyState: AgyProbeState
): boolean => {
  ctx.stdout("4. Antigravity auth");

  if (agyState.status !== "installed") {
    ctx.stdout("   Status: unavailable (`agy` CLI is not available on PATH).");

    return false;
  }

  if (agyState.auth.status === "authenticated") {
    ctx.stdout(`   Status: ok (${agyState.auth.detail})`);

    return true;
  }

  if (agyState.auth.status === "outdated") {
    ctx.stdout(`   Status: outdated (${agyState.auth.upgradeHint})`);

    return false;
  }

  if (agyState.auth.status === "unauthenticated") {
    ctx.stdout("   Status: not signed in (run `hopper setup` or `agy login`).");

    return false;
  }

  if (agyState.auth.status === "interrupted") {
    ctx.stdout("   Status: interrupted");

    return false;
  }

  ctx.stdout(`   Status: error (${agyState.auth.detail})`);

  return false;
};

const probeAgyState = async (
  ctx: SetupContext,
  agyStatus: AgyCliStatus
): Promise<AgyProbeState> => {
  if (agyStatus.status !== "installed") {
    return agyStatus;
  }

  const auth = await checkAgyAuth(ctx);

  return { status: "installed", path: agyStatus.path, auth };
};

const runStatusMode = async (ctx: SetupContext): Promise<SetupResult> => {
  const ghStatus = detectGhCli({
    which: ctx.which,
    platform: ctx.platform,
  });

  const agyStatus = await ctx.agyReadiness.detectCli({
    homeDir: ctx.homeDir,
  });

  const agyState = await probeAgyState(ctx, agyStatus);

  const ghReady = renderStatusGhSection(ctx, ghStatus);
  const agyReady = renderStatusAgyCliSection(ctx, agyState);
  const githubReady = await renderStatusGitHubSection(ctx, ghStatus);
  const agyAuthReady = renderStatusAgyAuthSection(ctx, agyState);

  const allReady = ghReady && agyReady && githubReady && agyAuthReady;

  return { exitCode: allReady ? EXIT_OK : EXIT_FAILURE };
};

const runPatAttempt = async (
  ctx: SetupContext,
  prompt: SetupPrompt
): Promise<boolean> => {
  const token = await prompt.password("GitHub Personal Access Token:");
  const spin = ctx.spinner("Validating GitHub token...");
  spin.start();

  const validation = await validateToken(ctx, token);
  assertNotAborted(ctx);

  if (validation.status === "valid") {
    spin.succeed(
      `Authenticated as @${validation.login} (${validation.tokenKind}).`
    );

    await saveGitHubToken(token, {
      env: ctx.env,
      homeDir: ctx.homeDir,
      filePath: ctx.credentialsFilePath,
      onWarning: ctx.stderr,
    });

    for (const warning of validation.warnings) {
      ctx.stderr(`Warning: ${warning}`);
    }

    return true;
  }

  spin.fail(
    `Token validation failed: ${redactSensitiveTokens(validation.message, token)}`
  );

  const nextAction = await prompt.select("How would you like to proceed?", {
    default: "retry",
    options: [
      { label: "Try another token", value: "retry" },
      { label: "Skip GitHub setup for now", value: "skip" },
    ],
  });

  if (nextAction === "skip") {
    return false;
  }

  return await runPatAttempt(ctx, prompt);
};

const runPatEntryLoop = async (
  ctx: SetupContext,
  prompt: SetupPrompt
): Promise<boolean> => {
  ctx.stdout(PAT_INLINE_HINT);

  return await runPatAttempt(ctx, prompt);
};

const runDelegatedGhAuthLogin = async (ctx: SetupContext): Promise<boolean> => {
  const exitCode = await ctx.runInteractiveProcess(
    ["gh", "auth", "login", "--hostname", "github.com"],
    { env: buildCleanGhLoginEnv(ctx.env) }
  );

  if (exitCode === EXIT_CANCELLED) {
    throw createCancelledError();
  }

  assertNotAborted(ctx);

  if (exitCode !== 0) {
    ctx.stderr(`\`gh auth login\` exited with code ${exitCode}.`);

    return false;
  }

  const recheck = await checkGhAuth(ctx);

  if (recheck.status === "authenticated") {
    const loginDisplay =
      recheck.login === null ? "github.com" : `@${recheck.login}`;

    ctx.stdout(`GitHub CLI authenticated (${loginDisplay}).`);

    return true;
  }

  ctx.stderr("GitHub CLI authentication could not be confirmed.");

  return false;
};

const getActiveGhLogin = (ghState: GhProbeState): string | null => {
  if (
    ghState.status === "installed" &&
    ghState.auth.status === "authenticated"
  ) {
    return ghState.auth.login ?? "github.com";
  }

  return null;
};

const handleValidStoredToken = async (
  ctx: SetupContext,
  prompt: SetupPrompt,
  validation: Extract<GitHubTokenValidationResult, { status: "valid" }>,
  ghState: GhProbeState
): Promise<boolean> => {
  const ghActiveLogin = getActiveGhLogin(ghState);

  for (const warning of validation.warnings) {
    ctx.stderr(`Warning: ${warning}`);
  }

  const clearLabel =
    ghActiveLogin === null
      ? "Clear stored token"
      : `Switch to gh auth (@${ghActiveLogin}) and clear stored token`;

  const choice = await prompt.select<"keep" | "replace" | "clear">(
    "GitHub authentication:",
    {
      default: "keep",
      options: [
        {
          label: `Keep current stored token (@${validation.login})`,
          value: "keep",
        },
        { label: "Replace with a new GitHub PAT", value: "replace" },
        { label: clearLabel, value: "clear" },
      ],
    }
  );

  if (choice === "keep") {
    return true;
  }

  if (choice === "replace") {
    return await runPatEntryLoop(ctx, prompt);
  }

  await clearStoredGitHubToken(ctx);
  ctx.stdout("Cleared stored GitHub token.");

  return ghActiveLogin !== null;
};

const handleInvalidStoredToken = async (
  ctx: SetupContext,
  prompt: SetupPrompt,
  ghState: GhProbeState
): Promise<boolean> => {
  const ghActiveLogin = getActiveGhLogin(ghState);

  const invalidOptions: SetupSelectOption<InvalidStoredTokenChoice>[] = [
    { label: "Replace with a new GitHub PAT", value: "replace" },
  ];

  if (ghActiveLogin !== null) {
    invalidOptions.push({
      label: `Switch to gh auth (@${ghActiveLogin}) and clear stored token`,
      value: "clear-use-gh",
    });
  } else if (ghState.status === "installed") {
    invalidOptions.push({
      label: "Clear stored token and run gh auth login",
      value: "clear-gh-login",
    });
  } else {
    invalidOptions.push({
      label: "Clear stored token",
      value: "clear",
    });
  }

  invalidOptions.push({ label: "Skip for now", value: "skip" });

  const choice = await prompt.select<InvalidStoredTokenChoice>(
    "GitHub authentication:",
    {
      default: "replace",
      options: invalidOptions,
    }
  );

  if (choice === "replace") {
    return await runPatEntryLoop(ctx, prompt);
  }

  if (choice === "skip") {
    return false;
  }

  await clearStoredGitHubToken(ctx);

  if (choice === "clear-use-gh") {
    return true;
  }

  if (choice === "clear-gh-login") {
    return await runDelegatedGhAuthLogin(ctx);
  }

  return false;
};

const handleStoredTokenFlow = async (
  ctx: SetupContext,
  prompt: SetupPrompt,
  storedToken: string,
  ghState: GhProbeState
): Promise<boolean> => {
  const spin = ctx.spinner("Validating stored GitHub token...");
  spin.start();
  const validation = await validateToken(ctx, storedToken);
  assertNotAborted(ctx);

  if (validation.status === "valid") {
    spin.succeed(
      `Stored GitHub token is valid (@${validation.login}, ${validation.tokenKind}).`
    );

    return await handleValidStoredToken(ctx, prompt, validation, ghState);
  }

  spin.fail(
    `Stored GitHub token is invalid: ${redactSensitiveTokens(validation.message, storedToken)}`
  );

  return await handleInvalidStoredToken(ctx, prompt, ghState);
};

const handleNoStoredTokenFlow = async (
  ctx: SetupContext,
  prompt: SetupPrompt,
  ghState: GhProbeState
): Promise<boolean> => {
  const ghActiveLogin = getActiveGhLogin(ghState);

  if (ghActiveLogin !== null) {
    const choice = await prompt.select<"use-gh" | "pat">(
      "GitHub authentication:",
      {
        default: "use-gh",
        options: [
          {
            label: `Use existing gh CLI session (@${ghActiveLogin})`,
            value: "use-gh",
          },
          {
            label: "Store a GitHub PAT in Hopper's Credentials Store",
            value: "pat",
          },
        ],
      }
    );

    if (choice === "use-gh") {
      return true;
    }

    return await runPatEntryLoop(ctx, prompt);
  }

  if (ghState.status === "installed") {
    const choice = await prompt.select<"pat" | "gh-login" | "skip">(
      "GitHub authentication:",
      {
        default: "pat",
        options: [
          {
            label: "Enter a GitHub PAT (save to Credentials Store)",
            value: "pat",
          },
          { label: "Run gh auth login now", value: "gh-login" },
          { label: "Skip for now", value: "skip" },
        ],
      }
    );

    if (choice === "pat") {
      return await runPatEntryLoop(ctx, prompt);
    }

    if (choice === "gh-login") {
      return await runDelegatedGhAuthLogin(ctx);
    }

    return false;
  }

  const choice = await prompt.select<"pat" | "skip">("GitHub authentication:", {
    default: "pat",
    options: [
      {
        label: "Enter a GitHub PAT (save to Credentials Store)",
        value: "pat",
      },
      { label: "Skip for now", value: "skip" },
    ],
  });

  if (choice === "pat") {
    return await runPatEntryLoop(ctx, prompt);
  }

  return false;
};

const runInteractiveGitHubStep = async (
  ctx: SetupContext,
  prompt: SetupPrompt,
  ghStatus: GhCliStatus
): Promise<{ aborted: boolean; ready: boolean }> => {
  ctx.stdout("\nStep 2: GitHub authentication");

  const storeInspection = await inspectCredentialsStore(ctx);

  for (const warning of storeInspection.warnings) {
    ctx.stderr(warning);
  }

  let storedToken: string | null =
    storeInspection.status === "present" ? storeInspection.token : null;

  if (storeInspection.status === "corrupted") {
    ctx.stderr(storeInspection.error.message);

    const shouldReset = await prompt.confirm(
      "Reset corrupted credentials file and continue?",
      { default: false }
    );

    if (!shouldReset) {
      return { aborted: true, ready: false };
    }

    await removeCorruptedCredentialsFile(ctx.credentialsFilePath);
    storedToken = null;
  }

  const shadowingSource = await detectShadowingEnvSource(ctx);

  if (shadowingSource !== null) {
    const shadowedTarget =
      shadowingSource === "hopper-env" || shadowingSource === "project-dotenv"
        ? "Hopper's Credentials Store and `gh auth`"
        : "`gh auth`";

    ctx.stdout(
      `Notice: ${SOURCE_LABELS[shadowingSource]} is set in this shell/repo and currently shadows ${shadowedTarget}.`
    );
  }

  const ghState: GhProbeState =
    ghStatus.status === "installed"
      ? {
          status: "installed",
          path: ghStatus.path,
          auth: await checkGhAuth(ctx),
        }
      : ghStatus;

  const ready =
    storedToken === null
      ? await handleNoStoredTokenFlow(ctx, prompt, ghState)
      : await handleStoredTokenFlow(ctx, prompt, storedToken, ghState);

  return { aborted: false, ready };
};

const runInteractiveAgyStep = async (
  ctx: SetupContext,
  prompt: SetupPrompt,
  agyStatus: AgyCliStatus,
  noBrowser: boolean
): Promise<{ agyCliReady: boolean; agyAuthReady: boolean }> => {
  ctx.stdout("\nStep 3: Antigravity (agy) authentication");

  if (agyStatus.status !== "installed") {
    ctx.stdout(
      "Skipping Antigravity authentication because `agy` is not available on PATH."
    );

    return { agyCliReady: false, agyAuthReady: false };
  }

  const preflight = await checkAgyAuth(ctx);
  assertNotAborted(ctx);

  if (preflight.status === "interrupted") {
    throw createCancelledError();
  }

  if (preflight.status === "authenticated") {
    ctx.stdout(
      `${preflight.detail} (run \`agy login\` directly to switch accounts).`
    );

    return { agyCliReady: true, agyAuthReady: true };
  }

  if (preflight.status === "outdated") {
    ctx.stderr(preflight.upgradeHint);

    return { agyCliReady: false, agyAuthReady: false };
  }

  if (preflight.status === "error") {
    ctx.stderr(preflight.detail);

    return { agyCliReady: true, agyAuthReady: false };
  }

  const shouldLogin = await prompt.confirm(
    "Antigravity is not signed in. Launch `agy login` now?",
    { default: true }
  );

  if (!shouldLogin) {
    return { agyCliReady: true, agyAuthReady: false };
  }

  const loginArgs = noBrowser
    ? ["agy", "login", "--no-browser"]
    : ["agy", "login"];

  const exitCode = await ctx.runInteractiveProcess(loginArgs, { env: ctx.env });

  if (exitCode === EXIT_CANCELLED) {
    throw createCancelledError();
  }

  assertNotAborted(ctx);

  if (exitCode !== 0) {
    ctx.stderr(`\`${loginArgs.join(" ")}\` exited with code ${exitCode}.`);

    return { agyCliReady: true, agyAuthReady: false };
  }

  const recheck = await checkAgyAuth(ctx);
  assertNotAborted(ctx);

  if (recheck.status === "interrupted") {
    throw createCancelledError();
  }

  if (recheck.status === "authenticated") {
    ctx.stdout(recheck.detail);

    return { agyCliReady: true, agyAuthReady: true };
  }

  ctx.stderr("Antigravity authentication could not be confirmed.");

  return { agyCliReady: true, agyAuthReady: false };
};

const STARTER_CONFIG_SIMPLE_STATUS_LABELS: Record<
  Exclude<StarterConfigStepResult["status"], "created" | "already-exists">,
  string
> = {
  skipped: "skipped",
  "skipped-not-git": "skipped (not in a git repo)",
  "skipped-agy-not-ready": "skipped (agy not ready)",
  failed: "failed",
};

const formatStarterConfigSummaryStatus = (
  result: StarterConfigStepResult
): string => {
  if (result.status === "created") {
    return `created (${result.configPath})`;
  }

  if (result.status === "already-exists") {
    return `already exists (${result.configPath})`;
  }

  return STARTER_CONFIG_SIMPLE_STATUS_LABELS[result.status];
};

const hopperConfigExists = async (configPath: string): Promise<boolean> => {
  try {
    await lstat(configPath);

    return true;
  } catch {
    return false;
  }
};

const runInteractiveStarterConfigStep = async (
  ctx: SetupContext,
  prompt: SetupPrompt,
  agyStep: { agyCliReady: boolean; agyAuthReady: boolean }
): Promise<StarterConfigStepResult> => {
  ctx.stdout("\nStep 4: Starter Config");

  const gitRoot = await ctx.findGitRoot(ctx.cwd);
  assertNotAborted(ctx);

  if (gitRoot === null) {
    ctx.stdout(
      "Skipping Starter Config: not inside a git repository. Run `hopper init` inside a project repository to scaffold one."
    );

    return { status: "skipped-not-git" };
  }

  const configPath = path.join(gitRoot, HOPPER_CONFIG_FILENAME);
  const exists = await hopperConfigExists(configPath);
  assertNotAborted(ctx);

  if (exists) {
    ctx.stdout(
      `Hopper Config already exists at ${configPath}. Run \`hopper init --force\` to overwrite.`
    );

    return { status: "already-exists", configPath };
  }

  if (!agyStep.agyCliReady || !agyStep.agyAuthReady) {
    ctx.stdout(
      "Skipping Starter Config because `agy` is not ready. Run `hopper init` once `agy` is installed and signed in."
    );

    return { status: "skipped-agy-not-ready" };
  }

  const shouldScaffold = await prompt.confirm(
    "Scaffold the Bun + TypeScript Starter Config into this repository? (recommended)",
    { default: true }
  );

  assertNotAborted(ctx);

  if (!shouldScaffold) {
    return { status: "skipped" };
  }

  const scaffoldResult = await scaffoldStarterConfig({
    cwd: ctx.cwd,
    dryRun: false,
    force: false,
    interactive: true,
    agyReadiness: ctx.agyReadiness,
    agyCheckMode: "models-only",
    env: ctx.env,
    homeDir: ctx.homeDir,
    signal: ctx.signal,
    prompt,
    stdout: ctx.stdout,
    stderr: ctx.stderr,
    resolveConfigLocation: async () =>
      await Promise.resolve({
        projectRoot: gitRoot,
        configPath,
        source: "git-root" as const,
      }),
  });

  if (scaffoldResult.ok) {
    return { status: "created", configPath: scaffoldResult.configPath };
  }

  if (scaffoldResult.cancelled) {
    throw createCancelledError();
  }

  return { status: "failed" };
};

const renderInteractiveSummary = (
  ctx: SetupContext,
  summary: {
    ghReady: boolean;
    agyCliReady: boolean;
    githubReady: boolean;
    agyAuthReady: boolean;
    starterConfigStep: StarterConfigStepResult;
  }
): number => {
  ctx.stdout("\nSetup summary:");
  ctx.stdout(`  gh CLI: ${summary.ghReady ? "ready" : "missing"}`);
  ctx.stdout(`  agy CLI: ${summary.agyCliReady ? "ready" : "not ready"}`);
  ctx.stdout(`  GitHub auth: ${summary.githubReady ? "ready" : "not ready"}`);
  ctx.stdout(
    `  Antigravity auth: ${summary.agyAuthReady ? "ready" : "not ready"}`
  );
  ctx.stdout(
    `  Starter Config: ${formatStarterConfigSummaryStatus(summary.starterConfigStep)}`
  );

  const allReady =
    summary.ghReady &&
    summary.agyCliReady &&
    summary.githubReady &&
    summary.agyAuthReady &&
    summary.starterConfigStep.status !== "failed";

  return allReady ? EXIT_OK : EXIT_FAILURE;
};

const runInteractiveMode = async (
  ctx: SetupContext,
  noBrowser: boolean
): Promise<SetupResult> => {
  if (!ctx.stdinIsTTY) {
    ctx.stderr(
      "Interactive `hopper setup` requires a TTY. Run in an interactive terminal, use `hopper setup --status` to inspect readiness, or set `HOPPER_GH_TOKEN` (or use `hopper setup --github-token-stdin`) in CI."
    );

    return { exitCode: EXIT_FAILURE };
  }

  const { prompt } = ctx;

  if (prompt === undefined) {
    throw new Error("Interactive setup requires a prompt implementation.");
  }

  try {
    ctx.stdout("Step 1: Checking external CLIs (`gh` and `agy`)");

    const ghStatus = detectGhCli({
      which: ctx.which,
      platform: ctx.platform,
    });

    const agyStatus = await ctx.agyReadiness.detectCli({
      homeDir: ctx.homeDir,
    });

    const ghReady = ghStatus.status === "installed";

    if (ghStatus.status === "installed") {
      ctx.stdout(`  gh: ok (${ghStatus.path})`);
    } else {
      ctx.stdout(`  gh: missing — ${ghStatus.installHint}`);
    }

    if (agyStatus.status === "installed") {
      ctx.stdout(`  agy: ok (${agyStatus.path})`);
    } else if (agyStatus.status === "off-path") {
      ctx.stdout(
        `  agy: found at ${agyStatus.detectedPath} (not on PATH) — ${agyStatus.pathHint}`
      );
    } else {
      ctx.stdout(`  agy: missing — ${agyStatus.installHint}`);
    }

    const githubStep = await runInteractiveGitHubStep(ctx, prompt, ghStatus);

    if (githubStep.aborted) {
      return { exitCode: EXIT_FAILURE };
    }

    const agyStep = await runInteractiveAgyStep(
      ctx,
      prompt,
      agyStatus,
      noBrowser
    );

    const starterConfigStep = await runInteractiveStarterConfigStep(
      ctx,
      prompt,
      agyStep
    );

    return {
      exitCode: renderInteractiveSummary(ctx, {
        ghReady,
        agyCliReady: agyStep.agyCliReady,
        githubReady: githubStep.ready,
        agyAuthReady: agyStep.agyAuthReady,
        starterConfigStep,
      }),
    };
  } catch (error) {
    const cancelledByPrompt =
      error instanceof Error && error.name === "PromptCancelledError";

    if (cancelledByPrompt || ctx.signal?.aborted === true) {
      ctx.stdout("Setup cancelled.");

      return { exitCode: EXIT_CANCELLED };
    }

    throw error;
  }
};

export const runSetup = async (
  mode: SetupMode,
  options: SetupRunOptions = {}
): Promise<SetupResult> => {
  const ctx = createSetupContext(options);

  if (mode.kind === "reset") {
    return await runResetMode(ctx);
  }

  if (mode.kind === "github-token-stdin") {
    return await runGitHubTokenStdinMode(ctx);
  }

  if (mode.kind === "status") {
    return await runStatusMode(ctx);
  }

  return await runInteractiveMode(ctx, mode.noBrowser);
};

export const executeSetup = async (
  flags: SetupFlagInput,
  options: SetupRunOptions = {}
): Promise<SetupResult> => {
  const parsed = parseSetupMode(flags);

  if (!parsed.ok) {
    const stderr = options.stderr ?? defaultStderr;
    stderr(parsed.error);

    return { exitCode: EXIT_FAILURE };
  }

  return await runSetup(parsed.mode, options);
};
