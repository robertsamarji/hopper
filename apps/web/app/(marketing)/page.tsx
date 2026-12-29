import Link from "next/link";

import { HopperBrand } from "@/components/hopper-brand";
import { buttonVariants } from "@/components/ui/button";

const MarketingPage = () => (
  <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center gap-6 px-6 py-16">
    <HopperBrand size="md" />
    <div className="flex flex-col gap-3">
      <h1 className="text-foreground text-3xl font-semibold tracking-tight">
        Compose your own software factory.
      </h1>
      <p className="text-muted-foreground text-base leading-relaxed">
        Run configurable Pipelines of shell commands and AI agent prompts
        against GitHub issues — even while you sleep.
      </p>
    </div>
    <div className="flex flex-wrap items-center gap-3">
      <Link className={buttonVariants({ variant: "default" })} href="/docs">
        Read the Docs
      </Link>
      <a
        className={buttonVariants({ variant: "outline" })}
        href="https://github.com/robertsamarji/hopper"
        rel="noopener noreferrer"
        target="_blank"
      >
        View on GitHub
      </a>
    </div>
  </main>
);

export default MarketingPage;
