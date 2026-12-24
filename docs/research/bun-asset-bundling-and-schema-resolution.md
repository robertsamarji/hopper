# Bun Standalone Binary Asset Bundling and `$schema` Editor Resolution

> **Research ticket:** [#98](https://github.com/robertsamarji/hopper/issues/98) (Map [#97](https://github.com/robertsamarji/hopper/issues/97)) **Versions audited:** Bun `1.5.0`, TypeScript `7.1.2` (`tsc` and `bun check`), `@types/bun@1.4.5` (`bun-types@1.4.5`), `ultracite@8.4.0` (`bun lint` / `bun fmt`), `turbo@2.11.17`, `@opentui/core@0.1.97`, VS Code `json-language-features` (`microsoft/vscode@main`), `vscode-json-languageservice@6.0.0-next.5`, JetBrains `intellij-community@master` **Primary sources:** Official Bun compiler/bundler/runtime docs (`oven-sh/bun`), installed `bun-types@1.4.5` declarations, `microsoft/vscode` (`json-language-features`), `microsoft/vscode-json-languageservice`, `JetBrains/intellij-community` (`json/schema`), live HTTP header checks against `raw.githubusercontent.com` and `github.com/robertsamarji/hopper`, and empirical builds/executions across this repository's toolchain.

---

## Executive Summary

### Part A — Bundling starter Hopper Config & prompt assets in Bun standalone binaries

1. **Recommended hybrid pattern:**
   - **Starter prompt Markdown files (`.md`) → `import ... from "./prompts/<name>.md" with { type: "text" }`** inside `packages/core/src/`. In Bun `1.5.0` + TypeScript `7.1.2` + `@types/bun@1.4.5`, this works across **all five** toolchain surfaces (`bun test`/`bun run`, `turbo run build` + `tsc --emitDeclarationOnly`, `bun check --no-script .`, `bun lint`/`bun fmt`, and `bun build --compile` across all four release targets) with **zero `tsconfig.json` changes**, zero sidecar files in `dist/`, zero heap-copy overhead in compiled binaries, and native Markdown authoring (no backtick or `${...}` escaping).
   - **Starter `hopper.json` config template → plain TypeScript module/builder** returning a typed `HopperConfig` (serialized with `JSON.stringify(..., null, 2)` at scaffold time). This avoids the `TS6307` composite-project failure that **any** `.json` import hits in `packages/core`, avoids literal-type widening (`version: number` instead of `1`), enforces compile-time schema alignment against `HopperConfig`, and makes live `agy` model-slug and `$schema` parameterization trivial.
2. **Critical Bun `1.5.0` gotchas verified empirically:**
   - **Default `.md` loader renders HTML:** Importing a `.md` file _without_ `with { type: "text" }` silently invokes Bun's built-in `md` loader and returns rendered HTML (`<h1>...</h1>`) instead of raw Markdown. Every `.md` prompt import **must** carry `with { type: "text" }`, backed by a unit test asserting raw Markdown syntax (e.g. `# ` headings, no `<h1>`).
   - **Do not import the same asset file with two different `type` attributes in one process:** In Bun `1.5.0`, importing `./foo.json` with `{ type: "text" }` and later with `{ type: "file" }` hits a runtime module-cache collision where the second import returns the text contents instead of the file path.
   - **Avoid `with { type: "file" }` / `Bun.embeddedFiles` for starter text/JSON assets:** In `packages/core/scripts/build.ts`, `type: "file"` emits hashed sidecar files and a CWD-relative path (`./file-prompt-<hash>.md`) that throws `ENOENT` when `packages/core/dist/index.js` is imported from any other directory. Furthermore, `Bun.embeddedFiles` is empty (`[]`) in `bun test` / `bun run dev` and is already populated with 12+ `@opentui/core` `.dylib`/`.wasm`/`.scm` assets in compiled Hopper binaries.

### Part B — `"$schema"` editor resolution in a user's `hopper.json`

1. **Two surprising primary-source findings in VS Code (`microsoft/vscode@main`) reshape the trade-offs:**
   - **VS Code now blocks untrusted remote `$schema` domains by default (`json.schemaDownload.trustedDomains`, added Jan 2026 in PR `#287639`).** `https://raw.githubusercontent.com/robertsamarji/...` (and `https://github.com/robertsamarji/hopper/releases/...`) is **not** in the default allowlist. Every VS Code user opening a `hopper.json` pointing at GitHub receives an `UntrustedSchemaError` diagnostic (_"Location ... is untrusted"_) until they accept the _"Configure Trusted Domains..."_ Quick Fix once per machine.
   - **VS Code does NOT fall back to disk cache when offline for non-SchemaStore URLs.** In `jsonClientMain.ts`, only `json.schemastore.org` / `www.schemastore.org` URLs bypass HTTP via a 48-hour local TTL cache; every other URL sends an `If-None-Match` request on session load and throws on offline/network errors without reading the cached file. (By contrast, JetBrains IDEs use a 4-hour stale-while-revalidate disk cache with graceful offline fallback, and standalone `vscode-json-language-server` has no persistent disk cache at all.)
2. **Comparison bottom line for map `#97`:**
   - **Raw GitHub `main` URL** (`https://raw.githubusercontent.com/robertsamarji/hopper/main/schemas/hopper.v1.schema.json`) keeps user repos clean (no 80 KB generated schema file) and avoids breaking drift because `v2` will live at `schemas/hopper.v2.schema.json` ([ADR-0001](../adr/0001-explicit-project-scoped-hopper-config.md)), **but** triggers VS Code's one-time untrusted-domain Quick Fix and fails offline in VS Code / standalone LSPs.
   - **Release-tagged GitHub URL** (`.../vX.Y.Z/schemas/hopper.v1.schema.json`) inherits every remote-URL downside **plus** `404` breakage on unreleased/dev builds (confirmed empirically on `v0.1.0-rc.3` and current dev `0.1.0`), stale pins after `hopper upgrade`, and repeated VS Code trust prompts if a user chose _"Trust URI"_.
   - **Local schema file** (`./.hopper/hopper.v1.schema.json`) works 100% offline, behind corporate proxies, in untrusted workspaces, and with zero VS Code `trustedDomains` prompts across VS Code, JetBrains, and standalone LSPs — and `@hopper/core` already exports `serializeHopperConfigJsonSchema()` (no extra binary asset needed!) — **at the cost of** writing an 80.7 KB (1,862-line) generated JSON file into user repos (committed noise if tracked; broken `$schema` on fresh clone if gitignored) and requiring a refresh step on schema updates.
   - **Omitting `"$schema"`** eliminates all network/trust/file noise, **but** sacrifices IDE completion for Hopper's intentionally verbose strict discriminated unions, which [ADR-0001](../adr/0001-explicit-project-scoped-hopper-config.md) explicitly relies on `schemas/hopper.v1.schema.json` to mitigate.
   - **SchemaStore (`json.schemastore.org`)** is the only remote host that is both pre-trusted in VS Code's default `trustedDomains` _and_ gets VS Code's 48-hour offline TTL cache + JetBrains' built-in catalog — making it a high-value future follow-up once Hopper is released.

---

## Part A: Bun Standalone Binary Asset Bundling

### A.1 Hopper's Five Toolchain Surfaces

Any asset-bundling mechanism in `packages/core` (consumed by `packages/cli`) must pass all five surfaces configured in this repository:

| Surface | Exact command / script | Key config constraints |
| --- | --- | --- |
| 1. Bun runtime | `bun test`, `bun --no-env-file run packages/cli/src/index.ts` | Workspace `"bun": "./src/index.ts"` export condition (`packages/core/package.json:12`) runs TS source directly; `Bun.isStandaloneExecutable === false`; `Bun.embeddedFiles` is `[]`. |
| 2. Workspace build (`turbo run build`) | `packages/core/package.json:18`: `bun scripts/build.ts && tsc --emitDeclarationOnly`; `packages/cli/package.json:13`: `bun scripts/build.ts` | `packages/core/tsconfig.json:6-10` sets `"composite": true`, `"declaration": true`, `"emitDeclarationOnly": true`, `"include": ["src/**/*"]`. `packages/core/scripts/build.ts:10-17` bundles `./src/index.ts` to `./dist/index.js` (`target: "bun"`, `format: "esm"`). |
| 3. Typecheck (`bun check`) | `package.json:19`: `bun check --no-script .` | Bun `1.5.0` built-in type checker matching TypeScript `7.1.2` (`tsgo`-compatible); enforces `composite` project file membership (`TS6307`) and resolves `@types/bun` (`bun-types@1.4.5/ts7.1/import-attributes.d.ts` via `typesVersions: { ">=7.1": ... }`). |
| 4. Lint & format (`ultracite`) | `bun lint` (type-aware oxlint via `oxlint.config.ts`) and `bun fmt --check` (oxfmt via `oxfmt.config.ts`) | `oxlint.config.ts:14` enables `options: { typeAware: true }` plus `core`, `vitest`, `github`, `tsdoc`, and `antiSlop` presets. `oxfmt` formats `.ts`, `.md`, and `.json` (ignoring `schemas/*.schema.json`). |
| 5. Standalone binary (`--compile`) | `packages/cli/scripts/compile.ts:21-27`: `bun build --compile --minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig` | Targets `bun-darwin-arm64`, `bun-darwin-x64-baseline`, `bun-linux-x64`, `bun-linux-arm64`. Release CI (`.github/workflows/release.yml:50-82`) builds Linux x64/arm64 and macOS arm64 natively and cross-compiles `darwin-x64` after `bun install --frozen-lockfile --os darwin --cpu x64` (for `@opentui/core`). |

### A.2 Empirical Comparison Matrix

All four mechanisms were empirically tested inside `packages/core/src/` (re-exported from `packages/core/src/index.ts` and imported from `packages/cli`) against Bun `1.5.0`, TypeScript `7.1.2`, `turbo run build --force`, `bun check --no-script .`, `bun lint` + `bun fmt --check`, host `bun build --compile` executed from `/tmp`, and cross-compiled to all four release targets (`bun-darwin-arm64`, `bun-darwin-x64-baseline`, `bun-linux-x64`, `bun-linux-arm64`).

| Mechanism | Bun runtime (`bun test` / `dev`) | `packages/core` build (`Bun.build` + `tsc --emitDeclarationOnly`) | `bun check --no-script .` (TS `7.1.2`) | `bun lint` & `bun fmt --check` (Ultracite) | `bun build --compile` (host + 4 targets, run from `/tmp`) |
| --- | --- | --- | --- | --- | --- |
| **`import x from "./a.md" with { type: "text" }`** | **Pass** — synchronous `string`, exact raw Markdown. (⚠️ Omitting `with { type: "text" }` returns HTML!) | **Pass** — inlines string literal into `dist/index.js`; zero sidecar files; clean `string` in `.d.ts`. | **Pass (zero `tsconfig` edits)** — typed as `string` by `bun-types@1.4.5/ts7.1/import-attributes.d.ts:17-23`. | **Pass** — parsed cleanly by type-aware `bun lint`; `.md` passes `bun fmt --check`. | **Pass** — embedded once in JSC string format (no heap copy); works identically from `/tmp` and across all 4 targets. |
| **`import x from "./a.json" with { type: "text" }`** | **Pass** — synchronous raw JSON `string`. | **Fails `TS6307`** unless `"src/**/*.json"` is added to `packages/core/tsconfig.json`; once added, inlines string literal into `dist/index.js`. | **Fails `TS6307`** without `"src/**/*.json"` in `packages/core/tsconfig.json` `include`. | **Pass** — `.json` passes `bun fmt --check` and `bun lint`. | **Pass** — inlined string in binary; works from `/tmp` and across all 4 targets. |
| **`import x from "./a.json" with { type: "json" }`** | **Pass** — synchronous parsed JS object. | **Fails `TS6307`** without `"src/**/*.json"` in `packages/core/tsconfig.json`; once added, inlines JS object in `dist/index.js`, **but `.d.ts` widens literals** (`version: number`, not `1`). | **Fails `TS6307`** without `"src/**/*.json"` in `packages/core/tsconfig.json` `include`. (Works without changes in `packages/cli`, which is non-`composite`.) | **Pass** (avoid bare re-export of imported default due to `unicorn/prefer-export-from`). | **Pass** — inlined parsed object in binary; works from `/tmp` and across all 4 targets. |
| **`import p from "./a.md" with { type: "file" }` + `Bun.file(p)` / `Bun.embeddedFiles`** | **Pass** via `Bun.file(p)` (resolves to absolute disk path); **breaks** if relying on `Bun.embeddedFiles` (always `[]` in dev/test). | **Fragile** — emits hashed sidecar `dist/file-prompt-<hash>.md` and CWD-relative `var p = "./file-prompt-<hash>.md"` in `dist/index.js`, throwing **`ENOENT`** when `dist/index.js` is imported from `/tmp`. | **Pass** for `.md` (typed as `string` by `import-attributes.d.ts:25-32`); **fails `TS6307`** for `.json` unless included in `tsconfig.json`. | **Pass** (requires typed helper around `Bun.embeddedFiles` to satisfy `anti-slop/no-runtime-typeof`). | **Works via `Bun.file(p)`** (`/$bunfs/root/<name>-<hash>.md`); **polluted `Bun.embeddedFiles`** contains 12+ `@opentui/core` `.dylib`/`.wasm`/`.scm` files alongside app assets. |
| **Plain `.ts` module** (exported string constants / `HopperConfig` objects) | **Pass** — synchronous, zero loader magic. | **Pass** — inlined into `dist/index.js`, zero sidecar files, exact literal & `HopperConfig` types in `.d.ts`. | **Pass (zero `tsconfig` edits)** — full compile-time type checking (`satisfies HopperConfig`). | **Pass** — standard TS checked by `bun lint` and `bun fmt`. | **Pass** — compiled into JS bundle; works from `/tmp` and across all 4 targets. |

### A.3 Mechanism Deep-Dives & Verified Gotchas

#### 1. `import ... with { type: "text" }` (Best fit for Markdown prompts)

- **Official Bun semantics** (`oven-sh/bun` `docs/compiler/executables.mdx:903-916`, `docs/bundler/loaders.mdx:288-323`):
  - At runtime (`bun run`, `bun test`), Bun reads the file and returns its UTF-8 contents as a `string`.
  - In `Bun.build` and `bun build --compile`, Bun inlines the contents into the bundle/executable. In standalone executables, Bun stores the text once in JavaScriptCore's native string format; reading it does not allocate a heap copy (`executables.mdx:914`).
  - Text imports are modules, not embedded files, so `Bun.embeddedFiles` does not list them (`executables.mdx:916`).
- **TypeScript `7.1.2` / `bun check` typing** (`node_modules/.bun/bun-types@1.4.5/node_modules/bun-types/ts7.1/import-attributes.d.ts:17-23` & `package.json:5-11`):
  - Because Hopper uses `typescript@^7.1.2` and `"types": ["bun", "node"]`, `bun-types@1.4.5` automatically loads `ts7.1/import-attributes.d.ts` via `typesVersions[">=7.1"]`, declaring:
    ```ts
    declare module "*" with { type: "text" } {
      var text: string;
      export = text;
    }
    ```
  - For `.md` files, neither `bun check --no-script .` nor `tsc --emitDeclarationOnly` requires any custom `*.d.ts` file or `tsconfig.json` change. Emitted `.d.ts` files in `packages/core/dist/` contain only `string` (no residual `.md` import).
- **Gotcha 1 — Bun `1.5.0` default `.md` loader produces HTML:**
  - In Bun `1.5.0`, `.md` and `.markdown` map to the built-in `md` loader, which renders Markdown to HTML (`docs/runtime/file-types.mdx:346-360`).
  - Empirically verified: `import md from "./sample-prompt.md"` (without `with { type: "text" }`) evaluated to `"<h1>Starter Prompt</h1>\n<p>Implement issue #{{issue.number}} using <code>bun test</code>.</p>\n"`.
  - Mitigation: Always write `with { type: "text" }` and add a unit test asserting each bundled prompt starts with raw Markdown (`# `) and does not start with `<h1`.
- **Gotcha 2 — Same-file multi-attribute runtime cache collision:**
  - Empirically verified in Bun `1.5.0`: when `probe-text.ts` imported `./sample-config.json` with `{ type: "text" }` and `probe-file.ts` imported the _same path_ with `{ type: "file" }` in one `bun test` process, `probe-file.ts` received the raw JSON file text instead of the file path, crashing `Bun.file(...)` with `ENOENT`. Do not import the same asset file with two different `type` attributes in one process.
- **Gotcha 3 — `.json` with `type: "text"` still triggers `TS6307` in `packages/core`:**
  - Because `packages/core/tsconfig.json` has `"composite": true` (and inherits `"moduleResolution": "bundler"`, which resolves `.json` files on disk), importing _any_ `.json` file under `packages/core/src/` — even with `{ type: "text" }` — fails both `bun check --no-script .` and `tsc --emitDeclarationOnly` with `TS6307: File '.../*.json' is not listed within the file list of project '.../packages/core/tsconfig.json'` unless `"src/**/*.json"` is added to `include`.

#### 2. `import ... with { type: "json" }`

- **Official Bun & `@types/bun` semantics** (`docs/bundler/loaders.mdx:66-109`, `bun-types@1.4.5/ts7.1/import-attributes.d.ts:11-15`):
  - Bun parses the JSON at build time and inlines a plain JS object literal into both `dist/index.js` and compiled binaries.
  - `bun-types` intentionally omits `declare module "*" with { type: "json" }` so TypeScript preserves the inferred JSON object shape instead of widening to `any`.
- **Why it is weaker than a `.ts` module for Hopper's starter config:**
  - **Requires editing `packages/core/tsconfig.json`** (`"include": ["src/**/*", "src/**/*.json"]`) to satisfy `TS6307` in `composite` mode. (By contrast, `packages/cli/src/index.ts:16` imports `../package.json` cleanly only because `packages/cli/tsconfig.json` is not `composite`.)
  - **Widens literal types:** `tsc --emitDeclarationOnly` emitted `{ $schema: string; version: number; defaultPipeline: string }` for `sample-config.json`. Because `HopperConfig` uses strict literal discriminants (`version: 1`, `conversation: "isolated"`, `mode: "all"`, `action: "continue"`), a JSON import cannot be statically checked against `HopperConfig` without runtime Zod parsing.
  - **Parameterization friction:** Map `#97` requires wiring live `agy` model slugs (and potentially `$schema` / script defaults) into the generated `hopper.json`; mutating/cloning a static JSON import is more error-prone than calling a pure typed TS builder function.

#### 3. `import ... with { type: "file" }`, `Bun.file()`, `--asset`, and `Bun.embeddedFiles`

- **Official Bun semantics** (`docs/compiler/executables.mdx:764-831, 964-1090`):
  - `with { type: "file" }` returns an absolute disk path at runtime, a hashed relative path (`./<name>-<hash>.<ext>`) in `Bun.build({ outdir })`, and an internal virtual filesystem path (`/$bunfs/root/<name>-<hash>.<ext>`) in `bun build --compile`.
  - `--asset <dir>` (`compile.assets`) embeds directory trees under `import.meta.dir` in compiled binaries, readable via `node:fs` / `Bun.file()`, read-only (`EROFS` on write).
  - `Bun.embeddedFiles` exposes embedded assets as `ReadonlyArray<Blob>`, excluding bundled `.ts`/`.js` code (`executables.mdx:1037-1089`).
- **Four empirically confirmed reasons to reject `type: "file"` / `--asset` / `Bun.embeddedFiles` for Hopper's starter config & prompts:**
  1. **Breaks `packages/core/dist/index.js` outside `packages/core/dist/`:** `packages/core/scripts/build.ts` has no `publicPath`, so Bun emits `var file_prompt_default = "./file-prompt-xckdmewc.md"` alongside a hashed sidecar file in `dist/`. Importing `packages/core/dist/index.js` from `/tmp` threw `ENOENT ./file-prompt-xckdmewc.md`.
  2. **Breaks dev/test parity for `Bun.embeddedFiles`:** In `bun test` and `bun run dev`, `Bun.isStandaloneExecutable` is `false` and `Bun.embeddedFiles` is `[]`, forcing dual-path filesystem/embedded logic.
  3. **`Bun.embeddedFiles` is already shared with `@opentui/core`:** Running the compiled probe binary from `/tmp` showed 12 `@opentui/core` assets (`libopentui-*.dylib`, `tree-sitter-*.wasm`, `highlights-*.scm`, `injections-*.scm`) inside `Bun.embeddedFiles`. Filtering by filename would be brittle against content hashes (`[name]-[hash].[ext]`) unless `--asset-naming` were changed globally.
  4. **Extra build-script coupling (`--asset`) and async I/O:** Unlike `type: "text"` or `.ts` modules, `--asset` requires threading CLI flags into `packages/cli/scripts/compile.ts` and has different path layouts between dev disk and `/$bunfs/root/`, while `type: "file"` forces async `Bun.file(p).text()` reads for static data that is already known at build time.

#### 4. Plain TypeScript Modules (Best fit for starter `hopper.json` builder; viable fallback for prompts)

- **Strengths:** Zero Bun-specific loader behavior, zero `tsconfig.json` changes, zero sidecar files, works identically across all 5 surfaces and any future non-Bun TS tooling. For the starter **Hopper Config**, a typed builder function (e.g. `buildStarterHopperConfig(options): HopperConfig`) gives **compile-time validation** against `HopperConfig` (any v1 schema change immediately fails `bun check` and `tsc`), preserves exact literal unions, and cleanly injects live `agy` model slugs and `$schema`.
- **Trade-off for long Markdown prompts:** Starter prompts replicating `/implement-x` and `/ship-ticket` contain many fenced code blocks (` ```ts `, ` ```bash `) and inline backticks (`` `bun test` ``). In `.ts` template literals, every backtick and `${` must be escaped (or written as noisy `[...].join("\n")` string arrays), sacrificing Markdown syntax highlighting, formatting, and clean git diffs. That is why pairing **`.md` + `with { type: "text" }` for prompts** with a **plain `.ts` builder for `hopper.json`** gives the cleanest developer experience with zero toolchain compromises.

#### 5. Cross-Compilation Verification Across All Four Release Targets

- Empirically compiled an entrypoint exercising all four mechanisms (`with { type: "text" }`, `with { type: "json" }`, `with { type: "file" }`, and plain TS) using the exact `BASE_COMPILE_ARGS` from `packages/cli/scripts/compile.ts:21-27` across all four targets:
  - `bun-darwin-arm64` → Mach-O 64-bit `arm64`, embedded prompt string verified (`3` occurrences via `strings`).
  - `bun-darwin-x64-baseline` → Mach-O 64-bit `x86_64`, embedded prompt string verified (`3` occurrences) and executed cleanly from `/private/tmp`.
  - `bun-linux-x64` → ELF 64-bit `x86-64`, embedded prompt string verified (`3` occurrences).
  - `bun-linux-arm64` → ELF 64-bit `aarch64`, embedded prompt string verified (`3` occurrences).
- **Important cross-compile boundary (unchanged from existing release workflow):** Compiling `packages/cli` directly for another OS/arch fails unless that target's `@opentui/core-<os>-<arch>` optional dependency is installed (observed `Could not resolve: "@opentui/core-linux-x64/index.ts"` on macOS x64). This is an existing `@opentui/core` constraint already handled by `.github/workflows/release.yml:50-82` (native Linux runners + `bun install --frozen-lockfile --os darwin --cpu x64` for `darwin-x64`), and none of the four asset mechanisms add any new target-specific dependency.

---

## Part B: `"$schema"` Editor Resolution

### B.1 How Each Editor / Language Server Resolves `"$schema"`

In JSON Schema Draft 2020-12 ([Core §8.1.1](https://json-schema.org/draft/2020-12/json-schema-core#name-the-schema-keyword)), `"$schema"` is formally a meta-schema dialect URI on schema documents; in JSON _instance_ documents like `hopper.json`, `"$schema"` is a widely adopted editor convention (supported by VS Code, JetBrains, and `vscode-json-language-server`) pointing to the validating schema URI or relative file path. Hopper's `HopperConfigSchema` (`packages/core/src/hopper-config-schema.ts:316-317`) accepts optional root `"$schema"` as a trimmed non-empty string and ignores its target at runtime.

#### 1. Visual Studio Code (built-in `json-language-features` + `vscode-json-languageservice`)

Verified directly against `microsoft/vscode@main` (`extensions/json-language-features/`):

- **Resolution order** (`vscode-json-languageservice/src/services/jsonSchemaService.ts:1415-1422`): Document `"$schema"` takes precedence over `json.schemas` settings and extension/SchemaStore associations.
- **Relative local paths** (`server/src/jsonServer.ts:66-71`, `client/src/jsonClient.ts:298`):
  - `workspaceContext.resolveRelativePath(relativePath, resource)` resolves `"./.hopper/hopper.v1.schema.json"` relative to `hopper.json`'s directory into a `file://` URI.
  - Because `initializationOptions.handledSchemaProtocols` is `['file']`, the language server reads `file://` schemas directly via `fs.readFile` (`server/src/node/jsonServerMain.ts:40-55`).
  - **Crucially:** `file://` schemas completely bypass `json.schemaDownload.enable`, `json.schemaDownload.trustedDomains`, Workspace Trust HTTP restrictions, and HTTP proxies.
- **Remote `http://` / `https://` URLs — Security & Trust Gates** (`client/src/jsonClient.ts:431-466, 715-745`, `client/src/utils/urlMatch.ts`, `package.json:122-149`):
  1. `json.schemaDownload.enable` must be `true` (default: `true`). If `false`, remote fetches fail silently (`handleSchemaErrorDiagnostics` hides schema resolve errors when disabled).
  2. **Workspace Trust:** If `!workspace.isTrusted`, VS Code rejects all HTTP(S) schema downloads (`UntrustedWorkspaceError`: _"Downloading schemas is disabled in untrusted workspaces"_).
  3. **Trusted Domains allowlist (`json.schemaDownload.trustedDomains`, added Jan 2026 in `microsoft/vscode` PR `#287639`, commit `067cb03d`, canonicalized in PR `#336754`, commit `fb20064c`):** Before making any HTTP(S) request, `isTrusted(requestUrl)` checks whether the URL matches `json.schemaDownload.trustedDomains` (or is localhost, or is explicitly listed in `json.schemas` or an installed extension's `jsonValidation`). The default allowlist (`package.json:130-141`) contains **only**:
     - `https://schemastore.azurewebsites.net/`
     - `https://raw.githubusercontent.com/microsoft/vscode/`
     - `https://raw.githubusercontent.com/devcontainers/spec/`
     - `https://www.schemastore.org/`
     - `https://json.schemastore.org/`
     - `https://spec.openapis.org/`
     - `https://json-schema.org/`
     - `https://developer.microsoft.com/json-schemas/`
  - **Impact on Hopper:** Both `https://raw.githubusercontent.com/robertsamarji/hopper/...` and `https://github.com/robertsamarji/hopper/releases/...` are **blocked by default** in VS Code 1.109+ with `UntrustedSchemaError` (_"Location ... is untrusted"_). VS Code offers a Quick Fix (_"Configure Trusted Domains..."_, `jsonClient.ts:536-548, 747-817`) letting the user choose _"Trust Domain: https://raw.githubusercontent.com"_ or _"Trust URI: <exact URL>"_, which persists to user settings.
- **Caching & Offline Behavior** (`client/src/node/jsonClientMain.ts:84-174`, `client/src/node/schemaCache.ts:23-147`):
  - Disk cache lives in `context.globalStorageUri/json-schema-cache/<sha256(uri)>.schema.json`, indexed in `globalState` (`json-schema-cache`) with `{ etag, fileName, updateTime }`.
  - **Only** URLs matching `/^https?:\/\/(json|www)\.schemastore\.org\//` (`jsonClientMain.ts:161`) use the offline-capable TTL shortcut (`retryTimeoutInHours = 2 * 24` = **48 hours**), returning cached disk content without making an HTTP request.
  - **All other URLs** (including `raw.githubusercontent.com`) always send an HTTP request (`request-light` `xhr` with `followRedirects: 5` and `If-None-Match: <etag>` if previously cached). The disk cache is used **only** when the server responds `HTTP 304 Not Modified` (`jsonClientMain.ts:132-141`) and stored **only** when the server returns an `ETag` header (`jsonClientMain.ts:121-127`).
  - **Offline failure mode:** On network error / DNS failure / timeout (anything other than `304`), `request()` throws the error directly (`jsonClientMain.ts:130-156`) and **does NOT fall back to the previously cached file on disk**! Users can clear the cache manually via **`JSON: Clear Schema Cache`** (`json.clearCache`).
- **Corporate Proxies** (`client/src/jsonClient.ts:98-101, 933-936`): Honors VS Code's `http.proxy` and `http.proxyStrictSSL`. Corporate MITM proxies with custom root CAs fail HTTPS schema downloads unless the CA is trusted by Electron/Node or `http.proxyStrictSSL` is disabled.

#### 2. JetBrains IDEs (IntelliJ IDEA, WebStorm, etc.)

Verified directly against `JetBrains/intellij-community@master` (`json/schema/src/com/jetbrains/jsonSchema/remote/`):

- **Relative local paths** (`JsonFileResolver.java:79-87, 127-142`): Resolved on the VFS path relative to `PathUtil.getParentPath(file.getPath()) + "/" + referencePath`. Since `!schemaUrl.startsWith("http")`, local paths bypass `JsonSchemaRemoteContentService` entirely — working 100% offline, behind any proxy, and even in untrusted projects.
- **Remote `http://` / `https://` URLs — Security & Settings** (`JsonSchemaRemoteContentService.kt:62-69`, `JsonFileResolver.java:44-47`):
  - Allowed only when **all three** hold: (1) `TrustedProjects.isProjectTrusted(project)` is true (blocked in untrusted projects), (2) _Settings → Languages & Frameworks → Schemas and DTDs → Remote JSON Schemas → Allow downloading JSON schemas from remote sources_ is enabled (default: enabled), and (3) registry key `json.schema.networknt.resolve.remote.refs` is true.
  - **No per-domain allowlist** equivalent to VS Code's `trustedDomains`: once the project is trusted and remote downloads are allowed, GitHub URLs download without an extra prompt.
- **Caching & Offline Behavior** (`JsonSchemaFileCache.kt:51-351`, `JsonSchemaRemoteContentService.kt:71-111, 207-261`):
  - Persistent disk cache at `<IDE system path>/json-schema-cache/<sha256(url)>.json` + `.meta` (storing `etag`, `lastModified`, `timestamp`, `finalUrl`).
  - **Stale-while-revalidate TTL:** Default `contentTtl = 4 hours` (`json.schema.remote.cache.stale.hours`), `errorTtl = 4 hours` (`json.schema.remote.cache.error.hours`).
  - **Graceful offline fallback:** When a cached schema is stale, `getCachedFile()` **immediately returns the cached `VirtualFile`** and triggers a background conditional refresh (`ETag`/`Last-Modified`). If offline (`DownloadResult.Failed`), it records `lastFailures[url] = Failed` (preventing retry loops) and **keeps serving the previously cached schema** until the user manually retries or the next session succeeds. Only a cold cache miss while offline fails to validate.
- **Corporate Proxies:** Routed through the IDE's JVM HTTP Proxy settings (_Settings → Appearance & Behavior → System Settings → HTTP Proxy_) and JVM truststore (_Server Certificates_).

#### 3. Standard JSON Language Servers (`vscode-json-language-server` / `vscode-langservers-extracted`)

Used by Neovim (`nvim-lspconfig` `jsonls`), Helix, Zed, Emacs (`lsp-mode`/`eglot`), and Sublime (`LSP-json`). Verified against `microsoft/vscode/extensions/json-language-features/server/src/node/jsonServerMain.ts:27-55`:

- **Relative local paths:** Resolved against the document's `file://` URI by `workspaceContext.resolveRelativePath` and read directly via `fs.readFile` — works offline out of the box.
- **Remote `http://` / `https://` URLs:** Fetched directly via `request-light` `xhr({ url, followRedirects: 5 })` with **no `trustedDomains` gate** and **no persistent disk cache across server restarts** (only `vscode-json-languageservice`'s in-memory `SchemaHandle` cache for the lifetime of the LSP process). Starting the editor offline cannot resolve any remote `"$schema"`.

#### 4. JSON Schema Draft 2020-12 Compatibility Audit of `schemas/hopper.v1.schema.json`

Auditing every key in `schemas/hopper.v1.schema.json` (generated by `z.toJSONSchema(HopperConfigSchema, { target: "draft-2020-12" })`) reveals exactly 14 JSON Schema keywords:

```text
$schema, additionalProperties, const, enum, items, maximum, minItems,
minimum, oneOf, pattern, properties, propertyNames, required, type
```

- **Zero Draft-2020-12-only keywords** (`$dynamicRef`, `$dynamicAnchor`, `prefixItems`, `unevaluatedProperties`, `$defs`) are used — every constraint lies strictly in the **Draft-07 ∩ Draft 2020-12** subset.
- Modern `vscode-json-languageservice` (`6.0.0-next.5`, PR `#337`) and JetBrains IDEs natively support Draft 2020-12; even older Draft-07-centric JSON language servers evaluate all 14 keywords accurately (though older VS Code builds pre-`6.0` may ignore or warn on the `2020-12` meta-schema URI itself).

---

### B.2 Live HTTP Header Verification for Hopper's Remote Schema URLs

Empirically verified via `curl -sI` on `2026-12-24`:

| URL | Status | Key HTTP headers | Observations |
| --- | --- | --- | --- |
| `https://raw.githubusercontent.com/robertsamarji/hopper/main/schemas/hopper.v1.schema.json` | **`200 OK`** | `cache-control: max-age=300`, strong `etag: "ad51d11a..."`, `content-type: text/plain; charset=utf-8`, `content-length: 80739`, `via: 1.1 varnish` (Fastly CDN) | Strong `ETag` enables `304 Not Modified` revalidation in VS Code and JetBrains; Fastly caches updates for up to 5 minutes (`max-age=300`). |
| `https://raw.githubusercontent.com/robertsamarji/hopper/v0.1.0-rc.3/schemas/hopper.v1.schema.json` | **`404 Not Found`** | `cache-control: max-age=300` | Illustrates pre-schema / unpublished tag `404` failure: `packages/cli/package.json` currently has `"version": "0.1.0"`, which has no `v0.1.0` tag yet. |
| `https://github.com/robertsamarji/hopper/releases/download/v0.1.0-rc.3/hopper.v1.schema.json` | **`404 Not Found`** | `cache-control: no-cache` | `.github/workflows/release.yml:297-303` uploads `schemas/hopper.v1.schema.json` as a GitHub Release asset on future `v*` tags; live release downloads return a `302` redirect to `objects.githubusercontent.com` (followed by `request-light`, but corporate proxies sometimes block `objects.githubusercontent.com` separately). |

---

### B.3 Comparison of `"$schema"` Options for Packaged Starter `hopper.json`

| Dimension | 1. Raw GitHub `main` URL (`.../main/schemas/hopper.v1.schema.json`) | 2. Release-tagged GitHub URL (`.../vX.Y.Z/schemas/hopper.v1.schema.json`) | 3. Local schema file (`./.hopper/hopper.v1.schema.json`) | 4. Omit `"$schema"` |
| --- | --- | --- | --- | --- |
| **VS Code default UX (1.109+)** | ⚠️ Blocked until user accepts one-time _"Configure Trusted Domains..."_ Quick Fix (`UntrustedSchemaError`). | ⚠️ Same Quick Fix; **repeats on every tag upgrade** if user chose _"Trust URI"_ instead of _"Trust Domain"_. | ✅ Works immediately out of the box (no trust prompt, works in untrusted workspaces). | ✅ No errors; ❌ no validation or completion unless user configures `json.schemas` manually. |
| **JetBrains IDEs UX** | ✅ Works automatically in trusted projects; 4h disk cache + offline fallback. | ✅ Works automatically in trusted projects (once tag exists); immutable cache hit. | ✅ Works immediately, even in untrusted projects and cold-start offline. | ❌ No validation or completion unless mapped manually in _JSON Schema Mappings_. |
| **Standalone JSON LSP (Neovim/Helix/Zed)** | ✅ Works online; ❌ fails offline (no persistent disk cache across restarts). | ✅ Works online (once tag exists); ❌ fails offline. | ✅ Works online and offline identically via `file://` `fs.readFile`. | ❌ No validation or completion. |
| **Offline & corporate proxy resilience** | ❌ VS Code throws without disk-cache fallback; standalone LSP has no disk cache; corporate MITM proxies may break TLS. | ❌ Same network/proxy failure modes as `main`. | ✅ **100% offline- and proxy-proof** (zero network requests). | ✅ Zero network requests. |
| **Dev / unreleased / prerelease builds** | ✅ Works today (`HTTP 200` on `main`). | ❌ **`404` trap:** fails whenever running from source (`bun run dev`), local `bun link`, or before a release tag is pushed. | ✅ Always matches the exact running binary (`serializeHopperConfigJsonSchema()` is already in `@hopper/core`). | ✅ Always valid. |
| **Schema drift & `v1` vs future `v2`** | **Low risk for breaking changes:** per [ADR-0001](../adr/0001-explicit-project-scoped-hopper-config.md), breaking changes bump to `version: 2` (`schemas/hopper.v2.schema.json`), so `hopper.v1.schema.json` on `main` never breaks valid v1 configs. Minor drift risk: an un-upgraded CLI binary could see a newly added optional v1 field offered by `main` before the user upgrades. | **Zero drift at scaffold time**, but becomes **stale in the opposite direction** after `hopper upgrade`: older pinned tag won't know about newly added additive v1 fields until users manually edit `"$schema"`. | **Exact binary match at scaffold time**, but goes stale after `hopper upgrade` unless regenerated by a command (e.g. `hopper setup` or a future refresh subcommand). | N/A — runtime validation via `HopperConfigSchema` is always exact for the installed binary. |
| **Target repo hygiene / git footprint** | ✅ Clean — single URL line in `hopper.json`. | ✅ Clean — single URL line in `hopper.json`. | ⚠️ **80.7 KB (1,862-line) generated JSON file** in the user's repo. Committing it adds diff noise on upgrades; `.gitignore`-ing it breaks `$schema` for teammates cloning the repo until they run Hopper locally. | ✅ Cleanest — zero extra keys or files. |
| **Security considerations** | Remote URL requires trusting `raw.githubusercontent.com` (domain-wide trust in VS Code would trust _all_ GitHub repos unless user trusts the specific URI/prefix; `main` branch compromise could serve altered schema metadata, though JSON Schema cannot execute code). | Immutable if tags are protected, though Git tags are mutable unless protected by GitHub Rulesets; `raw.githubusercontent.com` trust caveat still applies. | ✅ Zero third-party network surface; schema is generated deterministically from the signed/notarized local `hopper` binary. | ✅ Zero third-party network surface. |

### B.4 Future Option Worth Noting: SchemaStore Registration (`json.schemastore.org`)

Once Hopper reaches a public release, submitting `hopper.json` to [`SchemaStore/schemastore`](https://github.com/SchemaStore/schemastore) unlocks a unique sweet spot verified directly in VS Code and JetBrains source code:

1. `https://json.schemastore.org/` is **pre-trusted by default** in VS Code's `json.schemaDownload.trustedDomains` (`package.json:137`) — zero `UntrustedSchemaError` prompt.
2. `https://json.schemastore.org/` is the **only host** granted VS Code's **48-hour offline-safe disk cache** (`jsonClientMain.ts:161-170`).
3. JetBrains IDEs automatically match `hopper.json` via their built-in SchemaStore catalog even when `"$schema"` is omitted.

However, SchemaStore requires an upstream PR and cannot serve unreleased/dev schemas before publication, so it is a post-release enhancement rather than a replacement for deciding the starter config's `"$schema"` today.

### B.5 Decision Guidance for Map `#97`

- **If clean target repositories and minimal setup footprint are prioritized** (avoiding an 80 KB committed schema file in every user repo): use the **raw GitHub `main` URL** (`https://raw.githubusercontent.com/robertsamarji/hopper/main/schemas/hopper.v1.schema.json`) over a release-tagged URL — because `v1` vs `v2` filename separation (`hopper.v1.schema.json` vs `hopper.v2.schema.json`) already prevents breaking schema drift, while avoiding the `404` trap on dev/unreleased versions and VS Code per-tag trust churn. Document the one-time VS Code _"Configure Trusted Domains..."_ Quick Fix (and plan SchemaStore registration at release time).
- **If zero-prompt offline/enterprise IDE UX is prioritized** (never triggering VS Code's `UntrustedSchemaError` and working air-gapped out of the box): write a **local schema file** (`./.hopper/hopper.v1.schema.json`) generated directly via `@hopper/core`'s existing `serializeHopperConfigJsonSchema()` — explicitly accepting that it should be **committed** to the user's repository (not gitignored) so teammates get working validation on clone, and updated if the user re-scaffolds after a v1 additive schema change.
- **Avoid release-tagged GitHub URLs** (`vX.Y.Z`) as the default: they combine the remote-URL drawbacks (VS Code untrusted-domain error, offline failure, proxy issues) with dev-build `404`s and stale pins after `hopper upgrade`.

---

## Primary Sources

### Part A

- Bun Single-File Executables documentation (`oven-sh/bun`): [docs/compiler/executables.mdx](https://github.com/oven-sh/bun/blob/main/docs/compiler/executables.mdx) (`Embed assets & files` L764–831, `Embed text as a string` L903–916, `Embed directories` L964–1021, `Detecting standalone mode` L1023–1035, `Listing embedded files` L1037–1115)
- Bun Bundler Loaders documentation (`oven-sh/bun`): [docs/bundler/loaders.mdx](https://github.com/oven-sh/bun/blob/main/docs/bundler/loaders.mdx) (Import attributes & TS 7.1 note L14–30, `json` L66–109, `text` L288–323, `file` L570–605)
- Bun Runtime File Types documentation (`oven-sh/bun`): [docs/runtime/file-types.mdx](https://github.com/oven-sh/bun/blob/main/docs/runtime/file-types.mdx) (`md` default Markdown-to-HTML loader L346–360)
- Installed `@types/bun@1.4.5` (`bun-types@1.4.5`) declarations: `node_modules/.bun/bun-types@1.4.5/node_modules/bun-types/ts7.1/import-attributes.d.ts` (L1–87) and `package.json` (`typesVersions[">=7.1"]`, L5–11)
- Hopper repository build & compile sources: `package.json`, `packages/core/package.json`, `packages/core/tsconfig.json`, `packages/core/scripts/build.ts`, `packages/cli/tsconfig.json`, `packages/cli/scripts/build.ts`, `packages/cli/scripts/compile.ts`, `oxlint.config.ts`, `oxfmt.config.ts`, `.github/workflows/release.yml`

### Part B

- VS Code `json-language-features` (`microsoft/vscode`):
  - [extensions/json-language-features/client/src/jsonClient.ts](https://github.com/microsoft/vscode/blob/main/extensions/json-language-features/client/src/jsonClient.ts) (`handledSchemaProtocols: ['file']` L298, `VSCodeContentRequest` & trust checks L408–466, `UntrustedSchemaError` Quick Fix L536–548, `isTrusted` L715–745, `configureTrustedDomains` L747–817)
  - [extensions/json-language-features/client/src/node/jsonClientMain.ts](https://github.com/microsoft/vscode/blob/main/extensions/json-language-features/client/src/node/jsonClientMain.ts) (`retryTimeoutInHours` L84, ETag/304 & error throw L108–157, SchemaStore-only TTL bypass L160–172)
  - [extensions/json-language-features/client/src/node/schemaCache.ts](https://github.com/microsoft/vscode/blob/main/extensions/json-language-features/client/src/node/schemaCache.ts) (`JSONSchemaCache`, L23–147)
  - [extensions/json-language-features/client/src/utils/urlMatch.ts](https://github.com/microsoft/vscode/blob/main/extensions/json-language-features/client/src/utils/urlMatch.ts) (added in commit `067cb03d` / PR `#287639`, updated in `fb20064c` / PR `#336754`)
  - [extensions/json-language-features/package.json](https://github.com/microsoft/vscode/blob/main/extensions/json-language-features/package.json) (`json.schemaDownload.enable` & `json.schemaDownload.trustedDomains` defaults L122–149)
  - [extensions/json-language-features/server/src/jsonServer.ts](https://github.com/microsoft/vscode/blob/main/extensions/json-language-features/server/src/jsonServer.ts) (`workspaceContext.resolveRelativePath` L66–71)
  - [extensions/json-language-features/server/src/node/jsonServerMain.ts](https://github.com/microsoft/vscode/blob/main/extensions/json-language-features/server/src/node/jsonServerMain.ts) (standalone LSP `getHTTPRequestService` & `getFileRequestService`, L27–55)
- `microsoft/vscode-json-languageservice` (`6.0.0-next.5`): [src/services/jsonSchemaService.ts](https://github.com/microsoft/vscode-json-languageservice/blob/main/src/services/jsonSchemaService.ts) (Draft 2020-12 support L525–876, `getSchemaForResource` L1415–1422)
- JetBrains IntelliJ Platform (`JetBrains/intellij-community`):
  - [json/schema/src/com/jetbrains/jsonSchema/remote/JsonFileResolver.java](https://github.com/JetBrains/intellij-community/blob/master/json/schema/src/com/jetbrains/jsonSchema/remote/JsonFileResolver.java) (`resolveSchemaByReference` L79–92, `resolveAgainstFile` L127–142)
  - [json/schema/src/com/jetbrains/jsonSchema/remote/http/JsonSchemaFileCache.kt](https://github.com/JetBrains/intellij-community/blob/master/json/schema/src/com/jetbrains/jsonSchema/remote/http/JsonSchemaFileCache.kt) (disk cache L51–185, `contentTtl` / `errorTtl` 4h defaults L340–341, cache path L351)
  - [json/schema/src/com/jetbrains/jsonSchema/remote/http/JsonSchemaRemoteContentService.kt](https://github.com/JetBrains/intellij-community/blob/master/json/schema/src/com/jetbrains/jsonSchema/remote/http/JsonSchemaRemoteContentService.kt) (`isAllowed` & `TrustedProjects` L62–69, stale-while-revalidate & offline failure handling L79–111, L207–261)
- JSON Schema Draft 2020-12 Core Specification: [json-schema.org/draft/2020-12/json-schema-core](https://json-schema.org/draft/2020-12/json-schema-core)
- Hopper Schema & ADR sources: `packages/core/src/hopper-config-schema.ts`, `schemas/hopper.v1.schema.json`, `scripts/generate-schema.ts`, `docs/adr/0001-explicit-project-scoped-hopper-config.md`
