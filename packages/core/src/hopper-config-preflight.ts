import type { Stats } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import {
  checkAgyAuthStatus,
  DEFAULT_AGY_TIMEOUT_MS,
  defaultAgyProcessRunner,
  detectAgyCli,
} from "./external-cli.ts";
import type {
  AgyAuthStatus,
  AgyCliStatus,
  AgyProcessResult,
  AgyProcessRunner,
  BinaryLookup,
  CheckAgyAuthStatusOptions,
  DetectAgyCliOptions,
  FileExistsCheck,
} from "./external-cli.ts";
import type { HopperConfig, Pipeline } from "./hopper-config-schema.ts";
import {
  createHopperConfigValidationFailure,
  formatConfigJsonPath,
  loadHopperConfig,
} from "./hopper-config.ts";
import type {
  HopperConfigLocation,
  HopperConfigValidationFailure,
  HopperConfigValidationIssue,
} from "./hopper-config.ts";
import {
  AbortableProcessInterruptedError,
  isAnySignalAborted,
} from "./process-group.ts";

const LINE_SPLIT_PATTERN = /\r?\n/u;
const WHITESPACE_PATTERN = /\s/u;

const AGY_MODELS_HINT = "Run `agy models` to see available model slugs";

const NodeErrnoSchema = z.object({
  code: z.string(),
});

export interface PipelineSelectionSuccess {
  ok: true;
  selectedPipelineName: string;
  selectedPipeline: Pipeline;
}

export type PipelineSelectionResult =
  | PipelineSelectionSuccess
  | HopperConfigValidationFailure;

export interface PromptFilesystemAdapter {
  realpath: (filePath: string) => Promise<string>;
  stat: (filePath: string) => Promise<Pick<Stats, "isFile" | "isDirectory">>;
  readFile: (filePath: string) => Promise<Buffer | Uint8Array>;
}

export interface PromptFilesystemPreflightOptions {
  fs?: PromptFilesystemAdapter;
}

export interface PromptFilesystemPreflightSuccess {
  ok: true;
  promptSnapshot: ReadonlyMap<string, string>;
}

export type PromptFilesystemPreflightResult =
  | PromptFilesystemPreflightSuccess
  | HopperConfigValidationFailure;

interface PromptFileRef {
  jsonPath: string;
  promptPath: string;
}

type PromptFileCheckResult =
  | { ok: true; content: string }
  | {
      ok: false;
      formatMessage: (promptPath: string) => string;
      hint?: string;
    };

const defaultPromptFilesystemAdapter: PromptFilesystemAdapter = {
  realpath: async (filePath) => await realpath(filePath),
  stat: async (filePath) => await stat(filePath),
  readFile: async (filePath) => await readFile(filePath),
};

const createImmutablePromptSnapshot = (
  source: ReadonlyMap<string, string>
): ReadonlyMap<string, string> => {
  const entries = new Map(source);

  const snapshot: ReadonlyMap<string, string> = {
    get size() {
      return entries.size;
    },
    get: (key) => entries.get(key),
    has: (key) => entries.has(key),
    keys: () => entries.keys(),
    values: () => entries.values(),
    entries: () => entries.entries(),
    forEach: (callbackfn, thisArg) => {
      for (const [key, value] of entries) {
        callbackfn.call(thisArg, value, key, snapshot);
      }
    },
    [Symbol.iterator]: () => entries[Symbol.iterator](),
  };

  return Object.freeze(snapshot);
};

export const selectHopperPipeline = (
  config: HopperConfig,
  location: HopperConfigLocation,
  pipelineName?: string
): PipelineSelectionResult => {
  const targetName = pipelineName ?? config.defaultPipeline;

  if (Object.hasOwn(config.pipelines, targetName)) {
    const selectedPipeline = config.pipelines[targetName];

    if (selectedPipeline !== undefined) {
      return {
        ok: true,
        selectedPipelineName: targetName,
        selectedPipeline,
      };
    }
  }

  const declaredNames = Object.keys(config.pipelines)
    .map((name) => JSON.stringify(name))
    .join(", ");

  return createHopperConfigValidationFailure("pipeline-selection", location, [
    {
      path: "--pipeline",
      message: `Pipeline ${JSON.stringify(targetName)} is not declared in \`pipelines\` (case-sensitive). Declared pipelines: ${declaredNames}.`,
      hint: `Choose one of the declared pipelines: ${declaredNames}.`,
    },
  ]);
};

