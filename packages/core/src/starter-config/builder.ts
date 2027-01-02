import {
  HOPPER_CONFIG_FILENAME,
  HOPPER_CONFIG_VERSION,
} from "../hopper-config-schema.ts";
import type {
  CommandStep,
  FlowFilter,
  HopperConfig,
  IsolatedPromptStep,
  IsolatedStep,
  OnFailHandler,
  PromptPermissions,
  SharedInheritedPromptStep,
  SharedIsolatedPromptStep,
  SharedPromptAddToContext,
  SharedStep,
  WorkspaceSetup,
} from "../hopper-config-schema.ts";
import addressReviewPrompt from "./prompts/address-review.md" with { type: "text" };
import fixChecksPrompt from "./prompts/fix-checks.md" with { type: "text" };
import implementPrompt from "./prompts/implement.md" with { type: "text" };
import reviewAndFixSharedPrompt from "./prompts/review-and-fix-shared.md" with { type: "text" };
import reviewSpecPrompt from "./prompts/review-spec.md" with { type: "text" };
import reviewStandardsPrompt from "./prompts/review-standards.md" with { type: "text" };
import shipPrompt from "./prompts/ship.md" with { type: "text" };
import verifyPrompt from "./prompts/verify.md" with { type: "text" };
import { composeStarterFinalChecksCommand } from "./scripts.ts";
import type { StarterConfigCommandSlots } from "./scripts.ts";

export const STARTER_CONFIG_SCHEMA_URL =
  "https://raw.githubusercontent.com/robertsamarji/hopper/main/schemas/hopper.v1.schema.json";

export const STARTER_CONFIG_ISOLATED_PIPELINE = "implement-and-ship-isolated";

export const STARTER_CONFIG_SHARED_PIPELINE = "implement-and-ship-shared";

export const STARTER_CONFIG_PIPELINE_NAMES = [
  STARTER_CONFIG_ISOLATED_PIPELINE,
  STARTER_CONFIG_SHARED_PIPELINE,
] as const;

export type StarterConfigPipelineName =
  (typeof STARTER_CONFIG_PIPELINE_NAMES)[number];

export const STARTER_CONFIG_DEFAULT_PIPELINE: StarterConfigPipelineName =
  STARTER_CONFIG_ISOLATED_PIPELINE;

export const resolveStarterDefaultPipeline = (
  value: string
): StarterConfigPipelineName | null => {
  if (value === "isolated" || value === STARTER_CONFIG_ISOLATED_PIPELINE) {
    return STARTER_CONFIG_ISOLATED_PIPELINE;
  }

  if (value === "shared" || value === STARTER_CONFIG_SHARED_PIPELINE) {
    return STARTER_CONFIG_SHARED_PIPELINE;
  }

  return null;
};

export const STARTER_CONFIG_WORKSPACE_DEFAULTS = {
  mode: "worktree",
  baseBranch: {
    mode: "auto",
  },
  copyFiles: [],
  cleanup: "on-success",
  requireCleanExit: true,
} as const;

export const STARTER_CONFIG_FLOW_FILTER: FlowFilter = {
  includeLabels: {
    mode: "match-any",
    labels: ["ready-for-agent"],
  },
  excludeLabels: {
    mode: "any",
    labels: ["needs-triage", "needs-info", "ready-for-human", "wontfix"],
  },
  skipParentIssues: true,
  skipBlockedIssues: true,
  skipIssuesWithOpenPr: true,
  excludeIssueTypes: {
    mode: "none",
  },
};

export interface StarterConfigPromptAsset {
  relativePath: string;
  content: string;
}

export interface StarterConfigManifestEntry {
  relativePath: string;
  content: string;
  kind: "prompt" | "config";
}

export type BuildStarterConfigScriptsInput = StarterConfigCommandSlots;

export interface BuildStarterConfigInput {
  primaryModel: string;
  summarizerModel: string;
  scripts: BuildStarterConfigScriptsInput;
  defaultPipeline?: StarterConfigPipelineName;
  workspaceSetup?: WorkspaceSetup;
}

