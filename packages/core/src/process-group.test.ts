import { describe, expect, it } from "bun:test";

import { runAbortableProcess, runDetachedProcess } from "./process-group.ts";

describe("runAbortableProcess", () => {
  it("runs a short-lived process with stdin and captures stdout, stderr, and exitCode", async () => {
    const result = await runAbortableProcess({
      args: [
        process.execPath,
        "-e",
        'const text = await new Response(Bun.stdin.stream()).text(); console.log("out:" + text.trim()); console.error("err:ok");',
      ],
      env: process.env,
      stdin: "hello-world",
      timeoutMs: 5000,
    });

    expect(result).toEqual({
      status: "completed",
      exitCode: 0,
      stdout: "out:hello-world\n",
      stderr: "err:ok\n",
    });
  });

  it("returns interrupted immediately when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    const result = await runAbortableProcess({
      args: [process.execPath, "-e", "await Bun.sleep(5000);"],
      env: process.env,
      timeoutMs: 5000,
      signal: controller.signal,
    });

    expect(result).toEqual({ status: "interrupted" });
  });

  it("kills the subprocess and returns interrupted when signal aborts mid-execution", async () => {
    const controller = new AbortController();

    const timer = setTimeout(() => {
      controller.abort();
    }, 50);

    try {
      const startedAt = Date.now();

      const result = await runAbortableProcess({
        args: [process.execPath, "-e", "await Bun.sleep(10000);"],
        env: process.env,
        timeoutMs: 10_000,
        signal: controller.signal,
      });

      const elapsedMs = Date.now() - startedAt;

      expect(result).toEqual({ status: "interrupted" });
      expect(elapsedMs).toBeLessThan(3000);
    } finally {
      clearTimeout(timer);
    }
  });

  it("returns timed_out distinct from interrupted when timeoutMs expires without signal abort", async () => {
    const controller = new AbortController();

    const result = await runAbortableProcess({
      args: [process.execPath, "-e", "await Bun.sleep(10000);"],
      env: process.env,
      timeoutMs: 60,
      signal: controller.signal,
    });

    expect(controller.signal.aborted).toBe(false);
    expect(result).toEqual({ status: "timed_out", timeoutMs: 60 });
  });
});

describe("runDetachedProcess", () => {
  it("settles promptly after SIGTERM once the process group exits instead of waiting the full cancel grace period", async () => {
    const controller = new AbortController();

    const timer = setTimeout(() => {
      controller.abort();
    }, 50);

    try {
      const startedAt = Date.now();

      const result = await runDetachedProcess({
        command: "/bin/sh",
        args: ["-c", "sleep 10"],
        cwd: process.cwd(),
        env: process.env,
        timeoutMs: 10_000,
        cancelGracePeriodMs: 5000,
        signal: controller.signal,
      });

      const elapsedMs = Date.now() - startedAt;

      expect(result.status).toBe("interrupted");
      expect(elapsedMs).toBeLessThan(2000);
    } finally {
      clearTimeout(timer);
    }
  });
});
