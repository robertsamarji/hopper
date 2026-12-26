import {
  checkAgyAuthStatus,
  DEFAULT_AGY_TIMEOUT_MS,
  defaultAgyProcessRunner,
  detectAgyCli,
} from "../external-cli.ts";
import type {
  AgyAuthStatus,
  AgyCliStatus,
  AgyProcessResult,
  AgyProcessRunner,
  BinaryLookup,
  CheckAgyAuthStatusOptions,
  DetectAgyCliOptions,
  FileExistsCheck,
} from "../external-cli.ts";
import { parseAgyModelsOutput } from "../hopper-config-preflight.ts";
import type { AgyModelCatalogEntry } from "../hopper-config-preflight.ts";
import { HOPPER_CONFIG_FILENAME } from "../hopper-config-schema.ts";
import { resolveHopperConfigLocation } from "../hopper-config.ts";
import type { HopperConfigLocation } from "../hopper-config.ts";
import {
  AbortableProcessInterruptedError,
  isAnySignalAborted,
} from "../process-group.ts";
import {
  buildStarterConfig,
  getStarterConfigPromptAssets,
  resolveStarterDefaultPipeline,
  STARTER_CONFIG_DEFAULT_PIPELINE,
  STARTER_CONFIG_ISOLATED_PIPELINE,
  STARTER_CONFIG_SHARED_PIPELINE,
} from "./builder.ts";
import type {
  BuiltStarterConfig,
  StarterConfigPipelineName,
} from "./builder.ts";
import { detectStarterConfigScripts } from "./scripts.ts";
import type { StarterConfigScriptDetectionResult } from "./scripts.ts";
import {
  inspectStarterConfigWriteTargets,
  STARTER_CONFIG_FORCE_HINT,
  writeStarterConfigFiles,
} from "./writer.ts";
import type {
  StarterConfigFilesystemAdapter,
  StarterConfigWritePlanEntry,
} from "./writer.ts";

const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_CANCELLED = 130;

const AGY_SETUP_HINT =
  "Run `hopper setup` or `agy login` to configure Antigravity CLI, then retry.";

const AGY_MODELS_HINT = "Run `agy models` to see available model slugs.";

const DEFAULT_PIPELINE_ACCEPTED_HINT = `Accepted values: isolated, ${STARTER_CONFIG_ISOLATED_PIPELINE}, shared, ${STARTER_CONFIG_SHARED_PIPELINE}.`;

const DEFAULT_PIPELINE_TRADEOFFS_BLOCK = [
  "Choose your default Pipeline (both are added to hopper.json; switch anytime via defaultPipeline or --pipeline):",
  `  - ${STARTER_CONFIG_ISOLATED_PIPELINE} (isolated): Fresh agent conversation per Step with a Summarizer forwarding Run Context. Best isolation against context drift and predictable per-step context size; slower and uses more tokens across the Run.`,
  `  - ${STARTER_CONFIG_SHARED_PIPELINE} (shared): One shared conversation across the Run, while code-review spawns two parallel fresh read-only sub-agents (standards + spec) and verify spawns a fresh sub-agent to verify and fix defects. Faster and uses fewer tokens with full working memory; relies on agy auto-compaction on long Runs.`,
].join("\n");

const DEFAULT_PIPELINE_SELECT_OPTIONS: StarterConfigSelectOption[] = [
  {
    label: "Isolated (recommended)",
    value: STARTER_CONFIG_ISOLATED_PIPELINE,
    hint: "fresh conversation per Step",
  },
  {
    label: "Shared",
    value: STARTER_CONFIG_SHARED_PIPELINE,
    hint: "shared conversation + fresh review/verify sub-agents",
  },
];

export interface StarterConfigSelectOption {
  label: string;
  value: string;
  hint?: string;
  disabled?: boolean;
}

export interface StarterConfigScaffoldPrompt {
  select: (
    message: string,
    options: { options: StarterConfigSelectOption[]; default?: string }
  ) => Promise<string>;
}

