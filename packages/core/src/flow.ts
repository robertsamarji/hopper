import {
  buildFlowQueue,
  diffFlowQueues,
  evaluateFlowFilter,
  formatFlowFilterDriftReasons,
} from "./flow-filter.ts";
import type { FlowQueueSnapshot, OpenRepositoryIssue } from "./flow-filter.ts";
import {
  formatFlowConfirmationPreview,
  formatFlowDriftSkipLine,
  formatFlowDryRunReport,
  formatFlowEmptyQueueMessage,
  formatFlowFetchFailureLine,
  formatFlowFinalSummary,
  formatFlowRefreshDiffNotice,
  formatFlowStartHeader,
} from "./flow-progress.ts";
import type {
  FlowFinalStatus,
  FlowResumeDisplayContext,
  FlowResumeQueueItemPreview,
  FlowStopReason,
  FlowSummaryEntry,
} from "./flow-progress.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import { isSystemicGitHubFetchFailure } from "./github-issues.ts";
import { runPromptFilesystemPreflight } from "./hopper-config-preflight.ts";
import {
  formatHopperConfigValidationReport,
  loadHopperConfig,
} from "./hopper-config.ts";
import type { HopperConfigLocation } from "./hopper-config.ts";
import { createRunHost } from "./run-host.ts";
import type { RunHost } from "./run-host.ts";
import {
  createRunExecutionSession,
  createRunSignalScope,
  resolveWorkspaceExecutionMode,
  runAgyReadinessCheck,
  runInteractiveConfirmationGate,
  runProjectPreflight,
  validateWorkspaceFlagCombination,
  withTtySpinner,
} from "./run-orchestration.ts";
import type {
  ExecuteIssueResumeInput,
  ExecuteIssueRunResult,
  ProjectPreflightSuccess,
  ResolvedWorkspaceExecution,
  RunExecutionSession,
  RunSignalScope,
  WorkspaceFlagInput,
} from "./run-orchestration.ts";
import type { RunProgressMode } from "./run-progress-view.ts";
import { resolveIssueResumePlan } from "./run-resume.ts";
import type { ResolvedIssueResumePlan } from "./run-resume.ts";
import { RunStoreError } from "./run-store.ts";
import type { RunHeader, RunStore, RunWorkspaceMode } from "./run-store.ts";
import { EXIT_FAILURE, EXIT_OK } from "./runtime.ts";

const POSITIVE_INT_STRING_PATTERN = /^[1-9]\d*$/u;

export interface FlowFlagInput extends WorkspaceFlagInput {
  pipeline?: string;
  dryRun?: boolean;
  limit?: string;
  yes?: boolean;
  continueOnError?: boolean;
  resume?: boolean;
  flow?: string;
  run?: string;
  fromStep?: string;
}

export interface FlowCommandResult {
  exitCode: number;
}

export type ParseFlowLimitResult =
  | { ok: true; limit: number | null }
  | { ok: false; error: string };

interface ValidatedFlowInputsBase {
  pipeline?: string;
  limit: number | null;
  dryRun: boolean;
  yes: boolean;
  continueOnError: boolean;
  inPlace: boolean;
  keepWorktree: boolean;
}

type ValidatedFlowResumeInputs = ValidatedFlowInputsBase & {
  mode: "resume";
  flow?: string;
  run?: string;
  fromStep?: string;
};

type ValidatedFlowInputs =
  | (ValidatedFlowInputsBase & { mode: "new" })
  | ValidatedFlowResumeInputs;

interface OpenedRunStore {
  store: RunStore;
  owned: boolean;
}

interface FlowResumeQueueItem {
  issueNumber: number;
  issueTitle: string;
  resumeInput: ExecuteIssueResumeInput;
  preview: FlowResumeQueueItemPreview;
}

interface FlowResumeContext {
  flowId: string;
  succeededIssueNumbers: ReadonlySet<number>;
  queue: readonly FlowResumeQueueItem[];
  openedRunStore: OpenedRunStore;
}

interface FlowPreflightSuccess {
  ok: true;
  preflight: ProjectPreflightSuccess;
  workspace: ResolvedWorkspaceExecution;
  resume?: FlowResumeContext;
}

type FlowPreflightResult = FlowPreflightSuccess | { ok: false };

type InitialDiscoveryResult =
  | { ok: true; auth: ResolvedGitHubAuth; queue: FlowQueueSnapshot }
  | { ok: false; exitCode: number };

interface FlowLoopState {
  resumeQueue: FlowResumeQueueItem[];
  currentQueue: OpenRepositoryIssue[];
  attemptedIssues: Set<number>;
  executedCount: number;
  succeededCount: number;
  failedCount: number;
  interruptedCount: number;
  skippedCount: number;
  fetchFailedCount: number;
  entries: FlowSummaryEntry[];
  stopReason: FlowStopReason | null;
  abortedByError: boolean;
  interrupted: boolean;
}

interface FlowLoopContext {
  preflight: ProjectPreflightSuccess;
  inputs: ValidatedFlowInputs;
  auth: ResolvedGitHubAuth;
  host: RunHost;
  signals: RunSignalScope;
  session: RunExecutionSession;
  repoDisplayName: string;
}

type CandidateStepOutcome = "continue-queue" | "refresh" | "stop";

const writeLines = (
  writer: (line: string) => void,
  lines: readonly string[]
): void => {
  for (const line of lines) {
    writer(line);
  }
};

