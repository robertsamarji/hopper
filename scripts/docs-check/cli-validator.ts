import { createFlowCommand } from "../../packages/core/src/commands/flow.ts";
import { initCommand } from "../../packages/core/src/commands/init.ts";
import { createIssueCommand } from "../../packages/core/src/commands/issue.ts";
import {
  runsCommandOptions,
  runsDeleteCommand,
  runsShowCommand,
} from "../../packages/core/src/commands/runs.ts";
import { setupCommand } from "../../packages/core/src/commands/setup.ts";
import { uninstallCommand } from "../../packages/core/src/commands/uninstall.ts";
import { createUpgradeCommand } from "../../packages/core/src/commands/upgrade.ts";
import {
  getAllPublicEnvVarNames,
  INTERNAL_CLI_FLAGS,
  INTERNAL_ENV_VARS,
} from "../../packages/core/src/docs-surface.ts";

export interface CliOptionDef {
  readonly name: string;
  readonly short?: string;
  readonly takesValue: boolean;
}

export interface CliCommandDef {
  readonly name: string;
  readonly options: ReadonlyMap<string, CliOptionDef>;
  readonly shortOptions: ReadonlyMap<string, CliOptionDef>;
  readonly subcommands: ReadonlyMap<string, CliCommandDef>;
}

export interface CliCatalog {
  readonly globalOptions: ReadonlyMap<string, CliOptionDef>;
  readonly globalShortOptions: ReadonlyMap<string, CliOptionDef>;
  readonly commands: ReadonlyMap<string, CliCommandDef>;
  readonly internalFlags: ReadonlySet<string>;
  readonly publicEnvVars: ReadonlySet<string>;
  readonly internalEnvVars: ReadonlySet<string>;
}

export interface EnvAssignment {
  readonly name: string;
  readonly value: string;
}

export interface ShellSegment {
  readonly line: number;
  readonly envAssignments: readonly EnvAssignment[];
  readonly words: readonly string[];
}

export type ShellTokenizeResult =
  | { readonly ok: true; readonly segments: readonly ShellSegment[] }
  | { readonly ok: false; readonly line: number; readonly message: string };

export interface CliValidationIssue {
  readonly line: number;
  readonly message: string;
}

interface BunliOptionLike {
  readonly short?: string;
  readonly argumentKind?: string;
}

interface OptionMaps {
  readonly options: Map<string, CliOptionDef>;
  readonly shortOptions: Map<string, CliOptionDef>;
}

interface RawToken {
  readonly kind: "word" | "separator";
  readonly value: string;
  readonly line: number;
  readonly quoted: boolean;
  readonly startsQuoted: boolean;
}

interface QuoteReadSuccess {
  readonly ok: true;
  readonly text: string;
  readonly nextIndex: number;
  readonly nextLine: number;
}

interface QuoteReadFailure {
  readonly ok: false;
  readonly line: number;
  readonly message: string;
}

type QuoteReadResult = QuoteReadSuccess | QuoteReadFailure;

const ENV_ASSIGNMENT_PATTERN =
  /^(?<name>[A-Za-z_][A-Za-z0-9_]*)=(?<value>.*)$/u;

const MANAGED_ENV_PREFIX_PATTERN = /^(?:HOPPER_|XDG_)/u;

const REDIRECTION_TOKEN_PATTERN = /^(?:\d+)?(?:>>?|<|&>|>&\d+|<\d+)$/u;
const FUSED_REDIRECTION_PATTERN = /^(?:\d+>&\d+|>&\d+)$/u;

const HELP_OPTION: CliOptionDef = {
  name: "help",
  short: "h",
  takesValue: false,
};

const VERSION_OPTION: CliOptionDef = {
  name: "version",
  short: "v",
  takesValue: false,
};

const FORMAT_OPTION: CliOptionDef = {
  name: "format",
  takesValue: true,
};

const buildOptionMaps = (
  rawOptions: Readonly<Record<string, BunliOptionLike>> | undefined,
  extraOptions: readonly CliOptionDef[] = []
): OptionMaps => {
  const options = new Map<string, CliOptionDef>();
  const shortOptions = new Map<string, CliOptionDef>();

  const register = (def: CliOptionDef): void => {
    options.set(def.name, def);

    if (def.short !== undefined) {
      shortOptions.set(def.short, def);
    }
  };

  if (rawOptions !== undefined) {
    for (const [name, opt] of Object.entries(rawOptions)) {
      register({
        name,
        short: opt.short,
        takesValue: opt.argumentKind !== "flag",
      });
    }
  }

  for (const extra of extraOptions) {
    if (!options.has(extra.name)) {
      register(extra);
    }
  }

  return { options, shortOptions };
};

