import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { z } from "zod";

import {
  AbortableProcessInterruptedError,
  isAnySignalAborted,
  killProcessGroup,
  runAbortableProcessOrThrow,
} from "./process-group.ts";

export const DEFAULT_AGY_TIMEOUT_MS = 15_000;
const DEFAULT_SLASH_COMMAND_SETTLE_MS = 150;
const PROBE_KILL_GRACE_MS = 250;
const ACP_PROTOCOL_VERSION = 1;
const ACP_INITIALIZE_REQUEST_ID = 1;
const ACP_SESSION_NEW_REQUEST_ID = 2;

const ACP_CLIENT_INFO = {
  name: "hopper",
  version: "1.0.0",
} as const;

const AGY_INSTALL_COMMAND =
  "curl -fsSL https://antigravity.google/cli/install.sh | bash";

const AGY_PATH_HINT = 'export PATH="$HOME/.local/bin:$PATH"';
const AGY_LOGIN_HINT = "Run `agy login` to sign in to agy.";
const AGY_UPGRADE_HINT = `agy >= 1.6.4 is required. Upgrade with: ${AGY_INSTALL_COMMAND}`;

const OUTDATED_AGY_PATTERN =
  /unknown (?:command|flag|option)|unrecognized (?:command|flag|option|argument)|unexpected argument|invalid (?:flag|option)/iu;

const LINE_SPLIT_PATTERN = /\r?\n/u;
const WHITESPACE_PATTERN = /\s/u;

export type BinaryLookup = (command: string) => string | null;

export type FileExistsCheck = (filePath: string) => Promise<boolean>;

export interface AgyProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface AgyProcessOptions {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
}

export type AgyProcessRunner = (
  args: string[],
  options: AgyProcessOptions
) => Promise<AgyProcessResult>;

export type AgyCliStatus =
  | { status: "installed"; path: string }
  | { status: "off-path"; detectedPath: string; pathHint: string }
  | { status: "missing"; installHint: string };

export type AgyAuthStatus =
  | { status: "authenticated"; detail: string }
  | { status: "unauthenticated"; detail: string }
  | { status: "outdated"; detail: string; upgradeHint: string }
  | { status: "interrupted" }
  | { status: "error"; detail: string };

export interface AgyModelCatalogEntry {
  slug: string;
  label: string;
}

export type ParseAgyModelsResult =
  | {
      ok: true;
      slugs: ReadonlySet<string>;
      models: readonly AgyModelCatalogEntry[];
    }
  | { ok: false; reason: string };

export type AgyReadinessFailure =
  | { kind: "cli-missing"; message: string; installHint: string }
  | {
      kind: "cli-off-path";
      detectedPath: string;
      message: string;
      pathHint: string;
    }
  | {
      kind: "cli-outdated";
      detail: string;
      message: string;
      upgradeHint: string;
    }
  | {
      kind: "unauthenticated";
      detail: string;
      message: string;
      loginHint: string;
    }
  | { kind: "auth-error"; detail: string; message: string }
  | { kind: "models-error"; message: string }
  | { kind: "models-parse-error"; message: string };

export type AgyReadinessFailureKind = AgyReadinessFailure["kind"];

export interface AgyModelCatalogSuccess {
  ok: true;
  models: readonly AgyModelCatalogEntry[];
  slugs: ReadonlySet<string>;
}

export interface AgyModelCatalogInterrupted {
  ok: false;
  interrupted: true;
}

export interface AgyModelCatalogFailure {
  ok: false;
  interrupted: false;
  failure: AgyReadinessFailure;
}

export type AgyModelCatalogResult =
  | AgyModelCatalogSuccess
  | AgyModelCatalogInterrupted
  | AgyModelCatalogFailure;

export interface AgySlashCommandEntry {
  name: string;
  description?: string;
}

export type AgySlashCommandDiscoveryFailure =
  | { kind: "rpc-error"; message: string }
  | { kind: "timeout"; message: string }
  | { kind: "probe-error"; message: string };

export interface AgySlashCommandDiscoverySuccess {
  ok: true;
  commands: readonly AgySlashCommandEntry[];
  names: ReadonlySet<string>;
}

export interface AgySlashCommandDiscoveryInterrupted {
  ok: false;
  interrupted: true;
}

export interface AgySlashCommandDiscoveryError {
  ok: false;
  interrupted: false;
  failure: AgySlashCommandDiscoveryFailure;
}

