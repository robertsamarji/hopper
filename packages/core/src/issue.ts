import {
  evaluateFlowFilter,
  formatFlowFilterWarningReasons,
} from "./flow-filter.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import { runPromptFilesystemPreflight } from "./hopper-config-preflight.ts";
import {
  formatHopperConfigValidationReport,
  loadHopperConfig,
} from "./hopper-config.ts";
import type { HopperConfigLocation } from "./hopper-config.ts";
import {
  parseIssueCommandArgs,
  verifyIssueTargetRepo,
} from "./issue-target.ts";
import type { ParsedIssueTarget } from "./issue-target.ts";
import type { AgentQuestionPolicy } from "./pipeline-runner.ts";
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
  ProjectPreflightSuccess,
  ResolvedWorkspaceExecution,
  RunSignalScope,
  WorkspaceFlagInput,
} from "./run-orchestration.ts";
import { resolveIssueResumePlan } from "./run-resume.ts";
import { RunStoreError } from "./run-store.ts";
import type { RunStore, RunWithSteps } from "./run-store.ts";
import { EXIT_FAILURE, EXIT_OK } from "./runtime.ts";

export interface IssueFlagInput extends WorkspaceFlagInput {
  pipeline?: string;
  yes?: boolean;
  resume?: boolean;
  run?: string;
  fromStep?: string;
}

export interface IssueCommandResult {
  exitCode: number;
}

interface OpenedRunStore {
  store: RunStore;
  owned: boolean;
}

type ResumeRunSelector =
  | { by: "run-id"; runId: string; expectedIssueNumber?: number }
  | { by: "issue"; issueNumber: number };

interface LocalPreflightSuccess extends ProjectPreflightSuccess {
  target: ParsedIssueTarget;
  workspace: ResolvedWorkspaceExecution;
  resume?: ExecuteIssueResumeInput;
  openedRunStore?: OpenedRunStore;
}

type LocalPreflightResult = LocalPreflightSuccess | { ok: false };

const formatUnavailableRunStoreError = (error: RunStoreError): string =>
  `Cannot resume Run because the Run Store is unavailable (${error.reason}): ${error.message}`;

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

const resolveTargetRunForResume = (params: {
  store: RunStore;
  originRepoFullName: string;
  selector: ResumeRunSelector;
  allowSucceeded: boolean;
}): { ok: true; targetRun: RunWithSteps } | { ok: false; error: string } => {
  const { store, originRepoFullName, selector, allowSucceeded } = params;
  const originRepoKey = originRepoFullName.toLowerCase();

  if (selector.by === "run-id") {
    const loaded = store.getRun(selector.runId);

    if (loaded === null) {
      return {
        ok: false,
        error: `Run ${JSON.stringify(selector.runId)} was not found in the Run Store.`,
      };
    }

    if (loaded.repoKey !== originRepoKey) {
      return {
        ok: false,
        error: `Run ${loaded.id} belongs to ${loaded.repo}, which does not match this repository's GitHub origin (${originRepoFullName}).`,
      };
    }

    if (
      selector.expectedIssueNumber !== undefined &&
      selector.expectedIssueNumber !== loaded.issue.number
    ) {
      return {
        ok: false,
        error: `Run ${loaded.id} is for issue #${loaded.issue.number}, which does not match target issue #${selector.expectedIssueNumber}.`,
      };
    }

    return { ok: true, targetRun: loaded };
  }

  const latestHeader = store.findLatestRunForIssue({
    repo: originRepoFullName,
    issueNumber: selector.issueNumber,
    statuses: allowSucceeded
      ? ["failed", "interrupted", "succeeded"]
      : ["failed", "interrupted"],
  });

  if (latestHeader === null) {
    return {
      ok: false,
      error: allowSucceeded
        ? `No completed Run (failed, interrupted, or succeeded) found for issue #${selector.issueNumber} in ${originRepoFullName}.`
        : `No failed or interrupted Run found for issue #${selector.issueNumber} in ${originRepoFullName}.`,
    };
  }

  const loaded = store.getRun(latestHeader.id);

  if (loaded === null) {
    return {
      ok: false,
      error: `Run ${JSON.stringify(latestHeader.id)} was not found in the Run Store.`,
    };
  }

  return { ok: true, targetRun: loaded };
};

