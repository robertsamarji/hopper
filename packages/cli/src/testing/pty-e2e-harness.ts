import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { HOPPER_CONFIG_FILENAME } from "../../../core/src/hopper-config-schema.ts";
import type { HopperConfig } from "../../../core/src/hopper-config-schema.ts";
import { CI_ENV_VARS } from "../../../core/src/runtime.ts";
import type { FakeAgyTranscriptEntry } from "../../../core/src/testing/fake-agy-harness.ts";

export const DEFAULT_E2E_FLOW_FILTER: HopperConfig["flow"] = {
  includeLabels: { mode: "match-all", labels: ["ready-for-agent"] },
  excludeLabels: { mode: "any", labels: ["blocked"] },
  skipParentIssues: true,
  skipBlockedIssues: true,
  skipIssuesWithOpenPr: true,
  excludeIssueTypes: { mode: "any", types: ["Epic"] },
};

export type WireTranscriptEntry = Extract<
  FakeAgyTranscriptEntry,
  { kind: "wire" }
>;

export const isDeclineWireResult = (entry: WireTranscriptEntry): boolean =>
  JSON.stringify(entry.message.result) === '{"action":"decline"}';

export const getInboundWireMessages = (
  transcript: readonly FakeAgyTranscriptEntry[],
  turnIndex?: number
): WireTranscriptEntry[] =>
  transcript.filter(
    (entry): entry is WireTranscriptEntry =>
      entry.kind === "wire" &&
      entry.direction === "in" &&
      (turnIndex === undefined || entry.turnIndex === turnIndex)
  );

const CLI_ENTRY_PATH = path.resolve(import.meta.dir, "..", "index.ts");

