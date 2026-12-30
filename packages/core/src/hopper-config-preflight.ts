import type { Stats } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { z } from "zod";

import { createAgyReadiness } from "./agy-readiness.ts";
import type {
  AgyReadiness,
  AgyReadinessFailure,
  BinaryLookup,
} from "./agy-readiness.ts";
import type {
  HopperConfig,
  Pipeline,
  PromptPermissions,
} from "./hopper-config-schema.ts";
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
import { isAnySignalAborted } from "./process-group.ts";

const AGY_MODELS_HINT = "Run `agy models` to see available model slugs";
const EXECUTE_URL_ALLOW_PATTERN = /^execute_url\(.+\)$/u;

const NodeErrnoSchema = z.object({
  code: z.string(),
});

const AgySettingsPermissionsSchema = z.looseObject({
  permissions: z
    .looseObject({
      allow: z.array(z.string().catch("")).optional(),
    })
    .optional(),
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

export interface LocalStartupPreflightOptions {
  cwd?: string;
  pipeline?: string;
  fs?: PromptFilesystemAdapter;
}

export interface LocalStartupPreflightSuccess {
  ok: true;
  configPath: string;
  projectRoot: string;
  location: HopperConfigLocation;
  config: HopperConfig;
  selectedPipelineName: string;
  selectedPipeline: Pipeline;
  promptSnapshot: ReadonlyMap<string, string>;
}

export type LocalStartupPreflightResult =
  | LocalStartupPreflightSuccess
  | HopperConfigValidationFailure;

export const runLocalStartupPreflight = async (
  options: LocalStartupPreflightOptions = {}
): Promise<LocalStartupPreflightResult> => {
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

  return {
    ok: true,
    configPath: loaded.configPath,
    projectRoot: loaded.projectRoot,
    location,
    config: loaded.config,
    selectedPipelineName: selection.selectedPipelineName,
    selectedPipeline: selection.selectedPipeline,
    promptSnapshot: filesystem.promptSnapshot,
  };
};

export interface RunAgyPreflightOptions {
  agyReadiness?: AgyReadiness;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  homeDir?: string;
  which?: BinaryLookup;
  settingsPath?: string;
}

export interface AgyPreflightSuccess {
  ok: true;
  skipped: boolean;
  warnings?: readonly string[];
}

export interface AgyPreflightInterrupted {
  ok: false;
  interrupted: true;
}

export type AgyPreflightResult =
  | AgyPreflightSuccess
  | AgyPreflightInterrupted
  | HopperConfigValidationFailure;

interface ModelRef {
  jsonPath: string;
  model: string;
}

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

const resolveAgyFailureHint = (
  failure: AgyReadinessFailure
): string | undefined => {
  if (failure.kind === "cli-missing") {
    return failure.installHint;
  }

  if (failure.kind === "cli-off-path") {
    return failure.pathHint;
  }

  if (failure.kind === "cli-outdated") {
    return failure.upgradeHint;
  }

  if (failure.kind === "unauthenticated") {
    return failure.loginHint;
  }

  return undefined;
};

const mapAgyReadinessFailure = (
  failure: AgyReadinessFailure,
  location: HopperConfigLocation
): HopperConfigValidationFailure =>
  createHopperConfigValidationFailure(
    "agy",
    location,
    [
      {
        path: "<root>",
        message: failure.message,
      },
    ],
    resolveAgyFailureHint(failure)
  );

interface SlashCommandRef {
  jsonPath: string;
  command: string;
  normalizedName: string;
  permissions: PromptPermissions;
}

const pushSlashCommandRefs = (
  basePath: readonly (string | number)[],
  slashCommands: readonly string[],
  permissions: PromptPermissions,
  refs: SlashCommandRef[]
): void => {
  for (const [cmdIndex, command] of slashCommands.entries()) {
    refs.push({
      jsonPath: formatConfigJsonPath([...basePath, "slashCommands", cmdIndex]),
      command,
      normalizedName: command.startsWith("/") ? command.slice(1) : command,
      permissions,
    });
  }
};

const collectPipelineSlashCommandRefs = (
  pipelineName: string,
  pipeline: Pipeline
): SlashCommandRef[] => {
  const refs: SlashCommandRef[] = [];

  for (const [stepIndex, step] of pipeline.steps.entries()) {
    const stepBasePath: (string | number)[] = [
      "pipelines",
      pipelineName,
      "steps",
      stepIndex,
    ];

    if (step.type === "prompt") {
      if (step.slashCommands !== undefined && step.slashCommands.length > 0) {
        pushSlashCommandRefs(
          stepBasePath,
          step.slashCommands,
          step.permissions,
          refs
        );
      }

      continue;
    }

    if (
      step.onSuccess.action === "prompt" &&
      step.onSuccess.slashCommands !== undefined &&
      step.onSuccess.slashCommands.length > 0
    ) {
      pushSlashCommandRefs(
        [...stepBasePath, "onSuccess"],
        step.onSuccess.slashCommands,
        step.onSuccess.permissions,
        refs
      );
    }

    if (
      step.onFail.action === "prompt" &&
      step.onFail.slashCommands !== undefined &&
      step.onFail.slashCommands.length > 0
    ) {
      pushSlashCommandRefs(
        [...stepBasePath, "onFail"],
        step.onFail.slashCommands,
        step.onFail.permissions,
        refs
      );
    }
  }

  return refs;
};

const lookupPreflightBinary = (
  command: string,
  options: Pick<RunAgyPreflightOptions, "which" | "env">
): string | null => {
  if (options.which !== undefined) {
    return options.which(command);
  }

  if (options.env?.PATH !== undefined) {
    return Bun.which(command, { PATH: options.env.PATH });
  }

  return Bun.which(command);
};

const hasExecuteUrlAllowRule = async (
  settingsPath: string
): Promise<boolean> => {
  let rawText: string;

  try {
    rawText = await readFile(settingsPath, "utf-8");
  } catch {
    return false;
  }

  let parsedJson: unknown;

  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return false;
  }

  const parsed = AgySettingsPermissionsSchema.safeParse(parsedJson);

  if (!parsed.success) {
    return false;
  }

  const allowList = parsed.data.permissions?.allow ?? [];

  for (const entry of allowList) {
    if (EXECUTE_URL_ALLOW_PATTERN.test(entry.trim())) {
      return true;
    }
  }

  return false;
};

const runSlashCommandPreflightChecks = async (
  selectedPipelineName: string,
  slashCommandRefs: readonly SlashCommandRef[],
  location: HopperConfigLocation,
  agyReadiness: AgyReadiness,
  options: RunAgyPreflightOptions
): Promise<AgyPreflightResult> => {
  if (isAnySignalAborted(options.signal)) {
    return { ok: false, interrupted: true };
  }

  const slashDiscovery = await agyReadiness.discoverSlashCommands({
    cwd: location.projectRoot,
    env: options.env,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  });

  if (!slashDiscovery.ok) {
    if (slashDiscovery.interrupted || isAnySignalAborted(options.signal)) {
      return { ok: false, interrupted: true };
    }

    return createHopperConfigValidationFailure("agy", location, [
      {
        path: "<root>",
        message: slashDiscovery.failure.message,
      },
    ]);
  }

  if (isAnySignalAborted(options.signal)) {
    return { ok: false, interrupted: true };
  }

  const issues: HopperConfigValidationIssue[] = [];

  for (const ref of slashCommandRefs) {
    if (!slashDiscovery.names.has(ref.normalizedName)) {
      issues.push({
        path: ref.jsonPath,
        message: `Slash command ${JSON.stringify(ref.command)} is not advertised by \`agy acp\` in ${location.projectRoot}.`,
      });
    }
  }

  const browserRefs = slashCommandRefs.filter(
    (ref) => ref.command.toLowerCase() === "/browser"
  );

  if (
    browserRefs.length > 0 &&
    lookupPreflightBinary("npx", options) === null
  ) {
    issues.push({
      path: "<root>",
      message:
        "`/browser` requires `npx` on PATH because `agy` spawns `chrome-devtools-mcp` via `npx`, but `npx` was not found on PATH.",
      hint: "Install Node.js (which includes `npx`) or add its `bin` directory to PATH.",
    });
  }

  const [firstIssue, ...restIssues] = issues;

  if (firstIssue !== undefined) {
    return createHopperConfigValidationFailure("agy", location, [
      firstIssue,
      ...restIssues,
    ]);
  }

  const hasNonBypassBrowserTurn = browserRefs.some(
    (ref) => ref.permissions !== "dangerously-skip"
  );

  if (!hasNonBypassBrowserTurn) {
    return { ok: true, skipped: false };
  }

  const settingsPath =
    options.settingsPath ??
    path.join(
      options.homeDir ?? os.homedir(),
      ".gemini",
      "antigravity-cli",
      "settings.json"
    );

  if (await hasExecuteUrlAllowRule(settingsPath)) {
    return { ok: true, skipped: false };
  }

  const warning = `Warning: Pipeline ${JSON.stringify(selectedPipelineName)} uses "/browser" under non-bypass permissions without an \`execute_url(...)\` rule in ${settingsPath} (\`permissions.allow\`). Add \`"execute_url(localhost)"\` and \`"execute_url(127.0.0.1)"\` to \`permissions.allow\`, or switch the turn to \`permissions: "dangerously-skip"\`.`;

  return { ok: true, skipped: false, warnings: [warning] };
};

export const runAgyPreflight = async (
  selectedPipelineName: string,
  selectedPipeline: Pipeline,
  location: HopperConfigLocation,
  options: RunAgyPreflightOptions = {}
): Promise<AgyPreflightResult> => {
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

  const agyReadiness =
    options.agyReadiness ?? createAgyReadiness({ which: options.which });

  const discovery = await agyReadiness.discoverModels({
    env: options.env,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    homeDir: options.homeDir,
  });

  if (!discovery.ok) {
    if (discovery.interrupted || isAnySignalAborted(options.signal)) {
      return { ok: false, interrupted: true };
    }

    return mapAgyReadinessFailure(discovery.failure, location);
  }

  if (isAnySignalAborted(options.signal)) {
    return { ok: false, interrupted: true };
  }

  const issues: HopperConfigValidationIssue[] = [];

  for (const ref of modelRefs) {
    if (!discovery.slugs.has(ref.model)) {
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

  const slashCommandRefs = collectPipelineSlashCommandRefs(
    selectedPipelineName,
    selectedPipeline
  );

  if (slashCommandRefs.length === 0) {
    return { ok: true, skipped: false };
  }

  return await runSlashCommandPreflightChecks(
    selectedPipelineName,
    slashCommandRefs,
    location,
    agyReadiness,
    options
  );
};