export type AgySlashCommandDiscoveryResult =
  | AgySlashCommandDiscoverySuccess
  | AgySlashCommandDiscoveryInterrupted
  | AgySlashCommandDiscoveryError;

export interface AgyDetectCliOptions {
  homeDir?: string;
}

export interface AgyCommandOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type AgyCheckAuthOptions = AgyCommandOptions;

export type AgyFetchModelsOptions = AgyCommandOptions;

export interface AgyDiscoverModelsOptions extends AgyCommandOptions {
  homeDir?: string;
}

export interface AgyDiscoverSlashCommandsOptions extends AgyCommandOptions {
  cwd: string;
}

export interface AgyReadinessDeps {
  which?: BinaryLookup;
  fileExists?: FileExistsCheck;
  runProcess?: AgyProcessRunner;
}

export interface AgyReadiness {
  detectCli: (options?: AgyDetectCliOptions) => Promise<AgyCliStatus>;
  checkAuth: (options?: AgyCheckAuthOptions) => Promise<AgyAuthStatus>;
  fetchModels: (
    options?: AgyFetchModelsOptions
  ) => Promise<AgyModelCatalogResult>;
  discoverModels: (
    options?: AgyDiscoverModelsOptions
  ) => Promise<AgyModelCatalogResult>;
  discoverSlashCommands: (
    options: AgyDiscoverSlashCommandsOptions
  ) => Promise<AgySlashCommandDiscoveryResult>;
}

const defaultBinaryLookup: BinaryLookup = (command) => Bun.which(command);

const defaultFileExists: FileExistsCheck = async (filePath) => {
  try {
    const fileStats = await stat(filePath);

    return fileStats.isFile();
  } catch {
    return false;
  }
};

export const defaultAgyProcessRunner: AgyProcessRunner = async (
  args,
  { env, timeoutMs, signal }
): Promise<AgyProcessResult> =>
  await runAbortableProcessOrThrow({
    args,
    env,
    timeoutMs,
    signal,
  });

export const parseAgyModelsOutput = (stdout: string): ParseAgyModelsResult => {
  const lines = stdout
    .split(LINE_SPLIT_PATTERN)
    .filter((line) => line.trim().length > 0);

  if (lines.length === 0) {
    return {
      ok: false,
      reason: "`agy models` returned empty output.",
    };
  }

  const slugs = new Set<string>();
  const models: AgyModelCatalogEntry[] = [];

  for (const line of lines) {
    const tabIndex = line.indexOf("\t");

    if (tabIndex <= 0) {
      return {
        ok: false,
        reason: `Unexpected \`agy models\` output format (expected "<slug>\\t<label>" lines): ${JSON.stringify(line)}.`,
      };
    }

    const slug = line.slice(0, tabIndex);
    const rawLabel = line.slice(tabIndex + 1).trim();

    if (slug.length === 0 || WHITESPACE_PATTERN.test(slug)) {
      return {
        ok: false,
        reason: `Unparseable \`agy models\` entry (expected "<slug>\\t<label>"): ${JSON.stringify(line)}.`,
      };
    }

    if (!slugs.has(slug)) {
      slugs.add(slug);
      models.push({
        slug,
        label: rawLabel.length > 0 ? rawLabel : slug,
      });
    }
  }

  return { ok: true, slugs, models };
};

const classifyAgyAuthProcessResult = (
  result: AgyProcessResult
): AgyAuthStatus => {
  const stdoutTrimmed = result.stdout.trim();
  const stderrTrimmed = result.stderr.trim();

  const combined = [stdoutTrimmed, stderrTrimmed]
    .filter((part) => part.length > 0)
    .join("\n");

  if (result.exitCode === 0) {
    return {
      status: "authenticated",
      detail: stdoutTrimmed.length > 0 ? stdoutTrimmed : "Signed in to agy.",
    };
  }

  if (result.exitCode === 2 || OUTDATED_AGY_PATTERN.test(combined)) {
    return {
      status: "outdated",
      detail:
        combined.length > 0
          ? combined
          : "`agy login --status` is not supported by this version of agy.",
      upgradeHint: AGY_UPGRADE_HINT,
    };
  }

  if (result.exitCode === 1) {
    return {
      status: "unauthenticated",
      detail:
        combined.length > 0
          ? combined
          : "Not signed in; run `agy login` to sign in.",
    };
  }

  return {
    status: "error",
    detail:
      combined.length > 0
        ? combined
        : `\`agy login --status\` exited with code ${result.exitCode}.`,
  };
};

