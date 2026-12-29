import { describe, expect, it } from "bun:test";

import {
  buildRobotsConfig,
  buildSitemapEntries,
  getDocsOgBadge,
  getDocsOgImagePath,
} from "./seo";

describe("buildRobotsConfig", () => {
  it("allows crawling root while disallowing /api/ and /llms.mdx/ in production", () => {
    expect(
      buildRobotsConfig({
        VERCEL_ENV: "production",
        VERCEL_PROJECT_PRODUCTION_URL: "hopper-web.vercel.app",
      })
    ).toEqual({
      rules: {
        allow: "/",
        disallow: ["/api/", "/llms.mdx/"],
        userAgent: "*",
      },
      sitemap: "https://hopper-web.vercel.app/sitemap.xml",
    });
  });

  it("disallows all crawling on Vercel previews and non-production environments", () => {
    expect(
      buildRobotsConfig({
        VERCEL_ENV: "preview",
        VERCEL_URL: "hopper-git-feat.vercel.app",
      })
    ).toEqual({
      rules: {
        disallow: "/",
        userAgent: "*",
      },
    });

    expect(
      buildRobotsConfig({
        NEXT_PUBLIC_SITE_URL: "https://hopper.dev",
      })
    ).toEqual({
      rules: {
        disallow: "/",
        userAgent: "*",
      },
    });
  });
});

describe("buildSitemapEntries", () => {
  it("includes root and every published /docs/* page with canonical URLs", () => {
    const entries = buildSitemapEntries(
      [
        "/docs/guides/run-overnight-flows-safely",
        "/docs/quick-start",
        "/docs/quick-start",
      ],
      {
        NEXT_PUBLIC_SITE_URL: "https://hopper.dev/",
        VERCEL_ENV: "production",
      }
    );

    expect(entries).toEqual([
      { url: "https://hopper.dev/" },
      { url: "https://hopper.dev/docs/guides/run-overnight-flows-safely" },
      { url: "https://hopper.dev/docs/quick-start" },
    ]);
  });
});

describe("getDocsOgImagePath", () => {
  it("maps docs slug segments to the static /og/docs route", () => {
    expect(getDocsOgImagePath(["quick-start"])).toBe("/og/docs/quick-start");
    expect(getDocsOgImagePath(["reference", "config", "hopper-json"])).toBe(
      "/og/docs/reference/config/hopper-json"
    );
  });
});

describe("getDocsOgBadge", () => {
  it("formats section labels for docs slugs", () => {
    expect(getDocsOgBadge(["quick-start"])).toBe("DOCS · QUICK START");
    expect(getDocsOgBadge(["learn", "why-hopper"])).toBe("DOCS · LEARN");
    expect(getDocsOgBadge(["guides", "debug-failed-runs"])).toBe(
      "DOCS · GUIDES"
    );
    expect(getDocsOgBadge(["reference", "config", "hopper-json"])).toBe(
      "DOCS · REFERENCE"
    );
  });
});
