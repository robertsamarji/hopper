import { DocsLayout } from "fumadocs-ui/layouts/docs";
import type { Metadata } from "next";

import { baseOptions } from "@/lib/layout.shared";
import { source } from "@/lib/source";

export const metadata: Metadata = {
  title: {
    default: "Hopper Docs",
    template: "%s — Hopper Docs",
  },
};

interface DocsRootLayoutProps {
  children: React.ReactNode;
}

const DocsRootLayout = ({ children }: Readonly<DocsRootLayoutProps>) => (
  <DocsLayout tree={source.getPageTree()} {...baseOptions()}>
    {children}
  </DocsLayout>
);

export default DocsRootLayout;