export const parseFlowLimitFlag = (
  raw: string | undefined
): ParseFlowLimitResult => {
  if (raw === undefined) {
    return { ok: true, limit: null };
  }

  const trimmed = raw.trim();

  if (!POSITIVE_INT_STRING_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error: `Invalid --limit value "${raw}". Expected a positive integer (>= 1).`,
    };
  }

  const parsed = Math.trunc(Number(trimmed));

  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return {
      ok: false,
      error: `Invalid --limit value "${raw}". Expected a positive integer (>= 1).`,
    };
  }

  return { ok: true, limit: parsed };
};

const validateFlowResumeFlags = (
  flags: FlowFlagInput
): { ok: true } | { ok: false; error: string } => {
  if (flags.flow !== undefined && flags.resume !== true) {
    return { ok: false, error: "Option --flow requires --resume." };
  }

  if (flags.flow !== undefined && flags.flow.trim().length === 0) {
    return { ok: false, error: "Option --flow requires a non-empty Flow ID." };
  }

  if (flags.run !== undefined && flags.resume !== true) {
    return { ok: false, error: "Option --run requires --resume." };
  }

  if (flags.run !== undefined && flags.run.trim().length === 0) {
    return { ok: false, error: "Option --run requires a non-empty Run ID." };
  }

  if (flags.fromStep !== undefined && flags.resume !== true) {
    return { ok: false, error: "Option --from-step requires --resume." };
  }

  if (flags.fromStep !== undefined && flags.fromStep.trim().length === 0) {
    return {
      ok: false,
      error: "Option --from-step requires a non-empty Step name.",
    };
  }

  return { ok: true };
};

const validateFlowInputs = (
  positional: readonly string[],
  flags: FlowFlagInput,
  stderr: (line: string) => void
): ValidatedFlowInputs | null => {
  if (positional.length > 0) {
    stderr(
      `Unexpected positional argument "${positional[0]}". Usage: hopper flow [options]`
    );

    return null;
  }

  const resumeFlagCheck = validateFlowResumeFlags(flags);

  if (!resumeFlagCheck.ok) {
    stderr(resumeFlagCheck.error);

    return null;
  }

  const limitResult = parseFlowLimitFlag(flags.limit);

  if (!limitResult.ok) {
    stderr(limitResult.error);

    return null;
  }

  const workspaceFlagCheck = validateWorkspaceFlagCombination(flags);

  if (!workspaceFlagCheck.ok) {
    stderr(workspaceFlagCheck.error);

    return null;
  }

  const base: ValidatedFlowInputsBase = {
    pipeline: flags.pipeline,
    limit: limitResult.limit,
    dryRun: flags.dryRun === true,
    yes: flags.yes === true,
    continueOnError: flags.continueOnError === true,
    inPlace: flags.inPlace === true,
    keepWorktree: flags.keepWorktree === true,
  };

  if (flags.resume !== true) {
    return { ...base, mode: "new" };
  }

  return {
    ...base,
    mode: "resume",
    flow: flags.flow?.trim(),
    run: flags.run?.trim(),
    fromStep: flags.fromStep?.trim(),
  };
};

const formatUnavailableRunStoreError = (error: RunStoreError): string =>
  `Cannot resume Flow because the Run Store is unavailable (${error.reason}): ${error.message}`;

const openRequiredRunStore = (
  host: RunHost
): ({ ok: true } & OpenedRunStore) | { ok: false; error: string } => {
  if (host.store.kind === "borrowed") {
    return { ok: true, store: host.store.store, owned: false };
  }

  try {
    const store = host.store.open({
      env: host.env,
      homeDir: host.homeDir,
      now: host.clock.now,
    });

    return { ok: true, store, owned: true };
  } catch (error) {
    if (error instanceof RunStoreError) {
      return {
        ok: false,
        error: formatUnavailableRunStoreError(error),
      };
    }

    throw error;
  }
};

const buildExecuteIssueResumeInput = (
  plan: ResolvedIssueResumePlan
): ExecuteIssueResumeInput => ({
  resumedFromRunId: plan.targetRun.id,
  resumedFromStep: plan.startStepName,
  isExplicitFromStep: plan.isExplicitFromStep,
  lineage: plan.lineage,
  worktreeAttachment:
    plan.workspace.mode === "worktree"
      ? {
          worktreePath: plan.workspace.worktreePath,
          baseBranch: plan.workspace.baseBranch,
          allowFreshProvisionIfMissing:
            plan.workspace.allowFreshProvisionIfMissing,
        }
      : undefined,
});

const resolveFlowWorkspaceForResume = (params: {
  flowId: string;
  flowRuns: readonly RunHeader[];
  resolvedPlans: readonly ResolvedIssueResumePlan[];
  configWorkspace: ProjectPreflightSuccess["config"]["workspace"];
  inputs: ValidatedFlowInputs;
}):
  | { ok: true; workspace: ResolvedWorkspaceExecution }
  | { ok: false; error: string } => {
  const { flowId, flowRuns, resolvedPlans, configWorkspace, inputs } = params;

  let effectiveMode: RunWorkspaceMode | null =
    resolvedPlans[0]?.workspace.mode ??
    flowRuns.findLast((run) => run.workspaceMode !== null)?.workspaceMode ??
    null;

  effectiveMode ??= configWorkspace.mode;

  if (inputs.inPlace && effectiveMode === "worktree") {
    return {
      ok: false,
      error: `Cannot pass --in-place when resuming worktree Flow ${flowId}.`,
    };
  }

  if (inputs.keepWorktree && effectiveMode === "in-place") {
    return {
      ok: false,
      error: `Cannot use --keep-worktree when resuming in-place Flow ${flowId}.`,
    };
  }

  if (effectiveMode === "in-place") {
    return { ok: true, workspace: { mode: "in-place" } };
  }

  if (configWorkspace.mode !== "worktree") {
    return {
      ok: false,
      error: `Cannot resume worktree Flow ${flowId}: hopper.json workspace mode is currently "in-place".`,
    };
  }

  return {
    ok: true,
    workspace: {
      mode: "worktree",
      config: configWorkspace,
      keepWorktree: inputs.keepWorktree,
    },
  };
};

