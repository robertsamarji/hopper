import { readFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import {
  HOPPER_CONFIG_FILENAME,
  HOPPER_CONFIG_VERSION,
  HopperConfigSchema,
  TrimmedNonEmptyStringSchema,
} from "./hopper-config-schema.ts";
import type { HopperConfig } from "./hopper-config-schema.ts";
import { findGitRoot } from "./project-dotenv.ts";
import { validateCopyFileLexicalPath } from "./workspace.ts";

const BARE_IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;

const NodeErrnoSchema = z.object({
  code: z.string(),
});

const NumberSegmentSchema = z.number();
const StringSegmentSchema = z.string();

const JsonValueSchema = z.json();

export type JsonInput =
  | string
  | number
  | boolean
  | null
  | readonly JsonInput[]
  | { readonly [key: string]: JsonInput | undefined };

const AnyJsonInputSchema = z.custom<JsonInput | undefined>(() => true);
const OptionalJsonInputSchema = AnyJsonInputSchema.optional();

const PlainObjectSchema = z.record(z.string(), AnyJsonInputSchema);

const InspectablePromptFileSchema = z.looseObject({
  source: z.literal("file"),
  path: TrimmedNonEmptyStringSchema,
});

const InspectableJumpSchema = z.looseObject({
  action: z.literal("jump"),
  target: TrimmedNonEmptyStringSchema,
});

const InspectablePromptHandlerSchema = z.looseObject({
  action: z.literal("prompt"),
  prompt: OptionalJsonInputSchema,
  // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
  then: OptionalJsonInputSchema,
});

const InspectableCommandHandlerSchema = z.looseObject({
  action: z.literal("command"),
  // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
  then: OptionalJsonInputSchema,
});

const InspectableStepSchema = z.looseObject({
  name: TrimmedNonEmptyStringSchema.optional(),
  type: z.string().optional(),
  prompt: OptionalJsonInputSchema,
  onSuccess: OptionalJsonInputSchema,
  onFail: OptionalJsonInputSchema,
});

const InspectablePipelineSchema = z.looseObject({
  steps: z.array(AnyJsonInputSchema),
});

const InspectableIncludeLabelsSchema = z.looseObject({
  mode: z.enum(["match-all", "match-any"]),
  labels: z.array(AnyJsonInputSchema),
});

const InspectableExcludeLabelsSchema = z.looseObject({
  mode: z.literal("any"),
  labels: z.array(AnyJsonInputSchema),
});

const InspectableExcludeIssueTypesSchema = z.looseObject({
  mode: z.literal("any"),
  types: z.array(AnyJsonInputSchema),
});

const InspectableFlowFilterSchema = z.looseObject({
  includeLabels: OptionalJsonInputSchema,
  excludeLabels: OptionalJsonInputSchema,
  excludeIssueTypes: OptionalJsonInputSchema,
});

const InspectableWorktreeWorkspaceSchema = z.looseObject({
  mode: z.literal("worktree"),
  copyFiles: z.array(AnyJsonInputSchema),
});

export type HopperConfigValidationPhase =
  | "discovery"
  | "parse"
  | "schema"
  | "pipeline-selection"
  | "filesystem"
  | "agy";

const PHASE_LABELS: Record<HopperConfigValidationPhase, string> = {
  discovery: "Phase 1 (Discovery & Read)",
  parse: "Phase 2 (JSON Parse & Version Gate)",
  schema: "Phase 3 (Static Schema & Referential Integrity)",
  "pipeline-selection": "Pipeline Selection Gate",
  filesystem: "Phase 4 (Local Filesystem Preflight)",
  agy: "Phase 5 (Live agy Preflight)",
};

const PHASE_HINTS: Record<HopperConfigValidationPhase, string> = {
  discovery:
    "Ensure a readable `hopper.json` exists at your git repository root (or current directory outside git).",
  parse:
    'Ensure `hopper.json` is valid strict JSON (no comments or trailing commas) with a top-level object containing `"version": 1`.',
  schema:
    "Fix the listed `hopper.json` fields and verify all pipeline, step, jump target, prompt path, and Flow Filter references.",
  "pipeline-selection":
    "Pass a declared pipeline name to `--pipeline <name>` or omit it to use `defaultPipeline`.",
  filesystem:
    "Ensure every referenced prompt file exists inside the project root as a regular, non-empty UTF-8 file.",
  agy: "Verify `agy` is installed on PATH, signed in (`agy login --status`), and can list models (`agy models`).",
};

export interface HopperConfigLocation {
  projectRoot: string;
  configPath: string;
}

export interface HopperConfigValidationIssue {
  path: string;
  message: string;
  hint?: string;
}

export interface HopperConfigValidationFailure {
  ok: false;
  phase: HopperConfigValidationPhase;
  phaseLabel: string;
  configPath: string;
  projectRoot: string;
  issues: [HopperConfigValidationIssue, ...HopperConfigValidationIssue[]];
  hint?: string;
  exitCode: 1;
}

export interface HopperConfigValidationSuccess {
  ok: true;
  configPath: string;
  projectRoot: string;
  config: HopperConfig;
}

export type HopperConfigValidationResult =
  | HopperConfigValidationSuccess
  | HopperConfigValidationFailure;

export interface LoadHopperConfigOptions {
  cwd?: string;
}

export const createHopperConfigValidationFailure = (
  phase: HopperConfigValidationPhase,
  location: HopperConfigLocation,
  issues: [HopperConfigValidationIssue, ...HopperConfigValidationIssue[]],
  hint?: string
): HopperConfigValidationFailure => {
  const failure: HopperConfigValidationFailure = {
    ok: false,
    phase,
    phaseLabel: PHASE_LABELS[phase],
    configPath: location.configPath,
    projectRoot: location.projectRoot,
    issues,
    exitCode: 1,
  };

  if (hint !== undefined) {
    failure.hint = hint;
  }

  return failure;
};

const createFailure = createHopperConfigValidationFailure;

export const formatConfigJsonPath = (
  segments: readonly PropertyKey[]
): string => {
  if (segments.length === 0) {
    return "<root>";
  }

  let formatted = "";

  for (const segment of segments) {
    const numberSegment = NumberSegmentSchema.safeParse(segment);

    if (numberSegment.success) {
      formatted += `[${numberSegment.data}]`;
      continue;
    }

    const stringSegment = StringSegmentSchema.safeParse(segment);
    const key = stringSegment.success ? stringSegment.data : String(segment);

    if (BARE_IDENTIFIER_PATTERN.test(key)) {
      formatted = formatted.length === 0 ? key : `${formatted}.${key}`;
    } else {
      formatted += `[${JSON.stringify(key)}]`;
    }
  }

  return formatted;
};

export const formatHopperConfigValidationReport = (
  failure: HopperConfigValidationFailure
): string => {
  const lines: string[] = [
    `Invalid Hopper Config: ${failure.configPath}`,
    `Phase: ${failure.phaseLabel}`,
    "",
  ];

  for (const issue of failure.issues) {
    lines.push(`  - ${issue.path}: ${issue.message}`);

    if (issue.hint !== undefined) {
      lines.push(`    Hint: ${issue.hint}`);
    }
  }

  lines.push("", `Hint: ${failure.hint ?? PHASE_HINTS[failure.phase]}`);

  return lines.join("\n");
};

export const resolveHopperConfigLocation = async (
  cwd: string = process.cwd()
): Promise<HopperConfigLocation> => {
  const gitRoot = await findGitRoot(cwd);
  const projectRoot = gitRoot ?? path.resolve(cwd);

  return {
    projectRoot,
    configPath: path.join(projectRoot, HOPPER_CONFIG_FILENAME),
  };
};

export const resolveHopperConfigPath = async (
  cwd: string = process.cwd()
): Promise<string> => {
  const location = await resolveHopperConfigLocation(cwd);

  return location.configPath;
};

const validateLexicalPromptFilePath = (filePath: string): string | null => {
  if (filePath.includes("\0")) {
    return "Prompt file path must not contain NUL bytes.";
  }

  if (filePath.startsWith("/")) {
    return "Prompt file path must be project-relative without a leading `/`.";
  }

  if (filePath.endsWith("/")) {
    return "Prompt file path must reference a file, not a directory (remove trailing `/`).";
  }

  const normalized = path.posix.normalize(filePath);

  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    return "Prompt file path must stay within the project root without escaping via `..`.";
  }

  return null;
};

