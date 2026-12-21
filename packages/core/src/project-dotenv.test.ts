import { afterEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  findGitRoot,
  parseDotenv,
  readProjectDotenvToken,
  resolveProjectDotenvPath,
} from "./project-dotenv.ts";

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hopper-dotenv-test-"));
  tempDirs.push(dir);

  return dir;
};

const expectRejection = async (promise: Promise<unknown>): Promise<Error> => {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }

  throw new Error("Expected promise to reject");
};

afterEach(async () => {
  const dirsToRemove = tempDirs.splice(0);
  await Promise.all(
    dirsToRemove.map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    })
  );
});

describe("parseDotenv", () => {
  it("parses blank lines, comments, export prefix, quotes, escapes, inline comments, and last-wins duplicates without mutating process.env", () => {
    const beforeEnv = { ...process.env };
    const dollar = "$";
    const noInterpLiteral = `${dollar}{HOME}/path`;

    const input = [
      "",
      "   # full line comment",
      "HOPPER_GH_TOKEN=first_value # trailing comment",
      "export HOPPER_GH_TOKEN = second_value   # override with export",
      "SINGLE='literal \\n value # not a comment'",
      'DOUBLE="line1\\nline2\\t\\"quoted\\"\\\\end\\r" # comment after quote',
      "HASH_IN_VALUE=abc#def",
      `NO_INTERP=${noInterpLiteral}`,
      "EMPTY=",
      "INVALID_LINE_WITHOUT_EQUALS",
      "   ",
    ].join("\n");

    const parsed = parseDotenv(input);

    expect(Object.fromEntries(parsed)).toEqual({
      HOPPER_GH_TOKEN: "second_value",
      SINGLE: "literal \\n value # not a comment",
      DOUBLE: 'line1\nline2\t"quoted"\\end\r',
      HASH_IN_VALUE: "abc#def",
      NO_INTERP: noInterpLiteral,
      EMPTY: "",
    });
    expect(process.env).toEqual(beforeEnv);
  });

  it("handles CRLF line endings and UTF-8 BOM", () => {
    const input = "\uFEFFHOPPER_GH_TOKEN=ghp_crlf123\r\nOTHER=ok\r\n";
    expect(Object.fromEntries(parseDotenv(input))).toEqual({
      HOPPER_GH_TOKEN: "ghp_crlf123",
      OTHER: "ok",
    });
  });
});

describe("project .env discovery and token reading", () => {
  it("walks upward from nested cwd to find a .git directory and reads <git-root>/.env", async () => {
    const root = await makeTempDir();
    const nested = path.join(root, "packages", "app", "src");
    await mkdir(path.join(root, ".git"), { recursive: true });
    await mkdir(nested, { recursive: true });
    await writeFile(
      path.join(root, ".env"),
      "HOPPER_GH_TOKEN=ghp_fromGitRoot123\n"
    );

    expect(await findGitRoot(nested)).toBe(root);
    expect(await resolveProjectDotenvPath(nested)).toBe(
      path.join(root, ".env")
    );
    expect(await readProjectDotenvToken({ cwd: nested })).toBe(
      "ghp_fromGitRoot123"
    );
  });

  it("supports .git files for worktrees and submodules", async () => {
    const worktreeRoot = await makeTempDir();
    const nested = path.join(worktreeRoot, "subdir");
    await mkdir(nested, { recursive: true });
    await writeFile(
      path.join(worktreeRoot, ".git"),
      "gitdir: /some/repo/.git/worktrees/feature\n"
    );
    await writeFile(
      path.join(worktreeRoot, ".env"),
      'export HOPPER_GH_TOKEN="ghp_worktreeToken456"\n'
    );

    expect(await findGitRoot(nested)).toBe(worktreeRoot);
    expect(await readProjectDotenvToken({ cwd: nested })).toBe(
      "ghp_worktreeToken456"
    );
  });

  it("falls back to <cwd>/.env when not inside a git repository", async () => {
    const dir = await makeTempDir();
    await writeFile(
      path.join(dir, ".env"),
      "HOPPER_GH_TOKEN='ghp_nonGitFallback789'\n"
    );

    expect(await findGitRoot(dir)).toBeNull();
    expect(await resolveProjectDotenvPath(dir)).toBe(path.join(dir, ".env"));
    expect(await readProjectDotenvToken({ cwd: dir })).toBe(
      "ghp_nonGitFallback789"
    );
  });

  it("reads only HOPPER_GH_TOKEN and ignores GH_TOKEN and GITHUB_TOKEN in .env", async () => {
    const dir = await makeTempDir();
    await writeFile(
      path.join(dir, ".env"),
      [
        "GH_TOKEN=ghp_shouldBeIgnored1",
        "GITHUB_TOKEN=ghp_shouldBeIgnored2",
      ].join("\n")
    );

    expect(await readProjectDotenvToken({ cwd: dir })).toBeNull();
  });

  it("silently ignores missing .env and treats whitespace-only HOPPER_GH_TOKEN as unset", async () => {
    const dir = await makeTempDir();
    expect(await readProjectDotenvToken({ cwd: dir })).toBeNull();

    await writeFile(path.join(dir, ".env"), 'HOPPER_GH_TOKEN="   "\n');
    expect(await readProjectDotenvToken({ cwd: dir })).toBeNull();
  });

  it("throws an error naming the .env file when it exists but is unreadable", async () => {
    const dir = await makeTempDir();
    const envPath = path.join(dir, ".env");
    await writeFile(envPath, "HOPPER_GH_TOKEN=ghp_unreadable123\n");
    await chmod(envPath, 0o000);

    try {
      const error = await expectRejection(readProjectDotenvToken({ cwd: dir }));
      expect(String(error)).toContain(envPath);
    } finally {
      await chmod(envPath, 0o600);
    }
  });
});