type LoadTargetFlowRunsResult =
  | { ok: true; flowId: string; flowRuns: readonly RunHeader[] }
  | { ok: false; error: string };

const loadTargetFlowRuns = (params: {
  store: RunStore;
  originRepoFullName: string;
  explicitFlowId?: string;
}): LoadTargetFlowRunsResult => {
  const { store, originRepoFullName, explicitFlowId } = params;
  const originRepoKey = originRepoFullName.toLowerCase();

  let targetFlowId: string;
  let flowRuns: RunHeader[];

  try {
    if (explicitFlowId === undefined) {
      const latestFlowId = store.findLatestIncompleteFlowId(originRepoFullName);

      if (latestFlowId === null) {
        return {
          ok: false,
          error: `No incomplete Flow found for ${originRepoFullName}.`,
        };
      }

      targetFlowId = latestFlowId;
    } else {
      targetFlowId = explicitFlowId;
    }

    flowRuns = store.listRunsForFlow(targetFlowId);
  } catch (error) {
    if (error instanceof RunStoreError) {
      return { ok: false, error: formatUnavailableRunStoreError(error) };
    }

    throw error;
  }

  if (flowRuns.length === 0) {
    return {
      ok: false,
      error: `Flow ${JSON.stringify(targetFlowId)} was not found in the Run Store.`,
    };
  }

  const foreignRun = flowRuns.find((run) => run.repoKey !== originRepoKey);

  if (foreignRun !== undefined) {
    return {
      ok: false,
      error: `Flow ${targetFlowId} belongs to ${foreignRun.repo}, which does not match this repository's GitHub origin (${originRepoFullName}).`,
    };
  }

  return { ok: true, flowId: targetFlowId, flowRuns };
};

interface SelectedFlowResumeRuns {
  succeededIssueNumbers: Set<number>;
  queuedRuns: RunHeader[];
  fromStepTargetRunId: string | null;
}

const selectFlowResumeRuns = (params: {
  store: RunStore;
  targetFlowId: string;
  flowRuns: readonly RunHeader[];
  originRepoFullName: string;
  inputs: ValidatedFlowResumeInputs;
}):
  | { ok: true; selection: SelectedFlowResumeRuns }
  | { ok: false; error: string } => {
  const { store, targetFlowId, flowRuns, originRepoFullName, inputs } = params;
  const originRepoKey = originRepoFullName.toLowerCase();

  const latestRunByIssue = new Map<number, RunHeader>();

  for (const run of flowRuns) {
    latestRunByIssue.set(run.issue.number, run);
  }

  const succeededIssueNumbers = new Set<number>();
  const unresolvedRuns: RunHeader[] = [];

  for (const [issueNumber, latestRun] of latestRunByIssue.entries()) {
    if (latestRun.status === "succeeded") {
      succeededIssueNumbers.add(issueNumber);
    } else if (
      latestRun.status === "failed" ||
      latestRun.status === "interrupted"
    ) {
      unresolvedRuns.push(latestRun);
    }
  }

  const queuedRuns: RunHeader[] = [...unresolvedRuns];
  let fromStepTargetRunId: string | null = null;

  if (inputs.run !== undefined) {
    let explicitRun: RunHeader | null;

    try {
      explicitRun = store.getRun(inputs.run);
    } catch (error) {
      if (error instanceof RunStoreError) {
        return { ok: false, error: formatUnavailableRunStoreError(error) };
      }

      throw error;
    }

    if (explicitRun === null) {
      return {
        ok: false,
        error: `Run ${JSON.stringify(inputs.run)} was not found in the Run Store.`,
      };
    }

    if (explicitRun.repoKey !== originRepoKey) {
      return {
        ok: false,
        error: `Run ${explicitRun.id} belongs to ${explicitRun.repo}, which does not match this repository's GitHub origin (${originRepoFullName}).`,
      };
    }

    if (explicitRun.flowId !== targetFlowId) {
      return {
        ok: false,
        error: `Run ${explicitRun.id} does not belong to Flow ${targetFlowId}.`,
      };
    }

    fromStepTargetRunId = explicitRun.id;
    succeededIssueNumbers.delete(explicitRun.issue.number);

    const existingIndex = queuedRuns.findIndex(
      (candidate) => candidate.issue.number === explicitRun.issue.number
    );

    if (existingIndex === -1) {
      queuedRuns.push(explicitRun);
    } else {
      queuedRuns[existingIndex] = explicitRun;
    }
  } else if (inputs.fromStep !== undefined) {
    if (unresolvedRuns.length === 0) {
      return {
        ok: false,
        error: `Flow ${targetFlowId} has no unresolved failed or interrupted Runs to apply --from-step ${JSON.stringify(inputs.fromStep)} to. Pass --run <run-id> to target a specific Run.`,
      };
    }

    if (unresolvedRuns.length > 1) {
      const choices = unresolvedRuns
        .map((run) => `${run.id} (#${run.issue.number})`)
        .join(", ");

      return {
        ok: false,
        error: `Flow ${targetFlowId} has ${unresolvedRuns.length} unresolved Runs (${choices}). Pass --run <run-id> with --from-step ${JSON.stringify(inputs.fromStep)} to disambiguate which Run to replay.`,
      };
    }

    fromStepTargetRunId = unresolvedRuns[0]?.id ?? null;
  }

  return {
    ok: true,
    selection: { succeededIssueNumbers, queuedRuns, fromStepTargetRunId },
  };
};

