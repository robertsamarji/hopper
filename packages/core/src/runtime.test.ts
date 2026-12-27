import { describe, expect, it } from "bun:test";

import { resolveStateDir } from "./runtime.ts";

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