export interface ScaffoldStarterConfigOptions {
  cwd?: string;
  dryRun?: boolean;
  force?: boolean;
  interactive?: boolean;
  defaultPipeline?: string;
  model?: string;
  summarizerModel?: string;
  agyReadiness?: "check" | "ready";
  agyTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  signal?: AbortSignal;
  prompt?: StarterConfigScaffoldPrompt;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  resolveConfigLocation?: (cwd: string) => Promise<HopperConfigLocation>;
  detectAgy?: (options?: DetectAgyCliOptions) => Promise<AgyCliStatus>;
  checkAuth?: (options?: CheckAgyAuthStatusOptions) => Promise<AgyAuthStatus>;
  runAgyProcess?: AgyProcessRunner;
  which?: BinaryLookup;
  fileExists?: FileExistsCheck;
  readPackageJsonFile?: (filePath: string) => Promise<string>;
  fs?: Partial<StarterConfigFilesystemAdapter>;
  tempId?: () => string;
}

export type ScaffoldStarterConfigFailureReason =
  | "agy-unavailable"
  | "invalid-default-pipeline"
  | "invalid-model"
  | "prompt-unavailable"
  | "unsafe-parent"
  | "unsafe-targets"
  | "inspect-failed"
  | "conflicts"
  | "write-failed";

export interface ScaffoldStarterConfigSuccess {
  ok: true;
  exitCode: 0;
  dryRun: boolean;
  projectRoot: string;
  configPath: string;
  defaultPipeline: StarterConfigPipelineName;
  primaryModel: string;
  summarizerModel: string;
  plan: readonly StarterConfigWritePlanEntry[];
  scriptDetection: StarterConfigScriptDetectionResult;
}

export interface ScaffoldStarterConfigCancelled {
  ok: false;
  cancelled: true;
  exitCode: 130;
}

export interface ScaffoldStarterConfigFailure {
  ok: false;
  cancelled: false;
  exitCode: 1;
  reason: ScaffoldStarterConfigFailureReason;
  message: string;
  hint?: string;
}

export type ScaffoldStarterConfigResult =
  | ScaffoldStarterConfigSuccess
  | ScaffoldStarterConfigCancelled
  | ScaffoldStarterConfigFailure;

export interface FormatStarterConfigSummaryInput {
  dryRun: boolean;
  projectRoot: string;
  defaultPipeline: StarterConfigPipelineName;
  primaryModel: string;
  summarizerModel: string;
  plan: readonly StarterConfigWritePlanEntry[];
  scriptDetection: StarterConfigScriptDetectionResult;
}

interface LiveAgyCatalog {
  models: readonly AgyModelCatalogEntry[];
  slugs: ReadonlySet<string>;
}

type LiveAgyDiscoveryResult =
  | { ok: true; catalog: LiveAgyCatalog }
  | ScaffoldStarterConfigCancelled
  | ScaffoldStarterConfigFailure;

type DefaultPipelineResolutionResult =
  | { ok: true; defaultPipeline: StarterConfigPipelineName }
  | ScaffoldStarterConfigCancelled
  | ScaffoldStarterConfigFailure;

type ModelResolutionResult =
  | { ok: true; primaryModel: string; summarizerModel: string }
  | ScaffoldStarterConfigCancelled
  | ScaffoldStarterConfigFailure;

const defaultStdout = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const defaultStderr = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

const createFailure = (
  reason: ScaffoldStarterConfigFailureReason,
  message: string,
  hint?: string
): ScaffoldStarterConfigFailure => {
  const failure: ScaffoldStarterConfigFailure = {
    ok: false,
    cancelled: false,
    exitCode: EXIT_FAILURE,
    reason,
    message,
  };

  if (hint !== undefined) {
    failure.hint = hint;
  }

  return failure;
};