const mapCliStatusFailure = (
  cliStatus: Extract<AgyCliStatus, { status: "missing" | "off-path" }>
): AgyModelCatalogFailure => {
  if (cliStatus.status === "missing") {
    return {
      ok: false,
      interrupted: false,
      failure: {
        kind: "cli-missing",
        message: "`agy` CLI is not installed or not found on PATH.",
        installHint: cliStatus.installHint,
      },
    };
  }

  return {
    ok: false,
    interrupted: false,
    failure: {
      kind: "cli-off-path",
      detectedPath: cliStatus.detectedPath,
      message: `\`agy\` CLI was found at ${cliStatus.detectedPath} but is not on PATH.`,
      pathHint: cliStatus.pathHint,
    },
  };
};

const mapAuthStatusFailure = (
  authStatus: Extract<
    AgyAuthStatus,
    { status: "outdated" | "unauthenticated" | "error" }
  >
): AgyModelCatalogFailure => {
  if (authStatus.status === "outdated") {
    return {
      ok: false,
      interrupted: false,
      failure: {
        kind: "cli-outdated",
        detail: authStatus.detail,
        message: `\`agy\` CLI is outdated: ${authStatus.detail}`,
        upgradeHint: authStatus.upgradeHint,
      },
    };
  }

  if (authStatus.status === "unauthenticated") {
    return {
      ok: false,
      interrupted: false,
      failure: {
        kind: "unauthenticated",
        detail: authStatus.detail,
        message: `\`agy\` CLI is not signed in: ${authStatus.detail}`,
        loginHint: AGY_LOGIN_HINT,
      },
    };
  }

  return {
    ok: false,
    interrupted: false,
    failure: {
      kind: "auth-error",
      detail: authStatus.detail,
      message: `Failed to verify \`agy\` authentication: ${authStatus.detail}`,
    },
  };
};

type AgyCommandExecutionResult =
  | { ok: true; result: AgyProcessResult }
  | { ok: false; interrupted: true }
  | { ok: false; interrupted: false; detail: string };

