import type { GitHubOriginRepo } from "./github-validation.ts";
import {
  createInlineTtyPrompts,
  isPromptCancellationError,
} from "./inline-tty-prompts.ts";
import {
  formatRunShowDocument,
  formatRunsTable,
  shouldUseAnsiColor,
} from "./run-presentation.ts";
import { createRunStore, RunStoreError } from "./run-store.ts";
import type { RunHeader, RunStore, RunWithSteps } from "./run-store.ts";
import {
  buildListRunsFilter,
  parseFlowFlag,
  parseRunsListFlags,
  resolveRunsEmptyStateFromStore,
  resolveRunsScope,
} from "./runs-query.ts";
import type {
  ParsedRunsListQuery,
  ResolvedRunsScope,
  RunsListFlagInput,
} from "./runs-query.ts";
import {
  createLinkedAbortController,
  defaultStderr,
  defaultStdout,
  EXIT_CANCELLED,
  EXIT_FAILURE,
  EXIT_OK,
} from "./runtime.ts";

export interface RunsPrompt {
  confirm: (
    message: string,
    options?: { default?: boolean }
  ) => Promise<boolean>;
}

export interface RunsDeleteOutputPayload {
  deletedIds: string[];
  deletedCount: number;
}

export type RunsStructuredOutput =
  | RunHeader[]
  | RunWithSteps
  | RunsDeleteOutputPayload;

export interface RunsCommandBaseOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  dbPath?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  formatExplicit?: boolean;
  output?: (data: RunsStructuredOutput) => void;
  runStore?: RunStore;
}

export interface RunsInteractiveSession {
  store: RunStore;
  scope: ResolvedRunsScope;
  query: ParsedRunsListQuery;
  initialRuns: RunHeader[];
}

export type RenderInteractiveRunsList = (
  session: RunsInteractiveSession
) => Promise<void> | void;

export interface RunsListOptions extends RunsCommandBaseOptions {
  detectOriginRepo?: (cwd: string) => Promise<GitHubOriginRepo | null>;
  renderInteractive?: RenderInteractiveRunsList;
}

export interface RunsShowOptions extends RunsCommandBaseOptions {
  stdoutIsTTY?: boolean;
}

export interface RunsDeleteFlagInput {
  yes?: boolean;
  flow?: string;
}

export type RunsDeleteTarget =
  | { mode: "ids"; ids: string[] }
  | { mode: "flow"; flowId: string };

export type ParseRunsDeleteTargetResult =
  | { ok: true; target: RunsDeleteTarget }
  | { ok: false; message: string };

export interface RunsDeleteOptions extends RunsCommandBaseOptions {
  stdinIsTTY?: boolean;
  prompt?: RunsPrompt;
  signal?: AbortSignal;
}

export interface RunsCommandResult {
  exitCode: number;
}

interface OpenedRunStore {
  store: RunStore;
  owned: boolean;
}

const openRunStore = (options: RunsCommandBaseOptions): OpenedRunStore => {
  if (options.runStore !== undefined) {
    return { store: options.runStore, owned: false };
  }

  return {
    store: createRunStore({
      dbPath: options.dbPath,
      env: options.env,
      homeDir: options.homeDir,
    }),
    owned: true,
  };
};

const withRunStore = (
  options: RunsCommandBaseOptions,
  stderr: (line: string) => void,
  action: (store: RunStore) => RunsCommandResult
): RunsCommandResult => {
  const { store, owned } = openRunStore(options);

  try {
    return action(store);
  } catch (error) {
    if (error instanceof RunStoreError) {
      stderr(error.message);

      return { exitCode: EXIT_FAILURE };
    }

    throw error;
  } finally {
    if (owned) {
      store.close();
    }
  }
};

