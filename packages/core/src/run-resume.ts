import { existsSync } from "node:fs";

import type { CommandExecutionResult } from "./command-runner.ts";
import type { GitHubOriginRepo } from "./github-validation.ts";
import type {
  CommandAddToContext,
  HopperConfig,
  Pipeline,
  WorkspaceWorktree,
} from "./hopper-config-schema.ts";
import type { PipelineInitialState } from "./pipeline-runner.ts";
import type { SecretRedactor } from "./redaction.ts";
import {
  createCommandRunContextEntry,
  createPromptRunContextEntry,
} from "./run-context.ts";
import type {
  PromptRunContextAgentQuestionRoundInput,
  RunContextEntry,
} from "./run-context.ts";
import type {
  RunCommandAttempt,
  RunStep,
  RunWithSteps,
  RunWorkspaceMode,
} from "./run-store.ts";
import { resolveLegacyWorktreePath } from "./workspace.ts";

export interface ResumeWorkspaceFlagInput {
  pipeline?: string;
  inPlace?: boolean;
  keepWorktree?: boolean;
}

export type ResumeWorkspacePlan =
  | { mode: "in-place" }
  | {
      mode: "worktree";
      config: WorkspaceWorktree;
      keepWorktree: boolean;
      worktreePath: string;
      baseBranch: string | null;
      allowFreshProvisionIfMissing: boolean;
    };

export interface ResolvedIssueResumePlan {
  targetRun: RunWithSteps;
  lineage: readonly RunWithSteps[];
  selectedPipelineName: string;
  selectedPipeline: Pipeline;
  startStepName: string;
  workspace: ResumeWorkspacePlan;
}

export type ResolveIssueResumePlanResult =
  | { ok: true; plan: ResolvedIssueResumePlan }
  | { ok: false; error: string };

