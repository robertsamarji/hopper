import { describe, expect, it } from "bun:test";

import {
  getMatchingWebBuildPaths,
  getMatchingWebVerifyPaths,
  parseCheckWebBuildArgs,
  resolveBaseRef,
  runWebBuildCheck,
  runWebVerifyGate,
  shouldRunWebBuild,
  shouldRunWebVerify,
} from "./check-web-build.ts";
import type {
  GitCommandResult,
  RunGitCommand,
  WebBuildCheckResult,
  WebVerifyGateResult,
} from "./check-web-build.ts";

const missingRefGit: RunGitCommand = () => ({
  exitCode: 1,
  stdout: "",
  stderr: "",
});

const createRecordingGit = (result: GitCommandResult) => {
  const calls: string[][] = [];

  const runGit: RunGitCommand = (args) => {
    calls.push([...args]);

    return result;
  };

  return { calls, runGit };
};

const createGitStub =
  (responses: Record<string, GitCommandResult>): RunGitCommand =>
  (args) => {
    const response = responses[args.join(" ")];

    if (response !== undefined) {
      return response;
    }

    return { exitCode: 0, stdout: "", stderr: "" };
  };

interface HarnessOptions {
  force?: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  runGit?: RunGitCommand;
  buildExitCode?: number;
}

interface HarnessResult {
  result: WebBuildCheckResult;
  events: string[];
  logs: string[];
  warnings: string[];
}

const runHarness = (options: HarnessOptions = {}): HarnessResult => {
  const events: string[] = [];
  const logs: string[] = [];
  const warnings: string[] = [];

  const {
    force = false,
    env = {},
    runGit = createGitStub({}),
    buildExitCode = 0,
  } = options;

  const result = runWebBuildCheck({
    repoRoot: "/repo",
    force,
    env,
    runGit,
    removeNextDir: (nextDir) => {
      events.push(`rm:${nextDir}`);
    },
    runBuild: () => {
      events.push("build");

      return buildExitCode;
    },
    log: (message) => {
      logs.push(message);
    },
    warn: (message) => {
      warnings.push(message);
    },
  });

  return { result, events, logs, warnings };
};

describe("shouldRunWebBuild", () => {
  it("triggers on files inside apps/web/", () => {
    expect(shouldRunWebBuild(["apps/web/src/app/page.tsx"])).toBe(true);
    expect(shouldRunWebBuild(["apps/web/package.json"])).toBe(true);
    expect(shouldRunWebBuild(["apps/web/content/docs/index.mdx"])).toBe(true);
  });

  it("triggers on shared root configuration and lockfile paths", () => {
    expect(shouldRunWebBuild(["package.json"])).toBe(true);
    expect(shouldRunWebBuild(["bun.lock"])).toBe(true);
    expect(shouldRunWebBuild(["tsconfig.base.json"])).toBe(true);
    expect(shouldRunWebBuild(["turbo.json"])).toBe(true);
  });

  it("triggers on core config and schema modules imported by @hopper/web", () => {
    expect(shouldRunWebBuild(["packages/core/src/hopper-config.ts"])).toBe(
      true
    );
    expect(
      shouldRunWebBuild(["packages/core/src/hopper-config-schema.ts"])
    ).toBe(true);
  });

  it("skips on unrelated paths and similarly named prefixes", () => {
    expect(
      shouldRunWebBuild([
        "README.md",
        "packages/cli/src/index.ts",
        "packages/core/src/flow-filter.ts",
        "apps/website/index.ts",
        "packages/cli/package.json",
      ])
    ).toBe(false);
    expect(shouldRunWebBuild([])).toBe(false);
  });

  it("returns only matching trigger paths", () => {
    expect(
      getMatchingWebBuildPaths([
        "README.md",
        "apps/web/next.config.mts",
        "packages/cli/src/index.ts",
        "turbo.json",
      ])
    ).toEqual(["apps/web/next.config.mts", "turbo.json"]);
  });
});

