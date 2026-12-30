import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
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

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "install.sh");

const tempDirs: string[] = [];

const activeServers: { stop: (closeActiveConnections?: boolean) => void }[] =
  [];

const makeTempDir = async (
  prefix = "hopper-install-test-"
): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);

  return dir;
};

afterEach(async () => {
  for (const server of activeServers.splice(0)) {
    server.stop(true);
  }

  const dirs = tempDirs.splice(0);
  await Promise.all(
    dirs.map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    })
  );
});

const getHostTarget = (): string => {
  const platform = process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";

  return `${platform}-${arch}`;
};

const sha256Hex = (data: Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

interface FixtureArchive {
  archiveName: string;
  archiveBytes: Uint8Array;
  checksum: string;
}

const createFixtureArchive = async (
  target: string,
  versionOutput: string
): Promise<FixtureArchive> => {
  const stageDir = await makeTempDir("hopper-fixture-stage-");
  const binaryPath = path.join(stageDir, "hopper");
  const archiveName = `hopper-${target}.tar.gz`;
  const archivePath = path.join(stageDir, archiveName);

  await writeFile(
    binaryPath,
    `#!/bin/sh\nprintf '%s\\n' '${versionOutput}'\n`,
    "utf-8"
  );
  await chmod(binaryPath, 0o755);

  const tarProc = Bun.spawn(
    ["tar", "-czf", archivePath, "-C", stageDir, "hopper"],
    {
      stdout: "pipe",
      stderr: "pipe",
    }
  );

  const tarExit = await tarProc.exited;

  if (tarExit !== 0) {
    const stderr = await new Response(tarProc.stderr).text();
    throw new Error(`tar failed: ${stderr}`);
  }

  const archiveBytes = new Uint8Array(await readFile(archivePath));

  return {
    archiveName,
    archiveBytes,
    checksum: sha256Hex(archiveBytes),
  };
};

interface FixtureServer {
  url: string;
  requests: string[];
}

type FixtureRoute =
  | { kind: "text"; body: string }
  | { kind: "binary"; body: Uint8Array };

const textRoute = (body: string): FixtureRoute => ({ kind: "text", body });

const binaryRoute = (body: Uint8Array): FixtureRoute => ({
  kind: "binary",
  body,
});

const releaseRoutes = (
  prefix: string,
  fixture: FixtureArchive,
  checksumOverride?: string
) => ({
  [`${prefix}/${fixture.archiveName}`]: binaryRoute(fixture.archiveBytes),
  [`${prefix}/checksums.txt`]: textRoute(
    `${checksumOverride ?? fixture.checksum}  ${fixture.archiveName}\n`
  ),
});

const unameShim = (osName: string, archName: string): string => `#!/bin/sh
case "$1" in
  -s) printf '${osName}\\n' ;;
  -m) printf '${archName}\\n' ;;
  *) printf '${osName}\\n' ;;
esac
`;

const readInstalledVersion = async (binaryPath: string): Promise<string> => {
  const proc = Bun.spawn([binaryPath, "--version"], {
    stdout: "pipe",
    stderr: "pipe",
  });

  const [exitCode, stdout] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
  ]);

  expect(exitCode).toBe(0);

  return stdout.trim();
};

const startFixtureServer = (
  routes: Record<string, FixtureRoute>
): FixtureServer => {
  const requests: string[] = [];

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url);
      requests.push(pathname);

      const route = routes[pathname];

      if (route === undefined) {
        return new Response("Not Found", { status: 404 });
      }

      if (route.kind === "text") {
        return new Response(route.body, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }

      return new Response(route.body, {
        status: 200,
        headers: { "content-type": "application/gzip" },
      });
    },
  });

  activeServers.push(server);

  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
  };
};

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const runInstallScript = async (
  envOverrides: Record<string, string | undefined>
): Promise<RunResult> => {
  const envMap = new Map<string, string>();

  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      envMap.set(key, value);
    }
  }

  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) {
      envMap.delete(key);
    } else {
      envMap.set(key, value);
    }
  }

  const env = Object.fromEntries(envMap);

  const proc = Bun.spawn(["sh", INSTALL_SCRIPT], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });

  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  return { exitCode, stdout, stderr };
};

const createFakeBinDir = async (
  shims: Record<string, string>
): Promise<string> => {
  const binDir = await makeTempDir("hopper-fake-bin-");
  await Promise.all(
    Object.entries(shims).map(async ([name, script]) => {
      const filePath = path.join(binDir, name);
      await writeFile(filePath, script, "utf-8");
      await chmod(filePath, 0o755);
    })
  );

  return binDir;
};

