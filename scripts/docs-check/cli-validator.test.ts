import { describe, expect, test } from "bun:test";

import {
  buildLiveCliCatalog,
  tokenizeShellScript,
  validateCliBlock,
} from "./cli-validator.ts";

describe("Bunli CLI shell tokenizer and validator", () => {
  test("derives live Bunli commands and flags while excluding internal CLI flags", () => {
    const catalog = buildLiveCliCatalog();

    const commandNames = [...catalog.commands.keys()];
    commandNames.sort();

    expect(commandNames).toEqual([
      "flow",
      "init",
      "issue",
      "runs",
      "setup",
      "uninstall",
      "upgrade",
    ]);

    const issueCmd = catalog.commands.get("issue");
    expect(issueCmd?.options.has("pipeline")).toBe(true);
    expect(issueCmd?.options.get("pipeline")?.short).toBe("p");
    expect(issueCmd?.options.get("pipeline")?.takesValue).toBe(true);
    expect(issueCmd?.options.get("yes")?.takesValue).toBe(false);
    expect(issueCmd?.options.has("in-place")).toBe(true);
    expect(issueCmd?.options.has("keep-worktree")).toBe(true);

    const runsCmd = catalog.commands.get("runs");
    expect(runsCmd?.subcommands.has("show")).toBe(true);
    expect(runsCmd?.subcommands.has("delete")).toBe(true);
    expect(runsCmd?.subcommands.get("delete")?.options.has("flow")).toBe(true);
    expect(runsCmd?.subcommands.get("delete")?.options.has("yes")).toBe(true);
  });

  test("tokenizes quotes, escapes, pipelines, comments, line continuations, and env assignments", () => {
    const result = tokenizeShellScript(
      [
        "# Install with pinned version",
        'curl -fsSL "https://example.com/install.sh" | HOPPER_VERSION=v0.1.0 sh',
        "HOPPER_GH_TOKEN='$TOKEN' hopper init \\",
        "  --model 'gemini-2.5-pro' --yes 2>&1",
      ].join("\n")
    );

    expect(result.ok).toBe(true);

    if (!result.ok) {
      return;
    }

    expect(result.segments).toHaveLength(3);
    expect(result.segments[0]?.words).toEqual([
      "curl",
      "-fsSL",
      "https://example.com/install.sh",
    ]);
    expect(result.segments[1]?.envAssignments).toEqual([
      { name: "HOPPER_VERSION", value: "v0.1.0" },
    ]);
    expect(result.segments[1]?.words).toEqual(["sh"]);
    expect(result.segments[2]?.envAssignments).toEqual([
      { name: "HOPPER_GH_TOKEN", value: "$TOKEN" },
    ]);
    expect(result.segments[2]?.words).toEqual([
      "hopper",
      "init",
      "--model",
      "gemini-2.5-pro",
      "--yes",
    ]);
  });

  test("accepts valid hopper commands, subcommands, short flags, --flag=value, and public env vars", () => {
    const issues = validateCliBlock(
      [
        "hopper --version",
        "hopper setup --status",
        "hopper issue 42 -p implement-and-test --in-place",
        "hopper flow --dry-run --limit=2 -y",
        "hopper runs --status failed --format json",
        "hopper runs show run_01js9f4k --format=json",
        "hopper runs delete --flow flow_01 --yes",
        "HOPPER_NO_UPDATE_CHECK=1 hopper upgrade --check",
        "NO_COLOR=1 XDG_STATE_HOME=/tmp/state hopper runs --limit 5",
        "curl -fsSL https://raw.githubusercontent.com/robertsamarji/hopper/main/install.sh | HOPPER_VERSION=v0.2.0 sh",
      ].join("\n")
    );

    expect(issues).toEqual([]);
  });

  test("rejects unknown subcommands, unknown flags, missing flag values, internal flags, and unregistered or internal env vars", () => {
    const unknownSubcommand = validateCliBlock("hopper deploy --yes");
    expect(unknownSubcommand).toHaveLength(1);
    expect(unknownSubcommand[0]?.message).toContain("deploy");

    const unknownFlag = validateCliBlock("hopper issue 42 --bogus");
    expect(unknownFlag).toHaveLength(1);
    expect(unknownFlag[0]?.message).toContain("--bogus");

    const missingValue = validateCliBlock("hopper flow --limit");
    expect(missingValue).toHaveLength(1);
    expect(missingValue[0]?.message).toContain("--limit");

    const internalFlag = validateCliBlock("hopper runs --llms");
    expect(internalFlag).toHaveLength(1);
    expect(internalFlag[0]?.message).toContain("--llms");

    const internalEnv = validateCliBlock(
      "HOPPER_INTERNAL_UPDATE_CHECK=1 hopper --version"
    );

    expect(internalEnv).toHaveLength(1);
    expect(internalEnv[0]?.message).toContain("HOPPER_INTERNAL_UPDATE_CHECK");

    const unknownHopperEnv = validateCliBlock(
      "HOPPER_UNKNOWN_VAR=1 hopper setup --status"
    );

    expect(unknownHopperEnv).toHaveLength(1);
    expect(unknownHopperEnv[0]?.message).toContain("HOPPER_UNKNOWN_VAR");

    const unterminatedQuote = validateCliBlock('hopper issue "42');
    expect(unterminatedQuote).toHaveLength(1);
    expect(unterminatedQuote[0]?.message).toContain("Unterminated");
  });
});
