import { afterEach, describe, expect, it } from "bun:test";
import crypto from "node:crypto";
import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { readUpdateCheckCacheSync } from "./update-check.ts";
import type { FetchFn } from "./update-check.ts";
import { executeUpgrade, parseUpgradeMode } from "./upgrade.ts";

const tempDirs: string[] = [];

const createTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hopper-upgrade-test-"));
  tempDirs.push(dir);

  return dir;
};

const createTarGzFixture = async (
  binaryContent: string
): Promise<{ archiveBytes: Uint8Array; sha256: string }> => {
  const staging = await createTempDir();
  const binaryPath = path.join(staging, "hopper");
  const archivePath = path.join(staging, "hopper-darwin-arm64.tar.gz");

  await writeFile(binaryPath, binaryContent, "utf-8");
  await chmod(binaryPath, 0o755);

  const proc = Bun.spawn(
    ["tar", "-czf", archivePath, "-C", staging, "hopper"],
    {
      stdout: "ignore",
      stderr: "pipe",
    }
  );

  const exitCode = await proc.exited;

  if (exitCode !== 0) {
    const errText = await new Response(proc.stderr).text();
    throw new Error(`Failed to create tar.gz fixture: ${errText}`);
  }

  const archiveBytes = new Uint8Array(await readFile(archivePath));
  const sha256 = crypto.createHash("sha256").update(archiveBytes).digest("hex");

  return { archiveBytes, sha256 };
};

const redirectToLatestV020: FetchFn = async () =>
  await Promise.resolve(
    new Response(null, {
      status: 302,
      headers: {
        location: "https://github.com/robertsamarji/hopper/releases/tag/v0.2.0",
      },
    })
  );

afterEach(async () => {
  const dirs = tempDirs.splice(0);
  await Promise.all(
    dirs.map(async (dir) => {
      await chmod(dir, 0o755).catch(() => {
        // Ignore if already removed or inaccessible.
      });
      await rm(dir, { recursive: true, force: true });
    })
  );
});

describe("parseUpgradeMode", () => {
  it("parses valid flag combinations into strict UpgradeMode variants", () => {
    expect(parseUpgradeMode({})).toEqual({
      ok: true,
      mode: { kind: "latest", force: false },
    });
    expect(parseUpgradeMode({ force: true })).toEqual({
      ok: true,
      mode: { kind: "latest", force: true },
    });
    expect(parseUpgradeMode({ check: true })).toEqual({
      ok: true,
      mode: { kind: "check" },
    });
    expect(parseUpgradeMode({ to: "v0.3.0-rc.1" })).toEqual({
      ok: true,
      mode: { kind: "pin", targetVersion: "0.3.0-rc.1", force: false },
    });
    expect(parseUpgradeMode({ to: "0.2.0", force: true })).toEqual({
      ok: true,
      mode: { kind: "pin", targetVersion: "0.2.0", force: true },
    });
  });

  it("rejects invalid flag combinations and invalid version strings", () => {
    expect(parseUpgradeMode({ check: true, force: true }).ok).toBe(false);
    expect(parseUpgradeMode({ check: true, to: "0.2.0" }).ok).toBe(false);
    expect(parseUpgradeMode({ to: "not-a-version" }).ok).toBe(false);
    expect(parseUpgradeMode({ to: "   " }).ok).toBe(false);
  });
});