const collectPromptFileRefs = (config: HopperConfig): PromptFileRef[] => {
  const refs: PromptFileRef[] = [];

  for (const [pipelineName, pipeline] of Object.entries(config.pipelines)) {
    for (const [stepIndex, step] of pipeline.steps.entries()) {
      const stepBasePath: (string | number)[] = [
        "pipelines",
        pipelineName,
        "steps",
        stepIndex,
      ];

      if (step.type === "prompt") {
        if (step.prompt.source === "file") {
          refs.push({
            jsonPath: formatConfigJsonPath([...stepBasePath, "prompt", "path"]),
            promptPath: step.prompt.path,
          });
        }

        continue;
      }

      if (
        step.onSuccess.action === "prompt" &&
        step.onSuccess.prompt.source === "file"
      ) {
        refs.push({
          jsonPath: formatConfigJsonPath([
            ...stepBasePath,
            "onSuccess",
            "prompt",
            "path",
          ]),
          promptPath: step.onSuccess.prompt.path,
        });
      }

      if (
        step.onFail.action === "prompt" &&
        step.onFail.prompt.source === "file"
      ) {
        refs.push({
          jsonPath: formatConfigJsonPath([
            ...stepBasePath,
            "onFail",
            "prompt",
            "path",
          ]),
          promptPath: step.onFail.prompt.path,
        });
      }
    }
  }

  return refs;
};

const isStrictlyWithinRoot = (
  rootRealpath: string,
  targetRealpath: string
): boolean => {
  const relative = path.relative(rootRealpath, targetRealpath);

  if (relative.length === 0 || path.isAbsolute(relative)) {
    return false;
  }

  return relative !== ".." && !relative.startsWith(`..${path.sep}`);
};

const readAndValidatePromptFile = async (
  resolvedPath: string,
  projectRootRealpath: string,
  fsAdapter: PromptFilesystemAdapter
): Promise<PromptFileCheckResult> => {
  let targetRealpath: string;

  try {
    targetRealpath = await fsAdapter.realpath(resolvedPath);
  } catch (error) {
    const errno = NodeErrnoSchema.safeParse(error);

    if (errno.success && errno.data.code === "ENOENT") {
      return {
        ok: false,
        formatMessage: (promptPath) =>
          `Prompt file ${JSON.stringify(promptPath)} was not found at ${resolvedPath}.`,
      };
    }

    const detail = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      formatMessage: (promptPath) =>
        `Failed to resolve prompt file ${JSON.stringify(promptPath)}: ${detail}`,
    };
  }

  if (!isStrictlyWithinRoot(projectRootRealpath, targetRealpath)) {
    return {
      ok: false,
      formatMessage: (promptPath) =>
        `Prompt file ${JSON.stringify(promptPath)} resolves to ${targetRealpath}, which escapes the project root.`,
      hint: "Ensure prompt files and any symlinks resolve strictly inside the project root.",
    };
  }

  let fileStats: Pick<Stats, "isFile" | "isDirectory">;

  try {
    fileStats = await fsAdapter.stat(targetRealpath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      formatMessage: (promptPath) =>
        `Failed to inspect prompt file ${JSON.stringify(promptPath)}: ${detail}`,
    };
  }

  if (!fileStats.isFile()) {
    const kind = fileStats.isDirectory() ? "directory" : "non-regular file";

    return {
      ok: false,
      formatMessage: (promptPath) =>
        `Prompt file ${JSON.stringify(promptPath)} must be a regular file, but resolved to a ${kind}.`,
    };
  }

  let rawBytes: Buffer | Uint8Array;

  try {
    rawBytes = await fsAdapter.readFile(targetRealpath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      formatMessage: (promptPath) =>
        `Failed to read prompt file ${JSON.stringify(promptPath)}: ${detail}`,
    };
  }

  let content: string;

  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
  } catch {
    return {
      ok: false,
      formatMessage: (promptPath) =>
        `Prompt file ${JSON.stringify(promptPath)} is not valid UTF-8 text.`,
    };
  }

  if (content.trim().length === 0) {
    return {
      ok: false,
      formatMessage: (promptPath) =>
        `Prompt file ${JSON.stringify(promptPath)} is empty or contains only whitespace.`,
    };
  }

  return { ok: true, content };
};

