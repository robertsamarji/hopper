import { describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  buildAgyPromptArgs,
  defaultAgyPromptProcessRunner,
  formatDeniedActionsSummary,
  mapPermissionsToAgyFlags,
  parseAgyErrorFromStderr,
  runAgyPromptTurn,
  runAgySummarizationTurn,
} from "./agy-runner.ts";
import type {
  AgyPromptProcessOptions,
  AgyPromptProcessRunner,
} from "./agy-runner.ts";
import type { ResolvedGitHubAuth } from "./github-auth.ts";
import type { PromptPermissions } from "./hopper-config-schema.ts";
import { createSecretRedactor } from "./redaction.ts";
import { HOPPER_STEP_SUMMARIZATION_PROMPT } from "./run-context.ts";

const TOKEN_AUTH: ResolvedGitHubAuth = {
  kind: "token",
  token: "ghp_agy_runner_secret_token_98765",
  source: "hopper-env",
};

const createStaticAgyRunner =
  (result: {
    exitCode: number;
    stdout: string;
    stderr: string;
  }): AgyPromptProcessRunner =>
  async () =>
    await Promise.resolve(result);

const createThrowingAgyRunner =
  (failure: Error): AgyPromptProcessRunner =>
  async () =>
    await Promise.reject(failure);

describe("mapPermissionsToAgyFlags & buildAgyPromptArgs", () => {
  it("maps all 4 permission modes 1-to-1 to exact agy CLI flags", () => {
    const cases: [PromptPermissions, string[]][] = [
      ["plan", ["--mode", "plan"]],
      ["accept-edits", ["--mode", "accept-edits"]],
      ["auto", ["--mode", "auto"]],
      ["dangerously-skip", ["--dangerously-skip-permissions"]],
    ];

    for (const [permissions, expectedFlags] of cases) {
      expect(mapPermissionsToAgyFlags(permissions)).toEqual(expectedFlags);
    }
  });

  it("constructs exact headless agy arguments without -p and with optional --conversation", () => {
    const freshArgs = buildAgyPromptArgs({
      model: "gemini-4-neon-high",
      permissions: "auto",
      timeoutSeconds: 600,
    });

    expect(freshArgs).toEqual([
      "agy",
      "--input-format",
      "text",
      "--output-format",
      "json",
      "--disable-slash-commands",
      "--model",
      "gemini-4-neon-high",
      "--print-timeout",
      "600s",
      "--mode",
      "auto",
    ]);
    expect(freshArgs).not.toContain("-p");

    const resumedArgs = buildAgyPromptArgs({
      model: "gemini-helium-low",
      permissions: "dangerously-skip",
      timeoutSeconds: 120,
      conversationId: "conv-abc-123",
    });

    expect(resumedArgs).toEqual([
      "agy",
      "--input-format",
      "text",
      "--output-format",
      "json",
      "--disable-slash-commands",
      "--model",
      "gemini-helium-low",
      "--print-timeout",
      "120s",
      "--dangerously-skip-permissions",
      "--conversation",
      "conv-abc-123",
    ]);
  });

  it("omits --disable-slash-commands only for plan mode and retains it for all other permission modes", () => {
    const planArgs = buildAgyPromptArgs({
      model: "gemini-4-neon-high",
      permissions: "plan",
      timeoutSeconds: 300,
    });

    expect(planArgs).toEqual([
      "agy",
      "--input-format",
      "text",
      "--output-format",
      "json",
      "--model",
      "gemini-4-neon-high",
      "--print-timeout",
      "300s",
      "--mode",
      "plan",
    ]);
    expect(planArgs).not.toContain("--disable-slash-commands");

    const resumedPlanArgs = buildAgyPromptArgs({
      model: "gemini-4-neon-high",
      permissions: "plan",
      timeoutSeconds: 180,
      conversationId: "conv-plan-1",
    });

    expect(resumedPlanArgs).toEqual([
      "agy",
      "--input-format",
      "text",
      "--output-format",
      "json",
      "--model",
      "gemini-4-neon-high",
      "--print-timeout",
      "180s",
      "--mode",
      "plan",
      "--conversation",
      "conv-plan-1",
    ]);
    expect(resumedPlanArgs).not.toContain("--disable-slash-commands");

    for (const permissions of [
      "accept-edits",
      "auto",
      "dangerously-skip",
    ] as const) {
      const args = buildAgyPromptArgs({
        model: "gemini-4-neon-high",
        permissions,
        timeoutSeconds: 300,
      });

      expect(args).toContain("--disable-slash-commands");
    }
  });
});

