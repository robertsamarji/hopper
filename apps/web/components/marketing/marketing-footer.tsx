import Link from "next/link";

import { DOCS_URL, GITHUB_REPO_URL } from "@/lib/marketing-data";

export const MarketingFooter = () => (
  <footer className="border-border text-muted-foreground mx-auto mt-16 flex w-full max-w-5xl flex-col items-center justify-between gap-3 border-t px-4 py-8 text-xs sm:flex-row sm:px-6">
    <div className="flex flex-wrap items-center justify-center gap-2">
      <span className="text-foreground font-medium">Hopper</span>
      <span aria-hidden="true">·</span>
      <span>MIT License · macOS &amp; glibc Linux</span>
    </div>
    <div className="flex items-center gap-4">
      <Link className="hover:text-foreground transition-colors" href={DOCS_URL}>
        Documentation
      </Link>
      <a
        className="hover:text-foreground transition-colors"
        href={GITHUB_REPO_URL}
        rel="noopener noreferrer"
        target="_blank"
      >
        GitHub
      </a>
    </div>
  </footer>
);
