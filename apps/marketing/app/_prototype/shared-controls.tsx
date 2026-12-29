"use client";

import { Check, Copy, Moon, Sun } from "lucide-react";
import { useTheme } from "next-themes";
import * as React from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface CopyButtonProps {
  text: string;
  label?: string;
  className?: string;
  size?: "xs" | "sm" | "default";
}

export const CopyButton = ({
  text,
  label = "Copy",
  className,
  size = "xs",
}: CopyButtonProps) => {
  const [copied, setCopied] = React.useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => {
        setCopied(false);
      }, 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <Button
      type="button"
      variant="ghost"
      size={size}
      onClick={() => {
        void handleCopy();
      }}
      className={cn("font-mono text-xs", className)}
      aria-label={copied ? "Copied to clipboard" : `${label} to clipboard`}
    >
      {copied ? (
        <>
          <Check className="size-3.5 text-emerald-500" aria-hidden="true" />
          <span>Copied</span>
        </>
      ) : (
        <>
          <Copy className="size-3.5" aria-hidden="true" />
          <span>{label}</span>
        </>
      )}
    </Button>
  );
};

export interface ThemeToggleButtonProps {
  className?: string;
}

const subscribeNoop = () => () => {
  // noop
};

const getClientMounted = () => true;

const getServerMounted = () => false;

export const ThemeToggleButton = ({ className }: ThemeToggleButtonProps) => {
  const { resolvedTheme, setTheme } = useTheme();

  const mounted = React.useSyncExternalStore(
    subscribeNoop,
    getClientMounted,
    getServerMounted
  );

  const isDark = mounted && resolvedTheme === "dark";

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      onClick={() => {
        setTheme(isDark ? "light" : "dark");
      }}
      aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
      title="Toggle light/dark mode (d)"
      className={className}
    >
      {isDark ? (
        <Sun className="size-4" aria-hidden="true" />
      ) : (
        <Moon className="size-4" aria-hidden="true" />
      )}
    </Button>
  );
};
