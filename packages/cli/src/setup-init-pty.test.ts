import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  HOPPER_CONFIG_FILENAME,
  HopperConfigSchema,
} from "../../core/src/hopper-config-schema.ts";
import { HIDE_CURSOR, SHOW_CURSOR } from "../../core/src/raw-tty-session.ts";
import {
  buildIsolatedCliEnv,
  spawnHopperInPty,
} from "./testing/pty-e2e-harness.ts";
import type { PtySessionResult } from "./testing/pty-e2e-harness.ts";

const SCREEN_CLEAR_SEQUENCE = "\u001B[H\u001B[J";
const CTRL_C = "\u0003";
const KEY_SETTLE_DELAY_MS = 50;
const PTY_TEST_TIMEOUT_MS = 20_000;

const assertNoScreenClearAndRestoredTerminal = (
  result: PtySessionResult
): void => {
  expect(result.rawOutput).not.toContain(SCREEN_CLEAR_SEQUENCE);
  expect(result.rawOutput).toContain(HIDE_CURSOR);

  const lastHide = result.rawOutput.lastIndexOf(HIDE_CURSOR);
  const lastShow = result.rawOutput.lastIndexOf(SHOW_CURSOR);
  expect(lastShow).toBeGreaterThan(lastHide);
  expect(result.localFlags).toBe(result.initialLocalFlags);
};

interface FakeSetupWorkspace {
  rootDir: string;
  projectDir: string;
  binDir: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
}

