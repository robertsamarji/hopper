import { readCredentialsStore } from "./credentials-store.ts";
import { readProjectDotenvToken } from "./project-dotenv.ts";

export type GitHubTokenSource =
  | "hopper-env"
  | "project-dotenv"
  | "credentials-store"
  | "gh-token-env"
  | "github-token-env";

export type ResolvedGitHubAuth =
  | { kind: "token"; token: string; source: GitHubTokenSource }
  | { kind: "gh-cli" };

export interface ResolveGitHubAuthOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  homeDir?: string;
  credentialsFilePath?: string;
  onWarning?: (message: string) => void;
}

const getTrimmedEnvToken = (
  env: NodeJS.ProcessEnv,
  key: string
): string | null => {
  const value = env[key];

  if (value === undefined) {
    return null;
  }

  const trimmed = value.trim();

  return trimmed.length > 0 ? trimmed : null;
};

export const resolveGitHubAuth = async (
  options: ResolveGitHubAuthOptions = {}
): Promise<ResolvedGitHubAuth> => {
  const env = options.env ?? process.env;

  const hopperEnvToken = getTrimmedEnvToken(env, "HOPPER_GH_TOKEN");

  if (hopperEnvToken !== null) {
    return { kind: "token", token: hopperEnvToken, source: "hopper-env" };
  }

  const dotenvToken = await readProjectDotenvToken({ cwd: options.cwd });

  if (dotenvToken !== null) {
    return { kind: "token", token: dotenvToken, source: "project-dotenv" };
  }

  const store = await readCredentialsStore({
    env,
    homeDir: options.homeDir,
    filePath: options.credentialsFilePath,
    onWarning: options.onWarning,
  });

  const storeToken = store?.github?.token.trim();

  if (storeToken !== undefined && storeToken.length > 0) {
    return { kind: "token", token: storeToken, source: "credentials-store" };
  }

  const ghTokenEnv = getTrimmedEnvToken(env, "GH_TOKEN");

  if (ghTokenEnv !== null) {
    return { kind: "token", token: ghTokenEnv, source: "gh-token-env" };
  }

  const githubTokenEnv = getTrimmedEnvToken(env, "GITHUB_TOKEN");

  if (githubTokenEnv !== null) {
    return {
      kind: "token",
      token: githubTokenEnv,
      source: "github-token-env",
    };
  }

  return { kind: "gh-cli" };
};

export const buildGitHubChildEnv = (
  auth: ResolvedGitHubAuth,
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv => {
  const childEnv: NodeJS.ProcessEnv = { ...baseEnv };

  if (auth.kind === "token") {
    childEnv.GH_TOKEN = auth.token;
  }

  return childEnv;
};

export const redactSensitiveTokens = (
  text: string,
  knownToken?: string
): string => {
  let sanitized = text;

  if (knownToken !== undefined) {
    const trimmed = knownToken.trim();

    if (trimmed.length > 0) {
      sanitized = sanitized.replaceAll(trimmed, "[REDACTED]");
    }
  }

  return sanitized
    .replaceAll(/github_pat_[A-Za-z0-9_]+/gu, "[REDACTED]")
    .replaceAll(/gh[pousr]_[A-Za-z0-9_]+/gu, "[REDACTED]");
};
