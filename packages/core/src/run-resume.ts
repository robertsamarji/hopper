import { existsSync } from "node:fs";

import type { CommandExecutionResult } from "./command-runner.ts";
import type { GitHubOriginRepo } from "./github-validation.ts";
import type {
  CommandAddToContext,
  HopperConfig,
  Pipeline,
  WorkspaceWorktree,
} from "./hopper-config-schema.ts";
import type {
  PipelineInitialState,
  ResumeSummarizationOnlyState,
} from "./pipeline-runner.ts";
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
  RunAgentQuestionRound,
  RunCommandAttempt,
  RunConversationMode,
  RunStep,
  RunWithSteps,
  RunWorkspaceMode,
} from "./run-store.ts";
import { resolveLegacyWorktreePath } from "./workspace.ts";

export interface ResumeWorkspaceFlagInput {
  pipeline?: string;
  fromStep?: string;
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
  isExplicitFromStep: boolean;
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
  truncateBeforeStartStep?: boolean;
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

  const allRunsHaveZeroSteps =
    targetRun.status !== "succeeded" &&
    options.lineage.every((run) => run.steps.length === 0);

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

  const explicitFromStep = options.flags.fromStep;
  let startStepName: string;
  let isExplicitFromStep: boolean;

  if (explicitFromStep === undefined) {
    const startStepResult = resolveAutoStartStepName(
      targetRun,
      selectedPipeline,
      workspaceResult.workspace
    );

    if (!startStepResult.ok) {
      return startStepResult;
    }

    ({ startStepName } = startStepResult);
    isExplicitFromStep = false;
  } else {
    startStepName = explicitFromStep;
    isExplicitFromStep = true;
  }

  const startStepExists = selectedPipeline.steps.some(
    (step) => step.name === startStepName
  );

  if (!startStepExists) {
    return {
      ok: false,
      error: isExplicitFromStep
        ? `Cannot resume Run ${targetRun.id}: step ${JSON.stringify(startStepName)} does not exist in pipeline ${JSON.stringify(targetRun.pipelineName)}.`
        : `Cannot resume Run ${targetRun.id}: resume step ${JSON.stringify(startStepName)} no longer exists in pipeline ${JSON.stringify(targetRun.pipelineName)}.`,
    };
  }

