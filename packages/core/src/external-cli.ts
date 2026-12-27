import { createAgyReadiness } from "./agy-readiness.ts";
import type {
  AgyAuthStatus,
  AgyCliStatus,
  AgyProcessRunner,
  BinaryLookup,
  FileExistsCheck,
} from "./agy-readiness.ts";
import { detectGhCli } from "./github-validation.ts";
import type { DetectGhCliOptions, GhCliStatus } from "./github-validation.ts";

export {
  DEFAULT_AGY_TIMEOUT_MS,
  defaultAgyProcessRunner,
} from "./agy-readiness.ts";

export type {
  AgyAuthStatus,
  AgyCliStatus,
  AgyProcessOptions,
  AgyProcessResult,
  AgyProcessRunner,
  BinaryLookup,
  FileExistsCheck,
} from "./agy-readiness.ts";

export { detectGhCli } from "./github-validation.ts";

export type { DetectGhCliOptions, GhCliStatus } from "./github-validation.ts";

export interface ExternalCliDetectionResult {
  gh: GhCliStatus;
  agy: AgyCliStatus;
}

export interface DetectAgyCliOptions {
  which?: BinaryLookup;
  homeDir?: string;
  fileExists?: FileExistsCheck;
}

export interface DetectExternalClisOptions
  extends DetectGhCliOptions, DetectAgyCliOptions {}

export interface CheckAgyAuthStatusOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  runProcess?: AgyProcessRunner;
}

export const detectAgyCli = async (
  options: DetectAgyCliOptions = {}
): Promise<AgyCliStatus> =>
  await createAgyReadiness({
    which: options.which,
    fileExists: options.fileExists,
  }).detectCli({ homeDir: options.homeDir });

export const detectExternalClis = async (
  options: DetectExternalClisOptions = {}
): Promise<ExternalCliDetectionResult> => {
  const gh = detectGhCli(options);
  const agy = await detectAgyCli(options);

  return { gh, agy };
};

export const checkAgyAuthStatus = async (
  options: CheckAgyAuthStatusOptions = {}
): Promise<AgyAuthStatus> =>
  await createAgyReadiness({
    runProcess: options.runProcess,
  }).checkAuth({
    env: options.env,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  });
