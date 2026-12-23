import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  formatTriggerCommandXml,
  runShellCommand,
  truncateOutputTail,
} from "./command-runner.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import { createSecretRedactor } from "./redaction.ts";

const TOKEN_AUTH: ResolvedGitHubAuth = {
  kind: "token",
  token: "ghp_command_runner_secret_token_123",
  source: "hopper-env",
};

const GH_CLI_AUTH: ResolvedGitHubAuth = {
  kind: "gh-cli",
};

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

const waitForFile = async (
  filePath: string,
  timeoutMs: number
): Promise<string> => {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- Polling for child PID file creation in subprocess test.
      const rawContent = await readFile(filePath, "utf-8");
      const content = rawContent.trim();

      if (content.length > 0) {
        return content;
      }
    } catch {
      // File not yet created by child process.
    }

    // oxlint-disable-next-line no-await-in-loop -- Short polling interval in subprocess test.
    await Bun.sleep(25);
  }

  throw new Error(`Timed out waiting for file ${filePath}.`);
};

describe("runShellCommand", () => {
  it("executes a command via /bin/sh -c in cwd with buildGitHubChildEnv and returns succeeded on exit 0", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "hopper-cmd-test-"));
    const canonicalTempDir = await realpath(tempDir);

    try {
      const result = await runShellCommand({
        command: 'pwd && printf "token=%s" "$GH_TOKEN" && printf "err-out" >&2',
        cwd: canonicalTempDir,
        auth: TOKEN_AUTH,
        timeoutSeconds: 10,
      });

      expect(result.ok).toBe(true);
      expect(result.status).toBe("succeeded");

      if (result.ok) {
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain(canonicalTempDir);
        // Secret token from GH_TOKEN is redacted in captured stdout
        expect(result.stdout).toContain("token=[REDACTED]");
        expect(result.stdout).not.toContain(TOKEN_AUTH.token);
        expect(result.stderr).toBe("err-out");
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("treats non-zero exit codes as failed", async () => {
    const result = await runShellCommand({
      command: 'echo "failing-out" && echo "failing-err" >&2 && exit 7',
      cwd: process.cwd(),
      auth: GH_CLI_AUTH,
      timeoutSeconds: 10,
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe("failed");

    if (result.status === "failed") {
      expect(result.exitCode).toBe(7);
      expect(result.signal).toBeNull();
      expect(result.stdout).toContain("failing-out");
      expect(result.stderr).toContain("failing-err");
    }
  });

  it("treats signal termination as failed with signal metadata", async () => {
    const result = await runShellCommand({
      command: "kill -TERM $$",
      cwd: process.cwd(),
      auth: GH_CLI_AUTH,
      timeoutSeconds: 10,
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe("failed");

    if (result.status === "failed") {
      expect(result.exitCode).toBeNull();
      expect(result.signal).toBe("SIGTERM");
    }
  });

  it("terminates the entire process group with SIGTERM then SIGKILL on timeout", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "hopper-pgid-test-"));
    const childPidFile = path.join(tempDir, "grandchild.pid");

    try {
      // Spawn a shell that traps SIGTERM (ignoring it) and launches a background
      // grandchild that also ignores SIGTERM, verifying SIGKILL cleans up the whole PGID.
      const command = [
        'trap "" TERM;',
        `sh -c 'trap "" TERM; echo $$ > "${childPidFile}"; sleep 30' &`,
        "echo partial-before-timeout;",
        "wait",
      ].join(" ");

      const result = await runShellCommand({
        command,
        cwd: tempDir,
        auth: GH_CLI_AUTH,
        timeoutSeconds: 1,
        killGracePeriodMs: 150,
      });

      expect(result.ok).toBe(false);
      expect(result.status).toBe("timed_out");

      if (result.status === "timed_out") {
        expect(result.timeoutSeconds).toBe(1);
        expect(result.stdout).toContain("partial-before-timeout");
      }

      const grandchildPidText = await waitForFile(childPidFile, 500);
      const grandchildPid = Math.trunc(Number(grandchildPidText));

      expect(Number.isInteger(grandchildPid)).toBe(true);
      // Give the OS a brief moment to reap the SIGKILLed grandchild.
      await Bun.sleep(100);
      expect(isProcessAlive(grandchildPid)).toBe(false);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("still SIGKILLs a stdio-detached grandchild when /bin/sh exits immediately on SIGTERM", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "hopper-detached-pgid-"));
    const childPidFile = path.join(tempDir, "detached-grandchild.pid");

    try {
      // /bin/sh does NOT ignore SIGTERM, so it exits immediately on SIGTERM.
      // The grandchild redirects stdio to /dev/null and ignores SIGTERM.
      const command = `sh -c 'trap "" TERM; echo $$ > "${childPidFile}"; sleep 30' </dev/null >/dev/null 2>&1 & sleep 30`;

      const result = await runShellCommand({
        command,
        cwd: tempDir,
        auth: GH_CLI_AUTH,
        timeoutSeconds: 1,
        killGracePeriodMs: 150,
      });

      expect(result.ok).toBe(false);
      expect(result.status).toBe("timed_out");

      const grandchildPidText = await waitForFile(childPidFile, 500);
      const grandchildPid = Math.trunc(Number(grandchildPidText));

      expect(Number.isInteger(grandchildPid)).toBe(true);
      await Bun.sleep(100);
      expect(isProcessAlive(grandchildPid)).toBe(false);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("returns status error when process runner throws a spawn error", async () => {
    const result = await runShellCommand({
      command: "echo hi",
      cwd: process.cwd(),
      auth: TOKEN_AUTH,
      timeoutSeconds: 10,
      runProcess: async () => {
        await Promise.resolve();
        throw new Error(`spawn ENOENT with ${TOKEN_AUTH.token}`);
      },
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe("error");

    if (result.status === "error") {
      expect(result.errorMessage).toContain("spawn ENOENT");
      expect(result.errorMessage).toContain("[REDACTED]");
      expect(result.errorMessage).not.toContain(TOKEN_AUTH.token);
    }
  });

  it("redacts known tokens and GitHub token patterns in both stdout and stderr", async () => {
    const result = await runShellCommand({
      command: "echo test",
      cwd: process.cwd(),
      auth: {
        kind: "token",
        token: "custom_secret_value_999",
        source: "hopper-env",
      },
      timeoutSeconds: 10,
      runProcess: async () =>
        await Promise.resolve({
          status: "exited",
          exitCode: 1,
          stdout: "out custom_secret_value_999 and ghp_abc123XYZ",
          stderr: "err github_pat_11ABCDEF_secret and custom_secret_value_999",
        }),
    });

    expect(result.stdout).toBe("out [REDACTED] and [REDACTED]");
    expect(result.stderr).toBe("err [REDACTED] and [REDACTED]");
  });
});

describe("truncateOutputTail", () => {
  it("returns the original text unchanged when length is <= maxOutputChars", () => {
    expect(truncateOutputTail("hello", 5)).toBe("hello");
    expect(truncateOutputTail("hello", 10)).toBe("hello");
    expect(truncateOutputTail("", 10)).toBe("");
  });

  it("keeps the trailing maxOutputChars characters and prepends the exact truncation header", () => {
    const result = truncateOutputTail("abcdefghij", 4);

    expect(result).toBe("[... truncated 6 chars ...]\nghij");
  });
});

describe("formatTriggerCommandXml", () => {
  it("formats failed exit-code result with independent per-stream tail truncation", () => {
    const xml = formatTriggerCommandXml(
      {
        ok: false,
        status: "failed",
        command: "bun run test",
        exitCode: 1,
        signal: null,
        stdout: "0123456789",
        stderr: "ABCDE",
      },
      5
    );

    expect(xml).toBe(
      [
        '<hopper-trigger-command status="failed" exit-code="1">',
        "<command>bun run test</command>",
        "<stdout>",
        "[... truncated 5 chars ...]",
        "56789",
        "</stdout>",
        "<stderr>",
        "ABCDE",
        "</stderr>",
        "</hopper-trigger-command>",
      ].join("\n")
    );
  });

  it("formats signaled, timed_out, error, and succeeded results with appropriate metadata", () => {
    const signaledXml = formatTriggerCommandXml(
      {
        ok: false,
        status: "failed",
        command: "kill -9 $$",
        exitCode: null,
        signal: "SIGKILL",
        stdout: "",
        stderr: "",
      },
      100
    );

    expect(signaledXml).toContain(
      '<hopper-trigger-command status="failed" signal="SIGKILL">'
    );
    expect(signaledXml).toContain("<stdout />");
    expect(signaledXml).toContain("<stderr />");

    const timedOutXml = formatTriggerCommandXml(
      {
        ok: false,
        status: "timed_out",
        command: "sleep 60",
        timeoutSeconds: 30,
        stdout: "partial",
        stderr: "",
      },
      100
    );

    expect(timedOutXml).toContain(
      '<hopper-trigger-command status="timed_out" timeout-seconds="30">'
    );
    expect(timedOutXml).toContain("<stdout>\npartial\n</stdout>");

    const errorXml = formatTriggerCommandXml(
      {
        ok: false,
        status: "error",
        command: "bad",
        errorMessage: "spawn /bin/sh ENOENT",
        stdout: "",
        stderr: "",
      },
      100
    );

    expect(errorXml).toContain('<hopper-trigger-command status="error">');
    expect(errorXml).toContain("<error>spawn /bin/sh ENOENT</error>");

    const succeededXml = formatTriggerCommandXml(
      {
        ok: true,
        status: "succeeded",
        command: "echo ok",
        exitCode: 0,
        stdout: "ok",
        stderr: "",
      },
      100
    );

    expect(succeededXml).toContain(
      '<hopper-trigger-command status="succeeded" exit-code="0">'
    );
  });
});

describe("runShellCommand cancellation", () => {
  it("terminates detached process group with SIGTERM -> grace -> SIGKILL and returns drained redacted stdout/stderr as interrupted", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "hopper-cancel-test-"));
    const readyFile = path.join(tempDir, "ready.pid");

    try {
      const controller = new AbortController();

      const commandPromise = runShellCommand({
        command: [
          'trap "" TERM',
          "sh -c 'trap \"\" TERM; sleep 60' &",
          "child_pid=$!",
          `printf "%s" "$child_pid" > "${readyFile}"`,
          'printf "out-secret=%s\\n" "$GH_TOKEN"',
          'printf "err-secret=%s\\n" "$GH_TOKEN" >&2',
          "sleep 60",
        ].join("\n"),
        cwd: tempDir,
        auth: TOKEN_AUTH,
        timeoutSeconds: 30,
        cancelGracePeriodMs: 120,
        signal: controller.signal,
      });

      const childPidText = await waitForFile(readyFile, 5000);
      const childPid = Number(childPidText);

      expect(Number.isInteger(childPid)).toBe(true);
      expect(isProcessAlive(childPid)).toBe(true);

      controller.abort();

      const result = await commandPromise;

      expect(result.ok).toBe(false);
      expect(result.status).toBe("interrupted");
      expect(result.stdout).toContain("out-secret=[REDACTED]");
      expect(result.stdout).not.toContain(TOKEN_AUTH.token);
      expect(result.stderr).toContain("err-secret=[REDACTED]");
      expect(result.stderr).not.toContain(TOKEN_AUTH.token);

      await Bun.sleep(50);
      expect(isProcessAlive(childPid)).toBe(false);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("escalates immediately to SIGKILL when forceKillSignal aborts during cancel grace period", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "hopper-force-test-"));
    const readyFile = path.join(tempDir, "ready.pid");

    try {
      const controller = new AbortController();
      const forceController = new AbortController();

      const commandPromise = runShellCommand({
        command: [
          'trap "" TERM',
          "sh -c 'trap \"\" TERM; sleep 60' &",
          "child_pid=$!",
          `printf "%s" "$child_pid" > "${readyFile}"`,
          "sleep 60",
        ].join("\n"),
        cwd: tempDir,
        auth: GH_CLI_AUTH,
        timeoutSeconds: 30,
        cancelGracePeriodMs: 10_000,
        signal: controller.signal,
        forceKillSignal: forceController.signal,
      });

      const childPid = Number(await waitForFile(readyFile, 5000));
      expect(isProcessAlive(childPid)).toBe(true);

      const startedAt = Date.now();
      controller.abort();
      await Bun.sleep(50);
      forceController.abort();

      const result = await commandPromise;
      const elapsedMs = Date.now() - startedAt;

      expect(result.ok).toBe(false);
      expect(result.status).toBe("interrupted");
      expect(elapsedMs).toBeLessThan(3000);

      await Bun.sleep(50);
      expect(isProcessAlive(childPid)).toBe(false);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("gives cancellation precedence over command timeout when signal aborts before timeoutTimer fires", async () => {
    const tempDir = await mkdtemp(
      path.join(tmpdir(), "hopper-precedence-test-")
    );

    const readyFile = path.join(tempDir, "ready");

    try {
      const controller = new AbortController();

      const commandPromise = runShellCommand({
        command: [
          'trap "" TERM',
          `printf "ready" > "${readyFile}"`,
          "sleep 60",
        ].join("\n"),
        cwd: tempDir,
        auth: GH_CLI_AUTH,
        timeoutSeconds: 0.3,
        killGracePeriodMs: 100,
        cancelGracePeriodMs: 500,
        signal: controller.signal,
      });

      await waitForFile(readyFile, 5000);
      // Abort before the 300ms timeoutTimer fires; grace period (500ms) extends past timeoutSeconds!
      controller.abort();

      const result = await commandPromise;

      expect(result.ok).toBe(false);
      expect(result.status).toBe("interrupted");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("runShellCommand SecretRedactor propagation", () => {
  it("executes raw command in /bin/sh -c while redacting result.command, stdout, stderr, and errorMessage", async () => {
    const customSecret = "super_custom_provider_secret_999";
    const redactor = createSecretRedactor({ literals: [customSecret] });
    const expectedLen = customSecret.length;

    const result = await runShellCommand({
      command: `printf "len=%s val=%s" "${expectedLen}" "${customSecret}" && printf "err=%s" "${customSecret}" >&2`,
      cwd: process.cwd(),
      auth: GH_CLI_AUTH,
      timeoutSeconds: 10,
      redactor,
    });

    expect(result.ok).toBe(true);
    expect(result.command).not.toContain(customSecret);
    expect(result.command).toContain("[REDACTED]");
    // Raw secret was passed to /bin/sh -c, so stdout captured it and then redacted it
    expect(result.stdout).toBe(`len=${expectedLen} val=[REDACTED]`);
    expect(result.stderr).toBe("err=[REDACTED]");

    const errorResult = await runShellCommand({
      command: `echo "${customSecret}"`,
      cwd: process.cwd(),
      auth: GH_CLI_AUTH,
      timeoutSeconds: 10,
      redactor,
      runProcess: async () =>
        await Promise.reject(new Error(`spawn failed for ${customSecret}`)),
    });

    expect(errorResult.status).toBe("error");

    if (errorResult.status === "error") {
      expect(errorResult.command).toBe('echo "[REDACTED]"');
      expect(errorResult.errorMessage).toBe("spawn failed for [REDACTED]");
    }
  });
});
