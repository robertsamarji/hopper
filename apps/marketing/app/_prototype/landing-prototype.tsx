"use client";

import { useSearchParams } from "next/navigation";

import { PrototypeSwitcher } from "@/components/prototype-switcher";
import type { PrototypeVariantOption } from "@/components/prototype-switcher";

import { VariantA } from "./variant-a";
import { VariantB } from "./variant-b";
import { VariantC } from "./variant-c";

const LANDING_VARIANTS: readonly PrototypeVariantOption[] = [
  { key: "A", name: "Editorial Monolith" },
  { key: "B", name: "Blueprint Spec Sheet" },
  { key: "C", name: "Terminal-First Workbench" },
] as const;

const resolveVariantKey = (raw: string | null): "A" | "B" | "C" => {
  const normalized = raw?.toUpperCase();

  if (normalized === "B") {
    return "B";
  }

  if (normalized === "C") {
    return "C";
  }

  return "A";
};

export const LandingPrototype = () => {
  const searchParams = useSearchParams();
  const variant = resolveVariantKey(searchParams.get("variant"));

  return (
    <>
      {variant === "A" ? <VariantA /> : null}
      {variant === "B" ? <VariantB /> : null}
      {variant === "C" ? <VariantC /> : null}
      <PrototypeSwitcher variants={LANDING_VARIANTS} current={variant} />
    </>
  );
};
