import { readFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

const NodeErrnoSchema = z.object({
  code: z.string(),
});

const PackageJsonObjectSchema = z.looseObject({});
const ScriptsRecordSchema = z.record(z.string(), z.unknown());

const NonBlankScriptValueSchema = z
  .string()
  .refine((value) => value.trim().length > 0);

const FALLBACK_WARNING_CLAUSE =
  "using fallback check/typecheck commands (bun run check, bun run typecheck) in `checks` and `final-checks`.";

export interface StarterConfigScriptSlotResolution {
  command: string;
  source: "detected" | "fallback";
  matchedScripts: readonly string[];
}

export type StarterConfigPackageJsonStatus =
  | { status: "ok"; packageJsonPath: string }
  | { status: "missing"; packageJsonPath: string }
  | { status: "unreadable"; packageJsonPath: string; detail: string }
  | { status: "malformed"; packageJsonPath: string; detail: string };

export interface StarterConfigResolvedScripts {
  check: StarterConfigScriptSlotResolution;
  typecheck: StarterConfigScriptSlotResolution;
  test: StarterConfigScriptSlotResolution;
  finalChecksCommand: string;
}

export interface StarterConfigScriptDetectionResult {
  packageJson: StarterConfigPackageJsonStatus;
  scripts: StarterConfigResolvedScripts;
  warnings: readonly string[];
}

export interface DetectStarterConfigScriptsOptions {
  readFile?: (filePath: string) => Promise<string>;
}

export interface StarterConfigCommandSlots {
  check: string;
  typecheck: string;
  test: string;
}

export const composeStarterFinalChecksCommand = (
  scripts: StarterConfigCommandSlots
): string => `${scripts.check} && ${scripts.typecheck} && ${scripts.test}`;

const defaultReadTextFile = async (filePath: string): Promise<string> =>
  await readFile(filePath, "utf-8");

const extractNonBlankOwnScriptNames = (
  rawScripts: z.infer<typeof ScriptsRecordSchema>
): ReadonlySet<string> => {
  const names = new Set<string>();

  for (const [name, value] of Object.entries(rawScripts)) {
    if (
      Object.hasOwn(rawScripts, name) &&
      NonBlankScriptValueSchema.safeParse(value).success
    ) {
      names.add(name);
    }
  }

  return names;
};

const resolveCheckSlot = (
  scriptNames: ReadonlySet<string>
): StarterConfigScriptSlotResolution => {
  if (scriptNames.has("fix") && scriptNames.has("check")) {
    return {
      command: "bun run fix && bun run check",
      source: "detected",
      matchedScripts: ["fix", "check"],
    };
  }

  if (scriptNames.has("check:fix") && scriptNames.has("check")) {
    return {
      command: "bun run check:fix && bun run check",
      source: "detected",
      matchedScripts: ["check:fix", "check"],
    };
  }

  if (scriptNames.has("check")) {
    return {
      command: "bun run check",
      source: "detected",
      matchedScripts: ["check"],
    };
  }

  if (scriptNames.has("lint:fix") && scriptNames.has("lint")) {
    return {
      command: "bun run lint:fix && bun run lint",
      source: "detected",
      matchedScripts: ["lint:fix", "lint"],
    };
  }

  if (scriptNames.has("lint")) {
    return {
      command: "bun run lint",
      source: "detected",
      matchedScripts: ["lint"],
    };
  }

  return {
    command: "bun run check",
    source: "fallback",
    matchedScripts: [],
  };
};

const resolveTypecheckSlot = (
  scriptNames: ReadonlySet<string>
): StarterConfigScriptSlotResolution => {
  if (scriptNames.has("typecheck")) {
    return {
      command: "bun run typecheck",
      source: "detected",
      matchedScripts: ["typecheck"],
    };
  }

  if (scriptNames.has("type-check")) {
    return {
      command: "bun run type-check",
      source: "detected",
      matchedScripts: ["type-check"],
    };
  }

  if (scriptNames.has("check-types")) {
    return {
      command: "bun run check-types",
      source: "detected",
      matchedScripts: ["check-types"],
    };
  }

  return {
    command: "bun run typecheck",
    source: "fallback",
    matchedScripts: [],
  };
};

const resolveTestSlot = (
  scriptNames: ReadonlySet<string>
): StarterConfigScriptSlotResolution => {
  if (scriptNames.has("test")) {
    return {
      command: "bun run test",
      source: "detected",
      matchedScripts: ["test"],
    };
  }

  return {
    command: "bun test",
    source: "fallback",
    matchedScripts: [],
  };
};

const buildResolvedScripts = (
  scriptNames: ReadonlySet<string>
): StarterConfigResolvedScripts => {
  const check = resolveCheckSlot(scriptNames);
  const typecheck = resolveTypecheckSlot(scriptNames);
  const test = resolveTestSlot(scriptNames);

  return {
    check,
    typecheck,
    test,
    finalChecksCommand: composeStarterFinalChecksCommand({
      check: check.command,
      typecheck: typecheck.command,
      test: test.command,
    }),
  };
};

const buildFallbackResult = (
  packageJson: Exclude<StarterConfigPackageJsonStatus, { status: "ok" }>,
  reason: string,
  actionHint: string
): StarterConfigScriptDetectionResult => ({
  packageJson,
  scripts: buildResolvedScripts(new Set()),
  warnings: [`${reason}; ${FALLBACK_WARNING_CLAUSE} ${actionHint}`],
});

export const detectStarterConfigScripts = async (
  targetDir: string,
  options: DetectStarterConfigScriptsOptions = {}
): Promise<StarterConfigScriptDetectionResult> => {
  const packageJsonPath = path.join(targetDir, "package.json");
  const readTextFile = options.readFile ?? defaultReadTextFile;

  let rawContent: string;

  try {
    rawContent = await readTextFile(packageJsonPath);
  } catch (error) {
    const errno = NodeErrnoSchema.safeParse(error);

    if (errno.success && errno.data.code === "ENOENT") {
      return buildFallbackResult(
        { status: "missing", packageJsonPath },
        `No package.json found at ${packageJsonPath}`,
        "Add matching scripts to package.json or edit hopper.json."
      );
    }

    const detail = error instanceof Error ? error.message : String(error);

    return buildFallbackResult(
      { status: "unreadable", packageJsonPath, detail },
      `Could not read ${packageJsonPath} (${detail})`,
      "Add matching scripts to package.json or edit hopper.json."
    );
  }

  let parsedJson: unknown;

  try {
    parsedJson = JSON.parse(rawContent);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);

    return buildFallbackResult(
      { status: "malformed", packageJsonPath, detail },
      `Could not parse ${packageJsonPath} (${detail})`,
      "Fix package.json or edit hopper.json."
    );
  }

  const parsedObject = PackageJsonObjectSchema.safeParse(parsedJson);

  if (!parsedObject.success) {
    return buildFallbackResult(
      {
        status: "malformed",
        packageJsonPath,
        detail: "Top-level JSON value must be an object.",
      },
      `Malformed ${packageJsonPath} (top-level JSON value must be an object)`,
      "Fix package.json or edit hopper.json."
    );
  }

  let scriptNames: ReadonlySet<string> = new Set();

  if (
    Object.hasOwn(parsedObject.data, "scripts") &&
    parsedObject.data.scripts !== undefined
  ) {
    const parsedScripts = ScriptsRecordSchema.safeParse(
      parsedObject.data.scripts
    );

    if (!parsedScripts.success) {
      return buildFallbackResult(
        {
          status: "malformed",
          packageJsonPath,
          detail: "`scripts` field must be a JSON object.",
        },
        `Malformed ${packageJsonPath} (\`scripts\` field must be a JSON object)`,
        "Fix package.json or edit hopper.json."
      );
    }

    scriptNames = extractNonBlankOwnScriptNames(parsedScripts.data);
  }

  const resolvedScripts = buildResolvedScripts(scriptNames);
  const warnings: string[] = [];

  if (resolvedScripts.check.source === "fallback") {
    warnings.push(
      `No matching check/lint script found in ${packageJsonPath}; defaulted the check command in \`checks\` and \`final-checks\` to \`bun run check\`. Add a \`check\` script to package.json or edit hopper.json.`
    );
  }

  if (resolvedScripts.typecheck.source === "fallback") {
    warnings.push(
      `No matching typecheck script found in ${packageJsonPath}; defaulted the typecheck command in \`checks\` and \`final-checks\` to \`bun run typecheck\`. Add a \`typecheck\` script to package.json or edit hopper.json.`
    );
  }

  return {
    packageJson: { status: "ok", packageJsonPath },
    scripts: resolvedScripts,
    warnings,
  };
};
