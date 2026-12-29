import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  detectStarterWorkspaceSetup,
  STARTER_WORKSPACE_SETUP_TIMEOUT_SECONDS,
} from "./workspace-setup.ts";

const withTempDir = async (
  run: (dir: string) => Promise<void>
): Promise<void> => {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), "hopper-starter-workspace-setup-")
  );

  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("detectStarterWorkspaceSetup", () => {
  it("exports the 300-second default setup command timeout", () => {
    expect(STARTER_WORKSPACE_SETUP_TIMEOUT_SECONDS).toBe(300);
  });

  it("detects each supported lockfile and bare package.json with timeoutSeconds: 300", async () => {
    const cases: {
      filename: string;
      expectedCommand: string;
    }[] = [
      {
        filename: "bun.lock",
        expectedCommand: "bun install --frozen-lockfile",
      },
      {
        filename: "bun.lockb",
        expectedCommand: "bun install --frozen-lockfile",
      },
      {
        filename: "pnpm-lock.yaml",
        expectedCommand: "pnpm install --frozen-lockfile",
      },
      {
        filename: "yarn.lock",
        expectedCommand: "yarn install --frozen-lockfile",
      },
      { filename: "package-lock.json", expectedCommand: "npm ci" },
      { filename: "package.json", expectedCommand: "bun install" },
    ];

    await Promise.all(
      cases.map(async (testCase) => {
        await withTempDir(async (dir) => {
          await writeFile(path.join(dir, testCase.filename), "", "utf-8");

          const result = await detectStarterWorkspaceSetup(dir);

          expect(result).toEqual({
            setup: {
              mode: "command",
              command: testCase.expectedCommand,
              timeoutSeconds: 300,
            },
            detectedFile: testCase.filename,
          });
        });
      })
    );
  });

  it("returns mode none when no lockfile or package.json exists", async () => {
    await withTempDir(async (dir) => {
      const result = await detectStarterWorkspaceSetup(dir);

      expect(result).toEqual({
        setup: { mode: "none" },
        detectedFile: null,
      });
    });
  });

  const priorityCases: {
    name: string;
    files: string[];
    expectedFile: string;
    expectedCommand: string;
  }[] = [
    {
      name: "bun.lock beats bun.lockb, pnpm-lock.yaml, yarn.lock, package-lock.json, package.json",
      files: [
        "bun.lock",
        "bun.lockb",
        "pnpm-lock.yaml",
        "yarn.lock",
        "package-lock.json",
        "package.json",
      ],
      expectedFile: "bun.lock",
      expectedCommand: "bun install --frozen-lockfile",
    },
    {
      name: "bun.lockb beats pnpm-lock.yaml, yarn.lock, package-lock.json, package.json",
      files: [
        "bun.lockb",
        "pnpm-lock.yaml",
        "yarn.lock",
        "package-lock.json",
        "package.json",
      ],
      expectedFile: "bun.lockb",
      expectedCommand: "bun install --frozen-lockfile",
    },
    {
      name: "pnpm-lock.yaml beats yarn.lock, package-lock.json, package.json",
      files: [
        "pnpm-lock.yaml",
        "yarn.lock",
        "package-lock.json",
        "package.json",
      ],
      expectedFile: "pnpm-lock.yaml",
      expectedCommand: "pnpm install --frozen-lockfile",
    },
    {
      name: "yarn.lock beats package-lock.json and package.json",
      files: ["yarn.lock", "package-lock.json", "package.json"],
      expectedFile: "yarn.lock",
      expectedCommand: "yarn install --frozen-lockfile",
    },
    {
      name: "package-lock.json beats bare package.json",
      files: ["package-lock.json", "package.json"],
      expectedFile: "package-lock.json",
      expectedCommand: "npm ci",
    },
  ];

  it.each(priorityCases)(
    "follows strict priority order: $name",
    async ({ files, expectedFile, expectedCommand }) => {
      const present = new Set(
        files.map((filename) => path.join("/repo", filename))
      );

      const result = await detectStarterWorkspaceSetup("/repo", {
        fileExists: async (filePath) =>
          await Promise.resolve(present.has(filePath)),
      });

      expect(result).toEqual({
        setup: {
          mode: "command",
          command: expectedCommand,
          timeoutSeconds: 300,
        },
        detectedFile: expectedFile,
      });
    }
  );

  it("ignores directories that share a lockfile name and falls through to the next matching file", async () => {
    await withTempDir(async (dir) => {
      await mkdir(path.join(dir, "bun.lock"));
      await writeFile(path.join(dir, "package.json"), "{}", "utf-8");

      const result = await detectStarterWorkspaceSetup(dir);

      expect(result).toEqual({
        setup: {
          mode: "command",
          command: "bun install",
          timeoutSeconds: 300,
        },
        detectedFile: "package.json",
      });
    });
  });
});
