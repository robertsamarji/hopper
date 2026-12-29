"use client";

import { ChevronRight } from "lucide-react";
import { useState } from "react";

import { CopyButton } from "@/components/marketing/copy-button";
import { InlineCodeText } from "@/components/marketing/inline-code-text";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { HighlightedConfigSlice } from "@/lib/highlight-config-slices";
import { DEFAULT_CONFIG_SLICE_ID } from "@/lib/marketing-data";
import type { ConfigSliceId } from "@/lib/marketing-data";

export interface ConfigExplorerProps {
  slices: readonly HighlightedConfigSlice[];
}

export const ConfigExplorer = ({ slices }: ConfigExplorerProps) => {
  const [selectedSliceId, setSelectedSliceId] = useState<ConfigSliceId>(
    DEFAULT_CONFIG_SLICE_ID
  );

  const activeSlice =
    slices.find((slice) => slice.id === selectedSliceId) ?? slices[0];

  if (!activeSlice) {
    return null;
  }

  return (
    <Tabs
      className="grid items-start gap-8 lg:grid-cols-[0.9fr_1.1fr] lg:gap-10"
      onValueChange={(value) => {
        const nextSlice = slices.find((slice) => slice.id === value);

        if (nextSlice) {
          setSelectedSliceId(nextSlice.id);
        }
      }}
      orientation="vertical"
      value={selectedSliceId}
    >
      <div className="min-w-0">
        <p className="text-muted-foreground font-mono text-xs tracking-wider uppercase">
          Hopper Config
        </p>
        <h2 className="mt-2 text-2xl font-semibold tracking-tight sm:text-3xl">
          Explicit Pipelines in{" "}
          <code className="font-mono text-[0.92em]">hopper.json</code>. Zero
          hidden defaults.
        </h2>
        <p className="text-muted-foreground mt-4 text-sm leading-relaxed sm:text-base">
          Every model slug, Permission Mode, timeout, and retry bound is
          version-controlled next to your code — validated during{" "}
          <span className="text-foreground font-medium">Preflight</span> against
          a published Draft 2020-12 JSON Schema and live{" "}
          <code className="text-foreground font-mono text-[0.92em]">
            agy models
          </code>{" "}
          checks before any Step runs.
        </p>

        <TabsList className="mt-6 flex h-auto w-full flex-col items-stretch gap-1.5 bg-transparent p-0">
          {slices.map((slice) => (
            <TabsTrigger
              className="text-muted-foreground hover:bg-muted/50 hover:text-foreground data-active:border-foreground/30 data-active:bg-muted data-active:text-foreground dark:data-active:border-foreground/30 dark:data-active:bg-muted flex h-auto w-full items-center justify-between rounded-lg border border-transparent px-3.5 py-2.5 text-left text-sm font-normal whitespace-normal shadow-none data-active:font-medium data-active:shadow-none"
              key={slice.id}
              value={slice.id}
            >
              <span>{slice.label}</span>
              <ChevronRight aria-hidden="true" className="size-4 shrink-0" />
            </TabsTrigger>
          ))}
        </TabsList>
      </div>

      <div className="min-w-0 overflow-hidden rounded-xl border border-zinc-800 bg-[#121212] text-zinc-100 shadow-sm">
        <div className="flex items-center justify-between gap-2 border-b border-zinc-800 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2 font-mono text-xs text-zinc-400">
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-full bg-zinc-700"
            />
            <span className="shrink-0">hopper.json</span>
            <span aria-hidden="true" className="text-zinc-600">
              ·
            </span>
            <span className="truncate text-zinc-300">{activeSlice.label}</span>
          </div>
          <CopyButton
            className="shrink-0 text-zinc-300 hover:bg-zinc-800 hover:text-white"
            text={activeSlice.code}
          />
        </div>

        {slices.map((slice) => (
          <TabsContent className="min-w-0" key={slice.id} value={slice.id}>
            <div className="[&_pre]:m-0 [&_pre]:overflow-x-auto [&_pre]:!bg-transparent [&_pre]:p-4 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:leading-relaxed">
              {slice.highlightedCode}
            </div>
            <div className="border-t border-zinc-800 bg-[#181818] px-4 py-3 text-xs leading-relaxed text-zinc-400">
              <InlineCodeText
                codeClassName="text-zinc-200"
                text={slice.caption}
              />
            </div>
          </TabsContent>
        ))}
      </div>
    </Tabs>
  );
};