export const runPromptFilesystemPreflight = async (
  config: HopperConfig,
  location: HopperConfigLocation,
  options: PromptFilesystemPreflightOptions = {}
): Promise<PromptFilesystemPreflightResult> => {
  const refs = collectPromptFileRefs(config);

  if (refs.length === 0) {
    return {
      ok: true,
      promptSnapshot: createImmutablePromptSnapshot(new Map()),
    };
  }

  const fsAdapter = options.fs ?? defaultPromptFilesystemAdapter;

  let projectRootRealpath: string;

  try {
    projectRootRealpath = await fsAdapter.realpath(location.projectRoot);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);

    return createHopperConfigValidationFailure("filesystem", location, [
      {
        path: "<root>",
        message: `Failed to resolve project root ${location.projectRoot}: ${detail}`,
      },
    ]);
  }

  const uniqueResolvedPaths = new Set<string>();

  for (const ref of refs) {
    uniqueResolvedPaths.add(path.resolve(location.projectRoot, ref.promptPath));
  }

  const checkEntries = await Promise.all(
    [...uniqueResolvedPaths].map(async (resolvedPath) => {
      const checkResult = await readAndValidatePromptFile(
        resolvedPath,
        projectRootRealpath,
        fsAdapter
      );

      return [resolvedPath, checkResult] as const;
    })
  );

  const cache = new Map<string, PromptFileCheckResult>(checkEntries);
  const snapshotEntries = new Map<string, string>();
  const issues: HopperConfigValidationIssue[] = [];

  for (const ref of refs) {
    const resolvedPath = path.resolve(location.projectRoot, ref.promptPath);
    const checkResult = cache.get(resolvedPath);

    if (checkResult === undefined) {
      continue;
    }

    if (!checkResult.ok) {
      const issue: HopperConfigValidationIssue = {
        path: ref.jsonPath,
        message: checkResult.formatMessage(ref.promptPath),
      };

      if (checkResult.hint !== undefined) {
        issue.hint = checkResult.hint;
      }

      issues.push(issue);
      continue;
    }

    snapshotEntries.set(ref.promptPath, checkResult.content);
  }

  const [firstIssue, ...restIssues] = issues;

  if (firstIssue !== undefined) {
    return createHopperConfigValidationFailure("filesystem", location, [
      firstIssue,
      ...restIssues,
    ]);
  }

  return {
    ok: true,
    promptSnapshot: createImmutablePromptSnapshot(snapshotEntries),
  };
};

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

export interface RunAgyPreflightOptions {
  detectAgy?: (options?: DetectAgyCliOptions) => Promise<AgyCliStatus>;
  checkAuth?: (options?: CheckAgyAuthStatusOptions) => Promise<AgyAuthStatus>;
  runProcess?: AgyProcessRunner;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  which?: BinaryLookup;
  homeDir?: string;
  fileExists?: FileExistsCheck;
}

export interface AgyPreflightSuccess {
  ok: true;
  skipped: boolean;
}

export interface AgyPreflightInterrupted {
  ok: false;
  interrupted: true;
}

export type AgyPreflightResult =
  | AgyPreflightSuccess
  | AgyPreflightInterrupted
  | HopperConfigValidationFailure;

export interface HopperStartupValidationOptions {
  cwd?: string;
  pipeline?: string;
  fs?: PromptFilesystemAdapter;
  agy?: RunAgyPreflightOptions;
}

export interface HopperStartupValidationSuccess {
  ok: true;
  configPath: string;
  projectRoot: string;
  config: HopperConfig;
  selectedPipelineName: string;
  selectedPipeline: Pipeline;
  promptSnapshot: ReadonlyMap<string, string>;
}

export type HopperStartupValidationResult =
  | HopperStartupValidationSuccess
  | AgyPreflightInterrupted
  | HopperConfigValidationFailure;

interface ModelRef {
  jsonPath: string;
  model: string;
}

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

const collectCommandStepModelRefs = (
  stepBasePath: readonly (string | number)[],
  step: Extract<Pipeline["steps"][number], { type: "command" }>,
  refs: ModelRef[]
): void => {
  if (step.onSuccess.action === "prompt") {
    refs.push({
      jsonPath: formatConfigJsonPath([...stepBasePath, "onSuccess", "model"]),
      model: step.onSuccess.model,
    });
  }

  if (step.onFail.action === "prompt") {
    refs.push({
      jsonPath: formatConfigJsonPath([...stepBasePath, "onFail", "model"]),
      model: step.onFail.model,
    });
  }
};

