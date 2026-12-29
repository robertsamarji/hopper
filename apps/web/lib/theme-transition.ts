export type ThemeValue = "light" | "dark";

export interface ThemeTransitionEnvironment {
  prefersReducedMotion: () => boolean;
  startViewTransition?: (update: () => void) => void;
}

interface ViewTransitionDocument {
  startViewTransition?: (update: () => void) => void;
}

export const getNextTheme = (resolvedTheme: string | undefined): ThemeValue =>
  resolvedTheme === "dark" ? "light" : "dark";

const browserPrefersReducedMotion = (): boolean =>
  globalThis.window?.matchMedia("(prefers-reduced-motion: reduce)").matches ??
  false;

const getBrowserThemeTransitionEnvironment = (): ThemeTransitionEnvironment => {
  const doc: ViewTransitionDocument | undefined = globalThis.document;
  const transitionFn = doc?.startViewTransition;

  const startViewTransition =
    transitionFn === undefined
      ? undefined
      : (update: () => void) => {
          transitionFn.call(doc, update);
        };

  return {
    prefersReducedMotion: browserPrefersReducedMotion,
    startViewTransition,
  };
};

export const applyThemeWithTransition = (
  nextTheme: ThemeValue,
  setTheme: (theme: ThemeValue) => void,
  env: ThemeTransitionEnvironment = getBrowserThemeTransitionEnvironment()
): void => {
  if (env.prefersReducedMotion() || !env.startViewTransition) {
    setTheme(nextTheme);

    return;
  }

  env.startViewTransition(() => {
    setTheme(nextTheme);
  });
};