const runResumeLocalAndRepoPreflight = async (
  selector: ResumeRunSelector,
  parsedTarget: ParsedIssueTarget | null,
  flags: IssueFlagInput,
  host: RunHost
): Promise<LocalPreflightResult> => {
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
      `Could not detect a GitHub \`origin\` repository at ${loadedConfig.projectRoot}. Run \`hopper issue\` inside a git repository with a GitHub \`origin\` remote.`
    );

    return { ok: false };
  }

  if (parsedTarget !== null) {
    const repoCheck = verifyIssueTargetRepo(parsedTarget, originRepo);

    if (!repoCheck.ok) {
      host.tty.stderr(repoCheck.error);

      return { ok: false };
    }
  }

  const opened = openRequiredRunStore(host);

  if (!opened.ok) {
    host.tty.stderr(opened.error);

    return { ok: false };
  }

  const closeIfOwned = (): void => {
    if (opened.owned) {
      opened.store.close();
    }
  };

  const normalizedFromStep = flags.fromStep?.trim();

  let targetRun: RunWithSteps;
  let lineage: RunWithSteps[];

  try {
    const resolvedTarget = resolveTargetRunForResume({
      store: opened.store,
      originRepoFullName: `${originRepo.owner}/${originRepo.repo}`,
      selector,
      allowSucceeded: normalizedFromStep !== undefined,
    });

    if (!resolvedTarget.ok) {
      closeIfOwned();
      host.tty.stderr(resolvedTarget.error);

      return { ok: false };
    }

    ({ targetRun } = resolvedTarget);
    lineage = opened.store.getRunLineage(targetRun.id);
  } catch (error) {
    closeIfOwned();

    if (error instanceof RunStoreError) {
      host.tty.stderr(formatUnavailableRunStoreError(error));

      return { ok: false };
    }

    throw error;
  }

  const resumePlanResult = resolveIssueResumePlan({
    lineage,
    config: loadedConfig.config,
    originRepo,
    flags: {
      pipeline: flags.pipeline,
      fromStep: normalizedFromStep,
      inPlace: flags.inPlace,
      keepWorktree: flags.keepWorktree,
    },
    env: host.env,
    homeDir: host.homeDir,
  });

  if (!resumePlanResult.ok) {
    closeIfOwned();
    host.tty.stderr(resumePlanResult.error);

    return { ok: false };
  }

  const filesystem = await runPromptFilesystemPreflight(
    loadedConfig.config,
    location
  );

  if (!filesystem.ok) {
    closeIfOwned();
    host.tty.stderr(formatHopperConfigValidationReport(filesystem));

    return { ok: false };
  }

  const { plan } = resumePlanResult;

  const resolvedWorkspace: ResolvedWorkspaceExecution =
    plan.workspace.mode === "in-place"
      ? { mode: "in-place" }
      : {
          mode: "worktree",
          config: plan.workspace.config,
          keepWorktree: plan.workspace.keepWorktree,
        };

  const resumeInput: ExecuteIssueResumeInput = {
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
  };

  return {
    ok: true,
    config: loadedConfig.config,
    location,
    selectedPipelineName: plan.selectedPipelineName,
    selectedPipeline: plan.selectedPipeline,
    promptSnapshot: filesystem.promptSnapshot,
    originRepo,
    target: parsedTarget ?? {
      kind: "number",
      issueNumber: plan.targetRun.issue.number,
    },
    workspace: resolvedWorkspace,
    resume: resumeInput,
    openedRunStore: { store: opened.store, owned: opened.owned },
  };
};