const buildFlowResumeQueue = (params: {
  store: RunStore;
  selection: SelectedFlowResumeRuns;
  config: ProjectPreflightSuccess["config"];
  originRepo: ProjectPreflightSuccess["originRepo"];
  inputs: ValidatedFlowResumeInputs;
  host: RunHost;
}):
  | {
      ok: true;
      resolvedPlans: ResolvedIssueResumePlan[];
      resumeQueue: FlowResumeQueueItem[];
    }
  | { ok: false; error: string } => {
  const { store, selection, config, originRepo, inputs, host } = params;
  const resolvedPlans: ResolvedIssueResumePlan[] = [];
  const resumeQueue: FlowResumeQueueItem[] = [];

  for (const queuedRun of selection.queuedRuns) {
    let lineage: ReturnType<RunStore["getRunLineage"]>;

    try {
      lineage = store.getRunLineage(queuedRun.id);
    } catch (error) {
      if (error instanceof RunStoreError) {
        return { ok: false, error: formatUnavailableRunStoreError(error) };
      }

      throw error;
    }

    const isTargetForFromStep =
      inputs.fromStep !== undefined &&
      queuedRun.id === selection.fromStepTargetRunId;

    const planResult = resolveIssueResumePlan({
      lineage,
      config,
      originRepo,
      flags: {
        pipeline: inputs.pipeline,
        fromStep: isTargetForFromStep ? inputs.fromStep : undefined,
        inPlace: inputs.inPlace,
        keepWorktree: inputs.keepWorktree,
      },
      env: host.env,
      homeDir: host.homeDir,
    });

    if (!planResult.ok) {
      return { ok: false, error: planResult.error };
    }

    const { plan } = planResult;
    resolvedPlans.push(plan);
    resumeQueue.push({
      issueNumber: plan.targetRun.issue.number,
      issueTitle: plan.targetRun.issue.title,
      resumeInput: buildExecuteIssueResumeInput(plan),
      preview: {
        issueNumber: plan.targetRun.issue.number,
        issueTitle: plan.targetRun.issue.title,
        priorRunId: plan.targetRun.id,
        startStepName: plan.startStepName,
      },
    });
  }

  return { ok: true, resolvedPlans, resumeQueue };
};

const runFlowResumePreflight = async (
  inputs: ValidatedFlowResumeInputs,
  host: RunHost
): Promise<FlowPreflightResult> => {
  const loadedConfig = await loadHopperConfig({ cwd: host.cwd });

  if (!loadedConfig.ok) {
    host.tty.stderr(formatHopperConfigValidationReport(loadedConfig));

    return { ok: false };
  }

  const location: HopperConfigLocation = {
    projectRoot: loadedConfig.projectRoot,
    configPath: loadedConfig.configPath,
  };

  const originRepo = await host.github.detectOriginRepo(
    loadedConfig.projectRoot
  );

  if (originRepo === null) {
    host.tty.stderr(
      `Could not detect a GitHub \`origin\` repository at ${loadedConfig.projectRoot}. Run \`hopper flow\` inside a git repository with a GitHub \`origin\` remote.`
    );

    return { ok: false };
  }

  const originRepoFullName = `${originRepo.owner}/${originRepo.repo}`;

  const opened = openRequiredRunStore(host);

  if (!opened.ok) {
    host.tty.stderr(opened.error);

    return { ok: false };
  }

  const fail = (message: string): FlowPreflightResult => {
    if (opened.owned) {
      opened.store.close();
    }

    host.tty.stderr(message);

    return { ok: false };
  };

  const loadedFlow = loadTargetFlowRuns({
    store: opened.store,
    originRepoFullName,
    explicitFlowId: inputs.flow,
  });

  if (!loadedFlow.ok) {
    return fail(loadedFlow.error);
  }

  const { flowId: targetFlowId, flowRuns } = loadedFlow;
  const [firstRun] = flowRuns;

  if (firstRun === undefined) {
    return fail(
      `Flow ${JSON.stringify(targetFlowId)} was not found in the Run Store.`
    );
  }

  const flowPipelineName = firstRun.pipelineName;
  const flowConversation = firstRun.conversation;

  if (inputs.pipeline !== undefined && inputs.pipeline !== flowPipelineName) {
    return fail(
      `Cannot override --pipeline to ${JSON.stringify(inputs.pipeline)} when resuming Flow ${targetFlowId} (original pipeline: ${JSON.stringify(flowPipelineName)}).`
    );
  }

  const selectedPipeline = Object.hasOwn(
    loadedConfig.config.pipelines,
    flowPipelineName
  )
    ? loadedConfig.config.pipelines[flowPipelineName]
    : undefined;

  if (selectedPipeline === undefined) {
    return fail(
      `Cannot resume Flow ${targetFlowId}: pipeline ${JSON.stringify(flowPipelineName)} no longer exists in hopper.json.`
    );
  }

  if (selectedPipeline.conversation !== flowConversation) {
    return fail(
      `Cannot resume Flow ${targetFlowId}: pipeline ${JSON.stringify(flowPipelineName)} changed Conversation Mode from "${flowConversation}" to "${selectedPipeline.conversation}".`
    );
  }

  const selectionResult = selectFlowResumeRuns({
    store: opened.store,
    targetFlowId,
    flowRuns,
    originRepoFullName,
    inputs,
  });

  if (!selectionResult.ok) {
    return fail(selectionResult.error);
  }

  const queueResult = buildFlowResumeQueue({
    store: opened.store,
    selection: selectionResult.selection,
    config: loadedConfig.config,
    originRepo,
    inputs,
    host,
  });

  if (!queueResult.ok) {
    return fail(queueResult.error);
  }

  const workspaceResult = resolveFlowWorkspaceForResume({
    flowId: targetFlowId,
    flowRuns,
    resolvedPlans: queueResult.resolvedPlans,
    configWorkspace: loadedConfig.config.workspace,
    inputs,
  });

  if (!workspaceResult.ok) {
    return fail(workspaceResult.error);
  }

  const filesystem = await runPromptFilesystemPreflight(
    loadedConfig.config,
    location
  );

  if (!filesystem.ok) {
    return fail(formatHopperConfigValidationReport(filesystem));
  }

  return {
    ok: true,
    preflight: {
      ok: true,
      config: loadedConfig.config,
      location,
      selectedPipelineName: flowPipelineName,
      selectedPipeline,
      promptSnapshot: filesystem.promptSnapshot,
      originRepo,
    },
    workspace: workspaceResult.workspace,
    resume: {
      flowId: targetFlowId,
      succeededIssueNumbers: selectionResult.selection.succeededIssueNumbers,
      queue: queueResult.resumeQueue,
      openedRunStore: { store: opened.store, owned: opened.owned },
    },
  };
};

