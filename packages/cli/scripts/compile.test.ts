import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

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

  it("compiles a local standalone binary and verifies --version, --help, and bare invocation", async () => {
    const dir = await makeTempDir();
    const outfile = path.join(dir, "hopper");

    await compileBinaries(["--outfile", outfile]);

    const runBinary = (args: string[]) =>
      Bun.spawnSync([outfile, ...args], {
        stdout: "pipe",
        stderr: "pipe",
      });

    const expectedHelp = {
      ok: true,
      data: {
        type: "help",
        cliName: "hopper",
        version: cliPkg.version,
        path: [],
        text: `hopper v${cliPkg.version}\n${cliPkg.description}`,
      },
    };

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
    expect(JSON.parse(helpProc.stdout.toString())).toEqual(expectedHelp);

    const bareProc = runBinary([]);

    expect(bareProc.exitCode).toBe(0);
    expect(JSON.parse(bareProc.stdout.toString())).toEqual(expectedHelp);
  }, 30_000);
});
