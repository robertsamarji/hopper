import { createMDX } from "fumadocs-mdx/next";
import type { NextConfig } from "next";

import docsRedirects from "./docs-redirects.json" with { type: "json" };

interface DocsRedirectEntry {
  destination: string;
  source: string;
}

const isDocsRedirectEntry = (value: unknown): value is DocsRedirectEntry =>
  typeof value === "object" &&
  value !== null &&
  "source" in value &&
  typeof value.source === "string" &&
  "destination" in value &&
  typeof value.destination === "string";

const parsedRedirects: DocsRedirectEntry[] = Array.isArray(docsRedirects)
  ? docsRedirects.filter(isDocsRedirectEntry)
  : [];

const withMDX = createMDX({
  outDir: ".next/fumadocs-mdx-eval",
});

const nextConfig: NextConfig = {
  // oxlint-disable-next-line require-await -- NextConfig requires headers() to return a Promise
  headers: async () => [
    {
      headers: [
        {
          key: "X-Content-Type-Options",
          value: "nosniff",
        },
        {
          key: "Referrer-Policy",
          value: "strict-origin-when-cross-origin",
        },
        {
          key: "X-Frame-Options",
          value: "DENY",
        },
      ],
      source: "/(.*)",
    },
    {
      headers: [
        {
          key: "Vary",
          value: "Accept",
        },
      ],
      source: "/docs/:path*",
    },
  ],
  // oxlint-disable-next-line require-await -- NextConfig requires redirects() to return a Promise
  redirects: async () =>
    parsedRedirects.map((entry) => ({
      destination: entry.destination,
      permanent: true,
      source: entry.source,
    })),
  // oxlint-disable-next-line require-await -- NextConfig requires rewrites() to return a Promise
  rewrites: async () => [
    {
      destination: "/llms.mdx/docs/:path*.md",
      source: "/docs/:path*.md",
    },
    {
      destination: "/llms.mdx/docs/:path*.txt",
      source: "/docs/:path*.txt",
    },
  ],
};

export default withMDX(nextConfig);