const runFlowPreflight = async (
  inputs: ValidatedFlowInputs,
  host: RunHost
): Promise<FlowPreflightResult> => {
  if (inputs.mode === "resume") {
    return await runFlowResumePreflight(inputs, host);
  }

  const preflight = await runProjectPreflight({
    host,
    pipeline: inputs.pipeline,
    commandLabel: "hopper flow",
  });

  if (!preflight.ok) {
    return { ok: false };
  }

  const resolvedWorkspace = resolveWorkspaceExecutionMode(
    preflight.config.workspace,
    inputs
  );

  if (!resolvedWorkspace.ok) {
    host.tty.stderr(resolvedWorkspace.error);

    return { ok: false };
  }

  return {
    ok: true,
    preflight,
    workspace: resolvedWorkspace.workspace,
  };
};

const discoverInitialFlowQueue = async (params: {
  preflight: ProjectPreflightSuccess;
  repoDisplayName: string;
  host: RunHost;
  signals: RunSignalScope;
  excludeIssueNumbers?: ReadonlySet<number>;
}): Promise<InitialDiscoveryResult> => {
  const { preflight, repoDisplayName, host, signals, excludeIssueNumbers } =
    params;

  const auth = await host.github.resolveAuth({
    env: host.env,
    cwd: preflight.location.projectRoot,
    homeDir: host.homeDir,
    credentialsFilePath: host.credentialsFilePath,
    onWarning: host.tty.stderr,
  });

  const openIssuesResult = await withTtySpinner(
    host.tty.stdoutIsTTY,
    host.tty.spinnerFactory,
    `Fetching open issues from ${repoDisplayName}...`,
    async () =>
      await host.github.fetchOpenIssues({
        repo: preflight.originRepo,
        auth,
        env: host.env,
        signal: signals.signal,
      })
  );

  if (!openIssuesResult.ok) {
    if (openIssuesResult.reason === "interrupted" || signals.isAborted) {
      return {
        ok: false,
        exitCode: signals.interruptedExitCode(),
      };
    }

    host.tty.stderr(openIssuesResult.message);

    return { ok: false, exitCode: EXIT_FAILURE };
  }

  if (signals.isAborted) {
    return {
      ok: false,
      exitCode: signals.interruptedExitCode(),
    };
  }

  return {
    ok: true,
    auth,
    queue: buildFlowQueue(
      openIssuesResult.issues,
      preflight.config.flow,
      excludeIssueNumbers
    ),
  };
};

const buildFlowProgressMode = (
  executedCount: number,
  remainingEligibleInQueue: number,
  limit: number | null
): RunProgressMode => {
  const index = executedCount + 1;

  if (limit === null) {
    return {
      kind: "flow",
      index,
      total: executedCount + remainingEligibleInQueue,
    };
  }

  return {
    kind: "flow",
    index,
    total:
      executedCount +
      Math.min(remainingEligibleInQueue, Math.max(0, limit - executedCount)),
  };
};

const markInterrupted = (
  state: FlowLoopState,
  signals: RunSignalScope
): void => {
  state.interrupted = true;
  state.stopReason = {
    kind: "interrupted",
    signal: signals.terminationSignal,
  };
};

const recordRunOutcome = (
  state: FlowLoopState,
  ctx: FlowLoopContext,
  issueNumber: number,
  issueTitle: string,
  runOutcome: ExecuteIssueRunResult
): CandidateStepOutcome => {
  state.executedCount += 1;

  if (runOutcome.pipelineResult.ok) {
    state.succeededCount += 1;
    state.entries.push({
      kind: "run-succeeded",
      issueNumber,
      issueTitle,
      durationMs: runOutcome.durationMs,
      runId: runOutcome.runId,
    });

    return "refresh";
  }

  if (runOutcome.pipelineResult.kind === "interrupted") {
    state.interruptedCount += 1;
    markInterrupted(state, ctx.signals);
    state.entries.push({
      kind: "run-interrupted",
      issueNumber,
      issueTitle,
      durationMs: runOutcome.durationMs,
      runId: runOutcome.runId,
    });

    return "stop";
  }

  state.failedCount += 1;

  state.entries.push({
    kind: "run-failed",
    issueNumber,
    issueTitle,
    durationMs: runOutcome.durationMs,
    runId: runOutcome.runId,
  });

  if (ctx.signals.isAborted) {
    markInterrupted(state, ctx.signals);

    return "stop";
  }

  if (!ctx.inputs.continueOnError) {
    state.abortedByError = true;
    state.stopReason = { kind: "fail-fast-run-failed" };

    return "stop";
  }

  return "refresh";
};