describe("executeUpgrade", () => {
  it("refuses cleanly on non-standalone dev installs with exit 1", async () => {
    const stderrLines: string[] = [];

    const result = await executeUpgrade(
      {},
      {
        currentVersion: "0.1.0",
        isStandalone: false,
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    expect(result.exitCode).toBe(1);
    expect(stderrLines.join("\n").toLowerCase()).toContain("pull");
    expect(stderrLines.join("\n").toLowerCase()).toContain("rebuild");
  });

  it("checks for updates without downloading and exits 0 whether outdated or up-to-date, 1 on error", async () => {
    const dir = await createTempDir();
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    const now = new Date("2026-12-21T12:00:00.000Z");

    const outdated = await executeUpgrade(
      { check: true },
      {
        currentVersion: "0.1.0",
        isStandalone: true,
        env: { XDG_CACHE_HOME: dir },
        now,
        fetch: redirectToLatestV020,
        stdout: (line) => {
          stdoutLines.push(line);
        },
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    expect(outdated.exitCode).toBe(0);
    expect(stdoutLines.join("\n")).toContain("0.1.0");
    expect(stdoutLines.join("\n")).toContain("0.2.0");

    const cached = readUpdateCheckCacheSync(
      path.join(dir, "hopper", "update-check.json")
    );

    expect(cached).toEqual({
      lastCheckedAt: now.toISOString(),
      latestVersion: "0.2.0",
    });

    const upToDate = await executeUpgrade(
      { check: true },
      {
        currentVersion: "0.2.0",
        isStandalone: true,
        env: { XDG_CACHE_HOME: dir },
        now,
        fetch: redirectToLatestV020,
        stdout: (line) => {
          stdoutLines.push(line);
        },
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    expect(upToDate.exitCode).toBe(0);

    const failed = await executeUpgrade(
      { check: true },
      {
        currentVersion: "0.1.0",
        isStandalone: true,
        env: { XDG_CACHE_HOME: dir },
        fetch: async () => await Promise.reject(new Error("network down")),
        stdout: (line) => {
          stdoutLines.push(line);
        },
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    expect(failed.exitCode).toBe(1);
    expect(stderrLines.join("\n")).toContain("network down");
  });

  it("downloads, verifies SHA-256, atomically replaces symlink-resolved binary with 0755, and updates cache", async () => {
    const dir = await createTempDir();
    const binDir = path.join(dir, "bin");
    const linkDir = path.join(dir, "links");
    const cacheDir = path.join(dir, "cache");
    const realBinaryPath = path.join(binDir, "hopper-real");
    const symlinkPath = path.join(linkDir, "hopper");

    await Bun.write(realBinaryPath, "#!/bin/sh\necho old-version\n");
    await chmod(realBinaryPath, 0o755);
    await Bun.write(path.join(linkDir, ".keep"), "");
    await symlink(realBinaryPath, symlinkPath);

    const newBinaryContent = "#!/bin/sh\necho new-version-0.2.0\n";
    const { archiveBytes, sha256 } = await createTarGzFixture(newBinaryContent);

    const mockFetch: FetchFn = async (url) => {
      if (url.endsWith("/releases/latest")) {
        return await Promise.resolve(
          new Response(null, {
            status: 302,
            headers: {
              location:
                "https://github.com/robertsamarji/hopper/releases/tag/v0.2.0",
            },
          })
        );
      }

      if (url.endsWith("/releases/download/v0.2.0/checksums.txt")) {
        return await Promise.resolve(
          new Response(`${sha256}  hopper-darwin-arm64.tar.gz\n`, {
            status: 200,
          })
        );
      }

      if (
        url.endsWith("/releases/download/v0.2.0/hopper-darwin-arm64.tar.gz")
      ) {
        return await Promise.resolve(
          new Response(archiveBytes, { status: 200 })
        );
      }

      return await Promise.resolve(new Response("Not Found", { status: 404 }));
    };

    const now = new Date("2026-12-21T15:00:00.000Z");
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];

    const result = await executeUpgrade(
      {},
      {
        currentVersion: "0.1.0",
        isStandalone: true,
        execPath: symlinkPath,
        platform: "darwin",
        arch: "arm64",
        env: { XDG_CACHE_HOME: cacheDir },
        now,
        fetch: mockFetch,
        stdout: (line) => {
          stdoutLines.push(line);
        },
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    expect(result.exitCode).toBe(0);
    expect(await readFile(realBinaryPath, "utf-8")).toBe(newBinaryContent);

    const fileStat = await stat(realBinaryPath);
    expect(fileStat.mode % 0o1000).toBe(0o755);

    expect(await readdir(binDir)).toEqual(["hopper-real"]);
    expect(
      readUpdateCheckCacheSync(
        path.join(cacheDir, "hopper", "update-check.json")
      )
    ).toEqual({
      lastCheckedAt: now.toISOString(),
      latestVersion: "0.2.0",
    });
  });

  it("aborts without modifying binary when SHA-256 checksum mismatches", async () => {
    const dir = await createTempDir();
    const binaryPath = path.join(dir, "hopper");
    await writeFile(binaryPath, "original-binary", "utf-8");
    await chmod(binaryPath, 0o755);

    const { archiveBytes } = await createTarGzFixture("tampered-binary");

    const mockFetch: FetchFn = async (url) => {
      if (url.endsWith("/releases/download/v0.2.0-rc.1/checksums.txt")) {
        return await Promise.resolve(
          new Response(`${"0".repeat(64)}  hopper-linux-x64.tar.gz\n`, {
            status: 200,
          })
        );
      }

      if (
        url.endsWith("/releases/download/v0.2.0-rc.1/hopper-linux-x64.tar.gz")
      ) {
        return await Promise.resolve(
          new Response(archiveBytes, { status: 200 })
        );
      }

      return await Promise.resolve(new Response("Not Found", { status: 404 }));
    };

    const stderrLines: string[] = [];

    const result = await executeUpgrade(
      { to: "0.2.0-rc.1" },
      {
        currentVersion: "0.1.0",
        isStandalone: true,
        execPath: binaryPath,
        platform: "linux",
        arch: "x64",
        env: { XDG_CACHE_HOME: path.join(dir, "cache") },
        fetch: mockFetch,
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    expect(result.exitCode).toBe(1);
    expect(stderrLines.join("\n").toLowerCase()).toContain("checksum");
    expect(await readFile(binaryPath, "utf-8")).toBe("original-binary");
  });

  it("supports --force reinstall and skips download when already on target version without --force", async () => {
    const dir = await createTempDir();
    const binaryPath = path.join(dir, "hopper");
    await writeFile(binaryPath, "existing-0.2.0", "utf-8");
    await chmod(binaryPath, 0o755);

    const { archiveBytes, sha256 } =
      await createTarGzFixture("reinstalled-0.2.0");

    let downloadCalls = 0;

    const mockFetch: FetchFn = async (url) => {
      if (url.endsWith("/releases/latest")) {
        return await Promise.resolve(
          new Response(null, {
            status: 302,
            headers: {
              location:
                "https://github.com/robertsamarji/hopper/releases/tag/v0.2.0",
            },
          })
        );
      }

      downloadCalls += 1;

      if (url.endsWith("/checksums.txt")) {
        return await Promise.resolve(
          new Response(`${sha256}  hopper-darwin-arm64.tar.gz\n`, {
            status: 200,
          })
        );
      }

      return await Promise.resolve(new Response(archiveBytes, { status: 200 }));
    };

    const skipped = await executeUpgrade(
      {},
      {
        currentVersion: "0.2.0",
        isStandalone: true,
        execPath: binaryPath,
        platform: "darwin",
        arch: "arm64",
        env: { XDG_CACHE_HOME: path.join(dir, "cache") },
        fetch: mockFetch,
        stdout: () => {
          // Silent
        },
        stderr: () => {
          // Silent
        },
      }
    );

    expect(skipped.exitCode).toBe(0);
    expect(downloadCalls).toBe(0);
    expect(await readFile(binaryPath, "utf-8")).toBe("existing-0.2.0");

    const forced = await executeUpgrade(
      { force: true },
      {
        currentVersion: "0.2.0",
        isStandalone: true,
        execPath: binaryPath,
        platform: "darwin",
        arch: "arm64",
        env: { XDG_CACHE_HOME: path.join(dir, "cache") },
        fetch: mockFetch,
        stdout: () => {
          // Silent
        },
        stderr: () => {
          // Silent
        },
      }
    );

    expect(forced.exitCode).toBe(0);
    expect(downloadCalls).toBe(2);
    expect(await readFile(binaryPath, "utf-8")).toBe("reinstalled-0.2.0");
  });

  it("fails cleanly on EACCES without invoking sudo", async () => {
    const dir = await createTempDir();
    const binaryPath = path.join(dir, "hopper");
    await writeFile(binaryPath, "old", "utf-8");
    await chmod(binaryPath, 0o755);
    await chmod(dir, 0o555);

    const { archiveBytes, sha256 } = await createTarGzFixture("new");
    const stderrLines: string[] = [];

    const result = await executeUpgrade(
      { to: "0.2.0" },
      {
        currentVersion: "0.1.0",
        isStandalone: true,
        execPath: binaryPath,
        platform: "darwin",
        arch: "arm64",
        env: { XDG_CACHE_HOME: path.join(os.tmpdir(), "hopper-eacces-cache") },
        fetch: async (url) => {
          if (url.endsWith("/checksums.txt")) {
            return await Promise.resolve(
              new Response(`${sha256}  hopper-darwin-arm64.tar.gz\n`, {
                status: 200,
              })
            );
          }

          return await Promise.resolve(
            new Response(archiveBytes, { status: 200 })
          );
        },
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    expect(result.exitCode).toBe(1);
    expect(stderrLines.join("\n").toLowerCase()).toContain("permission");
  });

  it("cleans up temp files and exits 130 when aborted via Ctrl+C / AbortSignal", async () => {
    const dir = await createTempDir();
    const binaryPath = path.join(dir, "hopper");
    await writeFile(binaryPath, "old", "utf-8");

    const controller = new AbortController();
    controller.abort();

    const result = await executeUpgrade(
      { to: "0.2.0" },
      {
        currentVersion: "0.1.0",
        isStandalone: true,
        execPath: binaryPath,
        platform: "darwin",
        arch: "arm64",
        signal: controller.signal,
        stderr: () => {
          // Silent
        },
        fetch: async () =>
          await Promise.reject(
            new Error("should not be called when already aborted")
          ),
      }
    );

    expect(result.exitCode).toBe(130);
    expect(await readdir(dir)).toEqual(["hopper"]);
    expect(await readFile(binaryPath, "utf-8")).toBe("old");
  });

  it("supports --to downgrades and explicit prereleases with or without leading v", async () => {
    const dir = await createTempDir();
    const binaryPath = path.join(dir, "hopper");
    await writeFile(binaryPath, "v0.3.0-binary", "utf-8");
    await chmod(binaryPath, 0o755);

    const downgradeFixture = await createTarGzFixture("v0.2.0-binary");
    const prereleaseFixture = await createTarGzFixture("v0.4.0-rc.1-binary");

    const mockFetch: FetchFn = async (url) => {
      if (url.endsWith("/releases/download/v0.2.0/checksums.txt")) {
        return await Promise.resolve(
          new Response(
            `${downgradeFixture.sha256}  hopper-darwin-arm64.tar.gz\n`,
            { status: 200 }
          )
        );
      }

      if (
        url.endsWith("/releases/download/v0.2.0/hopper-darwin-arm64.tar.gz")
      ) {
        return await Promise.resolve(
          new Response(downgradeFixture.archiveBytes, { status: 200 })
        );
      }

      if (url.endsWith("/releases/download/v0.4.0-rc.1/checksums.txt")) {
        return await Promise.resolve(
          new Response(
            `${prereleaseFixture.sha256}  hopper-darwin-arm64.tar.gz\n`,
            { status: 200 }
          )
        );
      }

      if (
        url.endsWith(
          "/releases/download/v0.4.0-rc.1/hopper-darwin-arm64.tar.gz"
        )
      ) {
        return await Promise.resolve(
          new Response(prereleaseFixture.archiveBytes, { status: 200 })
        );
      }

      return await Promise.resolve(new Response("Not Found", { status: 404 }));
    };

    const downgrade = await executeUpgrade(
      { to: "0.2.0" },
      {
        currentVersion: "0.3.0",
        isStandalone: true,
        execPath: binaryPath,
        platform: "darwin",
        arch: "arm64",
        env: { XDG_CACHE_HOME: path.join(dir, "cache") },
        fetch: mockFetch,
        stdout: () => {
          // Silent
        },
        stderr: () => {
          // Silent
        },
      }
    );

    expect(downgrade.exitCode).toBe(0);
    expect(await readFile(binaryPath, "utf-8")).toBe("v0.2.0-binary");

    const prerelease = await executeUpgrade(
      { to: "v0.4.0-rc.1" },
      {
        currentVersion: "0.2.0",
        isStandalone: true,
        execPath: binaryPath,
        platform: "darwin",
        arch: "arm64",
        env: { XDG_CACHE_HOME: path.join(dir, "cache") },
        fetch: mockFetch,
        stdout: () => {
          // Silent
        },
        stderr: () => {
          // Silent
        },
      }
    );

    expect(prerelease.exitCode).toBe(0);
    expect(await readFile(binaryPath, "utf-8")).toBe("v0.4.0-rc.1-binary");
  });

  it("rejects invalid flag combinations via executeUpgrade with exit 1", async () => {
    let fetchCalled = false;
    const stderrLines: string[] = [];

    const res = await executeUpgrade(
      { check: true, force: true },
      {
        currentVersion: "0.1.0",
        isStandalone: true,
        fetch: async () => {
          fetchCalled = true;

          return await Promise.resolve(new Response(null, { status: 200 }));
        },
        stderr: (line) => {
          stderrLines.push(line);
        },
      }
    );

    expect(res.exitCode).toBe(1);
    expect(fetchCalled).toBe(false);
    expect(stderrLines.join("\n")).toContain("--check");
  });

  it("does not downgrade in latest mode when running a version newer than latest stable", async () => {
    const dir = await createTempDir();
    const binaryPath = path.join(dir, "hopper");
    await writeFile(binaryPath, "v0.3.0-binary", "utf-8");
    await chmod(binaryPath, 0o755);

    let downloadCalls = 0;

    const result = await executeUpgrade(
      {},
      {
        currentVersion: "0.3.0",
        isStandalone: true,
        execPath: binaryPath,
        platform: "darwin",
        arch: "arm64",
        env: { XDG_CACHE_HOME: path.join(dir, "cache") },
        fetch: async (url) => {
          if (url.endsWith("/releases/latest")) {
            return await redirectToLatestV020(url);
          }

          downloadCalls += 1;

          return await Promise.resolve(
            new Response("unexpected", { status: 500 })
          );
        },
        stdout: () => {
          // Silent
        },
        stderr: () => {
          // Silent
        },
      }
    );

    expect(result.exitCode).toBe(0);
    expect(downloadCalls).toBe(0);
    expect(await readFile(binaryPath, "utf-8")).toBe("v0.3.0-binary");
  });

  it("cleans up temp files and exits 130 on mid-flight abort during download", async () => {
    const dir = await createTempDir();
    const binaryPath = path.join(dir, "hopper");
    await writeFile(binaryPath, "original-binary", "utf-8");
    await chmod(binaryPath, 0o755);

    const controller = new AbortController();

    const result = await executeUpgrade(
      { to: "0.2.0" },
      {
        currentVersion: "0.1.0",
        isStandalone: true,
        execPath: binaryPath,
        platform: "darwin",
        arch: "arm64",
        signal: controller.signal,
        stderr: () => {
          // Silent
        },
        fetch: async () => {
          controller.abort();

          return await Promise.reject(
            new DOMException("Aborted", "AbortError")
          );
        },
      }
    );

    expect(result.exitCode).toBe(130);
    expect(await readdir(dir)).toEqual(["hopper"]);
    expect(await readFile(binaryPath, "utf-8")).toBe("original-binary");
  });
});