const emitFailure = (
  stderr: (line: string) => void,
  failure: ScaffoldStarterConfigFailure
): ScaffoldStarterConfigFailure => {
  stderr(failure.message);

  if (failure.hint !== undefined) {
    stderr(failure.hint);
  }

  return failure;
};

const emitConflictFailure = (
  stderr: (line: string) => void,
  conflicts: readonly string[]
): ScaffoldStarterConfigFailure => {
  const conflictLines = conflicts.map((relativePath) => `  - ${relativePath}`);

  const message = [
    "Existing Starter Config file(s) already exist:",
    ...conflictLines,
  ].join("\n");

  stderr(message);
  stderr(STARTER_CONFIG_FORCE_HINT);

  return createFailure("conflicts", message, STARTER_CONFIG_FORCE_HINT);
};

const createPlaceholderManifest = () => [
  ...getStarterConfigPromptAssets().map((asset) => ({
    relativePath: asset.relativePath,
    content: asset.content,
    kind: "prompt" as const,
  })),
  {
    relativePath: HOPPER_CONFIG_FILENAME,
    content: "",
    kind: "config" as const,
  },
];

const ensureAgyCliAndAuthReady = async (
  options: ScaffoldStarterConfigOptions,
  env: NodeJS.ProcessEnv,
  timeoutMs: number
): Promise<
  { ok: true } | ScaffoldStarterConfigCancelled | ScaffoldStarterConfigFailure
> => {
  if (options.agyReadiness === "ready") {
    return { ok: true };
  }

  if (isAnySignalAborted(options.signal)) {
    return { ok: false, cancelled: true, exitCode: EXIT_CANCELLED };
  }

  const detectAgy = options.detectAgy ?? detectAgyCli;

  const cliStatus = await detectAgy({
    which: options.which,
    homeDir: options.homeDir,
    fileExists: options.fileExists,
  });

  if (isAnySignalAborted(options.signal)) {
    return { ok: false, cancelled: true, exitCode: EXIT_CANCELLED };
  }

  if (cliStatus.status === "missing") {
    return createFailure(
      "agy-unavailable",
      "`agy` CLI is not installed or not found on PATH.",
      `${cliStatus.installHint}. ${AGY_SETUP_HINT}`
    );
  }

  if (cliStatus.status === "off-path") {
    return createFailure(
      "agy-unavailable",
      `\`agy\` CLI was found at ${cliStatus.detectedPath} but is not on PATH.`,
      `${cliStatus.pathHint}. ${AGY_SETUP_HINT}`
    );
  }

  const checkAuth = options.checkAuth ?? checkAgyAuthStatus;

  const authStatus = await checkAuth({
    env,
    timeoutMs,
    signal: options.signal,
    runProcess: options.runAgyProcess,
  });

  if (
    authStatus.status === "interrupted" ||
    isAnySignalAborted(options.signal)
  ) {
    return { ok: false, cancelled: true, exitCode: EXIT_CANCELLED };
  }

  if (authStatus.status === "outdated") {
    return createFailure(
      "agy-unavailable",
      `\`agy\` CLI is outdated: ${authStatus.detail}`,
      `${authStatus.upgradeHint}. ${AGY_SETUP_HINT}`
    );
  }

  if (authStatus.status === "unauthenticated") {
    return createFailure(
      "agy-unavailable",
      `\`agy\` CLI is not signed in: ${authStatus.detail}`,
      AGY_SETUP_HINT
    );
  }

  if (authStatus.status === "error") {
    return createFailure(
      "agy-unavailable",
      `Failed to verify \`agy\` authentication: ${authStatus.detail}`,
      AGY_SETUP_HINT
    );
  }

  return { ok: true };
};