const validateResumeFlags = (
  flags: IssueFlagInput
): { ok: true } | { ok: false; error: string } => {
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

const runLocalAndRepoPreflight = async (
  positional: readonly string[],
  flags: IssueFlagInput,
  host: RunHost
): Promise<LocalPreflightResult> => {
  const resumeFlagCheck = validateResumeFlags(flags);

  if (!resumeFlagCheck.ok) {
    host.tty.stderr(resumeFlagCheck.error);

    return { ok: false };
  }

  const workspaceFlagCheck = validateWorkspaceFlagCombination(flags);

  if (!workspaceFlagCheck.ok) {
    host.tty.stderr(workspaceFlagCheck.error);

    return { ok: false };
  }

  const canOmitTarget =
    flags.resume === true && flags.run !== undefined && positional.length === 0;

  let parsedTarget: ParsedIssueTarget | null = null;

  if (!canOmitTarget) {
    const parsedArgs = parseIssueCommandArgs(positional);

    if (!parsedArgs.ok) {
      host.tty.stderr(parsedArgs.error);

      return { ok: false };
    }

    parsedTarget = parsedArgs.target;
  }

  if (flags.resume === true) {
    let selector: ResumeRunSelector;

    if (flags.run !== undefined) {
      selector = {
        by: "run-id",
        runId: flags.run.trim(),
        expectedIssueNumber: parsedTarget?.issueNumber,
      };
    } else if (parsedTarget === null) {
      host.tty.stderr("Missing required <target> argument.");

      return { ok: false };
    } else {
      selector = {
        by: "issue",
        issueNumber: parsedTarget.issueNumber,
      };
    }

    return await runResumeLocalAndRepoPreflight(
      selector,
      parsedTarget,
      flags,
      host
    );
  }

  // 2. Local config checks + detectGitHubOriginRepo(projectRoot)
  const projectPreflight = await runProjectPreflight({
    host,
    pipeline: flags.pipeline,
    commandLabel: "hopper issue",
  });

  if (!projectPreflight.ok) {
    return { ok: false };
  }

  const resolvedWorkspace = resolveWorkspaceExecutionMode(
    projectPreflight.config.workspace,
    flags
  );

  if (!resolvedWorkspace.ok) {
    host.tty.stderr(resolvedWorkspace.error);

    return { ok: false };
  }

  if (parsedTarget === null) {
    host.tty.stderr("Missing required <target> argument.");

    return { ok: false };
  }

  // 3. URL owner/repo verification
  const repoCheck = verifyIssueTargetRepo(
    parsedTarget,
    projectPreflight.originRepo
  );

  if (!repoCheck.ok) {
    host.tty.stderr(repoCheck.error);

    return { ok: false };
  }

  return {
    ...projectPreflight,
    target: parsedTarget,
    workspace: resolvedWorkspace.workspace,
  };
};

const runRecordedPipeline = async (params: {
  preflight: LocalPreflightSuccess;
  auth: ResolvedGitHubAuth;
  issueContext: GitHubIssueContext;
  host: RunHost;
  signals: RunSignalScope;
  agentQuestionPolicy: AgentQuestionPolicy;
}): Promise<IssueCommandResult> => {
  const { preflight, auth, issueContext, host, signals, agentQuestionPolicy } =
    params;

  const sessionHost: RunHost =
    preflight.openedRunStore === undefined
      ? host
      : {
          ...host,
          store: { kind: "borrowed", store: preflight.openedRunStore.store },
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
    workspace: preflight.workspace,
    trigger: "issue",
    agentQuestionPolicy,
  });

  const { pipelineResult } = await session.runIssue({
    issueContext,
    progressMode: { kind: "issue" },
    resume: preflight.resume,
  });

  if (pipelineResult.ok) {
    return { exitCode: EXIT_OK };
  }

  if (pipelineResult.kind === "interrupted") {
    return { exitCode: signals.interruptedExitCode() };
  }

  return { exitCode: EXIT_FAILURE };
};

type RemotePreflightResult =
  | {
      ok: true;
      auth: ResolvedGitHubAuth;
      issueContext: GitHubIssueContext;
    }
  | { ok: false; exitCode: number };

