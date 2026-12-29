import { ArrowUpRight, GitBranch } from "lucide-react";
import Link from "next/link";

import { HopperBrand } from "@/components/hopper-brand";
import { ThemeToggle } from "@/components/marketing/theme-toggle";
import { buttonVariants } from "@/components/ui/button";
import {
  DOCS_URL,
  GITHUB_REPO_URL,
  MARKETING_NAV_LINKS,
} from "@/lib/marketing-data";
import { cn } from "@/lib/utils";

export const MarketingHeader = () => (
  <header className="border-border/70 bg-background/85 sticky top-0 z-30 border-b backdrop-blur-md">
    <div className="mx-auto flex h-14 max-w-5xl items-center justify-between gap-3 px-4 sm:px-6">
      <Link className="shrink-0" href="/">
        <HopperBrand size="md" />
      </Link>

      <nav
        aria-label="Primary sections"
        className="text-muted-foreground hidden items-center gap-6 text-sm md:flex"
      >
        {MARKETING_NAV_LINKS.map((link) => (
          <a
            className="hover:text-foreground transition-colors"
            href={link.href}
            key={link.href}
          >
            {link.label}
          </a>
        ))}
      </nav>

      <div className="flex shrink-0 items-center gap-1.5">
        <ThemeToggle />
        <a
          aria-label="View Hopper on GitHub"
          className={cn(
            buttonVariants({ size: "sm", variant: "ghost" }),
            "px-2 sm:px-2.5"
          )}
          href={GITHUB_REPO_URL}
          rel="noopener noreferrer"
          target="_blank"
        >
          <GitBranch aria-hidden="true" className="size-4 sm:hidden" />
          <span className="hidden sm:inline">GitHub</span>
          <ArrowUpRight
            aria-hidden="true"
            className="hidden size-3.5 sm:inline"
          />
        </a>
        <Link
          className={buttonVariants({ size: "sm", variant: "default" })}
          href={DOCS_URL}
        >
          Read the Docs
        </Link>
      </div>
    </div>
  </header>
);
