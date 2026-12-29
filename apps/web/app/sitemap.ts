import type { MetadataRoute } from "next";

import { buildSitemapEntries } from "@/lib/seo";
import { source } from "@/lib/source";

export const dynamic = "force-static";
export const revalidate = false;

const sitemap = (): MetadataRoute.Sitemap =>
  buildSitemapEntries(source.getPages().map((page) => page.url));

export default sitemap;
