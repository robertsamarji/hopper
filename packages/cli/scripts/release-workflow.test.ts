import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "../../..");
const WORKFLOW_PATH = path.join(REPO_ROOT, ".github/workflows/release.yml");

const ENTITLEMENTS_PATH = path.join(
  REPO_ROOT,
  "packages/cli/entitlements.plist"
);

interface WorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
}

interface MatrixEntry {
  os: string;
  target: string;
  cross_target?: string;
}

interface WorkflowJob {
  "runs-on"?: string;
  "timeout-minutes"?: number;
  needs?: string | string[];
  permissions?: Record<string, string>;
  strategy?: {
    "fail-fast"?: boolean;
    matrix?: {
      include?: MatrixEntry[];
    };
  };
  steps?: WorkflowStep[];
}

interface ReleaseWorkflow {
  name?: string;
  on?: {
    push?: {
      tags?: string[];
    };
  };
  permissions?: Record<string, string>;
  jobs?: Record<string, WorkflowJob>;
}

const parseWorkflow = async (): Promise<{
  raw: string;
  parsed: ReleaseWorkflow;
}> => {
  const raw = await readFile(WORKFLOW_PATH, "utf-8");
  const parsed: unknown = Bun.YAML.parse(raw);

  if (!(parsed instanceof Object) || Array.isArray(parsed)) {
    throw new Error("Expected release.yml to parse to a YAML object");
  }

  return { raw, parsed };
};

const collectJobRunScripts = (job: WorkflowJob): string =>
  (job.steps ?? [])
    .map((step) => step.run ?? "")
    .filter((script) => script.length > 0)
    .join("\n")
    .replaceAll(/[ \t]*\\\n[ \t]*/gu, " ");

const requireJob = (workflow: ReleaseWorkflow, name: string): WorkflowJob => {
  const job = workflow.jobs?.[name];

  if (job === undefined) {
    throw new Error(`Expected job "${name}" to be defined in release.yml`);
  }

  return job;
};

const requireStep = (job: WorkflowJob, name: string): WorkflowStep => {
  const step = (job.steps ?? []).find((candidate) => candidate.name === name);

  if (step === undefined) {
    throw new Error(`Expected step "${name}" to be defined in release.yml`);
  }

  return step;
};

const EXPECTED_STARTER_PROMPT_FILES = [
  "implement.md",
  "fix-checks.md",
  "review-standards.md",
  "review-spec.md",
  "code-review-shared.md",
  "address-review.md",
  "verify.md",
  "verify-shared.md",
  "ship.md",
] as const;

const EXPECTED_STARTER_PIPELINE_NAMES = [
  "implement-and-ship-isolated",
  "implement-and-ship-shared",
] as const;

