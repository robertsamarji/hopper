import { describe, expect, it } from "bun:test";
import path from "node:path";

import {
  checkAgyAuthStatus,
  detectAgyCli,
  detectExternalClis,
  detectGhCli,
} from "./external-cli.ts";
import type { AgyProcessRunner } from "./external-cli.ts";

const makeAgyProcessRunner =
  (exitCode: number, stdout: string, stderr: string): AgyProcessRunner =>
  async () =>
    await Promise.resolve({ exitCode, stdout, stderr });

const throwingAgyProcessRunner: AgyProcessRunner = async () =>
  await Promise.reject(new Error("spawn ENOENT"));

describe("detectGhCli", () => {
  it("reports installed with resolved binary path when gh is on PATH", () => {
    const result = detectGhCli({
      which: (cmd) => (cmd === "gh" ? "/opt/homebrew/bin/gh" : null),
      platform: "darwin",
    });

    expect(result).toEqual({
      status: "installed",
      path: "/opt/homebrew/bin/gh",
    });
  });

  it("returns macOS install instructions when gh is missing on darwin", () => {
    const result = detectGhCli({
      which: () => null,
      platform: "darwin",
    });

    expect(result.status).toBe("missing");

    if (result.status === "missing") {
      expect(result.installHint).toContain("brew install gh");
      expect(result.installHint).toContain("https://cli.github.com");
    }
  });

  it("returns Linux install instructions when gh is missing on linux", () => {
    const result = detectGhCli({
      which: () => null,
      platform: "linux",
    });

    expect(result.status).toBe("missing");

    if (result.status === "missing") {
      expect(result.installHint).toContain(
        "https://github.com/cli/cli/blob/trunk/docs/install_linux.md"
      );
    }
  });
});

describe("detectAgyCli", () => {
  it("reports installed when agy is on PATH", async () => {
    const result = await detectAgyCli({
      which: (cmd) => (cmd === "agy" ? "/usr/local/bin/agy" : null),
      homeDir: "/Users/grace",
      fileExists: async () => await Promise.resolve(false),
    });

    expect(result).toEqual({
      status: "installed",
      path: "/usr/local/bin/agy",
    });
  });

  it("reports off-path with PATH export hint when ~/.local/bin/agy exists but is not on PATH", async () => {
    const expectedLocalPath = path.join("/Users/grace", ".local", "bin", "agy");

    const result = await detectAgyCli({
      which: () => null,
      homeDir: "/Users/grace",
      fileExists: async (candidate) =>
        await Promise.resolve(candidate === expectedLocalPath),
    });

    expect(result.status).toBe("off-path");

    if (result.status === "off-path") {
      expect(result.detectedPath).toBe(expectedLocalPath);
      expect(result.pathHint).toContain('export PATH="$HOME/.local/bin:$PATH"');
    }
  });

  it("reports missing with official install script when agy is absent everywhere", async () => {
    const result = await detectAgyCli({
      which: () => null,
      homeDir: "/Users/grace",
      fileExists: async () => await Promise.resolve(false),
    });

    expect(result.status).toBe("missing");

    if (result.status === "missing") {
      expect(result.installHint).toContain(
        "curl -fsSL https://antigravity.google/cli/install.sh | bash"
      );
    }
  });
});

describe("detectExternalClis", () => {
  it("checks both gh and agy in one call", async () => {
    const result = await detectExternalClis({
      which: (cmd) => (cmd === "gh" ? "/usr/bin/gh" : null),
      homeDir: "/home/grace",
      platform: "linux",
      fileExists: async () => await Promise.resolve(false),
    });

    expect(result.gh).toEqual({ status: "installed", path: "/usr/bin/gh" });
    expect(result.agy.status).toBe("missing");
  });
});

describe("checkAgyAuthStatus", () => {
  it("returns authenticated when agy login --status exits 0", async () => {
    const calls: string[][] = [];

    const runProcess: AgyProcessRunner = async (args) => {
      calls.push(args);

      return await Promise.resolve({
        exitCode: 0,
        stdout: "Signed in as grace@example.com (Google OAuth).\n",
        stderr: "",
      });
    };

    const result = await checkAgyAuthStatus({ runProcess });

    expect(calls).toEqual([["agy", "login", "--status"]]);
    expect(result).toEqual({
      status: "authenticated",
      detail: "Signed in as grace@example.com (Google OAuth).",
    });
  });

  it("returns unauthenticated when agy login --status exits 1 with not signed in", async () => {
    const result = await checkAgyAuthStatus({
      runProcess: makeAgyProcessRunner(
        1,
        "",
        "Error: not signed in; run 'agy login' to sign in\n"
      ),
    });

    expect(result).toEqual({
      status: "unauthenticated",
      detail: "Error: not signed in; run 'agy login' to sign in",
    });
  });

  it("returns outdated when agy login --status exits 2", async () => {
    const result = await checkAgyAuthStatus({
      runProcess: makeAgyProcessRunner(
        2,
        "",
        "error: unexpected argument '--status' found\n"
      ),
    });

    expect(result.status).toBe("outdated");

    if (result.status === "outdated") {
      expect(result.upgradeHint).toContain("1.5.28");
      expect(result.upgradeHint).toContain(
        "curl -fsSL https://antigravity.google/cli/install.sh | bash"
      );
    }
  });

  it("returns outdated when agy login --status exits 1 with unknown command or flag", async () => {
    const result = await checkAgyAuthStatus({
      runProcess: makeAgyProcessRunner(
        1,
        "",
        'Error: unknown command "login" for "agy"\n'
      ),
    });

    expect(result.status).toBe("outdated");

    if (result.status === "outdated") {
      expect(result.upgradeHint).toContain("1.5.28");
      expect(result.upgradeHint).toContain(
        "curl -fsSL https://antigravity.google/cli/install.sh | bash"
      );
    }
  });

  it("returns error when agy process fails unexpectedly or throws", async () => {
    const result = await checkAgyAuthStatus({
      runProcess: throwingAgyProcessRunner,
    });

    expect(result).toEqual({
      status: "error",
      detail: "Failed to run `agy login --status`: spawn ENOENT",
    });
  });

  it("returns interrupted when signal is already aborted or aborts during agy login --status", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let preAbortedCalled = false;

    const preAbortedResult = await checkAgyAuthStatus({
      signal: preAborted.signal,
      runProcess: async () => {
        preAbortedCalled = true;

        return await Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });
      },
    });

    expect(preAbortedCalled).toBe(false);
    expect(preAbortedResult).toEqual({ status: "interrupted" });

    const midController = new AbortController();
    let receivedSignal: AbortSignal | undefined;

    const midResult = await checkAgyAuthStatus({
      signal: midController.signal,
      runProcess: async (_args, options) => {
        receivedSignal = options.signal;
        midController.abort();

        return await Promise.reject(new DOMException("Aborted", "AbortError"));
      },
    });

    expect(receivedSignal).toBe(midController.signal);
    expect(midResult).toEqual({ status: "interrupted" });
  });
});
