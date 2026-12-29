"use client";

import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const COPIED_RESET_DELAY_MS = 1800;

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
  const [copied, setCopied] = useState(false);
  const timeoutRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timeoutRef.current !== null) {
        window.clearTimeout(timeoutRef.current);
      }
    },
    []
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);

      if (timeoutRef.current !== null) {
        window.clearTimeout(timeoutRef.current);
      }

      timeoutRef.current = window.setTimeout(() => {
        setCopied(false);
        timeoutRef.current = null;
      }, COPIED_RESET_DELAY_MS);
    } catch {
      setCopied(false);
    }
  };

  return (
    <Button
      aria-label={copied ? "Copied to clipboard" : `${label} to clipboard`}
      className={cn("font-mono text-xs", className)}
      onClick={() => {
        void handleCopy();
      }}
      size={size}
      type="button"
      variant="ghost"
    >
      {copied ? (
        <>
          <Check aria-hidden="true" className="size-3.5 text-emerald-500" />
          <span>Copied</span>
        </>
      ) : (
        <>
          <Copy aria-hidden="true" className="size-3.5" />
          <span>{label}</span>
        </>
      )}
    </Button>
  );
};
