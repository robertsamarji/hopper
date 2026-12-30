import {
  CommandAddToContextSchema,
  CommandStepSchema,
  ContinueActionSchema,
  ExcludeIssueTypesFilterSchema,
  ExcludeLabelsFilterSchema,
  FlowFilterSchema,
  IncludeLabelsFilterSchema,
  IsolatedPipelineSchema,
  IsolatedPromptStepSchema,
  JumpActionSchema,
  OnFailCommandHandlerSchema,
  OnFailHandlerSchema,
  OnFailPromptHandlerSchema,
  OnFailThenSchema,
  OnSuccessHandlerSchema,
  PipelineSchema,
  PipelinesRecordSchema,
  PromptAddToContextSchema,
  PromptSourceSchema,
  RetryActionSchema,
  SharedPipelineSchema,
  SharedPromptStepSchema,
  StopActionSchema,
  WorkspaceBaseBranchSchema,
  WorkspaceCleanupPolicySchema,
  WorkspaceConfigSchema,
  WorkspaceInPlaceSchema,
  WorkspaceSetupSchema,
  WorkspaceWorktreeSchema,
} from "../../../packages/core/src/hopper-config-schema.ts";

export interface FencedCodeBlock {
  body: string;
  header: string;
}

export const FENCE_OPEN_PATTERN = /^[ \t]*```(?<header>[^\r\n]*)$/u;
export const FENCE_CLOSE_PATTERN = /^[ \t]*```[ \t]*$/u;
export const SCHEMA_META_PATTERN = /\bschema="(?<name>[A-Za-z0-9_]+)"/u;

export const EXPECTED_ROOT_DOCS_PAGES = [
  "quick-start",
  "learn",
  "guides",
  "reference",
] as const;

const DOCS_SUB_SCHEMAS = {
  CommandAddToContextSchema,
  CommandStepSchema,
  ContinueActionSchema,
  ExcludeIssueTypesFilterSchema,
  ExcludeLabelsFilterSchema,
  FlowFilterSchema,
  IncludeLabelsFilterSchema,
  IsolatedPipelineSchema,
  IsolatedPromptStepSchema,
  JumpActionSchema,
  OnFailCommandHandlerSchema,
  OnFailHandlerSchema,
  OnFailPromptHandlerSchema,
  OnFailThenSchema,
  OnSuccessHandlerSchema,
  PipelineSchema,
  PipelinesRecordSchema,
  PromptAddToContextSchema,
  PromptSourceSchema,
  RetryActionSchema,
  SharedPipelineSchema,
  SharedPromptStepSchema,
  StopActionSchema,
  WorkspaceBaseBranchSchema,
  WorkspaceCleanupPolicySchema,
  WorkspaceConfigSchema,
  WorkspaceInPlaceSchema,
  WorkspaceSetupSchema,
  WorkspaceWorktreeSchema,
} as const;

type DocsSubSchemaName = keyof typeof DOCS_SUB_SCHEMAS;

const isDocsSubSchemaName = (name: string): name is DocsSubSchemaName =>
  Object.hasOwn(DOCS_SUB_SCHEMAS, name);

export const validateDocsSchemaSnippet = (
  schemaName: string,
  rawJson: string
): boolean | null => {
  if (!isDocsSubSchemaName(schemaName)) {
    return null;
  }

  return DOCS_SUB_SCHEMAS[schemaName].safeParse(JSON.parse(rawJson)).success;
};

export const extractFencedCodeBlocks = (mdx: string): FencedCodeBlock[] => {
  const blocks: FencedCodeBlock[] = [];
  let activeHeader: string | null = null;
  let activeLines: string[] = [];

  for (const line of mdx.split(/\r?\n/u)) {
    if (activeHeader !== null) {
      if (FENCE_CLOSE_PATTERN.test(line)) {
        blocks.push({
          body: activeLines.join("\n"),
          header: activeHeader,
        });
        activeHeader = null;
        activeLines = [];
      } else {
        activeLines.push(line);
      }

      continue;
    }

    const match = FENCE_OPEN_PATTERN.exec(line);

    if (match !== null) {
      activeHeader = (match.groups?.header ?? "").trim();
      activeLines = [];
    }
  }

  return blocks;
};
