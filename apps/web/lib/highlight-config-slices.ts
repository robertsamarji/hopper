import { highlight } from "fumadocs-core/highlight";
import type { ReactNode } from "react";

import type { ConfigSlice, ConfigSliceId } from "./marketing-data";

export interface HighlightedConfigSlice<
  TId extends string = ConfigSliceId,
> extends Omit<ConfigSlice, "id"> {
  id: TId;
  highlightedCode: ReactNode;
}

export const highlightConfigSlices = async <const TSlice extends ConfigSlice>(
  slices: readonly TSlice[]
): Promise<HighlightedConfigSlice<TSlice["id"]>[]> =>
  await Promise.all(
    slices.map(async (slice) => ({
      ...slice,
      highlightedCode: await highlight(slice.code, {
        lang: "json",
        theme: "github-dark",
      }),
    }))
  );