export interface BuiltStarterConfig {
  config: HopperConfig;
  configJson: string;
  manifest: readonly StarterConfigManifestEntry[];
}

const IMPLEMENT_PROMPT_PATH = ".hopper/prompts/implement.md";
const FIX_CHECKS_PROMPT_PATH = ".hopper/prompts/fix-checks.md";
const REVIEW_STANDARDS_PROMPT_PATH = ".hopper/prompts/review-standards.md";
const REVIEW_SPEC_PROMPT_PATH = ".hopper/prompts/review-spec.md";

const REVIEW_AND_FIX_SHARED_PROMPT_PATH =
  ".hopper/prompts/review-and-fix-shared.md";

const ADDRESS_REVIEW_PROMPT_PATH = ".hopper/prompts/address-review.md";
const VERIFY_PROMPT_PATH = ".hopper/prompts/verify.md";
const SHIP_PROMPT_PATH = ".hopper/prompts/ship.md";

const IMPLEMENT_TIMEOUT_SECONDS = 1200;
const CHECKS_TIMEOUT_SECONDS = 480;
const REVIEW_TIMEOUT_SECONDS = 300;
const REVIEW_AND_FIX_SHARED_TIMEOUT_SECONDS = 900;
const ADDRESS_REVIEW_TIMEOUT_SECONDS = 600;
const VERIFY_TIMEOUT_SECONDS = 600;
const FINAL_CHECKS_TIMEOUT_SECONDS = 480;
const SHIP_TIMEOUT_SECONDS = 600;

const SUMMARIZER_TIMEOUT_SECONDS = 120;
const FIX_CHECKS_TIMEOUT_SECONDS = 600;
const FIX_CHECKS_MAX_OUTPUT_CHARS = 12_000;
const CHECKS_FIX_MAX_RETRIES = 3;
const FINAL_CHECKS_FIX_MAX_RETRIES = 2;

const STARTER_CONFIG_PROMPT_ASSETS: readonly StarterConfigPromptAsset[] = [
  { relativePath: IMPLEMENT_PROMPT_PATH, content: implementPrompt },
  { relativePath: FIX_CHECKS_PROMPT_PATH, content: fixChecksPrompt },
  {
    relativePath: REVIEW_STANDARDS_PROMPT_PATH,
    content: reviewStandardsPrompt,
  },
  { relativePath: REVIEW_SPEC_PROMPT_PATH, content: reviewSpecPrompt },
  {
    relativePath: REVIEW_AND_FIX_SHARED_PROMPT_PATH,
    content: reviewAndFixSharedPrompt,
  },
  { relativePath: ADDRESS_REVIEW_PROMPT_PATH, content: addressReviewPrompt },
  { relativePath: VERIFY_PROMPT_PATH, content: verifyPrompt },
  { relativePath: SHIP_PROMPT_PATH, content: shipPrompt },
];

export const getStarterConfigPromptAssets =
  (): readonly StarterConfigPromptAsset[] =>
    STARTER_CONFIG_PROMPT_ASSETS.map((asset) => ({ ...asset }));

const createFixChecksOnFailHandler = (
  primaryModel: string,
  maxRetries: number
): OnFailHandler => ({
  action: "prompt",
  model: primaryModel,
  permissions: "auto",
  timeoutSeconds: FIX_CHECKS_TIMEOUT_SECONDS,
  prompt: {
    source: "file",
    path: FIX_CHECKS_PROMPT_PATH,
  },
  maxOutputChars: FIX_CHECKS_MAX_OUTPUT_CHARS,
  // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
  then: {
    action: "retry",
    maxRetries,
  },
});

const createStarterCommandStep = (input: {
  name: string;
  command: string;
  timeoutSeconds: number;
  primaryModel: string;
  maxRetries: number;
}): CommandStep => ({
  name: input.name,
  type: "command",
  command: input.command,
  timeoutSeconds: input.timeoutSeconds,
  addToContext: { mode: "basic" },
  onSuccess: { action: "continue" },
  onFail: createFixChecksOnFailHandler(input.primaryModel, input.maxRetries),
});