const discoverLiveAgyModels = async (
  options: ScaffoldStarterConfigOptions
): Promise<LiveAgyDiscoveryResult> => {
  if (isAnySignalAborted(options.signal)) {
    return { ok: false, cancelled: true, exitCode: EXIT_CANCELLED };
  }

  const env = options.env ?? process.env;
  const timeoutMs = options.agyTimeoutMs ?? DEFAULT_AGY_TIMEOUT_MS;

  const readiness = await ensureAgyCliAndAuthReady(options, env, timeoutMs);

  if (!readiness.ok) {
    return readiness;
  }

  const runProcess = options.runAgyProcess ?? defaultAgyProcessRunner;
  let modelsResult: AgyProcessResult;

  try {
    modelsResult = await runProcess(["agy", "models"], {
      env,
      timeoutMs,
      signal: options.signal,
    });
  } catch (error) {
    if (
      isAnySignalAborted(options.signal) ||
      error instanceof AbortableProcessInterruptedError
    ) {
      return { ok: false, cancelled: true, exitCode: EXIT_CANCELLED };
    }

    const detail = error instanceof Error ? error.message : String(error);

    return createFailure(
      "agy-unavailable",
      `Failed to run \`agy models\`: ${detail}`,
      AGY_SETUP_HINT
    );
  }

  if (isAnySignalAborted(options.signal)) {
    return { ok: false, cancelled: true, exitCode: EXIT_CANCELLED };
  }

  if (modelsResult.exitCode !== 0) {
    const detail = [modelsResult.stderr.trim(), modelsResult.stdout.trim()]
      .filter((part) => part.length > 0)
      .join("\n");

    return createFailure(
      "agy-unavailable",
      detail.length > 0
        ? `\`agy models\` failed with exit code ${modelsResult.exitCode}: ${detail}`
        : `\`agy models\` failed with exit code ${modelsResult.exitCode}.`,
      AGY_SETUP_HINT
    );
  }

  const parsed = parseAgyModelsOutput(modelsResult.stdout);

  if (!parsed.ok || parsed.models.length === 0) {
    const reason = parsed.ok
      ? "`agy models` returned no available models."
      : parsed.reason;

    return createFailure("agy-unavailable", reason, AGY_SETUP_HINT);
  }

  return {
    ok: true,
    catalog: {
      models: parsed.models,
      slugs: parsed.slugs,
    },
  };
};

const validateExplicitModelSlug = (
  roleLabel: "Primary" | "Summarizer",
  flagName: "--model" | "--summarizer-model",
  slug: string,
  catalog: LiveAgyCatalog
): ScaffoldStarterConfigFailure | null => {
  if (catalog.slugs.has(slug)) {
    return null;
  }

  const available = catalog.models.map((entry) => entry.slug).join(", ");

  return createFailure(
    "invalid-model",
    `Unknown ${roleLabel} model slug ${JSON.stringify(slug)} from ${flagName} (matching is exact and case-sensitive).`,
    `${AGY_MODELS_HINT} Available: ${available}.`
  );
};

export const validateDefaultPipelineOption = (
  value: string
):
  | { ok: true; defaultPipeline: StarterConfigPipelineName }
  | { ok: false; failure: ScaffoldStarterConfigFailure } => {
  const resolved = resolveStarterDefaultPipeline(value);

  if (resolved !== null) {
    return { ok: true, defaultPipeline: resolved };
  }

  return {
    ok: false,
    failure: createFailure(
      "invalid-default-pipeline",
      `Invalid default Pipeline ${JSON.stringify(value)} (matching is exact and case-sensitive).`,
      DEFAULT_PIPELINE_ACCEPTED_HINT
    ),
  };
};

const promptSelect = async (input: {
  message: string;
  selectOptions: StarterConfigSelectOption[];
  defaultValue: string;
  prompt: StarterConfigScaffoldPrompt;
  signal?: AbortSignal;
}): Promise<{ ok: true; value: string } | ScaffoldStarterConfigCancelled> => {
  if (isAnySignalAborted(input.signal)) {
    return { ok: false, cancelled: true, exitCode: EXIT_CANCELLED };
  }

  try {
    const value = await input.prompt.select(input.message, {
      options: input.selectOptions,
      default: input.defaultValue,
    });

    return { ok: true, value };
  } catch (error) {
    const cancelledByPrompt =
      error instanceof Error && error.name === "PromptCancelledError";

    if (cancelledByPrompt || isAnySignalAborted(input.signal)) {
      return { ok: false, cancelled: true, exitCode: EXIT_CANCELLED };
    }

    throw error;
  }
};

