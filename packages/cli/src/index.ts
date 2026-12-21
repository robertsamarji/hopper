#!/usr/bin/env -S bun --no-env-file
import { createCLI } from "@bunli/core";
import { HOPPER_CLI_NAME } from "@hopper/core";
import { logger } from "@hopper/utils";

import pkg from "../package.json" with { type: "json" };

const cli = await createCLI({
  name: HOPPER_CLI_NAME,
  version: pkg.version,
  description: pkg.description,
  plugins: [],
});

try {
  await cli.run();
} catch (error) {
  logger.error("CLI failed:", error);
  process.exit(1);
}
