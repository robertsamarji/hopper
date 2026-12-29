import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  executeUninstall,
  parseUninstallMode,
  runUninstall,
} from "./uninstall.ts";
import type { UninstallPrompt } from "./uninstall.ts";

const tempDirs: string[] = [];

const createTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hopper-uninstall-test-"));
  tempDirs.push(dir);

  return dir;
};

afterEach(async () => {
  const dirs = tempDirs.splice(0);
  await Promise.all(
    dirs.map(async (dir) => {
      await chmod(dir, 0o755).catch(() => {
        // Ignore if already removed or inaccessible.
      });
      await rm(dir, { recursive: true, force: true });
    })
  );
});

interface MockPromptCall {
  message: string;
  default?: boolean;
}

interface MockPromptHarness {
  prompt: UninstallPrompt;
  calls: MockPromptCall[];
}

const createMockPrompt = (answers: (boolean | Error)[]): MockPromptHarness => {
  const calls: MockPromptCall[] = [];
  let idx = 0;

  const prompt: UninstallPrompt = {
    confirm: async (message, options) => {
      calls.push({ message, default: options?.default });
      const next = answers[idx];
      idx += 1;

      if (next instanceof Error) {
        throw next;
      }

      return await Promise.resolve(next ?? false);
    },
  };

  return { prompt, calls };
};

describe("parseUninstallMode", () => {
  it("parses flags into strict UninstallMode discriminated union", () => {
    expect(parseUninstallMode({})).toEqual({
      kind: "interactive",
      purge: false,
    });
    expect(parseUninstallMode({ purge: true })).toEqual({
      kind: "interactive",
      purge: true,
    });
    expect(parseUninstallMode({ yes: true })).toEqual({
      kind: "yes",
      purge: false,
    });
    expect(parseUninstallMode({ yes: true, purge: true })).toEqual({
      kind: "yes",
      purge: true,
    });
  });
});

