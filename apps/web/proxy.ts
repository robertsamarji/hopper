import { isMarkdownPreferred } from "fumadocs-core/negotiation";
import { NextResponse } from "next/server";
import type { NextRequest, ProxyConfig } from "next/server";

import { MARKDOWN_OR_TEXT_SUFFIX } from "@/lib/llms";

const DOCS_PREFIX = "/docs/";
const MARKDOWN_MEDIA_TYPES = ["text/markdown", "text/x-markdown"];

export const config: ProxyConfig = {
  matcher: ["/docs/:path+"],
};

export const proxy = (request: NextRequest): NextResponse => {
  const { pathname } = request.nextUrl;

  if (!pathname.startsWith(DOCS_PREFIX)) {
    return NextResponse.next();
  }

  const trimmedPath = pathname.replace(/\/+$/u, "");

  if (trimmedPath === "/docs" || MARKDOWN_OR_TEXT_SUFFIX.test(trimmedPath)) {
    return NextResponse.next();
  }

  if (
    !isMarkdownPreferred(request, {
      markdownMediaTypes: MARKDOWN_MEDIA_TYPES,
    })
  ) {
    return NextResponse.next();
  }

  const targetUrl = new URL(
    `/llms.mdx${trimmedPath}.md`,
    request.nextUrl.origin
  );

  const response = NextResponse.rewrite(targetUrl);

  response.headers.set("Vary", "Accept");

  return response;
};
