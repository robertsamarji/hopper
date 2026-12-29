import type { MetadataRoute } from "next";

import { buildRobotsConfig } from "@/lib/seo";

export const dynamic = "force-static";
export const revalidate = false;

const robots = (): MetadataRoute.Robots => buildRobotsConfig();

export default robots;
