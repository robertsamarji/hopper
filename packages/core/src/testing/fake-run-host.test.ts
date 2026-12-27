import { describe, expect, it } from "bun:test";

import { createRunSignalScope } from "../run-orchestration.ts";
import { EXIT_CANCELLED, EXIT_TERMINATED } from "../runtime.ts";
import { createFakeRunHost } from "./fake-run-host.ts";

const expectRejectionMessage = async (
  promise: Promise<unknown>,
  expectedMessage: string
): Promise<void> => {
  let caught: unknown;

  try {
    await promise;
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(Error);
  expect(caught instanceof Error ? caught.message : "").toBe(expectedMessage);
};

describe("createFakeRunHost", () => {
  it("captures stdoutLines and stderrLines, defaults to env: {}, non-TTY, and deterministic clock", () => {
    const fake = createFakeRunHost();

    expect(fake.host.env).toEqual({});
    expect(fake.host.tty.stdinIsTTY).toBe(false);
    expect(fake.host.tty.stdoutIsTTY).toBe(false);
    expect(fake.host.tty.isCI).toBe(false);

    fake.host.tty.stdout("out-1");
    fake.host.tty.stdout("out-2");
    fake.host.tty.stderr("err-1");

    expect(fake.stdoutLines).toEqual(["out-1", "out-2"]);
    expect(fake.stderrLines).toEqual(["err-1"]);

    const firstNow = fake.host.clock.now();
    const secondNow = fake.host.clock.now();

    expect(firstNow.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(secondNow.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(firstNow).not.toBe(secondNow);

    expect(fake.host.clock.generateFlowId()).toBe("flow-fake-1");
    expect(fake.host.clock.generateFlowId()).toBe("flow-fake-2");
  });

  it("wires emitSignal to host.signals.target for RunSignalScope", () => {
    const fake = createFakeRunHost();
    using scope = createRunSignalScope(fake.host.signals);

    expect(scope.isAborted).toBe(false);

    fake.emitSignal("SIGINT");
    expect(scope.isAborted).toBe(true);
    expect(scope.terminationSignal).toBe("SIGINT");
    expect(scope.interruptedExitCode()).toBe(EXIT_CANCELLED);
    expect(scope.forceKillSignal.aborted).toBe(false);

    fake.emitSignal("SIGINT");
    expect(scope.forceKillSignal.aborted).toBe(true);

    const fakeTerm = createFakeRunHost();
    using termScope = createRunSignalScope(fakeTerm.host.signals);

    fakeTerm.emitSignal("SIGTERM");
    expect(termScope.terminationSignal).toBe("SIGTERM");
    expect(termScope.interruptedExitCode()).toBe(EXIT_TERMINATED);
  });

  it("fails closed with descriptive errors when unstubbed github, agy, shell, or store adapters are called", async () => {
    const fake = createFakeRunHost();

    await expectRejectionMessage(
      fake.host.github.detectOriginRepo("/tmp"),
      "Fake RunHost.github.detectOriginRepo was called without a stub."
    );
    await expectRejectionMessage(
      fake.host.github.resolveAuth(),
      "Fake RunHost.github.resolveAuth was called without a stub."
    );
    await expectRejectionMessage(
      fake.host.github.fetchOpenIssues({
        repo: { owner: "acme", repo: "hopper" },
        auth: { kind: "gh-cli" },
        env: {},
      }),
      "Fake RunHost.github.fetchOpenIssues was called without a stub."
    );
    await expectRejectionMessage(
      fake.host.github.fetchIssueContext({
        repo: { owner: "acme", repo: "hopper" },
        issueNumber: 1,
        auth: { kind: "gh-cli" },
        env: {},
      }),
      "Fake RunHost.github.fetchIssueContext was called without a stub."
    );

    await expectRejectionMessage(
      fake.host.agy.readiness.detectCli(),
      "Fake AgyReadiness.detectCli was called without a stub."
    );
    await expectRejectionMessage(
      fake.host.agy.readiness.checkAuth(),
      "Fake AgyReadiness.checkAuth was called without a stub."
    );
    await expectRejectionMessage(
      fake.host.agy.transport.promptTurn({
        promptText: "hi",
        model: "claude-sonnet-4",
        permissions: "plan",
        cwd: "/tmp",
        auth: { kind: "gh-cli" },
        env: {},
        timeoutSeconds: 30,
      }),
      "Fake AgyTurnTransport.promptTurn was called without a stub."
    );
    await expectRejectionMessage(
      fake.host.agy.transport.summarizeTurn({
        conversationId: "conv-1",
        model: "claude-sonnet-4",
        cwd: "/tmp",
        auth: { kind: "gh-cli" },
        env: {},
        timeoutSeconds: 30,
      }),
      "Fake AgyTurnTransport.summarizeTurn was called without a stub."
    );

    await expectRejectionMessage(
      fake.host.shell.runCommandProcess("echo hi", {
        cwd: "/tmp",
        env: {},
        timeoutMs: 1000,
        killGracePeriodMs: 100,
      }),
      "Fake RunHost.shell.runCommandProcess was called without a stub."
    );

    expect(fake.host.store.kind).toBe("owned");

    if (fake.host.store.kind === "owned") {
      const { open } = fake.host.store;

      expect(() => open({})).toThrow(
        "Fake RunHost.store.open was called without a stub."
      );
    }
  });

  it("allows overriding individual sub-port methods while keeping sibling methods fail-closed", async () => {
    const fake = createFakeRunHost({
      env: { CI: "true" },
      github: {
        detectOriginRepo: async () =>
          await Promise.resolve({ owner: "acme", repo: "hopper" }),
      },
    });

    expect(fake.host.tty.isCI).toBe(true);
    expect(await fake.host.github.detectOriginRepo("/tmp")).toEqual({
      owner: "acme",
      repo: "hopper",
    });

    await expectRejectionMessage(
      fake.host.github.resolveAuth(),
      "Fake RunHost.github.resolveAuth was called without a stub."
    );
  });
});