export interface ResolveIssueResumePlanOptions {
  lineage: readonly RunWithSteps[];
  config: HopperConfig;
  originRepo: GitHubOriginRepo;
  flags: ResumeWorkspaceFlagInput;
  env: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface ReconstructResumeInitialStateOptions {
  lineage: readonly RunWithSteps[];
  pipeline: Pipeline;
  startStepName: string;
  redactor: SecretRedactor;
}

const DEFAULT_FALLBACK_COMMAND_CONTEXT: CommandAddToContext = {
  mode: "basic",
};

interface LineageWorkspaceFields {
  workspaceMode: RunWorkspaceMode | null;
  worktreePath: string | null;
  baseBranch: string | null;
}

const findLatestLineageWorkspaceFields = (
  lineage: readonly RunWithSteps[]
): LineageWorkspaceFields => {
  let workspaceMode: RunWorkspaceMode | null = null;
  let worktreePath: string | null = null;
  let baseBranch: string | null = null;

  for (let index = lineage.length - 1; index >= 0; index -= 1) {
    const run = lineage[index];

    if (run === undefined) {
      continue;
    }

    workspaceMode ??= run.workspaceMode;
    worktreePath ??= run.worktreePath;
    baseBranch ??= run.baseBranch;
  }

  return { workspaceMode, worktreePath, baseBranch };
};

const resolveResumeWorkspacePlan = (
  options: ResolveIssueResumePlanOptions,
  targetRun: RunWithSteps,
  rootRun: RunWithSteps
):
  | { ok: true; workspace: ResumeWorkspacePlan }
  | { ok: false; error: string } => {
  const {
    workspaceMode: recordedMode,
    worktreePath,
    baseBranch,
  } = findLatestLineageWorkspaceFields(options.lineage);

  const legacyPath = resolveLegacyWorktreePath({
    owner: options.originRepo.owner,
    repo: options.originRepo.repo,
    issueNumber: targetRun.issue.number,
    runId: rootRun.id,
    env: options.env,
    homeDir: options.homeDir,
  });

  let effectiveMode: RunWorkspaceMode;
  let effectiveWorktreePath: string | null = worktreePath;

  if (recordedMode !== null) {
    effectiveMode = recordedMode;
  } else if (
    existsSync(legacyPath) ||
    options.config.workspace.mode === "worktree"
  ) {
    effectiveMode = "worktree";
    effectiveWorktreePath = legacyPath;
  } else {
    effectiveMode = "in-place";
  }

  if (options.flags.inPlace === true && effectiveMode === "worktree") {
    return {
      ok: false,
      error: `Cannot pass --in-place when resuming worktree Run ${targetRun.id}.`,
    };
  }

  if (options.flags.keepWorktree === true && effectiveMode === "in-place") {
    return {
      ok: false,
      error: `Cannot use --keep-worktree when resuming in-place Run ${targetRun.id}.`,
    };
  }

  if (effectiveMode === "in-place") {
    return { ok: true, workspace: { mode: "in-place" } };
  }

  if (options.config.workspace.mode !== "worktree") {
    return {
      ok: false,
      error: `Cannot resume worktree Run ${targetRun.id}: hopper.json workspace mode is currently "in-place".`,
    };
  }

  const allRunsHaveZeroSteps = options.lineage.every(
    (run) => run.steps.length === 0
  );

  return {
    ok: true,
    workspace: {
      mode: "worktree",
      config: options.config.workspace,
      keepWorktree: options.flags.keepWorktree === true,
      worktreePath: effectiveWorktreePath ?? legacyPath,
      baseBranch,
      allowFreshProvisionIfMissing: allRunsHaveZeroSteps,
    },
  };
};

const formatPostRunHygieneError = (
  targetRun: RunWithSteps,
  lastStepName: string,
  workspace: ResumeWorkspacePlan
): string => {
  const worktreeDetail =
    workspace.mode === "worktree"
      ? ` (preserved worktree: ${workspace.worktreePath})`
      : "";

  return `Run ${targetRun.id} completed all steps through ${JSON.stringify(lastStepName)} but failed post-Run worktree hygiene${worktreeDetail}. Replay the final step explicitly with: hopper issue ${targetRun.issue.number} --resume --from-step ${lastStepName}`;
};

const resolveAutoStartStepName = (
  targetRun: RunWithSteps,
  pipeline: Pipeline,
  workspace: ResumeWorkspacePlan
): { ok: true; startStepName: string } | { ok: false; error: string } => {
  if (targetRun.status === "succeeded") {
    return {
      ok: false,
      error: `Run ${targetRun.id} already succeeded. Pass --from-step <step> to replay from a specific step.`,
    };
  }

  const allStepsSucceeded =
    targetRun.steps.length > 0 &&
    targetRun.steps.every((step) => step.status === "succeeded");

  if (
    targetRun.failure?.kind === "workspace-failed" &&
    targetRun.failure.stepName === null &&
    allStepsSucceeded
  ) {
    const lastStep = targetRun.steps.at(-1);

    if (lastStep !== undefined) {
      return {
        ok: false,
        error: formatPostRunHygieneError(
          targetRun,
          lastStep.stepName,
          workspace
        ),
      };
    }
  }

  if (
    targetRun.failure?.stepName !== null &&
    targetRun.failure?.stepName !== undefined
  ) {
    return { ok: true, startStepName: targetRun.failure.stepName };
  }

  const lastStep = targetRun.steps.at(-1);

  if (lastStep === undefined) {
    const [firstStep] = pipeline.steps;

    if (firstStep === undefined) {
      return {
        ok: false,
        error: `Cannot resume Run ${targetRun.id}: pipeline ${JSON.stringify(targetRun.pipelineName)} has no steps.`,
      };
    }

    return { ok: true, startStepName: firstStep.name };
  }

  if (
    lastStep.status === "failed" ||
    lastStep.status === "interrupted" ||
    lastStep.status === "running"
  ) {
    return { ok: true, startStepName: lastStep.stepName };
  }

  const lastStepIndex = pipeline.steps.findIndex(
    (step) => step.name === lastStep.stepName
  );

  if (lastStepIndex === -1) {
    return {
      ok: false,
      error: `Cannot resume Run ${targetRun.id}: step ${JSON.stringify(lastStep.stepName)} no longer exists in pipeline ${JSON.stringify(targetRun.pipelineName)}.`,
    };
  }

  const nextStep = pipeline.steps[lastStepIndex + 1];

  if (nextStep === undefined) {
    return {
      ok: false,
      error: formatPostRunHygieneError(targetRun, lastStep.stepName, workspace),
    };
  }

  return { ok: true, startStepName: nextStep.name };
};

export const resolveIssueResumePlan = (
  options: ResolveIssueResumePlanOptions
): ResolveIssueResumePlanResult => {
  const [rootRun] = options.lineage;
  const targetRun = options.lineage.at(-1);

  if (rootRun === undefined || targetRun === undefined) {
    return {
      ok: false,
      error: "Cannot resolve resume plan: empty Run lineage.",
    };
  }

  if (
    options.flags.pipeline !== undefined &&
    options.flags.pipeline !== targetRun.pipelineName
  ) {
    return {
      ok: false,
      error: `Cannot override --pipeline to ${JSON.stringify(options.flags.pipeline)} when resuming Run ${targetRun.id} (original pipeline: ${JSON.stringify(targetRun.pipelineName)}).`,
    };
  }

  const selectedPipeline = Object.hasOwn(
    options.config.pipelines,
    targetRun.pipelineName
  )
    ? options.config.pipelines[targetRun.pipelineName]
    : undefined;

  if (selectedPipeline === undefined) {
    return {
      ok: false,
      error: `Cannot resume Run ${targetRun.id}: pipeline ${JSON.stringify(targetRun.pipelineName)} no longer exists in hopper.json.`,
    };
  }

  if (selectedPipeline.conversation !== targetRun.conversation) {
    return {
      ok: false,
      error: `Cannot resume Run ${targetRun.id}: pipeline ${JSON.stringify(targetRun.pipelineName)} changed Conversation Mode from "${targetRun.conversation}" to "${selectedPipeline.conversation}".`,
    };
  }

  const workspaceResult = resolveResumeWorkspacePlan(
    options,
    targetRun,
    rootRun
  );

  if (!workspaceResult.ok) {
    return workspaceResult;
  }

  const startStepResult = resolveAutoStartStepName(
    targetRun,
    selectedPipeline,
    workspaceResult.workspace
  );

  if (!startStepResult.ok) {
    return startStepResult;
  }

  const startStepExists = selectedPipeline.steps.some(
    (step) => step.name === startStepResult.startStepName
  );

  if (!startStepExists) {
    return {
      ok: false,
      error: `Cannot resume Run ${targetRun.id}: resume step ${JSON.stringify(startStepResult.startStepName)} no longer exists in pipeline ${JSON.stringify(targetRun.pipelineName)}.`,
    };
  }

  return {
    ok: true,
    plan: {
      targetRun,
      lineage: options.lineage,
      selectedPipelineName: targetRun.pipelineName,
      selectedPipeline,
      startStepName: startStepResult.startStepName,
      workspace: workspaceResult.workspace,
    },
  };
};

const reconstructCommandExecutionResult = (
  attempt: RunCommandAttempt
): CommandExecutionResult | null => {
  const { outcome } = attempt;

  if (outcome.status === "running") {
    return null;
  }

  if (outcome.status === "succeeded") {
    return {
      ok: true,
      status: "succeeded",
      command: attempt.command,
      exitCode: 0,
      stdout: outcome.stdout.text,
      stderr: outcome.stderr.text,
    };
  }

  if (outcome.status === "failed") {
    return {
      ok: false,
      status: "failed",
      command: attempt.command,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      stdout: outcome.stdout.text,
      stderr: outcome.stderr.text,
    };
  }

  if (outcome.status === "timed_out") {
    return {
      ok: false,
      status: "timed_out",
      command: attempt.command,
      timeoutSeconds: outcome.timeoutSeconds,
      stdout: outcome.stdout.text,
      stderr: outcome.stderr.text,
    };
  }

  if (outcome.status === "interrupted") {
    return {
      ok: false,
      status: "interrupted",
      command: attempt.command,
      stdout: outcome.stdout.text,
      stderr: outcome.stderr.text,
    };
  }

  return {
    ok: false,
    status: "error",
    command: attempt.command,
    errorMessage: outcome.errorMessage,
    stdout: outcome.stdout.text,
    stderr: outcome.stderr.text,
  };
};

const resolveStepAddToContext = (
  stepName: string,
  pipeline: Pipeline
): CommandAddToContext => {
  const step = pipeline.steps.find((candidate) => candidate.name === stepName);

  if (step?.type === "command") {
    return step.addToContext;
  }

  return DEFAULT_FALLBACK_COMMAND_CONTEXT;
};

const reconstructCommandStepEntry = (
  step: RunStep,
  pipeline: Pipeline,
  redactor: SecretRedactor
): RunContextEntry | null => {
  if (step.detail.stepType !== "command") {
    return null;
  }

  const lastAttempt = step.detail.attempts.at(-1);

  if (lastAttempt === undefined) {
    return null;
  }

  const commandResult = reconstructCommandExecutionResult(lastAttempt);

  if (commandResult === null) {
    return null;
  }

  return createCommandRunContextEntry({
    stepName: step.stepName,
    visit: step.visit,
    attempts: step.detail.attempts.length,
    addToContext: resolveStepAddToContext(step.stepName, pipeline),
    result: commandResult,
    redactor,
  });
};

const reconstructPromptStepEntry = (
  step: RunStep,
  redactor: SecretRedactor
): RunContextEntry | null => {
  if (
    step.detail.stepType !== "prompt" ||
    step.detail.summarization?.status !== "succeeded"
  ) {
    return null;
  }

  const resolvedRounds: PromptRunContextAgentQuestionRoundInput[] = [];

  for (const round of step.detail.agentQuestions) {
    if (round.outcome === "answered" || round.outcome === "declined") {
      resolvedRounds.push({
        round: round.round,
        questions: round.questions.map((question) => ({
          prompt: question.prompt,
          answer: question.answer,
        })),
      });
    }
  }

  return createPromptRunContextEntry({
    stepName: step.stepName,
    visit: step.visit,
    summary: step.detail.summarization.summary.text,
    agentQuestions: resolvedRounds,
    redactor,
  });
};

const findLatestSharedConversationId = (
  lineage: readonly RunWithSteps[]
): string | null => {
  for (let runIndex = lineage.length - 1; runIndex >= 0; runIndex -= 1) {
    const run = lineage[runIndex];

    if (run === undefined) {
      continue;
    }

    if (run.sharedConversationId !== null) {
      return run.sharedConversationId;
    }

    for (let stepIndex = run.steps.length - 1; stepIndex >= 0; stepIndex -= 1) {
      const step = run.steps[stepIndex];

      if (step === undefined) {
        continue;
      }

      if (
        step.detail.stepType === "prompt" &&
        step.detail.conversationId !== null
      ) {
        return step.detail.conversationId;
      }

      if (step.detail.stepType === "command") {
        for (
          let attemptIndex = step.detail.attempts.length - 1;
          attemptIndex >= 0;
          attemptIndex -= 1
        ) {
          const handler = step.detail.attempts[attemptIndex]?.outcomeHandler;

          if (
            handler?.handlerAction === "prompt" &&
            handler.conversationId !== null
          ) {
            return handler.conversationId;
          }
        }
      }
    }
  }

  return null;
};

const commandStepDeliveredToShared = (step: RunStep): boolean => {
  if (step.detail.stepType !== "command") {
    return false;
  }

  const lastAttempt = step.detail.attempts.at(-1);
  const { transition } = step.detail;

  return (
    lastAttempt?.outcomeHandler?.handlerAction === "prompt" &&
    lastAttempt.outcomeHandler.status === "succeeded" &&
    (transition?.action === "continue" || transition?.action === "jump")
  );
};

const commandStepHadAnySucceededPromptHandler = (step: RunStep): boolean => {
  if (step.detail.stepType !== "command") {
    return false;
  }

  return step.detail.attempts.some(
    (attempt) =>
      attempt.outcomeHandler?.handlerAction === "prompt" &&
      attempt.outcomeHandler.status === "succeeded"
  );
};

export const reconstructResumeInitialState = (
  options: ReconstructResumeInitialStateOptions
): PipelineInitialState => {
  const { lineage, pipeline, startStepName, redactor } = options;

  if (
    pipeline.conversation === "shared" &&
    pipeline.steps[0]?.name === startStepName
  ) {
    return {
      startStepName,
      runContext: [],
      sharedConversationId: null,
      sharedDeliveredCursor: 0,
      stepVisitCounts: new Map<string, number>(),
    };
  }

  const runContext: RunContextEntry[] = [];
  const stepVisitCounts = new Map<string, number>();
  let sharedDeliveredCursor = 0;

  for (const run of lineage) {
    for (const step of run.steps) {
      if (step.status !== "succeeded") {
        if (
          pipeline.conversation === "shared" &&
          commandStepHadAnySucceededPromptHandler(step)
        ) {
          sharedDeliveredCursor = runContext.length;
        }

        continue;
      }

      stepVisitCounts.set(
        step.stepName,
        (stepVisitCounts.get(step.stepName) ?? 0) + 1
      );

      if (pipeline.conversation === "isolated") {
        const entry =
          step.detail.stepType === "prompt"
            ? reconstructPromptStepEntry(step, redactor)
            : reconstructCommandStepEntry(step, pipeline, redactor);

        if (entry !== null) {
          runContext.push(entry);
        }

        continue;
      }

      if (step.detail.stepType === "prompt") {
        sharedDeliveredCursor = runContext.length;
        continue;
      }

      if (commandStepHadAnySucceededPromptHandler(step)) {
        sharedDeliveredCursor = runContext.length;
      }

      const commandEntry = reconstructCommandStepEntry(
        step,
        pipeline,
        redactor
      );

      if (commandEntry !== null) {
        runContext.push(commandEntry);
      }

      if (commandStepDeliveredToShared(step)) {
        sharedDeliveredCursor = runContext.length;
      }
    }
  }

  if (pipeline.conversation === "isolated") {
    return {
      startStepName,
      runContext,
      sharedConversationId: null,
      sharedDeliveredCursor: 0,
      stepVisitCounts,
    };
  }

  const sharedConversationId = findLatestSharedConversationId(lineage);

  return {
    startStepName,
    runContext,
    sharedConversationId,
    sharedDeliveredCursor:
      sharedConversationId === null ? 0 : sharedDeliveredCursor,
    stepVisitCounts,
  };
};