describe("shouldRunWebVerify", () => {
  it("triggers only on files under apps/web/ and ignores root/core build triggers", () => {
    expect(shouldRunWebVerify(["apps/web/app/page.tsx"])).toBe(true);
    expect(shouldRunWebVerify(["./apps/web/content/docs/index.mdx"])).toBe(
      true
    );
    expect(shouldRunWebVerify(["apps\\web\\proxy.ts"])).toBe(true);

    expect(
      shouldRunWebVerify([
        "package.json",
        "bun.lock",
        "tsconfig.base.json",
        "turbo.json",
        "packages/core/src/hopper-config.ts",
        "packages/core/src/hopper-config-schema.ts",
        "apps/website/index.ts",
        "README.md",
      ])
    ).toBe(false);
    expect(shouldRunWebVerify([])).toBe(false);
  });

  it("returns only matching non-test apps/web/ paths", () => {
    expect(
      getMatchingWebVerifyPaths([
        "package.json",
        "apps/web/app/page.tsx",
        "apps/web/proxy.test.ts",
        "apps/web/lib/seo.spec.tsx",
        "packages/core/src/hopper-config.ts",
        "apps/web/content/docs/index.mdx",
      ])
    ).toEqual(["apps/web/app/page.tsx", "apps/web/content/docs/index.mdx"]);
  });

  it("skips *.test.* and *.spec.* files under apps/web/ while keeping web-build triggered", () => {
    const testOnlyPaths = [
      "apps/web/proxy.test.ts",
      "apps/web/lib/seo.test.tsx",
      "apps/web/lib/site-url.spec.ts",
      "apps/web/lib/og-card.spec.mjs",
      "apps\\web\\lib\\llms.test.cts",
    ];

    expect(shouldRunWebVerify(testOnlyPaths)).toBe(false);
    expect(getMatchingWebVerifyPaths(testOnlyPaths)).toEqual([]);
    expect(shouldRunWebBuild(testOnlyPaths)).toBe(true);
  });
});

describe("resolveBaseRef", () => {
  it("defaults to origin/main when HOPPER_BASE_BRANCH is unset and remote ref exists", () => {
    const { calls, runGit } = createRecordingGit({
      exitCode: 0,
      stdout: "abc123\n",
      stderr: "",
    });

    const baseRef = resolveBaseRef({ env: {}, runGit });

    expect(baseRef).toBe("origin/main");
    expect(calls).toEqual([
      ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"],
    ]);
  });

  it("falls back to main when refs/remotes/origin/main does not exist", () => {
    const baseRef = resolveBaseRef({ env: {}, runGit: missingRefGit });

    expect(baseRef).toBe("main");
  });

  it("uses HOPPER_BASE_BRANCH when set and non-empty", () => {
    const { calls, runGit } = createRecordingGit({
      exitCode: 0,
      stdout: "def456\n",
      stderr: "",
    });

    const baseRef = resolveBaseRef({
      env: { HOPPER_BASE_BRANCH: "release/v2" },
      runGit,
    });

    expect(baseRef).toBe("origin/release/v2");
    expect(calls).toEqual([
      ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/release/v2"],
    ]);
  });

  it("falls back to local HOPPER_BASE_BRANCH when remote tracking ref is absent", () => {
    const baseRef = resolveBaseRef({
      env: { HOPPER_BASE_BRANCH: "develop" },
      runGit: missingRefGit,
    });

    expect(baseRef).toBe("develop");
  });

  it("treats blank HOPPER_BASE_BRANCH as unset and defaults to main", () => {
    const { calls, runGit } = createRecordingGit({
      exitCode: 0,
      stdout: "abc123\n",
      stderr: "",
    });

    const baseRef = resolveBaseRef({
      env: { HOPPER_BASE_BRANCH: "   " },
      runGit,
    });

    expect(baseRef).toBe("origin/main");
    expect(calls).toEqual([
      ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"],
    ]);
  });
});

