/* oxlint-disable unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key. */
import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import {
  HOPPER_CONFIG_SCHEMA_FILENAME,
  HOPPER_CONFIG_VERSION,
  HopperConfigSchema,
  serializeHopperConfigJsonSchema,
} from "./hopper-config-schema.ts";
import type { JsonInput } from "./hopper-config.ts";

const makeValidConfig = () => ({
  $schema:
    "https://raw.githubusercontent.com/robertsamarji/hopper/main/schemas/hopper.v1.schema.json",
  version: HOPPER_CONFIG_VERSION,
  defaultPipeline: "implement",
  workspace: {
    mode: "in-place" as const,
  },
  flow: {
    includeLabels: {
      mode: "match-all" as const,
      labels: ["hopper", "ready-for-agent"],
    },
    excludeLabels: { mode: "any" as const, labels: ["needs-updating"] },
    skipParentIssues: true,
    skipBlockedIssues: true,
    skipIssuesWithOpenPr: true,
    excludeIssueTypes: { mode: "any" as const, types: ["Epic", "Feature"] },
  },
  pipelines: {
    implement: {
      conversation: "isolated" as const,
      steps: [
        {
          name: "Implement",
          type: "prompt" as const,
          model: "gemini-4-neon-high",
          permissions: "auto" as const,
          timeoutSeconds: 600,
          prompt: { source: "file" as const, path: ".hopper/prompts/impl.md" },
          addToContext: {
            mode: "summarize" as const,
            model: "gemini-helium-low",
            timeoutSeconds: 120,
          },
        },
        {
          name: "Verify",
          type: "command" as const,
          command: "  bun run check &&\n  bun run test  ",
          timeoutSeconds: 180,
          addToContext: { mode: "full" as const, maxOutputChars: 8000 },
          onSuccess: { action: "continue" as const },
          onFail: {
            action: "prompt" as const,
            model: "gemini-4-neon-high",
            permissions: "accept-edits" as const,
            timeoutSeconds: 300,
            prompt: {
              source: "inline" as const,
              text: "\n  Fix issue #{{issue.number}}.\n",
            },
            maxOutputChars: 8000,
            then: { action: "retry" as const, maxRetries: 2 },
          },
        },
      ],
    },
    review: {
      conversation: "shared" as const,
      steps: [
        {
          name: "Review",
          type: "prompt" as const,
          model: "gemini-4-neon-high",
          permissions: "plan" as const,
          timeoutSeconds: 300,
          prompt: { source: "inline" as const, text: "Review the PR." },
        },
        {
          name: "Check",
          type: "command" as const,
          command: "bun run typecheck",
          timeoutSeconds: 60,
          addToContext: { mode: "basic" as const },
          onSuccess: {
            action: "command" as const,
            command: "echo ok",
            timeoutSeconds: 30,
            then: { action: "stop" as const, outcome: "success" as const },
          },
          onFail: {
            action: "command" as const,
            command: "bun run fix",
            timeoutSeconds: 60,
            then: { action: "continue" as const },
          },
        },
      ],
    },
  },
});

type JsonSchemaValue =
  | string
  | number
  | boolean
  | null
  | JsonSchemaValue[]
  | { [key: string]: JsonSchemaValue };

const JsonSchemaValueSchema: z.ZodType<JsonSchemaValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(JsonSchemaValueSchema),
    z.record(z.string(), JsonSchemaValueSchema),
  ])
);

const JsonSchemaObjectSchema = z.record(z.string(), JsonSchemaValueSchema);

const PermissionsNodeSchema = z.object({
  enum: z.array(z.string()),
  description: z.string(),
});

const TimeoutSecondsNodeSchema = z.object({
  type: z.literal("integer"),
  description: z.string(),
});

const collectFieldDescriptions = (
  node: JsonSchemaValue,
  fieldName: string,
  nodeSchema: z.ZodType<{ description: string }>,
  descriptions: string[] = []
): string[] => {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectFieldDescriptions(item, fieldName, nodeSchema, descriptions);
    }

    return descriptions;
  }

  const record = JsonSchemaObjectSchema.safeParse(node);

  if (!record.success) {
    return descriptions;
  }

  for (const [key, value] of Object.entries(record.data)) {
    if (key === fieldName) {
      const parsed = nodeSchema.safeParse(value);

      if (parsed.success) {
        descriptions.push(parsed.data.description);
      }
    }

    collectFieldDescriptions(value, fieldName, nodeSchema, descriptions);
  }

  return descriptions;
};

