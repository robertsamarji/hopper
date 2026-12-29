import { readFile } from "node:fs/promises";

import { ImageResponse } from "next/og";

import { HOPPER_MARK_PATH } from "@/components/hopper-brand";

export const OG_IMAGE_SIZE = {
  height: 630,
  width: 1200,
} as const;

export const OG_IMAGE_CONTENT_TYPE = "image/png";

// Dark olive Variant A palette (sRGB equivalents of app/globals.css .dark OKLCH tokens)
const PALETTE = {
  accentDot: "#34d399",
  background: "#0f100d",
  border: "rgba(255, 255, 255, 0.12)",
  foreground: "#fafaf7",
  markBackground: "#eaeae4",
  markForeground: "#1e1e1a",
  muted: "#a9a99f",
  pillBackground: "#1b1c17",
  subtleText: "#828279",
} as const;

interface LoadedOgFont {
  data: Buffer;
  name: string;
  style: "normal";
  weight: 400 | 600;
}

let cachedFontsPromise: Promise<LoadedOgFont[]> | undefined;

const readOgFonts = async (): Promise<LoadedOgFont[]> => {
  const [geistRegular, geistSemiBold, geistMonoRegular] = await Promise.all([
    readFile(new URL("../assets/fonts/Geist-Regular.ttf", import.meta.url)),
    readFile(new URL("../assets/fonts/Geist-SemiBold.ttf", import.meta.url)),
    readFile(new URL("../assets/fonts/GeistMono-Regular.ttf", import.meta.url)),
  ]);

  return [
    {
      data: geistRegular,
      name: "Geist",
      style: "normal",
      weight: 400,
    },
    {
      data: geistSemiBold,
      name: "Geist",
      style: "normal",
      weight: 600,
    },
    {
      data: geistMonoRegular,
      name: "Geist Mono",
      style: "normal",
      weight: 400,
    },
  ];
};

const loadOgFonts = async (): Promise<LoadedOgFont[]> => {
  cachedFontsPromise ??= readOgFonts();

  return await cachedFontsPromise;
};

export interface OgCardProps {
  badge: string;
  description?: string;
  footerLabel: string;
  title: string;
}

export const createOgImageResponse = async ({
  badge,
  description,
  footerLabel,
  title,
}: OgCardProps): Promise<ImageResponse> => {
  const fonts = await loadOgFonts();
  const titleFontSize = title.length > 42 ? 48 : 58;

  return new ImageResponse(
    <div
      style={{
        backgroundColor: PALETTE.background,
        backgroundImage:
          "radial-gradient(circle at 90% 10%, rgba(169, 169, 159, 0.14) 0%, rgba(15, 16, 13, 0) 48%)",
        color: PALETTE.foreground,
        display: "flex",
        flexDirection: "column",
        fontFamily: "Geist",
        height: "100%",
        justifyContent: "space-between",
        padding: "56px 64px",
        width: "100%",
      }}
    >
      {/* Top bar: HopperMark + brand + section badge */}
      <div
        style={{
          alignItems: "center",
          display: "flex",
          justifyContent: "space-between",
          width: "100%",
        }}
      >
        <div
          style={{
            alignItems: "center",
            display: "flex",
            gap: 16,
          }}
        >
          <div
            style={{
              alignItems: "center",
              backgroundColor: PALETTE.markBackground,
              borderRadius: 10,
              display: "flex",
              height: 44,
              justifyContent: "center",
              width: 44,
            }}
          >
            <svg
              aria-hidden="true"
              fill="none"
              height="26"
              viewBox="0 0 20 20"
              width="26"
              xmlns="http://www.w3.org/2000/svg"
            >
              <path d={HOPPER_MARK_PATH} fill={PALETTE.markForeground} />
            </svg>
          </div>
          <span
            style={{
              color: PALETTE.foreground,
              fontFamily: "Geist",
              fontSize: 30,
              fontWeight: 600,
              letterSpacing: "-0.025em",
            }}
          >
            Hopper
          </span>
        </div>

        <div
          style={{
            alignItems: "center",
            backgroundColor: PALETTE.pillBackground,
            border: `1px solid ${PALETTE.border}`,
            borderRadius: 999,
            color: PALETTE.muted,
            display: "flex",
            fontFamily: "Geist Mono",
            fontSize: 18,
            fontWeight: 400,
            gap: 10,
            letterSpacing: "0.04em",
            padding: "10px 18px",
          }}
        >
          <div
            style={{
              backgroundColor: PALETTE.accentDot,
              borderRadius: 999,
              display: "flex",
              height: 8,
              width: 8,
            }}
          />
          <span>{badge}</span>
        </div>
      </div>

      {/* Main editorial copy */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 22,
          maxWidth: 1020,
        }}
      >
        <div
          style={{
            color: PALETTE.foreground,
            display: "flex",
            fontFamily: "Geist",
            fontSize: titleFontSize,
            fontWeight: 600,
            letterSpacing: "-0.03em",
            lineHeight: 1.08,
          }}
        >
          {title}
        </div>
        {description !== undefined && description.length > 0 ? (
          <div
            style={{
              color: PALETTE.muted,
              display: "flex",
              fontFamily: "Geist",
              fontSize: 25,
              fontWeight: 400,
              lineHeight: 1.42,
              maxWidth: 960,
            }}
          >
            {description}
          </div>
        ) : null}
      </div>

      {/* Footer hairline */}
      <div
        style={{
          alignItems: "center",
          borderTop: `1px solid ${PALETTE.border}`,
          display: "flex",
          justifyContent: "space-between",
          paddingTop: 24,
          width: "100%",
        }}
      >
        <span
          style={{
            color: PALETTE.muted,
            fontFamily: "Geist Mono",
            fontSize: 20,
            fontWeight: 400,
          }}
        >
          {footerLabel}
        </span>
        <span
          style={{
            color: PALETTE.subtleText,
            fontFamily: "Geist Mono",
            fontSize: 18,
            fontWeight: 400,
          }}
        >
          robertsamarji/hopper
        </span>
      </div>
    </div>,
    {
      ...OG_IMAGE_SIZE,
      fonts,
    }
  );
};
