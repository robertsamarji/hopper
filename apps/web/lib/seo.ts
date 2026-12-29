import type { MetadataRoute } from "next";

import { getSiteUrl } from "./site-url";
import type { SiteUrlEnv } from "./site-url";

export const buildRobotsConfig = (
  env: SiteUrlEnv = process.env
): MetadataRoute.Robots => {
  if (env.VERCEL_ENV?.trim() !== "production") {
    return {
      rules: {
        disallow: "/",
        userAgent: "*",
      },
    };
  }

  const siteUrl = getSiteUrl(env);

  return {
    rules: {
      allow: "/",
      disallow: ["/api/", "/llms.mdx/"],
      userAgent: "*",
    },
    sitemap: `${siteUrl}/sitemap.xml`,
  };
};

export const buildSitemapEntries = (
  docPaths: readonly string[],
  env: SiteUrlEnv = process.env
): MetadataRoute.Sitemap => {
  const siteUrl = getSiteUrl(env);

  const uniqueDocPaths = [...new Set(docPaths)].toSorted((left, right) =>
    left.localeCompare(right)
  );

  return [
    { url: new URL("/", `${siteUrl}/`).toString() },
    ...uniqueDocPaths.map((pathname) => ({
      url: new URL(pathname, `${siteUrl}/`).toString(),
    })),
  ];
};

export const getDocsOgImagePath = (slug: readonly string[]): string =>
  `/og/docs/${slug.join("/")}`;

export const getDocsOgBadge = (slug: readonly string[]): string => {
  const [firstSegment] = slug;

  if (firstSegment === undefined) {
    return "DOCS";
  }

  switch (firstSegment) {
    case "guides": {
      return "DOCS · GUIDES";
    }

    case "learn": {
      return "DOCS · LEARN";
    }

    case "quick-start": {
      return "DOCS · QUICK START";
    }

    case "reference": {
      return "DOCS · REFERENCE";
    }

    default: {
      return "DOCS";
    }
  }
};