const resolveStarterDefaultPipelineSelection = async (options: {
  interactive: boolean;
  prompt?: StarterConfigScaffoldPrompt;
  signal?: AbortSignal;
  stdout: (line: string) => void;
}): Promise<DefaultPipelineResolutionResult> => {
  if (!options.interactive) {
    return { ok: true, defaultPipeline: STARTER_CONFIG_DEFAULT_PIPELINE };
  }

  if (options.prompt === undefined) {
    return createFailure(
      "prompt-unavailable",
      "Interactive default Pipeline selection requires a prompt adapter.",
      "Pass --yes or --default-pipeline for non-interactive mode."
    );
  }

  options.stdout(DEFAULT_PIPELINE_TRADEOFFS_BLOCK);

  const selected = await promptSelect({
    message: "Select default Pipeline",
    selectOptions: DEFAULT_PIPELINE_SELECT_OPTIONS,
    defaultValue: STARTER_CONFIG_DEFAULT_PIPELINE,
    prompt: options.prompt,
    signal: options.signal,
  });

  if (!selected.ok) {
    return selected;
  }

  const validated = validateDefaultPipelineOption(selected.value);

  if (!validated.ok) {
    return validated.failure;
  }

  return { ok: true, defaultPipeline: validated.defaultPipeline };
};

const validateRequestedModels = (
  catalog: LiveAgyCatalog,
  model?: string,
  summarizerModel?: string
): ScaffoldStarterConfigFailure | null => {
  if (model !== undefined) {
    const failure = validateExplicitModelSlug(
      "Primary",
      "--model",
      model,
      catalog
    );

    if (failure !== null) {
      return failure;
    }
  }

  if (summarizerModel !== undefined) {
    return validateExplicitModelSlug(
      "Summarizer",
      "--summarizer-model",
      summarizerModel,
      catalog
    );
  }

  return null;
};

const resolveInteractiveMultiModelSelection = async (
  catalog: LiveAgyCatalog,
  firstModel: AgyModelCatalogEntry,
  options: {
    model?: string;
    summarizerModel?: string;
    prompt?: StarterConfigScaffoldPrompt;
    signal?: AbortSignal;
  }
): Promise<ModelResolutionResult> => {
  const {
    model,
    summarizerModel: requestedSummarizer,
    prompt,
    signal,
  } = options;

  if (model !== undefined && requestedSummarizer !== undefined) {
    return {
      ok: true,
      primaryModel: model,
      summarizerModel: requestedSummarizer,
    };
  }

  if (prompt === undefined) {
    return createFailure(
      "prompt-unavailable",
      "Interactive model selection requires a prompt adapter.",
      "Pass --yes or explicit --model / --summarizer-model flags for non-interactive mode."
    );
  }

  const selectOptions: StarterConfigSelectOption[] = catalog.models.map(
    (entry) => ({
      label: entry.label,
      value: entry.slug,
      hint: entry.slug,
    })
  );

  let primaryModel = model;

  if (primaryModel === undefined) {
    const selected = await promptSelect({
      message: "Select Primary model",
      selectOptions,
      defaultValue: firstModel.slug,
      prompt,
      signal,
    });

    if (!selected.ok) {
      return selected;
    }

    primaryModel = selected.value;
  }

  let summarizerModel = requestedSummarizer;

  if (summarizerModel === undefined) {
    const selected = await promptSelect({
      message: `Select Summarizer model (used by ${STARTER_CONFIG_ISOLATED_PIPELINE})`,
      selectOptions,
      defaultValue: primaryModel,
      prompt,
      signal,
    });

    if (!selected.ok) {
      return selected;
    }

    summarizerModel = selected.value;
  }

  return {
    ok: true,
    primaryModel,
    summarizerModel,
  };
};

