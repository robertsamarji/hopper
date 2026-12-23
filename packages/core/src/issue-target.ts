import type { GitHubOriginRepo } from "./github-validation.ts";

const ISSUE_USAGE =
  "Usage: hopper issue <n|#n|github-issue-url> [-p|--pipeline <name>] [-y|--yes]";

const ISSUE_NUMBER_PATTERN = /^#?(?<number>[1-9]\d*)$/u;

const GITHUB_ISSUE_PATH_PATTERN =
  /^\/(?<owner>[^/]+)\/(?<repo>[^/]+)\/issues\/(?<number>[1-9]\d*)$/u;

const GITHUB_PULL_PATH_PATTERN =
  /^\/(?<owner>[^/]+)\/(?<repo>[^/]+)\/pull\/(?<number>[1-9]\d*)(?:\/.*)?$/u;

const TRAILING_SLASHES_PATTERN = /\/+$/u;

export type ParsedIssueTarget =
  | { kind: "number"; issueNumber: number }
  | { kind: "url"; issueNumber: number; repo: GitHubOriginRepo };

export type ParseIssueTargetResult =
  | { ok: true; target: ParsedIssueTarget }
  | { ok: false; error: string };

export type VerifyIssueTargetRepoResult =
  | { ok: true }
  | { ok: false; error: string };

const parseSafePositiveInt = (rawNumber: string): number | null => {
  const parsed = Number(rawNumber);

  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return null;
  }

  return parsed;
};

const parseGitHubIssueUrl = (trimmed: string): ParseIssueTargetResult => {
  let url: URL;

  try {
    url = new URL(trimmed);
  } catch {
    return {
      ok: false,
      error: `Invalid issue target ${JSON.stringify(trimmed)}. Expected a positive issue number (e.g. 42 or #42) or a GitHub issue URL (https://github.com/<owner>/<repo>/issues/<n>).`,
    };
  }

  if (
    url.protocol !== "https:" ||
    url.hostname.toLowerCase() !== "github.com"
  ) {
    return {
      ok: false,
      error: `Unsupported issue URL ${JSON.stringify(trimmed)}. Expected a GitHub issue URL (https://github.com/<owner>/<repo>/issues/<n>).`,
    };
  }

  const normalizedPathname = url.pathname.replace(TRAILING_SLASHES_PATTERN, "");

  const pullMatch = GITHUB_PULL_PATH_PATTERN.exec(normalizedPathname);

  if (pullMatch?.groups !== undefined) {
    const pullNumber = pullMatch.groups.number;
    const { owner } = pullMatch.groups;
    const { repo } = pullMatch.groups;

    return {
      ok: false,
      error: `Target ${JSON.stringify(trimmed)} is a pull request URL (#${pullNumber} in ${owner}/${repo}), not a GitHub issue URL. Pass an issue number or https://github.com/<owner>/<repo>/issues/<n>.`,
    };
  }

  const issueMatch = GITHUB_ISSUE_PATH_PATTERN.exec(normalizedPathname);

  if (issueMatch?.groups === undefined) {
    return {
      ok: false,
      error: `Invalid GitHub issue URL ${JSON.stringify(trimmed)}. Expected https://github.com/<owner>/<repo>/issues/<n>.`,
    };
  }

  const { owner } = issueMatch.groups;
  const { repo } = issueMatch.groups;
  const rawNumber = issueMatch.groups.number;

  if (owner === undefined || repo === undefined || rawNumber === undefined) {
    return {
      ok: false,
      error: `Invalid GitHub issue URL ${JSON.stringify(trimmed)}. Expected https://github.com/<owner>/<repo>/issues/<n>.`,
    };
  }

  const issueNumber = parseSafePositiveInt(rawNumber);

  if (issueNumber === null) {
    return {
      ok: false,
      error: `Invalid issue number in URL ${JSON.stringify(trimmed)}. Expected a positive integer.`,
    };
  }

  return {
    ok: true,
    target: {
      kind: "url",
      issueNumber,
      repo: { owner, repo },
    },
  };
};

export const parseIssueTarget = (rawTarget: string): ParseIssueTargetResult => {
  const trimmed = rawTarget.trim();

  if (trimmed.length === 0) {
    return {
      ok: false,
      error: `Invalid issue target: target cannot be empty. ${ISSUE_USAGE}`,
    };
  }

  const numberMatch = ISSUE_NUMBER_PATTERN.exec(trimmed);

  if (numberMatch?.groups?.number !== undefined) {
    const issueNumber = parseSafePositiveInt(numberMatch.groups.number);

    if (issueNumber !== null) {
      return { ok: true, target: { kind: "number", issueNumber } };
    }
  }

  if (trimmed.includes("://")) {
    return parseGitHubIssueUrl(trimmed);
  }

  return {
    ok: false,
    error: `Invalid issue target ${JSON.stringify(trimmed)}. Expected a positive issue number (e.g. 42 or #42) or a GitHub issue URL (https://github.com/<owner>/<repo>/issues/<n>).`,
  };
};

export const parseIssueCommandArgs = (
  positional: readonly string[]
): ParseIssueTargetResult => {
  const [first, ...rest] = positional;

  if (first === undefined) {
    return {
      ok: false,
      error: `Missing required <target> argument. ${ISSUE_USAGE}`,
    };
  }

  if (rest.length > 0) {
    const extra = rest.map((arg) => JSON.stringify(arg)).join(", ");

    return {
      ok: false,
      error: `Unexpected extra positional argument${rest.length === 1 ? "" : "s"}: ${extra}. ${ISSUE_USAGE}`,
    };
  }

  return parseIssueTarget(first);
};

export const verifyIssueTargetRepo = (
  target: ParsedIssueTarget,
  originRepo: GitHubOriginRepo
): VerifyIssueTargetRepoResult => {
  if (target.kind === "number") {
    return { ok: true };
  }

  const targetFullName = `${target.repo.owner}/${target.repo.repo}`;
  const originFullName = `${originRepo.owner}/${originRepo.repo}`;

  if (targetFullName.toLowerCase() !== originFullName.toLowerCase()) {
    return {
      ok: false,
      error: `Issue URL targets ${targetFullName}, which does not match this repository's GitHub origin (${originFullName}). Cross-repo execution is not supported.`,
    };
  }

  return { ok: true };
};