interface StarterPromptStepBaseInput {
  name: string;
  primaryModel: string;
  permissions: PromptPermissions;
  timeoutSeconds: number;
  promptPath: string;
}

const createBasePromptStep = (
  input: StarterPromptStepBaseInput
): SharedInheritedPromptStep => ({
  name: input.name,
  type: "prompt",
  model: input.primaryModel,
  permissions: input.permissions,
  timeoutSeconds: input.timeoutSeconds,
  prompt: {
    source: "file",
    path: input.promptPath,
  },
});

const createSharedPromptStep = (
  input: StarterPromptStepBaseInput & {
    addToContext?: SharedPromptAddToContext;
  }
): SharedInheritedPromptStep => {
  const step = createBasePromptStep(input);

  if (input.addToContext !== undefined) {
    step.addToContext = input.addToContext;
  }

  return step;
};

const createSharedIsolatedPromptStep = (
  input: StarterPromptStepBaseInput
): SharedIsolatedPromptStep => ({
  ...createBasePromptStep(input),
  conversation: "isolated",
});

const createIsolatedPromptStep = (
  input: StarterPromptStepBaseInput & {
    summarizerModel?: string;
  }
): IsolatedPromptStep => ({
  ...createBasePromptStep(input),
  addToContext:
    input.summarizerModel === undefined
      ? { mode: "none" }
      : {
          mode: "summarize",
          model: input.summarizerModel,
          timeoutSeconds: SUMMARIZER_TIMEOUT_SECONDS,
        },
});

const createChecksCommandStep = (input: {
  checksCommand: string;
  primaryModel: string;
}): CommandStep =>
  createStarterCommandStep({
    name: "checks",
    command: input.checksCommand,
    timeoutSeconds: CHECKS_TIMEOUT_SECONDS,
    primaryModel: input.primaryModel,
    maxRetries: CHECKS_FIX_MAX_RETRIES,
  });

const createFinalChecksCommandStep = (input: {
  finalChecksCommand: string;
  primaryModel: string;
}): CommandStep =>
  createStarterCommandStep({
    name: "final-checks",
    command: input.finalChecksCommand,
    timeoutSeconds: FINAL_CHECKS_TIMEOUT_SECONDS,
    primaryModel: input.primaryModel,
    maxRetries: FINAL_CHECKS_FIX_MAX_RETRIES,
  });

export const serializeStarterConfig = (config: HopperConfig): string =>
  `${JSON.stringify(config, null, 2)}\n`;

