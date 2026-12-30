import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { z } from "zod";

const JsonValueSchema = z.json();
const JsonObjectSchema = z.record(z.string(), JsonValueSchema);

export type FakeAgyJsonValue = z.infer<typeof JsonValueSchema>;

export type FakeAgyJsonObject = z.infer<typeof JsonObjectSchema>;

export interface FakeAgyPermissionRequestScript {
  id?: string;
  toolCallId?: string;
  name?: string;
  kind?: string;
  title?: string;
  options?: { optionId: string; kind: string }[];
}

export interface FakeAgyBaseElicitationScript {
  id?: string;
  toolCallId?: string;
  toolCallName?: string;
  mode?: string;
  message?: string;
  requestedSchema?: FakeAgyJsonObject;
}

export interface FakeAgyOverlappingElicitationScript extends FakeAgyBaseElicitationScript {
  delayMs?: number;
}

export interface FakeAgyElicitationScript extends FakeAgyBaseElicitationScript {
  chunksBefore?: string[];
  chunksAfter?: string[];
  crashAfterMs?: number;
  crashExitCode?: number;
  crashStderr?: string;
  endTurnAfterMs?: number;
  endTurnStopReason?: string;
  overlappingElicitations?: FakeAgyOverlappingElicitationScript[];
}

export interface FakeAgyUnknownServerRequestScript {
  id?: string | number;
  method: string;
  params?: FakeAgyJsonValue;
  chunksBefore?: string[];
  chunksAfter?: string[];
}

export type FakeAgyAcpStartupMethod =
  | "initialize"
  | "session/new"
  | "session/resume"
  | "session/set_model"
  | "session/set_config_option"
  | "session/set_mode";

export interface FakeAgyToolCallScript {
  toolCallId?: string;
  name?: string;
  status?: string;
}

export interface FakeAgyAvailableCommandScript {
  name: string;
  description?: string;
}

export interface FakeAgyAcpTurnScript {
  sessionId?: string;
  stallOnMethod?: FakeAgyAcpStartupMethod;
  rpcErrorOnMethod?: {
    method: FakeAgyAcpStartupMethod;
    code: number;
    message: string;
  };
  availableCommandUpdates?: FakeAgyAvailableCommandScript[][];
  availableCommandsDelayMs?: number;
  resumeResetsModeToDefault?: boolean;
  unsupportedSetModel?: boolean;
  prePromptChunks?: string[];
  toolCalls?: FakeAgyToolCallScript[];
  permissionRequests?: FakeAgyPermissionRequestScript[];
  elicitations?: FakeAgyElicitationScript[];
  unknownServerRequests?: FakeAgyUnknownServerRequestScript[];
  lateElicitationsAfterPromptEnd?: FakeAgyBaseElicitationScript[];
  finalChunks?: string[];
  stderr?: string;
  stopReason?: string;
  omitStopReason?: boolean;
  delayBeforeFinalMs?: number;
  hangOnPrompt?: boolean;
  hangOnExit?: boolean;
  directSignalQuirk?: boolean;
  ignoreCancelAndSignals?: boolean;
  spawnGrandchild?: boolean;
  exitCode?: number;
  rpcErrorOnPrompt?: { code: number; message: string };
}

export interface FakeAgyPrintTurnScript {
  exitCode?: number;
  conversationId?: string;
  status?: string;
  response?: string;
  stderr?: string;
  deniedActions?: { action?: string; display_name?: string }[];
}

export interface FakeAgyScenario {
  authStatus?: { exitCode: number; stdout: string; stderr: string };
  modelsOutput?: { exitCode: number; stdout: string; stderr: string };
  versionOutput?: string;
  acpTurns?: FakeAgyAcpTurnScript[];
  printTurns?: FakeAgyPrintTurnScript[];
}

const FakeAgyTranscriptEntrySchema = z.union([
  z.strictObject({
    kind: z.literal("invocation"),
    mode: z.literal("acp"),
    turnIndex: z.number(),
    args: z.array(z.string()),
    cwd: z.string(),
    pid: z.number(),
    grandchildPid: z.number().nullable(),
  }),
  z.strictObject({
    kind: z.literal("invocation"),
    mode: z.literal("print"),
    turnIndex: z.number(),
    args: z.array(z.string()),
    cwd: z.string(),
    stdin: z.string(),
  }),
  z.strictObject({
    kind: z.literal("invocation"),
    mode: z.enum(["auth", "models", "version"]),
    args: z.array(z.string()),
  }),
  z.strictObject({
    kind: z.literal("wire"),
    turnIndex: z.number(),
    direction: z.enum(["in", "out"]),
    message: JsonObjectSchema,
  }),
]);

export type FakeAgyTranscriptEntry = z.infer<
  typeof FakeAgyTranscriptEntrySchema
>;

export interface FakeAgyHarness {
  rootDir: string;
  binDir: string;
  agyPath: string;
  env: (baseEnv?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  readTranscript: () => FakeAgyTranscriptEntry[];
  cleanup: () => void;
}

const FAKE_AGY_BIN_SCRIPT_PATH = path.resolve(
  import.meta.dir,
  "fake-agy-bin.ts"
);

const shellQuote = (value: string): string =>
  `'${value.replaceAll("'", "'\\''")}'`;

export const createFakeAgyHarness = (
  scenario: FakeAgyScenario = {}
): FakeAgyHarness => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "hopper-fake-agy-"));
  const binDir = path.join(rootDir, "bin");
  const agyPath = path.join(binDir, "agy");
  const scenarioPath = path.join(rootDir, "scenario.json");
  const transcriptPath = path.join(rootDir, "transcript.ndjson");
  const statePath = path.join(rootDir, "state.json");

  mkdirSync(binDir, { recursive: true });
  writeFileSync(scenarioPath, JSON.stringify(scenario, null, 2), "utf-8");
  writeFileSync(
    statePath,
    JSON.stringify({ acpIndex: 0, printIndex: 0 }),
    "utf-8"
  );

  const wrapperScript = `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(FAKE_AGY_BIN_SCRIPT_PATH)} "$@"\n`;
  writeFileSync(agyPath, wrapperScript, "utf-8");
  chmodSync(agyPath, 0o755);

  return {
    rootDir,
    binDir,
    agyPath,
    env: (baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => {
      const existingPath = baseEnv.PATH ?? "";

      return {
        ...baseEnv,
        PATH: existingPath.length > 0 ? `${binDir}:${existingPath}` : binDir,
        HOPPER_FAKE_AGY_SCENARIO: scenarioPath,
        HOPPER_FAKE_AGY_TRANSCRIPT: transcriptPath,
        HOPPER_FAKE_AGY_STATE: statePath,
      };
    },
    readTranscript: (): FakeAgyTranscriptEntry[] => {
      if (!existsSync(transcriptPath)) {
        return [];
      }

      const raw = readFileSync(transcriptPath, "utf-8");
      const entries: FakeAgyTranscriptEntry[] = [];

      for (const line of raw.split("\n")) {
        const trimmed = line.trim();

        if (trimmed.length === 0) {
          continue;
        }

        entries.push(FakeAgyTranscriptEntrySchema.parse(JSON.parse(trimmed)));
      }

      return entries;
    },
    cleanup: (): void => {
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
};
