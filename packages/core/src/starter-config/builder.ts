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
} from "../hopper-config-schema.ts";
import addressReviewPrompt from "./prompts/address-review.md" with { type: "text" };
import fixChecksPrompt from "./prompts/fix-checks.md" with { type: "text" };
import implementPrompt from "./prompts/implement.md" with { type: "text" };
import reviewSpecPrompt from "./prompts/review-spec.md" with { type: "text" };
import reviewStandardsPrompt from "./prompts/review-standards.md" with { type: "text" };
import shipPrompt from "./prompts/ship.md" with { type: "text" };
import verifyPrompt from "./prompts/verify.md" with { type: "text" };
import { composeStarterFinalChecksCommand } from "./scripts.ts";
import type { StarterConfigCommandSlots } from "./scripts.ts";

export const STARTER_CONFIG_SCHEMA_URL =
  "https://raw.githubusercontent.com/robertsamarji/hopper/main/schemas/hopper.v1.schema.json";

export const STARTER_CONFIG_DEFAULT_PIPELINE = "implement-and-ship";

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
const ADDRESS_REVIEW_PROMPT_PATH = ".hopper/prompts/address-review.md";
const VERIFY_PROMPT_PATH = ".hopper/prompts/verify.md";
const SHIP_PROMPT_PATH = ".hopper/prompts/ship.md";

const IMPLEMENT_TIMEOUT_SECONDS = 1200;
const CHECK_TIMEOUT_SECONDS = 120;
const TYPECHECK_TIMEOUT_SECONDS = 180;
const TEST_TIMEOUT_SECONDS = 300;
const REVIEW_TIMEOUT_SECONDS = 300;
const ADDRESS_REVIEW_TIMEOUT_SECONDS = 600;
const VERIFY_TIMEOUT_SECONDS = 600;
const FINAL_CHECKS_TIMEOUT_SECONDS = 480;
const SHIP_TIMEOUT_SECONDS = 600;

const SUMMARIZER_TIMEOUT_SECONDS = 120;
const FIX_CHECKS_TIMEOUT_SECONDS = 300;
const FIX_CHECKS_MAX_OUTPUT_CHARS = 12_000;
const FIX_CHECKS_MAX_RETRIES = 2;

const STARTER_CONFIG_PROMPT_ASSETS: readonly StarterConfigPromptAsset[] = [
  { relativePath: IMPLEMENT_PROMPT_PATH, content: implementPrompt },
  { relativePath: FIX_CHECKS_PROMPT_PATH, content: fixChecksPrompt },
  {
    relativePath: REVIEW_STANDARDS_PROMPT_PATH,
    content: reviewStandardsPrompt,
  },
  { relativePath: REVIEW_SPEC_PROMPT_PATH, content: reviewSpecPrompt },
  { relativePath: ADDRESS_REVIEW_PROMPT_PATH, content: addressReviewPrompt },
  { relativePath: VERIFY_PROMPT_PATH, content: verifyPrompt },
  { relativePath: SHIP_PROMPT_PATH, content: shipPrompt },
];

export const getStarterConfigPromptAssets =
  (): readonly StarterConfigPromptAsset[] =>
    STARTER_CONFIG_PROMPT_ASSETS.map((asset) => ({ ...asset }));

const createFixChecksOnFailHandler = (primaryModel: string): OnFailHandler => ({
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
    maxRetries: FIX_CHECKS_MAX_RETRIES,
  },
});

const createStarterCommandStep = (input: {
  name: string;
  command: string;
  timeoutSeconds: number;
  primaryModel: string;
}): CommandStep => ({
  name: input.name,
  type: "command",
  command: input.command,
  timeoutSeconds: input.timeoutSeconds,
  addToContext: { mode: "basic" },
  onSuccess: { action: "continue" },
  onFail: createFixChecksOnFailHandler(input.primaryModel),
});

const createStarterPromptStep = (input: {
  name: string;
  primaryModel: string;
  permissions: PromptPermissions;
  timeoutSeconds: number;
  promptPath: string;
  summarizerModel?: string;
}): IsolatedPromptStep => ({
  name: input.name,
  type: "prompt",
  model: input.primaryModel,
  permissions: input.permissions,
  timeoutSeconds: input.timeoutSeconds,
  prompt: {
    source: "file",
    path: input.promptPath,
  },
  addToContext:
    input.summarizerModel === undefined
      ? { mode: "none" }
      : {
          mode: "summarize",
          model: input.summarizerModel,
          timeoutSeconds: SUMMARIZER_TIMEOUT_SECONDS,
        },
});

export const serializeStarterConfig = (config: HopperConfig): string =>
  `${JSON.stringify(config, null, 2)}\n`;

export const buildStarterConfig = (
  input: BuildStarterConfigInput
): BuiltStarterConfig => {
  const { primaryModel, summarizerModel, scripts } = input;
  const finalChecksCommand = composeStarterFinalChecksCommand(scripts);

  const steps: IsolatedStep[] = [
    createStarterPromptStep({
      name: "implement",
      primaryModel,
      permissions: "auto",
      timeoutSeconds: IMPLEMENT_TIMEOUT_SECONDS,
      promptPath: IMPLEMENT_PROMPT_PATH,
      summarizerModel,
    }),
    createStarterCommandStep({
      name: "check",
      command: scripts.check,
      timeoutSeconds: CHECK_TIMEOUT_SECONDS,
      primaryModel,
    }),
    createStarterCommandStep({
      name: "typecheck",
      command: scripts.typecheck,
      timeoutSeconds: TYPECHECK_TIMEOUT_SECONDS,
      primaryModel,
    }),
    createStarterCommandStep({
      name: "test",
      command: scripts.test,
      timeoutSeconds: TEST_TIMEOUT_SECONDS,
      primaryModel,
    }),
    createStarterPromptStep({
      name: "review-standards",
      primaryModel,
      permissions: "plan",
      timeoutSeconds: REVIEW_TIMEOUT_SECONDS,
      promptPath: REVIEW_STANDARDS_PROMPT_PATH,
      summarizerModel,
    }),
    createStarterPromptStep({
      name: "review-spec",
      primaryModel,
      permissions: "plan",
      timeoutSeconds: REVIEW_TIMEOUT_SECONDS,
      promptPath: REVIEW_SPEC_PROMPT_PATH,
      summarizerModel,
    }),
    createStarterPromptStep({
      name: "address-review",
      primaryModel,
      permissions: "auto",
      timeoutSeconds: ADDRESS_REVIEW_TIMEOUT_SECONDS,
      promptPath: ADDRESS_REVIEW_PROMPT_PATH,
      summarizerModel,
    }),
    createStarterPromptStep({
      name: "verify",
      primaryModel,
      permissions: "auto",
      timeoutSeconds: VERIFY_TIMEOUT_SECONDS,
      promptPath: VERIFY_PROMPT_PATH,
      summarizerModel,
    }),
    createStarterCommandStep({
      name: "final-checks",
      command: finalChecksCommand,
      timeoutSeconds: FINAL_CHECKS_TIMEOUT_SECONDS,
      primaryModel,
    }),
    createStarterPromptStep({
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
    defaultPipeline: STARTER_CONFIG_DEFAULT_PIPELINE,
    flow: structuredClone(STARTER_CONFIG_FLOW_FILTER),
    pipelines: {
      [STARTER_CONFIG_DEFAULT_PIPELINE]: {
        conversation: "isolated",
        steps,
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
