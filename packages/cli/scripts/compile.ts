#!/usr/bin/env bun
import { mkdir } from "node:fs/promises";
import path from "node:path";

export const SUPPORTED_TARGETS = [
  "darwin-arm64",
  "darwin-x64",
  "linux-x64",
  "linux-arm64",
] as const;

export type CompileTarget = (typeof SUPPORTED_TARGETS)[number];

const BUN_TARGET_MAP: Record<CompileTarget, string> = {
  "darwin-arm64": "bun-darwin-arm64",
  "darwin-x64": "bun-darwin-x64-baseline",
  "linux-x64": "bun-linux-x64",
  "linux-arm64": "bun-linux-arm64",
};

const BASE_COMPILE_ARGS = [
  "build",
  "--compile",
  "--minify",
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
] as const;

export type CompileSelection =
  | { kind: "host"; outfile?: string }
  | { kind: "target"; target: CompileTarget; outfile?: string }
  | { kind: "all" };

export interface CompileEnvironment {
  entryPath: string;
  defaultOutDir: string;
  hostPlatform: NodeJS.Platform;
}

export interface CompileJob {
  target: CompileTarget | "host";
  bunArgs: string[];
  outfile: string;
  shouldAdHocSign: boolean;
}

export type CommandRunner = (cmd: string[]) => Promise<void> | void;

const isSupportedTarget = (value: string): value is CompileTarget =>
  SUPPORTED_TARGETS.some((candidate) => candidate === value);

interface ParsedFlagValue {
  value: string;
  nextIndex: number;
}

const parseFlagValue = (
  argv: readonly string[],
  index: number,
  flag: string
): ParsedFlagValue => {
  const current = argv[index];

  if (current !== undefined && current.startsWith(`${flag}=`)) {
    const inlineValue = current.slice(flag.length + 1);

    if (inlineValue.length === 0) {
      throw new Error(`Missing value for ${flag}`);
    }

    return { value: inlineValue, nextIndex: index };
  }

  const nextValue = argv[index + 1];

  if (nextValue === undefined || nextValue.startsWith("-")) {
    throw new Error(`Missing value for ${flag}`);
  }

  return { value: nextValue, nextIndex: index + 1 };
};

export const parseCompileArgs = (argv: readonly string[]): CompileSelection => {
  let all = false;
  let target: CompileTarget | undefined;
  let outfile: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];

    if (arg === undefined) {
      continue;
    }

    if (arg === "--all") {
      all = true;
      continue;
    }

    if (arg === "--target" || arg.startsWith("--target=")) {
      const parsed = parseFlagValue(argv, i, "--target");

      if (!isSupportedTarget(parsed.value)) {
        throw new Error(
          `Unsupported target "${parsed.value}". Supported targets: ${SUPPORTED_TARGETS.join(", ")}`
        );
      }

      target = parsed.value;
      i = parsed.nextIndex;
      continue;
    }

    if (arg === "--outfile" || arg.startsWith("--outfile=")) {
      const parsed = parseFlagValue(argv, i, "--outfile");
      outfile = parsed.value;
      i = parsed.nextIndex;
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  if (all) {
    if (target !== undefined) {
      throw new Error("Cannot combine --all with --target");
    }

    if (outfile !== undefined) {
      throw new Error("Cannot combine --all with --outfile");
    }

    return { kind: "all" };
  }

  if (target !== undefined) {
    return outfile === undefined
      ? { kind: "target", target }
      : { kind: "target", target, outfile };
  }

  return outfile === undefined ? { kind: "host" } : { kind: "host", outfile };
};

const buildTargetJob = (
  target: CompileTarget,
  outfile: string,
  env: CompileEnvironment
): CompileJob => ({
  target,
  outfile,
  shouldAdHocSign:
    env.hostPlatform === "darwin" && target.startsWith("darwin-"),
  bunArgs: [
    ...BASE_COMPILE_ARGS,
    `--target=${BUN_TARGET_MAP[target]}`,
    env.entryPath,
    "--outfile",
    outfile,
  ],
});

const resolveOutfile = (
  env: CompileEnvironment,
  defaultFilename: string,
  override?: string
): string =>
  override === undefined
    ? path.join(env.defaultOutDir, defaultFilename)
    : path.resolve(override);

export const resolveCompileJobs = (
  selection: CompileSelection,
  env: CompileEnvironment
): CompileJob[] => {
  if (selection.kind === "all") {
    return SUPPORTED_TARGETS.map((target) =>
      buildTargetJob(target, resolveOutfile(env, `hopper-${target}`), env)
    );
  }

  if (selection.kind === "target") {
    const outfile = resolveOutfile(
      env,
      `hopper-${selection.target}`,
      selection.outfile
    );

    return [buildTargetJob(selection.target, outfile, env)];
  }

  const outfile = resolveOutfile(env, "hopper", selection.outfile);

  return [
    {
      target: "host",
      outfile,
      shouldAdHocSign: env.hostPlatform === "darwin",
      bunArgs: [...BASE_COMPILE_ARGS, env.entryPath, "--outfile", outfile],
    },
  ];
};

const defaultCompileEnvironment = (): CompileEnvironment => {
  const packageDir = path.resolve(import.meta.dir, "..");

  return {
    entryPath: path.join(packageDir, "src/index.ts"),
    defaultOutDir: path.join(packageDir, "dist"),
    hostPlatform: process.platform,
  };
};

const defaultRunCommand: CommandRunner = async (cmd) => {
  const proc = Bun.spawn(cmd, {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });

  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    throw new Error(
      `Command failed with exit code ${exitCode}: ${cmd.join(" ")}`
    );
  }
};

export interface CompileOptions {
  env?: CompileEnvironment;
  runCommand?: CommandRunner;
}

const runCompileJob = async (
  job: CompileJob,
  runCommand: CommandRunner
): Promise<void> => {
  await mkdir(path.dirname(job.outfile), { recursive: true });
  await runCommand(["bun", ...job.bunArgs]);

  if (job.shouldAdHocSign) {
    await runCommand(["codesign", "--force", "--sign", "-", job.outfile]);
  }
};

export const compileBinaries = async (
  argv: readonly string[],
  options: CompileOptions = {}
): Promise<CompileJob[]> => {
  const selection = parseCompileArgs(argv);
  const env = options.env ?? defaultCompileEnvironment();
  const runCommand = options.runCommand ?? defaultRunCommand;
  const jobs = resolveCompileJobs(selection, env);

  await Promise.all(
    jobs.map(async (job) => {
      await runCompileJob(job, runCommand);
    })
  );

  return jobs;
};

if (import.meta.main) {
  await compileBinaries(process.argv.slice(2));
}
