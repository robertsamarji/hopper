export interface LlmPageData {
  description?: string;
  getText: (type: "processed" | "raw") => Promise<string>;
  title: string;
}

export interface LlmPage {
  data: LlmPageData;
  url: string;
}

interface LlmsMdxRouteProps {
  params: Promise<{
    slug: string[];
  }>;
}

export const MARKDOWN_OR_TEXT_SUFFIX = /\.(?:md|txt)$/u;

const DOCS_GITHUB_BASE_URL =
  "https://github.com/robertsamarji/hopper/blob/main/apps/web/content/docs";

export const normalizeLlmsSlug = (slug: readonly string[]): string[] => {
  if (slug.length === 0) {
    return [];
  }

  const normalized = [...slug];
  const lastIndex = normalized.length - 1;
  const lastSegment = normalized[lastIndex];

  if (lastSegment !== undefined) {
    normalized[lastIndex] = lastSegment.replace(MARKDOWN_OR_TEXT_SUFFIX, "");
  }

  return normalized;
};

export const formatLlmPageMarkdown = async (page: LlmPage): Promise<string> => {
  const rawProcessed = await page.data.getText("processed");
  const processed = rawProcessed.trim();
  const description = page.data.description?.trim() ?? "";
  const sections = [`# ${page.data.title} (${page.url})`];

  if (description.length > 0) {
    sections.push(`> ${description}`);
  }

  if (processed.length > 0) {
    sections.push(processed);
  }

  return `${sections.join("\n\n")}\n`;
};

export const createLlmsMdxGetHandler =
  (resolvePage: (slug: string[]) => LlmPage | undefined) =>
  async (
    _request: Request,
    { params }: LlmsMdxRouteProps
  ): Promise<Response> => {
    const { slug } = await params;
    const normalizedSlug = normalizeLlmsSlug(slug);
    const page = resolvePage(normalizedSlug);

    if (!page) {
      return new Response("Not Found", { status: 404 });
    }

    const markdown = await formatLlmPageMarkdown(page);

    return new Response(markdown, {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
      },
    });
  };

export const getLlmsStaticParams = (
  params: readonly { slug?: string[] }[]
): { slug: string[] }[] => {
  const results: { slug: string[] }[] = [];

  for (const entry of params) {
    const segments = entry.slug;

    if (!segments || segments.length === 0) {
      continue;
    }

    const prefix = segments.slice(0, -1);
    const last = segments.at(-1);

    if (last === undefined) {
      continue;
    }

    results.push(
      { slug: [...prefix, `${last}.md`] },
      { slug: [...prefix, `${last}.txt`] }
    );
  }

  return results;
};

export interface ViewOptionLink {
  href: string;
  id: "markdown" | "github" | "chatgpt" | "claude";
  label: string;
}

export interface BuildViewOptionsLinksInput {
  githubUrl: string;
  markdownUrl: string;
  siteUrl: string;
}

export const getDocsMarkdownUrl = (pageUrl: string): string =>
  `${pageUrl.replace(/\/$/u, "")}.md`;

export const getDocsGitHubUrl = (relativeFilePath: string): string =>
  `${DOCS_GITHUB_BASE_URL}/${relativeFilePath.replace(/^\/+/u, "")}`;

export const buildViewOptionsLinks = ({
  githubUrl,
  markdownUrl,
  siteUrl,
}: BuildViewOptionsLinksInput): ViewOptionLink[] => {
  const absoluteMarkdownUrl = new URL(markdownUrl, siteUrl).toString();

  const prompt = encodeURIComponent(
    `Read ${absoluteMarkdownUrl}, I want to ask questions about it.`
  );

  return [
    {
      href: markdownUrl,
      id: "markdown",
      label: "View as Markdown",
    },
    {
      href: githubUrl,
      id: "github",
      label: "Open in GitHub",
    },
    {
      href: `https://chatgpt.com/?hints=search&q=${prompt}`,
      id: "chatgpt",
      label: "Open in ChatGPT",
    },
    {
      href: `https://claude.ai/new?q=${prompt}`,
      id: "claude",
      label: "Open in Claude",
    },
  ];
};
