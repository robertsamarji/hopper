import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";

import { HopperBrand } from "@/components/hopper-brand";

export const baseOptions = (): BaseLayoutProps => ({
  githubUrl: "https://github.com/robertsamarji/hopper",
  nav: {
    title: <HopperBrand size="sm" />,
    url: "/",
  },
});