const checkPromptSourceLexicalPath = (
  prompt: JsonInput | undefined,
  promptPath: readonly (string | number)[],
  issues: HopperConfigValidationIssue[]
): void => {
  const parsed = InspectablePromptFileSchema.safeParse(prompt);

  if (!parsed.success) {
    return;
  }

  const errorMessage = validateLexicalPromptFilePath(parsed.data.path);

  if (errorMessage !== null) {
    issues.push({
      path: formatConfigJsonPath([...promptPath, "path"]),
      message: errorMessage,
      hint: 'Use a relative POSIX path such as ".hopper/prompts/implement.md".',
    });
  }
};

const collectCaseInsensitiveDuplicates = (
  values: readonly (JsonInput | undefined)[],
  basePath: readonly (string | number)[],
  itemLabel: string,
  issues: HopperConfigValidationIssue[]
): Map<string, string> => {
  const seen = new Map<string, string>();

  for (const [index, rawEntry] of values.entries()) {
    const parsedEntry = TrimmedNonEmptyStringSchema.safeParse(rawEntry);

    if (!parsedEntry.success) {
      continue;
    }

    const entry = parsedEntry.data;
    const normalized = entry.toLowerCase();
    const existing = seen.get(normalized);

    if (existing !== undefined) {
      issues.push({
        path: formatConfigJsonPath([...basePath, index]),
        message: `Duplicate ${itemLabel} ${JSON.stringify(entry)} conflicts case-insensitively with ${JSON.stringify(existing)}.`,
        hint: `Remove the duplicate ${itemLabel} entry.`,
      });
      continue;
    }

    seen.set(normalized, entry);
  }

  return seen;
};

