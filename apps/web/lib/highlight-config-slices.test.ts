import { describe, expect, it } from "bun:test";

import { isValidElement } from "react";

import { highlightConfigSlices } from "./highlight-config-slices";
import { HOPPER_CONFIG_SLICES } from "./marketing-data";

describe("highlightConfigSlices", () => {
  it("highlights all 4 hopper.json slices at render time and preserves metadata", async () => {
    const highlighted = await highlightConfigSlices(HOPPER_CONFIG_SLICES);

    expect(highlighted).toHaveLength(HOPPER_CONFIG_SLICES.length);
    expect(highlighted.map((slice) => slice.id)).toEqual(
      HOPPER_CONFIG_SLICES.map((slice) => slice.id)
    );

    for (const [index, slice] of highlighted.entries()) {
      const source = HOPPER_CONFIG_SLICES[index];
      expect(slice.label).toBe(source?.label ?? "");
      expect(slice.caption).toBe(source?.caption ?? "");
      expect(slice.code).toBe(source?.code ?? "");
      expect(isValidElement(slice.highlightedCode)).toBe(true);
    }
  });
});
