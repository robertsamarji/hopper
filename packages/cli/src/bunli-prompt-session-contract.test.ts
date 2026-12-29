import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const CLI_SRC_DIR = import.meta.dir;
const CORE_SRC_DIR = path.resolve(CLI_SRC_DIR, "../../core/src");

const TEST_FILE_PATTERN = /\.test\.tsx?$/u;
const SOURCE_FILE_PATTERN = /\.tsx?$/u;
const FORBIDDEN_HANDLER_KEYS = new Set(["prompt", "spinner"]);
const MIN_EXPECTED_NON_TUI_COMMANDS = 8;

const DEFINE_COMMAND_PATTERN = /\bdefineCommand(?:\s*<[^>]*>)?\s*\(/gu;
const COMMAND_NAME_PROPERTY_PATTERN = /^name\s*:\s*["'](?<name>[^"']+)["']$/u;
const RENDER_PROPERTY_PATTERN = /^(?:async\s+)?render\s*[:(]/u;
const HANDLER_PROPERTY_PATTERN = /^handler\s*:\s*(?<expr>[\s\S]+)$/u;
const HANDLER_METHOD_PATTERN = /^(?:async\s+)?handler\s*\(/u;
const HANDLER_SHORTHAND_PATTERN = /^handler$/u;
const IDENTIFIER_PATTERN = /^[A-Za-z_$][\w$]*$/u;
const LEADING_IDENTIFIER_PATTERN = /^(?<name>[A-Za-z_$][\w$]*)/u;
const REST_ELEMENT_PATTERN = /^\.\.\.\s*(?<name>[A-Za-z_$][\w$]*)/u;
const QUOTED_KEY_PATTERN = /^["'](?<key>[^"']+)["']\s*:/u;
const UNQUOTED_KEY_PATTERN = /^(?<key>[A-Za-z_$][\w$]*)(?:\s*[:=]|$)/u;
const ASYNC_PREFIX_PATTERN = /^async\s+/u;
const FUNCTION_PREFIX_PATTERN = /^function(?:\s+[A-Za-z_$][\w$]*)?\s*\(/u;

const UNPAREN_ARROW_PATTERN =
  /^(?<param>[A-Za-z_$][\w$]*)\s*=>\s*(?<body>[\s\S]+)$/u;

const ARROW_BODY_PREFIX_PATTERN = /^\s*(?::[^=]+)?=>\s*/u;

interface PromptSessionViolation {
  file: string;
  commandName: string;
  reason: string;
}

const stripComments = (source: string): string => {
  const commentOrStringPattern =
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu;

  return source.replace(commentOrStringPattern, (match) =>
    match.startsWith("//") || match.startsWith("/*") ? " " : match
  );
};

const skipStringLiteral = (source: string, startIndex: number): number => {
  const quote = source[startIndex];
  let index = startIndex + 1;

  while (index < source.length) {
    const ch = source[index];

    if (ch === "\\") {
      index += 2;
      continue;
    }

    if (ch === quote) {
      return index;
    }

    index += 1;
  }

  return source.length - 1;
};

const findMatchingDelimiter = (
  source: string,
  openIndex: number,
  openChar: string,
  closeChar: string
): number => {
  let depth = 0;

  for (let index = openIndex; index < source.length; index += 1) {
    const ch = source[index];

    if (ch === '"' || ch === "'" || ch === "`") {
      index = skipStringLiteral(source, index);
      continue;
    }

    if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;

      if (depth === 0) {
        return index;
      }
    }
  }

  return -1;
};

const splitTopLevelEntries = (body: string): string[] => {
  const entries: string[] = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let start = 0;

  for (let index = 0; index < body.length; index += 1) {
    const ch = body[index];

    if (ch === '"' || ch === "'" || ch === "`") {
      index = skipStringLiteral(body, index);
      continue;
    }

    if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      braceDepth -= 1;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth -= 1;
    } else if (
      ch === "," &&
      braceDepth === 0 &&
      parenDepth === 0 &&
      bracketDepth === 0
    ) {
      const slice = body.slice(start, index).trim();

      if (slice.length > 0) {
        entries.push(slice);
      }

      start = index + 1;
    }
  }

  const tail = body.slice(start).trim();

  if (tail.length > 0) {
    entries.push(tail);
  }

  return entries;
};

const extractCommandName = (entries: readonly string[]): string => {
  for (const entry of entries) {
    const match = COMMAND_NAME_PROPERTY_PATTERN.exec(entry);

    if (match?.groups?.name !== undefined) {
      return match.groups.name;
    }
  }

  return "<unnamed>";
};

const checkDestructuringBlock = (
  blockBody: string,
  contextLabel: string
): string[] => {
  const reasons: string[] = [];

  for (const entry of splitTopLevelEntries(blockBody)) {
    const restMatch = REST_ELEMENT_PATTERN.exec(entry);

    if (restMatch?.groups?.name !== undefined) {
      reasons.push(
        `${contextLabel} uses rest element "...${restMatch.groups.name}" which can forward Bunli's prompt/spinner`
      );
      continue;
    }

    const quotedMatch = QUOTED_KEY_PATTERN.exec(entry);

    const key =
      quotedMatch?.groups?.key ?? UNQUOTED_KEY_PATTERN.exec(entry)?.groups?.key;

    if (key !== undefined && FORBIDDEN_HANDLER_KEYS.has(key)) {
      reasons.push(`${contextLabel} destructures Bunli's "${key}"`);
    }
  }

  return reasons;
};

const escapeRegex = (value: string): string =>
  value.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const checkNamedContextParam = (
  paramName: string,
  handlerBody: string
): string[] => {
  const reasons: string[] = [];
  const escaped = escapeRegex(paramName);

  const accessChecks: readonly {
    pattern: RegExp;
    format: (prop: string) => string;
  }[] = [
    {
      pattern: new RegExp(
        `\\b${escaped}(?:\\?\\.|\\.)(?<prop>prompt|spinner)\\b`,
        "gu"
      ),
      format: (prop) => `accesses "${paramName}.${prop}"`,
    },
    {
      pattern: new RegExp(
        `\\b${escaped}(?:\\?\\.)?\\[\\s*["'](?<prop>prompt|spinner)["']\\s*\\]`,
        "gu"
      ),
      format: (prop) => `accesses "${paramName}[${prop}]"`,
    },
  ];

  for (const check of accessChecks) {
    for (const match of handlerBody.matchAll(check.pattern)) {
      const prop = match.groups?.prop;

      if (prop !== undefined) {
        reasons.push(check.format(prop));
      }
    }
  }

  const destructureAssignPattern = /\b(?:const|let|var)\s*\{/gu;
  const assignPattern = new RegExp(`^\\s*=\\s*${escaped}\\b`, "u");

  let remainingBody = handlerBody;

  for (const match of handlerBody.matchAll(destructureAssignPattern)) {
    const openBraceIndex = match.index + match[0].length - 1;

    const closeBraceIndex = findMatchingDelimiter(
      handlerBody,
      openBraceIndex,
      "{",
      "}"
    );

    if (closeBraceIndex === -1) {
      continue;
    }

    const afterBrace = handlerBody.slice(closeBraceIndex + 1);
    const assignMatch = assignPattern.exec(afterBrace);

    if (assignMatch !== null) {
      const destructureBody = handlerBody.slice(
        openBraceIndex + 1,
        closeBraceIndex
      );

      reasons.push(
        ...checkDestructuringBlock(
          destructureBody,
          `destructuring from "${paramName}"`
        )
      );

      const fullStmt = handlerBody.slice(
        match.index,
        closeBraceIndex + 1 + assignMatch[0].length
      );

      remainingBody = remainingBody.replace(fullStmt, " ");
    }
  }

  const safeMemberPattern = new RegExp(
    `\\b${escaped}(?:\\?\\.|\\.)[A-Za-z_$][\\w$]*`,
    "gu"
  );

  const safeLiteralBracketPattern = new RegExp(
    `\\b${escaped}(?:\\?\\.)?\\[\\s*["'][^"']+["']\\s*\\]`,
    "gu"
  );

  const strippedSafeUses = remainingBody
    .replace(safeMemberPattern, " ")
    .replace(safeLiteralBracketPattern, " ");

  const bareForwardPattern = new RegExp(`(?<!\\.)\\b${escaped}\\b`, "u");

  if (bareForwardPattern.test(strippedSafeUses)) {
    reasons.push(
      `forwards raw handler context "${paramName}" (which exposes Bunli's prompt/spinner)`
    );
  }

  return reasons;
};

interface ExtractedHandlerFunction {
  firstParam: string;
  body: string;
}

const extractFunctionSignature = (
  expr: string
): ExtractedHandlerFunction | null => {
  const trimmed = expr.trim().replace(ASYNC_PREFIX_PATTERN, "").trim();

  const unparenArrow = UNPAREN_ARROW_PATTERN.exec(trimmed);

  if (unparenArrow?.groups?.param !== undefined) {
    return {
      firstParam: unparenArrow.groups.param,
      body: unparenArrow.groups.body ?? "",
    };
  }

  let openParenIndex = -1;

  if (trimmed.startsWith("(")) {
    openParenIndex = 0;
  } else if (FUNCTION_PREFIX_PATTERN.test(trimmed)) {
    openParenIndex = trimmed.indexOf("(");
  }

  if (openParenIndex === -1) {
    return null;
  }

  const closeParenIndex = findMatchingDelimiter(
    trimmed,
    openParenIndex,
    "(",
    ")"
  );

  if (closeParenIndex === -1) {
    return null;
  }

  const paramsText = trimmed.slice(openParenIndex + 1, closeParenIndex).trim();
  const firstParam = splitTopLevelEntries(paramsText)[0] ?? "";

  const afterParams = trimmed
    .slice(closeParenIndex + 1)
    .replace(ARROW_BODY_PREFIX_PATTERN, "")
    .trim();

  return {
    firstParam,
    body: afterParams,
  };
};

const findStatementEnd = (source: string, startIndex: number): number => {
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let index = startIndex; index < source.length; index += 1) {
    const ch = source[index];

    if (ch === '"' || ch === "'" || ch === "`") {
      index = skipStringLiteral(source, index);
      continue;
    }

    if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      braceDepth -= 1;
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth -= 1;
    } else if (
      ch === ";" &&
      braceDepth === 0 &&
      parenDepth === 0 &&
      bracketDepth === 0
    ) {
      return index;
    }
  }

  return source.length;
};

const sliceFunctionExpression = (remainder: string): string => {
  const trimmed = remainder.trimStart();
  const withoutAsync = trimmed.replace(ASYNC_PREFIX_PATTERN, "").trimStart();

  let cursor = 0;

  if (
    withoutAsync.startsWith("(") ||
    FUNCTION_PREFIX_PATTERN.test(withoutAsync)
  ) {
    const openParen = trimmed.indexOf("(");

    if (openParen !== -1) {
      const closeParen = findMatchingDelimiter(trimmed, openParen, "(", ")");

      if (closeParen !== -1) {
        cursor = closeParen + 1;
      }
    }
  } else {
    const arrowIndex = trimmed.indexOf("=>");

    if (arrowIndex !== -1) {
      cursor = arrowIndex + 2;
    }
  }

  const afterHeader = trimmed.slice(cursor);
  const arrowPrefix = ARROW_BODY_PREFIX_PATTERN.exec(afterHeader);

  const bodyOffset =
    cursor + (arrowPrefix === null ? 0 : arrowPrefix[0].length);

  const bodyStart = trimmed.slice(bodyOffset).trimStart();
  const bodyStartIndex = trimmed.length - bodyStart.length;

  if (trimmed[bodyStartIndex] === "{") {
    const closeBrace = findMatchingDelimiter(trimmed, bodyStartIndex, "{", "}");

    if (closeBrace !== -1) {
      return trimmed.slice(0, closeBrace + 1);
    }
  }

  const endIndex = findStatementEnd(trimmed, bodyStartIndex);

  return trimmed.slice(0, endIndex);
};

const resolveLocalHandlerExpression = (
  cleanedSource: string,
  identifier: string
): string | null => {
  const escaped = escapeRegex(identifier);

  const varDeclPattern = new RegExp(
    `\\b(?:const|let|var)\\s+${escaped}(?:\\s*:[^=]+)?\\s*=\\s*`,
    "u"
  );

  const varMatch = varDeclPattern.exec(cleanedSource);

  if (varMatch !== null) {
    const exprStart = varMatch.index + varMatch[0].length;

    return sliceFunctionExpression(cleanedSource.slice(exprStart));
  }

  const funcDeclPattern = new RegExp(
    `\\b(?:async\\s+)?function\\s+${escaped}\\s*\\(`,
    "u"
  );

  const funcMatch = funcDeclPattern.exec(cleanedSource);

  if (funcMatch !== null) {
    return sliceFunctionExpression(cleanedSource.slice(funcMatch.index));
  }

  return null;
};

const analyzeHandlerEntry = (
  entry: string,
  cleanedSource: string
): string[] => {
  let handlerExpr: string | null = null;
  let unverifiableLabel: string | null = null;

  if (HANDLER_METHOD_PATTERN.test(entry)) {
    const openParenIndex = entry.indexOf("(");
    handlerExpr = `function ${entry.slice(openParenIndex)}`;
  } else if (HANDLER_SHORTHAND_PATTERN.test(entry)) {
    handlerExpr = resolveLocalHandlerExpression(cleanedSource, "handler");
    unverifiableLabel = "handler";
  } else {
    const propMatch = HANDLER_PROPERTY_PATTERN.exec(entry);

    if (propMatch?.groups?.expr === undefined) {
      return [];
    }

    const rawExpr = propMatch.groups.expr.trim();
    unverifiableLabel = rawExpr;

    handlerExpr = IDENTIFIER_PATTERN.test(rawExpr)
      ? resolveLocalHandlerExpression(cleanedSource, rawExpr)
      : rawExpr;
  }

  if (handlerExpr === null) {
    return [
      `uses unverifiable handler reference "${unverifiableLabel}" (inline or define locally so Bunli's prompt/spinner cannot be forwarded)`,
    ];
  }

  const signature = extractFunctionSignature(handlerExpr);

  if (signature === null) {
    return [
      `uses unverifiable handler expression "${unverifiableLabel ?? handlerExpr}" (inline or define locally so Bunli's prompt/spinner cannot be forwarded)`,
    ];
  }

  if (signature.firstParam.length === 0) {
    return [];
  }

  const { firstParam, body } = signature;

  if (firstParam.startsWith("{")) {
    const closeBraceIndex = findMatchingDelimiter(firstParam, 0, "{", "}");

    if (closeBraceIndex === -1) {
      return [];
    }

    const destructureBody = firstParam.slice(1, closeBraceIndex);

    return checkDestructuringBlock(destructureBody, "handler parameter");
  }

  const paramMatch = LEADING_IDENTIFIER_PATTERN.exec(firstParam);
  const paramName = paramMatch?.groups?.name;

  if (paramName === undefined) {
    return [];
  }

  return checkNamedContextParam(paramName, body);
};

interface ScanResult {
  commandCount: number;
  violations: PromptSessionViolation[];
}

const scanSourceForBunliPromptSessionUsage = (
  source: string,
  fileLabel: string
): ScanResult => {
  const cleaned = stripComments(source);
  const violations: PromptSessionViolation[] = [];
  let commandCount = 0;

  for (const match of cleaned.matchAll(DEFINE_COMMAND_PATTERN)) {
    const openParenIndex = match.index + match[0].length - 1;

    const closeParenIndex = findMatchingDelimiter(
      cleaned,
      openParenIndex,
      "(",
      ")"
    );

    if (closeParenIndex === -1) {
      continue;
    }

    const callArg = cleaned.slice(openParenIndex + 1, closeParenIndex).trim();

    if (!callArg.startsWith("{")) {
      continue;
    }

    const closeBraceIndex = findMatchingDelimiter(callArg, 0, "{", "}");

    if (closeBraceIndex === -1) {
      continue;
    }

    const objectBody = callArg.slice(1, closeBraceIndex);
    const entries = splitTopLevelEntries(objectBody);

    const isTuiCommand = entries.some((entry) =>
      RENDER_PROPERTY_PATTERN.test(entry)
    );

    if (isTuiCommand) {
      continue;
    }

    commandCount += 1;
    const commandName = extractCommandName(entries);

    for (const entry of entries) {
      const reasons = analyzeHandlerEntry(entry, cleaned);

      for (const reason of reasons) {
        violations.push({
          file: fileLabel,
          commandName,
          reason,
        });
      }
    }
  }

  return { commandCount, violations };
};

const collectProductionSourceFiles = (dir: string): string[] => {
  const files: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      if (entry.name === "testing") {
        continue;
      }

      files.push(...collectProductionSourceFiles(fullPath));
      continue;
    }

    if (
      SOURCE_FILE_PATTERN.test(entry.name) &&
      !TEST_FILE_PATTERN.test(entry.name)
    ) {
      files.push(fullPath);
    }
  }

  return files.toSorted();
};