describe("executeUninstall", () => {
  it("refuses cleanly on non-standalone dev installs with bun unlink instructions", async () => {
    const stderrLines: string[] = [];

    const result = await executeUninstall(
      { yes: true },
      {
        isStandalone: false,
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    expect(result.exitCode).toBe(1);
    expect(stderrLines.join("\n")).toContain("bun unlink --cwd=packages/cli");
  });

  it("fails fast with exit 1 in non-TTY when -y/--yes is not passed", async () => {
    const dir = await createTempDir();
    const binaryPath = path.join(dir, "hopper");
    await writeFile(binaryPath, "bin", "utf-8");

    const stderrLines: string[] = [];

    const result = await executeUninstall(
      {},
      {
        isStandalone: true,
        stdinIsTTY: false,
        execPath: binaryPath,
        env: {
          XDG_CACHE_HOME: path.join(dir, "cache"),
          XDG_DATA_HOME: path.join(dir, "data"),
          XDG_STATE_HOME: path.join(dir, "state"),
        },
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    expect(result.exitCode).toBe(1);
    expect(stderrLines.join("\n")).toContain("--yes");
    expect(existsSync(binaryPath)).toBe(true);
  });

  it("prints exact paths, confirms with default-No, asks second prompt for Credentials Store, and leaves unrelated files untouched", async () => {
    const dir = await createTempDir();
    const binDir = path.join(dir, "bin");
    const linkDir = path.join(dir, "links");
    const cacheRoot = path.join(dir, "cache");
    const dataRoot = path.join(dir, "data");
    const projectEnvPath = path.join(dir, ".env");

    await mkdir(binDir, { recursive: true });
    await mkdir(linkDir, { recursive: true });
    await mkdir(path.join(cacheRoot, "hopper"), { recursive: true });
    await mkdir(path.join(dataRoot, "hopper"), { recursive: true });

    const realBinaryPath = path.join(binDir, "hopper-bin");
    const symlinkPath = path.join(linkDir, "hopper");
    await writeFile(realBinaryPath, "binary", "utf-8");
    await symlink(realBinaryPath, symlinkPath);
    await writeFile(
      path.join(cacheRoot, "hopper", "update-check.json"),
      "{}",
      "utf-8"
    );
    await writeFile(
      path.join(dataRoot, "hopper", "credentials.json"),
      "{}",
      "utf-8"
    );
    await writeFile(projectEnvPath, "HOPPER_GH_TOKEN=secret\n", "utf-8");

    const stdoutLines: string[] = [];
    const { prompt, calls } = createMockPrompt([true, false]);

    const result = await executeUninstall(
      {},
      {
        isStandalone: true,
        stdinIsTTY: true,
        execPath: symlinkPath,
        env: {
          XDG_CACHE_HOME: cacheRoot,
          XDG_DATA_HOME: dataRoot,
          XDG_STATE_HOME: path.join(dir, "state"),
        },
        prompt,
        stdout: (line) => {
          stdoutLines.push(line);
        },
        stderr: () => {
          // Silent
        },
      }
    );

    expect(result.exitCode).toBe(0);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.default).toBe(false);
    expect(calls[1]?.default).toBe(false);

    const output = stdoutLines.join("\n");
    expect(output).toContain(realBinaryPath);
    expect(output).toContain(symlinkPath);
    expect(output).toContain(path.join(cacheRoot, "hopper"));

    expect(existsSync(realBinaryPath)).toBe(false);
    expect(existsSync(symlinkPath)).toBe(false);
    expect(existsSync(path.join(cacheRoot, "hopper"))).toBe(false);
    expect(existsSync(path.join(dataRoot, "hopper"))).toBe(true);
    expect(existsSync(projectEnvPath)).toBe(true);
  });

  it("removes Credentials Store without second prompt when --purge is passed", async () => {
    const dir = await createTempDir();
    const binaryPath = path.join(dir, "hopper");
    const cacheRoot = path.join(dir, "cache");
    const dataRoot = path.join(dir, "data");

    await writeFile(binaryPath, "bin", "utf-8");
    await mkdir(path.join(cacheRoot, "hopper"), { recursive: true });
    await mkdir(path.join(dataRoot, "hopper"), { recursive: true });

    const { prompt, calls } = createMockPrompt([true]);

    const result = await executeUninstall(
      { purge: true },
      {
        isStandalone: true,
        stdinIsTTY: true,
        execPath: binaryPath,
        env: {
          XDG_CACHE_HOME: cacheRoot,
          XDG_DATA_HOME: dataRoot,
          XDG_STATE_HOME: path.join(dir, "state"),
        },
        prompt,
        stdout: () => {
          // Silent
        },
        stderr: () => {
          // Silent
        },
      }
    );

    expect(result.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(existsSync(binaryPath)).toBe(false);
    expect(existsSync(path.join(cacheRoot, "hopper"))).toBe(false);
    expect(existsSync(path.join(dataRoot, "hopper"))).toBe(false);
  });

  it("skips prompts with -y/--yes and respects --purge in non-TTY", async () => {
    const dir = await createTempDir();
    const binaryPath = path.join(dir, "hopper");
    const cacheRoot = path.join(dir, "cache");
    const dataRoot = path.join(dir, "data");

    await writeFile(binaryPath, "bin", "utf-8");
    await mkdir(path.join(cacheRoot, "hopper"), { recursive: true });
    await mkdir(path.join(dataRoot, "hopper"), { recursive: true });

    const result = await executeUninstall(
      { yes: true, purge: true },
      {
        isStandalone: true,
        stdinIsTTY: false,
        execPath: binaryPath,
        env: {
          XDG_CACHE_HOME: cacheRoot,
          XDG_DATA_HOME: dataRoot,
          XDG_STATE_HOME: path.join(dir, "state"),
        },
        stdout: () => {
          // Silent
        },
        stderr: () => {
          // Silent
        },
      }
    );

    expect(result.exitCode).toBe(0);
    expect(existsSync(binaryPath)).toBe(false);
    expect(existsSync(path.join(cacheRoot, "hopper"))).toBe(false);
    expect(existsSync(path.join(dataRoot, "hopper"))).toBe(false);
  });

  it("exits 130 on Ctrl+C / PromptCancelledError without deleting anything", async () => {
    const dir = await createTempDir();
    const binaryPath = path.join(dir, "hopper");
    const cacheRoot = path.join(dir, "cache");
    const dataRoot = path.join(dir, "data");

    await writeFile(binaryPath, "bin", "utf-8");
    await mkdir(path.join(cacheRoot, "hopper"), { recursive: true });
    await mkdir(path.join(dataRoot, "hopper"), { recursive: true });

    const cancelledError = new Error("User cancelled");
    cancelledError.name = "PromptCancelledError";
    const { prompt } = createMockPrompt([cancelledError]);

    const result = await executeUninstall(
      {},
      {
        isStandalone: true,
        stdinIsTTY: true,
        execPath: binaryPath,
        env: {
          XDG_CACHE_HOME: cacheRoot,
          XDG_DATA_HOME: dataRoot,
          XDG_STATE_HOME: path.join(dir, "state"),
        },
        prompt,
        stdout: () => {
          // Silent
        },
        stderr: () => {
          // Silent
        },
      }
    );

    expect(result.exitCode).toBe(130);
    expect(existsSync(binaryPath)).toBe(true);
    expect(existsSync(path.join(cacheRoot, "hopper"))).toBe(true);
    expect(existsSync(path.join(dataRoot, "hopper"))).toBe(true);
  });

  it("fails cleanly on EACCES without invoking sudo", async () => {
    const dir = await createTempDir();
    const lockedDir = path.join(dir, "locked");
    await mkdir(lockedDir, { recursive: true });
    const binaryPath = path.join(lockedDir, "hopper");
    await writeFile(binaryPath, "bin", "utf-8");
    await chmod(lockedDir, 0o555);

    const stderrLines: string[] = [];

    const result = await executeUninstall(
      { yes: true },
      {
        isStandalone: true,
        stdinIsTTY: false,
        execPath: binaryPath,
        env: {
          XDG_CACHE_HOME: path.join(dir, "cache"),
          XDG_DATA_HOME: path.join(dir, "data"),
          XDG_STATE_HOME: path.join(dir, "state"),
        },
        stdout: () => {
          // Silent
        },
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    await chmod(lockedDir, 0o755);

    expect(result.exitCode).toBe(1);
    expect(stderrLines.join("\n").toLowerCase()).toContain("permission");
  });

  it("exits 0 and deletes nothing when user declines confirmation", async () => {
    const dir = await createTempDir();
    const binaryPath = path.join(dir, "hopper");
    const cacheRoot = path.join(dir, "cache");
    const dataRoot = path.join(dir, "data");

    await writeFile(binaryPath, "bin", "utf-8");
    await mkdir(path.join(cacheRoot, "hopper"), { recursive: true });
    await mkdir(path.join(dataRoot, "hopper"), { recursive: true });

    const { prompt, calls } = createMockPrompt([false]);

    const result = await executeUninstall(
      {},
      {
        isStandalone: true,
        stdinIsTTY: true,
        execPath: binaryPath,
        env: {
          XDG_CACHE_HOME: cacheRoot,
          XDG_DATA_HOME: dataRoot,
          XDG_STATE_HOME: path.join(dir, "state"),
        },
        prompt,
        stdout: () => {
          // Silent
        },
        stderr: () => {
          // Silent
        },
      }
    );

    expect(result.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(existsSync(binaryPath)).toBe(true);
    expect(existsSync(path.join(cacheRoot, "hopper"))).toBe(true);
    expect(existsSync(path.join(dataRoot, "hopper"))).toBe(true);
  });

  it("keeps Credentials Store when -y is passed without --purge", async () => {
    const dir = await createTempDir();
    const binaryPath = path.join(dir, "hopper");
    const cacheRoot = path.join(dir, "cache");
    const dataRoot = path.join(dir, "data");

    await writeFile(binaryPath, "bin", "utf-8");
    await mkdir(path.join(cacheRoot, "hopper"), { recursive: true });
    await mkdir(path.join(dataRoot, "hopper"), { recursive: true });

    const result = await executeUninstall(
      { yes: true },
      {
        isStandalone: true,
        stdinIsTTY: false,
        execPath: binaryPath,
        env: {
          XDG_CACHE_HOME: cacheRoot,
          XDG_DATA_HOME: dataRoot,
          XDG_STATE_HOME: path.join(dir, "state"),
        },
        stdout: () => {
          // Silent
        },
        stderr: () => {
          // Silent
        },
      }
    );

    expect(result.exitCode).toBe(0);
    expect(existsSync(binaryPath)).toBe(false);
    expect(existsSync(path.join(cacheRoot, "hopper"))).toBe(false);
    expect(existsSync(path.join(dataRoot, "hopper"))).toBe(true);
  });

  it("removes invoking symlink detected via argv0 when execPath is already canonicalized", async () => {
    const dir = await createTempDir();
    const binDir = path.join(dir, "bin");
    const linkDir = path.join(dir, "links");
    const cacheRoot = path.join(dir, "cache");
    const dataRoot = path.join(dir, "data");

    await mkdir(binDir, { recursive: true });
    await mkdir(linkDir, { recursive: true });

    const realBinaryPath = path.join(binDir, "hopper-real");
    const symlinkPath = path.join(linkDir, "hopper");
    await writeFile(realBinaryPath, "bin", "utf-8");
    await symlink(realBinaryPath, symlinkPath);

    const result = await executeUninstall(
      { yes: true },
      {
        isStandalone: true,
        stdinIsTTY: false,
        execPath: realBinaryPath,
        argv0: symlinkPath,
        env: {
          XDG_CACHE_HOME: cacheRoot,
          XDG_DATA_HOME: dataRoot,
          XDG_STATE_HOME: path.join(dir, "state"),
        },
        stdout: () => {
          // Silent
        },
        stderr: () => {
          // Silent
        },
      }
    );

    expect(result.exitCode).toBe(0);
    expect(existsSync(realBinaryPath)).toBe(false);
    expect(existsSync(symlinkPath)).toBe(false);
  });

  it("prompts separately for Credentials Store and Run Store in interactive mode and reports kept stores", async () => {
    const dir = await createTempDir();
    const binaryPath = path.join(dir, "hopper");
    const cacheRoot = path.join(dir, "cache");
    const dataRoot = path.join(dir, "data");
    const stateRoot = path.join(dir, "state");

    await writeFile(binaryPath, "bin", "utf-8");
    await mkdir(path.join(cacheRoot, "hopper"), { recursive: true });
    await mkdir(path.join(dataRoot, "hopper"), { recursive: true });
    await mkdir(path.join(stateRoot, "hopper"), { recursive: true });

    const stdoutLines: string[] = [];
    const { prompt, calls } = createMockPrompt([true, false, true]);

    const result = await executeUninstall(
      {},
      {
        isStandalone: true,
        stdinIsTTY: true,
        execPath: binaryPath,
        env: {
          XDG_CACHE_HOME: cacheRoot,
          XDG_DATA_HOME: dataRoot,
          XDG_STATE_HOME: stateRoot,
        },
        prompt,
        stdout: (line) => {
          stdoutLines.push(line);
        },
        stderr: () => {
          // Silent
        },
      }
    );

    expect(result.exitCode).toBe(0);
    expect(calls).toHaveLength(3);
    expect(calls[1]?.message).toBe(
      `Also remove Credentials Store at ${path.join(dataRoot, "hopper")}?`
    );
    expect(calls[1]?.default).toBe(false);
    expect(calls[2]?.message).toBe(
      `Also remove Run Store and preserved worktrees at ${path.join(stateRoot, "hopper")} (including ${path.join(stateRoot, "hopper", "worktrees")})?`
    );
    expect(calls[2]?.default).toBe(false);

    expect(existsSync(path.join(dataRoot, "hopper"))).toBe(true);
    expect(existsSync(path.join(stateRoot, "hopper"))).toBe(false);

    const output = stdoutLines.join("\n");
    expect(output).toContain(
      `Kept Credentials Store: ${path.join(dataRoot, "hopper")}`
    );
    expect(output).not.toContain("Kept Run Store:");
  });

  it("removes both Credentials Store and Run Store and lists both in plan when --purge is passed", async () => {
    const dir = await createTempDir();
    const binaryPath = path.join(dir, "hopper");
    const cacheRoot = path.join(dir, "cache");
    const dataRoot = path.join(dir, "data");
    const stateRoot = path.join(dir, "state");

    await writeFile(binaryPath, "bin", "utf-8");
    await mkdir(path.join(cacheRoot, "hopper"), { recursive: true });
    await mkdir(path.join(dataRoot, "hopper"), { recursive: true });
    await mkdir(path.join(stateRoot, "hopper"), { recursive: true });

    const stdoutLines: string[] = [];
    const { prompt, calls } = createMockPrompt([true]);

    const result = await executeUninstall(
      { purge: true },
      {
        isStandalone: true,
        stdinIsTTY: true,
        execPath: binaryPath,
        env: {
          XDG_CACHE_HOME: cacheRoot,
          XDG_DATA_HOME: dataRoot,
          XDG_STATE_HOME: stateRoot,
        },
        prompt,
        stdout: (line) => {
          stdoutLines.push(line);
        },
        stderr: () => {
          // Silent
        },
      }
    );

    expect(result.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(existsSync(path.join(dataRoot, "hopper"))).toBe(false);
    expect(existsSync(path.join(stateRoot, "hopper"))).toBe(false);

    const output = stdoutLines.join("\n");
    expect(output).toContain(
      `  - Credentials Store: ${path.join(dataRoot, "hopper")}`
    );
    expect(output).toContain(
      `  - Run Store: ${path.join(stateRoot, "hopper")}`
    );
    expect(output).toContain(
      `  - Preserved worktrees: ${path.join(stateRoot, "hopper", "worktrees")}`
    );
  });

  it("removes both Credentials Store and Run Store with --purge -y", async () => {
    const dir = await createTempDir();
    const binaryPath = path.join(dir, "hopper");
    const cacheRoot = path.join(dir, "cache");
    const dataRoot = path.join(dir, "data");
    const stateRoot = path.join(dir, "state");

    await writeFile(binaryPath, "bin", "utf-8");
    await mkdir(path.join(cacheRoot, "hopper"), { recursive: true });
    await mkdir(path.join(dataRoot, "hopper"), { recursive: true });
    await mkdir(path.join(stateRoot, "hopper"), { recursive: true });

    const result = await executeUninstall(
      { yes: true, purge: true },
      {
        isStandalone: true,
        stdinIsTTY: false,
        execPath: binaryPath,
        env: {
          XDG_CACHE_HOME: cacheRoot,
          XDG_DATA_HOME: dataRoot,
          XDG_STATE_HOME: stateRoot,
        },
        stdout: () => {
          // Silent
        },
        stderr: () => {
          // Silent
        },
      }
    );

    expect(result.exitCode).toBe(0);
    expect(existsSync(path.join(dataRoot, "hopper"))).toBe(false);
    expect(existsSync(path.join(stateRoot, "hopper"))).toBe(false);
  });

  it("keeps both Credentials Store and Run Store when -y is passed without --purge", async () => {
    const dir = await createTempDir();
    const binaryPath = path.join(dir, "hopper");
    const cacheRoot = path.join(dir, "cache");
    const dataRoot = path.join(dir, "data");
    const stateRoot = path.join(dir, "state");

    await writeFile(binaryPath, "bin", "utf-8");
    await mkdir(path.join(cacheRoot, "hopper"), { recursive: true });
    await mkdir(path.join(dataRoot, "hopper"), { recursive: true });
    await mkdir(path.join(stateRoot, "hopper"), { recursive: true });

    const stdoutLines: string[] = [];

    const result = await executeUninstall(
      { yes: true },
      {
        isStandalone: true,
        stdinIsTTY: false,
        execPath: binaryPath,
        env: {
          XDG_CACHE_HOME: cacheRoot,
          XDG_DATA_HOME: dataRoot,
          XDG_STATE_HOME: stateRoot,
        },
        stdout: (line) => {
          stdoutLines.push(line);
        },
        stderr: () => {
          // Silent
        },
      }
    );

    expect(result.exitCode).toBe(0);
    expect(existsSync(path.join(dataRoot, "hopper"))).toBe(true);
    expect(existsSync(path.join(stateRoot, "hopper"))).toBe(true);

    const output = stdoutLines.join("\n");
    expect(output).toContain(
      `Kept Credentials Store: ${path.join(dataRoot, "hopper")}`
    );
    expect(output).toContain(
      `Kept Run Store: ${path.join(stateRoot, "hopper")}`
    );
    expect(output).toContain(path.join(stateRoot, "hopper", "worktrees"));
  });

  it("covers and labels $XDG_STATE_HOME/hopper/worktrees during runUninstall interactive and --purge flows", async () => {
    const dir = await createTempDir();
    const binaryPath = path.join(dir, "hopper");
    const cacheRoot = path.join(dir, "cache");
    const dataRoot = path.join(dir, "data");
    const stateRoot = path.join(dir, "state");
    const worktreesDir = path.join(stateRoot, "hopper", "worktrees");

    const preservedWorktreeDir = path.join(
      worktreesDir,
      "acme-widgets",
      "issue-42-abc123"
    );

    await writeFile(binaryPath, "bin", "utf-8");
    await mkdir(path.join(cacheRoot, "hopper"), { recursive: true });
    await mkdir(preservedWorktreeDir, { recursive: true });
    await writeFile(
      path.join(preservedWorktreeDir, "README.md"),
      "preserved\n",
      "utf-8"
    );

    // 1. Interactive decline of state dir keeps worktrees and labels them
    const keptStdout: string[] = [];

    const { prompt: declineStatePrompt, calls: declineCalls } =
      createMockPrompt([true, false]);

    const declineRes = await runUninstall(
      { kind: "interactive", purge: false },
      {
        isStandalone: true,
        stdinIsTTY: true,
        execPath: binaryPath,
        env: {
          XDG_CACHE_HOME: cacheRoot,
          XDG_DATA_HOME: dataRoot,
          XDG_STATE_HOME: stateRoot,
        },
        prompt: declineStatePrompt,
        stdout: (line) => {
          keptStdout.push(line);
        },
        stderr: () => {
          // Silent
        },
      }
    );

    expect(declineRes.exitCode).toBe(0);
    expect(declineCalls[1]?.message).toContain(worktreesDir);
    expect(existsSync(preservedWorktreeDir)).toBe(true);
    expect(keptStdout.join("\n")).toContain(worktreesDir);

    // 2. --purge removes preserved worktrees and labels worktreesDir in plan
    await writeFile(binaryPath, "bin", "utf-8");
    const purgeStdout: string[] = [];

    const purgeRes = await runUninstall(
      { kind: "yes", purge: true },
      {
        isStandalone: true,
        stdinIsTTY: false,
        execPath: binaryPath,
        env: {
          XDG_CACHE_HOME: cacheRoot,
          XDG_DATA_HOME: dataRoot,
          XDG_STATE_HOME: stateRoot,
        },
        stdout: (line) => {
          purgeStdout.push(line);
        },
        stderr: () => {
          // Silent
        },
      }
    );

    expect(purgeRes.exitCode).toBe(0);
    expect(purgeStdout.join("\n")).toContain(
      `  - Preserved worktrees: ${worktreesDir}`
    );
    expect(existsSync(worktreesDir)).toBe(false);
    expect(existsSync(path.join(stateRoot, "hopper"))).toBe(false);
  });
});
