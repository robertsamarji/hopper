import { createFromSource } from "fumadocs-core/search/server";

import { getSearchTagForSlugs } from "@/lib/search-tags";
import { source } from "@/lib/source";

export const revalidate = false;

export const { staticGET: GET } = createFromSource(source, {
  buildIndex: async (page) => {
    const loaded = await page.data.load();

    return {
      description: page.data.description,
      id: page.url,
      structuredData: loaded.structuredData,
      tag: getSearchTagForSlugs(page.slugs),
      title: page.data.title,
      url: page.url,
    };
  },
});