const createSetupInitPtyWorkspace = (options: {
  prefix: string;
  ghAuthenticated?: boolean;
}): FakeSetupWorkspace => {
  const rootDir = mkdtempSync(path.join(os.tmpdir(), options.prefix));
  const projectDir = path.join(rootDir, "repo");
  const binDir = path.join(rootDir, "bin");
  const xdgStateHome = path.join(rootDir, "state");
  const xdgConfigHome = path.join(rootDir, "config");
  const xdgDataHome = path.join(rootDir, "data");
  const homeDir = path.join(rootDir, "home");

  mkdirSync(projectDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(xdgStateHome, { recursive: true });
  mkdirSync(xdgConfigHome, { recursive: true });
  mkdirSync(xdgDataHome, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  const initResult = Bun.spawnSync(["git", "init", "-q"], { cwd: projectDir });

  if (initResult.exitCode !== 0) {
    throw new Error(`git init failed: ${initResult.stderr.toString("utf-8")}`);
  }

  const agyBinPath = path.join(binDir, "agy");

  const agyScript = `#!/bin/sh
if [ "$1" = "login" ] && [ "$2" = "--status" ]; then
  printf 'Signed in as grace@example.com (Google OAuth).\\n'
  exit 0
fi
if [ "$1" = "models" ]; then
  printf 'gemini-4-neon-high\\tGemini Neon (High)\\n'
  printf 'gemini-helium-low\\tGemini Helium (Low)\\n'
  exit 0
fi
exit 1
`;

  writeFileSync(agyBinPath, agyScript, "utf-8");
  chmodSync(agyBinPath, 0o755);

  const ghBinPath = path.join(binDir, "gh");

  const ghScript =
    options.ghAuthenticated === true
      ? `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  printf '{"hosts":{"github.com":[{"active":true,"state":"success","login":"grace","scopes":"repo"}]}}\\n'
  exit 0
fi
exit 1
`
      : `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  printf 'You are not logged into any GitHub hosts.\\n' >&2
  exit 1
fi
exit 1
`;

  writeFileSync(ghBinPath, ghScript, "utf-8");
  chmodSync(ghBinPath, 0o755);

  const env = buildIsolatedCliEnv({
    prependPathDirs: [binDir],
    xdgStateHome,
    xdgConfigHome,
    homeDir,
  });

  env.XDG_DATA_HOME = xdgDataHome;

  return {
    rootDir,
    projectDir,
    binDir,
    env,
    cleanup: (): void => {
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
};

describe.skipIf(process.platform === "win32")(
  "hopper init and hopper setup POSIX PTY regression",
  () => {
    test(
      "hopper init interactive select scaffolds Starter Config with zero screen clears and restored terminal",
      async () => {
        const ws = createSetupInitPtyWorkspace({
          prefix: "hopper-init-pty-success-",
        });

        const pty = spawnHopperInPty({
          args: ["init"],
          cwd: ws.projectDir,
          env: ws.env,
        });

        try {
          await pty.waitForOutput("Select default Pipeline");
          // Navigate down with 'j' to Shared and submit
          pty.write("j");
          await Bun.sleep(KEY_SETTLE_DELAY_MS);
          pty.write("\r");

          await pty.waitForOutput("Select Primary model");
          pty.write("\r");

          await pty.waitForOutput("Select Summarizer model");
          pty.write("\r");

          const result = await pty.waitForExit();

          expect(result.exitCode).toBe(0);
          expect(result.strippedOutput).toContain(
            "? Select default Pipeline Shared"
          );
          expect(result.strippedOutput).toContain(
            "? Select Primary model Gemini Neon (High)"
          );
          expect(result.strippedOutput).toContain("Starter Config created");
          assertNoScreenClearAndRestoredTerminal(result);

          const configPath = path.join(ws.projectDir, HOPPER_CONFIG_FILENAME);
          expect(existsSync(configPath)).toBe(true);

          const writtenConfig = HopperConfigSchema.parse(
            JSON.parse(readFileSync(configPath, "utf-8"))
          );

          expect(writtenConfig.defaultPipeline).toBe(
            "implement-and-ship-shared"
          );
        } finally {
          pty.close();
          ws.cleanup();
        }
      },
      PTY_TEST_TIMEOUT_MS
    );

    test(
      "hopper init Ctrl+C during select exits 130 with zero screen clears and writes nothing",
      async () => {
        const ws = createSetupInitPtyWorkspace({
          prefix: "hopper-init-pty-cancel-",
        });

        const pty = spawnHopperInPty({
          args: ["init"],
          cwd: ws.projectDir,
          env: ws.env,
        });

        try {
          await pty.waitForOutput("Select default Pipeline");
          pty.write(CTRL_C);

          const result = await pty.waitForExit();

          expect(result.exitCode).toBe(130);
          expect(
            existsSync(path.join(ws.projectDir, HOPPER_CONFIG_FILENAME))
          ).toBe(false);
          assertNoScreenClearAndRestoredTerminal(result);
        } finally {
          pty.close();
          ws.cleanup();
        }
      },
      PTY_TEST_TIMEOUT_MS
    );

    test(
      "hopper setup masks password input without leaking secrets and cancels cleanly on Ctrl+C with zero screen clears",
      async () => {
        const ws = createSetupInitPtyWorkspace({
          prefix: "hopper-setup-pty-password-",
          ghAuthenticated: false,
        });

        const pty = spawnHopperInPty({
          args: ["setup"],
          cwd: ws.projectDir,
          env: ws.env,
        });

        const secret = "ghp_PtySecretNeverEchoed99";

        try {
          await pty.waitForOutput("GitHub authentication:");
          // First option is "Enter a GitHub PAT (save to Credentials Store)"
          pty.write("\r");

          await pty.waitForOutput("GitHub Personal Access Token:");
          pty.write(secret);
          await pty.waitForOutput("*".repeat(secret.length));
          pty.write(CTRL_C);

          const result = await pty.waitForExit();

          expect(result.exitCode).toBe(130);
          expect(result.strippedOutput).toContain("Setup cancelled.");
          expect(result.rawOutput).not.toContain(secret);
          expect(result.rawOutput).not.toContain("PtySecretNeverEchoed");
          assertNoScreenClearAndRestoredTerminal(result);
        } finally {
          pty.close();
          ws.cleanup();
        }
      },
      PTY_TEST_TIMEOUT_MS
    );

    test(
      "hopper setup interactive completion preserves Setup summary in scrollback with zero screen clears",
      async () => {
        const ws = createSetupInitPtyWorkspace({
          prefix: "hopper-setup-pty-complete-",
          ghAuthenticated: true,
        });

        const pty = spawnHopperInPty({
          args: ["setup"],
          cwd: ws.projectDir,
          env: ws.env,
        });

        try {
          await pty.waitForOutput("GitHub authentication:");
          // First option is "Use existing gh CLI session (@grace)"
          pty.write("\r");

          await pty.waitForOutput(
            "Scaffold the Bun + TypeScript Starter Config"
          );
          // Decline Step 4 Starter Config
          pty.write("n");

          const result = await pty.waitForExit();

          expect(result.exitCode).toBe(0);
          expect(result.strippedOutput).toContain("Setup summary:");
          expect(result.strippedOutput).toContain("GitHub auth: ready");
          expect(result.strippedOutput).toContain("Antigravity auth: ready");
          expect(result.strippedOutput).toContain("Starter Config: skipped");
          assertNoScreenClearAndRestoredTerminal(result);
        } finally {
          pty.close();
          ws.cleanup();
        }
      },
      PTY_TEST_TIMEOUT_MS
    );
  }
);