describe("runWebBuildCheck", () => {
  it("skips cleanly with resolved base ref when only unrelated files changed", () => {
    const { result, events, logs, warnings } = runHarness({
      runGit: createGitStub({
        "rev-parse --verify --quiet refs/remotes/origin/main": {
          exitCode: 0,
          stdout: "abc123\n",
          stderr: "",
        },
        "diff --name-only origin/main...HEAD": {
          exitCode: 0,
          stdout: "README.md\npackages/cli/src/index.ts\n",
          stderr: "",
        },
        "diff --name-only HEAD": {
          exitCode: 0,
          stdout: "packages/core/src/flow-filter.ts\n",
          stderr: "",
        },
        "ls-files --others --exclude-standard": {
          exitCode: 0,
          stdout: "docs/notes.md\n",
          stderr: "",
        },
      }),
    });

    expect(result).toEqual({
      status: "skipped",
      baseRef: "origin/main",
      exitCode: 0,
    });
    expect(events).toEqual([]);
    expect(warnings).toEqual([]);
    expect(logs.some((line) => line.includes("origin/main"))).toBe(true);
    expect(logs.some((line) => line.toLowerCase().includes("skip"))).toBe(true);
  });

  it("clears apps/web/.next before running build when a committed file matches", () => {
    const { result, events } = runHarness({
      runGit: createGitStub({
        "rev-parse --verify --quiet refs/remotes/origin/main": {
          exitCode: 0,
          stdout: "abc123\n",
          stderr: "",
        },
        "diff --name-only origin/main...HEAD": {
          exitCode: 0,
          stdout: "apps/web/src/app/page.tsx\n",
          stderr: "",
        },
      }),
    });

    expect(result).toEqual({
      status: "built",
      decision: {
        action: "run",
        reason: "matched-paths",
        baseRef: "origin/main",
        matchedPaths: ["apps/web/src/app/page.tsx"],
      },
      exitCode: 0,
    });
    expect(events).toEqual(["rm:/repo/apps/web/.next", "build"]);
  });

  it("triggers when a tracked working-tree file matches", () => {
    const { result, events } = runHarness({
      runGit: createGitStub({
        "rev-parse --verify --quiet refs/remotes/origin/main": {
          exitCode: 1,
          stdout: "",
          stderr: "",
        },
        "diff --name-only HEAD": {
          exitCode: 0,
          stdout: "packages/core/src/hopper-config-schema.ts\n",
          stderr: "",
        },
      }),
    });

    expect(result).toEqual({
      status: "built",
      decision: {
        action: "run",
        reason: "matched-paths",
        baseRef: "main",
        matchedPaths: ["packages/core/src/hopper-config-schema.ts"],
      },
      exitCode: 0,
    });
    expect(events).toEqual(["rm:/repo/apps/web/.next", "build"]);
  });

  it("triggers when an untracked non-ignored file matches", () => {
    const { result, events } = runHarness({
      runGit: createGitStub({
        "rev-parse --verify --quiet refs/remotes/origin/main": {
          exitCode: 0,
          stdout: "abc123\n",
          stderr: "",
        },
        "ls-files --others --exclude-standard": {
          exitCode: 0,
          stdout: "apps/web/src/components/new-widget.tsx\n",
          stderr: "",
        },
      }),
    });

    expect(result).toEqual({
      status: "built",
      decision: {
        action: "run",
        reason: "matched-paths",
        baseRef: "origin/main",
        matchedPaths: ["apps/web/src/components/new-widget.tsx"],
      },
      exitCode: 0,
    });
    expect(events).toEqual(["rm:/repo/apps/web/.next", "build"]);
  });

  it("always clears .next and runs build when --force is set without invoking git", () => {
    let gitCalls = 0;

    const { result, events } = runHarness({
      force: true,
      runGit: () => {
        gitCalls += 1;

        return { exitCode: 1, stdout: "", stderr: "should not be called" };
      },
    });

    expect(gitCalls).toBe(0);
    expect(result).toEqual({
      status: "built",
      decision: { action: "run", reason: "force" },
      exitCode: 0,
    });
    expect(events).toEqual(["rm:/repo/apps/web/.next", "build"]);
  });

  it("fails open with a warning when git diff exits non-zero", () => {
    const { result, events, warnings } = runHarness({
      runGit: createGitStub({
        "rev-parse --verify --quiet refs/remotes/origin/main": {
          exitCode: 1,
          stdout: "",
          stderr: "",
        },
        "diff --name-only main...HEAD": {
          exitCode: 128,
          stdout: "",
          stderr: "fatal: bad revision 'main...HEAD'\n",
        },
      }),
    });

    expect(result.status).toBe("built");

    if (result.status === "built") {
      expect(result.decision.reason).toBe("git-error");
      expect(result.exitCode).toBe(0);
    }

    expect(events).toEqual(["rm:/repo/apps/web/.next", "build"]);
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings.some((line) => line.includes("bad revision"))).toBe(true);
  });

  it("fails open with a warning when running git throws", () => {
    const { result, events, warnings } = runHarness({
      runGit: () => {
        throw new Error("spawn git ENOENT");
      },
    });

    expect(result.status).toBe("built");

    if (result.status === "built") {
      expect(result.decision.reason).toBe("git-error");
      expect(result.exitCode).toBe(0);
    }

    expect(events).toEqual(["rm:/repo/apps/web/.next", "build"]);
    expect(warnings.some((line) => line.includes("spawn git ENOENT"))).toBe(
      true
    );
  });

  it("propagates non-zero exit codes from the build command", () => {
    const { result, events } = runHarness({
      force: true,
      buildExitCode: 2,
    });

    expect(result).toEqual({
      status: "built",
      decision: { action: "run", reason: "force" },
      exitCode: 2,
    });
    expect(events).toEqual(["rm:/repo/apps/web/.next", "build"]);
  });
});

