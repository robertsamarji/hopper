import { describe, expect, it } from "bun:test";

import { createTwoStageSignalController, resolveStateDir } from "./runtime.ts";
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
