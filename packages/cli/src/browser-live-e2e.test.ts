import { describe, expect, test } from "bun:test";

import type { HopperConfig } from "../../core/src/hopper-config-schema.ts";
import {
  assertLiveAgyReady,
  assertLiveNpxReady,
  assertSinglePromptRunSucceeded,
  buildLiveCliEnv,
  resolveLiveModel,
} from "./testing/live-e2e-helpers.ts";
import {
  createFakeGhStub,
  createTempGitProject,
  DEFAULT_E2E_FLOW_FILTER,
  runHopperCli,
} from "./testing/pty-e2e-harness.ts";

const LIVE_E2E_ENABLED = process.env.HOPPER_LIVE_E2E === "1";
const LIVE_BROWSER_E2E_ENABLED = process.env.HOPPER_LIVE_BROWSER_E2E === "1";
const LIVE_BROWSER_TEST_TIMEOUT_MS = 180_000;
const LIVE_BROWSER_STEP_TIMEOUT_SECONDS = 150;
const BROWSER_SENTINEL = "HOPPER_BROWSER_LIVE_SENTINEL_9284";

const BROWSER_PREREQUISITES = [
  "Attended /browser live E2E prerequisites:",
  "  1. Authenticated `agy` CLI (`agy login --status`) and `npx` on PATH.",
  "  2. Local Google Chrome v144+ running with remote debugging enabled (be ready to click Allow on Chrome's connection dialog).",
  '  3. `"execute_url(127.0.0.1)"` added to `permissions.allow` in `~/.gemini/antigravity-cli/settings.json`.',
].join("\n");

const makeBrowserSmokeConfig = (model: string, url: string): HopperConfig => ({
  version: 1,
  defaultPipeline: "live-browser-e2e",
  workspace: { mode: "in-place" },
  flow: DEFAULT_E2E_FLOW_FILTER,
  pipelines: {
    "live-browser-e2e": {
      conversation: "isolated",
      steps: [
        {
          name: "verify-browser-sentinel",
          type: "prompt",
          model,
          permissions: "auto",
          slashCommands: ["/browser"],
          timeoutSeconds: LIVE_BROWSER_STEP_TIMEOUT_SECONDS,
          prompt: {
            source: "inline",
            text: [
              `Use the /browser tools to navigate to ${url}.`,
              "Read the exact sentinel text rendered inside `#sentinel` on the page.",
              "Reply with ONLY that exact sentinel string and stop.",
            ].join("\n"),
          },
          addToContext: { mode: "none" },
        },
      ],
    },
  },
});

const createSentinelHtml = (sentinel: string): string =>
  [
    "<!doctype html>",
    '<html lang="en">',
    "  <head>",
    '    <meta charset="utf-8" />',
    `    <title>${sentinel}</title>`,
    "  </head>",
    "  <body>",
    `    <h1 id="sentinel">${sentinel}</h1>`,
    "  </body>",
    "</html>",
  ].join("\n");

describe.skipIf(
  !LIVE_E2E_ENABLED || !LIVE_BROWSER_E2E_ENABLED || process.platform === "win32"
)(
  "Attended /browser live E2E smoke test (HOPPER_LIVE_E2E=1 HOPPER_LIVE_BROWSER_E2E=1)",
  () => {
    test(
      "opens an ephemeral local sentinel page via /browser under auto permissions and persists slashCommands in runs show JSON",
      async () => {
        const model = resolveLiveModel();
        assertLiveAgyReady(process.env, BROWSER_PREREQUISITES);
        assertLiveNpxReady(process.env, BROWSER_PREREQUISITES);

        const html = createSentinelHtml(BROWSER_SENTINEL);

        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch: () =>
            new Response(html, {
              headers: { "content-type": "text/html; charset=utf-8" },
            }),
        });

        let project: ReturnType<typeof createTempGitProject> | undefined;
        let gh: ReturnType<typeof createFakeGhStub> | undefined;

        try {
          const sentinelUrl = `http://127.0.0.1:${server.port}/`;
          project = createTempGitProject(
            makeBrowserSmokeConfig(model, sentinelUrl),
            "hopper-live-browser-e2e-"
          );

          gh = createFakeGhStub([
            {
              number: 1,
              title: "Attended /browser live E2E smoke test",
              body: `Navigate to ${sentinelUrl} with /browser and return the rendered sentinel.`,
            },
          ]);

          const env = buildLiveCliEnv({
            baseEnv: process.env,
            ghBinDir: gh.binDir,
            project,
          });

          const cliResult = await runHopperCli({
            args: ["issue", "1"],
            cwd: project.projectDir,
            env,
          });

          expect(cliResult.exitCode).toBe(0);

          await assertSinglePromptRunSucceeded({
            projectDir: project.projectDir,
            runsDbPath: project.runsDbPath,
            env,
            expectedSlashCommands: ["/browser"],
            expectedWorkspaceMode: "in-place",
            expectedSentinel: BROWSER_SENTINEL,
          });
        } finally {
          await server.stop(true);
          gh?.cleanup();
          project?.cleanup();
        }
      },
      LIVE_BROWSER_TEST_TIMEOUT_MS
    );
  }
);
