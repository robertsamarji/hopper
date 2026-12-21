export const HOPPER_CLI_NAME = "hopper";

export {
  clearGitHubToken,
  CredentialsStoreError,
  CredentialsStoreSchema,
  readCredentialsStore,
  resolveCredentialsStorePath,
  saveGitHubToken,
  writeCredentialsStore,
} from "./credentials-store.ts";

export type {
  ClearGitHubTokenResult,
  CredentialsStore,
  CredentialsStoreErrorReason,
  CredentialsStoreOptions,
  CredentialsStorePathOptions,
} from "./credentials-store.ts";

export {
  findGitRoot,
  parseDotenv,
  readProjectDotenvToken,
  resolveProjectDotenvPath,
} from "./project-dotenv.ts";

export type { ReadProjectDotenvOptions } from "./project-dotenv.ts";

export {
  buildGitHubChildEnv,
  redactSensitiveTokens,
  resolveGitHubAuth,
} from "./github-auth.ts";

export type {
  GitHubTokenSource,
  ResolvedGitHubAuth,
  ResolveGitHubAuthOptions,
} from "./github-auth.ts";

export {
  checkGhAuthSession,
  classifyGitHubTokenKind,
  detectGitHubOriginRepo,
  parseGitHubOriginUrl,
  validateGitHubToken,
} from "./github-validation.ts";

export type {
  CheckGhAuthSessionOptions,
  GhAuthSessionResult,
  GhProcessOptions,
  GhProcessResult,
  GhProcessRunner,
  GitHubFetch,
  GitHubOriginRepo,
  GitHubTokenKind,
  GitHubTokenValidationResult,
  RepoProbeResult,
  RepoProbeTarget,
  ValidateGitHubTokenOptions,
} from "./github-validation.ts";