export const buildStarterConfig = (
  input: BuildStarterConfigInput
): BuiltStarterConfig => {
  const {
    primaryModel,
    summarizerModel,
    scripts,
    defaultPipeline = STARTER_CONFIG_DEFAULT_PIPELINE,
    workspaceSetup = { mode: "none" },
  } = input;

  const checksCommand = composeStarterFinalChecksCommand(scripts);

  const isolatedSteps: IsolatedStep[] = [
    createIsolatedPromptStep({
      name: "implement",
      primaryModel,
      permissions: "auto",
      timeoutSeconds: IMPLEMENT_TIMEOUT_SECONDS,
      promptPath: IMPLEMENT_PROMPT_PATH,
      summarizerModel,
    }),
    createChecksCommandStep({ checksCommand, primaryModel }),
    createIsolatedPromptStep({
      name: "review-standards",
      primaryModel,
      permissions: "auto",
      timeoutSeconds: REVIEW_TIMEOUT_SECONDS,
      promptPath: REVIEW_STANDARDS_PROMPT_PATH,
      summarizerModel,
    }),
    createIsolatedPromptStep({
      name: "review-spec",
      primaryModel,
      permissions: "auto",
      timeoutSeconds: REVIEW_TIMEOUT_SECONDS,
      promptPath: REVIEW_SPEC_PROMPT_PATH,
      summarizerModel,
    }),
    createIsolatedPromptStep({
      name: "address-review",
      primaryModel,
      permissions: "auto",
      timeoutSeconds: ADDRESS_REVIEW_TIMEOUT_SECONDS,
      promptPath: ADDRESS_REVIEW_PROMPT_PATH,
      summarizerModel,
    }),
    createIsolatedPromptStep({
      name: "verify",
      primaryModel,
      permissions: "auto",
      timeoutSeconds: VERIFY_TIMEOUT_SECONDS,
      promptPath: VERIFY_PROMPT_PATH,
      summarizerModel,
    }),
    createFinalChecksCommandStep({
      finalChecksCommand: checksCommand,
      primaryModel,
    }),
    createIsolatedPromptStep({
      name: "ship",
      primaryModel,
      permissions: "dangerously-skip",
      timeoutSeconds: SHIP_TIMEOUT_SECONDS,
      promptPath: SHIP_PROMPT_PATH,
    }),
  ];

  const sharedSteps: SharedStep[] = [
    createSharedPromptStep({
      name: "implement",
      primaryModel,
      permissions: "auto",
      timeoutSeconds: IMPLEMENT_TIMEOUT_SECONDS,
      promptPath: IMPLEMENT_PROMPT_PATH,
    }),
    createChecksCommandStep({ checksCommand, primaryModel }),
    createSharedPromptStep({
      name: "review-and-fix",
      primaryModel,
      permissions: "auto",
      timeoutSeconds: REVIEW_AND_FIX_SHARED_TIMEOUT_SECONDS,
      promptPath: REVIEW_AND_FIX_SHARED_PROMPT_PATH,
    }),
    createSharedPromptStep({
      name: "verify",
      primaryModel,
      permissions: "auto",
      timeoutSeconds: VERIFY_TIMEOUT_SECONDS,
      promptPath: VERIFY_PROMPT_PATH,
      addToContext: { mode: "response" },
    }),
    createFinalChecksCommandStep({
      finalChecksCommand: checksCommand,
      primaryModel,
    }),
    createSharedIsolatedPromptStep({
      name: "ship",
      primaryModel,
      permissions: "dangerously-skip",
      timeoutSeconds: SHIP_TIMEOUT_SECONDS,
      promptPath: SHIP_PROMPT_PATH,
    }),
  ];

  const config: HopperConfig = {
    $schema: STARTER_CONFIG_SCHEMA_URL,
    version: HOPPER_CONFIG_VERSION,
    defaultPipeline,
    workspace: {
      mode: STARTER_CONFIG_WORKSPACE_DEFAULTS.mode,
      baseBranch: { mode: STARTER_CONFIG_WORKSPACE_DEFAULTS.baseBranch.mode },
      copyFiles: [...STARTER_CONFIG_WORKSPACE_DEFAULTS.copyFiles],
      setup: structuredClone(workspaceSetup),
      cleanup: STARTER_CONFIG_WORKSPACE_DEFAULTS.cleanup,
      requireCleanExit: STARTER_CONFIG_WORKSPACE_DEFAULTS.requireCleanExit,
    },
    flow: structuredClone(STARTER_CONFIG_FLOW_FILTER),
    pipelines: {
      [STARTER_CONFIG_ISOLATED_PIPELINE]: {
        conversation: "isolated",
        steps: isolatedSteps,
      },
      [STARTER_CONFIG_SHARED_PIPELINE]: {
        conversation: "shared",
        steps: sharedSteps,
      },
    },
  };

  const configJson = serializeStarterConfig(config);

  const manifest: StarterConfigManifestEntry[] = [
    ...STARTER_CONFIG_PROMPT_ASSETS.map((asset) => ({
      relativePath: asset.relativePath,
      content: asset.content,
      kind: "prompt" as const,
    })),
    {
      relativePath: HOPPER_CONFIG_FILENAME,
      content: configJson,
      kind: "config" as const,
    },
  ];

  return {
    config,
    configJson,
    manifest,
  };
};