describe("install.sh", () => {
  it("passes strict POSIX sh syntax check", async () => {
    const proc = Bun.spawn(["sh", "-n", INSTALL_SCRIPT], {
      stdout: "pipe",
      stderr: "pipe",
    });

    const [exitCode, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
    ]);

    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
  });

  it("installs latest release into HOPPER_INSTALL_DIR, prints PATH snippet when missing, and nudges hopper setup without mutating rc files", async () => {
    const target = getHostTarget();
    const fixture = await createFixtureArchive(target, "hopper 0.1.0");

    const server = startFixtureServer(
      releaseRoutes("/latest/download", fixture)
    );

    const fakeHome = await makeTempDir("hopper-home-");
    const zshrcPath = path.join(fakeHome, ".zshrc");
    await writeFile(zshrcPath, "# user rc\n", "utf-8");

    const installDir = path.join(fakeHome, "custom-bin");

    const result = await runInstallScript({
      HOME: fakeHome,
      SHELL: "/bin/zsh",
      HOPPER_RELEASES_URL: server.url,
      HOPPER_INSTALL_DIR: installDir,
      HOPPER_VERSION: undefined,
    });

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(server.requests).toEqual([
      `/latest/download/${fixture.archiveName}`,
      "/latest/download/checksums.txt",
    ]);

    const installedBin = path.join(installDir, "hopper");
    expect(await readInstalledVersion(installedBin)).toBe("hopper 0.1.0");

    expect(result.stdout).toContain(installedBin);
    expect(result.stdout).toContain(`export PATH="${installDir}:$PATH"`);
    expect(result.stdout).toContain("hopper setup");

    expect(await readFile(zshrcPath, "utf-8")).toBe("# user rc\n");
  });

  it("defaults install directory to ~/.local/bin and omits PATH snippet when already on PATH", async () => {
    const target = getHostTarget();
    const fixture = await createFixtureArchive(target, "hopper 0.2.0");

    const server = startFixtureServer(
      releaseRoutes("/latest/download", fixture)
    );

    const fakeHome = await makeTempDir("hopper-home-default-");
    const defaultInstallDir = path.join(fakeHome, ".local", "bin");

    const result = await runInstallScript({
      HOME: fakeHome,
      PATH: `${defaultInstallDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOPPER_RELEASES_URL: server.url,
      HOPPER_INSTALL_DIR: undefined,
      HOPPER_VERSION: undefined,
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(path.join(defaultInstallDir, "hopper"));
    expect(result.stdout).not.toContain("export PATH=");
    expect(result.stdout).not.toContain("fish_add_path");
    expect(result.stdout).toContain("hopper setup");
  });

  it("supports HOPPER_VERSION with and without a leading v", async () => {
    const target = getHostTarget();
    const fixture = await createFixtureArchive(target, "hopper 0.3.0");

    const server = startFixtureServer(
      releaseRoutes("/download/v0.3.0", fixture)
    );

    const installDirA = await makeTempDir("hopper-ver-no-v-");

    const resultWithoutV = await runInstallScript({
      HOPPER_RELEASES_URL: server.url,
      HOPPER_INSTALL_DIR: installDirA,
      HOPPER_VERSION: "0.3.0",
    });

    expect(resultWithoutV.exitCode).toBe(0);

    const installDirB = await makeTempDir("hopper-ver-with-v-");

    const resultWithV = await runInstallScript({
      HOPPER_RELEASES_URL: server.url,
      HOPPER_INSTALL_DIR: installDirB,
      HOPPER_VERSION: "v0.3.0",
    });

    expect(resultWithV.exitCode).toBe(0);
    expect(server.requests).toEqual([
      `/download/v0.3.0/${fixture.archiveName}`,
      "/download/v0.3.0/checksums.txt",
      `/download/v0.3.0/${fixture.archiveName}`,
      "/download/v0.3.0/checksums.txt",
    ]);
  });

  it("aborts on SHA-256 checksum mismatch and preserves any existing binary", async () => {
    const target = getHostTarget();
    const fixture = await createFixtureArchive(target, "hopper 0.9.9");
    const wrongChecksum = "0".repeat(64);

    const server = startFixtureServer(
      releaseRoutes("/latest/download", fixture, wrongChecksum)
    );

    const installDir = await makeTempDir("hopper-checksum-fail-");
    const existingBin = path.join(installDir, "hopper");
    await writeFile(existingBin, "#!/bin/sh\necho original\n", "utf-8");
    await chmod(existingBin, 0o755);

    const result = await runInstallScript({
      HOPPER_RELEASES_URL: server.url,
      HOPPER_INSTALL_DIR: installDir,
      HOPPER_VERSION: undefined,
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toLowerCase()).toContain("checksum");
    expect(await readFile(existingBin, "utf-8")).toBe(
      "#!/bin/sh\necho original\n"
    );
  });

  it("atomically replaces an existing binary on re-run", async () => {
    const target = getHostTarget();
    const fixtureV1 = await createFixtureArchive(target, "hopper 0.1.0");
    const fixtureV2 = await createFixtureArchive(target, "hopper 0.2.0");

    const server = startFixtureServer({
      ...releaseRoutes("/download/v0.1.0", fixtureV1),
      ...releaseRoutes("/download/v0.2.0", fixtureV2),
    });

    const installDir = await makeTempDir("hopper-idempotent-");

    const first = await runInstallScript({
      HOPPER_RELEASES_URL: server.url,
      HOPPER_INSTALL_DIR: installDir,
      HOPPER_VERSION: "0.1.0",
    });

    expect(first.exitCode).toBe(0);

    const second = await runInstallScript({
      HOPPER_RELEASES_URL: server.url,
      HOPPER_INSTALL_DIR: installDir,
      HOPPER_VERSION: "0.2.0",
    });

    expect(second.exitCode).toBe(0);

    const installedBin = path.join(installDir, "hopper");
    expect(await readInstalledVersion(installedBin)).toBe("hopper 0.2.0");
  });

  it("rejects musl Linux before downloading", async () => {
    const server = startFixtureServer({});

    const fakeBin = await createFakeBinDir({
      uname: unameShim("Linux", "x86_64"),
      ldd: `#!/bin/sh
printf 'musl libc (x86_64)\\nVersion 1.2.4\\n' >&2
exit 1
`,
    });

    const result = await runInstallScript({
      PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOPPER_RELEASES_URL: server.url,
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toLowerCase()).toContain("musl");
    expect(server.requests).toEqual([]);
  });

  it("rejects unsupported OS and architecture before downloading", async () => {
    const server = startFixtureServer({});

    const fakeOsBin = await createFakeBinDir({
      uname: unameShim("FreeBSD", "x86_64"),
    });

    const badOs = await runInstallScript({
      PATH: `${fakeOsBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOPPER_RELEASES_URL: server.url,
    });

    expect(badOs.exitCode).not.toBe(0);
    expect(badOs.stderr.toLowerCase()).toContain("unsupported");
    expect(server.requests).toEqual([]);

    const fakeArchBin = await createFakeBinDir({
      uname: unameShim("Darwin", "armv7l"),
    });

    const badArch = await runInstallScript({
      PATH: `${fakeArchBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOPPER_RELEASES_URL: server.url,
    });

    expect(badArch.exitCode).not.toBe(0);
    expect(badArch.stderr.toLowerCase()).toContain("unsupported");
    expect(server.requests).toEqual([]);
  });

  it("prints shell-specific PATH hints for fish and bash", async () => {
    const target = getHostTarget();
    const fixture = await createFixtureArchive(target, "hopper 0.1.0");

    const server = startFixtureServer(
      releaseRoutes("/latest/download", fixture)
    );

    const installDir = await makeTempDir("hopper-shell-hints-");

    const fishResult = await runInstallScript({
      SHELL: "/opt/homebrew/bin/fish",
      HOPPER_RELEASES_URL: server.url,
      HOPPER_INSTALL_DIR: installDir,
    });

    expect(fishResult.exitCode).toBe(0);
    expect(fishResult.stdout).toContain(`fish_add_path "${installDir}"`);

    const bashResult = await runInstallScript({
      SHELL: "/bin/bash",
      HOPPER_RELEASES_URL: server.url,
      HOPPER_INSTALL_DIR: installDir,
    });

    expect(bashResult.exitCode).toBe(0);
    expect(bashResult.stdout).toContain(`export PATH="${installDir}:$PATH"`);
    expect(bashResult.stdout).toContain("~/.bashrc");
  });

  it("falls back to wget when curl is unavailable", async () => {
    const target = getHostTarget();
    const fixture = await createFixtureArchive(target, "hopper 0.1.0");

    const server = startFixtureServer(
      releaseRoutes("/latest/download", fixture)
    );

    const realCurlPath = Bun.which("curl");

    if (realCurlPath === null) {
      throw new Error("Expected curl on test host to back wget shim");
    }

    const restrictedBin = await makeTempDir("hopper-wget-only-bin-");

    const neededTools = [
      "sh",
      "uname",
      "mktemp",
      "tar",
      "gzip",
      "gunzip",
      "chmod",
      "mv",
      "cp",
      "rm",
      "mkdir",
      "awk",
      "tr",
      "sed",
      "grep",
      "shasum",
      "sha256sum",
    ];

    await Promise.all(
      neededTools.map(async (tool) => {
        const resolved = Bun.which(tool);

        if (resolved !== null) {
          const wrapper = path.join(restrictedBin, tool);
          await writeFile(
            wrapper,
            `#!/bin/sh\nexec '${resolved}' "$@"\n`,
            "utf-8"
          );
          await chmod(wrapper, 0o755);
        }
      })
    );

    const wgetShim = path.join(restrictedBin, "wget");
    await writeFile(
      wgetShim,
      `#!/bin/sh
# Minimal wget -qO <dest> <url> shim backed by real curl for hermetic testing
if [ "$1" = "-qO" ]; then
  exec '${realCurlPath}' -fsSL "$3" -o "$2"
fi
exit 1
`,
      "utf-8"
    );
    await chmod(wgetShim, 0o755);

    const installDir = await makeTempDir("hopper-wget-install-");
    await mkdir(installDir, { recursive: true });

    const result = await runInstallScript({
      PATH: restrictedBin,
      HOPPER_RELEASES_URL: server.url,
      HOPPER_INSTALL_DIR: installDir,
    });

    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    expect(server.requests).toEqual([
      `/latest/download/${fixture.archiveName}`,
      "/latest/download/checksums.txt",
    ]);
    expect(await readInstalledVersion(path.join(installDir, "hopper"))).toBe(
      "hopper 0.1.0"
    );
  });
});
