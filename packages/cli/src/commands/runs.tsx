import { defineCommand } from "@bunli/core";
import { runTuiRender } from "@bunli/runtime/renderer";
import {
  executeRunsList,
  pickRunsListFlags,
  runsCommandOptions,
  runsDeleteCommand,
  runsShowCommand,
} from "@hopper/core";
import type { RenderInteractiveRunsList } from "@hopper/core";
import type { ReactNode } from "react";

import { RunsTuiApp } from "../runs-tui/runs-tui-app.tsx";

const EXIT_FAILURE = 1;

export interface RunsTuiGuardInput {
  stdoutIsTTY: boolean;
  stdinIsTTY: boolean;
  isCI: boolean;
  formatExplicit: boolean;
}

export const shouldLaunchRunsTui = ({
  stdoutIsTTY,
  stdinIsTTY,
  isCI,
  formatExplicit,
}: RunsTuiGuardInput): boolean =>
  stdoutIsTTY && stdinIsTTY && !isCI && !formatExplicit;

const writeStderrLine = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

const renderRunsTui: RenderInteractiveRunsList = async ({
  store,
  scope,
  query,
  initialRuns,
}) => {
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
        `Unknown subcommand or argument "${positional[0]}". Expected "hopper runs [options]", "hopper runs show <run-id>", or "hopper runs delete <run-id...> | --flow <flow-id>".`
      );
      process.exitCode = EXIT_FAILURE;

      return;
    }

    const listFlags = pickRunsListFlags(flags);

    const canLaunchTui = shouldLaunchRunsTui({
      stdoutIsTTY: process.stdout.isTTY,
      stdinIsTTY: process.stdin.isTTY,
      isCI: terminal.isCI,
      formatExplicit,
    });

    const result = await executeRunsList(listFlags, {
      cwd,
      env,
      formatExplicit,
      output,
      renderInteractive: canLaunchTui ? renderRunsTui : undefined,
    });

    if (result.exitCode !== 0) {
      process.exitCode = result.exitCode;
    }
  },
});

Object.defineProperty(baseInteractiveRunsCommand, "commands", {
  value: [runsShowCommand, runsDeleteCommand],
  enumerable: true,
  configurable: true,
});

export const interactiveRunsCommand = baseInteractiveRunsCommand;