const executeAgyCommand = async (
  runProcess: AgyProcessRunner,
  args: string[],
  options: AgyCommandOptions
): Promise<AgyCommandExecutionResult> => {
  if (isAnySignalAborted(options.signal)) {
    return { ok: false, interrupted: true };
  }

  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_AGY_TIMEOUT_MS;
  let result: AgyProcessResult;

  try {
    result = await runProcess(args, {
      env,
      timeoutMs,
      signal: options.signal,
    });
  } catch (error) {
    if (
      isAnySignalAborted(options.signal) ||
      error instanceof AbortableProcessInterruptedError
    ) {
      return { ok: false, interrupted: true };
    }

    return {
      ok: false,
      interrupted: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  if (isAnySignalAborted(options.signal)) {
    return { ok: false, interrupted: true };
  }

  return { ok: true, result };
};

const JsonValueSchema = z.json();
const JsonObjectSchema = z.record(z.string(), JsonValueSchema);

type JsonObject = z.infer<typeof JsonObjectSchema>;

const AcpProbeRpcErrorSchema = z.looseObject({
  code: z.number().optional(),
  message: z.string().optional(),
});

const AcpProbeWireMessageSchema = z.looseObject({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: JsonObjectSchema.optional(),
  result: JsonObjectSchema.optional(),
  error: AcpProbeRpcErrorSchema.optional(),
});

const AcpAvailableCommandWireSchema = z.looseObject({
  name: z.string(),
  description: z.string().optional(),
});

const AcpAvailableCommandsUpdateSchema = z.looseObject({
  sessionUpdate: z.literal("available_commands_update"),
  availableCommands: z.array(AcpAvailableCommandWireSchema),
});

type AcpAvailableCommandsUpdate = z.infer<
  typeof AcpAvailableCommandsUpdateSchema
>;

const NonEmptySessionIdSchema = z.string().trim().min(1);

const parseAcpProbeLine = (
  line: string
): z.infer<typeof AcpProbeWireMessageSchema> | null => {
  const trimmed = line.trim();

  if (trimmed.length === 0) {
    return null;
  }

  let raw: unknown;

  try {
    raw = JSON.parse(trimmed);
  } catch {
    return null;
  }

  const parsed = AcpProbeWireMessageSchema.safeParse(raw);

  return parsed.success ? parsed.data : null;
};

const appendAvailableCommands = (
  update: AcpAvailableCommandsUpdate,
  commands: AgySlashCommandEntry[],
  seenNames: Set<string>
): void => {
  for (const item of update.availableCommands) {
    const name = item.name.trim();

    if (name.length === 0 || seenNames.has(name)) {
      continue;
    }

    seenNames.add(name);

    if (item.description === undefined) {
      commands.push({ name });
    } else {
      commands.push({ name, description: item.description });
    }
  }
};

const formatAcpProbeRpcError = (
  method: string,
  error: z.infer<typeof AcpProbeRpcErrorSchema>
): string => {
  const detail = error.message ?? "JSON-RPC error";

  if (error.code !== undefined) {
    return `\`agy acp\` \`${method}\` failed: ${detail} (code ${error.code}).`;
  }

  return `\`agy acp\` \`${method}\` failed: ${detail}.`;
};

type AcpProbeWireMessage = z.infer<typeof AcpProbeWireMessageSchema>;

interface SlashCommandProbeState {
  cwd: string;
  commands: AgySlashCommandEntry[];
  seenNames: Set<string>;
  sessionNewResolved: boolean;
  receivedUpdate: boolean;
  sendRequest: (id: number, method: string, params: JsonObject) => void;
  scheduleSettle: () => void;
  finish: (result: AgySlashCommandDiscoveryResult) => void;
}

const terminateProbeChild = (
  child: ReturnType<typeof spawn>,
  isChildClosed: () => boolean
): void => {
  try {
    child.stdin?.end();
  } catch {
    // Stdin already closed.
  }

  const { pid } = child;

  if (isChildClosed() || pid === undefined) {
    return;
  }

  killProcessGroup(pid, "SIGTERM");

  const killTimer = setTimeout(() => {
    if (!isChildClosed()) {
      killProcessGroup(pid, "SIGKILL");
    }
  }, PROBE_KILL_GRACE_MS);

  killTimer.unref();
};

const handleAcpProbeMessage = (
  msg: AcpProbeWireMessage,
  state: SlashCommandProbeState
): void => {
  if (msg.id === ACP_INITIALIZE_REQUEST_ID) {
    if (msg.error !== undefined) {
      state.finish({
        ok: false,
        interrupted: false,
        failure: {
          kind: "rpc-error",
          message: formatAcpProbeRpcError("initialize", msg.error),
        },
      });

      return;
    }

    state.sendRequest(ACP_SESSION_NEW_REQUEST_ID, "session/new", {
      cwd: state.cwd,
      mcpServers: [],
    });

    return;
  }

  if (msg.id === ACP_SESSION_NEW_REQUEST_ID) {
    if (msg.error !== undefined) {
      state.finish({
        ok: false,
        interrupted: false,
        failure: {
          kind: "rpc-error",
          message: formatAcpProbeRpcError("session/new", msg.error),
        },
      });

      return;
    }

    const sessionId = NonEmptySessionIdSchema.safeParse(msg.result?.sessionId);

    if (!sessionId.success) {
      state.finish({
        ok: false,
        interrupted: false,
        failure: {
          kind: "probe-error",
          message:
            "`agy acp` `session/new` did not return a valid `sessionId`.",
        },
      });

      return;
    }

    state.sessionNewResolved = true;
    state.scheduleSettle();

    return;
  }

  if (msg.method === "session/update" && msg.params !== undefined) {
    const parsedUpdate = AcpAvailableCommandsUpdateSchema.safeParse(
      msg.params.update
    );

    if (parsedUpdate.success) {
      appendAvailableCommands(
        parsedUpdate.data,
        state.commands,
        state.seenNames
      );
      state.receivedUpdate = true;
      state.scheduleSettle();
    }
  }
};

const buildProbeUnexpectedExitResult = (
  code: number | null,
  stderrChunks: readonly string[]
): AgySlashCommandDiscoveryError => {
  const stderrText = stderrChunks.join("").trim();

  const exitDetail =
    code === null ? "exited unexpectedly" : `exited with code ${code}`;

  return {
    ok: false,
    interrupted: false,
    failure: {
      kind: "probe-error",
      message:
        stderrText.length > 0
          ? `\`agy acp\` slash-command discovery probe ${exitDetail}: ${stderrText}`
          : `\`agy acp\` slash-command discovery probe ${exitDetail} before advertising available commands.`,
    },
  };
};

const runSlashCommandAcpProbe = async (
  options: AgyDiscoverSlashCommandsOptions
): Promise<AgySlashCommandDiscoveryResult> => {
  if (isAnySignalAborted(options.signal)) {
    return { ok: false, interrupted: true };
  }

  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_AGY_TIMEOUT_MS;

  const { promise, resolve } =
    Promise.withResolvers<AgySlashCommandDiscoveryResult>();

  const child = spawn("agy", ["acp"], {
    cwd: options.cwd,
    env,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stderrChunks: string[] = [];
  let stdoutBuffer = "";
  let settled = false;
  let childClosed = false;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let abortListener: (() => void) | null = null;

  const clearTimers = (): void => {
    if (timeoutTimer !== null) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }

    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  };

  const finish = (result: AgySlashCommandDiscoveryResult): void => {
    if (settled) {
      return;
    }

    settled = true;
    clearTimers();

    if (abortListener !== null) {
      options.signal?.removeEventListener("abort", abortListener);
      abortListener = null;
    }

    terminateProbeChild(child, () => childClosed);
    resolve(result);
  };

  const sendRequest = (
    id: number,
    method: string,
    params: JsonObject
  ): void => {
    if (settled || childClosed) {
      return;
    }

    const line = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;

    try {
      child.stdin.write(line);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);

      finish({
        ok: false,
        interrupted: false,
        failure: {
          kind: "probe-error",
          message: `Failed to write \`${method}\` to \`agy acp\`: ${detail}`,
        },
      });
    }
  };

  const state: SlashCommandProbeState = {
    cwd: options.cwd,
    commands: [],
    seenNames: new Set<string>(),
    sessionNewResolved: false,
    receivedUpdate: false,
    sendRequest,
    scheduleSettle: () => {
      if (settled || !state.sessionNewResolved || !state.receivedUpdate) {
        return;
      }

      if (settleTimer !== null) {
        clearTimeout(settleTimer);
      }

      settleTimer = setTimeout(() => {
        settleTimer = null;
        finish({ ok: true, commands: state.commands, names: state.seenNames });
      }, DEFAULT_SLASH_COMMAND_SETTLE_MS);
    },
    finish,
  };

  abortListener = () => {
    finish({ ok: false, interrupted: true });
  };

  options.signal?.addEventListener("abort", abortListener, { once: true });

  timeoutTimer = setTimeout(() => {
    timeoutTimer = null;
    finish({
      ok: false,
      interrupted: false,
      failure: {
        kind: "timeout",
        message: `\`agy acp\` slash-command discovery probe timed out after ${timeoutMs}ms.`,
      },
    });
  }, timeoutMs);

  child.stderr.setEncoding("utf-8");
  child.stderr.on("data", (chunk: string) => {
    stderrChunks.push(chunk);
  });

  child.stdout.setEncoding("utf-8");
  child.stdout.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    const lines = stdoutBuffer.split(LINE_SPLIT_PATTERN);
    stdoutBuffer = lines.pop() ?? "";

    for (const line of lines) {
      if (settled) {
        break;
      }

      const parsed = parseAcpProbeLine(line);

      if (parsed !== null) {
        handleAcpProbeMessage(parsed, state);
      }
    }
  });

  child.on("error", (error) => {
    childClosed = true;
    finish({
      ok: false,
      interrupted: false,
      failure: {
        kind: "probe-error",
        message: `Failed to run \`agy acp\` slash-command discovery probe: ${error.message}`,
      },
    });
  });

  child.on("close", (code) => {
    childClosed = true;

    if (settled) {
      return;
    }

    if (stdoutBuffer.trim().length > 0) {
      const parsed = parseAcpProbeLine(stdoutBuffer);
      stdoutBuffer = "";

      if (parsed !== null) {
        handleAcpProbeMessage(parsed, state);
      }
    }

    if (settled) {
      return;
    }

    if (
      state.sessionNewResolved &&
      state.receivedUpdate &&
      (code === 0 || code === null)
    ) {
      finish({ ok: true, commands: state.commands, names: state.seenNames });

      return;
    }

    finish(buildProbeUnexpectedExitResult(code, stderrChunks));
  });

  sendRequest(ACP_INITIALIZE_REQUEST_ID, "initialize", {
    protocolVersion: ACP_PROTOCOL_VERSION,
    clientCapabilities: {},
    clientInfo: ACP_CLIENT_INFO,
  });

  return await promise;
};