const processFlowCandidate = async (
  candidate: Pick<OpenRepositoryIssue, "number" | "title">,
  state: FlowLoopState,
  ctx: FlowLoopContext,
  resumeInput?: ExecuteIssueResumeInput
): Promise<CandidateStepOutcome> => {
  const issueResult = await withTtySpinner(
    ctx.host.tty.stdoutIsTTY,
    ctx.host.tty.spinnerFactory,
    `Fetching issue #${candidate.number} from ${ctx.repoDisplayName}...`,
    async () =>
      await ctx.host.github.fetchIssueContext({
        repo: ctx.preflight.originRepo,
        issueNumber: candidate.number,
        auth: ctx.auth,
        env: ctx.host.env,
        signal: ctx.signals.signal,
      })
  );

  if (!issueResult.ok) {
    if (issueResult.reason === "interrupted" || ctx.signals.isAborted) {
      markInterrupted(state, ctx.signals);

      return "stop";
    }

    ctx.host.tty.stderr(issueResult.message);
    ctx.host.tty.stdout(
      formatFlowFetchFailureLine(candidate.number, candidate.title)
    );
    state.fetchFailedCount += 1;
    state.entries.push({
      kind: "fetch-failed",
      issueNumber: candidate.number,
      issueTitle: candidate.title,
    });

    if (isSystemicGitHubFetchFailure(issueResult.reason)) {
      state.abortedByError = true;
      state.stopReason = {
        kind: "systemic-fetch-error",
        reason: issueResult.reason,
      };

      return "stop";
    }

    if (!ctx.inputs.continueOnError) {
      state.abortedByError = true;
      state.stopReason = { kind: "fail-fast-fetch-error" };

      return "stop";
    }

    return "continue-queue";
  }

  if (ctx.signals.isAborted) {
    markInterrupted(state, ctx.signals);

    return "stop";
  }

  const issueContext = issueResult.context;
  const isOpen = issueContext.issue.state.toUpperCase() === "OPEN";

  const driftEvaluation = evaluateFlowFilter(
    issueContext.issue,
    ctx.preflight.config.flow
  );

  if (!isOpen || !driftEvaluation.eligible) {
    const reasons = formatFlowFilterDriftReasons(
      issueContext.issue.state,
      driftEvaluation
    );

    ctx.host.tty.stdout(
      formatFlowDriftSkipLine(
        issueContext.issue.number,
        issueContext.issue.title,
        reasons
      )
    );
    state.skippedCount += 1;
    state.entries.push({
      kind: "skipped",
      issueNumber: issueContext.issue.number,
      issueTitle: issueContext.issue.title,
      reasons,
    });

    return "continue-queue";
  }

  const progressMode = buildFlowProgressMode(
    state.executedCount,
    state.resumeQueue.length + state.currentQueue.length + 1,
    ctx.inputs.limit
  );

  const runOutcome = await ctx.session.runIssue({
    issueContext,
    progressMode,
    resume: resumeInput,
  });

  return recordRunOutcome(
    state,
    ctx,
    issueContext.issue.number,
    issueContext.issue.title,
    runOutcome
  );
};

const refreshQueueBetweenRuns = async (
  state: FlowLoopState,
  ctx: FlowLoopContext
): Promise<boolean> => {
  const refreshResult = await withTtySpinner(
    ctx.host.tty.stdoutIsTTY,
    ctx.host.tty.spinnerFactory,
    "Refreshing open issues...",
    async () =>
      await ctx.host.github.fetchOpenIssues({
        repo: ctx.preflight.originRepo,
        auth: ctx.auth,
        env: ctx.host.env,
        signal: ctx.signals.signal,
      })
  );

  if (!refreshResult.ok) {
    if (refreshResult.reason === "interrupted" || ctx.signals.isAborted) {
      markInterrupted(state, ctx.signals);

      return false;
    }

    ctx.host.tty.stderr(refreshResult.message);
    state.abortedByError = true;
    state.stopReason = { kind: "refresh-failed" };

    return false;
  }

  if (ctx.signals.isAborted) {
    markInterrupted(state, ctx.signals);

    return false;
  }

  const refreshedQueue = buildFlowQueue(
    refreshResult.issues,
    ctx.preflight.config.flow,
    state.attemptedIssues
  );

  const diff = diffFlowQueues(state.currentQueue, refreshedQueue.eligible);

  const diffNotice = formatFlowRefreshDiffNotice(
    diff,
    refreshedQueue.eligible.length
  );

  if (diffNotice !== null) {
    ctx.host.tty.stdout(diffNotice);
  }

  state.currentQueue = [...refreshedQueue.eligible];

  return true;
};

const drainFlowResumeQueue = async (
  state: FlowLoopState,
  ctx: FlowLoopContext
): Promise<{ stopped: boolean; executedAny: boolean }> => {
  let executedAny = false;

  while (state.resumeQueue.length > 0) {
    if (ctx.signals.isAborted) {
      markInterrupted(state, ctx.signals);

      return { stopped: true, executedAny };
    }

    if (ctx.inputs.limit !== null && state.executedCount >= ctx.inputs.limit) {
      state.stopReason = { kind: "limit-reached", limit: ctx.inputs.limit };

      return { stopped: true, executedAny };
    }

    const resumedItem = state.resumeQueue.shift();

    if (resumedItem === undefined) {
      break;
    }

    state.attemptedIssues.add(resumedItem.issueNumber);

    // oxlint-disable-next-line no-await-in-loop -- Flow executes Pipeline Runs strictly sequentially one issue at a time.
    const outcome = await processFlowCandidate(
      { number: resumedItem.issueNumber, title: resumedItem.issueTitle },
      state,
      ctx,
      resumedItem.resumeInput
    );

    if (outcome === "stop") {
      return { stopped: true, executedAny };
    }

    if (outcome === "refresh") {
      executedAny = true;
    }
  }

  return { stopped: false, executedAny };
};

