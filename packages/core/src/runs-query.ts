import { detectGitHubOriginRepo } from "./github-validation.ts";
import type { GitHubOriginRepo } from "./github-validation.ts";
import { RunStatusSchema, RunTriggerSchema } from "./run-store.ts";
import type {
  ListRunsFilter,
  RunStatus,
  RunStore,
  RunTrigger,
} from "./run-store.ts";

const REPO_SLUG_PATTERN = /^(?<owner>[^/\s]+)\/(?<repo>[^/\s]+)$/u;
const ISSUE_FLAG_PATTERN = /^#?(?<number>[1-9]\d*)$/u;
const POSITIVE_INT_STRING_PATTERN = /^[1-9]\d*$/u;

export interface RunsListFlagInput {
  all?: boolean;
  repo?: string;
  status?: string;
  issue?: string;
  pipeline?: string;
  flow?: string;
  trigger?: string;
  limit?: number | string;
}

export const pickRunsListFlags = (
  flags: RunsListFlagInput
): RunsListFlagInput => ({
  all: flags.all,
  repo: flags.repo,
  status: flags.status,
  issue: flags.issue,
  pipeline: flags.pipeline,
  flow: flags.flow,
  trigger: flags.trigger,
  limit: flags.limit,
});

export type RunsScopeInput =
  | { mode: "default" }
  | { mode: "all" }
  | { mode: "repo"; repo: string; repoKey: string };

export interface ParsedRunsListQuery {
  scope: RunsScopeInput;
  status: RunStatus | null;
  issueNumber: number | null;
  pipelineName: string | null;
  flowId: string | null;
  trigger: RunTrigger | null;
  limit: number | null;
}

export type ParseRunsListFlagsResult =
  | { ok: true; query: ParsedRunsListQuery }
  | { ok: false; message: string };

export type ResolvedRunsScope =
  | {
      mode: "current-repo";
      repo: string;
      repoKey: string;
    }
  | {
      mode: "repo";
      repo: string;
      repoKey: string;
    }
  | {
      mode: "all";
    }
  | {
      mode: "all-fallback";
      fallbackNotice: string;
    };

export interface ResolveRunsScopeOptions {
  cwd?: string;
  detectOriginRepo?: (cwd: string) => Promise<GitHubOriginRepo | null>;
}

export interface RunsEmptyState {
  kind: "empty-store" | "empty-current-repo" | "filtered-empty";
  lines: string[];
}

export interface ResolveRunsEmptyStateInput {
  scope: ResolvedRunsScope;
  query: ParsedRunsListQuery;
  storeHasAnyRuns: boolean;
}

const parsePositiveSafeInteger = (digits: string): number | null => {
  if (!POSITIVE_INT_STRING_PATTERN.test(digits)) {
    return null;
  }

  const parsed = Math.trunc(Number(digits));

  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
};

const parseRepoFlag = (
  raw: string
):
  | { ok: true; repo: string; repoKey: string }
  | { ok: false; message: string } => {
  const trimmed = raw.trim();
  const match = REPO_SLUG_PATTERN.exec(trimmed);
  const owner = match?.groups?.owner;
  const repo = match?.groups?.repo;

  if (owner === undefined || repo === undefined) {
    return {
      ok: false,
      message: `Invalid --repo value "${raw}". Expected <owner>/<repo>.`,
    };
  }

  const normalizedRepo = `${owner}/${repo}`;

  return {
    ok: true,
    repo: normalizedRepo,
    repoKey: normalizedRepo.toLowerCase(),
  };
};

const parseScopeFlags = (
  flags: RunsListFlagInput
): { ok: true; scope: RunsScopeInput } | { ok: false; message: string } => {
  const hasAll = flags.all === true;
  const hasRepo = flags.repo !== undefined;

  if (hasAll && hasRepo) {
    return {
      ok: false,
      message: "Flags --all and --repo cannot be used together.",
    };
  }

  if (hasAll) {
    return { ok: true, scope: { mode: "all" } };
  }

  if (flags.repo !== undefined) {
    const repoResult = parseRepoFlag(flags.repo);

    if (!repoResult.ok) {
      return repoResult;
    }

    return {
      ok: true,
      scope: {
        mode: "repo",
        repo: repoResult.repo,
        repoKey: repoResult.repoKey,
      },
    };
  }

  return { ok: true, scope: { mode: "default" } };
};

