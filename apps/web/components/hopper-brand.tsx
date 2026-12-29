import { cn } from "@/lib/utils";

export const HOPPER_MARK_PATH =
  "M3.5 4.5H16.5L12.2 10.2V15.5L7.8 13.8V10.2L3.5 4.5Z";

export interface HopperMarkProps {
  className?: string;
  size?: "sm" | "md";
}

export const HopperMark = ({ className, size = "md" }: HopperMarkProps) => {
  const containerSize = size === "sm" ? "size-6" : "size-7";
  const iconSize = size === "sm" ? "size-3.5" : "size-4";

  return (
    <span
      aria-hidden="true"
      className={cn(
        "border-border bg-primary text-primary-foreground inline-flex shrink-0 items-center justify-center rounded-md border shadow-xs",
        containerSize,
        className
      )}
    >
      <svg
        aria-hidden="true"
        className={iconSize}
        fill="none"
        viewBox="0 0 20 20"
        xmlns="http://www.w3.org/2000/svg"
      >
        <path d={HOPPER_MARK_PATH} fill="currentColor" />
      </svg>
    </span>
  );
};

export interface HopperBrandProps {
  className?: string;
  size?: "sm" | "md";
}

export const HopperBrand = ({ className, size = "md" }: HopperBrandProps) => (
  <span className={cn("inline-flex items-center gap-2", className)}>
    <HopperMark size={size} />
    <span className="text-foreground font-semibold tracking-tight">Hopper</span>
  </span>
);
