import { readFileSync } from "node:fs";

import { z } from "../../packages/core/node_modules/zod";

export interface JsonSchemaNode {
  readonly properties?: Readonly<Record<string, JsonSchemaNode>>;
  readonly oneOf?: readonly JsonSchemaNode[];
  readonly enum?: readonly (string | number | boolean | null)[];
  readonly const?: string | number | boolean | null;
  readonly items?: JsonSchemaNode;
  readonly additionalProperties?: JsonSchemaNode | boolean;
}

const PrimitiveSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);

export const JsonSchemaNodeSchema: z.ZodType<JsonSchemaNode> = z.lazy(() =>
  z.looseObject({
    properties: z.record(z.string(), JsonSchemaNodeSchema).optional(),
    oneOf: z.array(JsonSchemaNodeSchema).optional(),
    enum: z.array(PrimitiveSchema).optional(),
    const: PrimitiveSchema.optional(),
    items: JsonSchemaNodeSchema.optional(),
    additionalProperties: z
      .union([z.boolean(), JsonSchemaNodeSchema])
      .optional(),
  })
);

export const parseJsonSchemaFile = (schemaPath: string): JsonSchemaNode =>
  JsonSchemaNodeSchema.parse(JSON.parse(readFileSync(schemaPath, "utf-8")));
