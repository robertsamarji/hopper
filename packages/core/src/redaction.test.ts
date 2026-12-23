import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { writeCredentialsStore } from "./credentials-store.ts";
import { collectKnownSecrets, createSecretRedactor } from "./redaction.ts";

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hopper-redaction-test-"));
  tempDirs.push(dir);

  return dir;
};

afterEach(async () => {
  const dirsToRemove = tempDirs.splice(0);
  await Promise.all(
    dirsToRemove.map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    })
  );
});

describe("createSecretRedactor", () => {
  it("trims, deduplicates, drops literals shorter than 8 characters, and replaces longest-first", () => {
    const redactor = createSecretRedactor({
      literals: [
        "  short77  ",
        "1234567",
        "supersecret",
        "  supersecret_extended_token  ",
        "supersecret",
        "",
        "   ",
      ],
    });

    const input =
      "short77 1234567 supersecret_extended_token and supersecret remain distinct";

    const output = redactor.redact(input);

    expect(output).toBe(
      "short77 1234567 [REDACTED] and [REDACTED] remain distinct"
    );
  });

  it("preserves Authorization Bearer and Basic header prefixes case-insensitively", () => {
    const redactor = createSecretRedactor({ literals: [] });

    const input = [
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      "authorization: basic dXNlcjpwYXNzd29yZA==",
      "AUTHORIZATION:   BEARER   my-token-value",
      "Authorization: Basic\nnot-a-token",
    ].join("\n");

    const output = redactor.redact(input);

    expect(output).toBe(
      [
        "Authorization: Bearer [REDACTED]",
        "authorization: basic [REDACTED]",
        "AUTHORIZATION:   BEARER   [REDACTED]",
        "Authorization: Basic\nnot-a-token",
      ].join("\n")
    );
  });

  it("redacts all supported secret regex patterns", () => {
    const redactor = createSecretRedactor({ literals: [] });

    const samples = [
      "github_pat_11ABCDEFG_0123456789abcdef",
      "ghp_0123456789abcdefABCDEF",
      "gho_0123456789abcdefABCDEF",
      "ghu_0123456789abcdefABCDEF",
      "ghs_0123456789abcdefABCDEF",
      "ghr_0123456789abcdefABCDEF",
      "sk-proj_1234567890abcdef",
      "AIzaSyD1234567890abcdefghijkLMNOPQRSTUV",
      "xoxb-1234567890-abcdefghij",
      "xoxp-1234567890-abcdefghij",
      "xoxa-1234567890-abcdefghij",
      "xoxr-1234567890-abcdefghij",
      "xoxs-1234567890-abcdefghij",
      "AKIAIOSFODNN7EXAMPLE",
    ];

    const output = redactor.redact(samples.join(" | "));

    for (const sample of samples) {
      expect(output).not.toContain(sample);
    }

    expect(output).toBe(samples.map(() => "[REDACTED]").join(" | "));
  });
});

describe("collectKnownSecrets", () => {
  it("collects from resolved auth, Credentials Store (github + providers), and GitHub env vars without scanning arbitrary env keys", async () => {
    const literals = await collectKnownSecrets({
      auth: {
        kind: "token",
        token: "  auth_token_secret_123  ",
        source: "hopper-env",
      },
      env: {
        HOPPER_GH_TOKEN: "hopper_env_secret_123456",
        GH_TOKEN: "gh_token_secret_123456",
        GITHUB_TOKEN: "github_token_secret_123456",
        UNRELATED_ENV_KEY: "should_not_be_collected_secret",
        SHORT_GH_TOKEN: "tiny",
      },
      credentialsStore: {
        version: 1,
        github: { token: "store_github_secret_123456" },
        providers: {
          openai: { apiKey: "provider_openai_secret_123456" },
          anthropic: {
            primary: "provider_anthropic_secret_1234567890",
            shortVal: "1234567",
          },
        },
      },
    });

    expect(literals).toEqual([
      "provider_anthropic_secret_1234567890",
      "provider_openai_secret_123456",
      "github_token_secret_123456",
      "store_github_secret_123456",
      "hopper_env_secret_123456",
      "gh_token_secret_123456",
      "auth_token_secret_123",
    ]);
    expect(literals).not.toContain("should_not_be_collected_secret");
    expect(literals).not.toContain("1234567");
  });

  it("reads Credentials Store from disk when credentialsStore is omitted", async () => {
    const dir = await makeTempDir();
    const storePath = path.join(dir, "credentials.json");

    await writeCredentialsStore(
      {
        version: 1,
        github: { token: "disk_github_secret_123456" },
        providers: {
          google: { apiKey: "disk_provider_secret_123456" },
        },
      },
      { filePath: storePath }
    );

    const literals = await collectKnownSecrets({
      auth: { kind: "gh-cli" },
      env: {},
      credentialsFilePath: storePath,
    });

    expect(literals).toEqual([
      "disk_provider_secret_123456",
      "disk_github_secret_123456",
    ]);
  });

  it("emits a warning and continues with remaining literals when Credentials Store is malformed", async () => {
    const dir = await makeTempDir();
    const xdgDir = path.join(dir, "xdg");
    const storePath = path.join(xdgDir, "hopper", "credentials.json");
    await mkdir(path.dirname(storePath), { recursive: true });
    await writeFile(storePath, "{ malformed json", { mode: 0o600 });

    const warnings: string[] = [];

    const literals = await collectKnownSecrets({
      auth: {
        kind: "token",
        token: "gh_env_fallback_secret_123",
        source: "gh-token-env",
      },
      env: {
        XDG_DATA_HOME: xdgDir,
        GH_TOKEN: "gh_env_fallback_secret_123",
      },
      onWarning: (message) => {
        warnings.push(message);
      },
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Credentials Store");
    expect(literals).toEqual(["gh_env_fallback_secret_123"]);
  });
});