const parseStatusFlag = (
  raw: string
): { ok: true; status: RunStatus } | { ok: false; message: string } => {
  const parsed = RunStatusSchema.safeParse(raw.trim());

  if (!parsed.success) {
    return {
      ok: false,
      message: `Invalid --status value "${raw}". Expected one of: running, succeeded, failed, interrupted.`,
    };
  }

  return { ok: true, status: parsed.data };
};

const parseIssueFlag = (
  raw: string
): { ok: true; issueNumber: number } | { ok: false; message: string } => {
  const match = ISSUE_FLAG_PATTERN.exec(raw.trim());
  const digits = match?.groups?.number;

  const issueNumber =
    digits === undefined ? null : parsePositiveSafeInteger(digits);

  if (issueNumber === null) {
    return {
      ok: false,
      message: `Invalid --issue value "${raw}". Expected a positive issue number like 42 or #42.`,
    };
  }

  return { ok: true, issueNumber };
};

const parsePipelineFlag = (
  raw: string
): { ok: true; pipelineName: string } | { ok: false; message: string } => {
  const trimmed = raw.trim();

  if (trimmed.length === 0) {
    return {
      ok: false,
      message: "Invalid --pipeline value: pipeline name must not be empty.",
    };
  }

  return { ok: true, pipelineName: trimmed };
};

export const parseFlowFlag = (
  raw: string
): { ok: true; flowId: string } | { ok: false; message: string } => {
  const trimmed = raw.trim();

  if (trimmed.length === 0) {
    return {
      ok: false,
      message: "Invalid --flow value: flow ID must not be empty.",
    };
  }

  return { ok: true, flowId: trimmed };
};

const parseTriggerFlag = (
  raw: string
): { ok: true; trigger: RunTrigger } | { ok: false; message: string } => {
  const parsed = RunTriggerSchema.safeParse(raw.trim());

  if (!parsed.success) {
    return {
      ok: false,
      message: `Invalid --trigger value "${raw}". Expected one of: issue, flow.`,
    };
  }

  return { ok: true, trigger: parsed.data };
};

const parseLimitFlag = (
  raw: number | string
): { ok: true; limit: number } | { ok: false; message: string } => {
  const limit = parsePositiveSafeInteger(String(raw).trim());

  if (limit === null) {
    return {
      ok: false,
      message: `Invalid --limit value "${raw}". Expected a positive integer.`,
    };
  }

  return { ok: true, limit };
};

export const parseRunsListFlags = (
  flags: RunsListFlagInput
): ParseRunsListFlagsResult => {
  const scopeResult = parseScopeFlags(flags);

  if (!scopeResult.ok) {
    return scopeResult;
  }

  let status: RunStatus | null = null;

  if (flags.status !== undefined) {
    const statusResult = parseStatusFlag(flags.status);

    if (!statusResult.ok) {
      return statusResult;
    }

    ({ status } = statusResult);
  }

  let issueNumber: number | null = null;

  if (flags.issue !== undefined) {
    const issueResult = parseIssueFlag(flags.issue);

    if (!issueResult.ok) {
      return issueResult;
    }

    ({ issueNumber } = issueResult);
  }

  let pipelineName: string | null = null;

  if (flags.pipeline !== undefined) {
    const pipelineResult = parsePipelineFlag(flags.pipeline);

    if (!pipelineResult.ok) {
      return pipelineResult;
    }

    ({ pipelineName } = pipelineResult);
  }

  let flowId: string | null = null;

  if (flags.flow !== undefined) {
    const flowResult = parseFlowFlag(flags.flow);

    if (!flowResult.ok) {
      return flowResult;
    }

    ({ flowId } = flowResult);
  }

  let trigger: RunTrigger | null = null;

  if (flags.trigger !== undefined) {
    const triggerResult = parseTriggerFlag(flags.trigger);

    if (!triggerResult.ok) {
      return triggerResult;
    }

    ({ trigger } = triggerResult);
  }

  if (flowId !== null && trigger === "issue") {
    return {
      ok: false,
      message: "Flags --flow and --trigger issue cannot be used together.",
    };
  }

  let limit: number | null = null;

  if (flags.limit !== undefined) {
    const limitResult = parseLimitFlag(flags.limit);

    if (!limitResult.ok) {
      return limitResult;
    }

    ({ limit } = limitResult);
  }

  return {
    ok: true,
    query: {
      scope: scopeResult.scope,
      status,
      issueNumber,
      pipelineName,
      flowId,
      trigger,
      limit,
    },
  };
};