const collectFlowFilterIssues = (
  rawFlow: JsonInput | undefined
): HopperConfigValidationIssue[] => {
  const parsedFlow = InspectableFlowFilterSchema.safeParse(rawFlow);

  if (!parsedFlow.success) {
    return [];
  }

  const issues: HopperConfigValidationIssue[] = [];
  let includedLabels = new Map<string, string>();

  const parsedInclude = InspectableIncludeLabelsSchema.safeParse(
    parsedFlow.data.includeLabels
  );

  if (parsedInclude.success) {
    includedLabels = collectCaseInsensitiveDuplicates(
      parsedInclude.data.labels,
      ["flow", "includeLabels", "labels"],
      "label",
      issues
    );
  }

  const parsedExclude = InspectableExcludeLabelsSchema.safeParse(
    parsedFlow.data.excludeLabels
  );

  if (parsedExclude.success) {
    collectCaseInsensitiveDuplicates(
      parsedExclude.data.labels,
      ["flow", "excludeLabels", "labels"],
      "label",
      issues
    );

    if (includedLabels.size > 0) {
      for (const [index, rawEntry] of parsedExclude.data.labels.entries()) {
        const parsedEntry = TrimmedNonEmptyStringSchema.safeParse(rawEntry);

        if (!parsedEntry.success) {
          continue;
        }

        const matchedInclude = includedLabels.get(
          parsedEntry.data.toLowerCase()
        );

        if (matchedInclude !== undefined) {
          issues.push({
            path: formatConfigJsonPath([
              "flow",
              "excludeLabels",
              "labels",
              index,
            ]),
            message: `Label ${JSON.stringify(parsedEntry.data)} overlaps case-insensitively with \`flow.includeLabels.labels\` entry ${JSON.stringify(matchedInclude)}.`,
            hint: "Remove the conflicting label from either `includeLabels` or `excludeLabels`.",
          });
        }
      }
    }
  }

  const parsedExcludeTypes = InspectableExcludeIssueTypesSchema.safeParse(
    parsedFlow.data.excludeIssueTypes
  );

  if (parsedExcludeTypes.success) {
    collectCaseInsensitiveDuplicates(
      parsedExcludeTypes.data.types,
      ["flow", "excludeIssueTypes", "types"],
      "issue type",
      issues
    );
  }

  return issues;
};