const createCommandDef = (
  name: string,
  rawOptions: Readonly<Record<string, BunliOptionLike>> | undefined,
  options: {
    supportsFormat?: boolean;
    subcommands?: readonly CliCommandDef[];
  } = {}
): CliCommandDef => {
  const extraOptions: CliOptionDef[] = [HELP_OPTION];

  if (options.supportsFormat === true) {
    extraOptions.push(FORMAT_OPTION);
  }

  const maps = buildOptionMaps(rawOptions, extraOptions);
  const subcommands = new Map<string, CliCommandDef>();

  for (const sub of options.subcommands ?? []) {
    subcommands.set(sub.name, sub);
  }

  return {
    name,
    options: maps.options,
    shortOptions: maps.shortOptions,
    subcommands,
  };
};

export const buildLiveCliCatalog = (): CliCatalog => {
  const issueCommand = createIssueCommand();
  const flowCommand = createFlowCommand();
  const upgradeCommand = createUpgradeCommand("0.0.0");

  const runsShowDef = createCommandDef(runsShowCommand.name, undefined, {
    supportsFormat: true,
  });

  const runsDeleteDef = createCommandDef(
    runsDeleteCommand.name,
    runsDeleteCommand.options,
    {
      supportsFormat: true,
    }
  );

  const commandList: CliCommandDef[] = [
    createCommandDef(setupCommand.name, setupCommand.options),
    createCommandDef(initCommand.name, initCommand.options),
    createCommandDef(issueCommand.name, issueCommand.options),
    createCommandDef(flowCommand.name, flowCommand.options),
    createCommandDef("runs", runsCommandOptions, {
      supportsFormat: true,
      subcommands: [runsShowDef, runsDeleteDef],
    }),
    createCommandDef(upgradeCommand.name, upgradeCommand.options),
    createCommandDef(uninstallCommand.name, uninstallCommand.options),
  ];

  const commands = new Map<string, CliCommandDef>();

  for (const cmd of commandList) {
    commands.set(cmd.name, cmd);
  }

  const globalMaps = buildOptionMaps(undefined, [HELP_OPTION, VERSION_OPTION]);

  return {
    globalOptions: globalMaps.options,
    globalShortOptions: globalMaps.shortOptions,
    commands,
    internalFlags: new Set(INTERNAL_CLI_FLAGS),
    publicEnvVars: getAllPublicEnvVarNames(),
    internalEnvVars: new Set(INTERNAL_ENV_VARS),
  };
};

const isWhitespace = (ch: string): boolean => ch === " " || ch === "\t";

const readSingleQuoted = (
  script: string,
  startIndex: number,
  startLine: number
): QuoteReadResult => {
  let index = startIndex + 1;
  let line = startLine;
  let text = "";

  while (index < script.length && script[index] !== "'") {
    if (script[index] === "\n") {
      line += 1;
    }

    text += script[index] ?? "";
    index += 1;
  }

  if (index >= script.length) {
    return {
      ok: false,
      line: startLine,
      message: "Unterminated single-quoted string in shell command.",
    };
  }

  return { ok: true, text, nextIndex: index + 1, nextLine: line };
};

const DOUBLE_QUOTE_ESCAPABLE = new Set(['"', "\\", "$", "`"]);

const readDoubleQuoted = (
  script: string,
  startIndex: number,
  startLine: number
): QuoteReadResult => {
  let index = startIndex + 1;
  let line = startLine;
  let text = "";

  while (index < script.length && script[index] !== '"') {
    const inner = script[index] ?? "";
    const innerNext = script[index + 1] ?? "";

    if (inner === "\\" && innerNext === "\n") {
      index += 2;
      line += 1;
      continue;
    }

    if (inner === "\\" && DOUBLE_QUOTE_ESCAPABLE.has(innerNext)) {
      text += innerNext;
      index += 2;
      continue;
    }

    if (inner === "\n") {
      line += 1;
    }

    text += inner;
    index += 1;
  }

  if (index >= script.length) {
    return {
      ok: false,
      line: startLine,
      message: "Unterminated double-quoted string in shell command.",
    };
  }

  return { ok: true, text, nextIndex: index + 1, nextLine: line };
};

