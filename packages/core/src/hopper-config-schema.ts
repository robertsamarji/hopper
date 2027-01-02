import { z } from "zod";

export const HOPPER_CONFIG_VERSION = 1 as const;
export const HOPPER_CONFIG_FILENAME = "hopper.json";
export const HOPPER_CONFIG_SCHEMA_FILENAME = "hopper.v1.schema.json";

const TRIMMED_NON_EMPTY_PATTERN = /^\S(?:.*\S)?$/u;
const NON_BLANK_PATTERN = /\S/u;
const SLASH_COMMAND_PATTERN = /^\/[A-Za-z0-9][A-Za-z0-9._:-]*$/u;

export const DISALLOWED_SLASH_COMMANDS = [
  "/goal",
  "/compact",
  "/schedule",
  "/swarm",
  "/teamwork",
  "/learn",
  "/usage",
  "/plan",
  "/grill-me",
] as const;

const DISALLOWED_SLASH_COMMAND_SET = new Set<string>(DISALLOWED_SLASH_COMMANDS);

export const TrimmedNonEmptyStringSchema = z
  .string()
  .regex(
    TRIMMED_NON_EMPTY_PATTERN,
    "Must be a trimmed non-empty string with no leading or trailing whitespace."
  );

export const NonBlankStringSchema = z
  .string()
  .regex(
    NON_BLANK_PATTERN,
    "Must contain at least one non-whitespace character."
  );

export const PositiveIntSchema = z
  .number()
  .int()
  .min(1, "Must be a positive integer (>= 1).");

export const PromptSourceSchema = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("inline"),
    text: NonBlankStringSchema,
  }),
  z.strictObject({
    source: z.literal("file"),
    path: TrimmedNonEmptyStringSchema,
  }),
]);

export type PromptSource = z.infer<typeof PromptSourceSchema>;

export const PromptPermissionsSchema = z
  .enum(["plan", "accept-edits", "auto", "dangerously-skip"])
  .describe(
    'Permission mode for `agy acp` prompt turns. "plan", "accept-edits", and "auto" apply their ACP mode via `session/set_mode` and auto-reject interactive `session/request_permission` prompts: "plan" denies shell commands (such as `git` or `gh`) on stock `agy` settings so reserve it for read-only file analysis or planning; "accept-edits" auto-accepts file edits; "auto" is recommended for steps that run `git`, `gh`, or other shell commands in the OS sandbox. "dangerously-skip" spawns `agy acp --dangerously-skip-permissions` (without `session/set_mode`) and silently auto-approves interactive `session/request_permission` prompts (`allow_once`, falling back to `allow_always` when `allow_once` is absent), rejecting only when no allow option is offered. Across all modes, prompt turns are sent as two ACP text blocks so assembled payloads never trigger unintended slash commands; opt into slash commands explicitly via `slashCommands`.'
  );

export const SlashCommandSchema = z
  .string()
  .regex(
    SLASH_COMMAND_PATTERN,
    "Slash command must start with `/` followed by an ASCII letter or digit and contain only letters, digits, `.`, `_`, `:`, or `-` (no whitespace or nested slashes)."
  )
  .refine((value) => !DISALLOWED_SLASH_COMMAND_SET.has(value.toLowerCase()), {
    message:
      "This built-in `agy` slash command is meta, interactive, redundant, or out of scope for Hopper Runs.",
  });

export const SlashCommandsSchema = z
  .array(SlashCommandSchema)
  .superRefine((commands, ctx) => {
    const seen = new Map<string, string>();

    for (const [index, entry] of commands.entries()) {
      const normalized = entry.toLowerCase();
      const existing = seen.get(normalized);

      if (existing !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [index],
          message: `Duplicate slash command ${JSON.stringify(entry)} conflicts case-insensitively with ${JSON.stringify(existing)}.`,
        });
        continue;
      }

      seen.set(normalized, entry);
    }
  })
  .describe(
    'Optional ordered list of `agy` slash commands (for example `["/browser"]` or local skill commands) activated for this prompt turn in ACP `prompt[0]`. Omitting `slashCommands` or passing `[]` disables slash commands for the turn.'
  );