const runRemotePreflightAndGate = async (params: {
  preflight: LocalPreflightSuccess;
  flags: IssueFlagInput;
  host: RunHost;
  signals: RunSignalScope;
}): Promise<RemotePreflightResult> => {
  const { preflight, flags, host, signals } = params;

  // 4. resolveGitHubAuth + single fetchGitHubIssueContext
  const auth = await host.github.resolveAuth({
    env: host.env,
    cwd: preflight.location.projectRoot,
    homeDir: host.homeDir,
    credentialsFilePath: host.credentialsFilePath,
    onWarning: host.tty.stderr,
  });

  const issueResult = await withTtySpinner(
    host.tty.stdoutIsTTY,
    host.tty.spinnerFactory,
    `Fetching issue #${preflight.target.issueNumber} from ${preflight.originRepo.owner}/${preflight.originRepo.repo}...`,
    async () =>
      await host.github.fetchIssueContext({
        repo: preflight.originRepo,
        issueNumber: preflight.target.issueNumber,
        auth,
        env: host.env,
        signal: signals.signal,
      })
  );

  if (!issueResult.ok) {
    if (issueResult.reason === "interrupted" || signals.isAborted) {
      return {
        ok: false,
        exitCode: signals.interruptedExitCode(),
      };
    }

    host.tty.stderr(issueResult.message);

    return { ok: false, exitCode: EXIT_FAILURE };
  }

  if (signals.isAborted) {
    return {
      ok: false,
      exitCode: signals.interruptedExitCode(),
    };
  }

  const issueContext = issueResult.context;

  // 5. Evaluate CLOSED state and evaluateFlowFilter
  const flowEvaluation = evaluateFlowFilter(
    issueContext.issue,
    preflight.config.flow
  );

  const warningReasons = formatFlowFilterWarningReasons(
    issueContext.issue.state,
    flowEvaluation
  );

  if (warningReasons.length > 0) {
    const isClosed = issueContext.issue.state.toUpperCase() === "CLOSED";
    const closedTag = isClosed ? " [CLOSED]" : "";

    const gateOutcome = await runInteractiveConfirmationGate({
      tty: host.tty,
      signals,
      yes: flags.yes === true,
      previewLines: [
        `Issue #${issueContext.issue.number}: ${issueContext.issue.title}${closedTag}`,
        ...warningReasons.map((reason) => `  - ${reason}`),
      ],
      promptMessage: "Proceed anyway?",
      nonInteractiveMessage:
        "Cannot prompt in non-interactive mode. Re-run with --yes (-y) to proceed anyway.",
      yesWarningLine: `Warning: Proceeding anyway (--yes) for Issue #${issueContext.issue.number}${closedTag}: ${warningReasons.join(" ")}`,
    });

    if (gateOutcome.status === "exit") {
      return { ok: false, exitCode: gateOutcome.exitCode };
    }
  }

  // 6. runAgyPreflight (skipped automatically for command-only pipelines)
  const agyCheck = await runAgyReadinessCheck({
    host,
    signals,
    selectedPipelineName: preflight.selectedPipelineName,
    selectedPipeline: preflight.selectedPipeline,
    location: preflight.location,
  });

  if (!agyCheck.ok) {
    return { ok: false, exitCode: agyCheck.exitCode };
  }

  return { ok: true, auth, issueContext };
};

export const executeIssue = async (
  positional: readonly string[],
  flags: IssueFlagInput = {},
  host: RunHost = createRunHost()
): Promise<IssueCommandResult> => {
  const isAttended =
    host.tty.stdinIsTTY && host.tty.stdoutIsTTY && !host.tty.isCI;

  const preflight = await runLocalAndRepoPreflight(positional, flags, host);

  if (!preflight.ok) {
    return { exitCode: EXIT_FAILURE };
  }

  try {
    using signals = createRunSignalScope(host.signals);

    if (signals.isAborted) {
      return { exitCode: signals.interruptedExitCode() };
    }

    const remote = await runRemotePreflightAndGate({
      preflight,
      flags,
      host,
      signals,
    });

    if (!remote.ok) {
      return { exitCode: remote.exitCode };
    }

    // 7. Create Run Execution Session -> runPipeline
    const agentQuestionPolicy: AgentQuestionPolicy = isAttended
      ? {
          mode: "attended",
          promptQuestions: host.tty.promptAgentQuestions,
          onRawCtrlC: () => {
            signals.triggerSigint();
          },
        }
      : {
          mode: "unattended",
          context: host.tty.isCI ? "ci" : "non-tty",
        };

    return await runRecordedPipeline({
      preflight,
      auth: remote.auth,
      issueContext: remote.issueContext,
      host,
      signals,
      agentQuestionPolicy,
    });
  } finally {
    if (preflight.openedRunStore?.owned === true) {
      preflight.openedRunStore.store.close();
    }
  }
};
