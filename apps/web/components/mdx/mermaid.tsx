import { createHash } from "node:crypto";

import { render } from "pele";

export interface MermaidProps {
  chart: string;
}

export const Mermaid = ({ chart }: MermaidProps) => {
  const idPrefix = `pele-${createHash("sha256").update(chart).digest("hex").slice(0, 8)}`;

  const { svg } = render(chart, {
    idPrefix,
    responsive: true,
  });

  return (
    <div
      className="border-border bg-card my-6 flex justify-center overflow-x-auto rounded-lg border p-4 [&_svg]:h-auto [&_svg]:max-w-full"
      // oxlint-disable-next-line react/no-danger -- pele renders trusted build-time Mermaid source to static SVG in an RSC
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
};
