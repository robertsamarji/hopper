import { describe, expect, it } from "bun:test";

import { getSiteUrl } from "./site-url";

describe("getSiteUrl", () => {
  it("uses NEXT_PUBLIC_SITE_URL in production when set and trims trailing slashes", () => {
    expect(
      getSiteUrl({
        NEXT_PUBLIC_SITE_URL: "https://hopper.dev/",
        VERCEL_ENV: "production",
        VERCEL_PROJECT_PRODUCTION_URL: "hopper-web.vercel.app",
      })
    ).toBe("https://hopper.dev");
  });

  it("falls back to VERCEL_PROJECT_PRODUCTION_URL in production", () => {
    expect(
      getSiteUrl({
        VERCEL_ENV: "production",
        VERCEL_PROJECT_PRODUCTION_URL: "hopper-web.vercel.app",
      })
    ).toBe("https://hopper-web.vercel.app");
  });

  it("uses VERCEL_URL in preview deployments", () => {
    expect(
      getSiteUrl({
        NEXT_PUBLIC_SITE_URL: "https://hopper.dev",
        VERCEL_ENV: "preview",
        VERCEL_URL: "hopper-git-feat.vercel.app",
      })
    ).toBe("https://hopper-git-feat.vercel.app");
  });

  it("uses NEXT_PUBLIC_SITE_URL locally and defaults to localhost:3000", () => {
    expect(
      getSiteUrl({
        NEXT_PUBLIC_SITE_URL: "http://127.0.0.1:4000/",
      })
    ).toBe("http://127.0.0.1:4000");

    expect(getSiteUrl({})).toBe("http://localhost:3000");
  });
});
