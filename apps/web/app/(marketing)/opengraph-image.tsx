import { MARKETING_METADATA } from "@/lib/marketing-data";
import { createOgImageResponse } from "@/lib/og-card";

export const alt = "Hopper — Compose your own software factory";

export const size = {
  height: 630,
  width: 1200,
};

export const contentType = "image/png";

const OpenGraphImage = async () =>
  await createOgImageResponse({
    badge: "v1 · GitHub + Antigravity CLI",
    description: MARKETING_METADATA.description,
    footerLabel: "Implement → Ship · hopper.json",
    title: "Compose your own software factory.",
  });

export default OpenGraphImage;