  return {
    ok: true,
    plan: {
      targetRun,
      lineage: options.lineage,
      selectedPipelineName: targetRun.pipelineName,
      selectedPipeline,
      startStepName,
      isExplicitFromStep,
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

const extractResolvedAgentQuestionRounds = (
  agentQuestions: readonly RunAgentQuestionRound[]
): PromptRunContextAgentQuestionRoundInput[] => {
  const resolvedRounds: PromptRunContextAgentQuestionRoundInput[] = [];

  for (const round of agentQuestions) {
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

  return resolvedRounds;
};

const reconstructPromptStepEntry = (
  step: RunStep,
  pipeline: Pipeline,
  redactor: SecretRedactor
): RunContextEntry | null => {
  if (step.detail.stepType !== "prompt") {
    return null;
  }

  const pipelineStep = pipeline.steps.find(
    (candidate) => candidate.name === step.stepName
  );

  const addToContext =
    pipelineStep?.type === "prompt" ? pipelineStep.addToContext : undefined;

  const effectiveAddToContextMode =
    pipelineStep?.type === "prompt"
      ? (addToContext?.mode ?? "none")
      : undefined;

  let summary: string | null = null;
  let maxChars: number | undefined;

  if (addToContext?.mode === "response") {
    if (step.detail.response !== null) {
      summary = step.detail.response.text;
      ({ maxChars } = addToContext);
    }
  } else if (
    effectiveAddToContextMode !== "none" &&
    step.detail.summarization?.status === "succeeded"
  ) {
    summary = step.detail.summarization.summary.text;
  }

  if (summary === null) {
    return null;
  }

  return createPromptRunContextEntry({
    stepName: step.stepName,
    visit: step.visit,
    summary,
    maxChars,
    agentQuestions: extractResolvedAgentQuestionRounds(
      step.detail.agentQuestions
    ),
    redactor,
  });
};

const extractSummarizationResumeTarget = (
  targetRun: RunWithSteps,
  detail: Extract<RunStep["detail"], { stepType: "prompt" }>
): { conversationId: string; responseText: string } | null => {
  if (
    detail.conversationId === null ||
    detail.response === null ||
    detail.failure !== null
  ) {
    return null;
  }

  const summarizationStatus = detail.summarization?.status;

  const stoppedDuringSummarization =
    targetRun.failure?.kind === "prompt-summarization-failed" ||
    targetRun.status === "interrupted" ||
    summarizationStatus === "failed" ||
    summarizationStatus === "interrupted" ||
    summarizationStatus === "running";

  if (!stoppedDuringSummarization) {
    return null;
  }

  return {
    conversationId: detail.conversationId,
    responseText: detail.response.text,
  };
};

const resolveResumeSummarizationOnly = (
  lineage: readonly RunWithSteps[],
  pipeline: Pipeline,
  startStepName: string
): ResumeSummarizationOnlyState | null => {
  const pipelineStep = pipeline.steps.find(
    (step) => step.name === startStepName
  );

  if (
    pipelineStep?.type !== "prompt" ||
    pipelineStep.addToContext?.mode !== "summarize"
  ) {
    return null;
  }

  const targetRun = lineage.at(-1);
  const lastStep = targetRun?.steps.at(-1);

  if (
    targetRun === undefined ||
    lastStep === undefined ||
    lastStep.stepName !== startStepName ||
    lastStep.status === "succeeded" ||
    lastStep.detail.stepType !== "prompt"
  ) {
    return null;
  }

  const { detail } = lastStep;
  const target = extractSummarizationResumeTarget(targetRun, detail);

  if (target === null) {
    return null;
  }

  return {
    stepName: startStepName,
    conversationId: target.conversationId,
    response: target.responseText,
    stderr: detail.stderr?.text ?? "",
    includedPreamble: detail.includedPreamble ?? true,
    humanWaitMs: detail.humanWaitMs,
    activeExecutionMs: detail.activeExecutionMs ?? 0,
    resolvedRounds: extractResolvedAgentQuestionRounds(detail.agentQuestions),
  };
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
        (step.detail.conversation ?? run.conversation) === "shared" &&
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

const isStepAtOrAfterCutoff = (
  stepName: string,
  cutoffStepName: string,
  stepIndexByName: ReadonlyMap<string, number>
): boolean => {
  if (stepName === cutoffStepName) {
    return true;
  }

  const cutoffIndex = stepIndexByName.get(cutoffStepName);
  const stepIndex = stepIndexByName.get(stepName);

  return (
    cutoffIndex !== undefined &&
    stepIndex !== undefined &&
    stepIndex >= cutoffIndex
  );
};

interface EffectiveLineageStep {
  step: RunStep;
  runConversation: RunConversationMode;
}

const collectEffectiveLineageSteps = (
  lineage: readonly RunWithSteps[],
  pipeline: Pipeline,
  startStepName: string,
  truncateBeforeStartStep: boolean
): EffectiveLineageStep[] => {
  const stepIndexByName = new Map<string, number>();

  for (const [index, step] of pipeline.steps.entries()) {
    stepIndexByName.set(step.name, index);
  }

  const collected: EffectiveLineageStep[] = [];

  for (const [runIndex, run] of lineage.entries()) {
    const nextRun = lineage[runIndex + 1];
    const childStartStep = nextRun?.resumedFromStep ?? null;

    const lastStep = run.steps.at(-1);

    const endedAtChildStartStep =
      childStartStep !== null &&
      lastStep !== undefined &&
      lastStep.stepName === childStartStep &&
      lastStep.status !== "succeeded";

    const truncateAncestorAt =
      childStartStep !== null && !endedAtChildStartStep ? childStartStep : null;

    for (const step of run.steps) {
      if (
        truncateAncestorAt !== null &&
        isStepAtOrAfterCutoff(
          step.stepName,
          truncateAncestorAt,
          stepIndexByName
        )
      ) {
        break;
      }

      if (
        truncateBeforeStartStep &&
        isStepAtOrAfterCutoff(step.stepName, startStepName, stepIndexByName)
      ) {
        return collected;
      }

      collected.push({ step, runConversation: run.conversation });
    }
  }

  return collected;
};

const buildResumeInitialState = (params: {
  lineage: readonly RunWithSteps[];
  pipeline: Pipeline;
  startStepName: string;
  truncateBeforeStartStep: boolean;
  runContext: readonly RunContextEntry[];
  sharedConversationId: string | null;
  sharedDeliveredCursor: number;
  stepVisitCounts: ReadonlyMap<string, number>;
}): PipelineInitialState => {
  const resumeSummarizationOnly = params.truncateBeforeStartStep
    ? null
    : resolveResumeSummarizationOnly(
        params.lineage,
        params.pipeline,
        params.startStepName
      );

  const state: PipelineInitialState = {
    startStepName: params.startStepName,
    runContext: params.runContext,
    sharedConversationId: params.sharedConversationId,
    sharedDeliveredCursor: params.sharedDeliveredCursor,
    stepVisitCounts: params.stepVisitCounts,
  };

  if (resumeSummarizationOnly !== null) {
    state.resumeSummarizationOnly = resumeSummarizationOnly;
  }

  return state;
};

interface ResumeReplayAccumulator {
  runContext: RunContextEntry[];
  stepVisitCounts: Map<string, number>;
  sharedDeliveredCursor: number;
}

const applyEffectiveStepToResumeState = (
  acc: ResumeReplayAccumulator,
  { step, runConversation }: EffectiveLineageStep,
  pipeline: Pipeline,
  redactor: SecretRedactor
): void => {
  const isSharedPipeline = pipeline.conversation === "shared";

  if (step.status !== "succeeded") {
    if (isSharedPipeline && commandStepHadAnySucceededPromptHandler(step)) {
      acc.sharedDeliveredCursor = acc.runContext.length;
    }

    return;
  }

  acc.stepVisitCounts.set(
    step.stepName,
    (acc.stepVisitCounts.get(step.stepName) ?? 0) + 1
  );

  if (step.detail.stepType === "prompt") {
    const promptEntry = reconstructPromptStepEntry(step, pipeline, redactor);

    if (promptEntry !== null) {
      acc.runContext.push(promptEntry);
    }

    if (
      isSharedPipeline &&
      (step.detail.conversation ?? runConversation) === "shared"
    ) {
      acc.sharedDeliveredCursor = acc.runContext.length;
    }

    return;
  }

  if (isSharedPipeline && commandStepHadAnySucceededPromptHandler(step)) {
    acc.sharedDeliveredCursor = acc.runContext.length;
  }

  const commandEntry = reconstructCommandStepEntry(step, pipeline, redactor);

  if (commandEntry !== null) {
    acc.runContext.push(commandEntry);
  }

  if (isSharedPipeline && commandStepDeliveredToShared(step)) {
    acc.sharedDeliveredCursor = acc.runContext.length;
  }
};

export const reconstructResumeInitialState = (
  options: ReconstructResumeInitialStateOptions
): PipelineInitialState => {
  const {
    lineage,
    pipeline,
    startStepName,
    truncateBeforeStartStep = false,
    redactor,
  } = options;

  if (
    pipeline.conversation === "shared" &&
    pipeline.steps[0]?.name === startStepName
  ) {
    return buildResumeInitialState({
      lineage,
      pipeline,
      startStepName,
      truncateBeforeStartStep,
      runContext: [],
      sharedConversationId: null,
      sharedDeliveredCursor: 0,
      stepVisitCounts: new Map<string, number>(),
    });
  }

  const acc: ResumeReplayAccumulator = {
    runContext: [],
    stepVisitCounts: new Map<string, number>(),
    sharedDeliveredCursor: 0,
  };

  const effectiveSteps = collectEffectiveLineageSteps(
    lineage,
    pipeline,
    startStepName,
    truncateBeforeStartStep
  );

  for (const effectiveStep of effectiveSteps) {
    applyEffectiveStepToResumeState(acc, effectiveStep, pipeline, redactor);
  }

  const sharedConversationId =
    pipeline.conversation === "shared"
      ? findLatestSharedConversationId(lineage)
      : null;

  return buildResumeInitialState({
    lineage,
    pipeline,
    startStepName,
    truncateBeforeStartStep,
    runContext: acc.runContext,
    sharedConversationId,
    sharedDeliveredCursor:
      sharedConversationId === null ? 0 : acc.sharedDeliveredCursor,
    stepVisitCounts: acc.stepVisitCounts,
  });
};
