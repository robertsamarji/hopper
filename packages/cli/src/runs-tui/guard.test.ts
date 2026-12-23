import { describe, expect, test } from "bun:test";

import { shouldLaunchRunsTui } from "./guard.ts";

describe("shouldLaunchRunsTui", () => {
  test("returns true only when stdout and stdin are TTYs, not in CI, and no explicit format", () => {
    expect(
      shouldLaunchRunsTui({
        stdoutIsTTY: true,
        stdinIsTTY: true,
        isCI: false,
        formatExplicit: false,
      })
    ).toBe(true);
  });

  test("returns false when stdout is not a TTY", () => {
    expect(
      shouldLaunchRunsTui({
        stdoutIsTTY: false,
        stdinIsTTY: true,
        isCI: false,
        formatExplicit: false,
      })
    ).toBe(false);
  });

  test("returns false when stdin is not a TTY", () => {
    expect(
      shouldLaunchRunsTui({
        stdoutIsTTY: true,
        stdinIsTTY: false,
        isCI: false,
        formatExplicit: false,
      })
    ).toBe(false);
  });

  test("returns false when running in CI", () => {
    expect(
      shouldLaunchRunsTui({
        stdoutIsTTY: true,
        stdinIsTTY: true,
        isCI: true,
        formatExplicit: false,
      })
    ).toBe(false);
  });

  test("returns false when --format is explicitly provided", () => {
    expect(
      shouldLaunchRunsTui({
        stdoutIsTTY: true,
        stdinIsTTY: true,
        isCI: false,
        formatExplicit: true,
      })
    ).toBe(false);
  });
});
