import { afterEach, describe, expect, it } from "bun:test";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  clearGitHubToken,
  CredentialsStoreError,
  readCredentialsStore,
  resolveCredentialsStorePath,
  saveGitHubToken,
  writeCredentialsStore,
} from "./credentials-store.ts";

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hopper-creds-test-"));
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

describe("resolveCredentialsStorePath", () => {
  it("uses XDG_DATA_HOME when it is non-empty and absolute", () => {
    const resolved = resolveCredentialsStorePath({
      env: { XDG_DATA_HOME: "/custom/xdg-data" },
      homeDir: "/home/grace",
    });

    expect(resolved).toBe("/custom/xdg-data/hopper/credentials.json");
  });

  it("falls back to ~/.local/share/hopper/credentials.json when XDG_DATA_HOME is unset, empty, whitespace, or relative", () => {
    const fallback = "/home/grace/.local/share/hopper/credentials.json";

    expect(
      resolveCredentialsStorePath({ env: {}, homeDir: "/home/grace" })
    ).toBe(fallback);
    expect(
      resolveCredentialsStorePath({
        env: { XDG_DATA_HOME: "" },
        homeDir: "/home/grace",
      })
    ).toBe(fallback);
    expect(
      resolveCredentialsStorePath({
        env: { XDG_DATA_HOME: "   " },
        homeDir: "/home/grace",
      })
    ).toBe(fallback);
    expect(
      resolveCredentialsStorePath({
        env: { XDG_DATA_HOME: "relative/data" },
        homeDir: "/home/grace",
      })
    ).toBe(fallback);
  });
});