const PromptTimeoutSecondsSchema = PositiveIntSchema.describe(
  "Maximum active execution time in seconds for this prompt turn. Pauses while waiting for a human to answer a mid-step Agent Question, unlike wall-clock command timeouts."
);

export type PromptPermissions = z.infer<typeof PromptPermissionsSchema>;

const PromptAddToContextNoneSchema = z.strictObject({
  mode: z.literal("none"),
});

const PromptAddToContextResponseSchema = z.strictObject({
  mode: z.literal("response"),
  maxChars: PositiveIntSchema.optional(),
});

const PromptAddToContextSummarizeSchema = z.strictObject({
  mode: z.literal("summarize"),
  model: TrimmedNonEmptyStringSchema,
  timeoutSeconds: PositiveIntSchema,
});

export const PromptAddToContextSchema = z.discriminatedUnion("mode", [
  PromptAddToContextNoneSchema,
  PromptAddToContextResponseSchema,
  PromptAddToContextSummarizeSchema,
]);

export type PromptAddToContext = z.infer<typeof PromptAddToContextSchema>;

export const SharedPromptAddToContextSchema = z.discriminatedUnion("mode", [
  PromptAddToContextNoneSchema,
  PromptAddToContextResponseSchema,
]);

export type SharedPromptAddToContext = z.infer<
  typeof SharedPromptAddToContextSchema
>;

export const CommandAddToContextSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("none"),
  }),
  z.strictObject({
    mode: z.literal("basic"),
  }),
  z.strictObject({
    mode: z.literal("full"),
    maxOutputChars: PositiveIntSchema,
  }),
]);

export type CommandAddToContext = z.infer<typeof CommandAddToContextSchema>;

export const ContinueActionSchema = z.strictObject({
  action: z.literal("continue"),
});

export type ContinueAction = z.infer<typeof ContinueActionSchema>;

export const StopActionSchema = z.strictObject({
  action: z.literal("stop"),
  outcome: z.enum(["success", "fail"]),
});

export type StopAction = z.infer<typeof StopActionSchema>;

export const RetryActionSchema = z.strictObject({
  action: z.literal("retry"),
  maxRetries: PositiveIntSchema,
});

export type RetryAction = z.infer<typeof RetryActionSchema>;

export const JumpActionSchema = z.strictObject({
  action: z.literal("jump"),
  target: TrimmedNonEmptyStringSchema,
  maxJumps: PositiveIntSchema,
});

export type JumpAction = z.infer<typeof JumpActionSchema>;

export const OnSuccessThenSchema = z.discriminatedUnion("action", [
  ContinueActionSchema,
  StopActionSchema,
  JumpActionSchema,
]);

export type OnSuccessThen = z.infer<typeof OnSuccessThenSchema>;

export const OnFailThenSchema = z.discriminatedUnion("action", [
  ContinueActionSchema,
  StopActionSchema,
  JumpActionSchema,
  RetryActionSchema,
]);

export type OnFailThen = z.infer<typeof OnFailThenSchema>;

const createPromptOutcomeHandlerSchema = <TThen extends z.ZodType>(
  thenSchema: TThen
) =>
  z.strictObject({
    action: z.literal("prompt"),
    model: TrimmedNonEmptyStringSchema,
    permissions: PromptPermissionsSchema,
    timeoutSeconds: PromptTimeoutSecondsSchema,
    slashCommands: SlashCommandsSchema.optional(),
    prompt: PromptSourceSchema,
    maxOutputChars: PositiveIntSchema,
    // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
    then: thenSchema,
  });

const createCommandOutcomeHandlerSchema = <TThen extends z.ZodType>(
  thenSchema: TThen
) =>
  z.strictObject({
    action: z.literal("command"),
    command: NonBlankStringSchema,
    timeoutSeconds: PositiveIntSchema,
    // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
    then: thenSchema,
  });

export const OnSuccessPromptHandlerSchema =
  createPromptOutcomeHandlerSchema(OnSuccessThenSchema);

export const OnSuccessCommandHandlerSchema =
  createCommandOutcomeHandlerSchema(OnSuccessThenSchema);

export const OnSuccessHandlerSchema = z.discriminatedUnion("action", [
  ContinueActionSchema,
  StopActionSchema,
  JumpActionSchema,
  OnSuccessPromptHandlerSchema,
  OnSuccessCommandHandlerSchema,
]);

