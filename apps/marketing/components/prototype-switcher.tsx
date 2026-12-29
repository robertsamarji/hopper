"use client";

import { ChevronLeft, ChevronRight, Layers } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import * as React from "react";

export interface PrototypeVariantOption {
  key: string;
  name: string;
}

export interface PrototypeSwitcherProps {
  variants: readonly PrototypeVariantOption[];
  current: string;
  paramName?: string;
}

const isEditableTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof HTMLElement)) {
    return false;
  }

  return (
    target.isContentEditable ||
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT"
  );
};

export const PrototypeSwitcher = ({
  variants,
  current,
  paramName = "variant",
}: PrototypeSwitcherProps) => {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const currentIndex = Math.max(
    0,
    variants.findIndex((item) => item.key === current)
  );

  const activeVariant = variants[currentIndex] ?? variants[0];

  const selectIndex = React.useCallback(
    (nextIndex: number) => {
      if (variants.length === 0) {
        return;
      }

      const wrapped = (nextIndex + variants.length) % variants.length;
      const target = variants[wrapped];

      if (!target) {
        return;
      }

      const nextParams = new URLSearchParams(searchParams.toString());
      nextParams.set(paramName, target.key);
      router.replace(`${pathname}?${nextParams.toString()}`, { scroll: false });
    },
    [paramName, pathname, router, searchParams, variants]
  );

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return;
      }

      if (isEditableTarget(event.target)) {
        return;
      }

      if (event.key === "ArrowLeft") {
        event.preventDefault();
        selectIndex(currentIndex - 1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        selectIndex(currentIndex + 1);
      }
    };

    window.addEventListener("keydown", onKeyDown);

    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [currentIndex, selectIndex]);

  if (process.env.NODE_ENV === "production" || !activeVariant) {
    return null;
  }

  return (
    <aside
      aria-label="UI prototype variant switcher"
      className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2"
    >
      <div className="flex items-center gap-1 rounded-full border border-amber-400/40 bg-zinc-950/95 px-2 py-1.5 text-zinc-100 shadow-2xl ring-1 ring-white/10 backdrop-blur-md">
        <span className="hidden items-center gap-1.5 pl-2 pr-1 text-[11px] font-medium tracking-wider text-amber-300/90 uppercase sm:inline-flex">
          <Layers className="size-3.5" aria-hidden="true" />
          Prototype
        </span>
        <span
          aria-hidden="true"
          className="hidden h-4 w-px bg-zinc-700/80 sm:block"
        />
        <button
          type="button"
          onClick={() => {
            selectIndex(currentIndex - 1);
          }}
          aria-label="Previous variant"
          className="inline-flex size-7 items-center justify-center rounded-full text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white focus-visible:ring-2 focus-visible:ring-amber-400 focus-visible:outline-none"
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
        </button>

        <div className="flex min-w-44 items-center justify-center gap-2 px-2 text-xs">
          <span className="inline-flex items-center rounded bg-amber-400/20 px-1.5 py-0.5 font-mono font-semibold text-amber-200">
            {activeVariant.key}
          </span>
          <span className="truncate font-medium text-zinc-100">
            {activeVariant.name}
          </span>
          <span className="font-mono text-[11px] text-zinc-400">
            {currentIndex + 1}/{variants.length}
          </span>
        </div>

        <button
          type="button"
          onClick={() => {
            selectIndex(currentIndex + 1);
          }}
          aria-label="Next variant"
          className="inline-flex size-7 items-center justify-center rounded-full text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white focus-visible:ring-2 focus-visible:ring-amber-400 focus-visible:outline-none"
        >
          <ChevronRight className="size-4" aria-hidden="true" />
        </button>

        <span
          aria-hidden="true"
          className="hidden h-4 w-px bg-zinc-700/80 md:block"
        />
        <span className="hidden pr-2.5 pl-1 font-mono text-[10px] text-zinc-400 md:inline">
          ←/→ switch · d theme
        </span>
      </div>
    </aside>
  );
};
