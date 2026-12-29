# Fumadocs Authoring Features and `perfect-docs` Verification Tooling

> **Research ticket:** [#219](https://github.com/robertsamarji/hopper/issues/219) (Map [#216](https://github.com/robertsamarji/hopper/issues/216), blocks [#217](https://github.com/robertsamarji/hopper/issues/217))
> **Versions audited:** `fumadocs-core@17.0.7`, `fumadocs-ui@17.0.7`, `fumadocs-mdx@16.1.7`, `fumadocs-typescript@6.0.2`, `@fumadocs/json-schema@0.3.14`, `fumadocs-openapi@13.0.3`, `zbsearch@^4.0.4`, `pele@1.13.0`, `next-validate-link@1.6.8`, Next.js 16 (`vercel/next.js`), Hopper repo (`bun@1.5.0`, `typescript@^7.1.2`, `zod@^4.6.7`).
> **Primary sources:** Official Fumadocs docs and source code ([`fuma-nama/fumadocs@dev`](https://github.com/fuma-nama/fumadocs)), [`fuma-nama/next-validate-link@main`](https://github.com/fuma-nama/next-validate-link), [`obsidianmd/pele`](https://github.com/obsidianmd/pele), [`vercel/next.js`](https://github.com/vercel/next.js), [Vercel Docs](https://vercel.com/docs), and Hopper repository files (`schemas/hopper.v1.schema.json`, `packages/core/src/hopper-config-schema.ts`, `packages/core/src/index.ts`, `.agents/skills/perfect-docs/`).

---

## Executive Summary

1. **Search on Vercel (Q1):** In Fumadocs v17 (`fumadocs-core@17.0.7`), the built-in search engine switched from `@orama/orama` to **`zbsearch` (`^4.0.4`)** (still documented under `/docs/search/orama` and `/docs/headless/search/orama`). Both dynamic `/api/search` (`export const { GET } = createFromSource(source)`) and statically cached `/api/search` (`export const revalidate = false; export const { staticGET: GET } = createFromSource(source)` + `useStaticSearch()`) are zero-config on Vercel with no external accounts or sync jobs. **Recommendation:** Start with **statically cached ZBSearch (`staticGET` + `revalidate = false`)** — Vercel serves the prerendered index JSON from its CDN with zero serverless invocations and instant client-side keystroke search; switch to dynamic `GET` only if the index grows past a few hundred KB or if server-only stemming is preferred without shipping stemmer code to the browser.
2. **Mermaid Diagrams (Q2):** Fumadocs ships **`remarkMdxMermaid`** (`fumadocs-core/mdx-plugins`) to transform fenced ```` ```mermaid ```` blocks into `<Mermaid chart="..." />` while preserving the original fenced Markdown in LLM output (`getText('processed')`). Fumadocs' own docs site uses **[Pele](https://github.com/obsidianmd/pele)** (`pele@1.13.0`, MIT) inside a **Next.js 16 React Server Component** rather than the heavy client-side `mermaid` bundle. **Recommendation:** Use **`remarkMdxMermaid` + `pele` in a Server Component** with CSS variables (`--pele-*` mapped to `--color-fd-*`). This delivers zero client JS bundle overhead, zero hydration flash, instant CSS-driven light/dark switching, full Mermaid 12.1 diagram coverage, and clean LLM Markdown preservation.
3. **JSON Schema / Config Reference vs. `perfect-docs` (Q3):** Neither `fumadocs-typescript` (`<AutoTypeTable>`) nor `@fumadocs/json-schema` fits `perfect-docs`'s Reference rules. `<AutoTypeTable>` generates tables from TSDoc comments (explicitly barred by `perfect-docs`), collapses discriminated unions (`checker.getPropertiesOfType()` only sees shared keys, dropping variant-specific fields in `Pipeline`, `OnSuccessHandler`, `OnFailHandler`, `IncludeLabelsFilter`, etc.), and loses Zod `.describe()` and JSON Schema constraints (`pattern`, `minItems`, `minimum`). `@fumadocs/json-schema@0.3.14` is a headless, pre-1.0 toolkit whose client-side union tabs hide nested fields behind `?path=...` query state instead of static heading anchors. **Recommendation:** Author **handwritten MDX Reference entries** (optionally using `<TypeTable>` from `fumadocs-ui` for concise field summaries while keeping every config key, union variant, CLI command, and flag as a real Markdown heading anchor), enforced by a **bidirectional Bun CI coverage check** directly against `schemas/hopper.v1.schema.json` and `@hopper/cli` / `@hopper/core` command definitions.
4. **LLM-Friendly Docs (Q4):** Fumadocs v17 provides first-party LLM support via `npx @fumadocs/cli feature llms` and `llms(source)` (`fumadocs-core/source`), serving `/llms.txt`, `/llms-full.txt`, and per-page `/docs/<slug>.md` routes backed by `remarkLLMs` (enabled by default in `fumadocs-mdx` via `getText('processed')`). It also ships `<MarkdownCopyButton>` and `<ViewOptionsPopover>` in `fumadocs-ui/layouts/docs/page`, plus `fumadocs-core/negotiation` (`isMarkdownPreferred`, `rewritePath`) for `Accept: text/markdown` content negotiation in Next.js 16 `proxy.ts`. **Recommendation:** Enable `/llms.txt`, `/llms-full.txt`, per-page `.md` routes (via `next.config.ts` rewrites to `/llms.mdx/[...path]`), and `<MarkdownCopyButton>` + `<ViewOptionsPopover>`. If enabling `Accept: text/markdown` in `proxy.ts`, explicitly configure `Vary: Accept` on HTML doc responses via `next.config.ts` `headers()` because Next.js drops `Vary` on page HTML responses.
5. **Automated `perfect-docs` Verification & Redirects (Q5):** Use **`next-validate-link@1.6.8`** with the **`fumadocs-mdx/bun`** loader (`createMdxPlugin()`) for internal link + heading anchor validation, plus focused Bun CI scripts for the remaining `perfect-docs` checks:
   - **Examples:** Extract fenced JSON/CLI blocks with `remark`/`remark-mdx` and validate JSON configs against `HopperConfigSchema` (plus sub-schemas and preflight semantics) and CLI invocations against Bunli command definitions; use Fumadocs' built-in `<include>./path#region</include>` for file-backed examples.
   - **Coverage & Cross-links:** Bidirectional diff of `schemas/hopper.v1.schema.json` + CLI commands/flags against Reference headings, plus mdast verification of inline-code links in Learn/Guides and Learn links in Reference entries.
   - **URL list & Redirects:** Commit a generated URL + anchor manifest; manage page redirects in `next.config.ts` `async redirects()` (`permanent: true` → HTTP `308`, compiled to Vercel's edge routing table, up to 1,024 config routes; **requires standard Vercel Next.js deployment, not `output: 'export'`**) and preserve renamed anchors with explicit heading anchor aliases fed into `next-validate-link`'s `hashes`.

---

## 1. Search on Vercel

### 1.1 Major Fumadocs v17 Finding: ZBSearch Replaced Orama as the Built-In Engine

In `fumadocs-core@17.0.7`, the built-in self-hosted search engine is **[ZBSearch](https://www.zbsearch.dev)** (`"zbsearch": "^4.0.4"` in [`packages/core/package.json`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/core/package.json)), not `@orama/orama`. `@orama/core` and `@oramacloud/client` remain only as optional peer dependencies for hosted Orama Cloud integrations.

- The docs URLs still retain the legacy `/orama` path ([`fumadocs.dev/docs/search/orama`](https://fumadocs.dev/docs/search/orama), [`fumadocs.dev/docs/headless/search/orama`](https://fumadocs.dev/docs/headless/search/orama)), and the static client module path is still `fumadocs-core/search/client/orama-static`, but the implementation imports `{ create, load, save }` from `zbsearch` ([`packages/core/src/search/zbsearch/create-server.ts`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/core/src/search/zbsearch/create-server.ts), [`packages/core/src/search/client/orama-static.ts`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/core/src/search/client/orama-static.ts)).
- In v17, the `initOrama` option was renamed to `initDB` ([`fumadocs.dev/docs/upgrade/v17`](https://fumadocs.dev/docs/upgrade/v17)).
- Indexing is powered automatically by Fumadocs MDX's `remarkStructure` plugin, which extracts `structuredData` (headings + paragraph sections) per page at compile time. Default tokenization uses `multilingual` Unicode word segmentation (no extra language setup); optional English stemming can be enabled via `@zbsearch/stemmers/english` ([`headless/search/orama.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/headless/search/orama.mdx)).

### 1.2 Comparison: Built-In Dynamic `/api/search` vs. Static Search vs. Alternatives on Vercel

| Mode / Engine | Server Setup | Client Setup | Build / Runtime Behavior on Vercel | Pros | Caveats / Limits |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Built-in ZBSearch — Static (`staticGET`)** | `export const revalidate = false;`<br>`export const { staticGET: GET } = createFromSource(source);` | `useStaticSearch()` (or static search dialog in `RootProvider`) | `next build` serializes the ZBSearch DB (`save(await doc)`) into a static JSON response at `/api/search`. Served from Vercel's CDN edge; **0 serverless invocations**. Browser fetches once and searches locally. | Zero external services; zero cold-start latency; instant keystroke search; works on both standard Vercel Next.js and `output: 'export'`. | Browser downloads full serialized index JSON + `zbsearch` runtime on first search. Official docs warn this becomes expensive on very large docs sites. Custom stemmers must also be passed via `initDB` on the client. |
| **Built-in ZBSearch — Dynamic (`GET`)** | `export const { GET } = createFromSource(source);` | Default `useFetchSearch()` (zero client config in `fumadocs-ui`) | Runs in a **Node.js Serverless Function** on Vercel (Fumadocs explicitly does **not** support Next.js Edge runtime — [`deploying/index.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/(framework)/%5Bframework%5D/deploying/index.mdx)). Lazily builds in-memory DB on cold start; serves `GET /api/search?query=...`. | Zero external services; zero client index download; server-side stemmers (`@zbsearch/stemmers/english`) stay off client bundle. | Incurs serverless invocation + network RTT per query; cold start rebuilds in-memory index; incompatible with `output: 'export'`. |
| **FlexSearch** (`fumadocs-core/search/flexsearch`) | `createFlexsearchAPI` (`GET` or `staticGET`) | `useFetchSearch()` or `useFlexsearchStatic()` | Same dynamic vs. static split as ZBSearch; requires optional peer dep `flexsearch` ([`search/flexsearch.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/(framework)/%5Bframework%5D/search/flexsearch.mdx)). | Minimal engine footprint; supports tag filtering. | Extra peer dependency; less default integration than ZBSearch (`createFromSource`). |
| **Cloud / Hosted** (Orama Cloud, Algolia, Meilisearch, Mixedbread, Typesense, Trieve) | Prerendered static index + post-build sync script (or server API route for Mixedbread) | Provider hook (`useAlgoliaSearch()`, `useFetchSearch()`, etc.) | External SaaS hosts the index; CI pushes updated records after build ([`search/index.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/(framework)/%5Bframework%5D/search/index.mdx)). | Scales to thousands of pages; Mixedbread adds semantic/vector search. | External account, API keys, secrets management, and post-build sync pipeline required. |

### 1.3 Recommendation for Hopper

Use **built-in ZBSearch (`createFromSource(source)`)** with **static mode (`export const revalidate = false; export const { staticGET: GET } = createFromSource(source)`)** and tag filtering (`buildIndex` tagging `learn`, `guides`, `reference`) if section-scoped search is desired.

- For Hopper's docs size (tens of pages across Quick Starts, Learn, Guides, Reference), the gzipped serialized index is small, downloads lazily only when a user opens search, eliminates serverless cold starts and function invocations on Vercel, and requires zero external credentials.
- Because `staticGET` and `GET` come from the exact same `createFromSource(source)` endpoint implementation ([`packages/core/src/search/server/endpoint.ts`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/core/src/search/server/endpoint.ts)), switching between static and dynamic search later is a 3-line change.

---

## 2. Mermaid Diagrams

### 2.1 Official Fumadocs Support

Fumadocs does **not** bundle a default `<Mermaid />` React component, but it ships a first-party build-time remark plugin, **`remarkMdxMermaid`**, in `fumadocs-core/mdx-plugins` ([`packages/core/src/mdx-plugins/remark-mdx-mermaid.ts`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/core/src/mdx-plugins/remark-mdx-mermaid.ts)):

- Transforms fenced ```` ```mermaid ```` code blocks at MDX compile time into `<Mermaid chart="..." />` JSX elements.
- Calls `replaceSource(file, node, (s) => s.stringify(node))`, which guarantees that **`getText('processed')` for `/llms.txt` / `.md` endpoints preserves the original fenced ```` ```mermaid ```` block** instead of emitting raw `<Mermaid chart="..." />` JSX!

In [`fumadocs.dev/docs/markdown/mermaid`](https://fumadocs.dev/docs/markdown/mermaid) ([`markdown/mermaid.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/(framework)/%5Bframework%5D/markdown/mermaid.mdx)), Fumadocs documents **three** `<Mermaid />` renderer implementations:

| Renderer | Execution Model | Diagram Coverage | Light / Dark Theming | Client Bundle Impact | Next.js 16 / React 19 Compatibility |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **[Pele](https://github.com/obsidianmd/pele)** (`pele@1.13.0`, MIT — **used by Fumadocs' own docs site**) | **Synchronous Server Component** (`render(chart)` at build/SSR time) | **Every diagram type built into Mermaid 12.1.0** ([`obsidianmd/pele/README.md`](https://github.com/obsidianmd/pele/blob/main/README.md)) | **Pure CSS variables** (`--pele-bg`, `--pele-fg`, `--pele-muted`, `--pele-line`, `--pele-surface`, `--pele-border`, `--pele-accent` mapped to `--color-fd-*` in `global.css`). Switches instantly without JS re-render ([`apps/docs/app/global.css`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/app/global.css)). | **0 KB client JS** (rendered to inline SVG on the server). | Native Next.js 16 RSC; no `'use client'`, no hydration mismatch, no DOM dependency. Fumadocs' own [`apps/docs/components/mdx/mermaid.tsx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/components/mdx/mermaid.tsx) even renders responsive wide + narrow (`maxWidth: 320`) SVGs toggled via Tailwind `@container` queries and falls back to `<CodeBlock>` on syntax errors. |
| **[Beautiful Mermaid](https://github.com/lukilabs/beautiful-mermaid)** (`beautiful-mermaid`) | **Synchronous Server Component** (`renderMermaidSVG(chart, ...)`) | **6 diagram types only**: flowchart, sequence, class, state, ER, XY chart | CSS variables (`bg: 'var(--color-fd-background)'`, `fg: 'var(--color-fd-foreground)'`). | **0 KB client JS** | Native Next.js 16 RSC. Narrower diagram coverage than Pele. |
| **Official `mermaid`** (`mermaid` npm package) | **`'use client'` browser component** (`import('mermaid')` + `mermaid.render()`) | Full Mermaid.js (including interactive click handlers via `bindFunctions`) | Watches `document.documentElement` `class` attribute via `MutationObserver` + `useSyncExternalStore`, re-initializes and re-renders SVG on theme toggle. | **Heavy** (multi-hundred KB dynamically loaded chunk with d3/dagre/layout engines); blank/layout shift until hydrated on client. | Compatible with Next.js 16 + React 19 (official Fumadocs snippet uses React 19 `use()` + `useSyncExternalStore` to prevent SSR hydration mismatches). Note: official snippet sets `securityLevel: 'loose'`. |

### 2.2 Recommendation for Hopper

Use **`remarkMdxMermaid` + `pele`** in a Next.js 16 Server Component (following Fumadocs' own [`apps/docs/components/mdx/mermaid.tsx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/components/mdx/mermaid.tsx) and CSS token mapping in [`apps/docs/app/global.css`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/app/global.css)):

- Zero client JS overhead, zero hydration flash, instant dark/light mode transitions, full Mermaid 12.1 diagram coverage (flowcharts, state diagrams, sequence diagrams for Hopper's pipeline execution lifecycle and `onSuccess`/`onFail` routing), responsive narrow/wide SVG layout, and automatic raw ```` ```mermaid ```` preservation in LLM Markdown output.
- **Bonus for CI:** Because `pele.render()` runs synchronously in pure JS with zero DOM, our docs verification script can also call `pele.render(block)` on every ```` ```mermaid ```` block in CI to fail builds on broken diagram syntax rather than silently falling back to a raw `<CodeBlock>`.

---

## 3. JSON Schema / Config Reference Rendering vs. `perfect-docs`

### 3.1 Hopper's Actual Public Reference Surface

Before evaluating rendering tools, note what Hopper actually exposes to users:

- **`packages/core/src/index.ts`** explicitly states it is *"CLI-production surface only"* (internal to `@hopper/cli`, enforced by `core-surface-contract.test.ts`), not a public npm library API.
- Hopper's real user-facing Reference surface consists of:
  1. **`hopper.json` configuration schema** — defined in Zod v4 (`packages/core/src/hopper-config-schema.ts`) and serialized to JSON Schema Draft 2020-12 in `schemas/hopper.v1.schema.json` (1,874 lines, heavily reliant on `z.discriminatedUnion` / JSON Schema `oneOf` with `const` discriminators, `z.strictObject` / `additionalProperties: false`, regex `pattern`s, integer `minimum: 1`, `minItems: 1`, and `.describe()` prose).
  2. **The `hopper` CLI** — commands, subcommands, flags, exit codes, and environment variables (`packages/cli/src/index.ts`, `packages/cli/src/commands/runs.tsx`, `packages/core/src/commands/*.ts`).

### 3.2 Audit of First-Party Fumadocs Rendering Utilities

| Utility / Approach | Primary Source & Version | How It Works | Fit for `schemas/hopper.v1.schema.json` / Zod v4 | Alignment with `perfect-docs` (`reference.md`, `links.md`) |
| :--- | :--- | :--- | :--- | :--- |
| **`fumadocs-typescript`** (`<AutoTypeTable>` / `remarkAutoTypeTable`) | [`fumadocs-typescript@6.0.2`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/typescript/package.json), [`src/lib/base.ts`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/typescript/src/lib/base.ts), [`auto-type-table.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/ui/components/auto-type-table.mdx) | Uses TypeScript 7's Compiler API (`typescript/sync` — depends on `typescript@^7.1.2`, matching Hopper) to call `checker.getPropertiesOfType(type)` and read TSDoc comments (`@default`, `@internal`, `@remarks`, `@fumadocsType`, `@fumadocsHref`). | **Poor for `HopperConfig`:** (1) **Object-only:** `getPropertiesOfType()` on discriminated unions (`Pipeline`, `IsolatedStep`, `OnSuccessHandler`, `OnFailHandler`, `IncludeLabelsFilter`, `PromptSource`, `PromptAddToContext`, `CommandAddToContext`) only returns properties shared across *all* union branches (e.g. only `mode` or `action`), dropping variant-specific fields unless every variant is split and rendered manually. (2) **Erases runtime validation & prose:** `z.infer<typeof HopperConfigSchema>` strips Zod `.describe()`, regex `pattern`, `minItems`, `minimum`, and `strictObject`. (3) **Cache caveat:** `createFileSystemGeneratorCache` only hashes the target file's own content, missing edits in imported files. (4) RSC version requires build-time rendering (cannot read FS on serverless runtime). | **Violates `perfect-docs`:** `reference.md` explicitly states Reference *"is written by hand, as native pages of the docs site... It is never generated from doc comments."* Also does not produce standard Markdown headings per entry for TOC, `next-validate-link`, URL-list snapshots, or Reference-to-Learn cross-link checks. |
| **`@fumadocs/json-schema`** (`generateSchemaUI` + `SchemaUIProvider`) | [`@fumadocs/json-schema@0.3.14`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/json-schema/package.json), [`src/react.ts`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/json-schema/src/react.ts), [`src/react/client.tsx`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/json-schema/src/react/client.tsx) | First-party headless JSON Schema toolkit (`dereference`, `mergeAllOf`, `stringify`, `sample`, plus React data/state helpers) used internally by `fumadocs-openapi`. | **Technically handles `hopper.v1.schema.json` well** (`oneOf` unions, `const`, `enum`, `pattern`, `minimum`, `minItems`, `description`, `additionalProperties`), **but** is headless (no styled MDX component outside `fumadocs-openapi`), pre-1.0 (`0.3.14`), and undocumented as a standalone public Fumadocs feature. | **Poor fit for `perfect-docs`:** Its interactive union switcher stores nested paths in query params (`?path=...&s-highlight=...`) rather than static heading anchors (`#onfail-jump`), breaking `next-validate-link` anchor checks, URL-list diffing, handwritten Learn cross-links, and clean LLM Markdown export (custom JSX stays raw unless `asMarkdown()` is authored). |
| **`fumadocs-openapi`** | [`fumadocs-openapi@13.0.3`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/openapi/package.json) | Generates HTTP endpoint pages and interactive request playgrounds from OpenAPI 3.x documents. | **Wrong abstraction:** Hopper has a local JSON config file (`hopper.json`), not an HTTP REST API. Wrapping `hopper.v1.schema.json` in a synthetic OpenAPI spec would fight the tool. | **Poor fit:** Auto-generated pages conflict with handwritten `perfect-docs` Reference entries. |
| **Handwritten MDX** (+ optional `<TypeTable>` from `fumadocs-ui/components/type-table`) | [`type-table.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/ui/components/type-table.mdx) | Native MDX pages with real Markdown headings (`##` / `###`) and explicit `[#anchor-id]` IDs for every config key, union variant, CLI command, and flag. Optional `<TypeTable>` for compact property summaries. | **Full fidelity:** Documents exact discriminated union semantics, cross-field rules (e.g. `defaultPipeline` must exist in `pipelines`, `jump.target` must name an existing step, `addToContext` absent on `shared` prompt steps), and checked JSON examples. | **100% aligned with `perfect-docs`:** Satisfies handwritten Reference entries, explicit heading anchors, Reference-to-Learn links on every entry, static link/anchor verification, LLM Markdown readability, and bidirectional CI Coverage checks against `schemas/hopper.v1.schema.json` + CLI definitions. |

### 3.3 Recommendation for Hopper

Write **Reference pages by hand in MDX**, using standard Markdown headings (with explicit `[#slug]` IDs where helpful) for every `hopper.json` field/variant and every `hopper` CLI command/flag/env var, and enforce drift-freedom with a **bidirectional Coverage Check in CI** (Section 5.3) instead of auto-generating Reference prose from TSDoc or JSON Schema.

- If `<TypeTable>` (`fumadocs-ui/components/type-table`) is used for visual polish inside an entry, keep the canonical entry title as a real Markdown heading above it and implement/verify its LLM Markdown output (or prefer standard GFM tables inside Reference entries so `getText('processed')` stays 100% pure Markdown with zero JSX).
- Never use `<AutoTypeTable>` for `HopperConfig` or CLI reference entries.

---

## 4. LLM-Friendly Docs

Fumadocs v17 treats AI/LLM consumption as a first-class feature ([`fumadocs.dev/docs/integrations/llms`](https://fumadocs.dev/docs/integrations/llms), [`apps/docs/content/docs/(framework)/[framework]/integrations/llms.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/(framework)/%5Bframework%5D/integrations/llms.mdx), [`packages/cli/src/features/llms.ts`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/cli/src/features/llms.ts)).

### 4.1 Built-In Endpoints & Scaffolding

Running `npx @fumadocs/cli feature llms` (or wiring manually) configures `docsLlms = llms(source, { renderPage, filter, section })` from `fumadocs-core/source` and serves three standard surfaces:

1. **`/llms.txt`** — Structured Markdown sitemap/index listing titles, descriptions, and links to each page's `.md` endpoint. Supports `section(folder)` to expose per-section `llms-full.txt` files (e.g. `/docs/reference/llms-full.txt`) or collapsed sub-indexes.
2. **`/llms-full.txt`** — Single concatenated Markdown document containing every included page.
3. **Per-page Markdown routes** (e.g. `/docs/learn/pipelines.md`, `/index.md`) — Rendered via `await page.data.getText('processed')`.

### 4.2 How `remarkLLMs` Processes MDX into Clean Markdown

- `remarkLLMs` ([`headless/mdx/remark-llms.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/headless/mdx/remark-llms.mdx)) is **enabled by default** in `fumadocs-mdx` (configurable via `docs.postprocess.includeProcessedMarkdown` in `source.config.ts`).
- It strips ESM `import`/`export` statements, appends explicit heading IDs (`## Heading [#heading]`), expands `<include>` tags, resolves relative images to bundler URLs, and keeps fenced ```` ```mermaid ```` blocks intact when `remarkMdxMermaid` is enabled.
- **Custom JSX caveat:** MDX components stay as raw JSX in processed Markdown *unless* they define a Markdown form via `asMarkdown()` (`fumadocs-core/utils/markdown`) and are passed in `source.getPage(slugs, { props: { components } })`, or handled with `filterElement`. Keeping Hopper's docs prose close to standard Markdown (headings, GFM tables, fenced code blocks) makes LLM output automatically clean.

### 4.3 Next.js 16 Route Wiring & Vercel Caveats

From [`packages/cli/src/features/llms.ts`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/cli/src/features/llms.ts), the Next.js setup creates:

- Static route handlers (`export const revalidate = false`, `export const dynamicParams = false`, `generateStaticParams()`) at:
  - `app/llms.txt/route.ts`
  - `app/llms-full.txt/route.ts`
  - `app/llms.mdx/[...path]/route.ts`
- `rewrites()` in `next.config.ts` mapping `/docs/:path*.md` → `/llms.mdx/docs/:path*.md` and `/docs/:path*.txt` → `/llms.mdx/docs/:path*.txt` (so `.md` URLs do not collide with `app/docs/[[...slug]]/page.tsx`).
  - *Note:* Under `output: 'export'`, Next.js rewrites do not run, so Markdown files are only reachable under `/llms.mdx/docs/...md`. Deploying as a standard Vercel Next.js app preserves clean `/docs/...md` URLs.

### 4.4 `Accept: text/markdown` Content Negotiation in Next.js 16 `proxy.ts`

Fumadocs ships `isMarkdownPreferred` and `rewritePath` in `fumadocs-core/negotiation` ([`headless/utils/negotiation.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/headless/utils/negotiation.mdx)) for Next.js 16's **`proxy.ts`** convention (which replaces `middleware.ts` in Next.js 16 — [`vercel/next.js` `proxy.mdx`](https://github.com/vercel/next.js/blob/canary/docs/01-app/03-api-reference/03-file-conventions/proxy.mdx)):

```ts
// proxy.ts
import { NextRequest, NextResponse } from 'next/server';
import { isMarkdownPreferred, rewritePath } from 'fumadocs-core/negotiation';

const { rewrite: rewriteDocs } = rewritePath('/docs{/*path}', '/llms.mdx/docs{/*path}.md');

export default function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const result =
    isMarkdownPreferred(request) && !/\.(md|txt)$/.test(pathname) && rewriteDocs(pathname);

  if (result) {
    return NextResponse.rewrite(new URL(result, request.nextUrl), {
      headers: { Vary: 'Accept' },
    });
  }

  return NextResponse.next();
}
```

- **Critical Vercel CDN caveat** (explicitly documented in [`llms.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/(framework)/%5Bframework%5D/integrations/llms.mdx)): *"Next.js drops `Vary` from the HTML responses of pages. Set it at your CDN if a shared cache serves your docs."* If `proxy.ts` content negotiation is enabled on Vercel, add `Vary: Accept` via `headers()` in `next.config.ts` for `/docs/:path*` so shared edge caches do not mix HTML and Markdown responses.

### 4.5 Page-Level UI Actions & Optional MCP Server

- **Built-in UI actions (`fumadocs-ui/layouts/docs/page`):**
  - `<MarkdownCopyButton markdownUrl={`${page.url}.md`} />` — one-click copy of the page's processed Markdown.
  - `<ViewOptionsPopover markdownUrl={`${page.url}.md`} githubUrl={...} />` — menu with "Open in GitHub" and AI assistant links (ChatGPT, Claude, etc.).
- **Optional extras in Fumadocs v17:** `npx @fumadocs/cli feature mcp` scaffolds a hosted `/api/mcp` server (`fumadocs-core/mcp`, runs on Node.js serverless runtime on Vercel); `feature ai` adds an LLM chat drawer (requires an external model API key); `feature webmcp` is experimental (Chrome 149+ behind flag). For Hopper's initial launch, **`llms.txt` + `llms-full.txt` + per-page `.md` + `<MarkdownCopyButton>` + `<ViewOptionsPopover>`** cover 100% of static/zero-API-key LLM needs cleanly; MCP can be added later if desired.

---

## 5. Automated `perfect-docs` Verification Checks and Redirects

The `perfect-docs` skill (`.agents/skills/perfect-docs/SKILL.md`) mandates **five CI-enforced checks**. Below is how each maps onto first-party Fumadocs tooling, Bun scripts, and Next.js 16 on Vercel.

### 5.1 Check 1 — Links & Heading Anchors (`next-validate-link`)

Fumadocs' official companion validator is **[`next-validate-link@1.6.8`](https://github.com/fuma-nama/next-validate-link)** (same author as Fumadocs; documented at [`fumadocs.dev/docs/markdown/validate-links`](https://fumadocs.dev/docs/markdown/validate-links) and [`next-validate-link.vercel.app`](https://next-validate-link.vercel.app)).

- **Next.js 16 App Router support:** Verified in [`src/presets/next.ts`](https://github.com/fuma-nama/next-validate-link/blob/main/src/presets/next.ts) — scans `src/app/**/page.{js,jsx,tsx,md,mdx}` (or `app/**/page.*`) and populates dynamic segments via `populate['docs/[[...slug]]']`.
- **Bun-native execution via `fumadocs-mdx/bun`:** Fumadocs MDX provides a first-party Bun plugin ([`fumadocs.dev/docs/mdx/loader/bun`](https://fumadocs.dev/docs/mdx/loader/bun)) preloaded via `bunfig.toml` (`preload = ["./scripts/preload.ts"]` calling `await Bun.plugin(createMdxPlugin())`). This allows `bun ./scripts/check-docs-links.ts` to import `@/lib/source` directly in Bun without Node/tsx shims.
- **What it validates:**
  - Every Markdown link `[text](/docs/...)` and relative link (`checkRelativePaths: 'as-url'`).
  - Every `#fragment` anchor against the `hashes: string[]` supplied per page in `populate`.
  - Static string `href` props on custom MDX components via `markdown.components` (e.g. `{ Card: { attributes: ['href'] } }`).
- **Important caveats discovered in [`src/validate/markdown.ts`](https://github.com/fuma-nama/next-validate-link/blob/main/src/validate/markdown.ts):**
  1. **Dynamic JSX expressions are skipped:** Only literal string attributes (`typeof attr.value === 'string'`) are checked on MDX components.
  2. **`getText('raw')` does not expand `<include>`:** The official Fumadocs lint snippet passes `await page.data.getText('raw')`. If Hopper uses `<include>` to embed Markdown sections containing links, validate `getText('processed')` (or also validate the included `.mdx` fragments directly) so links inside included files are not missed.
  3. **Custom heading IDs & anchor aliases:** Fumadocs' `remarkHeading` natively supports `## Heading [#custom-id]` ([`headless/mdx/headings.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/headless/mdx/headings.mdx)), which flows automatically into `page.data.toc`. For `perfect-docs`'s **anchor aliases** (old anchors kept on a renamed heading), `next-validate-link` only checks strings present in `hashes` — so our lint script must extract both `toc` IDs **and** any alias IDs (e.g. from an `<AnchorAlias id="old-slug" />` component or custom `headingHook`) and pass the union into `hashes`.
  4. **Keep `checkExternal: false` in PR CI** to avoid flaky network failures; optionally run external link checks in a weekly scheduled workflow.

### 5.2 Check 2 — Examples Validation (`examples.md`)

`perfect-docs` (`examples.md`) requires every code block to be checked in CI against current source (either **checked in place** or **included from a real checked/tested file**), skipping *only* blocks explicitly marked as non-code (`output`, `pseudocode`, etc.).

1. **Included-from-file examples (first-party in Fumadocs MDX):**
   - Fumadocs MDX enables `remarkInclude` by default ([`fumadocs.dev/docs/mdx/include`](https://fumadocs.dev/docs/mdx/include)), supporting **`//#region <name>` / `//#endregion`** extraction via `<include>./examples/basic.ts#setup</include>` and full-file embedding via `<include lang="json" meta='title="hopper.json"'>./examples/starter.json</include>`.
   - Real fixture files in e.g. `apps/web/content/examples/` can be directly imported and validated in `bun test` / `bun check`!
2. **In-place fenced block extraction & validation (custom Bun CI script):**
   - Walk every `.mdx` page's mdast using `remark().use(remarkMdx).use(remarkGfm)` + `unist-util-visit` (already transitive dependencies of `fumadocs-core` / `next-validate-link`).
   - **Strict meta contract:** Classify every fenced `code` node explicitly:
     - **Full Hopper config** (`json` / `jsonc` with `hopper-config` or `title="hopper.json"`): parse JSON and validate with **`HopperConfigSchema.safeParse(...)`** from `packages/core/src/hopper-config-schema.ts` AND run semantic validation (e.g. `defaultPipeline` exists in `pipelines`, `jump.target` points to a real step name, step names are unique — reusing `packages/core/src/hopper-config.ts`). Validating against `HopperConfigSchema` guarantees alignment with both Zod v4 `.refine()` rules and `schemas/hopper.v1.schema.json` (which is itself CI-checked by `bun run schema:check`).
     - **Partial Hopper config snippet** (e.g. illustrating only `flow` or `onFail`): require an explicit meta tag like `schema="FlowFilter"` or `schema="OnFailHandler"` mapped to the exported Zod sub-schemas in `packages/core/src/hopper-config-schema.ts`, and validate with `subSchema.safeParse(...)`.
     - **CLI invocations** (`bash` / `sh` tagged `cli`, or every line beginning with `hopper `): tokenize command + subcommand + `--flag`/`-short` tokens and validate them against the live Bunli command registry constructed from `packages/cli` and `packages/core/src/commands/*` (verifying command name, subcommand name, and declared option names/types).
     - **Mermaid blocks** (`mermaid`): run `pele.render(node.value)` synchronously to guarantee valid diagram syntax.
     - **TypeScript snippets** (if any): compile in a temp dir via `bun check` / `tsc --noEmit` (or prefer `<include>` of checked `.ts` files).
     - **Explicitly non-code blocks** (terminal output, pseudo-code, directory trees, non-Hopper shell setup): must carry an explicit meta marker (e.g. `not-checked` or `output`) — **any unmarked fenced block fails CI**, preventing silent drift.
3. **Code Folds (`examples.md`) & Asides (`learn.md`):**
   - **Asides:** Fumadocs UI ships `<Accordions>` / `<Accordion>` (`fumadocs-ui/components/accordion`), which maps cleanly to `perfect-docs`'s collapsible Asides.
   - **Folds:** Fumadocs v17's Highlights highlighter (`@pierre/highlights` + `@shikijs/transformers`, [`headless/mdx/rehype-code.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/headless/mdx/rehype-code.mdx)) does not ship a built-in clickable line-fold UI out of the box. Two clean options satisfy `examples.md`: (a) show the focused region with `<include>./examples/foo.json#focus</include>` paired with a collapsible `<Accordion title="Full hopper.json">` containing `<include>./examples/foo.json</include>` (zero custom highlighter code, full file validated), or (b) add a small custom Shiki/Highlights transformer + CSS/JS toggle for `// [!code fold:N]` annotations.

### 5.3 Checks 3 & 4 — Coverage and Cross-Links (`reference.md`, `links.md`)

Because `perfect-docs`'s Coverage and Cross-Links rules are domain-specific to Hopper's public surface, they are best implemented as lightweight, deterministic Bun scripts (~100–150 lines each) reading the same Fumadocs `source` loaded via `fumadocs-mdx/bun`:

- **Coverage Check (bidirectional):**
  1. Walk `schemas/hopper.v1.schema.json` recursively to extract the canonical set of public config keys and discriminated-union variants (e.g. `version`, `defaultPipeline`, `flow.includeLabels`, `flow.includeLabels[mode=match-all]`, `pipelines.<name>.conversation=isolated`, `steps[type=command].onFail[action=jump]`, etc.).
  2. Introspect Hopper's Bunli CLI command definitions (`packages/cli/src/index.ts`, `packages/cli/src/commands/runs.tsx`, `packages/core/src/commands/*.ts`) to extract every command, subcommand, flag, and documented environment variable.
  3. Extract every Reference entry heading anchor from `source.getPages()` under `/docs/reference/...`.
  4. Fail CI if any schema key/variant or CLI command/flag lacks a Reference entry, **or** if any Reference entry anchor does not match a current schema key/variant or CLI command/flag.
- **Cross-Links Check:**
  1. Parse every Learn and Guides page into mdast; visit `inlineCode` nodes not enclosed in a `link` node. If the inline code text matches a registered public CLI command, flag, or config key (from the Coverage inventory), fail CI unless wrapped in a link to its Reference entry.
  2. Parse every Reference page into heading-delimited entry sections; verify each entry section contains at least one internal link targeting `/docs/learn/...`.

### 5.4 Check 5 — URL List & Redirect Configuration in Next.js 16 on Vercel (`links.md`)

#### Committed URL + Anchor Manifest

- A Bun script writes a deterministic sorted manifest (e.g. `apps/web/docs-urls.json`) listing every published docs page URL and every valid heading anchor (including anchor aliases) from `source.getPages()`.
- In CI, a check compares the newly generated manifest against the committed baseline (or against `origin/main`'s committed manifest on PRs):
  - Every removed page URL must appear as a `source` in `next.config.ts`'s `redirects()` list (and its `destination` must resolve in the current `scanned` URL set).
  - Every removed heading anchor on a surviving page must be present as an anchor alias on its target heading (and included in `next-validate-link`'s `hashes`).
  - Note: HTTP servers never receive URL `#fragments` (RFC 9110), so a server-side redirect **cannot** remap `#old-anchor` to `#new-anchor` on the same page; anchor aliases in HTML (`<span id="old-anchor" className="scroll-mt-24" aria-hidden="true" />` or a custom remark `headingHook`) are required. When an entire *page* moves via HTTP 308 and the `destination` has no fragment, browsers preserve the caller's `#fragment` onto the destination URL automatically.

#### Next.js 16 Redirects on Vercel

Verified against [`vercel/next.js` `redirects.mdx`](https://github.com/vercel/next.js/blob/canary/docs/01-app/03-api-reference/05-config/01-next-config-js/redirects.mdx) and [Vercel Redirects / Limits docs](https://vercel.com/docs/redirects):

- **Configuration:** Export `async redirects()` (or synchronous `redirects()`) in `next.config.ts`, reading a clean checked-in `redirects.json` array (which both `next.config.ts` and the CI Redirects check can import as a single source of truth):
  ```ts
  // next.config.ts
  import type { NextConfig } from 'next';
  import docRedirects from './docs-redirects.json';

  const nextConfig: NextConfig = {
    async redirects() {
      return docRedirects.map(({ source, destination }) => ({
        source,
        destination,
        permanent: true, // HTTP 308 Permanent Redirect
      }));
    },
  };
  ```
- **HTTP status code:** `permanent: true` emits **HTTP `308 Permanent Redirect`** (preserves HTTP method, cached permanently by browsers, treated identically to 301 by search engines).
- **Execution on Vercel:** `next.config.ts` redirects compile directly into Vercel's edge routing table (zero serverless function invocations) and execute **before** filesystem page/public lookups.
- **Critical constraints & gotchas:**
  1. **Incompatible with `output: 'export'`:** Next.js `redirects()` (and `rewrites()` / `headers()` / `proxy.ts`) do **not** run in static export mode. Keep the Vercel app in standard Next.js mode (default) while still statically prerendering all docs pages, `/api/search` (`staticGET`), and `/llms*.txt` + `/llms.mdx/[...path]` routes (`revalidate = false`).
  2. **Vercel 1,024 route limit:** Vercel caps framework config routes (redirects + rewrites + headers combined in `next.config.ts`) at **1,024 entries** per deployment. For Hopper's docs, 1,024 provides ample headroom; if ever exceeded, Vercel supports **Bulk Redirects** (up to 1,000,000 static 1:1 mappings via JSON/CSV) or dynamic redirects in Next.js 16 **`proxy.ts`**.
  3. **Case-insensitive `source` matching:** Per [`vercel/next.js` `redirects.mdx`](https://github.com/vercel/next.js/blob/canary/docs/01-app/03-api-reference/05-config/01-next-config-js/redirects.mdx), `next.config.ts` matches `source` case-insensitively — never add a case-only redirect (e.g. `/Docs` → `/docs`) in `next.config.ts` or it will cause an infinite redirect loop; handle case-only redirects in `proxy.ts` if ever needed.

---

## 6. Summary Recommendations for Ticket #217

| Area | Recommended Choice | Key Reason / Caveat |
| :--- | :--- | :--- |
| **Vercel Deployment Mode** | Standard Next.js 16 on Vercel (NOT `output: 'export'`) with prerendered static docs & routes | Unlocks `next.config.ts` redirects (HTTP 308 at edge), `/docs/*.md` rewrites, and optional `proxy.ts` `Accept: text/markdown` negotiation while keeping docs pages & search static/CDN-served. |
| **Search** | Built-in **ZBSearch** (`fumadocs-core@17`) with `staticGET` + `revalidate = false` + `useStaticSearch()` | Zero external accounts, zero serverless invocations on Vercel, instant local search; easy 3-line swap to dynamic `GET` if index ever grows large. |
| **Mermaid** | `remarkMdxMermaid` + **`pele`** (`pele@1.13.0`) in a Server Component + `--pele-*` CSS variables | 0 KB client JS, instant CSS light/dark switching, full Mermaid 12.1 coverage, preserves raw ```` ```mermaid ```` in LLM Markdown, and supports synchronous syntax checking in CI. |
| **Config & CLI Reference** | **Handwritten MDX** (optional `<TypeTable>` or GFM tables) with explicit heading anchors | Directly satisfies `perfect-docs`'s no-docgen rule, handles `hopper.v1.schema.json`'s heavy `oneOf` discriminated unions cleanly, and enables bidirectional Coverage + Cross-Links CI checks. |
| **LLM Support** | `llms(source)` (`/llms.txt`, `/llms-full.txt`, `/docs/*.md`) + `<MarkdownCopyButton>` + `<ViewOptionsPopover>` | First-party in Fumadocs v17; if adding `proxy.ts` `Accept: text/markdown`, set `Vary: Accept` via `next.config.ts` `headers()` for Vercel CDN cache safety. |
| **`perfect-docs` CI Suite** | `fumadocs-mdx/bun` preload + `next-validate-link@1.6.8` + Bun scripts (Examples, Coverage, Cross-Links, URL-list/Redirects) | Runs natively in Hopper's `bun@1.5.0` workspace, validates JSON configs directly against `HopperConfigSchema` + preflight rules, validates CLI flags against Bunli definitions, and enforces `docs-redirects.json` + anchor aliases. |

---

## Primary Sources Index

- Fumadocs monorepo (`dev` branch, audited at `fumadocs-core@17.0.7`, `fumadocs-ui@17.0.7`, `fumadocs-mdx@16.1.7`, `fumadocs-typescript@6.0.2`, `@fumadocs/json-schema@0.3.14`):
  - Search: [`packages/core/package.json`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/core/package.json), [`packages/core/src/search/zbsearch/create-server.ts`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/core/src/search/zbsearch/create-server.ts), [`packages/core/src/search/server/endpoint.ts`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/core/src/search/server/endpoint.ts), [`packages/core/src/search/client/orama-static.ts`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/core/src/search/client/orama-static.ts), [`apps/docs/content/docs/headless/search/orama.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/headless/search/orama.mdx), [`apps/docs/content/docs/(framework)/[framework]/search/orama.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/(framework)/%5Bframework%5D/search/orama.mdx), [`apps/docs/content/docs/(framework)/[framework]/search/flexsearch.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/(framework)/%5Bframework%5D/search/flexsearch.mdx)
  - Mermaid: [`packages/core/src/mdx-plugins/remark-mdx-mermaid.ts`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/core/src/mdx-plugins/remark-mdx-mermaid.ts), [`apps/docs/content/docs/(framework)/[framework]/markdown/mermaid.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/(framework)/%5Bframework%5D/markdown/mermaid.mdx), [`apps/docs/components/mdx/mermaid.tsx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/components/mdx/mermaid.tsx), [`apps/docs/app/global.css`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/app/global.css)
  - TypeScript & JSON Schema: [`packages/typescript/package.json`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/typescript/package.json), [`packages/typescript/src/lib/base.ts`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/typescript/src/lib/base.ts), [`apps/docs/content/docs/(framework)/[framework]/markdown/typescript.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/(framework)/%5Bframework%5D/markdown/typescript.mdx), [`apps/docs/content/docs/ui/components/auto-type-table.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/ui/components/auto-type-table.mdx), [`apps/docs/content/docs/ui/components/type-table.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/ui/components/type-table.mdx), [`packages/json-schema/package.json`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/json-schema/package.json), [`packages/json-schema/src/react.ts`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/json-schema/src/react.ts), [`packages/json-schema/src/react/client.tsx`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/json-schema/src/react/client.tsx)
  - LLMs & Content Negotiation: [`apps/docs/content/docs/(framework)/[framework]/integrations/llms.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/(framework)/%5Bframework%5D/integrations/llms.mdx), [`apps/docs/content/docs/headless/mdx/remark-llms.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/headless/mdx/remark-llms.mdx), [`apps/docs/content/docs/headless/utils/negotiation.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/headless/utils/negotiation.mdx), [`packages/cli/src/features/llms.ts`](https://github.com/fuma-nama/fumadocs/blob/dev/packages/cli/src/features/llms.ts)
  - Link validation, Headings, Includes, Bun loader, Deploying, v17 Upgrade: [`apps/docs/content/docs/(framework)/[framework]/markdown/validate-links.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/(framework)/%5Bframework%5D/markdown/validate-links.mdx), [`apps/docs/content/docs/mdx/(integrations)/loader/bun.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/mdx/(integrations)/loader/bun.mdx), [`apps/docs/content/docs/mdx/include.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/mdx/include.mdx), [`apps/docs/content/docs/headless/mdx/headings.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/headless/mdx/headings.mdx), [`apps/docs/content/docs/headless/mdx/rehype-code.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/headless/mdx/rehype-code.mdx), [`apps/docs/content/docs/(framework)/[framework]/deploying/index.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/(framework)/%5Bframework%5D/deploying/index.mdx), [`apps/docs/content/docs/(framework)/[framework]/deploying/static.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/(framework)/%5Bframework%5D/deploying/static.mdx), [`apps/docs/content/docs/(framework)/[framework]/upgrade/v17.mdx`](https://github.com/fuma-nama/fumadocs/blob/dev/apps/docs/content/docs/(framework)/%5Bframework%5D/upgrade/v17.mdx)
- `next-validate-link` (`1.6.8`): [`package.json`](https://github.com/fuma-nama/next-validate-link/blob/main/package.json), [`src/presets/next.ts`](https://github.com/fuma-nama/next-validate-link/blob/main/src/presets/next.ts), [`src/validate/markdown.ts`](https://github.com/fuma-nama/next-validate-link/blob/main/src/validate/markdown.ts), [`docs/content/docs/index.mdx`](https://github.com/fuma-nama/next-validate-link/blob/main/docs/content/docs/index.mdx)
- Mermaid renderers: [`obsidianmd/pele`](https://github.com/obsidianmd/pele) (`package.json`, `README.md`), [`lukilabs/beautiful-mermaid`](https://github.com/lukilabs/beautiful-mermaid)
- Next.js 16 & Vercel: [`vercel/next.js` `redirects.mdx`](https://github.com/vercel/next.js/blob/canary/docs/01-app/03-api-reference/05-config/01-next-config-js/redirects.mdx), [`vercel/next.js` `proxy.mdx`](https://github.com/vercel/next.js/blob/canary/docs/01-app/03-api-reference/03-file-conventions/proxy.mdx), [Next.js `redirects` docs](https://nextjs.org/docs/app/api-reference/config/next-config-js/redirects), [Vercel Redirects docs](https://vercel.com/docs/redirects)
