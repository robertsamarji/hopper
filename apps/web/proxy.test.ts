import { describe, expect, it } from "bun:test";

import { NextRequest } from "next/server";

import { config, proxy } from "./proxy";

const createRequest = (path: string, accept?: string): NextRequest => {
  const headers = new Headers();

  if (accept !== undefined) {
    headers.set("accept", accept);
  }

  return new NextRequest(`https://hopper.dev${path}`, { headers });
};

describe("proxy config", () => {
  it("matches /docs/:path+ and excludes bare /docs", () => {
    expect(config.matcher).toEqual(["/docs/:path+"]);
  });
});

describe("proxy", () => {
  it("rewrites /docs/* requests preferring text/markdown to /llms.mdx/docs/...md with Vary: Accept", () => {
    const response = proxy(
      createRequest("/docs/guides/debug-failed-runs", "text/markdown")
    );

    expect(response.headers.get("x-middleware-rewrite")).toBe(
      "https://hopper.dev/llms.mdx/docs/guides/debug-failed-runs.md"
    );
    expect(response.headers.get("vary")).toBe("Accept");
  });

  it("rewrites nested paths with trailing slashes cleanly when text/markdown is preferred", () => {
    const response = proxy(
      createRequest(
        "/docs/quick-start/",
        "text/markdown;q=1.0, text/html;q=0.8"
      )
    );

    expect(response.headers.get("x-middleware-rewrite")).toBe(
      "https://hopper.dev/llms.mdx/docs/quick-start.md"
    );
    expect(response.headers.get("vary")).toBe("Accept");
  });

  it("passes through HTML requests untouched", () => {
    const response = proxy(
      createRequest(
        "/docs/quick-start",
        "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
      )
    );

    expect(response.headers.get("x-middleware-rewrite")).toBeNull();
    expect(response.headers.get("x-middleware-next")).toBe("1");
  });

  it("passes through requests with no Accept header or wildcard Accept untouched", () => {
    const noAccept = proxy(createRequest("/docs/quick-start"));
    const wildcard = proxy(createRequest("/docs/quick-start", "*/*"));

    expect(noAccept.headers.get("x-middleware-rewrite")).toBeNull();
    expect(noAccept.headers.get("x-middleware-next")).toBe("1");
    expect(wildcard.headers.get("x-middleware-rewrite")).toBeNull();
    expect(wildcard.headers.get("x-middleware-next")).toBe("1");
  });

  it("passes through explicit .md and .txt paths untouched even when Accept prefers text/markdown", () => {
    const mdResponse = proxy(
      createRequest("/docs/quick-start.md", "text/markdown")
    );

    const txtResponse = proxy(
      createRequest("/docs/guides/debug-failed-runs.txt", "text/markdown")
    );

    expect(mdResponse.headers.get("x-middleware-rewrite")).toBeNull();
    expect(mdResponse.headers.get("x-middleware-next")).toBe("1");
    expect(txtResponse.headers.get("x-middleware-rewrite")).toBeNull();
    expect(txtResponse.headers.get("x-middleware-next")).toBe("1");
  });

  it("excludes bare /docs and /docs/ so the HTTP 307 redirect runs first", () => {
    const bareDocs = proxy(createRequest("/docs", "text/markdown"));
    const bareDocsSlash = proxy(createRequest("/docs/", "text/markdown"));

    expect(bareDocs.headers.get("x-middleware-rewrite")).toBeNull();
    expect(bareDocs.headers.get("x-middleware-next")).toBe("1");
    expect(bareDocsSlash.headers.get("x-middleware-rewrite")).toBeNull();
    expect(bareDocsSlash.headers.get("x-middleware-next")).toBe("1");
  });
});
