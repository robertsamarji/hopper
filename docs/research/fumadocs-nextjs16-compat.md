# Fumadocs Compatibility Research: Next.js 16, Tailwind v4, shadcn `base-vega`, TypeScript 7, and Bun

- **Issue:** [robertsamarji/hopper#222](https://github.com/robertsamarji/hopper/issues/222) (Parent: [#216](https://github.com/robertsamarji/hopper/issues/216))
- **Date:** 2026-12-29
- **Target scaffold:** `apps/marketing` (`next@16.5.3`, `react@19.3.1`, `tailwindcss@^4`, `typescript@^7.1.2`, shadcn `base-vega` / `@base-ui/react@^1.10.0` / `olive` OKLCH tokens, `next-themes@^0.4.6`, Bun `1.5.0` workspaces, Turborepo, Ultracite `8.4.0` with `oxlint` + `oxfmt`)

## Executive Summary

**Verdict: Compatible with zero hard blockers.** Current stable Fumadocs (**`fumadocs-core@17.0.7`**, **`fumadocs-ui@17.0.7`**, **`fumadocs-mdx@16.1.7`**) aligns almost 1:1 with Hopper's existing `apps/marketing` scaffold:

- **Exact stack match:** Fumadocs 17 targets Next.js `16.x`, React `^19.2.0`, Tailwind CSS `^4.0.0`, and **switched its default headless UI library to `@base-ui/react`** (`^1.9.0`) alongside `next-themes@^0.4.6`, `cn@^0.5.2`, and `class-variance-authority@^0.7.1` — the exact dependency set already in `apps/marketing` (no duplicate Radix primitives). Fumadocs's own monorepo runs on `typescript@^7.1.2`, `oxlint`, `oxfmt`, and `turbo`.
- **Zero-codegen MDX on Bun:** `fumadocs-mdx@16` replaced the legacy `.source/` codegen + `postinstall` CLI with the compile-time **Macro API (`fumadocs-mdx/macro`)** (`"bin": null`), eliminating Bun `trustedDependencies` friction and pre-build codegen tasks in Turborepo.
- **Four concrete integration details to handle carefully (no blockers):**
  1. **ESM Next config:** `fumadocs-mdx` is ESM-only; rename `apps/marketing/next.config.ts` to **`next.config.mts`** (or `next.config.mjs`) so Next.js 16 uses native ESM `import()` instead of SWC CommonJS transpilation.
  2. **Avoid double `next-themes` / double `d` hotkey:** Fumadocs's `RootProvider` mounts its own `next-themes` `ThemeProvider` **and** its own `d` dark-mode toggle hotkey — duplicating Hopper's existing `components/theme-provider.tsx`. Either replace `components/theme-provider.tsx` with `RootProvider`, or pass `<RootProvider theme={{ enabled: false }}>`.
  3. **Use `fumadocs-ui/css/shadcn.css` + align `@custom-variant dark`:** `shadcn.css` maps every `--color-fd-*` and `#nd-sidebar` token to Hopper's existing `olive` OKLCH variables with zero collisions. Standardize the dark variant selector to `&:where(.dark, .dark *)` (matching `fumadocs-ui/css/lib/base.css` and Tailwind v4 docs) and map `--font-mono` in `@theme inline`.
  4. **Cold-CI `typecheck` & Node engines:** `fumadocs-mdx@16.1.7` requires Node `^22.15.0 || >=23.5.0` (verify CI Node version). If using Next.js 16's global `PageProps`/`LayoutProps` helpers, `apps/marketing`'s `typecheck` script must run `next typegen` before `bun check`, or type props explicitly to stay self-contained on cold checkouts.

---

## 1. Stack & Version Compatibility

### Latest Stable Packages & Peer Dependencies

Verified directly from the npm registry (`https://registry.npmjs.org/<pkg>/latest`) and [Fumadocs GitHub releases](https://github.com/fuma-nama/fumadocs/releases) (published `2026-12-26`, release tag [`fumadocs@17.0.7`](https://github.com/fuma-nama/fumadocs/releases/tag/fumadocs%4017.0.7) / [`fumadocs-mdx@16.1.7`](https://github.com/fuma-nama/fumadocs/releases/tag/fumadocs-mdx%4016.1.7)):

| Package | Latest Stable | Key `peerDependencies` | Key Direct `dependencies` | `engines` | Hopper `apps/marketing` | Status |
| --- | --- | --- | --- | --- | --- | --- |
| [`fumadocs-core`](https://registry.npmjs.org/fumadocs-core/latest) | `17.0.7` | `next: 16.x.x` (opt), `react: ^19.2.0` (opt), `react-dom: ^19.2.0` (opt), `zod: 4.x.x` (opt) | `unified`, `remark`, `remark-gfm`, `zbsearch`, `@pierre/highlights`, `yaml` | None | `next@16.5.3`, `react@19.3.1` | Compatible |
| [`fumadocs-ui`](https://registry.npmjs.org/fumadocs-ui/latest) | `17.0.7` | `fumadocs-core: 17.0.7` (req), `react: ^19.2.0` (req), `react-dom: ^19.2.0` (req), `next: 16.x.x` (opt), `@types/mdx: *` (opt) | `@base-ui/react@^1.9.0`, `next-themes@^0.4.6`, `cn@^0.5.2`, `class-variance-authority@^0.7.1`, `@fumadocs/tailwind@0.1.5`, `react-remove-scroll@^2.7.2` | None | `@base-ui/react@^1.10.0`, `next-themes@^0.4.6`, `cn@^0.5.2`, `class-variance-authority@^0.7.1`, `tailwindcss@^4` | Exact stack match |
| [`fumadocs-mdx`](https://registry.npmjs.org/fumadocs-mdx/latest) | `16.1.7` | `fumadocs-core: ^16.18.3 \|\| ^17.0.0` (req), `next: ^15.3.0 \|\| ^16.0.0` (opt), `react: ^19.2.0` (opt), `@types/mdx: *` (opt) | `@mdx-js/mdx@^3.1.1`, `zod@^4.6.7`, `unified@^11.0.5`, `@fumari/oxc-wasm@^0.1.0`, `tinyglobby` | `node: ^22.15.0 \|\| >=23.5.0` | `next@16.5.3`, Node `v24.16.0` locally | Compatible (check CI Node version) |

Also install `@types/mdx` as a `devDependency` for `MDXComponents` typing in `components/mdx.tsx` ([Fumadocs Next.js MDX setup](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/mdx/(integrations)/next.mdx)).

### Next.js `16.5.3`, Turbopack, and `next.config.ts`

1. **First-class Turbopack support:** `createMDX()` in [`fumadocs-mdx/next`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/mdx/src/next/index.ts) configures `nextConfig.turbopack.rules` directly for macro modules (`fumadocs-mdx/macro`), `*.{md,mdx}` files, and `*.{json,yaml,js,ts,jsx,tsx}` meta files (with a `webpack` fallback). As of [`fumadocs-mdx@16.1.1`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/mdx/CHANGELOG.md), Turbopack builds share compiled outputs in `.next/fumadocs-mdx` so pages compile once across RSC routes and route handlers (such as search / `llms.txt`), and rebuilds without content changes skip MDX recompilation.
2. **Caveat — `next.config.ts` vs `next.config.mts` / `next.config.mjs`:**
   - `fumadocs-mdx` is **ESM-only** ([Fumadocs MDX Next.js docs](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/mdx/(integrations)/next.mdx)).
   - Inspecting Next.js `16.5.3`'s config loader (`apps/marketing/node_modules/next/dist/server/config.js` and `dist/build/next-config-ts/transpile-config.js`) shows that `next.config.ts` routes through `transpileConfig()`, which transpiles to **CommonJS** via SWC unless `__NEXT_NODE_NATIVE_TS_LOADER_ENABLED === 'true'` and `process.features.typescript` is active. In contrast, **`next.config.mts`** and **`next.config.mjs`** bypass `transpileConfig()` and execute directly via `await import(pathToFileURL(path).href)` (native ESM).
   - While `apps/marketing/package.json` sets `"type": "module"` and Node 22.18+/24+ enables `process.features.typescript` by default ([Next.js TypeScript config docs](https://nextjs.org/docs/app/api-reference/config/typescript#using-nodejs-native-typescript-resolver-for-nextconfigts)), renaming `next.config.ts` to **`next.config.mts`** (matching Fumadocs's own [`apps/docs/next.config.mts`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/next.config.mts)) or **`next.config.mjs`** (matching [`examples/next-min/next.config.mjs`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/examples/next-min/next.config.mjs)) guarantees native ESM loading under both Node and Bun without relying on Next.js's TS-config env flag. Note that `apps/marketing/tsconfig.json` already includes `"**/*.mts"`.

### React `19.3.1` and TypeScript `7.1.2`

- **React `19.3.1`:** Satisfies `^19.2.0` across all three packages. Fumadocs's own [`apps/docs/package.json`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/package.json) and [`examples/next-min/package.json`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/examples/next-min/package.json) run `react@^19.3.1`, `react-dom@^19.3.1`, and `next@16.5.0`.
- **TypeScript `7.1.2`:**
  - Fumadocs's own monorepo root [`package.json`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/package.json), `apps/docs`, and `examples/next-min` all use `"typescript": "^7.1.2"`.
  - Next.js `16.5.3` runs the project-local `tsc` CLI during `next build` by default (`experimental.useTypeScriptCli` defaults to `true`) specifically to support TypeScript 7 while its JS compiler API is unavailable (verified in `next/dist/docs/app/api-reference/config/typescript.md` and `useTypeScriptCli.md`).
  - `fumadocs-mdx`'s Next.js evaluator ([`packages/mdx/src/next/evaluate.ts`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/mdx/src/next/evaluate.ts)) explicitly forwards `typescript.tsconfigPath` and `experimental.useTypeScriptCli` when loading `tsconfig.json` paths via Next.js's `loadJsConfig`.
  - **No TypeScript 7 blockers found.**

### Important v16/v17 API Changes (Avoid Stale Boilerplate)

When scaffolding against `fumadocs-ui@17.0.7` and `fumadocs-mdx@16.1.7`, note breaking changes compared to older tutorials ([v17 upgrade guide](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/(framework)/[framework]/upgrade/v17.mdx), [MDX v16 upgrade guide](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/(framework)/[framework]/upgrade/mdx.mdx)):

- **Page imports:** `fumadocs-ui/page` was removed in v17. Import `DocsPage`, `DocsBody`, `DocsTitle`, `DocsDescription` from `fumadocs-ui/layouts/docs/page`.
- **Async collections by default:** `defineDocs()` in `fumadocs-mdx@16` defaults to `async: true`, so read content via `const { body: MDX, toc } = await page.data.load()` (or opt out with `docs: { async: false }`).
- **Syntax highlighting:** `fumadocs-core@17` replaced Shiki with `@pierre/highlights` (bundled dependency), so `shiki` does not need to be installed.
- **Base UI primitives:** `fumadocs-ui@17` ships on `@base-ui/react` (`data-active`, `render` prop) rather than Radix (`data-state="active"`, `asChild`); Radix moved to the maintenance-only `@fumadocs/radix-ui` package ([Component Library docs](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/ui/component-library.mdx)). Because Hopper's `components.json` already uses `"style": "base-vega"` (`@base-ui/react`), both share one primitive runtime with no Radix overhead.

---

## 2. Tailwind v4 & shadcn Theming Co-location

### Token Mapping & Variable Isolation

Inspecting Fumadocs UI's published CSS files ([`packages/ui/css/shadcn.css`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/ui/css/shadcn.css), [`packages/ui/css/preset.css`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/ui/css/preset.css), [`packages/ui/css/lib/base.css`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/ui/css/lib/base.css), [`packages/ui/css/lib/default-colors.css`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/ui/css/lib/default-colors.css), [`packages/ui/css/lib/shiki.css`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/ui/css/lib/shiki.css)) confirms **clean co-location inside Hopper's single `app/globals.css`**:

1. **Zero CSS custom property collisions:** All Fumadocs tokens are namespaced under `--color-fd-*`, `--fd-*`, and `--animate-fd-*`. None overwrite shadcn's `--background`, `--foreground`, `--primary`, `--card`, `--sidebar`, etc.
2. **Automatic `olive` OKLCH theme inheritance:** `fumadocs-ui/css/shadcn.css` imports `default-colors.css` (providing semantic callout/diff colors like `--color-fd-info`, `--color-fd-warning`, `--color-fd-success`) and immediately maps all UI colors in both `:root` and `.dark` to shadcn's variables:
   - `--color-fd-background: var(--background)`, `--color-fd-foreground: var(--foreground)`, `--color-fd-muted: var(--muted)`, `--color-fd-card: var(--card)`, `--color-fd-popover: var(--popover)`, `--color-fd-border: var(--border)`, `--color-fd-primary: var(--primary)`, `--color-fd-secondary: var(--secondary)`, `--color-fd-accent: var(--accent)`, `--color-fd-ring: var(--ring)`, and `--color-fd-error: var(--destructive)`.
   - `#nd-sidebar` maps directly to `--sidebar`, `--sidebar-foreground`, `--sidebar-border`, `--sidebar-accent`, `--sidebar-accent-foreground`, `--sidebar-ring`, and `--sidebar-primary-foreground`.
   - Hopper's `apps/marketing/app/globals.css` already defines every single one of those variables in `olive` OKLCH for both `:root` and `.dark`.
3. **No manual `@source "../node_modules/fumadocs-ui/..."` needed:** During `fumadocs-ui` build ([`packages/ui/tsdown.config.ts`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/ui/tsdown.config.ts)), `@tailwindcss/oxide` scans all Fumadocs UI source files and emits `css/generated/{flux,docs,home,notebook,shared}.css` containing `@source inline(...)` lists, which `fumadocs-ui/css/preset.css` imports automatically ([Themes docs](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/ui/theme.mdx)).

### Exact CSS Interactions to Watch in `apps/marketing/app/globals.css`

| Area | Interaction | Recommendation |
| --- | --- | --- |
| **`dark` variant selector** | Hopper defines `@custom-variant dark (&:is(.dark *));`; `fumadocs-ui/css/lib/base.css` defines `@variant dark (&:where(.dark, .dark *));`. In Tailwind v4 (`tailwindcss/dist/lib.js`), top-level `@variant` is rewritten to `@custom-variant` and last declaration wins. | Standardize on `@custom-variant dark (&:where(.dark, .dark *));` (or remove the duplicate line after importing `preset.css`) so `dark:` also matches `.dark` on `<html>` itself and keeps zero selector specificity ([Tailwind v4 dark mode docs](https://tailwindcss.com/docs/dark-mode#toggling-dark-mode-manually)). |
| **`@layer base` preflight** | `base.css` sets `border-color: var(--color-fd-border, currentColor)` on `*, ::before, ::after` and `body { background-color: var(--color-fd-background); color: var(--color-fd-foreground); }`. | Keep Hopper's `@layer base` block *after* the Fumadocs `@import`s. With `shadcn.css`, both resolve to identical `olive` tokens and Hopper retains `outline-ring/50` and `html { @apply font-sans; }`. |
| **Typography plugin (`.prose`)** | `preset.css` loads `@plugin '../dist/tailwind/typography.js'`, which defines `.prose` / `.prose-sm` / `.prose-xs` ([Themes docs](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/ui/theme.mdx)). | Opt-in class (zero impact on `/`). Do not install `@tailwindcss/typography` without setting a custom `className` option. |
| **Fonts (`Geist` / `Geist_Mono`)** | `apps/marketing/app/layout.tsx` sets `--font-sans` and `--font-mono`, but `globals.css` currently only maps `--font-sans` and `--font-heading` in `@theme inline`. | Add `--font-mono: var(--font-mono);` in `@theme inline` so Fumadocs code blocks inherit `Geist_Mono` (matching [`apps/docs/app/global.css`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/app/global.css)). |
| **Scroll-lock layout shift** | `fumadocs-ui` uses `react-remove-scroll` for search dialogs and mobile drawers. | Add Fumadocs's recommended snippet from [`examples/next-min/app/global.css`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/examples/next-min/app/global.css): `html { scrollbar-gutter: stable; }` and `html > body[data-scroll-locked] { margin-right: 0px !important; --removed-body-scroll-bar-size: 0px !important; }`. |
| **Single vs. split CSS pipeline** | Importing a second `@import "tailwindcss";` under `app/docs/` duplicates the Tailwind v4 stylesheet. | Keep a **single** `app/globals.css` importing `fumadocs-ui/css/shadcn.css` and `fumadocs-ui/css/preset.css`. All Fumadocs rules are `fd-` / `#nd-*` / `.prose` / `.shiki` scoped and do not leak onto `/`. (If minimizing CSS payload on `/` ever matters, `preset.css` can be replaced by importing only `lib/base.css`, `lib/shiki.css`, `generated/docs.css`, `generated/shared.css`, and the typography plugin.) |

Recommended top of `apps/marketing/app/globals.css`:

```css
@import "tailwindcss";
@import "tw-animate-css";
@import "shadcn/tailwind.css";
@import "fumadocs-ui/css/shadcn.css";
@import "fumadocs-ui/css/preset.css";

@custom-variant dark (&:where(.dark, .dark *));
```

---

## 3. App Router Layout & Route-Group Structure

### Critical Interaction: `RootProvider` vs. Hopper's `components/theme-provider.tsx`

Comparing Hopper's `apps/marketing/components/theme-provider.tsx` directly against Fumadocs's [`packages/ui/src/provider/base.tsx`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/ui/src/provider/base.tsx) reveals an **exact functional overlap**:

- Hopper's `ThemeProvider` renders `<NextThemesProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>` plus `<ThemeHotkey />` (toggling theme on bare `d`, ignoring inputs/textareas/selects/contentEditable).
- Fumadocs's `RootProvider` (by default, when `theme?.enabled !== false`) renders the **exact same** `<ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>` plus `<ThemeHotKey hotKey="d" />` (ignoring editable elements and open dialogs, and wrapping toggles in `document.startViewTransition` when supported).

**Warning:** Nesting both Hopper's `ThemeProvider` and a default `<RootProvider>` without `theme={{ enabled: false }}` mounts two `next-themes` providers and registers two `d` keyboard listeners that cancel each other out.

### Recommended Route-Group Structure & Two `RootProvider` Placement Options

Use Next.js App Router route groups to keep `/` completely free of Fumadocs's `HomeLayout` chrome while giving `/docs` full `DocsLayout`:

```text
apps/marketing/
├── app/
│   ├── globals.css
│   ├── layout.tsx                  # <html>, Geist + Geist_Mono, root theme provider
│   ├── (marketing)/                # Standalone shadcn landing site (no Fumadocs HomeLayout)
│   │   ├── layout.tsx              # Optional marketing header/footer chrome
│   │   └── page.tsx                # "/"
│   ├── docs/
│   │   ├── layout.tsx              # Fumadocs <DocsLayout>
│   │   └── [[...slug]]/
│   │       └── page.tsx            # "/docs" and "/docs/*"
│   └── api/
│       └── search/
│           └── route.ts            # createFromSource(source) search endpoint (ZBSearch)
├── components/
│   └── mdx.tsx                     # getMDXComponents() wrapping fumadocs-ui/mdx
├── content/
│   └── docs/                       # MDX content + meta.json
└── lib/
    ├── layout.shared.tsx           # baseOptions() for DocsLayout
    └── source.ts                   # defineDocs() + loader({ baseUrl: "/docs" })
```

Fumadocs's `RootProvider` ([`provider/next.tsx`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/ui/src/provider/next.tsx) + [`provider/base.tsx`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/ui/src/provider/base.tsx)) renders pure React context providers (`NextProvider`, `DirectionProvider`, optional `I18nProvider`, optional `ThemeProvider`) plus the client `SearchProvider` (`⌘K` dialog). Two placement patterns are clean and well-supported:

| Pattern | Placement | `ThemeProvider` Setup | `/` Client Bundle & `⌘K` Search | Best When |
| --- | --- | --- | --- | --- |
| **Option A — Scoped `RootProvider` (strictest `/` isolation)** | Keep `app/layout.tsx` free of Fumadocs; wrap `<DocsLayout>` in `app/docs/layout.tsx` with `<RootProvider theme={{ enabled: false }}>` (and wrap `/docs` in `<div className="flex min-h-screen flex-col">` or add `flex min-h-screen flex-col` on `<body>`). | Keep Hopper's `components/theme-provider.tsx` in `app/layout.tsx`. Fumadocs's theme switch inside `/docs` reads Hopper's root `next-themes` context directly (`useTheme`). | Zero Fumadocs client JS on `/`; `⌘K` docs search only active on `/docs/*`. | You want `/` strictly decoupled from Fumadocs runtime JS and only want docs search on `/docs`. |
| **Option B — Root `RootProvider` ([Fumadocs default](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/ui/layouts/root-provider.mdx))** | Place `<RootProvider>` in `app/layout.tsx` with `className="flex min-h-screen flex-col"` on `<body>`. | **Delete `components/theme-provider.tsx`** and let `RootProvider` own `next-themes` + `d` hotkey + `startViewTransition` (or keep `ThemeProvider` and pass `theme={{ enabled: false }}`). | Includes `fumadocs-ui/provider/next` in root layout; `⌘K` docs search works globally across `/` and `/docs`. | You want a single theme provider with `startViewTransition` and global `⌘K` search from the landing page too. |

In both options, `/` stays under `app/(marketing)/` with custom shadcn navigation/chrome (do **not** wrap `/` in Fumadocs's `HomeLayout` unless you want Fumadocs's navbar), while `/docs` uses `DocsLayout` with `baseOptions()` linking back to `/`.

---

## 4. Bun Workspace, Turborepo, and Ultracite (`oxlint` / `oxfmt`) Integration

### Bun Workspaces & No `.source/` / `postinstall` Codegen

1. **No `postinstall` script or `.source/` codegen required:** In `fumadocs-mdx@16.1.7`, the CLI binary was removed (`"bin": null` in [`fumadocs-mdx` npm manifest](https://registry.npmjs.org/fumadocs-mdx/latest)) and replaced by the **Macro API** (`import { defineDocs } from "fumadocs-mdx/macro"` in `lib/source.ts`), compiled directly by the Next.js/Turbopack loader with no generated files ([Macro API docs](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/mdx/macro.mdx), [MDX v16 upgrade guide](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/(framework)/[framework]/upgrade/mdx.mdx)).
2. **Zero Bun `trustedDependencies` friction:** Because Bun blocks dependency and workspace lifecycle scripts by default ([Bun lifecycle scripts docs](https://bun.com/docs/pm/lifecycle)), older Fumadocs setups relying on `postinstall: "fumadocs-mdx"` required extra Bun workspace trust configuration. With `fumadocs-mdx@16`, neither `apps/marketing` nor `fumadocs-*` packages require `postinstall` scripts during `bun install`.
3. **Bun runtime compatibility (`bun --bun` & scripts):**
   - `fumadocs-mdx@16.1.2+` explicitly supports running Next.js builds on Bun (`bun --bun next build`): [`packages/mdx/src/webpack/index.ts`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/mdx/src/webpack/index.ts) checks `process.versions.bun` and selects [`createBunEvaluator`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/mdx/src/bun/evaluate.ts) instead of Node's `module.registerHooks`.
   - For standalone Bun scripts or `bun test` files that import `lib/source.ts` outside Next.js, preload `await Bun.plugin(createMdxPlugin())` via `bunfig.toml` ([Fumadocs Bun loader docs](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/mdx/(integrations)/loader/bun.mdx)).
4. **Defensive `.gitignore` note for `.source/`:** Under standard Node-hosted `next dev`/`next build`, Fumadocs MDX writes shared Turbopack artifacts to `.next/fumadocs-mdx` (already gitignored via `.next/`) and evaluates configs in memory. Under `bun --bun`, `createBunEvaluator` writes a temporary `evaluate-<uuid>.mjs` file into `outDir` (default `.source`, defined in [`packages/mdx/src/core.ts`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/mdx/src/core.ts)) and removes it in `finally` — which can leave an empty `.source/` directory or a leftover file on `SIGINT`. Adding `.source/` to root `.gitignore` (or configuring `createMDX({ outDir: ".next/fumadocs-mdx-eval" })`) prevents untracked files.

### Turborepo (`turbo.json`)

- **`build`:** Hopper's existing `turbo.json` (`outputs: ["dist/**", ".next/**", "!.next/cache/**"]`) already captures Next.js + Fumadocs MDX outputs cleanly. Because `content/docs/**` lives inside `apps/marketing`, Turborepo automatically includes MDX edits in the workspace hash and invalidates cached builds when docs change.
- **`lint` & `typecheck` (no codegen prerequisite):** Because `defineDocs()` returns pure TypeScript types ([`packages/mdx/src/macro/index.ts`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/mdx/src/macro/index.ts)) without generating `.source/` files, `turbo run typecheck` and `turbo run lint` do **not** require a pre-build codegen task.
- **Cold-CI `typecheck` nuance with Next.js 16 route helpers:** Fumadocs's examples use Next.js 16's generated global `PageProps<'/docs/[[...slug]]'>` and `LayoutProps<'/docs'>` helpers from `.next/types/`. In Hopper's `turbo.json`, `typecheck` does not depend on `build`. Either:
  - Update `apps/marketing`'s `typecheck` script to `next typegen && bun check` (mirroring Fumadocs's own `apps/docs` and `examples/next-min` `"types:check": "next typegen && tsc --noEmit"`), **or**
  - Annotate page/layout props explicitly (`{ params: Promise<{ slug?: string[] }> }`, `{ children: React.ReactNode }`) so `bun check` succeeds on a cold checkout without running `next typegen` first.

### Ultracite (`oxlint` & `oxfmt`)

- **Toolchain alignment:** Fumadocs itself uses `oxlint` and `oxfmt` in its own monorepo ([`fuma-nama/fumadocs` root `package.json`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/package.json), [`apps/docs/.oxlintrc.json`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/.oxlintrc.json)).
- **Ignore patterns:** Ultracite's shared ignore list (`node_modules/ultracite/config/shared/ignores.mjs`) already ignores `**/.next`, `**/next-env.d.ts`, `**/dist`, `**/out`, and `**/.turbo`, but does **not** include `**/.source`. Add `**/.source` to `apps/marketing/oxlint.config.ts` (and `oxfmt.config.ts`) only if running under `bun --bun` without redirecting `outDir` into `.next/`.
- **MDX files & `oxfmt`:** `oxlint` does not lint `.mdx` files, while `oxfmt` may format Markdown/MDX files during `ultracite check`. Verify `bun run check` on the first `.mdx` file with YAML frontmatter + JSX components; if `oxfmt` reformats MDX JSX/frontmatter undesirably, add `apps/marketing/content/**/*.mdx` to `oxfmt.config.ts`'s `ignorePatterns`.
- **Adapting Fumadocs snippets to Hopper's Ultracite rules:** Hopper's `oxlint.config.ts` enables `typeAware: true`, `func-style: ["error", "expression"]`, `curly: "error"`, and `verbatimModuleSyntax: true` (`tsconfig.base.json`). Adapt Fumadocs docs boilerplate accordingly:
  - Use `const` arrow functions (or check whether Next.js route exports need `const Page = ...; export default Page;`), wrap single-line guards in braces (`if (!page) { notFound(); }`), and use `import type` for type-only imports (`import type { MDXComponents } from "mdx/types"`).
  - Note the static constraint of `fumadocs-mdx/macro`: `defineDocs({ dir: "content/docs" })` **must** be assigned to a top-level `const` with inline literal options (`dir`, `files`, `async`) and imported by name from `fumadocs-mdx/macro` ([Macro API constraints](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/mdx/macro.mdx#constraints)) — which already matches Hopper's `const`-first coding style.

---

## Primary Sources

- **npm Registry manifests (queried 2026-12-29):**
  - `https://registry.npmjs.org/fumadocs-core/latest` (`17.0.7`)
  - `https://registry.npmjs.org/fumadocs-ui/latest` (`17.0.7`)
  - `https://registry.npmjs.org/fumadocs-mdx/latest` (`16.1.7`)
- **Fumadocs GitHub repository (`fuma-nama/fumadocs`, tag `fumadocs@17.0.7`, commit `05ff27469fcfd0c40784492d145aa5705a32d0ee`):**
  - Releases & Changelogs: [`packages/ui/CHANGELOG.md`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/ui/CHANGELOG.md), [`packages/mdx/CHANGELOG.md`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/mdx/CHANGELOG.md)
  - Root & app configs: [`package.json`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/package.json), [`apps/docs/package.json`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/package.json), [`apps/docs/next.config.mts`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/next.config.mts), [`apps/docs/app/global.css`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/app/global.css), [`examples/next-min/`](https://github.com/fuma-nama/fumadocs/tree/fumadocs@17.0.7/examples/next-min)
  - UI CSS & Provider source: [`packages/ui/css/shadcn.css`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/ui/css/shadcn.css), [`packages/ui/css/preset.css`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/ui/css/preset.css), [`packages/ui/css/lib/base.css`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/ui/css/lib/base.css), [`packages/ui/css/lib/default-colors.css`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/ui/css/lib/default-colors.css), [`packages/ui/css/lib/shiki.css`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/ui/css/lib/shiki.css), [`packages/ui/tsdown.config.ts`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/ui/tsdown.config.ts), [`packages/ui/src/provider/base.tsx`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/ui/src/provider/base.tsx), [`packages/ui/src/provider/next.tsx`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/ui/src/provider/next.tsx)
  - MDX plugin & Bun/Next evaluator source: [`packages/mdx/src/core.ts`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/mdx/src/core.ts), [`packages/mdx/src/next/index.ts`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/mdx/src/next/index.ts), [`packages/mdx/src/next/evaluate.ts`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/mdx/src/next/evaluate.ts), [`packages/mdx/src/webpack/index.ts`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/mdx/src/webpack/index.ts), [`packages/mdx/src/bun/evaluate.ts`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/mdx/src/bun/evaluate.ts), [`packages/mdx/src/macro/index.ts`](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/packages/mdx/src/macro/index.ts)
  - Official docs sources: [Manual Installation](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/(framework)/[framework]/manual-installation.mdx), [MDX Next.js](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/mdx/(integrations)/next.mdx), [MDX Macro API](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/mdx/macro.mdx), [MDX Bun Loader](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/mdx/(integrations)/loader/bun.mdx), [Themes](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/ui/theme.mdx), [Component Library](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/ui/component-library.mdx), [Root Provider](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/ui/layouts/root-provider.mdx), [Upgrade to v17](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/(framework)/[framework]/upgrade/v17.mdx), [Upgrade to MDX 16](https://github.com/fuma-nama/fumadocs/blob/fumadocs@17.0.7/apps/docs/content/docs/(framework)/[framework]/upgrade/mdx.mdx)
- **Next.js `16.5.3` official docs & installed source:**
  - [Next.js TypeScript & Native TS Resolver docs](https://nextjs.org/docs/app/api-reference/config/typescript#using-nodejs-native-typescript-resolver-for-nextconfigts) (also verified in installed `next@16.5.3` `dist/server/config.js`, `dist/build/next-config-ts/transpile-config.js`, `dist/docs/app/api-reference/config/typescript.md`, and `dist/docs/app/api-reference/config/next-config-js/useTypeScriptCli.md`)
- **Tailwind CSS v4 & Bun official docs:**
  - [Tailwind CSS v4 Dark Mode](https://tailwindcss.com/docs/dark-mode#toggling-dark-mode-manually) (also verified in installed `tailwindcss` `dist/lib.js`)
  - [Bun Lifecycle Scripts (`trustedDependencies`)](https://bun.com/docs/pm/lifecycle)
