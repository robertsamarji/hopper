import { afterEach, describe, expect, it } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  runPromptFilesystemPreflight,
  selectHopperPipeline,
} from "../../core/src/hopper-config-preflight.ts";
import { loadHopperConfig } from "../../core/src/hopper-config.ts";
import cliPkg from "../package.json" with { type: "json" };
import {
  compileBinaries,
  parseCompileArgs,
  resolveCompileJobs,
  SUPPORTED_TARGETS,
} from "./compile.ts";
import type { CommandRunner, CompileEnvironment } from "./compile.ts";

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hopper-compile-test-"));
  tempDirs.push(dir);

  return dir;
};

afterEach(async () => {
  const dirsToRemove = tempDirs.splice(0);
  await Promise.all(
    dirsToRemove.map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    })
  );
});

const EXPECTED_STARTER_PROMPT_PATHS = [
  ".hopper/prompts/implement.md",
  ".hopper/prompts/fix-checks.md",
  ".hopper/prompts/review-standards.md",
  ".hopper/prompts/review-spec.md",
  ".hopper/prompts/code-review-shared.md",
  ".hopper/prompts/address-review.md",
  ".hopper/prompts/verify.md",
  ".hopper/prompts/verify-shared.md",
  ".hopper/prompts/ship.md",
] as const;

const EXPECTED_STARTER_PIPELINE_NAMES = [
  "implement-and-ship-isolated",
  "implement-and-ship-shared",
] as const;

const STUB_AGY_MODEL_SLUG = "stub-primary-model";

const MARKDOWN_HEADING_PATTERN = /^# /mu;
const HTML_RENDERED_MARKDOWN_PATTERN = /<h1\b|<!doctype\b/iu;

const createStubAgyScript = (): string => `#!/bin/sh
set -eu
case "\${1:-}" in
  --version)
    printf 'agy 1.5.28\\n'
    ;;
  login)
    if [ "\${2:-}" = "--status" ]; then
      printf 'Signed in as smoke@example.com\\n'
    else
      printf 'Unexpected agy login args: %s\\n' "$*" >&2
      exit 1
    fi
    ;;
  models)
    printf '${STUB_AGY_MODEL_SLUG}\\tStub Primary Model\\n'
    ;;
  *)
    printf 'Unexpected agy invocation: %s\\n' "$*" >&2
    exit 1
    ;;
esac
`;

const baseEnv = (hostPlatform: NodeJS.Platform): CompileEnvironment => ({
  entryPath: "/repo/packages/cli/src/index.ts",
  defaultOutDir: "/repo/packages/cli/dist",
  hostPlatform,
});

describe("parseCompileArgs", () => {
  it("defaults to host compilation when no flags are provided", () => {
    expect(parseCompileArgs([])).toEqual({ kind: "host" });
  });

  it("parses --outfile for host compilation", () => {
    expect(parseCompileArgs(["--outfile", "out/hopper-dev"])).toEqual({
      kind: "host",
      outfile: "out/hopper-dev",
    });
    expect(parseCompileArgs(["--outfile=out/hopper-dev"])).toEqual({
      kind: "host",
      outfile: "out/hopper-dev",
    });
  });

  it("parses --target with optional --outfile", () => {
    expect(parseCompileArgs(["--target", "darwin-x64"])).toEqual({
      kind: "target",
      target: "darwin-x64",
    });
    expect(
      parseCompileArgs(["--target=linux-arm64", "--outfile", "/tmp/hopper-arm"])
    ).toEqual({
      kind: "target",
      target: "linux-arm64",
      outfile: "/tmp/hopper-arm",
    });
  });

  it("parses --all", () => {
    expect(parseCompileArgs(["--all"])).toEqual({ kind: "all" });
  });

  it("rejects invalid targets, conflicting flags, and unknown arguments", () => {
    expect(() => parseCompileArgs(["--target", "windows-x64"])).toThrow(
      "Unsupported target"
    );
    expect(() =>
      parseCompileArgs(["--all", "--target", "darwin-arm64"])
    ).toThrow("Cannot combine");
    expect(() =>
      parseCompileArgs(["--all", "--outfile", "/tmp/hopper"])
    ).toThrow("Cannot combine");
    expect(() => parseCompileArgs(["--target"])).toThrow(
      "Missing value for --target"
    );
    expect(() => parseCompileArgs(["--outfile"])).toThrow(
      "Missing value for --outfile"
    );
    expect(() => parseCompileArgs(["--bogus"])).toThrow("Unknown argument");
  });
});

