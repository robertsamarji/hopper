#!/usr/bin/env -S bun --no-env-file
import { createCLI } from "@bunli/core";
import {
  createUpgradeCommand,
  flowCommand,
  HOPPER_CLI_NAME,
  initCommand,
  INTERNAL_UPDATE_CHECK_ENV,
  issueCommand,
  refreshUpdateCheckCache,
  runPeriodicUpdateCheck,
  setupCommand,
  uninstallCommand,
} from "@hopper/core";
import { logger } from "@hopper/utils";

import pkg from "../package.json" with { type: "json" };
import { interactiveRunsCommand } from "./commands/runs.tsx";

if (process.env[INTERNAL_UPDATE_CHECK_ENV] === "1") {
  await refreshUpdateCheckCache();
  process.exit(0);
}

const getInvokedCommandName = (argv: readonly string[]): string | undefined => {
  for (const arg of argv) {
    if (!arg.startsWith("-")) {
      return arg;
    }
  }

  return undefined;
};

const cli = await createCLI({
  name: HOPPER_CLI_NAME,
  version: pkg.version,
  description: pkg.description,
  plugins: [],
});

cli.command(setupCommand);

cli.command(initCommand);

cli.command(issueCommand);

cli.command(flowCommand);

cli.command(interactiveRunsCommand);

cli.command(createUpgradeCommand(pkg.version));

cli.command(uninstallCommand);

try {
  await cli.run();
} catch (error) {
  logger.error("CLI failed:", error);
  process.exit(1);
}

const updateCheck = runPeriodicUpdateCheck({
  currentVersion: pkg.version,
  commandName: getInvokedCommandName(process.argv.slice(2)),
});

if (updateCheck.notice !== null) {
  process.stderr.write(`${updateCheck.notice}\n`);
}
