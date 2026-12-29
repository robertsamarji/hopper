export const SEARCH_SECTION_TAGS = [
  { name: "Quick Start", value: "quick-start" },
  { name: "Learn", value: "learn" },
  { name: "Guides", value: "guides" },
  { name: "Reference", value: "reference" },
] as const;

export type SearchSectionTagValue =
  (typeof SEARCH_SECTION_TAGS)[number]["value"];

const SEARCH_TAG_BY_VALUE = new Map<string, SearchSectionTagValue>(
  SEARCH_SECTION_TAGS.map((tag) => [tag.value, tag.value])
);

export const getSearchTagForSlugs = (
  slugs: readonly string[]
): SearchSectionTagValue => {
  const [section] = slugs;

  if (section === undefined) {
    return "quick-start";
  }

  return SEARCH_TAG_BY_VALUE.get(section) ?? "quick-start";
};