describe("resolveCompileJobs", () => {
  it("builds host-default bun compile flags without --external and ad-hoc signs on macOS only", () => {
    const macJobs = resolveCompileJobs({ kind: "host" }, baseEnv("darwin"));
    expect(macJobs).toEqual([
      {
        target: "host",
        outfile: "/repo/packages/cli/dist/hopper",
        shouldAdHocSign: true,
        bunArgs: [
          "build",
          "--compile",
          "--minify",
          "--no-compile-autoload-dotenv",
          "--no-compile-autoload-bunfig",
          "/repo/packages/cli/src/index.ts",
          "--outfile",
          "/repo/packages/cli/dist/hopper",
        ],
      },
    ]);

    const linuxJobs = resolveCompileJobs({ kind: "host" }, baseEnv("linux"));
    expect(linuxJobs[0]?.shouldAdHocSign).toBe(false);
    expect(linuxJobs[0]?.bunArgs.includes("--external")).toBe(false);
  });

  it("maps darwin-x64 to bun-darwin-x64-baseline and ad-hoc signs only darwin targets on macOS", () => {
    const darwinX64 = resolveCompileJobs(
      { kind: "target", target: "darwin-x64" },
      baseEnv("darwin")
    );

    expect(darwinX64).toEqual([
      {
        target: "darwin-x64",
        outfile: "/repo/packages/cli/dist/hopper-darwin-x64",
        shouldAdHocSign: true,
        bunArgs: [
          "build",
          "--compile",
          "--minify",
          "--no-compile-autoload-dotenv",
          "--no-compile-autoload-bunfig",
          "--target=bun-darwin-x64-baseline",
          "/repo/packages/cli/src/index.ts",
          "--outfile",
          "/repo/packages/cli/dist/hopper-darwin-x64",
        ],
      },
    ]);

    const linuxOnMac = resolveCompileJobs(
      { kind: "target", target: "linux-x64", outfile: "/tmp/custom-hopper" },
      baseEnv("darwin")
    );

    expect(linuxOnMac).toEqual([
      {
        target: "linux-x64",
        outfile: "/tmp/custom-hopper",
        shouldAdHocSign: false,
        bunArgs: [
          "build",
          "--compile",
          "--minify",
          "--no-compile-autoload-dotenv",
          "--no-compile-autoload-bunfig",
          "--target=bun-linux-x64",
          "/repo/packages/cli/src/index.ts",
          "--outfile",
          "/tmp/custom-hopper",
        ],
      },
    ]);
  });

  it("resolves all four supported targets when --all is selected", () => {
    const jobs = resolveCompileJobs({ kind: "all" }, baseEnv("darwin"));
    expect(jobs.map((job) => job.target)).toEqual([...SUPPORTED_TARGETS]);
    expect(jobs.map((job) => job.outfile)).toEqual([
      "/repo/packages/cli/dist/hopper-darwin-arm64",
      "/repo/packages/cli/dist/hopper-darwin-x64",
      "/repo/packages/cli/dist/hopper-linux-x64",
      "/repo/packages/cli/dist/hopper-linux-arm64",
    ]);
    expect(jobs.map((job) => job.shouldAdHocSign)).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(
      jobs.every(
        (job) =>
          job.bunArgs.includes("--compile") &&
          job.bunArgs.includes("--minify") &&
          job.bunArgs.includes("--no-compile-autoload-dotenv") &&
          job.bunArgs.includes("--no-compile-autoload-bunfig") &&
          !job.bunArgs.includes("--external")
      )
    ).toBe(true);
  });
});

