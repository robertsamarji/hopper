import { stat } from "node:fs/promises";
import path from "node:path";

import type { WorkspaceSetup } from "../hopper-config-schema.ts";

export const STARTER_WORKSPACE_SETUP_TIMEOUT_SECONDS = 300;

interface WorkspaceSetupRule {
  readonly filename: string;
  readonly command: string;
}

const WORKSPACE_SETUP_RULES: readonly WorkspaceSetupRule[] = [
  { filename: "bun.lock", command: "bun install --frozen-lockfile" },
  { filename: "bun.lockb", command: "bun install --frozen-lockfile" },
  { filename: "pnpm-lock.yaml", command: "pnpm install --frozen-lockfile" },
  { filename: "yarn.lock", command: "yarn install --frozen-lockfile" },
  { filename: "package-lock.json", command: "npm ci" },
  { filename: "package.json", command: "bun install" },
];

export type StarterConfigWorkspaceSetupDetectionResult =
  | {
      setup: Extract<WorkspaceSetup, { mode: "command" }>;
      detectedFile: string;
    }
  | {
      setup: Extract<WorkspaceSetup, { mode: "none" }>;
      detectedFile: null;
    };

export interface DetectStarterWorkspaceSetupOptions {
  fileExists?: (filePath: string) => Promise<boolean>;
}

const defaultFileExists = async (filePath: string): Promise<boolean> => {
  try {
    const stats = await stat(filePath);

    return stats.isFile();
  } catch {
    return false;
  }
};

export const detectStarterWorkspaceSetup = async (
  targetDir: string,
  options: DetectStarterWorkspaceSetupOptions = {}
): Promise<StarterConfigWorkspaceSetupDetectionResult> => {
  const fileExists = options.fileExists ?? defaultFileExists;

  const matches = await Promise.all(
    WORKSPACE_SETUP_RULES.map(async (rule) => ({
      rule,
      exists: await fileExists(path.join(targetDir, rule.filename)),
    }))
  );

  for (const match of matches) {
    if (match.exists) {
      return {
        setup: {
          mode: "command",
          command: match.rule.command,
          timeoutSeconds: STARTER_WORKSPACE_SETUP_TIMEOUT_SECONDS,
        },
        detectedFile: match.rule.filename,
      };
    }
  }

  return {
    setup: { mode: "none" },
    detectedFile: null,
  };
};
