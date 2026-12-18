#!/usr/bin/env bun
import { createCLI } from "@bunli/core";
import { processCommand, analyzeCommand } from "@hopper/core";
import { logger } from "@hopper/utils";

const cli = await createCLI({
  name: "hopper",
  version: "0.1.0",
  description: "A CLI built with Bunli",
});

// Add commands
cli.command(processCommand);
cli.command(analyzeCommand);

// Run CLI
try {
  await cli.run();
} catch (error) {
  logger.error("CLI failed:", error);
  process.exit(1);
}
