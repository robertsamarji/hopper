const DEFAULT_LOCAL_URL = "http://localhost:3000";
const TRAILING_SLASHES_RE = /\/+$/u;

export interface SiteUrlEnv {
  [key: string]: string | undefined;
  NEXT_PUBLIC_SITE_URL?: string;
  VERCEL_ENV?: string;
  VERCEL_PROJECT_PRODUCTION_URL?: string;
  VERCEL_URL?: string;
}

const normalizeUrl = (value: string): string =>
  value.trim().replace(TRAILING_SLASHES_RE, "");

const getTrimmed = (value: string | undefined): string | undefined => {
  if (value === undefined) {
    return undefined;
  }

  const trimmed = value.trim();

  return trimmed.length > 0 ? trimmed : undefined;
};

const withHttps = (host: string): string => {
  const trimmed = normalizeUrl(host);

  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return trimmed;
  }

  return `https://${trimmed}`;
};

export const getSiteUrl = (env: SiteUrlEnv = process.env): string => {
  const explicit = getTrimmed(env.NEXT_PUBLIC_SITE_URL);
  const vercelEnv = getTrimmed(env.VERCEL_ENV);

  if (vercelEnv === "production" && explicit === undefined) {
    const productionHost = getTrimmed(env.VERCEL_PROJECT_PRODUCTION_URL);

    if (productionHost !== undefined) {
      return withHttps(productionHost);
    }
  }

  if (vercelEnv === "preview") {
    const previewHost = getTrimmed(env.VERCEL_URL);

    if (previewHost !== undefined) {
      return withHttps(previewHost);
    }
  }

  return explicit === undefined ? DEFAULT_LOCAL_URL : normalizeUrl(explicit);
};