describe("parseAgyErrorFromStderr", () => {
  it("parses structured AGY_ERROR JSON line from stderr", () => {
    const stderr = [
      "[agy] print timeout after 1ms",
      'AGY_ERROR: {"short_error":"print timeout after 1ms","status":"DEADLINE_EXCEEDED","retryable":false,"reason":"print_timeout"}',
    ].join("\n");

    const parsed = parseAgyErrorFromStderr(stderr);

    expect(parsed).toEqual({
      short_error: "print timeout after 1ms",
      status: "DEADLINE_EXCEEDED",
      retryable: false,
      reason: "print_timeout",
    });
  });

  it("returns null when stderr has no valid AGY_ERROR JSON object", () => {
    expect(parseAgyErrorFromStderr("plain warning\n")).toBeNull();
    expect(parseAgyErrorFromStderr("AGY_ERROR: not-json")).toBeNull();
  });
});

describe("runAgyPromptTurn", () => {
  it("pipes payload via stdin in projectRoot with buildGitHubChildEnv and succeeds when all 3 checks pass", async () => {
    let capturedArgs: string[] = [];
    let capturedOptions: AgyPromptProcessOptions | undefined;
    const surfacedStderr: string[] = [];

    const runProcess: AgyPromptProcessRunner = async (args, options) => {
      capturedArgs = args;
      capturedOptions = options;

      return await Promise.resolve({
        exitCode: 0,
        stdout: JSON.stringify({
          conversation_id: "conv-1",
          status: "SUCCESS",
          response: "Implemented feature.",
          duration_seconds: 12.5,
          num_turns: 2,
        }),
        stderr: "soft-deny: tool write_outside_workspace denied\n",
      });
    };

    const result = await runAgyPromptTurn({
      model: "gemini-4-neon-high",
      permissions: "accept-edits",
      timeoutSeconds: 300,
      stdin: "<hopper-issue>...</hopper-issue>\n\nImplement #44",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      env: { PATH: "/usr/bin", CUSTOM_VAR: "1" },
      runProcess,
      onStderr: (text) => {
        surfacedStderr.push(text);
      },
    });

    expect(capturedArgs).toEqual([
      "agy",
      "--input-format",
      "text",
      "--output-format",
      "json",
      "--disable-slash-commands",
      "--model",
      "gemini-4-neon-high",
      "--print-timeout",
      "300s",
      "--mode",
      "accept-edits",
    ]);
    expect(capturedOptions?.cwd).toBe("/workspace/repo");
    expect(capturedOptions?.stdin).toBe(
      "<hopper-issue>...</hopper-issue>\n\nImplement #44"
    );
    expect(capturedOptions?.env.GH_TOKEN).toBe(TOKEN_AUTH.token);
    expect(capturedOptions?.env.CUSTOM_VAR).toBe("1");

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.conversationId).toBe("conv-1");
      expect(result.response).toBe("Implemented feature.");
      expect(result.stderr).toBe(
        "soft-deny: tool write_outside_workspace denied\n"
      );
      expect(result.durationSeconds).toBe(12.5);
      expect(result.numTurns).toBe(2);
    }

    expect(surfacedStderr).toEqual([
      "soft-deny: tool write_outside_workspace denied\n",
    ]);
  });

  it("fails when exitCode is 0 but finished_reason is present", async () => {
    const result = await runAgyPromptTurn({
      model: "gemini-4-neon-high",
      permissions: "auto",
      timeoutSeconds: 60,
      stdin: "prompt",
      cwd: "/workspace/repo",
      auth: { kind: "gh-cli" },
      runProcess: createStaticAgyRunner({
        exitCode: 0,
        stdout: JSON.stringify({
          conversation_id: "conv-2",
          status: "SUCCESS",
          response: "partial",
          finished_reason: "print_timeout",
        }),
        stderr: "",
      }),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("agy-error");
      expect(result.exitCode).toBe(0);
      expect(result.finishedReason).toBe("print_timeout");
      expect(result.message).toContain("print_timeout");
    }
  });

  it("fails when exitCode is 0 but status is not SUCCESS", async () => {
    const result = await runAgyPromptTurn({
      model: "gemini-4-neon-high",
      permissions: "plan",
      timeoutSeconds: 60,
      stdin: "prompt",
      cwd: "/workspace/repo",
      auth: { kind: "gh-cli" },
      runProcess: createStaticAgyRunner({
        exitCode: 0,
        stdout: JSON.stringify({
          conversation_id: "conv-3",
          status: "ERROR",
          error: "Model returned error",
        }),
        stderr: "",
      }),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("agy-error");
      expect(result.status).toBe("ERROR");
      expect(result.message).toContain("Model returned error");
    }
  });

  it("surfaces parsed AGY_ERROR details on timeout / exit 3 failure and redacts tokens", async () => {
    const runProcess: AgyPromptProcessRunner = async () =>
      await Promise.resolve({
        exitCode: 3,
        stdout: JSON.stringify({
          conversation_id: "conv-4",
          status: "ERROR",
          finished_reason: "print_timeout",
          response: "partial",
        }),
        stderr: [
          `leaked ${TOKEN_AUTH.token}`,
          'AGY_ERROR: {"short_error":"print timeout after 60s","status":"DEADLINE_EXCEEDED","retryable":false,"reason":"print_timeout"}',
        ].join("\n"),
      });

    const result = await runAgyPromptTurn({
      model: "gemini-4-neon-high",
      permissions: "auto",
      timeoutSeconds: 60,
      stdin: "prompt",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      runProcess,
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("agy-error");
      expect(result.exitCode).toBe(3);
      expect(result.agyError?.status).toBe("DEADLINE_EXCEEDED");
      expect(result.agyError?.reason).toBe("print_timeout");
      expect(result.message).toContain("DEADLINE_EXCEEDED");
      expect(result.message).toContain("print timeout after 60s");
      expect(result.stderr).not.toContain(TOKEN_AUTH.token);
      expect(result.stderr).toContain("[REDACTED]");
    }
  });

  it("fails with malformed-json when stdout is not valid JSON", async () => {
    const result = await runAgyPromptTurn({
      model: "gemini-4-neon-high",
      permissions: "auto",
      timeoutSeconds: 60,
      stdin: "prompt",
      cwd: "/workspace/repo",
      auth: { kind: "gh-cli" },
      runProcess: createStaticAgyRunner({
        exitCode: 0,
        stdout: "not-json-output",
        stderr: "",
      }),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("malformed-json");
      expect(result.exitCode).toBe(0);
    }
  });

  it("fails with agy-error on exit 1 or exit 2 when stdout is empty", async () => {
    const result = await runAgyPromptTurn({
      model: "gemini-4-neon-high",
      permissions: "auto",
      timeoutSeconds: 60,
      stdin: "prompt",
      cwd: "/workspace/repo",
      auth: { kind: "gh-cli" },
      runProcess: createStaticAgyRunner({
        exitCode: 2,
        stdout: "",
        stderr: "Error: unknown flag --bad-flag\n",
      }),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("agy-error");
      expect(result.exitCode).toBe(2);
      expect(result.message).toContain("exited with code 2");
      expect(result.message).toContain("unknown flag --bad-flag");
    }
  });

  it("fails with malformed-json when stdout succeeds without conversation_id", async () => {
    const result = await runAgyPromptTurn({
      model: "gemini-4-neon-high",
      permissions: "auto",
      timeoutSeconds: 60,
      stdin: "prompt",
      cwd: "/workspace/repo",
      auth: { kind: "gh-cli" },
      runProcess: createStaticAgyRunner({
        exitCode: 0,
        stdout: JSON.stringify({
          status: "SUCCESS",
          response: "done",
        }),
        stderr: "",
      }),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("malformed-json");
      expect(result.message).toContain("conversation_id");
    }
  });

  it("fails with spawn-error when runProcess throws", async () => {
    const result = await runAgyPromptTurn({
      model: "gemini-4-neon-high",
      permissions: "auto",
      timeoutSeconds: 60,
      stdin: "prompt",
      cwd: "/workspace/repo",
      auth: { kind: "gh-cli" },
      runProcess: createThrowingAgyRunner(new Error("ENOENT: agy not found")),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("spawn-error");
      expect(result.exitCode).toBeNull();
      expect(result.message).toContain("ENOENT: agy not found");
    }
  });
});

describe("runAgySummarizationTurn", () => {
  it("runs a --mode auto follow-up with --disable-slash-commands on the step conversation_id with the built-in handoff prompt", async () => {
    let capturedArgs: string[] = [];
    let capturedOptions: AgyPromptProcessOptions | undefined;

    const runProcess: AgyPromptProcessRunner = async (args, options) => {
      capturedArgs = args;
      capturedOptions = options;

      return await Promise.resolve({
        exitCode: 0,
        stdout: JSON.stringify({
          conversation_id: "conv-step-1",
          status: "SUCCESS",
          response: "  Updated parser and verified tests.  \n",
        }),
        stderr: "",
      });
    };

    const result = await runAgySummarizationTurn({
      conversationId: "conv-step-1",
      model: "gemini-helium-low",
      timeoutSeconds: 120,
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      runProcess,
    });

    expect(capturedArgs).toEqual([
      "agy",
      "--input-format",
      "text",
      "--output-format",
      "json",
      "--disable-slash-commands",
      "--model",
      "gemini-helium-low",
      "--print-timeout",
      "120s",
      "--mode",
      "auto",
      "--conversation",
      "conv-step-1",
    ]);
    expect(capturedOptions?.stdin).toBe(HOPPER_STEP_SUMMARIZATION_PROMPT);

    expect(result.ok).toBe(true);

    if (result.ok) {
      expect(result.conversationId).toBe("conv-step-1");
      expect(result.response).toBe("Updated parser and verified tests.");
    }
  });

  it("fails fast with empty-response when trimmed summarization response is blank", async () => {
    const result = await runAgySummarizationTurn({
      conversationId: "conv-step-1",
      model: "gemini-helium-low",
      timeoutSeconds: 120,
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      runProcess: createStaticAgyRunner({
        exitCode: 0,
        stdout: JSON.stringify({
          conversation_id: "conv-step-1",
          status: "SUCCESS",
          response: "   \n\t  ",
        }),
        stderr: "",
      }),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("empty-response");
      expect(result.message).toContain("empty response");
    }
  });

  it("fails fast when the 3-part agy success check fails during summarization", async () => {
    const result = await runAgySummarizationTurn({
      conversationId: "conv-step-1",
      model: "gemini-helium-low",
      timeoutSeconds: 120,
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      runProcess: createStaticAgyRunner({
        exitCode: 0,
        stdout: JSON.stringify({
          conversation_id: "conv-step-1",
          status: "SUCCESS",
          finished_reason: "MAX_TURNS",
          response: "Partial summary",
        }),
        stderr: "",
      }),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("agy-error");
      expect(result.finishedReason).toBe("MAX_TURNS");
    }
  });
});

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

const waitForFile = async (
  filePath: string,
  timeoutMs: number
): Promise<string> => {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- Polling for child PID file creation in subprocess test.
      const rawContent = await readFile(filePath, "utf-8");
      const content = rawContent.trim();

      if (content.length > 0) {
        return content;
      }
    } catch {
      // File not yet created.
    }

    // oxlint-disable-next-line no-await-in-loop -- Short polling interval in subprocess test.
    await Bun.sleep(25);
  }

  throw new Error(`Timed out waiting for file ${filePath}.`);
};

describe("defaultAgyPromptProcessRunner & runAgyPromptTurn cancellation", () => {
  it("terminates detached process group via SIGTERM -> grace -> SIGKILL and returns drained stdout/stderr", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "hopper-agy-cancel-"));
    const readyFile = path.join(tempDir, "ready.pid");

    try {
      const controller = new AbortController();

      const script = [
        'trap "" TERM',
        "sh -c 'trap \"\" TERM; sleep 60' &",
        "child_pid=$!",
        `printf "%s" "$child_pid" > "${readyFile}"`,
        'printf "partial-stdout"',
        'printf "partial-stderr" >&2',
        "sleep 60",
      ].join("\n");

      const procPromise = defaultAgyPromptProcessRunner(
        ["/bin/sh", "-c", script],
        {
          cwd: tempDir,
          env: process.env,
          stdin: "prompt payload",
          signal: controller.signal,
          cancelGracePeriodMs: 120,
        }
      );

      const childPid = Number(await waitForFile(readyFile, 5000));
      expect(isProcessAlive(childPid)).toBe(true);

      controller.abort();

      const result = await procPromise;

      expect("interrupted" in result && result.interrupted).toBe(true);
      expect(result.stdout).toContain("partial-stdout");
      expect(result.stderr).toContain("partial-stderr");

      await Bun.sleep(50);
      expect(isProcessAlive(childPid)).toBe(false);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("escalates immediately to SIGKILL on forceKillSignal", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "hopper-agy-force-"));
    const readyFile = path.join(tempDir, "ready.pid");

    try {
      const controller = new AbortController();
      const forceController = new AbortController();

      const script = [
        'trap "" TERM',
        "sh -c 'trap \"\" TERM; sleep 60' &",
        "child_pid=$!",
        `printf "%s" "$child_pid" > "${readyFile}"`,
        "sleep 60",
      ].join("\n");

      const procPromise = defaultAgyPromptProcessRunner(
        ["/bin/sh", "-c", script],
        {
          cwd: tempDir,
          env: process.env,
          stdin: "prompt payload",
          signal: controller.signal,
          forceKillSignal: forceController.signal,
          cancelGracePeriodMs: 10_000,
        }
      );

      const childPid = Number(await waitForFile(readyFile, 5000));
      expect(isProcessAlive(childPid)).toBe(true);

      const startedAt = Date.now();
      controller.abort();
      await Bun.sleep(50);
      forceController.abort();

      const result = await procPromise;
      const elapsedMs = Date.now() - startedAt;

      expect("interrupted" in result && result.interrupted).toBe(true);
      expect(elapsedMs).toBeLessThan(3000);

      await Bun.sleep(50);
      expect(isProcessAlive(childPid)).toBe(false);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("handles EPIPE safely when child exits before reading stdin", async () => {
    const result = await defaultAgyPromptProcessRunner(
      ["/bin/sh", "-c", "exit 0"],
      {
        cwd: process.cwd(),
        env: process.env,
        stdin: "x".repeat(256 * 1024),
      }
    );

    expect(result.exitCode).toBe(0);
  });

  it("returns interrupted with redacted stdout/stderr from runAgyPromptTurn", async () => {
    const controller = new AbortController();

    const result = await runAgyPromptTurn({
      model: "gemini-4-neon-high",
      permissions: "auto",
      timeoutSeconds: 60,
      stdin: "Do work",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      signal: controller.signal,
      runProcess: async () => {
        controller.abort();

        return await Promise.resolve({
          interrupted: true,
          exitCode: null,
          stdout: `partial ${TOKEN_AUTH.token}`,
          stderr: `stderr ${TOKEN_AUTH.token}`,
        });
      },
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("interrupted");
      expect(result.stdout).toBe("partial [REDACTED]");
      expect(result.stderr).toBe("stderr [REDACTED]");
    }
  });

  it("redacts response, summary, stderr, failure stdout/message, and agyError via injected SecretRedactor", async () => {
    const customSecret = "provider_secret_value_abcdef123";
    const redactor = createSecretRedactor({ literals: [customSecret] });

    const successTurn = await runAgyPromptTurn({
      model: "gemini-4-neon-high",
      permissions: "auto",
      timeoutSeconds: 60,
      stdin: "prompt",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      redactor,
      runProcess: createStaticAgyRunner({
        exitCode: 0,
        stdout: JSON.stringify({
          conversation_id: "conv-redacted",
          status: "SUCCESS",
          response: `Used key ${customSecret} and Authorization: Bearer my_bearer_secret`,
        }),
        stderr: `warn ${customSecret}`,
      }),
    });

    expect(successTurn.ok).toBe(true);

    if (successTurn.ok) {
      expect(successTurn.response).toBe(
        "Used key [REDACTED] and Authorization: Bearer [REDACTED]"
      );
      expect(successTurn.stderr).toBe("warn [REDACTED]");
    }

    const summaryTurn = await runAgySummarizationTurn({
      conversationId: "conv-redacted",
      model: "gemini-helium-low",
      timeoutSeconds: 60,
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      redactor,
      runProcess: createStaticAgyRunner({
        exitCode: 0,
        stdout: JSON.stringify({
          conversation_id: "conv-redacted",
          status: "SUCCESS",
          response: `Summary with ${customSecret}`,
        }),
        stderr: "",
      }),
    });

    expect(summaryTurn.ok).toBe(true);

    if (summaryTurn.ok) {
      expect(summaryTurn.response).toBe("Summary with [REDACTED]");
    }

    const failedTurn = await runAgyPromptTurn({
      model: "gemini-4-neon-high",
      permissions: "auto",
      timeoutSeconds: 60,
      stdin: "prompt",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      redactor,
      runProcess: createStaticAgyRunner({
        exitCode: 2,
        stdout: JSON.stringify({
          status: "ERROR",
          error: `api error ${customSecret}`,
        }),
        stderr: `AGY_ERROR: {"short_error":"bad ${customSecret}","status":"UNAUTHENTICATED"}`,
      }),
    });

    expect(failedTurn.ok).toBe(false);

    if (!failedTurn.ok) {
      expect(failedTurn.stdout).not.toContain(customSecret);
      expect(failedTurn.stderr).not.toContain(customSecret);
      expect(failedTurn.message).not.toContain(customSecret);
      expect(failedTurn.agyError?.short_error).toBe("bad [REDACTED]");
      expect(failedTurn.deniedActions).toEqual([]);
    }
  });
});

describe("formatDeniedActionsSummary", () => {
  it("formats action + display_name, collapses duplicates in first-seen order, and handles missing fields", () => {
    expect(formatDeniedActionsSummary([])).toBe("");

    expect(
      formatDeniedActionsSummary([
        { action: "command", display_name: "Bash" },
        { action: "edit_file" },
        { action: "command", display_name: "Bash" },
        { display_name: "WebFetch" },
        { action: "   ", display_name: "   ", tool: "mcp_query" },
        { action: "command", display_name: "Bash" },
      ])
    ).toBe(
      'command (Bash) ×3, edit_file, WebFetch, {"action":"   ","display_name":"   ","tool":"mcp_query"}'
    );
  });
});

describe("runAgyPromptTurn & runAgySummarizationTurn denied_actions handling", () => {
  it("treats omitted, null, and empty denied_actions as normal success", async () => {
    const payloads = [
      {
        conversation_id: "conv-omitted",
        status: "SUCCESS",
        response: "ok",
      },
      {
        conversation_id: "conv-null",
        status: "SUCCESS",
        response: "ok",
        denied_actions: null,
      },
      {
        conversation_id: "conv-empty",
        status: "SUCCESS",
        response: "ok",
        denied_actions: [],
      },
    ];

    for (const payload of payloads) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential assertions over small fixture list.
      const result = await runAgyPromptTurn({
        model: "gemini-4-neon-high",
        permissions: "auto",
        timeoutSeconds: 60,
        stdin: "prompt",
        cwd: "/workspace/repo",
        auth: TOKEN_AUTH,
        runProcess: createStaticAgyRunner({
          exitCode: 0,
          stdout: JSON.stringify(payload),
          stderr: "",
        }),
      });

      expect(result.ok).toBe(true);
    }
  });

  it("fails soft-denied turns with permission-denied across all four permissions modes (empty and non-empty response)", async () => {
    const modeExpectations: {
      permissions: PromptPermissions;
      response: string;
      expectedHints: string[];
    }[] = [
      {
        permissions: "plan",
        response: "Starting sub-agent work...",
        expectedHints: ['"auto"', '"dangerously-skip"', "permissions.allow"],
      },
      {
        permissions: "accept-edits",
        response: "",
        expectedHints: ['"auto"', '"dangerously-skip"', "permissions.allow"],
      },
      {
        permissions: "auto",
        response: "Partial sub-agent message before soft-deny",
        expectedHints: [
          "permissions.allow",
          "request-review",
          '"dangerously-skip"',
        ],
      },
      {
        permissions: "dangerously-skip",
        response: "",
        expectedHints: ["permissions.deny"],
      },
    ];

    for (const { permissions, response, expectedHints } of modeExpectations) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential assertions across all four permission modes.
      const result = await runAgyPromptTurn({
        model: "gemini-4-neon-high",
        permissions,
        timeoutSeconds: 60,
        stdin: "prompt",
        cwd: "/workspace/repo",
        auth: TOKEN_AUTH,
        runProcess: createStaticAgyRunner({
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: `conv-${permissions}`,
            status: "SUCCESS",
            response,
            denied_actions: [
              { action: "command", display_name: "Bash" },
              { action: "command", display_name: "Bash" },
            ],
          }),
          stderr: "",
        }),
      });

      expect(result.ok).toBe(false);

      if (!result.ok) {
        expect(result.kind).toBe("permission-denied");
        expect(result.exitCode).toBe(0);
        expect(result.status).toBe("SUCCESS");
        expect(result.finishedReason).toBeNull();
        expect(result.deniedActions).toEqual([
          { action: "command", display_name: "Bash" },
          { action: "command", display_name: "Bash" },
        ]);
        expect(result.message).toContain(`permissions: "${permissions}"`);
        expect(result.message).toContain("command (Bash) ×2");

        for (const hint of expectedHints) {
          expect(result.message).toContain(hint);
        }
      }
    }
  });

  it("preserves agy-error when denied_actions accompanies non-zero exit, non-SUCCESS status, or finished_reason", async () => {
    const cases = [
      {
        exitCode: 1,
        stdout: {
          conversation_id: "conv-exit",
          status: "SUCCESS",
          denied_actions: [{ action: "command", display_name: "Bash" }],
        },
      },
      {
        exitCode: 0,
        stdout: {
          conversation_id: "conv-status",
          status: "ERROR",
          error: "Tool execution aborted",
          denied_actions: [{ action: "write_file", display_name: "WriteFile" }],
        },
      },
      {
        exitCode: 0,
        stdout: {
          conversation_id: "conv-reason",
          status: "SUCCESS",
          finished_reason: "MAX_TURNS",
          denied_actions: [{ action: "command", display_name: "Bash" }],
        },
      },
    ];

    for (const testCase of cases) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential assertions over combined failure cases.
      const result = await runAgyPromptTurn({
        model: "gemini-4-neon-high",
        permissions: "auto",
        timeoutSeconds: 60,
        stdin: "prompt",
        cwd: "/workspace/repo",
        auth: TOKEN_AUTH,
        runProcess: createStaticAgyRunner({
          exitCode: testCase.exitCode,
          stdout: JSON.stringify(testCase.stdout),
          stderr: "",
        }),
      });

      expect(result.ok).toBe(false);

      if (!result.ok) {
        expect(result.kind).toBe("agy-error");
        expect(result.deniedActions).toHaveLength(1);
        expect(result.message).toContain("denied_actions=");
      }
    }
  });

  it("preserves unknown extra fields on denied_actions and recursively redacts secrets in string values", async () => {
    const customSecret = "super_secret_token_999888";
    const redactor = createSecretRedactor({ literals: [customSecret] });

    const result = await runAgyPromptTurn({
      model: "gemini-4-neon-high",
      permissions: "auto",
      timeoutSeconds: 60,
      stdin: "prompt",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      redactor,
      runProcess: createStaticAgyRunner({
        exitCode: 0,
        stdout: JSON.stringify({
          conversation_id: "conv-redact-denied",
          status: "SUCCESS",
          response: "Blocked",
          denied_actions: [
            {
              action: `run ${customSecret}`,
              display_name: "Bash",
              reason: "requires approval",
              nested: {
                command: `curl -H "Authorization: Bearer ${customSecret}" https://example.com`,
                args: [`--token=${customSecret}`, 42, true, null],
              },
            },
          ],
        }),
        stderr: "",
      }),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("permission-denied");
      expect(result.message).not.toContain(customSecret);
      expect(result.stdout).not.toContain(customSecret);
      expect(result.deniedActions).toEqual([
        {
          action: "run [REDACTED]",
          display_name: "Bash",
          reason: "requires approval",
          nested: {
            command:
              'curl -H "Authorization: Bearer [REDACTED]" https://example.com',
            args: ["--token=[REDACTED]", 42, true, null],
          },
        },
      ]);
    }
  });

  it("fails summarization turns with permission-denied when denied_actions is non-empty", async () => {
    const result = await runAgySummarizationTurn({
      conversationId: "conv-step-1",
      model: "gemini-helium-low",
      timeoutSeconds: 120,
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      runProcess: createStaticAgyRunner({
        exitCode: 0,
        stdout: JSON.stringify({
          conversation_id: "conv-step-1",
          status: "SUCCESS",
          response: "Partial handoff summary before tool denial",
          denied_actions: [{ action: "read_file", display_name: "ReadFile" }],
        }),
        stderr: "",
      }),
    });

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.kind).toBe("permission-denied");
      expect(result.deniedActions).toEqual([
        { action: "read_file", display_name: "ReadFile" },
      ]);
      expect(result.message).toContain('permissions: "auto"');
      expect(result.message).toContain("read_file (ReadFile)");
      expect(result.message).toContain("request-review");
    }
  });

  it("returns deniedActions: [] on spawn-error, malformed-json, interrupted, and empty-response failures", async () => {
    const spawnFailure = await runAgyPromptTurn({
      model: "gemini-4-neon-high",
      permissions: "auto",
      timeoutSeconds: 60,
      stdin: "prompt",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      runProcess: createThrowingAgyRunner(new Error("ENOENT")),
    });

    expect(spawnFailure.ok).toBe(false);

    if (!spawnFailure.ok) {
      expect(spawnFailure.kind).toBe("spawn-error");
      expect(spawnFailure.deniedActions).toEqual([]);
    }

    const malformedFailure = await runAgyPromptTurn({
      model: "gemini-4-neon-high",
      permissions: "auto",
      timeoutSeconds: 60,
      stdin: "prompt",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      runProcess: createStaticAgyRunner({
        exitCode: 0,
        stdout: "not-json",
        stderr: "",
      }),
    });

    expect(malformedFailure.ok).toBe(false);

    if (!malformedFailure.ok) {
      expect(malformedFailure.kind).toBe("malformed-json");
      expect(malformedFailure.deniedActions).toEqual([]);
    }

    const controller = new AbortController();
    controller.abort();

    const interruptedFailure = await runAgyPromptTurn({
      model: "gemini-4-neon-high",
      permissions: "auto",
      timeoutSeconds: 60,
      stdin: "prompt",
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      signal: controller.signal,
    });

    expect(interruptedFailure.ok).toBe(false);

    if (!interruptedFailure.ok) {
      expect(interruptedFailure.kind).toBe("interrupted");
      expect(interruptedFailure.deniedActions).toEqual([]);
    }

    const emptySummaryFailure = await runAgySummarizationTurn({
      conversationId: "conv-1",
      model: "gemini-helium-low",
      timeoutSeconds: 60,
      cwd: "/workspace/repo",
      auth: TOKEN_AUTH,
      runProcess: createStaticAgyRunner({
        exitCode: 0,
        stdout: JSON.stringify({
          conversation_id: "conv-1",
          status: "SUCCESS",
          response: "   ",
        }),
        stderr: "",
      }),
    });

    expect(emptySummaryFailure.ok).toBe(false);

    if (!emptySummaryFailure.ok) {
      expect(emptySummaryFailure.kind).toBe("empty-response");
      expect(emptySummaryFailure.deniedActions).toEqual([]);
    }
  });
});