describe("Credentials Store persistence", () => {
  it("treats a missing credentials file as null without error", async () => {
    const dir = await makeTempDir();

    const result = await readCredentialsStore({
      env: { XDG_DATA_HOME: dir },
    });

    expect(result).toBeNull();
  });

  it("writes atomically with 0o700 directory and 0o600 file permissions and reads back", async () => {
    const dir = await makeTempDir();
    const xdgDir = path.join(dir, "xdg");

    const filePath = await saveGitHubToken("  ghp_secretTokenValue123456  ", {
      env: { XDG_DATA_HOME: xdgDir },
    });

    expect(filePath).toBe(path.join(xdgDir, "hopper", "credentials.json"));

    const parentStats = await stat(path.dirname(filePath));
    const fileStats = await stat(filePath);

    expect(parentStats.mode % 0o1000).toBe(0o700);
    expect(fileStats.mode % 0o1000).toBe(0o600);

    const store = await readCredentialsStore({
      env: { XDG_DATA_HOME: xdgDir },
    });

    expect(store).toEqual({
      version: 1,
      github: { token: "ghp_secretTokenValue123456" },
    });
  });

  it("preserves unknown top-level keys and providers on read-modify-write", async () => {
    const dir = await makeTempDir();

    const filePath = await writeCredentialsStore(
      {
        version: 1,
        providers: {
          acme: { apiKey: "acme-key-1" },
        },
        futureFlag: { enabled: true },
      },
      { env: { XDG_DATA_HOME: dir } }
    );

    await saveGitHubToken("ghp_newTokenValue987654", { filePath });

    const updated = await readCredentialsStore({ filePath });
    expect(updated).toEqual({
      version: 1,
      github: { token: "ghp_newTokenValue987654" },
      providers: {
        acme: { apiKey: "acme-key-1" },
      },
      futureFlag: { enabled: true },
    });
  });

  it("deletes credentials.json when clearing github leaves no providers or unknown keys", async () => {
    const dir = await makeTempDir();

    const filePath = await saveGitHubToken("ghp_toClear123456", {
      env: { XDG_DATA_HOME: dir },
    });

    const cleared = await clearGitHubToken({ filePath });
    expect(cleared).toEqual({
      cleared: true,
      deletedFile: true,
      filePath,
    });

    expect(await readCredentialsStore({ filePath })).toBeNull();

    const parentStats = await stat(path.dirname(filePath));
    expect(parentStats.isDirectory()).toBe(true);

    const secondClear = await clearGitHubToken({ filePath });
    expect(secondClear).toEqual({
      cleared: false,
      deletedFile: false,
      filePath,
    });
  });

  it("retains credentials.json when clearing github leaves providers or unknown keys", async () => {
    const dir = await makeTempDir();

    const filePath = await writeCredentialsStore(
      {
        version: 1,
        github: { token: "ghp_toClearWithExtra123" },
        extraField: "keep-me",
      },
      { env: { XDG_DATA_HOME: dir } }
    );

    const cleared = await clearGitHubToken({ filePath });
    expect(cleared).toEqual({
      cleared: true,
      deletedFile: false,
      filePath,
    });

    const remaining = await readCredentialsStore({ filePath });
    expect(remaining).toEqual({
      version: 1,
      extraField: "keep-me",
    });

    const raw = await readFile(filePath, "utf-8");
    expect(raw).not.toContain("ghp_toClearWithExtra123");

    const providersPath = path.join(dir, "providers-creds.json");
    await writeCredentialsStore(
      {
        version: 1,
        github: { token: "ghp_toClearWithProvider123" },
        providers: { acme: { apiKey: "acme-secret-1" } },
      },
      { filePath: providersPath }
    );

    const clearedWithProviders = await clearGitHubToken({
      filePath: providersPath,
    });

    expect(clearedWithProviders).toEqual({
      cleared: true,
      deletedFile: false,
      filePath: providersPath,
    });
    expect(await readCredentialsStore({ filePath: providersPath })).toEqual({
      version: 1,
      providers: { acme: { apiKey: "acme-secret-1" } },
    });
  });

  it("warns with chmod 600 <path> on loose permissions and continues reading", async () => {
    const dir = await makeTempDir();

    const filePath = await saveGitHubToken("ghp_loosePermToken12345", {
      env: { XDG_DATA_HOME: dir },
    });

    await chmod(filePath, 0o644);

    const warnings: string[] = [];

    const store = await readCredentialsStore({
      filePath,
      onWarning: (message) => {
        warnings.push(message);
      },
    });

    expect(store).toEqual({
      version: 1,
      github: { token: "ghp_loosePermToken12345" },
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`chmod 600 ${filePath}`);
    expect(warnings[0]).not.toContain("ghp_loosePermToken12345");
  });

  it("hard-fails naming the file path on malformed JSON, unsupported version, or schema errors without leaking tokens", async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, "credentials.json");

    await writeFile(filePath, "{ not valid json", { mode: 0o600 });

    const malformedError = await expectRejection(
      readCredentialsStore({ filePath })
    );

    expect(malformedError).toBeInstanceOf(CredentialsStoreError);
    expect(String(malformedError)).toContain(filePath);

    await writeFile(
      filePath,
      JSON.stringify({ version: 2, github: { token: "ghp_secretV2Token999" } }),
      { mode: 0o600 }
    );

    const versionError = await expectRejection(
      readCredentialsStore({ filePath })
    );

    expect(versionError).toBeInstanceOf(CredentialsStoreError);

    const versionMessage =
      versionError instanceof Error
        ? versionError.message
        : String(versionError);

    expect(versionMessage).toContain(filePath);
    expect(versionMessage).toContain("version");
    expect(versionMessage).not.toContain("ghp_secretV2Token999");

    await writeFile(
      filePath,
      JSON.stringify({ version: 1, github: { token: "   " } }),
      { mode: 0o600 }
    );

    const schemaError = await expectRejection(
      readCredentialsStore({ filePath })
    );

    expect(schemaError).toBeInstanceOf(CredentialsStoreError);
    expect(String(schemaError)).toContain(filePath);

    const clearError = await expectRejection(clearGitHubToken({ filePath }));
    expect(clearError).toBeInstanceOf(CredentialsStoreError);
    expect(String(clearError)).toContain(filePath);
  });
});