const collectStepModelRefs = (
  pipelineName: string,
  stepIndex: number,
  step: Pipeline["steps"][number],
  refs: ModelRef[]
): void => {
  const stepBasePath: (string | number)[] = [
    "pipelines",
    pipelineName,
    "steps",
    stepIndex,
  ];

  if (step.type === "command") {
    collectCommandStepModelRefs(stepBasePath, step, refs);

    return;
  }

  refs.push({
    jsonPath: formatConfigJsonPath([...stepBasePath, "model"]),
    model: step.model,
  });

  if ("addToContext" in step && step.addToContext.mode === "summarize") {
    refs.push({
      jsonPath: formatConfigJsonPath([
        ...stepBasePath,
        "addToContext",
        "model",
      ]),
      model: step.addToContext.model,
    });
  }
};

const collectPipelineModelRefs = (
  pipelineName: string,
  pipeline: Pipeline
): ModelRef[] => {
  const refs: ModelRef[] = [];

  for (const [stepIndex, step] of pipeline.steps.entries()) {
    collectStepModelRefs(pipelineName, stepIndex, step, refs);
  }

  return refs;
};

export const pipelineUsesAgy = (pipeline: Pipeline): boolean =>
  collectPipelineModelRefs("", pipeline).length > 0;

const checkAgyCliPresence = async (
  location: HopperConfigLocation,
  options: RunAgyPreflightOptions
): Promise<HopperConfigValidationFailure | null> => {
  const detectAgy = options.detectAgy ?? detectAgyCli;

  const cliStatus = await detectAgy({
    which: options.which,
    homeDir: options.homeDir,
    fileExists: options.fileExists,
  });

  if (cliStatus.status === "installed") {
    return null;
  }

  if (cliStatus.status === "off-path") {
    return createHopperConfigValidationFailure(
      "agy",
      location,
      [
        {
          path: "<root>",
          message: `\`agy\` CLI was found at ${cliStatus.detectedPath} but is not on PATH.`,
        },
      ],
      cliStatus.pathHint
    );
  }

  return createHopperConfigValidationFailure(
    "agy",
    location,
    [
      {
        path: "<root>",
        message: "`agy` CLI is not installed or not found on PATH.",
      },
    ],
    cliStatus.installHint
  );
};

const checkAgyAuthentication = async (
  location: HopperConfigLocation,
  options: RunAgyPreflightOptions,
  env: NodeJS.ProcessEnv,
  timeoutMs: number
): Promise<HopperConfigValidationFailure | AgyPreflightInterrupted | null> => {
  if (isAnySignalAborted(options.signal)) {
    return { ok: false, interrupted: true };
  }

  const checkAuth = options.checkAuth ?? checkAgyAuthStatus;

  const authStatus = await checkAuth({
    env,
    timeoutMs,
    signal: options.signal,
    runProcess: options.runProcess,
  });

  if (
    authStatus.status === "interrupted" ||
    isAnySignalAborted(options.signal)
  ) {
    return { ok: false, interrupted: true };
  }

  if (authStatus.status === "authenticated") {
    return null;
  }

  if (authStatus.status === "outdated") {
    return createHopperConfigValidationFailure(
      "agy",
      location,
      [
        {
          path: "<root>",
          message: `\`agy\` CLI is outdated: ${authStatus.detail}`,
        },
      ],
      authStatus.upgradeHint
    );
  }

  if (authStatus.status === "unauthenticated") {
    return createHopperConfigValidationFailure(
      "agy",
      location,
      [
        {
          path: "<root>",
          message: `\`agy\` CLI is not signed in: ${authStatus.detail}`,
        },
      ],
      "Run `agy login` to sign in to agy."
    );
  }

  return createHopperConfigValidationFailure("agy", location, [
    {
      path: "<root>",
      message: `Failed to verify \`agy\` authentication: ${authStatus.detail}`,
    },
  ]);
};

const fetchAgyModelSlugs = async (
  location: HopperConfigLocation,
  options: RunAgyPreflightOptions,
  env: NodeJS.ProcessEnv,
  timeoutMs: number
): Promise<
  | { ok: true; slugs: ReadonlySet<string> }
  | AgyPreflightInterrupted
  | HopperConfigValidationFailure