const drainFlowOpenQueue = async (
  state: FlowLoopState,
  ctx: FlowLoopContext
): Promise<void> => {
  while (state.currentQueue.length > 0) {
    if (ctx.signals.isAborted) {
      markInterrupted(state, ctx.signals);
      break;
    }

    if (ctx.inputs.limit !== null && state.executedCount >= ctx.inputs.limit) {
      state.stopReason = { kind: "limit-reached", limit: ctx.inputs.limit };
      break;
    }

    const candidate = state.currentQueue.shift();

    if (candidate === undefined) {
      break;
    }

    if (state.attemptedIssues.has(candidate.number)) {
      continue;
    }

    state.attemptedIssues.add(candidate.number);

    // oxlint-disable-next-line no-await-in-loop -- Flow executes Pipeline Runs strictly sequentially one issue at a time.
    const outcome = await processFlowCandidate(candidate, state, ctx);

    if (outcome === "stop") {
      break;
    }

    if (outcome === "continue-queue") {
      continue;
    }

    if (ctx.signals.isAborted) {
      markInterrupted(state, ctx.signals);
      break;
    }

    if (ctx.inputs.limit !== null && state.executedCount >= ctx.inputs.limit) {
      state.stopReason = { kind: "limit-reached", limit: ctx.inputs.limit };
      break;
    }

    // oxlint-disable-next-line no-await-in-loop -- Between-Run queue refresh must wait for the previous Run to finish.
    const refreshed = await refreshQueueBetweenRuns(state, ctx);

    if (!refreshed) {
      break;
    }
  }
};

const runFlowLoop = async (
  initialQueue: FlowQueueSnapshot,
  ctx: FlowLoopContext,
  resume?: FlowResumeContext
): Promise<FlowLoopState> => {
  const state: FlowLoopState = {
    resumeQueue: resume === undefined ? [] : [...resume.queue],
    currentQueue: [...initialQueue.eligible],
    attemptedIssues: new Set<number>(
      resume === undefined ? [] : resume.succeededIssueNumbers
    ),
    executedCount: 0,
    succeededCount: 0,
    failedCount: 0,
    interruptedCount: 0,
    skippedCount: 0,
    fetchFailedCount: 0,
    entries: [],
    stopReason: null,
    abortedByError: false,
    interrupted: false,
  };

  const resumeOutcome = await drainFlowResumeQueue(state, ctx);

  if (resumeOutcome.stopped) {
    return state;
  }

  if (ctx.signals.isAborted) {
    markInterrupted(state, ctx.signals);

    return state;
  }

  if (ctx.inputs.limit !== null && state.executedCount >= ctx.inputs.limit) {
    if (state.currentQueue.length > 0) {
      state.stopReason = { kind: "limit-reached", limit: ctx.inputs.limit };
    }

    return state;
  }

  if (resumeOutcome.executedAny) {
    const refreshed = await refreshQueueBetweenRuns(state, ctx);

    if (!refreshed) {
      return state;
    }
  }

  await drainFlowOpenQueue(state, ctx);

  return state;
};

const resolveFinalStatus = (state: FlowLoopState): FlowFinalStatus => {
  if (state.interrupted) {
    return "interrupted";
  }

  if (
    state.abortedByError ||
    state.failedCount > 0 ||
    state.fetchFailedCount > 0
  ) {
    return "failed";
  }

  return "succeeded";
};

const executeAuthenticatedFlow = async (params: {
  preflight: ProjectPreflightSuccess;
  workspace: ResolvedWorkspaceExecution;
  inputs: ValidatedFlowInputs;
  auth: ResolvedGitHubAuth;
  initialQueue: FlowQueueSnapshot;
  repoDisplayName: string;
  host: RunHost;
  signals: RunSignalScope;
  resume?: FlowResumeContext;
}): Promise<FlowCommandResult> => {
  const {
    preflight,
    workspace,
    inputs,
    auth,
    initialQueue,
    repoDisplayName,
    host,
    signals,
    resume,
  } = params;

  const flowId = resume?.flowId ?? host.clock.generateFlowId();
  const flowStartedAtMs = host.clock.now().getTime();

  writeLines(
    host.tty.stdout,
    formatFlowStartHeader({
      flowId,
      repo: repoDisplayName,
      pipelineName: preflight.selectedPipelineName,
      conversation: preflight.selectedPipeline.conversation,
      limit: inputs.limit,
      continueOnError: inputs.continueOnError,
      eligibleCount: initialQueue.eligible.length,
      resumedRunCount: resume?.queue.length,
    })
  );

  const sessionHost: RunHost =
    resume === undefined
      ? host
      : {
          ...host,
          store: { kind: "borrowed", store: resume.openedRunStore.store },
        };

  using session = await createRunExecutionSession({
    host: sessionHost,
    signals,
    originRepo: preflight.originRepo,
    projectRoot: preflight.location.projectRoot,
    selectedPipelineName: preflight.selectedPipelineName,
    selectedPipeline: preflight.selectedPipeline,
    promptSnapshot: preflight.promptSnapshot,
    auth,
    workspace,
    trigger: "flow",
    flowId,
    agentQuestionPolicy: { mode: "unattended", context: "flow" },
  });

  const loopState = await runFlowLoop(
    initialQueue,
    {
      preflight,
      inputs,
      auth,
      host,
      signals,
      session,
      repoDisplayName,
    },
    resume
  );

  const finalStatus = resolveFinalStatus(loopState);

  const totalDurationMs = Math.max(
    0,
    host.clock.now().getTime() - flowStartedAtMs
  );

  writeLines(
    host.tty.stdout,
    formatFlowFinalSummary({
      flowId,
      status: finalStatus,
      stopReason: loopState.stopReason,
      executedCount: loopState.executedCount,
      succeededCount: loopState.succeededCount,
      failedCount: loopState.failedCount,
      interruptedCount: loopState.interruptedCount,
      skippedCount: loopState.skippedCount,
      fetchFailedCount: loopState.fetchFailedCount,
      remainingCount:
        loopState.resumeQueue.length + loopState.currentQueue.length,
      totalDurationMs,
      persistedRunCount: session.persistedRunCount,
      isRunStoreDegraded: session.isRunStoreDegraded(),
      entries: loopState.entries,
    })
  );

  if (loopState.interrupted || signals.isAborted) {
    return { exitCode: signals.interruptedExitCode() };
  }

  return {
    exitCode: finalStatus === "failed" ? EXIT_FAILURE : EXIT_OK,
  };
};