describe("Bunli promptSession static contract guardrail", () => {
  test("no non-TUI defineCommand handler in @hopper/core or @hopper/cli destructures or forwards prompt or spinner", () => {
    const coreFiles = collectProductionSourceFiles(CORE_SRC_DIR);
    const cliFiles = collectProductionSourceFiles(CLI_SRC_DIR);
    const allFiles = [...coreFiles, ...cliFiles];

    const violations: PromptSessionViolation[] = [];
    let scannedCommands = 0;

    for (const filePath of allFiles) {
      const source = readFileSync(filePath, "utf-8");

      const relativeLabel = path.relative(
        path.resolve(CLI_SRC_DIR, "../.."),
        filePath
      );

      const result = scanSourceForBunliPromptSessionUsage(
        source,
        relativeLabel
      );

      scannedCommands += result.commandCount;
      violations.push(...result.violations);
    }

    expect(scannedCommands).toBeGreaterThanOrEqual(
      MIN_EXPECTED_NON_TUI_COMMANDS
    );
    expect(violations).toEqual([]);
  });

  test("flags direct destructuring of prompt or spinner in handler parameter", () => {
    const source = `
      export const badCommand = defineCommand({
        name: "bad",
        handler: async ({ flags, prompt, spinner: sp }) => {
          await prompt.confirm("Continue?");
          sp("Loading");
        },
      });
    `;

    const result = scanSourceForBunliPromptSessionUsage(source, "bad.ts");

    expect(result.commandCount).toBe(1);
    expect(result.violations).toEqual([
      {
        file: "bad.ts",
        commandName: "bad",
        reason: 'handler parameter destructures Bunli\'s "prompt"',
      },
      {
        file: "bad.ts",
        commandName: "bad",
        reason: 'handler parameter destructures Bunli\'s "spinner"',
      },
    ]);
  });

  test("flags method shorthand handlers and rest parameters that could forward prompt or spinner", () => {
    const source = `
      export const restCommand = defineCommand({
        name: "rest",
        async handler({ flags, ...rest }) {
          await execute(flags, rest);
        },
      });
    `;

    const result = scanSourceForBunliPromptSessionUsage(source, "rest.ts");

    expect(result.commandCount).toBe(1);
    expect(result.violations).toEqual([
      {
        file: "rest.ts",
        commandName: "rest",
        reason:
          'handler parameter uses rest element "...rest" which can forward Bunli\'s prompt/spinner',
      },
    ]);
  });

  test("flags named handler context accessing or forwarding prompt or spinner", () => {
    const source = `
      export const ctxCommand = defineCommand({
        name: "ctx-access",
        handler: async (ctx) => {
          const { spinner } = ctx;
          await ctx.prompt.confirm("Sure?");
          await forward(ctx);
        },
      });
    `;

    const result = scanSourceForBunliPromptSessionUsage(source, "ctx.ts");

    expect(result.commandCount).toBe(1);
    expect(result.violations).toEqual([
      {
        file: "ctx.ts",
        commandName: "ctx-access",
        reason: 'accesses "ctx.prompt"',
      },
      {
        file: "ctx.ts",
        commandName: "ctx-access",
        reason: 'destructuring from "ctx" destructures Bunli\'s "spinner"',
      },
      {
        file: "ctx.ts",
        commandName: "ctx-access",
        reason:
          'forwards raw handler context "ctx" (which exposes Bunli\'s prompt/spinner)',
      },
    ]);
  });

  test("flags indirect local handler function references that destructure prompt or spinner", () => {
    const source = `
      const runHandler = async ({ flags, spinner }) => {
        spinner("Working");
      };

      export const indirectCommand = defineCommand({
        name: "indirect",
        handler: runHandler,
      });
    `;

    const result = scanSourceForBunliPromptSessionUsage(source, "indirect.ts");

    expect(result.commandCount).toBe(1);
    expect(result.violations).toEqual([
      {
        file: "indirect.ts",
        commandName: "indirect",
        reason: 'handler parameter destructures Bunli\'s "spinner"',
      },
    ]);
  });

  test("flags unverifiable non-local handler references, dynamic bracket access, and expression-bodied arrow handlers", () => {
    const source = `
      const exprHandler = (ctx) => forward(ctx);

      export const exprCommand = defineCommand({
        name: "expr",
        handler: exprHandler,
      });

      export const importedCommand = defineCommand({
        name: "imported",
        handler: externalHandler,
      });

      export const memberCommand = defineCommand({
        name: "member",
        handler: handlers.run,
      });

      export const dynamicAccessCommand = defineCommand({
        name: "dynamic",
        handler: async (ctx) => {
          const key = "prompt";
          await ctx[key].confirm("Sure?");
        },
      });
    `;

    const result = scanSourceForBunliPromptSessionUsage(source, "edge.ts");

    expect(result.commandCount).toBe(4);
    expect(result.violations).toEqual([
      {
        file: "edge.ts",
        commandName: "expr",
        reason:
          'forwards raw handler context "ctx" (which exposes Bunli\'s prompt/spinner)',
      },
      {
        file: "edge.ts",
        commandName: "imported",
        reason:
          'uses unverifiable handler reference "externalHandler" (inline or define locally so Bunli\'s prompt/spinner cannot be forwarded)',
      },
      {
        file: "edge.ts",
        commandName: "member",
        reason:
          'uses unverifiable handler expression "handlers.run" (inline or define locally so Bunli\'s prompt/spinner cannot be forwarded)',
      },
      {
        file: "edge.ts",
        commandName: "dynamic",
        reason:
          'forwards raw handler context "ctx" (which exposes Bunli\'s prompt/spinner)',
      },
    ]);
  });

  test("allows safe destructuring, comments mentioning prompt/spinner, and TUI render commands", () => {
    const source = `
      // Never use prompt or spinner from Bunli here
      export const safeCommand = defineCommand({
        name: "safe",
        handler: async ({ positional, flags, cwd, env, signal }) => {
          const spinner = createInlineTtySpinner();
          const prompt = createInlineTtyPrompts();
          spinner.start("Working");
          await prompt.confirm("Continue?");
        },
      });

      export const tuiCommand = defineCommand({
        name: "tui",
        render: () => null,
      });
    `;

    const result = scanSourceForBunliPromptSessionUsage(source, "safe.ts");

    expect(result.commandCount).toBe(1);
    expect(result.violations).toEqual([]);
  });
});