const withRunStoreAsync = async (
  options: RunsCommandBaseOptions,
  stderr: (line: string) => void,
  action: (store: RunStore) => Promise<RunsCommandResult>
): Promise<RunsCommandResult> => {
  const { store, owned } = openRunStore(options);

  try {
    return await action(store);
  } catch (error) {
    if (error instanceof RunStoreError) {
      stderr(error.message);

      return { exitCode: EXIT_FAILURE };
    }

    throw error;
  } finally {
    if (owned) {
      store.close();
    }
  }
};

const emitStructuredOutput = (
  data: RunsStructuredOutput,
  options: RunsCommandBaseOptions
): void => {
  if (options.output !== undefined) {
    options.output(data);

    return;
  }

  const writeStdout = options.stdout ?? defaultStdout;
  writeStdout(JSON.stringify(data, null, 2));
};

const writeLines = (
  writer: (line: string) => void,
  lines: readonly string[]
): void => {
  for (const line of lines) {
    writer(line);
  }
};

const DELETE_USAGE_MESSAGE =
  "Usage: hopper runs delete <run-id...> [-y|--yes] | hopper runs delete --flow <flow-id> [-y|--yes]";

const dedupeNonEmptyRunIds = (
  positional: readonly string[]
): { ok: true; ids: string[] } | { ok: false; message: string } => {
  if (positional.length === 0) {
    return {
      ok: false,
      message: DELETE_USAGE_MESSAGE,
    };
  }

  const seen = new Set<string>();
  const ids: string[] = [];

  for (const raw of positional) {
    const trimmed = raw.trim();

    if (trimmed.length === 0) {
      return {
        ok: false,
        message: "Run ID must not be empty.",
      };
    }

    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      ids.push(trimmed);
    }
  }

  return { ok: true, ids };
};

export const parseRunsDeleteTarget = (
  positional: readonly string[],
  flags: RunsDeleteFlagInput
): ParseRunsDeleteTargetResult => {
  const hasFlow = flags.flow !== undefined;
  const hasPositional = positional.length > 0;

  if (hasFlow && hasPositional) {
    return {
      ok: false,
      message:
        "Cannot combine --flow with positional <run-id...> arguments. Pass either <run-id...> or --flow <flow-id>.",
    };
  }

  if (flags.flow !== undefined) {
    const flowResult = parseFlowFlag(flags.flow);

    if (!flowResult.ok) {
      return flowResult;
    }

    return {
      ok: true,
      target: { mode: "flow", flowId: flowResult.flowId },
    };
  }

  const parsedIds = dedupeNonEmptyRunIds(positional);

  if (!parsedIds.ok) {
    return parsedIds;
  }

  return {
    ok: true,
    target: { mode: "ids", ids: parsedIds.ids },
  };
};

const formatRunningWarningLines = (
  runningRuns: readonly RunHeader[]
): string[] => {
  if (runningRuns.length === 0) {
    return [];
  }

  const noun = runningRuns.length === 1 ? "Run is" : "Runs are";
  const ids = runningRuns.map((run) => run.id).join(", ");

  return [
    `WARNING: ${runningRuns.length} target ${noun} currently marked as "running" (${ids}).`,
    "Deleting an active Run removes its Run Store record while the Pipeline may still be executing.",
  ];
};

const formatMissingIdsMessage = (missingIds: readonly string[]): string => {
  if (missingIds.length === 1) {
    return `Run "${missingIds[0]}" was not found. No runs were deleted.`;
  }

  return `Runs not found: ${missingIds.join(", ")}. No runs were deleted.`;
};

