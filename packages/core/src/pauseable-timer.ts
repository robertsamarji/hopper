export interface PauseableTimerClock {
  now: () => number;
  scheduleTimeout: (callback: () => void, delayMs: number) => () => void;
}

export interface CreatePauseableTimerOptions {
  timeoutMs: number;
  onTimeout: () => void;
  clock?: PauseableTimerClock;
}

export interface PauseableTimerElapsed {
  activeMs: number;
  pausedMs: number;
}

export interface PauseableTimer {
  start: () => void;
  pause: () => void;
  stop: () => PauseableTimerElapsed;
  getRemainingMs: () => number;
  getElapsed: () => PauseableTimerElapsed;
  isExpired: () => boolean;
}

const DEFAULT_PAUSEABLE_TIMER_CLOCK: PauseableTimerClock = {
  now: () => Date.now(),
  scheduleTimeout: (callback, delayMs) => {
    const handle = globalThis.setTimeout(callback, delayMs);

    return () => {
      globalThis.clearTimeout(handle);
    };
  },
};

export const createPauseableTimer = (
  options: CreatePauseableTimerOptions
): PauseableTimer => {
  const clock = options.clock ?? DEFAULT_PAUSEABLE_TIMER_CLOCK;
  let remainingMs = Math.max(0, options.timeoutMs);
  let activeStartedAt: number | null = null;
  let pausedStartedAt: number | null = null;
  let totalActiveMs = 0;
  let totalPausedMs = 0;
  let cancelScheduledTimer: (() => void) | null = null;
  let expired = false;
  let stopped = false;

  const clearScheduledTimer = (): void => {
    if (cancelScheduledTimer !== null) {
      cancelScheduledTimer();
      cancelScheduledTimer = null;
    }
  };

  const start = (): void => {
    if (stopped || expired || activeStartedAt !== null) {
      return;
    }

    const now = clock.now();

    if (pausedStartedAt !== null) {
      totalPausedMs += Math.max(0, now - pausedStartedAt);
      pausedStartedAt = null;
    }

    if (remainingMs <= 0) {
      expired = true;
      options.onTimeout();

      return;
    }

    activeStartedAt = now;
    cancelScheduledTimer = clock.scheduleTimeout(() => {
      cancelScheduledTimer = null;

      if (stopped || expired) {
        return;
      }

      const firedAt = clock.now();

      if (activeStartedAt !== null) {
        totalActiveMs += Math.max(0, firedAt - activeStartedAt);
        activeStartedAt = null;
      }

      remainingMs = 0;
      expired = true;
      options.onTimeout();
    }, remainingMs);
  };

  const pause = (): void => {
    if (stopped || expired || activeStartedAt === null) {
      return;
    }

    const now = clock.now();
    const elapsed = Math.max(0, now - activeStartedAt);
    totalActiveMs += elapsed;
    remainingMs = Math.max(0, remainingMs - elapsed);
    activeStartedAt = null;
    pausedStartedAt = now;
    clearScheduledTimer();
  };

  const stop = (): PauseableTimerElapsed => {
    if (stopped) {
      return {
        activeMs: Math.round(totalActiveMs),
        pausedMs: Math.round(totalPausedMs),
      };
    }

    stopped = true;
    clearScheduledTimer();
    const now = clock.now();

    if (activeStartedAt !== null) {
      const elapsed = Math.max(0, now - activeStartedAt);
      totalActiveMs += elapsed;
      remainingMs = Math.max(0, remainingMs - elapsed);
      activeStartedAt = null;
    }

    if (pausedStartedAt !== null) {
      totalPausedMs += Math.max(0, now - pausedStartedAt);
      pausedStartedAt = null;
    }

    return {
      activeMs: Math.round(totalActiveMs),
      pausedMs: Math.round(totalPausedMs),
    };
  };

  const getRemainingMs = (): number => {
    if (expired || remainingMs <= 0) {
      return 0;
    }

    if (activeStartedAt === null) {
      return remainingMs;
    }

    return Math.max(
      0,
      remainingMs - Math.max(0, clock.now() - activeStartedAt)
    );
  };

  const getElapsed = (): PauseableTimerElapsed => {
    const now = clock.now();

    const liveActive =
      activeStartedAt === null ? 0 : Math.max(0, now - activeStartedAt);

    const livePaused =
      pausedStartedAt === null ? 0 : Math.max(0, now - pausedStartedAt);

    return {
      activeMs: Math.round(totalActiveMs + liveActive),
      pausedMs: Math.round(totalPausedMs + livePaused),
    };
  };

  return {
    start,
    pause,
    stop,
    getRemainingMs,
    getElapsed,
    isExpired: () => expired,
  };
};
