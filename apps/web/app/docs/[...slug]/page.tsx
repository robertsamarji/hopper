import {
  DocsBody,
  DocsDescription,
  DocsPage,
  DocsTitle,
} from "fumadocs-ui/layouts/docs/page";
import type { Metadata } from "next";
import { notFound } from "next/navigation";

import {
  MarkdownCopyButton,
  ViewOptionsPopover,
} from "@/components/docs/page-actions";
import { getDocsGitHubUrl, getDocsMarkdownUrl } from "@/lib/llms";
import { OG_IMAGE_CONTENT_TYPE, OG_IMAGE_SIZE } from "@/lib/og-card";
import { getDocsOgImagePath } from "@/lib/seo";
import { getSiteUrl } from "@/lib/site-url";
import { source } from "@/lib/source";
import { getMDXComponents } from "@/mdx-components";

interface DocsSlugPageProps {
  params: Promise<{
    slug: string[];
  }>;
}

export const generateStaticParams = () => source.generateParams();

export const generateMetadata = async ({
  params,
}: DocsSlugPageProps): Promise<Metadata> => {
  const { slug } = await params;
  const page = source.getPage(slug);

  if (!page) {
    notFound();
  }

  const ogImagePath = getDocsOgImagePath(slug);

  return {
    description: page.data.description,
    openGraph: {
      description: page.data.description,
      images: [
        {
          alt: page.data.title,
          height: OG_IMAGE_SIZE.height,
          type: OG_IMAGE_CONTENT_TYPE,
          url: ogImagePath,
          width: OG_IMAGE_SIZE.width,
        },
      ],
      title: page.data.title,
      type: "article",
      url: page.url,
    },
    title: page.data.title,
    twitter: {
      card: "summary_large_image",
      description: page.data.description,
      images: [ogImagePath],
      title: page.data.title,
    },
  };
};

const DocsSlugPage = async ({ params }: DocsSlugPageProps) => {
  const { slug } = await params;
  const page = source.getPage(slug);

  if (!page) {
    notFound();
  }

  const { body: MdxContent, toc } = await page.data.load();
  const markdownUrl = getDocsMarkdownUrl(page.url);
  const githubUrl = getDocsGitHubUrl(page.path);
  const siteUrl = getSiteUrl();

  return (
    <DocsPage full={page.data.full} toc={toc}>
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription>{page.data.description}</DocsDescription>
      <div className="flex flex-row items-center gap-2 border-b pb-6">
        <MarkdownCopyButton markdownUrl={markdownUrl} />
        <ViewOptionsPopover
          githubUrl={githubUrl}
          markdownUrl={markdownUrl}
          siteUrl={siteUrl}
        />
      </div>
      <DocsBody>
        <MdxContent components={getMDXComponents()} />
      </DocsBody>
    </DocsPage>
  );
};

export default DocsSlugPage;
