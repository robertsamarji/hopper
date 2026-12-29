import {
  DocsBody,
  DocsDescription,
  DocsPage,
  DocsTitle,
} from "fumadocs-ui/layouts/docs/page";
import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { OG_IMAGE_CONTENT_TYPE, OG_IMAGE_SIZE } from "@/lib/og-card";
import { getDocsOgImagePath } from "@/lib/seo";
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

  return (
    <DocsPage full={page.data.full} toc={toc}>
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription>{page.data.description}</DocsDescription>
      <DocsBody>
        <MdxContent components={getMDXComponents()} />
      </DocsBody>
    </DocsPage>
  );
};

export default DocsSlugPage;