export type OnSuccessHandler = z.infer<typeof OnSuccessHandlerSchema>;

export const OnFailPromptHandlerSchema =
  createPromptOutcomeHandlerSchema(OnFailThenSchema);

export const OnFailCommandHandlerSchema =
  createCommandOutcomeHandlerSchema(OnFailThenSchema);

export const OnFailHandlerSchema = z.discriminatedUnion("action", [
  RetryActionSchema,
  StopActionSchema,
  JumpActionSchema,
  OnFailPromptHandlerSchema,
  OnFailCommandHandlerSchema,
]);

export type OnFailHandler = z.infer<typeof OnFailHandlerSchema>;

export const CommandStepSchema = z.strictObject({
  name: TrimmedNonEmptyStringSchema,
  type: z.literal("command"),
  command: NonBlankStringSchema,
  timeoutSeconds: PositiveIntSchema,
  addToContext: CommandAddToContextSchema,
  onSuccess: OnSuccessHandlerSchema,
  onFail: OnFailHandlerSchema,
});

export type CommandStep = z.infer<typeof CommandStepSchema>;

const PromptStepBaseFields = {
  name: TrimmedNonEmptyStringSchema,
  type: z.literal("prompt"),
  model: TrimmedNonEmptyStringSchema,
  permissions: PromptPermissionsSchema,
  timeoutSeconds: PromptTimeoutSecondsSchema,
  slashCommands: SlashCommandsSchema.optional(),
  prompt: PromptSourceSchema,
};

export const IsolatedPromptStepSchema = z.strictObject({
  ...PromptStepBaseFields,
  addToContext: PromptAddToContextSchema,
});

export type IsolatedPromptStep = z.infer<typeof IsolatedPromptStepSchema>;

export const SharedInheritedPromptStepSchema = z.strictObject({
  ...PromptStepBaseFields,
  addToContext: SharedPromptAddToContextSchema.optional(),
});

export type SharedInheritedPromptStep = z.infer<
  typeof SharedInheritedPromptStepSchema
>;

export const SharedIsolatedPromptStepSchema = z.strictObject({
  ...PromptStepBaseFields,
  conversation: z.literal("isolated"),
  addToContext: PromptAddToContextSchema.optional(),
});

export type SharedIsolatedPromptStep = z.infer<
  typeof SharedIsolatedPromptStepSchema
>;

export const SharedPromptStepSchema = z.union([
  SharedInheritedPromptStepSchema,
  SharedIsolatedPromptStepSchema,
]);

export type SharedPromptStep = z.infer<typeof SharedPromptStepSchema>;

export const IsolatedStepSchema = z.discriminatedUnion("type", [
  IsolatedPromptStepSchema,
  CommandStepSchema,
]);

export type IsolatedStep = z.infer<typeof IsolatedStepSchema>;

export const SharedStepSchema = z.union([
  SharedInheritedPromptStepSchema,
  SharedIsolatedPromptStepSchema,
  CommandStepSchema,
]);

export type SharedStep = z.infer<typeof SharedStepSchema>;

export const IsolatedPipelineSchema = z.strictObject({
  conversation: z.literal("isolated"),
  steps: z
    .array(IsolatedStepSchema)
    .min(1, "Pipeline must contain at least one step."),
});

export type IsolatedPipeline = z.infer<typeof IsolatedPipelineSchema>;

export const SharedPipelineSchema = z.strictObject({
  conversation: z.literal("shared"),
  steps: z
    .array(SharedStepSchema)
    .min(1, "Pipeline must contain at least one step."),
});

export type SharedPipeline = z.infer<typeof SharedPipelineSchema>;

export const PipelineSchema = z.discriminatedUnion("conversation", [
  IsolatedPipelineSchema,
  SharedPipelineSchema,
]);

export type Pipeline = z.infer<typeof PipelineSchema>;

const NonEmptyLabelsArraySchema = z
  .array(TrimmedNonEmptyStringSchema)
  .min(1, "Must include at least one label.");

