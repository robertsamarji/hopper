import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  isStandaloneBinary,
  resolveCacheDir,
  resolveDataDir,
  resolveUpdateCheckCachePath,
} from "./runtime.ts";
import {
  formatUpdateNotice,
  isNewerStableVersion,
  readUpdateCheckCacheSync,
  refreshUpdateCheckCache,
  resolveLatestStableVersion,
  runPeriodicUpdateCheck,
  UPDATE_CHECK_TTL_MS,
  writeUpdateCheckCache,
} from "./update-check.ts";

const tempDirs: string[] = [];

const createTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hopper-update-check-"));
  tempDirs.push(dir);

  return dir;
};

afterEach(async () => {
  const dirs = tempDirs.splice(0);
  await Promise.all(
    dirs.map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    })
  );
});

describe("runtime helpers", () => {
  it("detects standalone compiled binaries via /$bunfs/ prefix", () => {
    expect(isStandaloneBinary("/$bunfs/root/hopper")).toBe(true);
    expect(
      isStandaloneBinary("/Users/dev/hopper/packages/cli/src/index.ts")
    ).toBe(false);
  });

  it("resolves strict-XDG cache and data paths with home fallbacks", () => {
    expect(
      resolveCacheDir({
        env: { XDG_CACHE_HOME: "/custom/cache" },
        homeDir: "/home/alice",
      })
    ).toBe("/custom/cache/hopper");

    expect(
      resolveCacheDir({
        env: { XDG_CACHE_HOME: "relative/cache" },
        homeDir: "/home/alice",
      })
    ).toBe("/home/alice/.cache/hopper");

    expect(
      resolveCacheDir({
        env: {},
        homeDir: "/home/alice",
      })
    ).toBe("/home/alice/.cache/hopper");

    expect(
      resolveDataDir({
        env: { XDG_DATA_HOME: "/custom/data" },
        homeDir: "/home/alice",
      })
    ).toBe("/custom/data/hopper");

    expect(
      resolveUpdateCheckCachePath({
        env: { XDG_CACHE_HOME: "/custom/cache" },
        homeDir: "/home/alice",
      })
    ).toBe("/custom/cache/hopper/update-check.json");
  });
});

describe("isNewerStableVersion", () => {
  it("returns true only when candidate is a newer stable release", () => {
    expect(isNewerStableVersion("0.1.0", "0.2.0")).toBe(true);
    expect(isNewerStableVersion("0.1.0", "0.1.1")).toBe(true);
    expect(isNewerStableVersion("0.1.0-rc.1", "0.1.0")).toBe(true);
    expect(isNewerStableVersion("0.2.0", "0.2.0")).toBe(false);
    expect(isNewerStableVersion("0.3.0", "0.2.0")).toBe(false);
    expect(isNewerStableVersion("0.1.0", "0.2.0-rc.1")).toBe(false);
  });
});

describe("resolveLatestStableVersion", () => {
  it("resolves version from HEAD redirect Location header", async () => {
    let seenMethod = "";
    let seenUrl = "";
    let seenRedirect: string | undefined;

    const version = await resolveLatestStableVersion({
      fetch: async (url, init) => {
        seenUrl = url;
        seenMethod = init?.method ?? "";
        seenRedirect = init?.redirect;

        return await Promise.resolve(
          new Response(null, {
            status: 302,
            headers: {
              location:
                "https://github.com/robertsamarji/hopper/releases/tag/v0.4.2",
            },
          })
        );
      },
    });

    expect(seenMethod).toBe("HEAD");
    expect(seenUrl).toBe(
      "https://github.com/robertsamarji/hopper/releases/latest"
    );
    expect(seenRedirect).toBe("manual");
    expect(version).toBe("0.4.2");
  });

  it("throws when redirect location is missing or invalid", async () => {
    let errorMessage: string | null = null;

    try {
      await resolveLatestStableVersion({
        fetch: async () =>
          await Promise.resolve(new Response(null, { status: 404 })),
      });
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    }

    expect(errorMessage).not.toBeNull();
  });
});

