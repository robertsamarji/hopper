import { Fragment } from "react";

import { cn } from "@/lib/utils";

const INLINE_CODE_PATTERN = /(?<code>`[^`]+`)/u;

export interface InlineCodeTextProps {
  text: string;
  codeClassName?: string;
}

export const InlineCodeText = ({
  text,
  codeClassName,
}: InlineCodeTextProps) => {
  const segments = text.split(INLINE_CODE_PATTERN);

  return (
    <>
      {segments.map((segment, index) => {
        if (segment.startsWith("`") && segment.endsWith("`")) {
          return (
            <code
              className={cn(
                "text-foreground font-mono text-[0.92em]",
                codeClassName
              )}
              key={`${index}-${segment}`}
            >
              {segment.slice(1, -1)}
            </code>
          );
        }

        return <Fragment key={`${index}-${segment}`}>{segment}</Fragment>;
      })}
    </>
  );
};
