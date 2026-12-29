import { describe, expect, it } from "bun:test";

import { applyThemeWithTransition, getNextTheme } from "./theme-transition";
import type { ThemeTransitionEnvironment } from "./theme-transition";

describe("theme transition helper", () => {
  it("toggles between light and dark themes", () => {
    expect(getNextTheme("dark")).toBe("light");
    expect(getNextTheme("light")).toBe("dark");
    expect(getNextTheme(undefined)).toBe("dark");
  });

  it("wraps setTheme in startViewTransition when motion is allowed and supported", () => {
    const calls: string[] = [];

    const env: ThemeTransitionEnvironment = {
      prefersReducedMotion: () => false,
      startViewTransition: (update) => {
        calls.push("transition:start");
        update();
        calls.push("transition:end");
      },
    };

    applyThemeWithTransition(
      "dark",
      (theme) => {
        calls.push(`setTheme:${theme}`);
      },
      env
    );

    expect(calls).toEqual([
      "transition:start",
      "setTheme:dark",
      "transition:end",
    ]);
  });

  it("skips startViewTransition when prefers-reduced-motion is enabled", () => {
    const calls: string[] = [];

    const env: ThemeTransitionEnvironment = {
      prefersReducedMotion: () => true,
      startViewTransition: (update) => {
        calls.push("transition:start");
        update();
      },
    };

    applyThemeWithTransition(
      "light",
      (theme) => {
        calls.push(`setTheme:${theme}`);
      },
      env
    );

    expect(calls).toEqual(["setTheme:light"]);
  });

  it("falls back to setTheme directly when startViewTransition is unavailable", () => {
    const calls: string[] = [];

    const env: ThemeTransitionEnvironment = {
      prefersReducedMotion: () => false,
    };

    applyThemeWithTransition(
      "light",
      (theme) => {
        calls.push(`setTheme:${theme}`);
      },
      env
    );

    expect(calls).toEqual(["setTheme:light"]);
  });
});