interface PipelineReferenceContext {
  pipelineName: string;
  currentStepName: string | null;
  stepNames: ReadonlySet<string>;
  issues: HopperConfigValidationIssue[];
}

const checkJumpTarget = (
  actionObject: JsonInput | undefined,
  actionPath: readonly (string | number)[],
  context: PipelineReferenceContext
): void => {
  const parsed = InspectableJumpSchema.safeParse(actionObject);

  if (!parsed.success) {
    return;
  }

  const { target } = parsed.data;

  if (context.currentStepName !== null && target === context.currentStepName) {
    context.issues.push({
      path: formatConfigJsonPath([...actionPath, "target"]),
      message: `Self-jump to step ${JSON.stringify(target)} is not allowed.`,
      hint: "Target another step in the same pipeline, or use `retry` on `onFail` to re-run the current command step.",
    });

    return;
  }

  if (!context.stepNames.has(target)) {
    context.issues.push({
      path: formatConfigJsonPath([...actionPath, "target"]),
      message: `Jump target ${JSON.stringify(target)} does not match any step name in pipeline ${JSON.stringify(context.pipelineName)} (case-sensitive).`,
      hint: "Verify the exact casing of the target step's `name` within this pipeline.",
    });
  }
};

const checkOutcomeHandlerReferences = (
  handler: JsonInput | undefined,
  handlerPath: readonly (string | number)[],
  context: PipelineReferenceContext
): void => {
  if (InspectableJumpSchema.safeParse(handler).success) {
    checkJumpTarget(handler, handlerPath, context);

    return;
  }

  const promptHandler = InspectablePromptHandlerSchema.safeParse(handler);

  if (promptHandler.success) {
    checkPromptSourceLexicalPath(
      promptHandler.data.prompt,
      [...handlerPath, "prompt"],
      context.issues
    );
    checkJumpTarget(promptHandler.data.then, [...handlerPath, "then"], context);

    return;
  }

  const commandHandler = InspectableCommandHandlerSchema.safeParse(handler);

  if (commandHandler.success) {
    checkJumpTarget(
      commandHandler.data.then,
      [...handlerPath, "then"],
      context
    );
  }
};

