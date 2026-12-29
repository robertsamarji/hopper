import { describe, expect, it } from "bun:test";

import {
  createOgImageResponse,
  OG_IMAGE_CONTENT_TYPE,
  OG_IMAGE_SIZE,
} from "./og-card";

const PNG_MAGIC_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

describe("createOgImageResponse", () => {
  it("renders a 1200x630 PNG card using local Geist fonts", async () => {
    expect(OG_IMAGE_SIZE).toEqual({ height: 630, width: 1200 });
    expect(OG_IMAGE_CONTENT_TYPE).toBe("image/png");

    const response = await createOgImageResponse({
      badge: "DOCS · QUICK START",
      description:
        "Install Hopper, run setup, execute your first issue Run and Flow, and inspect results.",
      footerLabel: "/docs/quick-start",
      title: "Quick Start",
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("image/png");

    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(bytes.slice(0, 8)).toEqual(PNG_MAGIC_BYTES);
    expect(bytes.byteLength).toBeGreaterThan(1000);
  });
});