const readControlSeparator = (
  script: string,
  index: number
): { readonly value: string; readonly length: number } | null => {
  const ch = script[index] ?? "";
  const next = script[index + 1] ?? "";

  if ((ch === "|" && next === "|") || (ch === "&" && next === "&")) {
    return { value: `${ch}${next}`, length: 2 };
  }

  if (ch === "|" || ch === ";") {
    return { value: ch, length: 1 };
  }

  return null;
};

const skipLineContinuation = (script: string, index: number): number => {
  if (script[index] !== "\\") {
    return 0;
  }

  if (script[index + 1] === "\n") {
    return 2;
  }

  if (script[index + 1] === "\r" && script[index + 2] === "\n") {
    return 3;
  }

  return 0;
};

const skipComment = (script: string, index: number): number => {
  let cursor = index;

  while (cursor < script.length && script[cursor] !== "\n") {
    cursor += 1;
  }

  return cursor;
};

const tokenizeRawShell = (
  script: string
):
  | { readonly ok: true; readonly tokens: readonly RawToken[] }
  | { readonly ok: false; readonly line: number; readonly message: string } => {
  const tokens: RawToken[] = [];
  let index = 0;
  let line = 1;
  let current = "";
  let inWord = false;
  let wasQuoted = false;
  let startsQuoted = false;
  let wordStartLine = 1;

  const flushWord = (): void => {
    if (inWord) {
      tokens.push({
        kind: "word",
        value: current,
        line: wordStartLine,
        quoted: wasQuoted,
        startsQuoted,
      });
      current = "";
      inWord = false;
      wasQuoted = false;
      startsQuoted = false;
    }
  };

  const pushSeparator = (value: string): void => {
    flushWord();
    tokens.push({
      kind: "separator",
      value,
      line,
      quoted: false,
      startsQuoted: false,
    });
  };

  while (index < script.length) {
    const continuationLen = skipLineContinuation(script, index);

    if (continuationLen > 0) {
      index += continuationLen;
      line += 1;
      continue;
    }

    const ch = script[index] ?? "";

    if (ch === "\r") {
      index += 1;
      continue;
    }

    if (ch === "\n") {
      pushSeparator("\n");
      index += 1;
      line += 1;
      continue;
    }

    if (isWhitespace(ch)) {
      flushWord();
      index += 1;
      continue;
    }

    if (!inWord && ch === "#") {
      index = skipComment(script, index);

      continue;
    }

    const separator = readControlSeparator(script, index);

    if (separator !== null) {
      pushSeparator(separator.value);
      index += separator.length;
      continue;
    }

    if (!inWord) {
      inWord = true;
      wordStartLine = line;
      startsQuoted = ch === "'" || ch === '"';
    }

    if (ch === "'" || ch === '"') {
      wasQuoted = true;

      const quoteResult =
        ch === "'"
          ? readSingleQuoted(script, index, line)
          : readDoubleQuoted(script, index, line);

      if (!quoteResult.ok) {
        return quoteResult;
      }

      current += quoteResult.text;
      index = quoteResult.nextIndex;
      line = quoteResult.nextLine;
      continue;
    }

    if (ch === "\\" && index + 1 < script.length) {
      current += script[index + 1] ?? "";
      index += 2;
      continue;
    }

    current += ch;
    index += 1;
  }

  flushWord();

  return { ok: true, tokens };
};