const ANSI_ESCAPE_PATTERN =
  // oxlint-disable-next-line no-control-regex -- Stripping ANSI CSI/OSC escape sequences requires matching ESC (0x1b) and BEL (0x07).
  /\u001B\[[0-?]*[ -/]*[@-~]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/gu;

export const stripAnsi = (text: string): string =>
  text.replace(ANSI_ESCAPE_PATTERN, "");

export interface FakeGhIssueFixture {
  number: number;
  title: string;
  body?: string;
  labels?: string[];
  issueType?: string;
}

export interface FakeGhStubOptions {
  failFetchOpenIssuesMessage?: string;
  delayMs?: number;
}

export interface FakeGhStub {
  rootDir: string;
  binDir: string;
  ghPath: string;
  cleanup: () => void;
}

const shellQuote = (value: string): string =>
  `'${value.replaceAll("'", "'\\''")}'`;

export const createFakeGhStub = (
  issues: readonly FakeGhIssueFixture[],
  options: FakeGhStubOptions = {}
): FakeGhStub => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), "hopper-fake-gh-"));
  const binDir = path.join(rootDir, "bin");
  const ghPath = path.join(binDir, "gh");
  const fixturesPath = path.join(rootDir, "issues.json");
  const scriptPath = path.join(rootDir, "fake-gh-bin.ts");

  mkdirSync(binDir, { recursive: true });
  writeFileSync(fixturesPath, JSON.stringify(issues, null, 2), "utf-8");

  const failFetchOpenIssuesMessage = options.failFetchOpenIssuesMessage ?? null;
  const delayMs = options.delayMs ?? 0;

  const fakeGhScript = `
import { readFileSync } from "node:fs";

const fixtures = JSON.parse(readFileSync(${JSON.stringify(fixturesPath)}, "utf-8"));
const failFetchOpenIssuesMessage = ${JSON.stringify(failFetchOpenIssuesMessage)};
const delayMs = ${JSON.stringify(delayMs)};
if (delayMs > 0) {
  await Bun.sleep(delayMs);
}
const chunks = [];
process.stdin.setEncoding("utf-8");
for await (const chunk of process.stdin) {
  chunks.push(String(chunk));
}
const rawInput = chunks.join("").trim();
const request = rawInput.length > 0 ? JSON.parse(rawInput) : {};
const query = typeof request.query === "string" ? request.query : "";
const variables = typeof request.variables === "object" && request.variables !== null ? request.variables : {};

const makeIssueNode = (fixture) => ({
  __typename: "Issue",
  number: fixture.number,
  url: \`https://github.com/acme/hopper/issues/\${fixture.number}\`,
  title: fixture.title,
  state: "OPEN",
  issueType: fixture.issueType === null ? null : { name: fixture.issueType ?? "Task" },
  subIssuesSummary: { total: 0 },
  issueDependenciesSummary: { blockedBy: 0 },
  closedByPullRequestsReferences: { totalCount: 0 },
  labels: {
    nodes: (fixture.labels ?? ["ready-for-agent"]).map((name) => ({ name })),
    pageInfo: { hasNextPage: false, endCursor: null },
  },
  body: fixture.body ?? "Test issue body.",
  comments: {
    nodes: [],
    pageInfo: { hasNextPage: false, endCursor: null },
  },
  parent: null,
});

if (query.includes("FetchOpenRepositoryIssues")) {
  if (failFetchOpenIssuesMessage !== null) {
    process.stderr.write(\`\${failFetchOpenIssuesMessage}\\n\`);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    data: {
      repository: {
        issues: {
          nodes: fixtures.map(makeIssueNode),
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    },
  }));
  process.exit(0);
}

if (query.includes("FetchGitHubIssueContext")) {
  const num = Number(variables.number ?? 1);
  const found = fixtures.find((item) => item.number === num) ?? fixtures[0];
  process.stdout.write(JSON.stringify({
    data: {
      repository: {
        issueOrPullRequest: found ? makeIssueNode(found) : null,
      },
    },
  }));
  process.exit(0);
}

process.stderr.write(\`Unexpected gh graphql query: \${query}\\n\`);
process.exit(1);
`;

  writeFileSync(scriptPath, fakeGhScript, "utf-8");

  const wrapper = `#!/bin/sh\nexec ${shellQuote(process.execPath)} --no-env-file ${shellQuote(scriptPath)} "$@"\n`;
  writeFileSync(ghPath, wrapper, "utf-8");
  chmodSync(ghPath, 0o755);

  return {
    rootDir,
    binDir,
    ghPath,
    cleanup: (): void => {
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
};

export interface TempGitProject {
  rootDir: string;
  projectDir: string;
  xdgStateHome: string;
  xdgConfigHome: string;
  xdgDataHome: string;
  xdgCacheHome: string;
  homeDir: string;
  runsDbPath: string;
  cleanup: () => void;
}

export const createTempGitProject = (
  config: HopperConfig,
  prefix = "hopper-pty-e2e-"
): TempGitProject => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), prefix));
  const projectDir = path.join(rootDir, "repo");
  const xdgStateHome = path.join(rootDir, "state");
  const xdgConfigHome = path.join(rootDir, "config");
  const xdgDataHome = path.join(rootDir, "data");
  const xdgCacheHome = path.join(rootDir, "cache");
  const homeDir = path.join(rootDir, "home");

  mkdirSync(projectDir, { recursive: true });
  mkdirSync(xdgStateHome, { recursive: true });
  mkdirSync(xdgConfigHome, { recursive: true });
  mkdirSync(xdgDataHome, { recursive: true });
  mkdirSync(xdgCacheHome, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  const initResult = Bun.spawnSync(["git", "init", "-q"], { cwd: projectDir });

  if (initResult.exitCode !== 0) {
    throw new Error(`git init failed: ${initResult.stderr.toString("utf-8")}`);
  }

  const remoteResult = Bun.spawnSync(
    ["git", "remote", "add", "origin", "https://github.com/acme/hopper.git"],
    { cwd: projectDir }
  );

  if (remoteResult.exitCode !== 0) {
    throw new Error(
      `git remote add failed: ${remoteResult.stderr.toString("utf-8")}`
    );
  }

  writeFileSync(
    path.join(projectDir, HOPPER_CONFIG_FILENAME),
    JSON.stringify(config, null, 2),
    "utf-8"
  );

  return {
    rootDir,
    projectDir,
    xdgStateHome,
    xdgConfigHome,
    xdgDataHome,
    xdgCacheHome,
    homeDir,
    runsDbPath: path.join(xdgStateHome, "hopper", "runs.db"),
    cleanup: (): void => {
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
};

export interface BuildPtyEnvOptions {
  baseEnv?: NodeJS.ProcessEnv;
  prependPathDirs?: readonly string[];
  xdgStateHome: string;
  xdgConfigHome: string;
  xdgDataHome?: string;
  xdgCacheHome?: string;
  homeDir?: string;
}

const STRIPPED_ENV_KEYS = new Set<string>([
  "HOPPER_GH_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  ...CI_ENV_VARS,
]);

export const buildIsolatedCliEnv = (
  options: BuildPtyEnvOptions
): NodeJS.ProcessEnv => {
  const baseEnv = options.baseEnv ?? process.env;
  const env: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (!STRIPPED_ENV_KEYS.has(key)) {
      env[key] = value;
    }
  }

  const existingPath = env.PATH ?? "";
  const prefixParts = options.prependPathDirs ?? [];

  env.PATH =
    prefixParts.length > 0
      ? `${prefixParts.join(":")}:${existingPath}`
      : existingPath;

  env.XDG_STATE_HOME = options.xdgStateHome;
  env.XDG_CONFIG_HOME = options.xdgConfigHome;

  if (options.xdgDataHome !== undefined) {
    env.XDG_DATA_HOME = options.xdgDataHome;
  }

  if (options.xdgCacheHome !== undefined) {
    env.XDG_CACHE_HOME = options.xdgCacheHome;
  }

  env.TERM = "xterm-256color";

  if (options.homeDir !== undefined) {
    env.HOME = options.homeDir;
  }

  return env;
};

export interface PtySessionResult {
  exitCode: number;
  rawOutput: string;
  strippedOutput: string;
  initialLocalFlags: number;
  localFlags: number;
}

export interface PtySession {
  waitForOutput: (
    pattern: string | RegExp,
    timeoutMs?: number
  ) => Promise<string>;
  write: (data: string) => void;
  kill: (signal: NodeJS.Signals) => void;
  waitForExit: (timeoutMs?: number) => Promise<PtySessionResult>;
  close: () => void;
}

interface OutputWaiter {
  matches: (stripped: string, raw: string) => boolean;
  resolve: (stripped: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export const spawnHopperInPty = (options: {
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  cols?: number;
  rows?: number;
}): PtySession => {
  const decoder = new TextDecoder();
  let rawOutput = "";
  let strippedOutput = "";
  const waiters: OutputWaiter[] = [];

  const notifyWaiters = (): void => {
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index];

      if (waiter !== undefined && waiter.matches(strippedOutput, rawOutput)) {
        clearTimeout(waiter.timer);
        waiters.splice(index, 1);
        waiter.resolve(strippedOutput);
      }
    }
  };

  const terminal = new Bun.Terminal({
    cols: options.cols ?? 120,
    rows: options.rows ?? 36,
    data: (_term, chunk) => {
      const text = decoder.decode(chunk, { stream: true });
      rawOutput += text;
      strippedOutput = stripAnsi(rawOutput);
      notifyWaiters();
    },
  });

  const initialLocalFlags = terminal.localFlags;

  const proc = Bun.spawn(
    [process.execPath, "--no-env-file", CLI_ENTRY_PATH, ...options.args],
    {
      cwd: options.cwd,
      env: options.env,
      terminal,
    }
  );

  const watchEarlyExit = async (): Promise<void> => {
    const code = await proc.exited;
    // Allow buffered PTY data callback to flush before rejecting pending waiters.
    await Bun.sleep(50);

    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(
        new Error(
          `PTY process exited with code ${code} before expected output appeared.\nCaptured output:\n${strippedOutput}`
        )
      );
    }
  };

  void watchEarlyExit();

  const waitForOutput = async (
    pattern: string | RegExp,
    timeoutMs = 15_000
  ): Promise<string> => {
    const matches = (stripped: string, raw: string): boolean => {
      if (pattern instanceof RegExp) {
        return pattern.test(stripped) || pattern.test(raw);
      }

      return stripped.includes(pattern) || raw.includes(pattern);
    };

    if (matches(strippedOutput, rawOutput)) {
      return strippedOutput;
    }

    const { promise, resolve, reject } = Promise.withResolvers<string>();

    const timer = setTimeout(() => {
      const idx = waiters.findIndex((entry) => entry.resolve === resolve);

      if (idx !== -1) {
        waiters.splice(idx, 1);
      }

      reject(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for PTY output matching ${String(pattern)}.\nCaptured output:\n${strippedOutput}`
        )
      );
    }, timeoutMs);

    waiters.push({ matches, resolve, reject, timer });

    return await promise;
  };

  const waitForExit = async (timeoutMs = 20_000): Promise<PtySessionResult> => {
    const { promise: timeoutPromise, reject: rejectTimeout } =
      Promise.withResolvers<never>();

    const timeoutHandle = setTimeout(() => {
      proc.kill("SIGKILL");
      rejectTimeout(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for PTY process to exit.\nCaptured output:\n${strippedOutput}`
        )
      );
    }, timeoutMs);

    try {
      const exitCode = await Promise.race([proc.exited, timeoutPromise]);
      // Allow any final buffered PTY output bytes to drain.
      await Bun.sleep(50);

      const localFlags = terminal.closed ? 0 : terminal.localFlags;

      return {
        exitCode,
        rawOutput,
        strippedOutput,
        initialLocalFlags,
        localFlags,
      };
    } finally {
      clearTimeout(timeoutHandle);

      if (!terminal.closed) {
        terminal.close();
      }
    }
  };

  return {
    waitForOutput,
    write: (data: string): void => {
      terminal.write(data);
    },
    kill: (signal: NodeJS.Signals): void => {
      proc.kill(signal);
    },
    waitForExit,
    close: (): void => {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
      }

      waiters.length = 0;

      if (!terminal.closed) {
        terminal.close();
      }
    },
  };
};

export const runHopperCli = async (options: {
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
  const proc = Bun.spawn(
    [process.execPath, "--no-env-file", CLI_ENTRY_PATH, ...options.args],
    {
      cwd: options.cwd,
      env: options.env,
      stdout: "pipe",
      stderr: "pipe",
    }
  );

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { exitCode, stdout, stderr };
};