export const executeRunsList = async (
  flags: RunsListFlagInput,
  options: RunsListOptions = {}
): Promise<RunsCommandResult> => {
  const stdout = options.stdout ?? defaultStdout;
  const stderr = options.stderr ?? defaultStderr;
  const formatExplicit = options.formatExplicit === true;

  const parsedResult = parseRunsListFlags(flags);

  if (!parsedResult.ok) {
    stderr(parsedResult.message);

    return { exitCode: EXIT_FAILURE };
  }

  const { query } = parsedResult;

  const scope = await resolveRunsScope(query.scope, {
    cwd: options.cwd,
    detectOriginRepo: options.detectOriginRepo,
  });

  return await withRunStoreAsync(options, stderr, async (store) => {
    const filter = buildListRunsFilter(scope, query);
    const runs = store.listRuns(filter);

    if (
      !formatExplicit &&
      options.renderInteractive !== undefined &&
      runs.length > 0
    ) {
      await options.renderInteractive({
        store,
        scope,
        query,
        initialRuns: runs,
      });

      return { exitCode: EXIT_OK };
    }

    if (scope.mode === "all-fallback") {
      stderr(scope.fallbackNotice);
    }

    if (formatExplicit) {
      emitStructuredOutput(runs, options);

      return { exitCode: EXIT_OK };
    }

    if (runs.length === 0) {
      const emptyState = resolveRunsEmptyStateFromStore(store, scope, query);
      writeLines(stdout, emptyState.lines);

      return { exitCode: EXIT_OK };
    }

    stdout(formatRunsTable(runs));

    return { exitCode: EXIT_OK };
  });
};

export const executeRunsShow = (
  positional: readonly string[],
  options: RunsShowOptions = {}
): RunsCommandResult => {
  const stdout = options.stdout ?? defaultStdout;
  const stderr = options.stderr ?? defaultStderr;
  const env = options.env ?? process.env;
  const stdoutIsTTY = options.stdoutIsTTY ?? process.stdout.isTTY;
  const formatExplicit = options.formatExplicit === true;

  if (positional.length !== 1) {
    stderr("Usage: hopper runs show <run-id>");

    return { exitCode: EXIT_FAILURE };
  }

  const runId = (positional[0] ?? "").trim();

  if (runId.length === 0) {
    stderr("Usage: hopper runs show <run-id>");

    return { exitCode: EXIT_FAILURE };
  }

  return withRunStore(options, stderr, (store) => {
    const run = store.getRun(runId);

    if (run === null) {
      stderr(`Run "${runId}" was not found.`);

      return { exitCode: EXIT_FAILURE };
    }

    if (formatExplicit) {
      emitStructuredOutput(run, options);

      return { exitCode: EXIT_OK };
    }

    const useColor = shouldUseAnsiColor({ stdoutIsTTY, env });
    stdout(formatRunShowDocument(run, { useColor }));

    return { exitCode: EXIT_OK };
  });
};

const confirmDeleteTargetRuns = async (
  found: readonly RunHeader[],
  runningRuns: readonly RunHeader[],
  options: {
    skipConfirmation: boolean;
    stdinIsTTY: boolean;
    formatExplicit: boolean;
    prompt?: RunsPrompt;
    signal: AbortSignal;
    stdout: (line: string) => void;
    stderr: (line: string) => void;
  }
): Promise<"proceed" | "declined" | "aborted" | "blocked"> => {
  const {
    skipConfirmation,
    stdinIsTTY,
    formatExplicit,
    prompt,
    signal,
    stdout,
    stderr,
  } = options;

  const emitCancelledNotice = (): void => {
    if (!formatExplicit) {
      stdout("Deletion cancelled.");
    }
  };

  const warningLines = formatRunningWarningLines(runningRuns);

  if (skipConfirmation) {
    writeLines(stderr, warningLines);

    return "proceed";
  }

  if (!stdinIsTTY) {
    writeLines(stderr, warningLines);
    stderr(
      "Refusing to delete runs in non-interactive mode without -y / --yes."
    );

    return "blocked";
  }

  if (signal.aborted) {
    emitCancelledNotice();

    return "aborted";
  }

  for (const run of found) {
    stderr(
      `  - ${run.id} (${run.status}, ${run.repo} #${run.issue.number}, ${run.pipelineName})`
    );
  }

  writeLines(stderr, warningLines);

  const noun = found.length === 1 ? "run" : "runs";
  const activePrompt = prompt ?? createInlineTtyPrompts({ signal });

  let confirmed: boolean;

  try {
    confirmed = await activePrompt.confirm(`Delete ${found.length} ${noun}?`, {
      default: false,
    });
  } catch (error) {
    if (
      signal.aborted ||
      (error instanceof Error && isPromptCancellationError(error))
    ) {
      emitCancelledNotice();

      return "aborted";
    }

    throw error;
  }

  if (signal.aborted) {
    emitCancelledNotice();

    return "aborted";
  }

  if (!confirmed) {
    emitCancelledNotice();

    return "declined";
  }

  return "proceed";
};