const resolveStarterConfigModels = async (
  catalog: LiveAgyCatalog,
  options: {
    interactive: boolean;
    model?: string;
    summarizerModel?: string;
    prompt?: StarterConfigScaffoldPrompt;
    signal?: AbortSignal;
    stdout: (line: string) => void;
  }
): Promise<ModelResolutionResult> => {
  const validationFailure = validateRequestedModels(
    catalog,
    options.model,
    options.summarizerModel
  );

  if (validationFailure !== null) {
    return validationFailure;
  }

  const [firstModel] = catalog.models;

  if (firstModel === undefined) {
    return createFailure(
      "agy-unavailable",
      "`agy models` returned no available models.",
      AGY_SETUP_HINT
    );
  }

  if (!options.interactive) {
    const primaryModel = options.model ?? firstModel.slug;
    const summarizerModel = options.summarizerModel ?? primaryModel;

    return { ok: true, primaryModel, summarizerModel };
  }

  if (catalog.models.length === 1) {
    const primaryModel = options.model ?? firstModel.slug;
    const summarizerModel = options.summarizerModel ?? firstModel.slug;

    if (options.model === undefined || options.summarizerModel === undefined) {
      options.stdout(
        `Auto-selected model (only available): ${firstModel.label} (${firstModel.slug})`
      );
    }

    return { ok: true, primaryModel, summarizerModel };
  }

  return await resolveInteractiveMultiModelSelection(
    catalog,
    firstModel,
    options
  );
};

export const formatStarterConfigSummary = (
  input: FormatStarterConfigSummaryInput
): string => {
  const header = input.dryRun
    ? `Starter Config dry run (${input.projectRoot}):`
    : `Starter Config created (${input.projectRoot}):`;

  const lines: string[] = [header, "  Files:"];

  for (const entry of input.plan) {
    const label = entry.action === "overwrite" ? "overwrite" : "create   ";
    lines.push(`    ${label} ${entry.relativePath}`);
  }

  const isolatedLabel =
    input.defaultPipeline === STARTER_CONFIG_ISOLATED_PIPELINE
      ? `${STARTER_CONFIG_ISOLATED_PIPELINE} (isolated) [default]`
      : `${STARTER_CONFIG_ISOLATED_PIPELINE} (isolated)`;

  const sharedLabel =
    input.defaultPipeline === STARTER_CONFIG_SHARED_PIPELINE
      ? `${STARTER_CONFIG_SHARED_PIPELINE} (shared) [default]`
      : `${STARTER_CONFIG_SHARED_PIPELINE} (shared)`;

  lines.push(
    "  Pipelines:",
    `    ${isolatedLabel}`,
    `    ${sharedLabel}`,
    "  Models:",
    `    Primary: ${input.primaryModel}`,
    `    Summarizer (isolated): ${input.summarizerModel}`,
    "  Commands:",
    `    check: ${input.scriptDetection.scripts.check.command} (${input.scriptDetection.scripts.check.source})`,
    `    typecheck: ${input.scriptDetection.scripts.typecheck.command} (${input.scriptDetection.scripts.typecheck.source})`,
    `    test: ${input.scriptDetection.scripts.test.command} (${input.scriptDetection.scripts.test.source})`
  );

  if (input.scriptDetection.warnings.length > 0) {
    lines.push("  Warnings:");

    for (const warning of input.scriptDetection.warnings) {
      lines.push(`    - ${warning}`);
    }
  }

  lines.push(
    "  Flow Filter: targets open issues with the `ready-for-agent` Label (edit `flow` in hopper.json to customize)."
  );

  return lines.join("\n");
};