const parseWithSlashCommands = (slashCommands: string[]) =>
  HopperConfigSchema.safeParse({
    ...makeValidConfig(),
    pipelines: {
      work: {
        conversation: "shared",
        steps: [
          {
            name: "step",
            type: "prompt",
            model: "gemini-4-neon-high",
            permissions: "auto",
            timeoutSeconds: 60,
            slashCommands,
            prompt: { source: "inline", text: "Run" },
          },
        ],
      },
    },
    defaultPipeline: "work",
  });

describe("HopperConfigSchema", () => {
  it("accepts a complete valid Hopper Config with isolated and shared pipelines and exports Draft 2020-12 JSON Schema", () => {
    const input = makeValidConfig();
    const result = HopperConfigSchema.safeParse(input);

    expect(result.success).toBe(true);

    if (result.success) {
      expect(result.data.version).toBe(1);
      expect(result.data.defaultPipeline).toBe("implement");
      expect(result.data.workspace).toEqual({ mode: "in-place" });
      expect(result.data.pipelines.implement?.conversation).toBe("isolated");
      expect(result.data.pipelines.review?.conversation).toBe("shared");
    }

    const jsonSchema = z.toJSONSchema(HopperConfigSchema, {
      target: "draft-2020-12",
    });

    expect(jsonSchema.$schema).toBe(
      "https://json-schema.org/draft/2020-12/schema"
    );
    expect(jsonSchema.additionalProperties).toBe(false);
  });

  it("allows omitting root $schema and rejects $schema on nested objects or unknown keys anywhere", () => {
    const withoutSchema = makeValidConfig();
    const { $schema: _, ...rest } = withoutSchema;
    expect(HopperConfigSchema.safeParse(rest).success).toBe(true);

    expect(
      HopperConfigSchema.safeParse({
        ...makeValidConfig(),
        extraRootKey: true,
      }).success
    ).toBe(false);

    const nestedSchema = makeValidConfig();

    const withNested = {
      ...nestedSchema,
      flow: { ...nestedSchema.flow, $schema: "https://example.com/flow.json" },
    };

    expect(HopperConfigSchema.safeParse(withNested).success).toBe(false);

    const withExtraOnSuccess = makeValidConfig();

    const badVerify = {
      ...withExtraOnSuccess.pipelines.implement.steps[1],
      onSuccess: { action: "continue", extra: 1 },
    };

    expect(
      HopperConfigSchema.safeParse({
        ...withExtraOnSuccess,
        pipelines: {
          ...withExtraOnSuccess.pipelines,
          implement: {
            ...withExtraOnSuccess.pipelines.implement,
            steps: [withExtraOnSuccess.pipelines.implement.steps[0], badVerify],
          },
        },
      }).success
    ).toBe(false);
  });

  it("enforces trimmed non-empty strings, non-blank strings preserving whitespace, and positive integers", () => {
    const valid = makeValidConfig();

    expect(
      HopperConfigSchema.safeParse({ ...valid, $schema: "  https://x  " })
        .success
    ).toBe(false);
    expect(
      HopperConfigSchema.safeParse({ ...valid, defaultPipeline: " implement" })
        .success
    ).toBe(false);
    expect(
      HopperConfigSchema.safeParse({ ...valid, pipelines: {} }).success
    ).toBe(false);
    expect(
      HopperConfigSchema.safeParse({
        ...valid,
        pipelines: { " bad ": valid.pipelines.implement },
      }).success
    ).toBe(false);

    // Inline prompt with only whitespace fails, while indented multiline passes
    const badInline = makeValidConfig();

    const blankPromptStep = {
      ...badInline.pipelines.review.steps[0],
      prompt: { source: "inline" as const, text: "  \n\t  " },
    };

    expect(
      HopperConfigSchema.safeParse({
        ...badInline,
        pipelines: {
          review: {
            conversation: "shared",
            steps: [blankPromptStep],
          },
        },
        defaultPipeline: "review",
      }).success
    ).toBe(false);

    // Positive integers reject 0, negative, float, NaN, Infinity
    for (const badInt of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const badTimeout = makeValidConfig();

      const step = {
        ...badTimeout.pipelines.review.steps[0],
        timeoutSeconds: badInt,
      };

      expect(
        HopperConfigSchema.safeParse({
          ...badTimeout,
          defaultPipeline: "review",
          pipelines: {
            review: { conversation: "shared", steps: [step] },
          },
        }).success
      ).toBe(false);
    }
  });

  it("requires addToContext on isolated prompt steps and accepts optional none/response on shared prompt steps while rejecting summarize and invalid maxChars", () => {
    const base = makeValidConfig();

    const basePromptStep = {
      name: "Plan",
      type: "prompt" as const,
      model: "gemini-4-neon-high",
      permissions: "plan" as const,
      timeoutSeconds: 60,
      prompt: { source: "inline" as const, text: "Plan work." },
    };

    const parseIsolated = (step: JsonInput) =>
      HopperConfigSchema.safeParse({
        ...base,
        defaultPipeline: "iso",
        pipelines: {
          iso: {
            conversation: "isolated",
            steps: [step],
          },
        },
      });

    const parseShared = (step: JsonInput) =>
      HopperConfigSchema.safeParse({
        ...base,
        defaultPipeline: "sh",
        pipelines: {
          sh: {
            conversation: "shared",
            steps: [step],
          },
        },
      });

    // Isolated prompt requires addToContext
    expect(parseIsolated(basePromptStep).success).toBe(false);

    // Isolated prompt accepts "none", "response", "response" + maxChars, and "summarize"
    expect(
      parseIsolated({
        ...basePromptStep,
        addToContext: { mode: "none" },
      }).success
    ).toBe(true);

    expect(
      parseIsolated({
        ...basePromptStep,
        addToContext: { mode: "response" },
      }).success
    ).toBe(true);

    expect(
      parseIsolated({
        ...basePromptStep,
        addToContext: { mode: "response", maxChars: 4000 },
      }).success
    ).toBe(true);

    expect(
      parseIsolated({
        ...basePromptStep,
        addToContext: {
          mode: "summarize",
          model: "gemini-helium-low",
          timeoutSeconds: 120,
        },
      }).success
    ).toBe(true);

    // Shared prompt accepts omitted addToContext, "none", "response", and "response" + maxChars
    expect(parseShared(basePromptStep).success).toBe(true);

    expect(
      parseShared({
        ...basePromptStep,
        addToContext: { mode: "none" },
      }).success
    ).toBe(true);

    expect(
      parseShared({
        ...basePromptStep,
        addToContext: { mode: "response" },
      }).success
    ).toBe(true);

    expect(
      parseShared({
        ...basePromptStep,
        addToContext: { mode: "response", maxChars: 2048 },
      }).success
    ).toBe(true);

    // Shared prompt rejects "summarize"
    expect(
      parseShared({
        ...basePromptStep,
        addToContext: {
          mode: "summarize",
          model: "gemini-helium-low",
          timeoutSeconds: 120,
        },
      }).success
    ).toBe(false);

    // Rejects invalid maxChars (<= 0, non-integer, wrong type) and extra keys on both isolated and shared
    const invalidMaxCharsValues: readonly JsonInput[] = [
      0,
      -1,
      1.5,
      "100",
      null,
      true,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ];

    for (const badMaxChars of invalidMaxCharsValues) {
      const badStep = {
        ...basePromptStep,
        addToContext: { mode: "response", maxChars: badMaxChars },
      };

      expect(parseIsolated(badStep).success).toBe(false);
      expect(parseShared(badStep).success).toBe(false);
    }

    expect(
      parseIsolated({
        ...basePromptStep,
        addToContext: { mode: "response", maxOutputChars: 100 },
      }).success
    ).toBe(false);

    expect(
      parseShared({
        ...basePromptStep,
        addToContext: { mode: "response", maxOutputChars: 100 },
      }).success
    ).toBe(false);
  });

  it("enforces command Outcome Handler action rules and 1-level then nesting", () => {
    const base = makeValidConfig();

    const makeCommandConfig = (onSuccess: JsonInput, onFail: JsonInput) => ({
      ...base,
      defaultPipeline: "cmd",
      pipelines: {
        cmd: {
          conversation: "isolated" as const,
          steps: [
            {
              name: "Run",
              type: "command" as const,
              command: "bun test",
              timeoutSeconds: 60,
              addToContext: { mode: "none" as const },
              onSuccess,
              onFail,
            },
          ],
        },
      },
    });

    // Direct retry on onFail is allowed
    expect(
      HopperConfigSchema.safeParse(
        makeCommandConfig(
          { action: "continue" },
          { action: "retry", maxRetries: 2 }
        )
      ).success
    ).toBe(true);

    // Direct continue on onFail is disallowed
    expect(
      HopperConfigSchema.safeParse(
        makeCommandConfig({ action: "continue" }, { action: "continue" })
      ).success
    ).toBe(false);

    // Direct retry on onSuccess is disallowed
    expect(
      HopperConfigSchema.safeParse(
        makeCommandConfig(
          { action: "retry", maxRetries: 1 },
          { action: "stop", outcome: "fail" }
        )
      ).success
    ).toBe(false);

    // retry inside onSuccess handler then is disallowed
    expect(
      HopperConfigSchema.safeParse(
        makeCommandConfig(
          {
            action: "command",
            command: "echo hi",
            timeoutSeconds: 10,
            then: { action: "retry", maxRetries: 1 },
          },
          { action: "stop", outcome: "fail" }
        )
      ).success
    ).toBe(false);

    // 2-level nested handler inside then is disallowed
    expect(
      HopperConfigSchema.safeParse(
        makeCommandConfig(
          { action: "continue" },
          {
            action: "command",
            command: "echo fix",
            timeoutSeconds: 10,
            then: {
              action: "command",
              command: "echo nested",
              timeoutSeconds: 10,
              then: { action: "continue" },
            },
          }
        )
      ).success
    ).toBe(false);

    // name, addToContext, onSuccess, onFail disallowed on Outcome Handlers
    for (const forbidden of [
      { name: "Handler" },
      { addToContext: { mode: "none" } },
      { onSuccess: { action: "continue" } },
      { onFail: { action: "stop", outcome: "fail" } },
    ]) {
      expect(
        HopperConfigSchema.safeParse(
          makeCommandConfig(
            { action: "continue" },
            {
              action: "command",
              command: "echo fix",
              timeoutSeconds: 10,
              then: { action: "continue" },
              ...forbidden,
            }
          )
        ).success
      ).toBe(false);
    }
  });

  it("requires top-level workspace with strict in-place mode validation", () => {
    const base = makeValidConfig();
    const { workspace: _, ...withoutWorkspace } = base;

    expect(HopperConfigSchema.safeParse(withoutWorkspace).success).toBe(false);

    expect(
      HopperConfigSchema.safeParse({
        ...base,
        workspace: { mode: "in-place" },
      }).success
    ).toBe(true);

    expect(
      HopperConfigSchema.safeParse({
        ...base,
        workspace: { mode: "in-place", extra: true },
      }).success
    ).toBe(false);

    for (const invalidWorkspace of [
      {},
      null,
      "in-place",
      { mode: "worktree" },
      { mode: "local" },
      { mode: "" },
    ]) {
      expect(
        HopperConfigSchema.safeParse({
          ...base,
          workspace: invalidWorkspace,
        }).success
      ).toBe(false);
    }
  });

  it("enforces Flow Filter variants and non-empty list constraints", () => {
    const base = makeValidConfig();

    expect(
      HopperConfigSchema.safeParse({
        ...base,
        flow: {
          includeLabels: { mode: "all" },
          excludeLabels: { mode: "none" },
          skipParentIssues: false,
          skipBlockedIssues: false,
          skipIssuesWithOpenPr: false,
          excludeIssueTypes: { mode: "none" },
        },
      }).success
    ).toBe(true);

    expect(
      HopperConfigSchema.safeParse({
        ...base,
        flow: {
          ...base.flow,
          includeLabels: { mode: "match-any", labels: [] },
        },
      }).success
    ).toBe(false);

    expect(
      HopperConfigSchema.safeParse({
        ...base,
        flow: {
          ...base.flow,
          excludeLabels: { mode: "any", labels: [] },
        },
      }).success
    ).toBe(false);

    expect(
      HopperConfigSchema.safeParse({
        ...base,
        flow: {
          ...base.flow,
          excludeIssueTypes: { mode: "any", types: [] },
        },
      }).success
    ).toBe(false);

    const { skipBlockedIssues: _, ...flowWithoutSkipBlockedIssues } = base.flow;

    expect(
      HopperConfigSchema.safeParse({
        ...base,
        flow: flowWithoutSkipBlockedIssues,
      }).success
    ).toBe(false);

    for (const invalidSkipBlocked of ["true", 1, 0, null, undefined, {}, []]) {
      expect(
        HopperConfigSchema.safeParse({
          ...base,
          flow: {
            ...base.flow,
            skipBlockedIssues: invalidSkipBlocked,
          },
        }).success
      ).toBe(false);
    }

    const {
      skipIssuesWithOpenPr: _skipOpenPr,
      ...flowWithoutSkipIssuesWithOpenPr
    } = base.flow;

    expect(
      HopperConfigSchema.safeParse({
        ...base,
        flow: flowWithoutSkipIssuesWithOpenPr,
      }).success
    ).toBe(false);

    for (const invalidSkipOpenPr of ["true", 1, 0, null, undefined, {}, []]) {
      expect(
        HopperConfigSchema.safeParse({
          ...base,
          flow: {
            ...base.flow,
            skipIssuesWithOpenPr: invalidSkipOpenPr,
          },
        }).success
      ).toBe(false);
    }
  });

  it("accepts all four version 1 permissions values", () => {
    const base = makeValidConfig();

    for (const permissions of [
      "plan",
      "accept-edits",
      "auto",
      "dangerously-skip",
    ] as const) {
      const parsed = HopperConfigSchema.safeParse({
        ...base,
        defaultPipeline: "review",
        pipelines: {
          review: {
            conversation: "shared",
            steps: [
              {
                name: "Step",
                type: "prompt",
                model: "gemini-4-neon-high",
                permissions,
                timeoutSeconds: 60,
                prompt: { source: "inline", text: "Check #{{issue.number}}" },
              },
            ],
          },
        },
      });

      expect(parsed.success).toBe(true);
    }
  });

  it("exports inline permissions and prompt timeoutSeconds descriptions in Draft 2020-12 JSON Schema", () => {
    const parsedSchema = JsonSchemaValueSchema.parse(
      JSON.parse(serializeHopperConfigJsonSchema())
    );

    const permissionsDescriptions = collectFieldDescriptions(
      parsedSchema,
      "permissions",
      PermissionsNodeSchema
    );

    // Isolated prompt step, isolated onSuccess/onFail prompt handlers,
    // shared inherited & isolated-override prompt steps, shared onSuccess/onFail prompt handlers (7 total).
    expect(permissionsDescriptions).toHaveLength(7);

    for (const description of permissionsDescriptions) {
      expect(description).toContain("agy acp");
      expect(description).toContain("session/set_mode");
      expect(description).toContain("--dangerously-skip-permissions");
      expect(description).toContain("session/request_permission");
      expect(description).toContain("allow_once");
      expect(description).toContain("allow_always");
      expect(description).not.toContain("<hopper-prompt>");
      expect(description).toContain("slashCommands");
      expect(description).toContain("plan");
      expect(description).toContain("auto");
    }

    const timeoutDescriptions = collectFieldDescriptions(
      parsedSchema,
      "timeoutSeconds",
      TimeoutSecondsNodeSchema
    );

    // Same 7 prompt locations (isolated, shared inherited/isolated-override prompt steps + onSuccess/onFail prompt handlers).
    expect(timeoutDescriptions).toHaveLength(7);

    for (const description of timeoutDescriptions) {
      expect(description).toContain("active execution time");
      expect(description).toContain("Agent Question");
      expect(description).toContain("wall-clock");
    }
  });

  it("accepts workspace.mode worktree with auto baseBranch, copyFiles, setup, cleanup, and requireCleanExit", () => {
    const autoNone = HopperConfigSchema.safeParse({
      ...makeValidConfig(),
      workspace: {
        mode: "worktree",
        baseBranch: { mode: "auto" },
        copyFiles: [".env", "config/local.json"],
        setup: { mode: "none" },
        cleanup: "on-success",
        requireCleanExit: true,
      },
    });

    expect(autoNone.success).toBe(true);

    const branchCommandAlways = HopperConfigSchema.safeParse({
      ...makeValidConfig(),
      workspace: {
        mode: "worktree",
        baseBranch: { mode: "branch", name: "develop" },
        copyFiles: [],
        setup: {
          mode: "command",
          command: "bun install --frozen-lockfile",
          timeoutSeconds: 300,
        },
        cleanup: "always",
        requireCleanExit: false,
      },
    });

    expect(branchCommandAlways.success).toBe(true);

    const neverCleanup = HopperConfigSchema.safeParse({
      ...makeValidConfig(),
      workspace: {
        mode: "worktree",
        baseBranch: { mode: "auto" },
        copyFiles: [],
        setup: { mode: "none" },
        cleanup: "never",
        requireCleanExit: true,
      },
    });

    expect(neverCleanup.success).toBe(true);
  });

  it("rejects invalid or incomplete workspace.mode worktree configurations", () => {
    const baseWorktree = {
      mode: "worktree",
      baseBranch: { mode: "auto" },
      copyFiles: [],
      setup: { mode: "none" },
      cleanup: "on-success",
      requireCleanExit: true,
    };

    const invalidWorkspaces = [
      // Missing required fields
      { mode: "worktree" },
      { mode: "worktree", baseBranch: { mode: "auto" }, copyFiles: [] },
      {
        mode: "worktree",
        baseBranch: { mode: "auto" },
        copyFiles: [],
        setup: { mode: "none" },
      },
      {
        mode: "worktree",
        baseBranch: { mode: "auto" },
        copyFiles: [],
        setup: { mode: "none" },
        cleanup: "on-success",
      },
      {
        mode: "worktree",
        baseBranch: { mode: "auto" },
        copyFiles: [],
        setup: { mode: "none" },
        requireCleanExit: true,
      },
      // Invalid cleanup / requireCleanExit values
      { ...baseWorktree, cleanup: "on-fail" },
      { ...baseWorktree, cleanup: "" },
      { ...baseWorktree, requireCleanExit: "true" },
      { ...baseWorktree, requireCleanExit: null },
      // Extra unknown fields (strict)
      { ...baseWorktree, extra: true },
      {
        ...baseWorktree,
        baseBranch: { mode: "auto", name: "main" },
      },
      {
        ...baseWorktree,
        baseBranch: { mode: "branch", name: "  " },
      },
      {
        ...baseWorktree,
        baseBranch: { mode: "branch", name: " main " },
      },
      // Invalid copyFiles entries
      {
        ...baseWorktree,
        copyFiles: [""],
      },
      {
        ...baseWorktree,
        copyFiles: [" .env "],
      },
      // Invalid setup variants
      {
        ...baseWorktree,
        setup: { mode: "none", command: "echo hi" },
      },
      {
        ...baseWorktree,
        setup: { mode: "command", command: "   ", timeoutSeconds: 60 },
      },
      {
        ...baseWorktree,
        setup: { mode: "command", command: "bun install", timeoutSeconds: 0 },
      },
      {
        ...baseWorktree,
        setup: {
          mode: "command",
          command: "bun install",
          timeoutSeconds: 1.5,
        },
      },
    ];

    for (const workspace of invalidWorkspaces) {
      const parsed = HopperConfigSchema.safeParse({
        ...makeValidConfig(),
        workspace,
      });

      expect(parsed.success).toBe(false);
    }
  });

  it("accepts optional slashCommands on isolated/shared prompt steps and prompt outcome handlers across all permission modes", () => {
    const permissions = [
      "plan",
      "accept-edits",
      "auto",
      "dangerously-skip",
    ] as const;

    for (const mode of permissions) {
      const parsed = HopperConfigSchema.safeParse({
        ...makeValidConfig(),
        pipelines: {
          isolatedPipe: {
            conversation: "isolated",
            steps: [
              {
                name: "browse",
                type: "prompt",
                model: "gemini-4-neon-high",
                permissions: mode,
                timeoutSeconds: 120,
                slashCommands: [
                  "/browser",
                  "/boost",
                  "/run-workflow",
                  "/agy-customizations",
                  "/antigravity-guide",
                  "/my_skill:v1.2-beta",
                ],
                prompt: { source: "inline", text: "Verify web app" },
                addToContext: { mode: "none" },
              },
              {
                name: "empty-list",
                type: "prompt",
                model: "gemini-4-neon-high",
                permissions: mode,
                timeoutSeconds: 60,
                slashCommands: [],
                prompt: { source: "inline", text: "No slash commands" },
                addToContext: { mode: "none" },
              },
              {
                name: "check",
                type: "command",
                command: "bun test",
                timeoutSeconds: 60,
                addToContext: { mode: "none" },
                onSuccess: {
                  action: "prompt",
                  model: "gemini-4-neon-high",
                  permissions: mode,
                  timeoutSeconds: 60,
                  slashCommands: ["/browser"],
                  prompt: { source: "inline", text: "Summarize" },
                  maxOutputChars: 1000,
                  // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
                  then: { action: "continue" },
                },
                onFail: {
                  action: "prompt",
                  model: "gemini-4-neon-high",
                  permissions: mode,
                  timeoutSeconds: 60,
                  slashCommands: ["/tdd", "/browser"],
                  prompt: { source: "inline", text: "Fix" },
                  maxOutputChars: 2000,
                  // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
                  then: { action: "retry", maxRetries: 1 },
                },
              },
            ],
          },
          sharedPipe: {
            conversation: "shared",
            steps: [
              {
                name: "shared-browse",
                type: "prompt",
                model: "gemini-4-neon-high",
                permissions: mode,
                timeoutSeconds: 120,
                slashCommands: ["/browser", "/my-skill"],
                prompt: { source: "inline", text: "Verify shared" },
              },
            ],
          },
        },
        defaultPipeline: "isolatedPipe",
      });

      expect(parsed.success).toBe(true);

      if (parsed.success) {
        const isolatedSteps = parsed.data.pipelines.isolatedPipe?.steps;
        const firstStep = isolatedSteps?.[0];
        expect(firstStep?.type).toBe("prompt");

        if (firstStep?.type === "prompt") {
          expect(firstStep.slashCommands).toEqual([
            "/browser",
            "/boost",
            "/run-workflow",
            "/agy-customizations",
            "/antigravity-guide",
            "/my_skill:v1.2-beta",
          ]);
        }
      }
    }
  });

  it("rejects malformed slashCommands, case-insensitive duplicates, and the 9 disallowed built-ins", () => {
    const invalidEntries = [
      "browser",
      "/",
      "",
      " /browser",
      "/browser ",
      "/browser /boost",
      "/a/b",
      "/-leading-dash",
      "/.leading-dot",
      "/_leading-underscore",
      "/:leading-colon",
      "/bad!char",
    ];

    for (const entry of invalidEntries) {
      expect(parseWithSlashCommands([entry]).success).toBe(false);
    }

    const disallowedBuiltins = [
      "/goal",
      "/compact",
      "/schedule",
      "/swarm",
      "/teamwork",
      "/learn",
      "/usage",
      "/plan",
      "/grill-me",
      "/GOAL",
      "/Grill-Me",
      "/Swarm",
    ];

    for (const builtin of disallowedBuiltins) {
      expect(parseWithSlashCommands([builtin]).success).toBe(false);
    }

    expect(parseWithSlashCommands(["/browser", "/BROWSER"]).success).toBe(
      false
    );
  });

  it("accepts per-step conversation: 'isolated' on prompt steps in shared pipelines with optional none/response/summarize addToContext and rejects all invalid combinations", () => {
    const base = makeValidConfig();

    const baseSharedPrompt = {
      name: "Ship",
      type: "prompt" as const,
      model: "gemini-4-neon-high",
      permissions: "auto" as const,
      timeoutSeconds: 120,
      prompt: { source: "inline" as const, text: "Ship #{{issue.number}}" },
    };

    const validIsolatedOverrideVariants = [
      { ...baseSharedPrompt, conversation: "isolated" },
      {
        ...baseSharedPrompt,
        conversation: "isolated",
        addToContext: { mode: "none" },
      },
      {
        ...baseSharedPrompt,
        conversation: "isolated",
        addToContext: { mode: "response" },
      },
      {
        ...baseSharedPrompt,
        conversation: "isolated",
        addToContext: { mode: "response", maxChars: 2000 },
      },
      {
        ...baseSharedPrompt,
        conversation: "isolated",
        addToContext: {
          mode: "summarize",
          model: "gemini-4-carbon-low",
          timeoutSeconds: 60,
        },
      },
    ];

    for (const step of validIsolatedOverrideVariants) {
      const parsed = HopperConfigSchema.safeParse({
        ...base,
        defaultPipeline: "sharedPipe",
        pipelines: {
          sharedPipe: {
            conversation: "shared",
            steps: [step],
          },
        },
      });

      expect(parsed.success).toBe(true);
    }

    const invalidSharedSteps = [
      // "shared" and "fresh" are rejected on shared prompt steps
      { ...baseSharedPrompt, conversation: "shared" },
      { ...baseSharedPrompt, conversation: "fresh" },
      // summarize remains rejected on inherited shared prompt steps
      {
        ...baseSharedPrompt,
        addToContext: {
          mode: "summarize",
          model: "gemini-4-carbon-low",
          timeoutSeconds: 60,
        },
      },
      // conversation is rejected on command steps
      {
        name: "Checks",
        type: "command",
        conversation: "isolated",
        command: "bun test",
        timeoutSeconds: 60,
        addToContext: { mode: "none" },
        onSuccess: { action: "continue" },
        onFail: { action: "stop", outcome: "fail" },
      },
      // conversation is rejected on prompt outcome handlers
      {
        name: "Checks",
        type: "command",
        command: "bun test",
        timeoutSeconds: 60,
        addToContext: { mode: "none" },
        onSuccess: {
          action: "prompt",
          conversation: "isolated",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 60,
          prompt: { source: "inline", text: "Check" },
          maxOutputChars: 1000,
          // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
          then: { action: "continue" },
        },
        onFail: { action: "stop", outcome: "fail" },
      },
      {
        name: "Checks",
        type: "command",
        command: "bun test",
        timeoutSeconds: 60,
        addToContext: { mode: "none" },
        onSuccess: { action: "continue" },
        onFail: {
          action: "prompt",
          conversation: "isolated",
          model: "gemini-4-neon-high",
          permissions: "auto",
          timeoutSeconds: 60,
          prompt: { source: "inline", text: "Fix" },
          maxOutputChars: 1000,
          // oxlint-disable-next-line unicorn/no-thenable -- Hopper Config Outcome Handler schema requires the "then" continuation key.
          then: { action: "retry", maxRetries: 1 },
        },
      },
    ];

    for (const step of invalidSharedSteps) {
      const parsed = HopperConfigSchema.safeParse({
        ...base,
        defaultPipeline: "sharedPipe",
        pipelines: {
          sharedPipe: {
            conversation: "shared",
            steps: [step],
          },
        },
      });

      expect(parsed.success).toBe(false);
    }

    // Any per-step conversation is rejected inside isolated pipelines
    for (const invalidConversation of ["isolated", "shared", "fresh"]) {
      const parsed = HopperConfigSchema.safeParse({
        ...base,
        defaultPipeline: "isolatedPipe",
        pipelines: {
          isolatedPipe: {
            conversation: "isolated",
            steps: [
              {
                ...baseSharedPrompt,
                conversation: invalidConversation,
                addToContext: { mode: "none" },
              },
            ],
          },
        },
      });

      expect(parsed.success).toBe(false);
    }
  });

  it("matches the committed Draft 2020-12 JSON Schema at schemas/hopper.v1.schema.json byte-for-byte", async () => {
    const repoRoot = path.resolve(import.meta.dir, "../../..");

    const schemaPath = path.join(
      repoRoot,
      "schemas",
      HOPPER_CONFIG_SCHEMA_FILENAME
    );

    const committed = await readFile(schemaPath, "utf-8");

    const expected = `${JSON.stringify(
      z.toJSONSchema(HopperConfigSchema, { target: "draft-2020-12" }),
      null,
      2
    )}\n`;

    expect(committed).toBe(expected);
    expect(serializeHopperConfigJsonSchema()).toBe(expected);
  });
});
