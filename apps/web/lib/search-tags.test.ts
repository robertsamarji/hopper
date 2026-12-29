import { describe, expect, it } from "bun:test";

import { getSearchTagForSlugs, SEARCH_SECTION_TAGS } from "./search-tags";

describe("search section tags", () => {
  it("exposes the four docs section filter tags in navigation order", () => {
    expect(SEARCH_SECTION_TAGS).toEqual([
      { name: "Quick Start", value: "quick-start" },
      { name: "Learn", value: "learn" },
      { name: "Guides", value: "guides" },
      { name: "Reference", value: "reference" },
    ]);
  });

  it("maps page slugs to their corresponding section tag", () => {
    expect(getSearchTagForSlugs(["quick-start"])).toBe("quick-start");
    expect(getSearchTagForSlugs(["learn", "why-hopper"])).toBe("learn");
    expect(getSearchTagForSlugs(["guides", "run-overnight-flows-safely"])).toBe(
      "guides"
    );
    expect(getSearchTagForSlugs(["reference", "cli", "overview"])).toBe(
      "reference"
    );
    expect(getSearchTagForSlugs([])).toBe("quick-start");
  });
});
