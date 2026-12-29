import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { defaultShellCommandProcessRunner } from "./command-runner.ts";
import { resolveGitHubAuth } from "./github-auth.ts";
import { fetchGitHubIssueContext } from "./github-issue-preamble.ts";
import { fetchOpenRepositoryIssues } from "./github-issues.ts";
import { detectGitHubOriginRepo } from "./github-validation.ts";
import { createRunHost, normalizeSpinnerFactory } from "./run-host.ts";
import type { RunHost } from "./run-host.ts";
import type {
  RunProgressSpinner,
  RunProgressSpinnerFactory,
} from "./run-progress-view.ts";
import { createRunStore, generateFlowId } from "./run-store.ts";
import { defaultStderr, defaultStdout, isCIEnv } from "./runtime.ts";
import { createFakeAgyReadiness } from "./testing/fake-agy-readiness.ts";
import { createFakeAgyTurnTransport } from "./testing/fake-agy-transport.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();

    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("createRunHost", () => {
  it("resolves concrete defaults for all RunHost sub-ports without overrides", () => {
    const host: RunHost = createRunHost();

    expect(host.cwd).toBe(process.cwd());
    expect(host.env).toBe(process.env);
    expect(host.homeDir).toBeUndefined();
    expect(host.credentialsFilePath).toBeUndefined();

    expect(host.tty.stdinIsTTY).toBeBoolean();
    expect(host.tty.stdoutIsTTY).toBeBoolean();
    expect(host.tty.isCI).toBe(isCIEnv(process.env));
    expect(host.tty.stdout).toBe(defaultStdout);
    expect(host.tty.stderr).toBe(defaultStderr);
    expect(host.tty.prompt.confirm).toBeInstanceOf(Function);
    expect(host.tty.promptAgentQuestions).toBeUndefined();
    expect(host.tty.spinnerFactory).toBeInstanceOf(Function);

    const defaultSpinner = host.tty.spinnerFactory("Checking...");
    expect(defaultSpinner.start).toBeInstanceOf(Function);
    expect(defaultSpinner.stop).toBeInstanceOf(Function);
    expect(defaultSpinner.update).toBeInstanceOf(Function);

    expect(host.signals.externalSignal).toBeUndefined();
    expect(host.signals.target).toBeUndefined();

    expect(host.clock.now()).toBeInstanceOf(Date);
    expect(host.clock.generateFlowId).toBe(generateFlowId);

    expect(host.github.detectOriginRepo).toBe(detectGitHubOriginRepo);
    expect(host.github.resolveAuth).toBe(resolveGitHubAuth);
    expect(host.github.fetchOpenIssues).toBe(fetchOpenRepositoryIssues);
    expect(host.github.fetchIssueContext).toBe(fetchGitHubIssueContext);

    expect(host.agy.readiness.detectCli).toBeInstanceOf(Function);
    expect(host.agy.readiness.checkAuth).toBeInstanceOf(Function);
    expect(host.agy.readiness.fetchModels).toBeInstanceOf(Function);
    expect(host.agy.readiness.discoverModels).toBeInstanceOf(Function);
    expect(host.agy.transport.promptTurn).toBeInstanceOf(Function);
    expect(host.agy.transport.summarizeTurn).toBeInstanceOf(Function);

    expect(host.shell.runCommandProcess).toBe(defaultShellCommandProcessRunner);

    expect(host.store.kind).toBe("owned");

    if (host.store.kind === "owned") {
      expect(host.store.open).toBe(createRunStore);
    }
  });

  it("derives tty.isCI from the overridden env unless tty.isCI is explicitly overridden", () => {
    const ciHost = createRunHost({
      env: { CI: "true" },
    });

    expect(ciHost.tty.isCI).toBe(true);

    const nonCiHost = createRunHost({
      env: {},
    });

    expect(nonCiHost.tty.isCI).toBe(false);

    const explicitOverrideHost = createRunHost({
      env: { CI: "true" },
      tty: { isCI: false },
    });

    expect(explicitOverrideHost.tty.isCI).toBe(false);
  });

  it("normalizes tty.spinner once into tty.spinnerFactory", () => {
    const events: string[] = [];

    const rawSpinner: RunProgressSpinnerFactory = (
      text?: string
    ): RunProgressSpinner => {
      events.push(`create:${text ?? ""}`);

      return {
        start: (startText) => {
          events.push(`start:${startText ?? ""}`);
        },
        stop: () => {
          events.push("stop");
        },
        update: (updateText) => {
          events.push(`update:${updateText}`);
        },
      };
    };

    const host = createRunHost({
      tty: {
        spinner: rawSpinner,
      },
    });

    expect(host.tty.spinnerFactory).toBeDefined();

    const active = host.tty.spinnerFactory?.("Loading...");
    active?.start("Working");
    active?.update("Almost done");
    active?.stop();

    expect(events).toEqual([
      "create:Loading...",
      "start:Working",
      "update:Almost done",
      "stop",
    ]);

    expect(normalizeSpinnerFactory(undefined)).toBeUndefined();
  });

  it("applies partial sub-port overrides and borrowed vs owned store variants", () => {
    const fakeReadiness = createFakeAgyReadiness().readiness;
    const fakeTransport = createFakeAgyTurnTransport().transport;
    const externalController = new AbortController();
    const fixedDate = new Date("2026-06-15T12:00:00.000Z");
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];

    const tempDir = mkdtempSync(path.join(os.tmpdir(), "hopper-run-host-"));
    tempDirs.push(tempDir);

    const borrowedStore = createRunStore({
      dbPath: path.join(tempDir, "runs.db"),
    });

    try {
      const host = createRunHost({
        cwd: "/tmp/project",
        env: { NODE_ENV: "test" },
        homeDir: "/tmp/home",
        credentialsFilePath: "/tmp/home/.hopper/credentials.json",
        tty: {
          stdinIsTTY: true,
          stdoutIsTTY: false,
          stdout: (line) => {
            stdoutLines.push(line);
          },
          stderr: (line) => {
            stderrLines.push(line);
          },
        },
        signals: {
          externalSignal: externalController.signal,
        },
        clock: {
          now: () => fixedDate,
          generateFlowId: () => "flow-custom-1",
        },
        agy: {
          readiness: fakeReadiness,
          transport: fakeTransport,
        },
        store: {
          kind: "borrowed",
          store: borrowedStore,
        },
      });

      expect(host.cwd).toBe("/tmp/project");
      expect(host.env).toEqual({ NODE_ENV: "test" });
      expect(host.homeDir).toBe("/tmp/home");
      expect(host.credentialsFilePath).toBe(
        "/tmp/home/.hopper/credentials.json"
      );
      expect(host.tty.stdinIsTTY).toBe(true);
      expect(host.tty.stdoutIsTTY).toBe(false);
      expect(host.signals.externalSignal).toBe(externalController.signal);
      expect(host.clock.now()).toBe(fixedDate);
      expect(host.clock.generateFlowId()).toBe("flow-custom-1");
      expect(host.agy.readiness).toBe(fakeReadiness);
      expect(host.agy.transport).toBe(fakeTransport);
      expect(host.github.resolveAuth).toBe(resolveGitHubAuth);
      expect(host.shell.runCommandProcess).toBe(
        defaultShellCommandProcessRunner
      );

      expect(host.store).toEqual({
        kind: "borrowed",
        store: borrowedStore,
      });

      host.tty.stdout("hello");
      host.tty.stderr("warn");
      expect(stdoutLines).toEqual(["hello"]);
      expect(stderrLines).toEqual(["warn"]);
    } finally {
      borrowedStore.close();
    }
  });

  it("coerces undefined process.stdin.isTTY and process.stdout.isTTY to false", () => {
    const originalStdinDesc = Object.getOwnPropertyDescriptor(
      process.stdin,
      "isTTY"
    );

    const originalStdoutDesc = Object.getOwnPropertyDescriptor(
      process.stdout,
      "isTTY"
    );

    Object.defineProperty(process.stdin, "isTTY", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(process.stdout, "isTTY", {
      value: undefined,
      configurable: true,
      writable: true,
    });

    try {
      const host = createRunHost();

      expect(host.tty.stdinIsTTY).toBe(false);
      expect(host.tty.stdoutIsTTY).toBe(false);
    } finally {
      if (originalStdinDesc === undefined) {
        Reflect.deleteProperty(process.stdin, "isTTY");
      } else {
        Object.defineProperty(process.stdin, "isTTY", originalStdinDesc);
      }

      if (originalStdoutDesc === undefined) {
        Reflect.deleteProperty(process.stdout, "isTTY");
      } else {
        Object.defineProperty(process.stdout, "isTTY", originalStdoutDesc);
      }
    }
  });

  it("omits dead low-level pass-through fields on the resolved RunHost", () => {
    const host = createRunHost();

    expect("fetch" in host).toBe(false);
    expect("runGhProcess" in host).toBe(false);
    expect("fs" in host).toBe(false);
    expect("cancelGracePeriodMs" in host).toBe(false);
    expect("fetch" in host.github).toBe(false);
    expect("runGhProcess" in host.github).toBe(false);
  });
});