const collectPipelineReferentialIssues = (
  pipelineName: string,
  rawPipeline: JsonInput | undefined
): HopperConfigValidationIssue[] => {
  const parsedPipeline = InspectablePipelineSchema.safeParse(rawPipeline);

  if (!parsedPipeline.success) {
    return [];
  }

  const issues: HopperConfigValidationIssue[] = [];
  const firstSeenByName = new Map<string, number>();

  const parsedSteps = parsedPipeline.data.steps.map((rawStep) =>
    InspectableStepSchema.safeParse(rawStep)
  );

  for (const [stepIndex, parsedStep] of parsedSteps.entries()) {
    if (!parsedStep.success || parsedStep.data.name === undefined) {
      continue;
    }

    const { name } = parsedStep.data;
    const firstIndex = firstSeenByName.get(name);

    if (firstIndex === undefined) {
      firstSeenByName.set(name, stepIndex);
    } else {
      issues.push({
        path: formatConfigJsonPath([
          "pipelines",
          pipelineName,
          "steps",
          stepIndex,
          "name",
        ]),
        message: `Duplicate step name ${JSON.stringify(name)} in pipeline ${JSON.stringify(pipelineName)} (first defined at steps[${firstIndex}]).`,
        hint: "Give every step in a pipeline a unique case-sensitive `name`.",
      });
    }
  }

  const stepNames = new Set(firstSeenByName.keys());

  for (const [stepIndex, parsedStep] of parsedSteps.entries()) {
    if (!parsedStep.success) {
      continue;
    }

    const step = parsedStep.data;

    const stepPath: (string | number)[] = [
      "pipelines",
      pipelineName,
      "steps",
      stepIndex,
    ];

    const currentStepName = step.name ?? null;

    if (step.type === "prompt") {
      checkPromptSourceLexicalPath(
        step.prompt,
        [...stepPath, "prompt"],
        issues
      );
      continue;
    }

    if (step.type === "command") {
      const referenceContext: PipelineReferenceContext = {
        pipelineName,
        currentStepName,
        stepNames,
        issues,
      };

      checkOutcomeHandlerReferences(
        step.onSuccess,
        [...stepPath, "onSuccess"],
        referenceContext
      );
      checkOutcomeHandlerReferences(
        step.onFail,
        [...stepPath, "onFail"],
        referenceContext
      );
    }
  }

  return issues;
};

const collectWorkspaceCopyFilesIssues = (
  rawWorkspace: JsonInput | undefined
): HopperConfigValidationIssue[] => {
  const parsedWorkspace =
    InspectableWorktreeWorkspaceSchema.safeParse(rawWorkspace);

  if (!parsedWorkspace.success) {
    return [];
  }

  const issues: HopperConfigValidationIssue[] = [];

  for (const [index, rawEntry] of parsedWorkspace.data.copyFiles.entries()) {
    const parsedEntry = TrimmedNonEmptyStringSchema.safeParse(rawEntry);

    if (!parsedEntry.success) {
      continue;
    }

    const errorMessage = validateCopyFileLexicalPath(parsedEntry.data);

    if (errorMessage !== null) {
      issues.push({
        path: formatConfigJsonPath(["workspace", "copyFiles", index]),
        message: errorMessage,
        hint: 'Use a relative path within the project root such as ".env" or "config/local.json".',
      });
    }
  }

  return issues;
};

const collectCrossFieldIssues = (
  rawConfig: Record<string, JsonInput | undefined>
): HopperConfigValidationIssue[] => {
  const issues: HopperConfigValidationIssue[] = [];
  const parsedPipelines = PlainObjectSchema.safeParse(rawConfig.pipelines);

  if (parsedPipelines.success) {
    const pipelineNames = Object.keys(parsedPipelines.data);

    const parsedDefault = TrimmedNonEmptyStringSchema.safeParse(
      rawConfig.defaultPipeline
    );

    if (
      parsedDefault.success &&
      pipelineNames.length > 0 &&
      !Object.hasOwn(parsedPipelines.data, parsedDefault.data)
    ) {
      issues.push({
        path: "defaultPipeline",
        message: `Default pipeline ${JSON.stringify(parsedDefault.data)} does not match any declared key in \`pipelines\` (case-sensitive).`,
        hint: `Declared pipelines: ${pipelineNames.map((n) => JSON.stringify(n)).join(", ")}.`,
      });
    }

    for (const [pipelineName, pipeline] of Object.entries(
      parsedPipelines.data
    )) {
      issues.push(...collectPipelineReferentialIssues(pipelineName, pipeline));
    }
  }

  issues.push(
    ...collectFlowFilterIssues(rawConfig.flow),
    ...collectWorkspaceCopyFilesIssues(rawConfig.workspace)
  );

  return issues;
};

const mapZodIssues = (
  zodIssues: readonly z.core.$ZodIssue[]
): HopperConfigValidationIssue[] =>
  zodIssues.map((issue) => ({
    path: formatConfigJsonPath(issue.path),
    message: issue.message,
  }));