export const IncludeLabelsFilterSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("all"),
  }),
  z.strictObject({
    mode: z.literal("match-all"),
    labels: NonEmptyLabelsArraySchema,
  }),
  z.strictObject({
    mode: z.literal("match-any"),
    labels: NonEmptyLabelsArraySchema,
  }),
]);

export type IncludeLabelsFilter = z.infer<typeof IncludeLabelsFilterSchema>;

export const ExcludeLabelsFilterSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("none"),
  }),
  z.strictObject({
    mode: z.literal("any"),
    labels: NonEmptyLabelsArraySchema,
  }),
]);

export type ExcludeLabelsFilter = z.infer<typeof ExcludeLabelsFilterSchema>;

export const ExcludeIssueTypesFilterSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("none"),
  }),
  z.strictObject({
    mode: z.literal("any"),
    types: z
      .array(TrimmedNonEmptyStringSchema)
      .min(1, "Must include at least one issue type."),
  }),
]);

export type ExcludeIssueTypesFilter = z.infer<
  typeof ExcludeIssueTypesFilterSchema
>;

export const FlowFilterSchema = z.strictObject({
  includeLabels: IncludeLabelsFilterSchema,
  excludeLabels: ExcludeLabelsFilterSchema,
  skipParentIssues: z.boolean(),
  skipBlockedIssues: z.boolean(),
  skipIssuesWithOpenPr: z.boolean(),
  excludeIssueTypes: ExcludeIssueTypesFilterSchema,
});

export type FlowFilter = z.infer<typeof FlowFilterSchema>;

export const PipelinesRecordSchema = z
  .record(TrimmedNonEmptyStringSchema, PipelineSchema)
  .refine((pipelines) => Object.keys(pipelines).length > 0, {
    message: "At least one pipeline must be declared in `pipelines`.",
  });

export const WorkspaceInPlaceSchema = z.strictObject({
  mode: z.literal("in-place"),
});

export type WorkspaceInPlace = z.infer<typeof WorkspaceInPlaceSchema>;

export const WorkspaceBaseBranchSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("auto"),
  }),
  z.strictObject({
    mode: z.literal("branch"),
    name: TrimmedNonEmptyStringSchema,
  }),
]);

export type WorkspaceBaseBranch = z.infer<typeof WorkspaceBaseBranchSchema>;

export const WorkspaceSetupSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("none"),
  }),
  z.strictObject({
    mode: z.literal("command"),
    command: NonBlankStringSchema,
    timeoutSeconds: PositiveIntSchema,
  }),
]);

export type WorkspaceSetup = z.infer<typeof WorkspaceSetupSchema>;

export const WorkspaceCleanupPolicySchema = z.enum([
  "on-success",
  "always",
  "never",
]);

export type WorkspaceCleanupPolicy = z.infer<
  typeof WorkspaceCleanupPolicySchema
>;

export const WorkspaceWorktreeSchema = z.strictObject({
  mode: z.literal("worktree"),
  baseBranch: WorkspaceBaseBranchSchema,
  copyFiles: z.array(TrimmedNonEmptyStringSchema),
  setup: WorkspaceSetupSchema,
  cleanup: WorkspaceCleanupPolicySchema,
  requireCleanExit: z.boolean(),
});

export type WorkspaceWorktree = z.infer<typeof WorkspaceWorktreeSchema>;

export const WorkspaceConfigSchema = z.discriminatedUnion("mode", [
  WorkspaceInPlaceSchema,
  WorkspaceWorktreeSchema,
]);

export type WorkspaceConfig = z.infer<typeof WorkspaceConfigSchema>;

export const HopperConfigSchema = z.strictObject({
  $schema: TrimmedNonEmptyStringSchema.optional(),
  version: z.literal(HOPPER_CONFIG_VERSION),
  defaultPipeline: TrimmedNonEmptyStringSchema,
  workspace: WorkspaceConfigSchema,
  flow: FlowFilterSchema,
  pipelines: PipelinesRecordSchema,
});

export type HopperConfig = z.infer<typeof HopperConfigSchema>;

const generateHopperConfigJsonSchema = () =>
  z.toJSONSchema(HopperConfigSchema, {
    target: "draft-2020-12",
  });

export const serializeHopperConfigJsonSchema = (): string =>
  `${JSON.stringify(generateHopperConfigJsonSchema(), null, 2)}\n`;
