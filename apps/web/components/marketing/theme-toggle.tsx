"use client";

import { Moon, Sun } from "lucide-react";
import { useTheme } from "next-themes";

import { Button } from "@/components/ui/button";
import { applyThemeWithTransition, getNextTheme } from "@/lib/theme-transition";

export interface ThemeToggleProps {
  className?: string;
}

export const ThemeToggle = ({ className }: ThemeToggleProps) => {
  const { resolvedTheme, setTheme } = useTheme();

  const handleToggle = () => {
    applyThemeWithTransition(getNextTheme(resolvedTheme), setTheme);
  };

  return (
    <Button
      aria-label="Toggle color theme"
      className={className}
      onClick={handleToggle}
      size="icon-sm"
      title="Toggle light/dark mode"
      type="button"
      variant="ghost"
    >
      <Sun aria-hidden="true" className="hidden size-4 dark:block" />
      <Moon aria-hidden="true" className="block size-4 dark:hidden" />
    </Button>
  );
};