interface GateHarnessOptions {
  env?: Readonly<Record<string, string | undefined>>;
  runGit?: RunGitCommand;
}

interface GateHarnessResult {
  result: WebVerifyGateResult;
  logs: string[];
  warnings: string[];
}

const runGateHarness = (
  options: GateHarnessOptions = {}
): GateHarnessResult => {
  const logs: string[] = [];
  const warnings: string[] = [];

  const { env = {}, runGit = createGitStub({}) } = options;

  const result = runWebVerifyGate({
    env,
    runGit,
    log: (message) => {
      logs.push(message);
    },
    warn: (message) => {
      warnings.push(message);
    },
  });

  return { result, logs, warnings };
};

describe("runWebVerifyGate", () => {
  it("exits 0 on a clean diff with no changed files", () => {
    const { result, logs, warnings } = runGateHarness({
      runGit: createGitStub({
        "rev-parse --verify --quiet refs/remotes/origin/main": {
          exitCode: 0,
          stdout: "abc123\n",
          stderr: "",
        },
      }),
    });

    expect(result).toEqual({
      status: "skipped",
      baseRef: "origin/main",
      exitCode: 0,
    });
    expect(warnings).toEqual([]);
    expect(logs.some((line) => line.includes("origin/main"))).toBe(true);
  });

  it("exits 0 when only non-web or root/core build-trigger files changed", () => {
    const { result, warnings } = runGateHarness({
      runGit: createGitStub({
        "rev-parse --verify --quiet refs/remotes/origin/main": {
          exitCode: 0,
          stdout: "abc123\n",
          stderr: "",
        },
        "diff --name-only origin/main...HEAD": {
          exitCode: 0,
          stdout:
            "package.json\nbun.lock\nturbo.json\npackages/core/src/hopper-config.ts\n",
          stderr: "",
        },
        "diff --name-only HEAD": {
          exitCode: 0,
          stdout: "packages/core/src/hopper-config-schema.ts\n",
          stderr: "",
        },
        "ls-files --others --exclude-standard": {
          exitCode: 0,
          stdout: "tsconfig.base.json\npackages/cli/src/index.ts\n",
          stderr: "",
        },
      }),
    });

    expect(result).toEqual({
      status: "skipped",
      baseRef: "origin/main",
      exitCode: 0,
    });
    expect(warnings).toEqual([]);
  });

  it("exits 0 when only test/spec files under apps/web/ changed", () => {
    const { result, warnings } = runGateHarness({
      runGit: createGitStub({
        "rev-parse --verify --quiet refs/remotes/origin/main": {
          exitCode: 0,
          stdout: "abc123\n",
          stderr: "",
        },
        "diff --name-only origin/main...HEAD": {
          exitCode: 0,
          stdout: "apps/web/proxy.test.ts\napps/web/lib/seo.test.tsx\n",
          stderr: "",
        },
        "ls-files --others --exclude-standard": {
          exitCode: 0,
          stdout: "apps/web/lib/new-feature.spec.ts\n",
          stderr: "",
        },
      }),
    });

    expect(result).toEqual({
      status: "skipped",
      baseRef: "origin/main",
      exitCode: 0,
    });
    expect(warnings).toEqual([]);
  });

  it("exits 1 when a committed file under apps/web/ changed", () => {
    const { result, logs, warnings } = runGateHarness({
      runGit: createGitStub({
        "rev-parse --verify --quiet refs/remotes/origin/main": {
          exitCode: 0,
          stdout: "abc123\n",
          stderr: "",
        },
        "diff --name-only origin/main...HEAD": {
          exitCode: 0,
          stdout: "apps/web/app/page.tsx\n",
          stderr: "",
        },
      }),
    });

    expect(result).toEqual({
      status: "verify-required",
      decision: {
        action: "verify",
        reason: "matched-paths",
        baseRef: "origin/main",
        matchedPaths: ["apps/web/app/page.tsx"],
      },
      exitCode: 1,
    });
    expect(warnings).toEqual([]);
    expect(logs.some((line) => line.includes("apps/web/app/page.tsx"))).toBe(
      true
    );
  });

  it("exits 1 when a tracked working-tree file under apps/web/ changed", () => {
    const { result } = runGateHarness({
      runGit: createGitStub({
        "rev-parse --verify --quiet refs/remotes/origin/main": {
          exitCode: 1,
          stdout: "",
          stderr: "",
        },
        "diff --name-only HEAD": {
          exitCode: 0,
          stdout: "apps/web/content/docs/index.mdx\n",
          stderr: "",
        },
      }),
    });

    expect(result).toEqual({
      status: "verify-required",
      decision: {
        action: "verify",
        reason: "matched-paths",
        baseRef: "main",
        matchedPaths: ["apps/web/content/docs/index.mdx"],
      },
      exitCode: 1,
    });
  });

  it("exits 1 when an untracked non-ignored file under apps/web/ exists", () => {
    const { result } = runGateHarness({
      runGit: createGitStub({
        "rev-parse --verify --quiet refs/remotes/origin/main": {
          exitCode: 0,
          stdout: "abc123\n",
          stderr: "",
        },
        "ls-files --others --exclude-standard": {
          exitCode: 0,
          stdout: "apps/web/components/banner.tsx\n",
          stderr: "",
        },
      }),
    });

    expect(result).toEqual({
      status: "verify-required",
      decision: {
        action: "verify",
        reason: "matched-paths",
        baseRef: "origin/main",
        matchedPaths: ["apps/web/components/banner.tsx"],
      },
      exitCode: 1,
    });
  });

  it("fails open with exit 1 and a warning when git diff exits non-zero", () => {
    const { result, warnings } = runGateHarness({
      runGit: createGitStub({
        "rev-parse --verify --quiet refs/remotes/origin/main": {
          exitCode: 1,
          stdout: "",
          stderr: "",
        },
        "diff --name-only main...HEAD": {
          exitCode: 128,
          stdout: "",
          stderr: "fatal: bad revision 'main...HEAD'\n",
        },
      }),
    });

    expect(result.status).toBe("verify-required");
    expect(result.exitCode).toBe(1);

    if (result.status === "verify-required") {
      expect(result.decision.reason).toBe("git-error");
    }

    expect(warnings.some((line) => line.includes("bad revision"))).toBe(true);
  });

  it("fails open with exit 1 and a warning when running git throws", () => {
    const { result, warnings } = runGateHarness({
      runGit: () => {
        throw new Error("spawn git ENOENT");
      },
    });

    expect(result.status).toBe("verify-required");
    expect(result.exitCode).toBe(1);

    if (result.status === "verify-required") {
      expect(result.decision.reason).toBe("git-error");
    }

    expect(warnings.some((line) => line.includes("spawn git ENOENT"))).toBe(
      true
    );
  });
});

describe("parseCheckWebBuildArgs", () => {
  it("parses build, --force, and --gate-web-verify modes", () => {
    expect(parseCheckWebBuildArgs([])).toEqual({
      ok: true,
      mode: "build",
      force: false,
    });
    expect(parseCheckWebBuildArgs(["--force"])).toEqual({
      ok: true,
      mode: "build",
      force: true,
    });
    expect(parseCheckWebBuildArgs(["--gate-web-verify"])).toEqual({
      ok: true,
      mode: "gate-web-verify",
    });
  });

  it("rejects unknown or mutually exclusive flags", () => {
    const unknown = parseCheckWebBuildArgs(["--bogus"]);
    expect(unknown.ok).toBe(false);

    const conflicting = parseCheckWebBuildArgs([
      "--force",
      "--gate-web-verify",
    ]);

    expect(conflicting.ok).toBe(false);
  });
});
