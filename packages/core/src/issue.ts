import {
  evaluateFlowFilter,
  formatFlowFilterWarningReasons,
} from "./flow-filter.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type { GitHubIssueContext } from "./github-issue-preamble.ts";
import type { WorkspaceConfig } from "./hopper-config-schema.ts";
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
  ProjectPreflightSuccess,
  RunSignalScope,
  WorkspaceFlagInput,
} from "./run-orchestration.ts";
import { EXIT_FAILURE, EXIT_OK } from "./runtime.ts";

export interface IssueFlagInput extends WorkspaceFlagInput {
  pipeline?: string;
  yes?: boolean;
}

export interface IssueCommandResult {
  exitCode: number;
}

interface LocalPreflightSuccess extends ProjectPreflightSuccess {
  target: ParsedIssueTarget;
  workspaceMode: WorkspaceConfig["mode"];
}

type LocalPreflightResult = LocalPreflightSuccess | { ok: false };

const runLocalAndRepoPreflight = async (
  positional: readonly string[],
  flags: IssueFlagInput,
  host: RunHost
): Promise<LocalPreflightResult> => {
  // 1. Parse <target> and validate workspace flag combinations
  const parsedArgs = parseIssueCommandArgs(positional);

  if (!parsedArgs.ok) {
    host.tty.stderr(parsedArgs.error);

    return { ok: false };
  }

  const workspaceFlagCheck = validateWorkspaceFlagCombination(flags);

  if (!workspaceFlagCheck.ok) {
    host.tty.stderr(workspaceFlagCheck.error);

    return { ok: false };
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

  // 3. URL owner/repo verification
  const repoCheck = verifyIssueTargetRepo(
    parsedArgs.target,
    projectPreflight.originRepo
  );

  if (!repoCheck.ok) {
    host.tty.stderr(repoCheck.error);

    return { ok: false };
  }

  return {
    ...projectPreflight,
    target: parsedArgs.target,
    workspaceMode: resolvedWorkspace.mode,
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

  using session = await createRunExecutionSession({
    host,
    signals,
    originRepo: preflight.originRepo,
    projectRoot: preflight.location.projectRoot,
    selectedPipelineName: preflight.selectedPipelineName,
    selectedPipeline: preflight.selectedPipeline,
    promptSnapshot: preflight.promptSnapshot,
    auth,
    workspaceMode: preflight.workspaceMode,
    trigger: "issue",
    agentQuestionPolicy,
  });

  const { pipelineResult } = await session.runIssue({
    issueContext,
    progressMode: { kind: "issue" },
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
};
