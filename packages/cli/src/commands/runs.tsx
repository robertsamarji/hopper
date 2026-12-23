import { defineCommand } from "@bunli/core";
import { runTuiRender } from "@bunli/runtime/renderer";
import {
  buildListRunsFilter,
  createRunStore,
  executeRunsList,
  parseRunsListFlags,
  resolveRunsScope,
  runsCommandOptions,
  runsDeleteCommand,
  runsShowCommand,
  RunStoreError,
} from "@hopper/core";
import type { ReactNode } from "react";

import { shouldLaunchRunsTui } from "../runs-tui/guard.ts";
import { RunsTuiApp } from "../runs-tui/runs-tui-app.tsx";
import { resolveStoreEmptyState } from "../runs-tui/state.ts";

const EXIT_FAILURE = 1;

const writeStdoutLine = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const writeStderrLine = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

const baseInteractiveRunsCommand = defineCommand({
  name: "runs",
  description: "List and inspect recorded Pipeline Runs",
  options: runsCommandOptions,
  handler: async ({
    positional,
    flags,
    cwd,
    env,
    terminal,
    formatExplicit,
    output,
  }) => {
    if (positional.length > 0) {
      writeStderrLine(
        `Unknown subcommand or argument "${positional[0]}". Expected "hopper runs [options]", "hopper runs show <run-id>", or "hopper runs delete <run-id...>".`
      );
      process.exitCode = EXIT_FAILURE;

      return;
    }

    const canLaunchTui = shouldLaunchRunsTui({
      stdoutIsTTY: process.stdout.isTTY,
      stdinIsTTY: process.stdin.isTTY,
      isCI: terminal.isCI,
      formatExplicit,
    });

    if (!canLaunchTui) {
      const result = await executeRunsList(
        {
          all: flags.all,
          repo: flags.repo,
          status: flags.status,
          issue: flags.issue,
          pipeline: flags.pipeline,
          limit: flags.limit,
        },
        {
          cwd,
          env,
          formatExplicit,
          output,
        }
      );

      if (result.exitCode !== 0) {
        process.exitCode = result.exitCode;
      }

      return;
    }

    const parsedResult = parseRunsListFlags({
      all: flags.all,
      repo: flags.repo,
      status: flags.status,
      issue: flags.issue,
      pipeline: flags.pipeline,
      limit: flags.limit,
    });

    if (!parsedResult.ok) {
      writeStderrLine(parsedResult.message);
      process.exitCode = EXIT_FAILURE;

      return;
    }

    const { query } = parsedResult;
    const scope = await resolveRunsScope(query.scope, { cwd });
    const store = createRunStore({ env });

    try {
      const filter = buildListRunsFilter(scope, query);
      const initialRuns = store.listRuns(filter);

      if (initialRuns.length === 0) {
        const emptyState = resolveStoreEmptyState(store, scope, query);

        for (const line of emptyState.lines) {
          writeStdoutLine(line);
        }

        return;
      }

      await runTuiRender({
        command: {
          render: (): ReactNode => (
            <RunsTuiApp
              store={store}
              scope={scope}
              query={query}
              initialRuns={initialRuns}
            />
          ),
        },
        rendererOptions: {
          bufferMode: "alternate",
          useMouse: false,
          exitOnCtrlC: true,
        },
      });
    } catch (error) {
      if (error instanceof RunStoreError) {
        writeStderrLine(error.message);
        process.exitCode = EXIT_FAILURE;

        return;
      }

      throw error;
    } finally {
      store.close();
    }
  },
});

Object.defineProperty(baseInteractiveRunsCommand, "commands", {
  value: [runsShowCommand, runsDeleteCommand],
  enumerable: true,
  configurable: true,
});

export const interactiveRunsCommand = baseInteractiveRunsCommand;
