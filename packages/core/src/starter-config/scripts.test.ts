import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { detectStarterConfigScripts } from "./scripts.ts";

const withTempDir = async (
  run: (dir: string) => Promise<void>
): Promise<void> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hopper-starter-scripts-"));

  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("detectStarterConfigScripts", () => {
  it("detects fix+check, typecheck, and test scripts and composes finalChecksCommand with no warnings", async () => {
    await withTempDir(async (dir) => {
      await writeFile(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "sample",
          scripts: {
            fix: "ultracite fix",
            check: "ultracite check",
            typecheck: "tsc --noEmit",
            test: "bun test",
          },
        }),
        "utf-8"
      );

      const result = await detectStarterConfigScripts(dir);

      expect(result).toEqual({
        packageJson: {
          status: "ok",
          packageJsonPath: path.join(dir, "package.json"),
        },
        scripts: {
          check: {
            command: "bun run fix && bun run check",
            source: "detected",
            matchedScripts: ["fix", "check"],
          },
          typecheck: {
            command: "bun run typecheck",
            source: "detected",
            matchedScripts: ["typecheck"],
          },
          test: {
            command: "bun run test",
            source: "detected",
            matchedScripts: ["test"],
          },
          finalChecksCommand:
            "bun run fix && bun run check && bun run typecheck && bun run test",
        },
        warnings: [],
      });
    });
  });

  it("follows exact precedence for check, typecheck, and test slots", async () => {
    const cases: {
      name: string;
      scripts: Record<string, string>;
      expectedCheck: {
        command: string;
        source: "detected" | "fallback";
        matchedScripts: string[];
      };
      expectedTypecheck: {
        command: string;
        source: "detected" | "fallback";
        matchedScripts: string[];
      };
      expectedTest: {
        command: string;
        source: "detected" | "fallback";
        matchedScripts: string[];
      };
      expectedWarningCount: number;
    }[] = [
      {
        name: "fix+check beats check:fix+check and lint",
        scripts: {
          fix: "ultracite fix",
          "check:fix": "biome check --write",
          check: "ultracite check",
          "lint:fix": "eslint --fix",
          lint: "eslint .",
          typecheck: "tsc --noEmit",
          "type-check": "tsc --noEmit",
          test: "turbo run test",
        },
        expectedCheck: {
          command: "bun run fix && bun run check",
          source: "detected",
          matchedScripts: ["fix", "check"],
        },
        expectedTypecheck: {
          command: "bun run typecheck",
          source: "detected",
          matchedScripts: ["typecheck"],
        },
        expectedTest: {
          command: "bun run test",
          source: "detected",
          matchedScripts: ["test"],
        },
        expectedWarningCount: 0,
      },
      {
        name: "check:fix+check and type-check",
        scripts: {
          "check:fix": "biome check --write",
          check: "biome check",
          "type-check": "tsc --noEmit",
          "check-types": "tsc --noEmit",
        },
        expectedCheck: {
          command: "bun run check:fix && bun run check",
          source: "detected",
          matchedScripts: ["check:fix", "check"],
        },
        expectedTypecheck: {
          command: "bun run type-check",
          source: "detected",
          matchedScripts: ["type-check"],
        },
        expectedTest: {
          command: "bun test",
          source: "fallback",
          matchedScripts: [],
        },
        expectedWarningCount: 0,
      },
      {
        name: "check only and check-types",
        scripts: {
          check: "biome check",
          "lint:fix": "eslint --fix",
          lint: "eslint .",
          "check-types": "tsc --noEmit",
        },
        expectedCheck: {
          command: "bun run check",
          source: "detected",
          matchedScripts: ["check"],
        },
        expectedTypecheck: {
          command: "bun run check-types",
          source: "detected",
          matchedScripts: ["check-types"],
        },
        expectedTest: {
          command: "bun test",
          source: "fallback",
          matchedScripts: [],
        },
        expectedWarningCount: 0,
      },
      {
        name: "lint:fix+lint with fallback typecheck",
        scripts: {
          "lint:fix": "eslint --fix",
          lint: "eslint .",
          test: "bun test",
        },
        expectedCheck: {
          command: "bun run lint:fix && bun run lint",
          source: "detected",
          matchedScripts: ["lint:fix", "lint"],
        },
        expectedTypecheck: {
          command: "bun run typecheck",
          source: "fallback",
          matchedScripts: [],
        },
        expectedTest: {
          command: "bun run test",
          source: "detected",
          matchedScripts: ["test"],
        },
        expectedWarningCount: 1,
      },
      {
        name: "lint only with fallback typecheck and fallback test",
        scripts: {
          lint: "oxlint .",
        },
        expectedCheck: {
          command: "bun run lint",
          source: "detected",
          matchedScripts: ["lint"],
        },
        expectedTypecheck: {
          command: "bun run typecheck",
          source: "fallback",
          matchedScripts: [],
        },
        expectedTest: {
          command: "bun test",
          source: "fallback",
          matchedScripts: [],
        },
        expectedWarningCount: 1,
      },
      {
        name: "all fallbacks warn only for check and typecheck, never test",
        scripts: {
          build: "bun run compile",
        },
        expectedCheck: {
          command: "bun run check",
          source: "fallback",
          matchedScripts: [],
        },
        expectedTypecheck: {
          command: "bun run typecheck",
          source: "fallback",
          matchedScripts: [],
        },
        expectedTest: {
          command: "bun test",
          source: "fallback",
          matchedScripts: [],
        },
        expectedWarningCount: 2,
      },
    ];

    await Promise.all(
      cases.map(async (testCase) => {
        const result = await detectStarterConfigScripts("/repo", {
          readFile: async () =>
            await Promise.resolve(
              JSON.stringify({ scripts: testCase.scripts })
            ),
        });

        expect(result.packageJson.status).toBe("ok");
        expect(result.scripts.check).toEqual(testCase.expectedCheck);
        expect(result.scripts.typecheck).toEqual(testCase.expectedTypecheck);
        expect(result.scripts.test).toEqual(testCase.expectedTest);
        expect(result.scripts.finalChecksCommand).toBe(
          `${testCase.expectedCheck.command} && ${testCase.expectedTypecheck.command} && ${testCase.expectedTest.command}`
        );
        expect(result.warnings).toHaveLength(testCase.expectedWarningCount);
      })
    );
  });

  it("ignores blank and non-string script entries", async () => {
    const result = await detectStarterConfigScripts("/repo", {
      readFile: async () =>
        await Promise.resolve(
          JSON.stringify({
            scripts: {
              fix: "   ",
              check: "\t\n",
              lint: 42,
              typecheck: "",
              "type-check": "tsc --noEmit",
              test: "   ",
            },
          })
        ),
    });

    expect(result.packageJson.status).toBe("ok");
    expect(result.scripts.check).toEqual({
      command: "bun run check",
      source: "fallback",
      matchedScripts: [],
    });
    expect(result.scripts.typecheck).toEqual({
      command: "bun run type-check",
      source: "detected",
      matchedScripts: ["type-check"],
    });
    expect(result.scripts.test).toEqual({
      command: "bun test",
      source: "fallback",
      matchedScripts: [],
    });
    expect(result.warnings).toHaveLength(1);
  });

  it("handles missing package.json gracefully with fallback commands and warning", async () => {
    await withTempDir(async (dir) => {
      const result = await detectStarterConfigScripts(dir);

      expect(result.packageJson).toEqual({
        status: "missing",
        packageJsonPath: path.join(dir, "package.json"),
      });
      expect(result.scripts).toEqual({
        check: {
          command: "bun run check",
          source: "fallback",
          matchedScripts: [],
        },
        typecheck: {
          command: "bun run typecheck",
          source: "fallback",
          matchedScripts: [],
        },
        test: {
          command: "bun test",
          source: "fallback",
          matchedScripts: [],
        },
        finalChecksCommand: "bun run check && bun run typecheck && bun test",
      });
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("package.json");
      expect(result.warnings[0]).toContain("`checks`");
      expect(result.warnings[0]).toContain("`final-checks`");
    });
  });

  it("handles unreadable package.json gracefully without throwing", async () => {
    const result = await detectStarterConfigScripts("/repo", {
      readFile: async () =>
        await Promise.reject(
          Object.assign(new Error("EACCES: permission denied"), {
            code: "EACCES",
          })
        ),
    });

    expect(result.packageJson).toEqual({
      status: "unreadable",
      packageJsonPath: path.join("/repo", "package.json"),
      detail: "EACCES: permission denied",
    });
    expect(result.scripts.finalChecksCommand).toBe(
      "bun run check && bun run typecheck && bun test"
    );
    expect(result.warnings).toHaveLength(1);
  });

  it("handles malformed JSON, non-object top-level JSON, and non-object scripts field gracefully", async () => {
    const malformedInputs = [
      "{ not valid json",
      "[]",
      "null",
      JSON.stringify({ scripts: ["bun test"] }),
    ];

    await Promise.all(
      malformedInputs.map(async (raw) => {
        const result = await detectStarterConfigScripts("/repo", {
          readFile: async () => await Promise.resolve(raw),
        });

        expect(result.packageJson.status).toBe("malformed");
        expect(result.scripts.finalChecksCommand).toBe(
          "bun run check && bun run typecheck && bun test"
        );
        expect(result.warnings).toHaveLength(1);
      })
    );
  });

  it("treats valid package.json without a scripts field as ok with fallback warnings", async () => {
    const result = await detectStarterConfigScripts("/repo", {
      readFile: async () =>
        await Promise.resolve(JSON.stringify({ name: "no-scripts" })),
    });

    expect(result.packageJson.status).toBe("ok");
    expect(result.scripts.finalChecksCommand).toBe(
      "bun run check && bun run typecheck && bun test"
    );
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings[0]).toContain("`checks`");
    expect(result.warnings[0]).toContain("`final-checks`");
    expect(result.warnings[0]).not.toContain("`check` step");
    expect(result.warnings[1]).toContain("`checks`");
    expect(result.warnings[1]).toContain("`final-checks`");
    expect(result.warnings[1]).not.toContain("`typecheck` step");
  });
});
