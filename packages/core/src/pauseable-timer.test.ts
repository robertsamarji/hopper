import { describe, expect, it } from "bun:test";

import { createPauseableTimer } from "./pauseable-timer.ts";
import type { PauseableTimerClock } from "./pauseable-timer.ts";

interface ScheduledTask {
  id: number;
  runAt: number;
  callback: () => void;
  cancelled: boolean;
}

interface FakeClock extends PauseableTimerClock {
  advanceBy: (ms: number) => void;
  activeTimerCount: () => number;
}

const createFakeClock = (initialNow = 1000): FakeClock => {
  let currentNow = initialNow;
  let nextId = 1;
  const tasks = new Map<number, ScheduledTask>();

  return {
    now: () => currentNow,
    scheduleTimeout: (callback, delayMs) => {
      const id = nextId;
      nextId += 1;
      tasks.set(id, {
        id,
        runAt: currentNow + Math.max(0, delayMs),
        callback,
        cancelled: false,
      });

      return () => {
        const task = tasks.get(id);

        if (task !== undefined) {
          task.cancelled = true;
          tasks.delete(id);
        }
      };
    },
    advanceBy: (ms: number) => {
      const targetNow = currentNow + ms;

      while (true) {
        let nextTask: ScheduledTask | null = null;

        for (const task of tasks.values()) {
          if (task.cancelled || task.runAt > targetNow) {
            continue;
          }

          if (
            nextTask === null ||
            task.runAt < nextTask.runAt ||
            (task.runAt === nextTask.runAt && task.id < nextTask.id)
          ) {
            nextTask = task;
          }
        }

        if (nextTask === null) {
          break;
        }

        tasks.delete(nextTask.id);
        currentNow = nextTask.runAt;
        nextTask.callback();
      }

      currentNow = targetNow;
    },
    activeTimerCount: () => tasks.size,
  };
};

describe("createPauseableTimer", () => {
  it("fires onTimeout after active execution reaches timeoutMs", () => {
    const clock = createFakeClock();
    let timeoutCount = 0;

    const timer = createPauseableTimer({
      timeoutMs: 5000,
      clock,
      onTimeout: () => {
        timeoutCount += 1;
      },
    });

    timer.start();
    clock.advanceBy(4999);
    expect(timeoutCount).toBe(0);
    expect(timer.getRemainingMs()).toBe(1);
    expect(timer.isExpired()).toBe(false);

    clock.advanceBy(1);
    expect(timeoutCount).toBe(1);
    expect(timer.isExpired()).toBe(true);
    expect(timer.getRemainingMs()).toBe(0);

    const elapsed = timer.stop();
    expect(elapsed).toEqual({ activeMs: 5000, pausedMs: 0 });
    expect(clock.activeTimerCount()).toBe(0);
  });

  it("pauses countdown during human wait, resumes with remaining budget, and expires only when active time runs out", () => {
    const clock = createFakeClock();
    let timeoutCount = 0;

    const timer = createPauseableTimer({
      timeoutMs: 10_000,
      clock,
      onTimeout: () => {
        timeoutCount += 1;
      },
    });

    timer.start();
    clock.advanceBy(3000);
    expect(timer.getRemainingMs()).toBe(7000);

    // Human waits 60 seconds (far longer than timeoutMs) — must NOT expire.
    timer.pause();
    expect(clock.activeTimerCount()).toBe(0);
    clock.advanceBy(60_000);
    expect(timeoutCount).toBe(0);
    expect(timer.getRemainingMs()).toBe(7000);
    expect(timer.isExpired()).toBe(false);

    // Resume active execution for 4s, then pause again for 25s.
    timer.start();
    clock.advanceBy(4000);
    expect(timeoutCount).toBe(0);
    expect(timer.getRemainingMs()).toBe(3000);

    timer.pause();
    clock.advanceBy(25_000);
    expect(timeoutCount).toBe(0);
    expect(timer.getRemainingMs()).toBe(3000);

    // Final resume: expires after remaining 3000ms of active time.
    timer.start();
    clock.advanceBy(2999);
    expect(timeoutCount).toBe(0);
    clock.advanceBy(1);
    expect(timeoutCount).toBe(1);
    expect(timer.isExpired()).toBe(true);

    const elapsed = timer.stop();
    expect(elapsed).toEqual({ activeMs: 10_000, pausedMs: 85_000 });
  });

  it("stops cleanly before timeout and never fires onTimeout afterward", () => {
    const clock = createFakeClock();
    let timeoutCount = 0;

    const timer = createPauseableTimer({
      timeoutMs: 5000,
      clock,
      onTimeout: () => {
        timeoutCount += 1;
      },
    });

    timer.start();
    clock.advanceBy(1200);
    timer.pause();
    clock.advanceBy(3800);
    timer.start();
    clock.advanceBy(800);

    const elapsed = timer.stop();
    expect(elapsed).toEqual({ activeMs: 2000, pausedMs: 3800 });
    expect(clock.activeTimerCount()).toBe(0);

    // Advancing well past original timeout after stop must not trigger callback.
    clock.advanceBy(20_000);
    expect(timeoutCount).toBe(0);
    expect(timer.isExpired()).toBe(false);
    // Repeated stop returns stable finalized values.
    expect(timer.stop()).toEqual({ activeMs: 2000, pausedMs: 3800 });
  });

  it("fires immediately on start when timeoutMs is zero or negative", () => {
    const clock = createFakeClock();
    let timeoutCount = 0;

    const timer = createPauseableTimer({
      timeoutMs: 0,
      clock,
      onTimeout: () => {
        timeoutCount += 1;
      },
    });

    timer.start();
    expect(timeoutCount).toBe(1);
    expect(timer.isExpired()).toBe(true);
    expect(timer.getRemainingMs()).toBe(0);

    // Subsequent start calls do not double-fire.
    timer.start();
    expect(timeoutCount).toBe(1);
  });

  it("ignores redundant start and pause calls cleanly", () => {
    const clock = createFakeClock();
    let timeoutCount = 0;

    const timer = createPauseableTimer({
      timeoutMs: 4000,
      clock,
      onTimeout: () => {
        timeoutCount += 1;
      },
    });

    // Pausing before start is a no-op.
    timer.pause();
    clock.advanceBy(5000);
    expect(timer.getElapsed()).toEqual({ activeMs: 0, pausedMs: 0 });

    timer.start();
    clock.advanceBy(1000);
    // Duplicate start is a no-op.
    timer.start();
    clock.advanceBy(1000);
    expect(timer.getRemainingMs()).toBe(2000);

    timer.pause();
    clock.advanceBy(1500);
    // Duplicate pause is a no-op.
    timer.pause();
    clock.advanceBy(500);
    expect(timer.getElapsed()).toEqual({ activeMs: 2000, pausedMs: 2000 });
    expect(timeoutCount).toBe(0);
  });
});
