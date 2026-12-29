import { RootProvider } from "fumadocs-ui/provider/next";
import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";

import "./globals.css";
import { DocsSearchDialog } from "@/components/search-dialog";
import { getSiteUrl } from "@/lib/site-url";
import { cn } from "@/lib/utils";

const geist = Geist({ subsets: ["latin"], variable: "--font-sans" });

const fontMono = Geist_Mono({
  subsets: ["latin"],
  variable: "--font-mono",
});

export const metadata: Metadata = {
  description:
    "Run configurable Pipelines of shell commands and AI agent prompts against GitHub issues — even while you sleep.",
  metadataBase: new URL(getSiteUrl()),
  title: "Hopper — Compose your own software factory",
};

interface RootLayoutProps {
  children: React.ReactNode;
}

const RootLayout = ({ children }: Readonly<RootLayoutProps>) => (
  <html
    className={cn(
      "antialiased",
      fontMono.variable,
      "font-sans",
      geist.variable
    )}
    lang="en"
    suppressHydrationWarning
  >
    <body className="flex min-h-screen flex-col">
      <RootProvider
        search={{
          SearchDialog: DocsSearchDialog,
        }}
      >
        {children}
      </RootProvider>
    </body>
  </html>
);

export default RootLayout;
