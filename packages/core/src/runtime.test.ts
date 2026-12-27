import { describe, expect, it } from "bun:test";

import {
  consumeInterruptedExitCode,
  createTwoStageSignalController,
  EXIT_CANCELLED,
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_TERMINATED,
  recordInterruptedExitCode,
  resetInterruptedExitCode,
  resolveStateDir,
} from "./runtime.ts";
import type { SignalEventTarget, TerminationSignal } from "./runtime.ts";

const createFakeSignalTarget = (): SignalEventTarget & {
  emit: (event: TerminationSignal) => void;
} => {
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
  };
};

describe("resolveStateDir", () => {
  it("resolves $XDG_STATE_HOME/hopper when XDG_STATE_HOME is an absolute path", () => {
    expect(
      resolveStateDir({
        env: { XDG_STATE_HOME: "/custom/state" },
        homeDir: "/home/alice",
      })
    ).toBe("/custom/state/hopper");
  });

  it("falls back to ~/.local/state/hopper when XDG_STATE_HOME is unset, empty, or relative", () => {
    expect(
      resolveStateDir({
        env: {},
        homeDir: "/home/alice",
      })
    ).toBe("/home/alice/.local/state/hopper");

    expect(
      resolveStateDir({
        env: { XDG_STATE_HOME: "" },
        homeDir: "/home/alice",
      })
    ).toBe("/home/alice/.local/state/hopper");

    expect(
      resolveStateDir({
        env: { XDG_STATE_HOME: "relative/state" },
        homeDir: "/home/alice",
      })
    ).toBe("/home/alice/.local/state/hopper");
  });
});

describe("createTwoStageSignalController", () => {
  it("aborts signal on first SIGINT and forceKillSignal on second SIGINT", () => {
    const emitter = createFakeSignalTarget();
    const controller = createTwoStageSignalController({ target: emitter });

    expect(controller.terminationSignal).toBeNull();
    expect(controller.signal.aborted).toBe(false);
    expect(controller.forceKillSignal.aborted).toBe(false);

    emitter.emit("SIGINT");

    expect(controller.terminationSignal).toBe("SIGINT");
    expect(controller.signal.aborted).toBe(true);
    expect(controller.forceKillSignal.aborted).toBe(false);

    emitter.emit("SIGINT");

    expect(controller.terminationSignal).toBe("SIGINT");
    expect(controller.signal.aborted).toBe(true);
    expect(controller.forceKillSignal.aborted).toBe(true);

    controller.dispose();
  });

  it("absorbs a single immediate OS SIGINT echo after raw-mode triggerSigint without force-killing, while still escalating on a second SIGINT", () => {
    const emitter = createFakeSignalTarget();

    const controller = createTwoStageSignalController({
      target: emitter,
      rawCtrlCEchoWindowMs: 100,
    });

    controller.triggerSigint();
    expect(controller.signal.aborted).toBe(true);
    expect(controller.forceKillSignal.aborted).toBe(false);

    // Immediate echo from the same keypress is absorbed once.
    emitter.emit("SIGINT");
    expect(controller.forceKillSignal.aborted).toBe(false);

    // A genuine second Ctrl+C still escalates to forceKillSignal.
    emitter.emit("SIGINT");
    expect(controller.forceKillSignal.aborted).toBe(true);

    controller.dispose();
  });

  it("records SIGTERM and aborts signal without aborting forceKillSignal on repeated SIGTERM", () => {
    const emitter = createFakeSignalTarget();
    const controller = createTwoStageSignalController({ target: emitter });

    emitter.emit("SIGTERM");

    expect(controller.terminationSignal).toBe("SIGTERM");
    expect(controller.signal.aborted).toBe(true);
    expect(controller.forceKillSignal.aborted).toBe(false);

    emitter.emit("SIGTERM");

    expect(controller.terminationSignal).toBe("SIGTERM");
    expect(controller.forceKillSignal.aborted).toBe(false);

    controller.dispose();
  });

  it("removes SIGINT and SIGTERM listeners cleanly on dispose", () => {
    const sigintBefore = process.listenerCount("SIGINT");
    const sigtermBefore = process.listenerCount("SIGTERM");

    const controller = createTwoStageSignalController();

    expect(process.listenerCount("SIGINT")).toBe(sigintBefore + 1);
    expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore + 1);

    controller.dispose();

    expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
    expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);

    // Calling dispose twice is a safe no-op.
    controller.dispose();

    expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
    expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);
  });
});

describe("interrupted exit-code side-channel", () => {
  it("records and consumes 130 (SIGINT/cancel) and 143 (SIGTERM) while ignoring 0 and 1", () => {
    resetInterruptedExitCode();
    expect(consumeInterruptedExitCode()).toBeNull();

    recordInterruptedExitCode(EXIT_OK);
    expect(consumeInterruptedExitCode()).toBeNull();

    recordInterruptedExitCode(EXIT_FAILURE);
    expect(consumeInterruptedExitCode()).toBeNull();

    recordInterruptedExitCode(EXIT_CANCELLED);
    expect(consumeInterruptedExitCode()).toBe(130);
    // Consuming clears the stored code so subsequent runs are unaffected.
    expect(consumeInterruptedExitCode()).toBeNull();

    recordInterruptedExitCode(EXIT_TERMINATED);
    expect(consumeInterruptedExitCode()).toBe(143);
    expect(consumeInterruptedExitCode()).toBeNull();

    recordInterruptedExitCode(EXIT_CANCELLED);
    resetInterruptedExitCode();
    expect(consumeInterruptedExitCode()).toBeNull();
  });
});