describe("GitHub Actions release workflow", () => {
  it("triggers on v* tag pushes, validates tag against packages/cli/package.json version, and checks schema drift", async () => {
    const { parsed } = await parseWorkflow();

    expect(parsed.on?.push?.tags).toContain("v*");

    const verifyJob = requireJob(parsed, "verify-version");
    const verifyScripts = collectJobRunScripts(verifyJob);

    expect(verifyScripts).toContain("packages/cli/package.json");
    expect(verifyScripts).toContain("GITHUB_REF_NAME");
    expect(verifyScripts).toContain("bun install --frozen-lockfile");
    expect(verifyScripts).toContain("bun run schema:check");
  });

  it("defines the 3-runner build matrix covering all four targets and darwin-x64 cross-install", async () => {
    const { parsed } = await parseWorkflow();
    const buildJob = requireJob(parsed, "build");

    const matrixInclude = buildJob.strategy?.matrix?.include ?? [];
    expect(matrixInclude).toHaveLength(3);

    expect(
      matrixInclude.map((entry) => ({
        os: entry.os,
        target: entry.target,
        cross_target: entry.cross_target,
      }))
    ).toEqual([
      { os: "ubuntu-latest", target: "linux-x64", cross_target: undefined },
      {
        os: "ubuntu-24.04-arm",
        target: "linux-arm64",
        cross_target: undefined,
      },
      {
        os: "macos-latest",
        target: "darwin-arm64",
        cross_target: "darwin-x64",
      },
    ]);

    const buildScripts = collectJobRunScripts(buildJob);
    expect(buildScripts).toContain("bun install");
    expect(buildScripts).toContain("--os darwin --cpu x64");
    expect(buildScripts).toContain("darwin-x64");
    expect(buildScripts).toContain("tar -czf");
  });

  it("signs, verifies, notarizes, and smoke-tests macOS binaries with fail-hard secret checks and Rosetta 2", async () => {
    const { raw, parsed } = await parseWorkflow();
    const buildJob = requireJob(parsed, "build");
    const buildScripts = collectJobRunScripts(buildJob);

    const requiredSecrets = [
      "APPLE_DEVELOPER_CERTIFICATE_P12",
      "APPLE_DEVELOPER_CERTIFICATE_PASSWORD",
      "APPLE_SIGNING_IDENTITY",
      "APPLE_NOTARY_KEY",
      "APPLE_NOTARY_KEY_ID",
      "APPLE_NOTARY_ISSUER_ID",
    ];

    for (const secret of requiredSecrets) {
      expect(raw).toContain(`secrets.${secret}`);
    }

    expect(buildJob["timeout-minutes"]).toBe(30);
    expect(buildScripts).toContain("security create-keychain");
    expect(buildScripts).toContain("security import");
    expect(buildScripts).toContain(
      "codesign --force --options runtime --timestamp"
    );
    expect(buildScripts).toContain("packages/cli/entitlements.plist");
    expect(buildScripts).toContain("codesign --verify --strict --verbose=2");
    expect(buildScripts).toContain("ditto -c -k --sequesterRsrc --keepParent");
    expect(buildScripts).toContain("xcrun notarytool submit");
    expect(buildScripts).toContain("--no-wait");
    expect(buildScripts).toContain("xcrun notarytool wait");
    expect(buildScripts).toContain("--timeout 15m");
    expect(buildScripts).toContain("xcrun notarytool log");
    expect(buildScripts).toContain("--output-format json");
    expect(buildScripts).toContain("Accepted");
    expect(buildScripts).toContain("arch -x86_64");
    expect(buildScripts).toContain("--version");
    expect(buildScripts).toContain("--help");

    const hasAlwaysCleanup = (buildJob.steps ?? []).some(
      (step) =>
        step.if?.includes("always()") === true &&
        (step.run?.includes("delete-keychain") ?? false)
    );

    expect(hasAlwaysCleanup).toBe(true);
  });

  it("smoke-tests hopper init --yes with a stub agy across Linux and macOS targets including Rosetta 2 darwin-x64", async () => {
    const { parsed } = await parseWorkflow();
    const buildJob = requireJob(parsed, "build");

    const linuxSmokeStep = requireStep(buildJob, "Smoke-test Linux binary");

    const macSmokeStep = requireStep(
      buildJob,
      "Smoke-test macOS binaries (native arm64 and Rosetta 2 x64)"
    );

    expect(linuxSmokeStep.if).toContain("Linux");
    expect(macSmokeStep.if).toContain("macOS");

    const linuxRun = linuxSmokeStep.run ?? "";
    const macRun = macSmokeStep.run ?? "";

    for (const script of [linuxRun, macRun]) {
      expect(script).toContain("mktemp -d");
      expect(script).toContain("rm -rf");
      expect(script).toContain("git init");
      expect(script).toContain("agy");
      expect(script).toContain("login");
      expect(script).toContain("--status");
      expect(script).toContain("models");
      expect(script).toContain("init --yes");
      expect(script).toContain("stub-primary-model");
      expect(script).toContain("hopper.json");
      expect(script).toContain("JSON.parse");
      expect(script).toContain(
        'parsed.defaultPipeline !== "implement-and-ship-isolated"'
      );
      expect(script).toContain("pipelines[pipelineName]");
      expect(script).toContain(
        'JSON.stringify(pipeline).includes("stub-primary-model")'
      );
      expect(script).toContain(".hopper/prompts");
      expect(script).toContain("^# ");
      expect(script).toContain("<h1>");
      expect(script).toContain("<!doctype");

      for (const pipelineName of EXPECTED_STARTER_PIPELINE_NAMES) {
        expect(script).toContain(pipelineName);
      }

      for (const promptFile of EXPECTED_STARTER_PROMPT_FILES) {
        expect(script).toContain(promptFile);
      }
    }

    expect(linuxRun).toMatch(
      /release-stage\/\$\{\{\s*matrix\.target\s*\}\}\/hopper/u
    );
    expect(macRun).toContain(
      'smoke_test_init darwin-arm64 "$PWD/release-stage/darwin-arm64/hopper"'
    );
    expect(macRun).toContain(
      'smoke_test_init darwin-x64 arch -x86_64 "$PWD/release-stage/darwin-x64/hopper"'
    );
  });

  it("checks in Hardened Runtime entitlements without get-task-allow", async () => {
    const plist = await readFile(ENTITLEMENTS_PATH, "utf-8");

    expect(plist).toContain("com.apple.security.cs.allow-jit");
    expect(plist).toContain(
      "com.apple.security.cs.allow-unsigned-executable-memory"
    );
    expect(plist).toContain(
      "com.apple.security.cs.disable-executable-page-protection"
    );
    expect(plist).toContain("com.apple.security.cs.disable-library-validation");
    expect(plist).not.toContain("com.apple.security.get-task-allow");
  });

  it("publishes all four archives, checksums.txt, and hopper.v1.schema.json with auto-generated notes and prerelease detection", async () => {
    const { parsed } = await parseWorkflow();
    const publishJob = requireJob(parsed, "publish");

    expect(publishJob.permissions?.contents).toBe("write");

    const rawNeeds = publishJob.needs;
    let needs: string[] = [];

    if (Array.isArray(rawNeeds)) {
      needs = rawNeeds;
    } else if (rawNeeds !== undefined) {
      needs = [rawNeeds];
    }

    expect(needs).toContain("build");

    const hasCheckout = (publishJob.steps ?? []).some(
      (step) => step.uses?.startsWith("actions/checkout@") === true
    );

    expect(hasCheckout).toBe(true);

    const publishScripts = collectJobRunScripts(publishJob);
    expect(publishScripts).toContain("hopper-darwin-arm64.tar.gz");
    expect(publishScripts).toContain("hopper-darwin-x64.tar.gz");
    expect(publishScripts).toContain("hopper-linux-x64.tar.gz");
    expect(publishScripts).toContain("hopper-linux-arm64.tar.gz");
    expect(publishScripts).toContain("sha256sum");
    expect(publishScripts).toContain("checksums.txt");
    expect(publishScripts).toContain("schemas/hopper.v1.schema.json");
    expect(publishScripts).toContain("gh release create");
    expect(publishScripts).toContain("--repo");
    expect(publishScripts).toContain("--generate-notes");
    expect(publishScripts).toContain("--prerelease");
  });
});