const parseSegmentTokens = (
  currentTokens: readonly RawToken[]
): ShellSegment | null => {
  if (currentTokens.length === 0) {
    return null;
  }

  const envAssignments: EnvAssignment[] = [];
  const words: string[] = [];
  const segmentLine = currentTokens[0]?.line ?? 1;
  let index = 0;

  while (index < currentTokens.length) {
    const token = currentTokens[index];

    if (token === undefined) {
      break;
    }

    if (!token.quoted && REDIRECTION_TOKEN_PATTERN.test(token.value)) {
      index += FUSED_REDIRECTION_PATTERN.test(token.value) ? 1 : 2;
      continue;
    }

    if (words.length === 0 && !token.startsQuoted) {
      const envMatch = ENV_ASSIGNMENT_PATTERN.exec(token.value);

      if (
        envMatch?.groups?.name !== undefined &&
        envMatch.groups.value !== undefined
      ) {
        envAssignments.push({
          name: envMatch.groups.name,
          value: envMatch.groups.value,
        });
        index += 1;
        continue;
      }
    }

    words.push(token.value);
    index += 1;
  }

  if (envAssignments.length === 0 && words.length === 0) {
    return null;
  }

  return {
    line: segmentLine,
    envAssignments,
    words,
  };
};

export const tokenizeShellScript = (script: string): ShellTokenizeResult => {
  const raw = tokenizeRawShell(script);

  if (!raw.ok) {
    return raw;
  }

  const segments: ShellSegment[] = [];
  let currentTokens: RawToken[] = [];

  for (const token of raw.tokens) {
    if (token.kind === "separator") {
      const segment = parseSegmentTokens(currentTokens);

      if (segment !== null) {
        segments.push(segment);
      }

      currentTokens = [];
    } else {
      currentTokens.push(token);
    }
  }

  const trailing = parseSegmentTokens(currentTokens);

  if (trailing !== null) {
    segments.push(trailing);
  }

  return { ok: true, segments };
};

const validateEnvAssignments = (
  segment: ShellSegment,
  catalog: CliCatalog,
  issues: CliValidationIssue[]
): void => {
  const assignmentsToCheck: EnvAssignment[] = [...segment.envAssignments];

  if (segment.words[0] === "export") {
    for (const word of segment.words.slice(1)) {
      const match = ENV_ASSIGNMENT_PATTERN.exec(word);

      if (
        match?.groups?.name !== undefined &&
        match.groups.value !== undefined
      ) {
        assignmentsToCheck.push({
          name: match.groups.name,
          value: match.groups.value,
        });
      }
    }
  }

  const isHopperCommand = segment.words[0] === "hopper";

  for (const assignment of assignmentsToCheck) {
    if (catalog.internalEnvVars.has(assignment.name)) {
      issues.push({
        line: segment.line,
        message: `Internal environment variable "${assignment.name}" is excluded from public documentation.`,
      });
      continue;
    }

    const isManagedName = MANAGED_ENV_PREFIX_PATTERN.test(assignment.name);

    if (
      (isManagedName || isHopperCommand) &&
      !catalog.publicEnvVars.has(assignment.name)
    ) {
      issues.push({
        line: segment.line,
        message: `Unregistered environment variable "${assignment.name}" is not in the public docs-surface registry.`,
      });
    }
  }
};

interface FlagValidationContext {
  readonly activeLabel: string;
  readonly catalog: CliCatalog;
  readonly line: number;
  readonly issues: CliValidationIssue[];
}

const validateLongFlag = (
  rawFlag: string,
  options: ReadonlyMap<string, CliOptionDef>,
  hasNextToken: boolean,
  context: FlagValidationContext
): boolean => {
  const eqIndex = rawFlag.indexOf("=");

  const flagName =
    eqIndex === -1 ? rawFlag.slice(2) : rawFlag.slice(2, eqIndex);

  const hasInlineValue = eqIndex !== -1;

  if (context.catalog.internalFlags.has(flagName)) {
    context.issues.push({
      line: context.line,
      message: `Internal CLI flag "--${flagName}" is excluded from public documentation.`,
    });

    return false;
  }

  const optionDef = options.get(flagName);

  if (optionDef === undefined) {
    context.issues.push({
      line: context.line,
      message: `Unknown flag "--${flagName}" for "${context.activeLabel}".`,
    });

    return false;
  }

  if (!optionDef.takesValue) {
    if (hasInlineValue) {
      const inlineValue = rawFlag.slice(eqIndex + 1);

      if (inlineValue !== "true" && inlineValue !== "false") {
        context.issues.push({
          line: context.line,
          message: `Boolean flag "--${flagName}" on "${context.activeLabel}" does not accept value "${inlineValue}".`,
        });
      }
    }

    return false;
  }

  if (hasInlineValue) {
    return false;
  }

  if (!hasNextToken) {
    context.issues.push({
      line: context.line,
      message: `Option "--${flagName}" on "${context.activeLabel}" requires a value.`,
    });

    return false;
  }

  return true;
};

