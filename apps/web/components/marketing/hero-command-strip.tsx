"use client";

import { useState } from "react";

import { CopyButton } from "@/components/marketing/copy-button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DEFAULT_HERO_COMMAND_ID, HERO_COMMANDS } from "@/lib/marketing-data";
import type { HeroCommandId } from "@/lib/marketing-data";

export const HeroCommandStrip = () => {
  const [selectedId, setSelectedId] = useState<HeroCommandId>(
    DEFAULT_HERO_COMMAND_ID
  );

  const activeCommand =
    HERO_COMMANDS.find((item) => item.id === selectedId) ?? HERO_COMMANDS[0];

  return (
    <Tabs
      className="border-border bg-card mx-auto mt-10 w-full max-w-2xl gap-0 overflow-hidden rounded-xl border text-left shadow-xs"
      onValueChange={(value) => {
        const nextCommand = HERO_COMMANDS.find((item) => item.id === value);

        if (nextCommand) {
          setSelectedId(nextCommand.id);
        }
      }}
      value={selectedId}
    >
      <div className="border-border bg-muted/40 flex flex-wrap items-center justify-between gap-2 border-b px-3 py-1.5">
        <TabsList className="h-auto bg-transparent p-0">
          {HERO_COMMANDS.map((item) => (
            <TabsTrigger
              className="data-active:bg-background data-active:text-foreground rounded-md px-2.5 py-1 text-xs font-medium data-active:shadow-xs"
              key={item.id}
              value={item.id}
            >
              {item.label}
            </TabsTrigger>
          ))}
        </TabsList>
        <CopyButton text={activeCommand.command} />
      </div>

      {HERO_COMMANDS.map((item) => (
        <TabsContent className="min-w-0" key={item.id} value={item.id}>
          <div className="flex items-center gap-2.5 overflow-x-auto px-4 py-3.5 font-mono text-xs sm:text-[13px]">
            <span
              aria-hidden="true"
              className="text-muted-foreground select-none"
            >
              $
            </span>
            <code className="text-foreground whitespace-nowrap">
              {item.command}
            </code>
          </div>
        </TabsContent>
      ))}
    </Tabs>
  );
};