> => {
  if (isAnySignalAborted(options.signal)) {
    return { ok: false, interrupted: true };
  }

  const runProcess = options.runProcess ?? defaultAgyProcessRunner;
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
      return { ok: false, interrupted: true };
    }

    const detail = error instanceof Error ? error.message : String(error);

    return createHopperConfigValidationFailure("agy", location, [
      {
        path: "<root>",
        message: `Failed to run \`agy models\`: ${detail}`,
      },
    ]);
  }

  if (isAnySignalAborted(options.signal)) {
    return { ok: false, interrupted: true };
  }

  if (modelsResult.exitCode !== 0) {
    const detail = [modelsResult.stderr.trim(), modelsResult.stdout.trim()]
      .filter((part) => part.length > 0)
      .join("\n");

    return createHopperConfigValidationFailure("agy", location, [
      {
        path: "<root>",
        message:
          detail.length > 0
            ? `\`agy models\` failed with exit code ${modelsResult.exitCode}: ${detail}`
            : `\`agy models\` failed with exit code ${modelsResult.exitCode}.`,
      },
    ]);
  }

  const parsedModels = parseAgyModelsOutput(modelsResult.stdout);

  if (!parsedModels.ok) {
    return createHopperConfigValidationFailure("agy", location, [
      {
        path: "<root>",
        message: parsedModels.reason,
      },
    ]);
  }

  return { ok: true, slugs: parsedModels.slugs };
};

export const runAgyPreflight = async (
  config: HopperConfig,
  selectedPipelineName: string,
  location: HopperConfigLocation,
  options: RunAgyPreflightOptions = {}
): Promise<AgyPreflightResult> => {
  const selectedPipeline = Object.hasOwn(config.pipelines, selectedPipelineName)
    ? config.pipelines[selectedPipelineName]
    : undefined;

  if (selectedPipeline === undefined) {
    return createHopperConfigValidationFailure("agy", location, [
      {
        path: "<root>",
        message: `Selected pipeline ${JSON.stringify(selectedPipelineName)} is not declared in \`pipelines\`.`,
      },
    ]);
  }

  const modelRefs = collectPipelineModelRefs(
    selectedPipelineName,
    selectedPipeline
  );

  if (modelRefs.length === 0) {
    return { ok: true, skipped: true };
  }

  if (isAnySignalAborted(options.signal)) {
    return { ok: false, interrupted: true };
  }

  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? DEFAULT_AGY_TIMEOUT_MS;

  const cliFailure = await checkAgyCliPresence(location, options);

  if (isAnySignalAborted(options.signal)) {
    return { ok: false, interrupted: true };
  }

  if (cliFailure !== null) {
    return cliFailure;
  }

  const authFailure = await checkAgyAuthentication(
    location,
    options,
    env,
    timeoutMs
  );

  if (authFailure !== null) {
    return authFailure;
  }

  const modelsFetch = await fetchAgyModelSlugs(
    location,
    options,
    env,
    timeoutMs
  );

  if (!modelsFetch.ok) {
    return modelsFetch;
  }

  const issues: HopperConfigValidationIssue[] = [];

  for (const ref of modelRefs) {
    if (!modelsFetch.slugs.has(ref.model)) {
      issues.push({
        path: ref.jsonPath,
        message: `Unknown \`agy\` model slug ${JSON.stringify(ref.model)} (case-sensitive).`,
      });
    }
  }

  const [firstIssue, ...restIssues] = issues;

  if (firstIssue !== undefined) {
    return createHopperConfigValidationFailure(
      "agy",
      location,
      [firstIssue, ...restIssues],
      AGY_MODELS_HINT
    );
  }

  return { ok: true, skipped: false };
};

export const validateHopperStartup = async (
  options: HopperStartupValidationOptions = {}
): Promise<HopperStartupValidationResult> => {
  const loaded = await loadHopperConfig({ cwd: options.cwd });

  if (!loaded.ok) {
    return loaded;
  }

  const location: HopperConfigLocation = {
    projectRoot: loaded.projectRoot,
    configPath: loaded.configPath,
  };

  const selection = selectHopperPipeline(
    loaded.config,
    location,
    options.pipeline
  );

  if (!selection.ok) {
    return selection;
  }

  const filesystem = await runPromptFilesystemPreflight(
    loaded.config,
    location,
    { fs: options.fs }
  );

  if (!filesystem.ok) {
    return filesystem;
  }

  const agy = await runAgyPreflight(
    loaded.config,
    selection.selectedPipelineName,
    location,
    options.agy
  );

  if (!agy.ok) {
    return agy;
  }

  return {
    ok: true,
    configPath: loaded.configPath,
    projectRoot: loaded.projectRoot,
    config: loaded.config,
    selectedPipelineName: selection.selectedPipelineName,
    selectedPipeline: selection.selectedPipeline,
    promptSnapshot: filesystem.promptSnapshot,
  };
};