const resolveDeleteTargets = (
  store: RunStore,
  target: RunsDeleteTarget
):
  | { ok: true; found: RunHeader[]; ids: string[] }
  | { ok: false; message: string } => {
  if (target.mode === "flow") {
    const found = store.listRuns({ flowId: target.flowId });

    if (found.length === 0) {
      return {
        ok: false,
        message: `No runs found for flow "${target.flowId}".`,
      };
    }

    return {
      ok: true,
      found,
      ids: found.map((run) => run.id),
    };
  }

  const { found, missingIds } = store.getRunHeaders(target.ids);

  if (missingIds.length > 0) {
    return {
      ok: false,
      message: formatMissingIdsMessage(missingIds),
    };
  }

  return { ok: true, found, ids: target.ids };
};

export const executeRunsDelete = async (
  positional: readonly string[],
  flags: RunsDeleteFlagInput,
  options: RunsDeleteOptions = {}
): Promise<RunsCommandResult> => {
  const stdout = options.stdout ?? defaultStdout;
  const stderr = options.stderr ?? defaultStderr;
  const stdinIsTTY = options.stdinIsTTY ?? process.stdin.isTTY;
  const formatExplicit = options.formatExplicit === true;
  const skipConfirmation = flags.yes === true;

  const parsedTarget = parseRunsDeleteTarget(positional, flags);

  if (!parsedTarget.ok) {
    stderr(parsedTarget.message);

    return { exitCode: EXIT_FAILURE };
  }

  const { controller, dispose } = createLinkedAbortController(options.signal);

  try {
    return await withRunStoreAsync(options, stderr, async (store) => {
      const resolved = resolveDeleteTargets(store, parsedTarget.target);

      if (!resolved.ok) {
        stderr(resolved.message);

        return { exitCode: EXIT_FAILURE };
      }

      const { found, ids } = resolved;
      const runningRuns = found.filter((run) => run.status === "running");

      const gate = await confirmDeleteTargetRuns(found, runningRuns, {
        skipConfirmation,
        stdinIsTTY,
        formatExplicit,
        prompt: options.prompt,
        signal: controller.signal,
        stdout,
        stderr,
      });

      if (gate === "blocked") {
        return { exitCode: EXIT_FAILURE };
      }

      if (gate === "aborted") {
        return { exitCode: EXIT_CANCELLED };
      }

      if (gate === "declined") {
        return { exitCode: EXIT_OK };
      }

      const deleteResult = store.deleteRuns(ids);

      if (!deleteResult.deleted) {
        stderr(formatMissingIdsMessage(deleteResult.missingIds));

        return { exitCode: EXIT_FAILURE };
      }

      const payload: RunsDeleteOutputPayload = {
        deletedIds: ids,
        deletedCount: deleteResult.deletedCount,
      };

      if (formatExplicit) {
        emitStructuredOutput(payload, options);

        return { exitCode: EXIT_OK };
      }

      const noun = payload.deletedCount === 1 ? "run" : "runs";
      stdout(
        `Deleted ${payload.deletedCount} ${noun}: ${payload.deletedIds.join(", ")}`
      );

      return { exitCode: EXIT_OK };
    });
  } finally {
    dispose();
  }
};