export const createAgyReadiness = (
  deps: AgyReadinessDeps = {}
): AgyReadiness => {
  const which = deps.which ?? defaultBinaryLookup;
  const fileExists = deps.fileExists ?? defaultFileExists;
  const runProcess = deps.runProcess ?? defaultAgyProcessRunner;

  const detectCli = async (
    options: AgyDetectCliOptions = {}
  ): Promise<AgyCliStatus> => {
    const resolved = which("agy");

    if (resolved !== null) {
      return { status: "installed", path: resolved };
    }

    const homeDir = options.homeDir ?? os.homedir();
    const localBinPath = path.join(homeDir, ".local", "bin", "agy");

    if (await fileExists(localBinPath)) {
      return {
        status: "off-path",
        detectedPath: localBinPath,
        pathHint: `Add to PATH with: ${AGY_PATH_HINT}`,
      };
    }

    return {
      status: "missing",
      installHint: `Install with: ${AGY_INSTALL_COMMAND}`,
    };
  };

  const checkAuth = async (
    options: AgyCheckAuthOptions = {}
  ): Promise<AgyAuthStatus> => {
    const execution = await executeAgyCommand(
      runProcess,
      ["agy", "login", "--status"],
      options
    );

    if (!execution.ok) {
      return execution.interrupted
        ? { status: "interrupted" }
        : {
            status: "error",
            detail: `Failed to run \`agy login --status\`: ${execution.detail}`,
          };
    }

    return classifyAgyAuthProcessResult(execution.result);
  };

  const fetchModels = async (
    options: AgyFetchModelsOptions = {}
  ): Promise<AgyModelCatalogResult> => {
    const execution = await executeAgyCommand(
      runProcess,
      ["agy", "models"],
      options
    );

    if (!execution.ok) {
      return execution.interrupted
        ? { ok: false, interrupted: true }
        : {
            ok: false,
            interrupted: false,
            failure: {
              kind: "models-error",
              message: `Failed to run \`agy models\`: ${execution.detail}`,
            },
          };
    }

    const { result } = execution;

    if (result.exitCode !== 0) {
      const detail = [result.stderr.trim(), result.stdout.trim()]
        .filter((part) => part.length > 0)
        .join("\n");

      return {
        ok: false,
        interrupted: false,
        failure: {
          kind: "models-error",
          message:
            detail.length > 0
              ? `\`agy models\` failed with exit code ${result.exitCode}: ${detail}`
              : `\`agy models\` failed with exit code ${result.exitCode}.`,
        },
      };
    }

    const parsed = parseAgyModelsOutput(result.stdout);

    if (!parsed.ok) {
      return {
        ok: false,
        interrupted: false,
        failure: {
          kind: "models-parse-error",
          message: parsed.reason,
        },
      };
    }

    return {
      ok: true,
      models: parsed.models,
      slugs: parsed.slugs,
    };
  };

  const discoverModels = async (
    options: AgyDiscoverModelsOptions = {}
  ): Promise<AgyModelCatalogResult> => {
    if (isAnySignalAborted(options.signal)) {
      return { ok: false, interrupted: true };
    }

    const cliStatus = await detectCli({ homeDir: options.homeDir });

    if (isAnySignalAborted(options.signal)) {
      return { ok: false, interrupted: true };
    }

    if (cliStatus.status !== "installed") {
      return mapCliStatusFailure(cliStatus);
    }

    const commandOptions: AgyCommandOptions = {
      env: options.env,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    };

    const authStatus = await checkAuth(commandOptions);

    if (
      authStatus.status === "interrupted" ||
      isAnySignalAborted(options.signal)
    ) {
      return { ok: false, interrupted: true };
    }

    if (authStatus.status !== "authenticated") {
      return mapAuthStatusFailure(authStatus);
    }

    return await fetchModels(commandOptions);
  };

  return {
    detectCli,
    checkAuth,
    fetchModels,
    discoverModels,
    discoverSlashCommands: runSlashCommandAcpProbe,
  };
};