export const validateHopperConfigObject = (
  rawConfig: JsonInput,
  location: HopperConfigLocation
): HopperConfigValidationResult => {
  const parsedRoot = PlainObjectSchema.safeParse(rawConfig);

  if (!parsedRoot.success) {
    return createFailure("parse", location, [
      {
        path: "<root>",
        message:
          "Hopper Config root must be a plain JSON object (non-null, non-array).",
      },
    ]);
  }

  const rootObject = parsedRoot.data;

  if (!Object.hasOwn(rootObject, "version")) {
    return createFailure("parse", location, [
      {
        path: "version",
        message: `Missing required field \`version\`. Expected \`${HOPPER_CONFIG_VERSION}\`.`,
      },
    ]);
  }

  if (rootObject.version !== HOPPER_CONFIG_VERSION) {
    return createFailure("parse", location, [
      {
        path: "version",
        message: `Unsupported Hopper Config version ${JSON.stringify(rootObject.version)}. This version of Hopper only supports version ${HOPPER_CONFIG_VERSION}.`,
        hint: `Set \`"version": ${HOPPER_CONFIG_VERSION}\` or upgrade Hopper if using a newer config format.`,
      },
    ]);
  }

  const parsed = HopperConfigSchema.safeParse(rootObject);
  const schemaIssues = parsed.success ? [] : mapZodIssues(parsed.error.issues);
  const crossFieldIssues = collectCrossFieldIssues(rootObject);
  const allIssues = [...schemaIssues, ...crossFieldIssues];

  const [firstIssue, ...restIssues] = allIssues;

  if (firstIssue !== undefined) {
    return createFailure("schema", location, [firstIssue, ...restIssues]);
  }

  if (!parsed.success) {
    return createFailure("schema", location, [
      {
        path: "<root>",
        message: "Hopper Config failed schema validation.",
      },
    ]);
  }

  return {
    ok: true,
    configPath: location.configPath,
    projectRoot: location.projectRoot,
    config: parsed.data,
  };
};

export const validateHopperConfigText = (
  rawText: string,
  location: HopperConfigLocation
): HopperConfigValidationResult => {
  let rawParsed: unknown;

  try {
    rawParsed = JSON.parse(rawText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);

    return createFailure("parse", location, [
      {
        path: "<root>",
        message: `Failed to parse strict JSON: ${detail}`,
      },
    ]);
  }

  const jsonParsed = JsonValueSchema.safeParse(rawParsed);

  if (!jsonParsed.success) {
    return createFailure("parse", location, [
      {
        path: "<root>",
        message:
          "Hopper Config JSON could not be decoded into a valid JSON value.",
      },
    ]);
  }

  return validateHopperConfigObject(jsonParsed.data, location);
};

export const loadHopperConfig = async (
  options: LoadHopperConfigOptions = {}
): Promise<HopperConfigValidationResult> => {
  const location = await resolveHopperConfigLocation(
    options.cwd ?? process.cwd()
  );

  let rawBytes: Buffer;

  try {
    rawBytes = await readFile(location.configPath);
  } catch (error) {
    const errno = NodeErrnoSchema.safeParse(error);

    if (errno.success && errno.data.code === "ENOENT") {
      return createFailure("discovery", location, [
        {
          path: "<root>",
          message: `Hopper Config file not found at ${location.configPath}.`,
          hint: `Run \`hopper init\` or create \`${HOPPER_CONFIG_FILENAME}\` at your project root.`,
        },
      ]);
    }

    const detail = error instanceof Error ? error.message : String(error);

    return createFailure("discovery", location, [
      {
        path: "<root>",
        message: `Failed to read Hopper Config at ${location.configPath}: ${detail}`,
      },
    ]);
  }

  let rawText: string;

  try {
    rawText = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
  } catch {
    return createFailure("discovery", location, [
      {
        path: "<root>",
        message: `Hopper Config at ${location.configPath} is not valid UTF-8 text.`,
      },
    ]);
  }

  return validateHopperConfigText(rawText, location);
};