const validateShortFlag = (
  rawFlag: string,
  shortOptions: ReadonlyMap<string, CliOptionDef>,
  hasNextToken: boolean,
  context: FlagValidationContext
): boolean => {
  const shortName = rawFlag.slice(1);
  const optionDef = shortOptions.get(shortName);

  if (optionDef === undefined) {
    context.issues.push({
      line: context.line,
      message: `Unknown short flag "-${shortName}" for "${context.activeLabel}".`,
    });

    return false;
  }

  if (!optionDef.takesValue) {
    return false;
  }

  if (!hasNextToken) {
    context.issues.push({
      line: context.line,
      message: `Short option "-${shortName}" (--${optionDef.name}) on "${context.activeLabel}" requires a value.`,
    });

    return false;
  }

  return true;
};

const consumeLeadingGlobalFlags = (
  args: readonly string[],
  context: FlagValidationContext
): number => {
  let index = 0;

  while (index < args.length) {
    const token = args[index];

    if (token === undefined || token === "--") {
      return args.length;
    }

    if (!token.startsWith("-") || token === "-") {
      return index;
    }

    const consumedNext = token.startsWith("--")
      ? validateLongFlag(
          token,
          context.catalog.globalOptions,
          index + 1 < args.length,
          context
        )
      : validateShortFlag(
          token,
          context.catalog.globalShortOptions,
          index + 1 < args.length,
          context
        );

    index += consumedNext ? 2 : 1;
  }

  return index;
};

const validateCommandFlags = (
  args: readonly string[],
  startIndex: number,
  activeCommand: CliCommandDef,
  context: FlagValidationContext
): void => {
  let index = startIndex;

  while (index < args.length) {
    const token = args[index];

    if (token === undefined || token === "--") {
      return;
    }

    if (token.startsWith("--")) {
      const consumedNext = validateLongFlag(
        token,
        activeCommand.options,
        index + 1 < args.length,
        context
      );

      index += consumedNext ? 2 : 1;
      continue;
    }

    if (token.startsWith("-") && token.length > 1) {
      const consumedNext = validateShortFlag(
        token,
        activeCommand.shortOptions,
        index + 1 < args.length,
        context
      );

      index += consumedNext ? 2 : 1;
      continue;
    }

    index += 1;
  }
};

const validateHopperInvocation = (
  segment: ShellSegment,
  catalog: CliCatalog,
  issues: CliValidationIssue[]
): void => {
  const args = segment.words.slice(1);

  if (args.length === 0) {
    return;
  }

  let index = consumeLeadingGlobalFlags(args, {
    activeLabel: "hopper",
    catalog,
    line: segment.line,
    issues,
  });

  if (index >= args.length) {
    return;
  }

  const commandName = args[index] ?? "";
  let activeCommand = catalog.commands.get(commandName);

  if (activeCommand === undefined) {
    issues.push({
      line: segment.line,
      message: `Unknown Hopper subcommand "${commandName}".`,
    });

    return;
  }

  let activeLabel = `hopper ${commandName}`;
  index += 1;

  const maybeSubcommand = args[index];

  if (maybeSubcommand !== undefined && !maybeSubcommand.startsWith("-")) {
    const subDef = activeCommand.subcommands.get(maybeSubcommand);

    if (subDef !== undefined) {
      activeCommand = subDef;
      activeLabel = `${activeLabel} ${maybeSubcommand}`;
      index += 1;
    }
  }

  validateCommandFlags(args, index, activeCommand, {
    activeLabel,
    catalog,
    line: segment.line,
    issues,
  });
};

export const validateCliBlock = (
  code: string,
  catalog: CliCatalog = buildLiveCliCatalog()
): CliValidationIssue[] => {
  const tokenized = tokenizeShellScript(code);

  if (!tokenized.ok) {
    return [{ line: tokenized.line, message: tokenized.message }];
  }

  const issues: CliValidationIssue[] = [];

  for (const segment of tokenized.segments) {
    validateEnvAssignments(segment, catalog, issues);

    if (segment.words[0] === "hopper") {
      validateHopperInvocation(segment, catalog, issues);
    }
  }

  return issues;
};