describe("compileBinaries", () => {
  it("runs bun build and ad-hoc codesign for macOS targets on darwin", async () => {
    const dir = await makeTempDir();
    const calls: string[][] = [];

    const runner: CommandRunner = (cmd) => {
      calls.push(cmd);
    };

    await compileBinaries(
      ["--target", "darwin-x64", "--outfile", path.join(dir, "hopper")],
      {
        env: {
          entryPath: "/repo/packages/cli/src/index.ts",
          defaultOutDir: dir,
          hostPlatform: "darwin",
        },
        runCommand: runner,
      }
    );

    const expectedOutfile = path.join(dir, "hopper");
    expect(calls).toEqual([
      [
        "bun",
        "build",
        "--compile",
        "--minify",
        "--no-compile-autoload-dotenv",
        "--no-compile-autoload-bunfig",
        "--target=bun-darwin-x64-baseline",
        "/repo/packages/cli/src/index.ts",
        "--outfile",
        expectedOutfile,
      ],
      ["codesign", "--force", "--sign", "-", expectedOutfile],
    ]);
  });

  it("compiles a local standalone binary and verifies --version, --help, bare invocation, and hopper init --yes (isolated and shared)", async () => {
    const dir = await makeTempDir();
    const outfile = path.join(dir, "hopper");

    await compileBinaries(["--outfile", outfile]);

    const runBinary = (
      args: string[],
      options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
    ) =>
      Bun.spawnSync([outfile, ...args], {
        cwd: options.cwd,
        env: options.env,
        stdout: "pipe",
        stderr: "pipe",
      });

    const versionProc = runBinary(["--version"]);

    expect(versionProc.exitCode).toBe(0);
    expect(JSON.parse(versionProc.stdout.toString())).toEqual({
      ok: true,
      data: {
        type: "version",
        name: "hopper",
        version: cliPkg.version,
      },
    });

    const helpProc = runBinary(["--help"]);

    expect(helpProc.exitCode).toBe(0);
    const helpRaw = helpProc.stdout.toString();
    expect(helpRaw).toContain(`hopper v${cliPkg.version}`);
    expect(helpRaw).toContain(cliPkg.description);
    expect(helpRaw).toContain("setup");
    expect(helpRaw).toContain("init");

    const bareProc = runBinary([]);

    expect(bareProc.exitCode).toBe(0);
    expect(bareProc.stdout.toString()).toBe(helpRaw);

    const stubBinDir = path.join(dir, "stub-bin");
    await mkdir(stubBinDir, { recursive: true });

    const stubAgyPath = path.join(stubBinDir, "agy");
    await writeFile(stubAgyPath, createStubAgyScript(), "utf-8");
    await chmod(stubAgyPath, 0o755);

    const runInitSmoke = async (
      repoName: string,
      initArgs: string[],
      expectedDefaultPipeline: (typeof EXPECTED_STARTER_PIPELINE_NAMES)[number]
    ): Promise<void> => {
      const repoDir = path.join(dir, repoName);
      await mkdir(repoDir, { recursive: true });

      const gitInitProc = Bun.spawnSync(["git", "init"], {
        cwd: repoDir,
        stdout: "pipe",
        stderr: "pipe",
      });

      expect(gitInitProc.exitCode).toBe(0);

      const initProc = runBinary(initArgs, {
        cwd: repoDir,
        env: {
          ...process.env,
          PATH: `${stubBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
        },
      });

      expect(initProc.exitCode).toBe(0);

      const hopperConfigRaw = await readFile(
        path.join(repoDir, "hopper.json"),
        "utf-8"
      );

      expect(hopperConfigRaw).toContain(STUB_AGY_MODEL_SLUG);
      expect(() => {
        JSON.parse(hopperConfigRaw);
      }).not.toThrow();

      const promptContents = await Promise.all(
        EXPECTED_STARTER_PROMPT_PATHS.map(
          async (relativePromptPath) =>
            await readFile(path.join(repoDir, relativePromptPath), "utf-8")
        )
      );

      for (const promptContent of promptContents) {
        expect(promptContent.trim().length).toBeGreaterThan(0);
        expect(promptContent).toMatch(MARKDOWN_HEADING_PATTERN);
        expect(promptContent).not.toMatch(HTML_RENDERED_MARKDOWN_PATTERN);
      }

      const loaded = await loadHopperConfig({ cwd: repoDir });
      expect(loaded.ok).toBe(true);

      if (!loaded.ok) {
        throw new Error(
          `Expected scaffolded hopper.json to validate: ${JSON.stringify(loaded.issues)}`
        );
      }

      expect(loaded.config.defaultPipeline).toBe(expectedDefaultPipeline);
      expect(Object.keys(loaded.config.pipelines)).toEqual([
        ...EXPECTED_STARTER_PIPELINE_NAMES,
      ]);

      for (const pipelineName of EXPECTED_STARTER_PIPELINE_NAMES) {
        expect(JSON.stringify(loaded.config.pipelines[pipelineName])).toContain(
          STUB_AGY_MODEL_SLUG
        );
      }

      const location = {
        projectRoot: loaded.projectRoot,
        configPath: loaded.configPath,
      };

      const selected = selectHopperPipeline(loaded.config, location);
      expect(selected.ok).toBe(true);

      if (!selected.ok) {
        throw new Error(
          `Expected default pipeline to select: ${JSON.stringify(selected.issues)}`
        );
      }

      expect(selected.selectedPipelineName).toBe(expectedDefaultPipeline);

      const preflight = await runPromptFilesystemPreflight(
        loaded.config,
        location
      );

      expect(preflight.ok).toBe(true);

      if (!preflight.ok) {
        throw new Error(
          `Expected prompt filesystem preflight to succeed: ${JSON.stringify(preflight.issues)}`
        );
      }

      expect(preflight.promptSnapshot.size).toBe(
        EXPECTED_STARTER_PROMPT_PATHS.length
      );

      for (const relativePromptPath of EXPECTED_STARTER_PROMPT_PATHS) {
        const snapshotContent =
          preflight.promptSnapshot.get(relativePromptPath);

        expect(snapshotContent).toBeDefined();
        expect(snapshotContent).toMatch(MARKDOWN_HEADING_PATTERN);
        expect(snapshotContent).not.toMatch(HTML_RENDERED_MARKDOWN_PATTERN);
      }
    };

    await runInitSmoke(
      "smoke-repo-isolated",
      ["init", "--yes"],
      "implement-and-ship-isolated"
    );
    await runInitSmoke(
      "smoke-repo-shared",
      ["init", "--yes", "--default-pipeline", "shared"],
      "implement-and-ship-shared"
    );
  }, 30_000);
});