export const executeFlow = async (
  positional: readonly string[],
  flags: FlowFlagInput = {},
  host: RunHost = createRunHost()
): Promise<FlowCommandResult> => {
  // 1. Validate positional args, resume flags, workspace flags, and --limit
  const inputs = validateFlowInputs(positional, flags, host.tty.stderr);

  if (inputs === null) {
    return { exitCode: EXIT_FAILURE };
  }

  // 2. Local project & optional Flow resume preflight
  const preflightResult = await runFlowPreflight(inputs, host);

  if (!preflightResult.ok) {
    return { exitCode: EXIT_FAILURE };
  }

  const { preflight, workspace, resume } = preflightResult;
  const repoDisplayName = `${preflight.originRepo.owner}/${preflight.originRepo.repo}`;

  try {
    // 3. Install two-stage signal scope before remote calls
    using signals = createRunSignalScope(host.signals);

    if (signals.isAborted) {
      return { exitCode: signals.interruptedExitCode() };
    }

    const excludeIssueNumbers =
      resume === undefined
        ? undefined
        : new Set<number>([
            ...resume.succeededIssueNumbers,
            ...resume.queue.map((item) => item.issueNumber),
          ]);

    // 4. resolveGitHubAuth + fetchOpenRepositoryIssues
    const discovery = await discoverInitialFlowQueue({
      preflight,
      repoDisplayName,
      host,
      signals,
      excludeIssueNumbers,
    });

    if (!discovery.ok) {
      return { exitCode: discovery.exitCode };
    }

    const resumeDisplay: FlowResumeDisplayContext | undefined =
      resume === undefined
        ? undefined
        : {
            flowId: resume.flowId,
            resumedRuns: resume.queue.map((item) => item.preview),
          };

    // 5. Empty queue (0 resumed Runs and 0 eligible open issues)
    if (
      (resume?.queue.length ?? 0) === 0 &&
      discovery.queue.eligible.length === 0
    ) {
      writeLines(
        host.tty.stdout,
        formatFlowEmptyQueueMessage({
          repo: repoDisplayName,
          queue: discovery.queue,
        })
      );

      return { exitCode: EXIT_OK };
    }

    // 6. --dry-run (ignores -y, skips agy/secrets/flowId/Run Store writes)
    if (inputs.dryRun) {
      writeLines(
        host.tty.stdout,
        formatFlowDryRunReport({
          repo: repoDisplayName,
          pipelineName: preflight.selectedPipelineName,
          conversation: preflight.selectedPipeline.conversation,
          limit: inputs.limit,
          continueOnError: inputs.continueOnError,
          queue: discovery.queue,
          resume: resumeDisplay,
        })
      );

      return { exitCode: EXIT_OK };
    }

    // 7. Interactive confirmation gate (before agy preflight)
    const previewLines = inputs.yes
      ? []
      : formatFlowConfirmationPreview({
          repo: repoDisplayName,
          pipelineName: preflight.selectedPipelineName,
          conversation: preflight.selectedPipeline.conversation,
          limit: inputs.limit,
          continueOnError: inputs.continueOnError,
          eligible: discovery.queue.eligible,
          resume: resumeDisplay,
        });

    const gate = await runInteractiveConfirmationGate({
      tty: host.tty,
      signals,
      yes: inputs.yes,
      previewLines,
      promptMessage: resume === undefined ? "Start Flow?" : "Resume Flow?",
      nonInteractiveMessage:
        "Cannot prompt for Flow confirmation in non-interactive mode. Re-run with --yes (-y) to proceed.",
      declinedMessage: "Flow cancelled.",
    });

    if (gate.status === "exit") {
      return { exitCode: gate.exitCode };
    }

    // 8. runAgyReadinessCheck
    const agyCheck = await runAgyReadinessCheck({
      host,
      signals,
      selectedPipelineName: preflight.selectedPipelineName,
      selectedPipeline: preflight.selectedPipeline,
      location: preflight.location,
    });

    if (!agyCheck.ok) {
      return { exitCode: agyCheck.exitCode };
    }

    // 9-11. Allocate/reuse flowId, open session, run sequential loop, print summary
    return await executeAuthenticatedFlow({
      preflight,
      workspace,
      inputs,
      auth: discovery.auth,
      initialQueue: discovery.queue,
      repoDisplayName,
      host,
      signals,
      resume,
    });
  } finally {
    if (resume?.openedRunStore.owned === true) {
      resume.openedRunStore.store.close();
    }
  }
};
