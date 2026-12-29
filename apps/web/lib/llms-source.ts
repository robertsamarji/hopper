import { llms } from "fumadocs-core/source/llms";

import { formatLlmPageMarkdown } from "@/lib/llms";
import { source } from "@/lib/source";

export const llmsSource = llms(source, {
  renderPage: formatLlmPageMarkdown,
});
