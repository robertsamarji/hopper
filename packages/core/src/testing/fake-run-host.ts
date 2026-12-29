import { createRunHost } from "../run-host.ts";
import type { RunHost, RunHostOverrides } from "../run-host.ts";
import type { RunProgressSpinnerFactory } from "../run-progress-view.ts";
import type { SignalEventTarget, TerminationSignal } from "../runtime.ts";
import { createFakeAgyReadiness } from "./fake-agy-readiness.ts";
import { createFakeAgyTurnTransport } from "./fake-agy-transport.ts";

const DEFAULT_FAKE_NOW_MS = Date.parse("2026-01-01T00:00:00.000Z");

export interface FakeRunHost {
  host: RunHost;
  stdoutLines: string[];
  stderrLines: string[];
  emitSignal: (signal: TerminationSignal) => void;
}

export interface FakeSignalTarget extends SignalEventTarget {
  emit: (event: TerminationSignal) => void;
  listenerCount: (event: TerminationSignal) => number;
}

export const createFakeSignalTarget = (): FakeSignalTarget => {
  const listeners = new Map<TerminationSignal, Set<() => void>>();

  return {
    on: (event, listener) => {
      const set = listeners.get(event) ?? new Set<() => void>();
      set.add(listener);
      listeners.set(event, set);
    },
    off: (event, listener) => {
      listeners.get(event)?.delete(listener);
    },
    emit: (event) => {
      for (const listener of listeners.get(event) ?? []) {
        listener();
      }
    },
    listenerCount: (event) => listeners.get(event)?.size ?? 0,
  };
};

const unstubbedAsync =
  (name: string): (() => Promise<never>) =>
  async () => {
    await Promise.resolve();
    throw new Error(`Fake ${name} was called without a stub.`);
  };

const createNoopSpinnerFactory = (): RunProgressSpinnerFactory => () => ({
  start: () => {
    // No-op in fake host unless an explicit spinner override is injected.
  },
  stop: () => {
    // No-op in fake host unless an explicit spinner override is injected.
  },
  update: () => {
    // No-op in fake host unless an explicit spinner override is injected.
  },
});

const resolveFakeTty = (
  stdoutLines: string[],
  stderrLines: string[],
  overrides?: RunHostOverrides["tty"]
): NonNullable<RunHostOverrides["tty"]> => ({
  stdinIsTTY: overrides?.stdinIsTTY ?? false,
  stdoutIsTTY: overrides?.stdoutIsTTY ?? false,
  isCI: overrides?.isCI,
  stdout:
    overrides?.stdout ??
    ((line: string) => {
      stdoutLines.push(line);
    }),
  stderr:
    overrides?.stderr ??
    ((line: string) => {
      stderrLines.push(line);
    }),
  prompt: overrides?.prompt ?? {
    confirm: unstubbedAsync("RunHost.tty.prompt.confirm"),
  },
  promptAgentQuestions: overrides?.promptAgentQuestions,
  spinner: overrides?.spinner ?? createNoopSpinnerFactory(),
});

const resolveFakeGitHub = (
  overrides?: RunHostOverrides["github"]
): NonNullable<RunHostOverrides["github"]> => ({
  detectOriginRepo:
    overrides?.detectOriginRepo ??
    unstubbedAsync("RunHost.github.detectOriginRepo"),
  fetchDefaultBranch:
    overrides?.fetchDefaultBranch ??
    (async () => {
      await Promise.resolve();

      return null;
    }),
  resolveAuth:
    overrides?.resolveAuth ?? unstubbedAsync("RunHost.github.resolveAuth"),
  fetchOpenIssues:
    overrides?.fetchOpenIssues ??
    unstubbedAsync("RunHost.github.fetchOpenIssues"),
  fetchIssueContext:
    overrides?.fetchIssueContext ??
    unstubbedAsync("RunHost.github.fetchIssueContext"),
});

export const createFakeRunHost = (
  overrides: RunHostOverrides = {}
): FakeRunHost => {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const signalTarget = createFakeSignalTarget();
  let flowIdCounter = 0;

  const host = createRunHost({
    cwd: overrides.cwd,
    env: overrides.env ?? {},
    homeDir: overrides.homeDir,
    credentialsFilePath: overrides.credentialsFilePath,
    tty: resolveFakeTty(stdoutLines, stderrLines, overrides.tty),
    signals: {
      externalSignal: overrides.signals?.externalSignal,
      target: overrides.signals?.target ?? signalTarget,
    },
    clock: {
      now: overrides.clock?.now ?? (() => new Date(DEFAULT_FAKE_NOW_MS)),
      generateFlowId:
        overrides.clock?.generateFlowId ??
        (() => {
          flowIdCounter += 1;

          return `flow-fake-${flowIdCounter}`;
        }),
    },
    github: resolveFakeGitHub(overrides.github),
    agy: {
      readiness: overrides.agy?.readiness ?? createFakeAgyReadiness().readiness,
      transport:
        overrides.agy?.transport ?? createFakeAgyTurnTransport().transport,
    },
    shell: {
      runCommandProcess:
        overrides.shell?.runCommandProcess ??
        unstubbedAsync("RunHost.shell.runCommandProcess"),
    },
    store: overrides.store ?? {
      kind: "owned",
      open: () => {
        throw new Error("Fake RunHost.store.open was called without a stub.");
      },
    },
  });

  return {
    host,
    stdoutLines,
    stderrLines,
    emitSignal: (signal) => {
      signalTarget.emit(signal);
    },
  };
};
