import { describe, expect, it } from "bun:test";

import {
  parseIssueCommandArgs,
  parseIssueTarget,
  verifyIssueTargetRepo,
} from "./issue-target.ts";

describe("parseIssueTarget", () => {
  it("parses positive integer issue numbers", () => {
    expect(parseIssueTarget("42")).toEqual({
      ok: true,
      target: { kind: "number", issueNumber: 42 },
    });

    expect(parseIssueTarget("  7  ")).toEqual({
      ok: true,
      target: { kind: "number", issueNumber: 7 },
    });
  });

  it("parses hash-prefixed positive integer issue numbers", () => {
    expect(parseIssueTarget("#42")).toEqual({
      ok: true,
      target: { kind: "number", issueNumber: 42 },
    });
  });

  it("parses GitHub issue URLs and normalizes trailing slashes, query strings, and fragments", () => {
    expect(
      parseIssueTarget("https://github.com/Acme/Hopper/issues/123")
    ).toEqual({
      ok: true,
      target: {
        kind: "url",
        issueNumber: 123,
        repo: { owner: "Acme", repo: "Hopper" },
      },
    });

    expect(
      parseIssueTarget(
        "https://github.com/Acme/Hopper/issues/123/?foo=bar#issuecomment-999"
      )
    ).toEqual({
      ok: true,
      target: {
        kind: "url",
        issueNumber: 123,
        repo: { owner: "Acme", repo: "Hopper" },
      },
    });
  });

  it("rejects pull request URLs with an actionable error", () => {
    const result = parseIssueTarget(
      "https://github.com/acme/hopper/pull/99?w=1#discussion_r1"
    );

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.error).toContain("pull request");
      expect(result.error).toContain("#99");
    }
  });

  it("rejects zero, negative, non-numeric, empty, and malformed targets", () => {
    for (const invalid of [
      "",
      "   ",
      "0",
      "#0",
      "-5",
      "#-5",
      "042",
      "42.5",
      "abc",
      "https://gitlab.com/acme/hopper/issues/12",
      "https://github.com/acme/hopper/issues/0",
      "https://github.com/acme/hopper/issues/12/extra",
      "https://github.com/acme/hopper",
    ]) {
      const result = parseIssueTarget(invalid);

      expect(result.ok).toBe(false);
    }
  });
});

describe("parseIssueCommandArgs", () => {
  it("rejects missing positional arguments", () => {
    const result = parseIssueCommandArgs([]);

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.error).toContain("Missing");
      expect(result.error).toContain("hopper issue");
    }
  });

  it("rejects extra positional arguments", () => {
    const result = parseIssueCommandArgs(["42", "43"]);

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.error).toContain("Unexpected");
      expect(result.error).toContain("43");
    }
  });

  it("parses a single valid positional argument", () => {
    expect(parseIssueCommandArgs(["#42"])).toEqual({
      ok: true,
      target: { kind: "number", issueNumber: 42 },
    });
  });
});

describe("verifyIssueTargetRepo", () => {
  it("accepts number targets without repo comparison", () => {
    expect(
      verifyIssueTargetRepo(
        { kind: "number", issueNumber: 42 },
        { owner: "acme", repo: "hopper" }
      )
    ).toEqual({ ok: true });
  });

  it("compares URL owner/repo case-insensitively against origin", () => {
    expect(
      verifyIssueTargetRepo(
        {
          kind: "url",
          issueNumber: 42,
          repo: { owner: "ACME", repo: "Hopper" },
        },
        { owner: "acme", repo: "hopper" }
      )
    ).toEqual({ ok: true });
  });

  it("rejects cross-repo URLs with both repo names", () => {
    const result = verifyIssueTargetRepo(
      {
        kind: "url",
        issueNumber: 42,
        repo: { owner: "other", repo: "project" },
      },
      { owner: "acme", repo: "hopper" }
    );

    expect(result.ok).toBe(false);

    if (!result.ok) {
      expect(result.error).toContain("other/project");
      expect(result.error).toContain("acme/hopper");
    }
  });
});