export const resolveRunsScope = async (
  scopeInput: RunsScopeInput,
  options: ResolveRunsScopeOptions = {}
): Promise<ResolvedRunsScope> => {
  if (scopeInput.mode === "all") {
    return { mode: "all" };
  }

  if (scopeInput.mode === "repo") {
    return {
      mode: "repo",
      repo: scopeInput.repo,
      repoKey: scopeInput.repoKey,
    };
  }

  const cwd = options.cwd ?? process.cwd();
  const detectOrigin = options.detectOriginRepo ?? detectGitHubOriginRepo;
  const origin = await detectOrigin(cwd);

  if (origin === null) {
    return {
      mode: "all-fallback",
      fallbackNotice:
        "Not inside a GitHub git repository; showing runs across all repositories.",
    };
  }

  const repo = `${origin.owner}/${origin.repo}`;

  return {
    mode: "current-repo",
    repo,
    repoKey: repo.toLowerCase(),
  };
};

export const buildListRunsFilter = (
  scope: ResolvedRunsScope,
  query: ParsedRunsListQuery
): ListRunsFilter => {
  const filter: ListRunsFilter = {};

  if (scope.mode === "current-repo" || scope.mode === "repo") {
    filter.repo = scope.repoKey;
  }

  if (query.status !== null) {
    filter.status = query.status;
  }

  if (query.issueNumber !== null) {
    filter.issueNumber = query.issueNumber;
  }

  if (query.pipelineName !== null) {
    filter.pipelineName = query.pipelineName;
  }

  if (query.flowId !== null) {
    filter.flowId = query.flowId;
  }

  if (query.trigger !== null) {
    filter.trigger = query.trigger;
  }

  if (query.limit !== null) {
    filter.limit = query.limit;
  }

  return filter;
};

export const hasActiveRunsFilters = (query: ParsedRunsListQuery): boolean =>
  query.scope.mode === "repo" ||
  query.status !== null ||
  query.issueNumber !== null ||
  query.pipelineName !== null ||
  query.flowId !== null ||
  query.trigger !== null;

export const resolveRunsEmptyState = (
  input: ResolveRunsEmptyStateInput
): RunsEmptyState => {
  const { scope, query, storeHasAnyRuns } = input;

  if (hasActiveRunsFilters(query)) {
    return {
      kind: "filtered-empty",
      lines: ["No runs match the active filters."],
    };
  }

  if (scope.mode === "current-repo" && storeHasAnyRuns) {
    return {
      kind: "empty-current-repo",
      lines: [
        `No runs recorded for ${scope.repo}.`,
        "Run `hopper runs --all` to view runs across all repositories.",
      ],
    };
  }

  return {
    kind: "empty-store",
    lines: ["No runs recorded yet."],
  };
};

export const resolveRunsEmptyStateFromStore = (
  store: Pick<RunStore, "listRuns">,
  scope: ResolvedRunsScope,
  query: ParsedRunsListQuery
): RunsEmptyState => {
  let storeHasAnyRuns = false;

  if (!hasActiveRunsFilters(query) && scope.mode === "current-repo") {
    try {
      storeHasAnyRuns = store.listRuns({ limit: 1 }).length > 0;
    } catch {
      storeHasAnyRuns = false;
    }
  }

  return resolveRunsEmptyState({ scope, query, storeHasAnyRuns });
};
