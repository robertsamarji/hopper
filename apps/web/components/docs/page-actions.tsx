"use client";

import { buttonVariants } from "fumadocs-ui/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "fumadocs-ui/components/ui/popover";
import { useCopyButton } from "fumadocs-ui/utils/use-copy-button";
import {
  Check,
  ChevronDown,
  Code2,
  Copy,
  ExternalLink,
  FileText,
  MessageSquare,
  Sparkles,
} from "lucide-react";
import { useMemo, useState } from "react";

import { buildViewOptionsLinks } from "@/lib/llms";
import type { ViewOptionLink } from "@/lib/llms";
import { cn } from "@/lib/utils";

const markdownCache = new Map<string, string>();

const loadMarkdown = async (markdownUrl: string): Promise<string> => {
  const cached = markdownCache.get(markdownUrl);

  if (cached !== undefined) {
    return cached;
  }

  const response = await fetch(markdownUrl);

  if (!response.ok) {
    throw new Error(`Failed to load Markdown (${String(response.status)})`);
  }

  const content = await response.text();
  markdownCache.set(markdownUrl, content);

  return content;
};

const copyMarkdownFromUrl = async (markdownUrl: string): Promise<void> => {
  const cached = markdownCache.get(markdownUrl);

  if (cached !== undefined) {
    await navigator.clipboard.writeText(cached);

    return;
  }

  try {
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/plain": loadMarkdown(markdownUrl),
      }),
    ]);
  } catch {
    const content = await loadMarkdown(markdownUrl);
    await navigator.clipboard.writeText(content);
  }
};

export interface MarkdownCopyButtonProps {
  markdownUrl: string;
}

export const MarkdownCopyButton = ({
  markdownUrl,
}: MarkdownCopyButtonProps) => {
  const [isLoading, setIsLoading] = useState(false);

  const [checked, onClick] = useCopyButton(async () => {
    setIsLoading(true);

    try {
      await copyMarkdownFromUrl(markdownUrl);
    } catch {
      // Leave button ready to retry if clipboard or fetch fails.
    }

    setIsLoading(false);
  });

  return (
    <button
      aria-label={checked ? "Copied Markdown" : "Copy Markdown"}
      className={cn(
        buttonVariants({
          color: "secondary",
          size: "sm",
        }),
        "[&_svg]:text-fd-muted-foreground gap-2 [&_svg]:size-3.5"
      )}
      disabled={isLoading}
      onClick={onClick}
      type="button"
    >
      {checked ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      <span>{checked ? "Copied" : "Copy Markdown"}</span>
    </button>
  );
};

const renderOptionIcon = (id: ViewOptionLink["id"]) => {
  switch (id) {
    case "markdown": {
      return <FileText aria-hidden="true" className="size-3.5" />;
    }

    case "github": {
      return <Code2 aria-hidden="true" className="size-3.5" />;
    }

    case "chatgpt": {
      return <MessageSquare aria-hidden="true" className="size-3.5" />;
    }

    case "claude": {
      return <Sparkles aria-hidden="true" className="size-3.5" />;
    }

    default: {
      return null;
    }
  }
};

export interface ViewOptionsPopoverProps {
  githubUrl: string;
  markdownUrl: string;
  siteUrl: string;
}

export const ViewOptionsPopover = ({
  githubUrl,
  markdownUrl,
  siteUrl,
}: ViewOptionsPopoverProps) => {
  const items = useMemo(
    () =>
      buildViewOptionsLinks({
        githubUrl,
        markdownUrl,
        siteUrl,
      }),
    [githubUrl, markdownUrl, siteUrl]
  );

  return (
    <Popover>
      <PopoverTrigger
        className={cn(
          buttonVariants({
            color: "secondary",
            size: "sm",
          }),
          "gap-2"
        )}
      >
        <span>Open</span>
        <ChevronDown
          aria-hidden="true"
          className="text-fd-muted-foreground size-3.5"
        />
      </PopoverTrigger>
      <PopoverContent align="start" className="flex flex-col p-1">
        {items.map((item) => (
          <a
            className="text-fd-popover-foreground hover:bg-fd-accent hover:text-fd-accent-foreground inline-flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm transition-colors"
            href={item.href}
            key={item.id}
            rel="noopener noreferrer"
            target="_blank"
          >
            <span className="text-fd-muted-foreground">
              {renderOptionIcon(item.id)}
            </span>
            <span>{item.label}</span>
            <ExternalLink
              aria-hidden="true"
              className="text-fd-muted-foreground ms-auto size-3.5"
            />
          </a>
        ))}
      </PopoverContent>
    </Popover>
  );
};
