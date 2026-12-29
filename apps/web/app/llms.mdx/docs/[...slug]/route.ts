import { createLlmsMdxGetHandler, getLlmsStaticParams } from "@/lib/llms";
import { source } from "@/lib/source";

export const revalidate = false;

export const generateStaticParams = () =>
  getLlmsStaticParams(source.generateParams());

export const GET = createLlmsMdxGetHandler((slug) => source.getPage(slug));