describe("runPeriodicUpdateCheck", () => {
  it("prints notice from fresh cache without spawning refresh", async () => {
    const dir = await createTempDir();
    const cachePath = path.join(dir, "hopper", "update-check.json");
    const now = new Date("2026-12-21T12:00:00.000Z");

    await writeUpdateCheckCache(cachePath, {
      lastCheckedAt: new Date(now.getTime() - 60_000).toISOString(),
      latestVersion: "0.2.0",
    });

    let spawnCount = 0;

    const result = runPeriodicUpdateCheck({
      currentVersion: "0.1.0",
      commandName: "setup",
      isStandalone: true,
      stderrIsTTY: true,
      env: { XDG_CACHE_HOME: dir },
      now,
      spawnBackgroundRefresh: () => {
        spawnCount += 1;
      },
    });

    expect(result.notice).toBe(formatUpdateNotice("0.1.0", "0.2.0"));
    expect(result.notice).toBe(
      "Update available: 0.1.0 → 0.2.0. Run `hopper upgrade` to update."
    );
    expect(result.refreshed).toBe(false);
    expect(spawnCount).toBe(0);
  });

  it("spawns background refresh when cache is stale, missing, or malformed", async () => {
    const dir = await createTempDir();
    const cachePath = path.join(dir, "hopper", "update-check.json");
    const now = new Date("2026-12-21T12:00:00.000Z");

    let spawnCount = 0;

    // Missing cache
    const missingResult = runPeriodicUpdateCheck({
      currentVersion: "0.1.0",
      commandName: "setup",
      isStandalone: true,
      stderrIsTTY: true,
      env: { XDG_CACHE_HOME: dir },
      now,
      spawnBackgroundRefresh: () => {
        spawnCount += 1;
      },
    });

    expect(missingResult.notice).toBeNull();
    expect(missingResult.refreshed).toBe(true);
    expect(spawnCount).toBe(1);

    // Stale cache (older than 24h) still prints cached notice and triggers refresh
    await writeUpdateCheckCache(cachePath, {
      lastCheckedAt: new Date(
        now.getTime() - UPDATE_CHECK_TTL_MS - 1000
      ).toISOString(),
      latestVersion: "0.3.0",
    });

    const staleResult = runPeriodicUpdateCheck({
      currentVersion: "0.1.0",
      commandName: "setup",
      isStandalone: true,
      stderrIsTTY: true,
      env: { XDG_CACHE_HOME: dir },
      now,
      spawnBackgroundRefresh: () => {
        spawnCount += 1;
      },
    });

    expect(staleResult.notice).toBe(formatUpdateNotice("0.1.0", "0.3.0"));
    expect(staleResult.refreshed).toBe(true);
    expect(spawnCount).toBe(2);

    // Malformed cache
    await writeFile(cachePath, "{not valid json", "utf-8");

    const malformedResult = runPeriodicUpdateCheck({
      currentVersion: "0.1.0",
      commandName: "setup",
      isStandalone: true,
      stderrIsTTY: true,
      env: { XDG_CACHE_HOME: dir },
      now,
      spawnBackgroundRefresh: () => {
        spawnCount += 1;
      },
    });

    expect(malformedResult.notice).toBeNull();
    expect(malformedResult.refreshed).toBe(true);
    expect(spawnCount).toBe(3);
  });

  it("suppresses notice and refresh for non-TTY, CI, HOPPER_NO_UPDATE_CHECK, upgrade/uninstall, and dev installs", async () => {
    const dir = await createTempDir();
    const cachePath = path.join(dir, "hopper", "update-check.json");
    const now = new Date("2026-12-21T12:00:00.000Z");

    await writeUpdateCheckCache(cachePath, {
      lastCheckedAt: new Date(
        now.getTime() - UPDATE_CHECK_TTL_MS - 1000
      ).toISOString(),
      latestVersion: "0.9.0",
    });

    const baseEnv: NodeJS.ProcessEnv = { XDG_CACHE_HOME: dir };

    const base = {
      currentVersion: "0.1.0",
      commandName: "setup",
      isStandalone: true,
      stderrIsTTY: true,
      env: baseEnv,
      now,
    };

    const cases = [
      { ...base, stderrIsTTY: false },
      { ...base, env: { XDG_CACHE_HOME: dir, CI: "true" } },
      { ...base, env: { XDG_CACHE_HOME: dir, HOPPER_NO_UPDATE_CHECK: "1" } },
      { ...base, commandName: "upgrade" },
      { ...base, commandName: "uninstall" },
      { ...base, isStandalone: false },
    ];

    for (const testCase of cases) {
      let spawned = false;

      const result = runPeriodicUpdateCheck({
        ...testCase,
        spawnBackgroundRefresh: () => {
          spawned = true;
        },
      });

      expect(result.notice).toBeNull();
      expect(result.refreshed).toBe(false);
      expect(spawned).toBe(false);
    }
  });

  it("refreshes cache silently and swallows network errors", async () => {
    const dir = await createTempDir();
    const cachePath = path.join(dir, "hopper", "update-check.json");
    const now = new Date("2026-12-21T12:00:00.000Z");

    await refreshUpdateCheckCache({
      cachePath,
      now,
      fetch: async () =>
        await Promise.resolve(
          new Response(null, {
            status: 302,
            headers: {
              location:
                "https://github.com/robertsamarji/hopper/releases/tag/v0.5.0",
            },
          })
        ),
    });

    const cached = readUpdateCheckCacheSync(cachePath);
    expect(cached).toEqual({
      lastCheckedAt: now.toISOString(),
      latestVersion: "0.5.0",
    });

    // Swallows network failures without throwing
    await refreshUpdateCheckCache({
      cachePath,
      now,
      fetch: async () => await Promise.reject(new Error("offline")),
    });

    expect(readUpdateCheckCacheSync(cachePath)).toEqual({
      lastCheckedAt: now.toISOString(),
      latestVersion: "0.5.0",
    });
  });

  it("swallows async background spawn errors for a nonexistent executable without crashing", async () => {
    const dir = await createTempDir();
    const missingExecPath = path.join(dir, "missing-hopper-binary");

    const updateCheckModulePath = path.resolve(
      import.meta.dir,
      "update-check.ts"
    );

    const script = `
      import { runPeriodicUpdateCheck } from ${JSON.stringify(updateCheckModulePath)};

      const result = runPeriodicUpdateCheck({
        currentVersion: "0.1.0",
        commandName: "runs",
        isStandalone: true,
        stderrIsTTY: true,
        env: { XDG_CACHE_HOME: ${JSON.stringify(dir)} },
        execPath: ${JSON.stringify(missingExecPath)},
      });

      if (!result.refreshed || result.notice !== null) {
        process.exitCode = 2;
      }
    `;

    const proc = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? dir,
        XDG_CACHE_HOME: dir,
      },
    });

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toBe("");
  });
});
