import { createOgImageResponse } from "@/lib/og-card";
import { getDocsOgBadge } from "@/lib/seo";
import { source } from "@/lib/source";

export const revalidate = false;
export const dynamicParams = false;

interface DocsOgRouteProps {
  params: Promise<{
    slug: string[];
  }>;
}

export const generateStaticParams = () => source.generateParams();

export const GET = async (_request: Request, { params }: DocsOgRouteProps) => {
  const { slug } = await params;
  const page = source.getPage(slug);

  if (!page) {
    return new Response("Not Found", { status: 404 });
  }

  return await createOgImageResponse({
    badge: getDocsOgBadge(slug),
    description: page.data.description,
    footerLabel: page.url,
    title: page.data.title,
  });
};