interface ScaffoldExecutionInput {
  location: HopperConfigLocation;
  built: BuiltStarterConfig;
  defaultPipeline: StarterConfigPipelineName;
  primaryModel: string;
  summarizerModel: string;
  scriptDetection: StarterConfigScriptDetectionResult;
  force: boolean;
  fs?: Partial<StarterConfigFilesystemAdapter>;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

const finalizeScaffoldSuccess = (
  input: ScaffoldExecutionInput,
  resolved: {
    dryRun: boolean;
    projectRoot: string;
    plan: readonly StarterConfigWritePlanEntry[];
  }
): ScaffoldStarterConfigSuccess => {
  input.stdout(
    formatStarterConfigSummary({
      dryRun: resolved.dryRun,
      projectRoot: resolved.projectRoot,
      defaultPipeline: input.defaultPipeline,
      primaryModel: input.primaryModel,
      summarizerModel: input.summarizerModel,
      plan: resolved.plan,
      scriptDetection: input.scriptDetection,
    })
  );

  return {
    ok: true,
    exitCode: EXIT_OK,
    dryRun: resolved.dryRun,
    projectRoot: resolved.projectRoot,
    configPath: input.location.configPath,
    defaultPipeline: input.defaultPipeline,
    primaryModel: input.primaryModel,
    summarizerModel: input.summarizerModel,
    plan: resolved.plan,
    scriptDetection: input.scriptDetection,
  };
};

const executeDryRunScaffold = async (
  input: ScaffoldExecutionInput
): Promise<ScaffoldStarterConfigResult> => {
  const inspection = await inspectStarterConfigWriteTargets(
    input.location.projectRoot,
    input.built.manifest,
    { fs: input.fs }
  );

  if (!inspection.ok) {
    return emitFailure(
      input.stderr,
      createFailure(inspection.reason, inspection.message, inspection.hint)
    );
  }

  const successResult = finalizeScaffoldSuccess(input, {
    dryRun: true,
    projectRoot: inspection.projectRoot,
    plan: inspection.plan,
  });

  if (!input.force && inspection.conflicts.length > 0) {
    return emitConflictFailure(input.stderr, inspection.conflicts);
  }

  return successResult;
};

const executeWriteScaffold = async (
  input: ScaffoldExecutionInput & { tempId?: () => string }
): Promise<ScaffoldStarterConfigResult> => {
  const writeResult = await writeStarterConfigFiles(
    input.location.projectRoot,
    input.built.manifest,
    {
      force: input.force,
      fs: input.fs,
      tempId: input.tempId,
    }
  );

  if (!writeResult.ok) {
    if (writeResult.reason === "conflicts") {
      return emitConflictFailure(input.stderr, writeResult.conflicts);
    }

    if (
      writeResult.reason === "write-failed" &&
      writeResult.rollbackWarnings.length > 0
    ) {
      for (const warning of writeResult.rollbackWarnings) {
        input.stderr(`Rollback warning: ${warning}`);
      }
    }

    return emitFailure(
      input.stderr,
      createFailure(writeResult.reason, writeResult.message, writeResult.hint)
    );
  }

  return finalizeScaffoldSuccess(input, {
    dryRun: false,
    projectRoot: writeResult.projectRoot,
    plan: writeResult.written,
  });
};

const emitOrReturnCancellation = (
  stderr: (line: string) => void,
  result: ScaffoldStarterConfigCancelled | ScaffoldStarterConfigFailure
): ScaffoldStarterConfigCancelled | ScaffoldStarterConfigFailure =>
  result.cancelled ? result : emitFailure(stderr, result);

const resolveScaffoldLocationAndPreflight = async (params: {
  cwd: string;
  dryRun: boolean;
  force: boolean;
  signal?: AbortSignal;
  resolveConfigLocation?: (cwd: string) => Promise<HopperConfigLocation>;
  fs?: Partial<StarterConfigFilesystemAdapter>;
  stderr: (line: string) => void;
}): Promise<
  | { ok: true; location: HopperConfigLocation }
  | ScaffoldStarterConfigCancelled
  | ScaffoldStarterConfigFailure
> => {
  if (isAnySignalAborted(params.signal)) {
    return { ok: false, cancelled: true, exitCode: EXIT_CANCELLED };
  }

  const resolveLocation =
    params.resolveConfigLocation ?? resolveHopperConfigLocation;

  const location = await resolveLocation(params.cwd);

  const preflight = await inspectStarterConfigWriteTargets(
    location.projectRoot,
    createPlaceholderManifest(),
    { fs: params.fs }
  );

  if (!preflight.ok) {
    return emitFailure(
      params.stderr,
      createFailure(preflight.reason, preflight.message, preflight.hint)
    );
  }

  if (!params.dryRun && !params.force && preflight.conflicts.length > 0) {
    return emitConflictFailure(params.stderr, preflight.conflicts);
  }

  return { ok: true, location };
};

export const scaffoldStarterConfig = async (
  options: ScaffoldStarterConfigOptions = {}
): Promise<ScaffoldStarterConfigResult> => {
  const stdout = options.stdout ?? defaultStdout;
  const stderr = options.stderr ?? defaultStderr;

  let explicitDefaultPipeline: StarterConfigPipelineName | undefined;

  if (options.defaultPipeline !== undefined) {
    const validated = validateDefaultPipelineOption(options.defaultPipeline);

    if (!validated.ok) {
      return emitFailure(stderr, validated.failure);
    }

    explicitDefaultPipeline = validated.defaultPipeline;
  }

  const dryRun = options.dryRun ?? false;
  const force = options.force ?? false;
  const interactive = options.interactive ?? true;
  const cwd = options.cwd ?? process.cwd();

  const preflightLocation = await resolveScaffoldLocationAndPreflight({
    cwd,
    dryRun,
    force,
    signal: options.signal,
    resolveConfigLocation: options.resolveConfigLocation,
    fs: options.fs,
    stderr,
  });

  if (!preflightLocation.ok) {
    return preflightLocation;
  }

  const discovery = await discoverLiveAgyModels(options);

  if (!discovery.ok) {
    return emitOrReturnCancellation(stderr, discovery);
  }

  let defaultPipeline = explicitDefaultPipeline;

  if (defaultPipeline === undefined) {
    const pipelineSelection = await resolveStarterDefaultPipelineSelection({
      interactive,
      prompt: options.prompt,
      signal: options.signal,
      stdout,
    });

    if (!pipelineSelection.ok) {
      return emitOrReturnCancellation(stderr, pipelineSelection);
    }

    ({ defaultPipeline } = pipelineSelection);
  }

  const models = await resolveStarterConfigModels(discovery.catalog, {
    interactive,
    model: options.model,
    summarizerModel: options.summarizerModel,
    prompt: options.prompt,
    signal: options.signal,
    stdout,
  });

  if (!models.ok) {
    return emitOrReturnCancellation(stderr, models);
  }

  const { location } = preflightLocation;

  const scriptDetection = await detectStarterConfigScripts(
    location.projectRoot,
    {
      readFile: options.readPackageJsonFile,
    }
  );

  const built = buildStarterConfig({
    defaultPipeline,
    primaryModel: models.primaryModel,
    summarizerModel: models.summarizerModel,
    scripts: {
      check: scriptDetection.scripts.check.command,
      typecheck: scriptDetection.scripts.typecheck.command,
      test: scriptDetection.scripts.test.command,
    },
  });

  const sharedInput = {
    location,
    built,
    defaultPipeline,
    primaryModel: models.primaryModel,
    summarizerModel: models.summarizerModel,
    scriptDetection,
    force,
    fs: options.fs,
    stdout,
    stderr,
  };

  if (dryRun) {
    return await executeDryRunScaffold(sharedInput);
  }

  return await executeWriteScaffold({
    ...sharedInput,
    tempId: options.tempId,
  });
};
