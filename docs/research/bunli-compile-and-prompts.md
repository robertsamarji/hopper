# Bunli Standalone Binary Compilation, Interactive Prompts, and `bun link` Development

> **Research ticket:** [#2](https://github.com/robertsamarji/hopper/issues/2)
> **Versions audited:** Bun `1.4.4`, `bunli@0.9.1`, `@bunli/core@0.9.1`, `@bunli/runtime@0.3.2`, `@bunli/tui@0.6.0`, `@bunli/test@0.6.0`, `@opentui/core@0.1.97`
> **Primary sources:** Installed package source/dist in `node_modules/` (repo root), Hopper workspace configs, official Bun CLI (`bun build --help`, `bun link --help`) & docs (`bun.com/docs`), and empirical verification runs on Bun `1.4.4`.

---

## Executive Summary

1. **Standalone binary compilation (`bunli build` vs `bun build --compile`):**
   - `bunli build` is a thin wrapper around `bun build --compile --target bun-<platform>` when `targets` is non-empty, and `Bun.build({ format: "esm" })` when `targets` is empty.
   - **Four active configuration bugs exist in the current repo:**
     1. Root `bunli.config.ts` points `build.entry` at `./packages/core/src/index.ts` (a library barrel with no `createCLI()`/`cli.run()`) and omits `linux-arm64` from `build.targets`.
     2. `packages/cli/package.json` runs `"build": "bunli build"` inside `packages/cli/`, where no `bunli.config.{ts,js,mjs}` exists — failing immediately with `ConfigNotFoundError` because `@bunli/core` only searches `process.cwd()` and ignores `package.json#bunli`.
     3. Listing `@bunli/core`, `@hopper/core`, or `@hopper/utils` in `external` breaks standalone executables at runtime (`Cannot find module '@hopper/core' from '/$bunfs/root/...'`). Workspace packages **must be bundled** (no `external`) for `--compile`.
     4. `@bunli/core` transitively pulls in `@opentui/core` (native Zig binaries per OS/CPU). Cross-compiling from one machine requires installing all target platform optional deps (`bun install --os '*' --cpu '*'`) or compiling natively per OS/arch in CI.
   - **Recommendation:** Fix root `bunli.config.ts` for `bunli generate` / `bunli dev`, and use a small Bun compile script calling `bun build --compile` (or `Bun.build({ compile })`) directly for release binaries so Hopper controls binary naming (`hopper` instead of `index`), disables `sourcemap`, and passes `--no-compile-autoload-dotenv --no-compile-autoload-bunfig`.
2. **Interactive prompts and masked/password secret input:**
   - **No external prompt library is needed.** `@bunli/core` injects a full `prompt` (`PromptApi`) and `spinner` session backed by `@bunli/runtime/prompt` into every command `handler({ prompt, spinner, ... })`.
   - `prompt.password(message, options?)` is built in, supports `validate` and Zod/Standard Schema `schema`, never logs secrets to prompt history, uses Unix `stty -echo` silent input on macOS/Linux TTYs (falling back to `*`-masked raw mode with `Ctrl+R` reveal if `stty` fails), and integrates with `@bunli/core`'s `PromptCancelledError` clean exit (`0`).
   - In non-interactive / CI / piped environments, `prompt.*` throws unless `fallbackValue` is passed; commands accepting secrets should accept flags, env vars, or stdin before falling back to `prompt.password()`.
3. **Local `bun link` development:**
   - In Bun `1.4.4`, `cd packages/cli && bun link` registers `@hopper/cli`, automatically `chmod +x`s the `bin` target, and symlinks `~/.bun/bin/hopper` — **only if the `bin` target file already exists on disk**.
   - Currently `packages/cli/package.json` sets `"bin": { "hopper": "./dist/index.js" }`, which does not exist pre-build, causing `bun link` to silently skip creating `~/.bun/bin/hopper`.
   - Pointing `"bin": { "hopper": "./src/index.ts" }` (for a private binary-distributed CLI) lets `cd packages/cli && bun link` run TypeScript directly across `@hopper/core` and `@hopper/utils` (via their `"bun": "./src/index.ts"` export condition) from any directory with zero rebuild loop.

---

## 1. Standalone Binary Compilation: `bunli build` vs `bun build --compile`

### 1.1 How `bunli build` works under the hood

Inspecting `node_modules/bunli/dist/cli.js` (lines 3–8) and `node_modules/@bunli/core/src/config-loader.ts` (lines 22–65) reveals the exact pipeline executed by `bunli build`:

1. **Dependency & config lookup:**
   - Checks that `<cwd>/node_modules` exists (`bunli/dist/cli.js:3`).
   - Calls `loadConfig()` from `@bunli/core/src/config-loader.ts:23-56`, which checks **only** `path.join(process.cwd(), name)` for `bunli.config.ts`, `bunli.config.js`, or `bunli.config.mjs`. It does **not** walk up parent directories and does **not** read a `"bunli"` field from `package.json`.
2. **Entry resolution & codegen:**
   - Resolves `entry` via `--entry` flag → `config.build.entry` → auto-detection (`src/cli.ts`, `src/index.ts`, etc., or `package.json#bin`).
   - Runs `@bunli/generator` to regenerate `./.bunli/commands.gen.ts` before every build (`bunli/dist/cli.js:4`).
3. **Mode selection (`targets` non-empty vs empty):**
   - **Standalone executable mode** (triggered whenever `--targets` or `config.build.targets` is non-empty; `bunli/dist/cli.js:4-6`):
     - Rejects multiple entries (`Compiled builds only support a single entry file`).
     - Expands `"all"` → `["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "windows-x64"]` and `"native"` → ``[`${process.platform}-${process.arch}`]``.
     - Runs an OpenTUI optional-dep pre-check (see [§1.4](#14-cross-compilation-and-the-opentuicore-native-dependency-gotcha)).
     - For each target `S`, derives binary name `C = path.basename(entry, path.extname(entry))` and shells out to:
       ```bash
       bun build <entry> --compile --outfile <outfile> --target bun-<S> \
         [--minify] [--sourcemap] [--bytecode] [--external <pkg> ...]
       ```
       (`bunli/dist/cli.js:5`, reading `external` only from `config.build.external`).
     - When `config.build.compress` is `true` and `targets.length > 1`, creates `<outdir>/<target>.tar.gz` and deletes the uncompressed target directory (`bunli/dist/cli.js:6`).
   - **JS bundle mode** (when `targets` is empty; `bunli/dist/cli.js:6-8`):
     - Calls `Bun.build({ entrypoints, outdir, target: flags.runtime || "bun", format: "esm", minify, sourcemap, external: config.build.external || [], plugins: [bunliCodegenPlugin(...)] })`.
     - Prepends `#!/usr/bin/env bun` (or `node`) and runs `chmod +x` on emitted `.js` files.

### 1.2 Mismatches in Hopper's current repository setup

Auditing `bunli.config.ts`, `packages/cli/package.json`, `packages/core/package.json`, and `packages/utils/package.json` shows four concrete mismatches:

| Location | Current configuration | What actually happens |
| --- | --- | --- |
| `bunli.config.ts:15-16` | `entry: "./packages/core/src/index.ts"`, `outdir: "./packages/core/dist"` | Compiles the library barrel (`packages/core/src/index.ts`), which only re-exports `processCommand` and `analyzeCommand` and never calls `createCLI()` or `cli.run()`. The actual CLI entrypoint is `./packages/cli/src/index.ts`. |
| `bunli.config.ts:17` | `targets: ["darwin-arm64", "darwin-x64", "linux-x64", "windows-x64"]` | Missing `linux-arm64`; includes `windows-x64`. |
| `packages/cli/package.json:13` | `"scripts": { "build": "bunli build" }` | When run inside `packages/cli` (including via `turbo run build`), fails immediately with `Error: No configuration file found. Please create one of: bunli.config.ts, bunli.config.js, bunli.config.mjs` (verified empirically). |
| `packages/cli/package.json:31-39` | `"bunli": { "entry": "./src/index.ts", "outDir": "./dist", "external": ["@bunli/core", "@hopper/core", "@hopper/utils"] }` | **Dead config** — ignored by `bunli@0.9.1`. Worse, if migrated into `bunli.config.ts#build.external`, it breaks standalone binaries (see §1.3). |

### 1.3 Workspace package bundling vs `external`

Both `@hopper/core` (`packages/core/package.json:10-16`) and `@hopper/utils` (`packages/utils/package.json:10-16`) declare Bun-first conditional exports:

```json
"exports": {
  ".": {
    "bun": "./src/index.ts",
    "types": "./dist/index.d.ts",
    "import": "./dist/index.js"
  }
}
```

Bun's bundler resolves workspace packages through the `"bun"` export condition directly to TypeScript source without needing prior `dist/` builds of `@hopper/core` or `@hopper/utils`.

**Empirical verification on Bun `1.4.4` (macOS x64):**

1. **Bundled (no `--external`):**
   ```bash
   bun build ./packages/cli/src/index.ts --compile --outfile /tmp/hopper-native-test
   # [208ms] bundle 284 modules
   # [576ms] compile /tmp/hopper-native-test (101M)
   (cd /tmp && /tmp/hopper-native-test --version)
   # hopper v0.1.0
   ```
   Runs cleanly from `/tmp` with zero `node_modules` and no `bunli.config.ts`.
2. **With `--external @hopper/core`:**
   ```bash
   bun build ./packages/cli/src/index.ts --compile --external @hopper/core --outfile /tmp/hopper-ext-test
   (cd /tmp && /tmp/hopper-ext-test --version)
   # error: Cannot find module '@hopper/core' from '/$bunfs/root/hopper-ext-test'
   ```
   Per official Bun documentation (`bun.com/docs/bundler/executables`), `--external` leaves bare specifiers unresolved in the virtual `/$bunfs` filesystem to be loaded from a runtime `node_modules` tree next to the binary.

**Rule for Hopper:** Never put `@bunli/core`, `@hopper/core`, or `@hopper/utils` in `external` when compiling standalone binaries. Only truly external runtime-loaded native addons (none currently needed by Hopper) belong in `external`.

### 1.4 Cross-compilation and the `@opentui/core` native dependency gotcha

Bun `1.4.4` natively supports cross-compiling single-file executables via `--target=bun-<os>-<arch>` for all four macOS/Linux targets:
- `bun-darwin-arm64` (Apple Silicon)
- `bun-darwin-x64` (Intel macOS)
- `bun-linux-x64` (or `bun-linux-x64-musl` for Alpine/musl)
- `bun-linux-arm64` (or `bun-linux-arm64-musl`)

However, **Bunli introduces an important native-dependency constraint**:
- `@bunli/core@0.9.1` unconditionally imports `@bunli/runtime/prompt` (`@bunli/core/src/cli.ts:2`).
- `@bunli/runtime@0.3.2` depends on `@opentui/core@0.1.97` (`@bunli/runtime/package.json:60`), which ships a native Zig core across per-platform `optionalDependencies`:
  `@opentui/core-darwin-arm64`, `@opentui/core-darwin-x64`, `@opentui/core-linux-x64`, `@opentui/core-linux-arm64`, `@opentui/core-win32-x64`, `@opentui/core-win32-arm64` (`@opentui/core/package.json:70-75`).
- On a single-arch machine, default `bun install` installs only the host platform's `@opentui/core-<os>-<arch>`. Running `bunli build` from repo root on macOS x64 targeting `darwin-arm64` failed empirically with:
  ```text
  11796 | var module = await import(`@opentui/core-${process.platform}-${process.arch}/index.ts`);
  error: Could not resolve: "@opentui/core-darwin-arm64/index.ts". Maybe you need to "bun install"?
  ```
- **Secondary `bunli build` quirk:** `bunli/dist/cli.js:4` attempts a friendly pre-check via `createRequire(import.meta.url).resolve("@opentui/core/package.json", { paths: [process.cwd()] })`. Under Bun's isolated `node_modules/.bun` layout, `@opentui/core` is a transitive dependency not hoisted to root `node_modules/`, so the pre-check returns `false` and the raw bundler error surfaces instead.
- **Binary size note:** Because `@opentui/core` (native library + tree-sitter wasm + yoga + react + jimp) is pulled into the bundle graph, a compiled Bunli CLI binary is ~101 MB (verified empirically on `darwin-x64`).

**Two clean ways to cross-compile:**
1. **Single-host cross-compilation (CI or local release):** Install all target optional packages first using Bun's OS/CPU flags (`bun link --help` / `bun install`):
   ```bash
   bun install --os '*' --cpu '*'
   ```
   (or per-target `bun install --os linux --cpu arm64`, etc.), then compile each `--target=bun-<os>-<arch>`.
2. **Per-platform CI matrix (simplest & cleanest for native deps + code signing):** Build on `macos-latest` (`darwin-arm64`), `macos-15-intel` or cross-compile (`darwin-x64`), `ubuntu-latest` (`linux-x64`), and `ubuntu-24.04-arm` (`linux-arm64`) with native `bun install` per runner.

### 1.5 Additional `bunli build` vs direct `bun build --compile` trade-offs

| Aspect | `bunli build --targets ...` | Direct `bun build --compile` / `Bun.build({ compile })` |
| --- | --- | --- |
| Binary filename (multi-target) | Derived from `path.basename(entry)` (`index`, **not** `hopper`), unless `--outfile` is passed per single-target call (`bunli/dist/cli.js:5`). | Explicit `--outfile dist/hopper-darwin-arm64` (or `dist/darwin-arm64/hopper`). |
| Sourcemaps | `bunliConfigSchema` defaults `build.sourcemap` to `true` (`@bunli/core/src/config.ts:70`), emitting a ~5.4 MB `.map` next to the binary unless explicitly `sourcemap: false`. | Off by default unless `--sourcemap` is passed. |
| Runtime `.env` / `bunfig.toml` autoload | **Not configurable.** Bun `1.4.4` defaults `--compile-autoload-dotenv` and `--compile-autoload-bunfig` to `true` (`bun build --help`), meaning a standalone CLI invoked inside another repo will auto-load that repo's `.env` and `bunfig.toml`! | Supports `--no-compile-autoload-dotenv --no-compile-autoload-bunfig` (highly recommended for a standalone CLI). |
| Typegen (`commands.gen.ts`) | Runs `@bunli/generator` automatically before building. | Run `bunli generate` separately (already wired to root `postinstall`). |

**Runtime config isolation caveat (`@bunli/core/src/cli.ts:150-182`):**
`createCLI(configOverride)` always calls `loadConfigResult(process.cwd())` first.
- Because `packages/cli/src/index.ts:6-10` provides inline `{ name, version, description }`, `hasUsableInlineOverride` is `true`, so a compiled binary does **not** throw `ConfigNotFoundError` when run outside the repo (verified in `/tmp`).
- However, line 181 merges `plugins: configOverride?.plugins || loadedConfig.plugins || []`. Explicitly passing `plugins: []` (or Hopper's own plugin array) in `createCLI(...)` prevents accidentally loading plugins if `hopper` is invoked inside another Bunli project's directory that contains a `bunli.config.ts`.

### 1.6 Recommended compilation architecture for Hopper

- **Keep root `bunli.config.ts`** fixed to `commands: { entry: "./packages/cli/src/index.ts", directory: "./packages/core/src/commands" }`, `build.entry: "./packages/cli/src/index.ts"`, `build.outdir: "./packages/cli/dist"`, `build.targets: ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"]`, `build.sourcemap: false`, and **no** `external` entries for workspace packages or `@bunli/core`.
- **Remove** the dead `"bunli"` block from `packages/cli/package.json`.
- **For standalone release binaries**, invoke `bun build --compile` (or `Bun.build({ compile: ... })`) directly from a small build script (e.g., `packages/cli/scripts/build.ts` or root `scripts/compile.ts`) with `--minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig`, explicit `--target=bun-<os>-<arch>`, and explicit `--outfile` naming `hopper`.

---

## 2. Interactive Prompts & Masked/Password Secret Input

### 2.1 Built-in `PromptApi` injected into every command handler

**No external prompt library (`@clack/prompts`, `inquirer`, or custom `node:readline`) is needed.**

On every command invocation, `@bunli/core/src/cli.ts:803, 862-880` creates a per-command `PromptSession` via `createPromptSession()` from `@bunli/runtime/prompt` and passes `prompt` and `spinner` directly into `handler({ prompt, spinner, colors, terminal, signal, agent, ... })`, automatically disposing the session and restoring terminal modes in `finally` (`@bunli/core/src/cli.ts:961-969`).

Full `PromptApi` surface (`@bunli/runtime/src/prompt/index.ts:2410-2432`):

| Method | Signature / Key Options | Renderer / Implementation |
| --- | --- | --- |
| `prompt(...)` / `prompt.text(...)` | `(message, { default?, placeholder?, validate?, schema?, multiline?, charLimit?, height?, mode?, fallbackValue? }) => Promise<T>` | OpenTUI `TextPromptView` (`@opentui/react`) |
| **`prompt.password(...)`** | **`(message, { validate?, schema?, mode?, fallbackValue? }) => Promise<T>`** | **Native TTY `stty -echo` + `readline/promises`, fallback to raw-mode `*` mask with `Ctrl+R` reveal** |
| `prompt.confirm(...)` | `(message, { default?, affirmativeLabel?, negativeLabel?, timeout?, mode?, fallbackValue? }) => Promise<boolean>` | OpenTUI `ConfirmPromptView` (`y`/`n` + arrows) |
| `prompt.select(...)` | `(message, { options, default?, hint?, mode?, fallbackValue? }) => Promise<T>` | OpenTUI `SelectPromptView` |
| `prompt.multiselect(...)` | `(message, { options, min?, max?, initialValues?, ordered?, height?, mode?, fallbackValue? }) => Promise<T[]>` | OpenTUI `MultiSelectPromptView` (`Space` toggle, `Ctrl+A` all) |
| `prompt.filter(...)` | `(message, { options, placeholder?, prompt?, multiple?, limit?, fuzzy?, reverse?, selectIfOne?, height?, mode?, fallbackValue? }) => Promise<T \| T[]>` | OpenTUI `FilterPromptView` (fuzzy search via `fuse.js`) |
| `prompt.pager(...)` | `(content, { title?, showLineNumbers?, height?, width? }) => Promise<void>` | OpenTUI `PagerPromptView` (vim keys + `/` search) |
| `prompt.group(...)` | `(steps: Record<string, () => Promise<unknown>>)` | Sequential typed prompt runner |
| Chrome & status helpers | `prompt.intro`, `prompt.outro`, `prompt.note`, `prompt.log.{info,success,warn,error}`, `prompt.cancel`, `prompt.isCancel`, `prompt.spinner` | Session history + status line |

All text and password prompts natively support **Standard Schema** (`schema: z.string().min(1)`) as well as synchronous `validate: (input) => boolean | string` (`@bunli/runtime/src/prompt/index.ts:1637-1727`).

### 2.2 Exact behavior of `prompt.password()` for secrets

Verified directly from `@bunli/runtime/src/prompt/index.ts:890-1035, 1424-1439, 1691-1727, 2022-2030`:

- **API shape:** First argument is `message: string`, second is optional `PromptOptions` (`validate`, `schema`, `mode`, `fallbackValue`). There is **no** `mask` option on `PromptOptions` (secondary docs/summaries that show `prompt.password({ message, mask })` are inaccurate for `@bunli/runtime@0.3.2`).
- **No history leakage:** `sessionPassword` (`index.ts:2022-2030`) flushes pending OpenTUI history to stdout and delegates to `password()` directly — it never renders the secret through OpenTUI and never appends the secret to session history.
- **macOS / Linux TTY behavior (`askPasswordNoEcho`, `index.ts:959-1035`):**
  1. Disables terminal echo via `stty -echo` (trying inherited stdin, then `stty -f /dev/tty -echo` on macOS or `stty -F /dev/tty -echo` on Linux, then `sh -lc "stty -echo < /dev/tty"`).
  2. Reads input via `node:readline/promises` with `terminal: false` — **nothing is echoed** (standard Unix `sudo`/`ssh` no-echo UX).
  3. Always restores `stty echo` in `finally` and handles `SIGINT` cleanly via `AbortController`.
- **Fallback masked behavior (`askPasswordWithReveal`, `index.ts:890-957`):**
  - Used automatically if `stty -echo` fails (e.g., Windows or restricted PTYs). Uses `emitKeypressEvents` + `stdin.setRawMode(true)`, displays `*` per character, and supports `Ctrl+R` to toggle reveal, `Backspace`/`Delete`, `Enter`, and `Esc`/`Ctrl+C` to cancel.
- **Cancellation:** Pressing `Esc` or `Ctrl+C` throws `PromptCancelledError`. `@bunli/core/src/cli.ts:927-932` intercepts `PromptCancelledError`, sets `process.exitCode = 0`, disposes the prompt session, resets terminal focus/mouse modes, and exits gracefully.
- **Non-interactive / CI / piped stdin behavior (`index.ts:227-285`):**
  - `canPrompt(mode)` requires `process.stdin.isTTY && process.stdout.isTTY && !isCI` (setting `mode: "interactive"` skips the `isCI` check, but still requires both TTYs).
  - If non-interactive and `fallbackValue` is undefined, `prompt.password()` throws:
    `Error: Prompt requires an interactive terminal. Provide fallbackValue for non-interactive environments.`
  - **Design implication for Hopper:** Any command that prompts for credentials (e.g., PATs, API keys, OAuth secrets) should accept non-interactive alternatives first (flag, env var, or `--token-stdin` reading from `process.stdin` when `!process.stdin.isTTY`) and only call `prompt.password(...)` when interactive.
- **Testing:** `@bunli/test` exports `mockPromptResponses()` and `mockInteractive()` (`@bunli/test/dist/helpers.d.ts:12-34`), and `@bunli/runtime/prompt` exports `__setPromptRuntimeForTests()` (`index.ts:1593-1603`) for deterministic prompt unit tests without a TTY.
- **Rich TUI option (if ever needed):** Commands can also define a `render` function alongside `handler` (`@bunli/core/src/types.ts:138-156`), using `@bunli/tui` components over `@opentui/react` (`command.render` runs automatically on interactive non-CI terminals unless `--format` is passed).

```ts
// Verified usage pattern in a Bunli command handler (@bunli/core@0.9.1)
handler: async ({ flags, prompt, terminal }) => {
  const token =
    flags.token ??
    process.env.HOPPER_TOKEN ??
    (terminal.isInteractive
      ? await prompt.password("Enter GitHub token:", {
          schema: z.string().min(1, "Token cannot be empty"),
        })
      : undefined);

  if (!token) {
    throw new Error("Provide a token via --token, HOPPER_TOKEN, or an interactive terminal.");
  }
}
```

---

## 3. Local `bun link` Development with `packages/cli`

### 3.1 How `bun link` handles `bin` entries in Bun `1.4.4`

Empirically verified on Bun `1.4.4` using an isolated `BUN_INSTALL` directory:

1. Running `bun link` inside a package directory (`cd packages/cli && bun link`):
   - Creates a global symlink `$BUN_INSTALL/install/global/node_modules/@hopper/cli -> <repo>/packages/cli`.
   - For each entry in `package.json#bin`, **if and only if the target file exists on disk**:
     - Runs `chmod +x` on the target file automatically (`-rw-r--r--` → `-rwxr-xr-x`).
     - Creates an executable symlink `$BUN_INSTALL/bin/<bin-name> -> ../install/global/node_modules/<pkg>/<bin-path>` (typically `~/.bun/bin/hopper`).
   - Unregister with `cd packages/cli && bun unlink`.
   - Requires `~/.bun/bin` (from `bun pm bin -g`) in `$PATH`.
2. **Critical gotcha with Hopper's current `packages/cli/package.json`:**
   - Currently `"bin": { "hopper": "./dist/index.js" }` (`packages/cli/package.json:7-9`).
   - When `./dist/index.js` does not exist, running `cd packages/cli && bun link` prints `Success! Registered "@hopper/cli"` **but silently skips creating `~/.bun/bin/hopper`** (verified empirically: `$BUN_INSTALL/bin` remained completely empty).

### 3.2 Clean local dev workflow for this monorepo

1. **Recommended for a private / binary-distributed CLI (`@hopper/cli`):**
   - Point `packages/cli/package.json` directly at TypeScript source:
     ```json
     "bin": {
       "hopper": "./src/index.ts"
     }
     ```
   - `packages/cli/src/index.ts` already begins with `#!/usr/bin/env bun` (line 1) and passes inline `{ name, version, description }` to `createCLI()`.
   - When invoked as `hopper` from **any** working directory (e.g., `/tmp` or a user's project repo), Bun follows the symlink to `<repo>/packages/cli/src/index.ts`, resolves `@hopper/core` and `@hopper/utils` through `packages/cli/node_modules` workspace symlinks to their `"bun": "./src/index.ts"` exports, and runs live TypeScript changes with **zero build step** (empirically verified: `(cd /tmp && bun <repo>/packages/cli/src/index.ts --version)` → `hopper v0.1.0`).
   - One-time developer setup:
     ```bash
     bun install
     cd packages/cli && bun link
     ```
     (Or run `bun run --filter @hopper/cli dev` / `bun packages/cli/src/index.ts` without global linking.)
2. **If `@hopper/cli` is ever published to npm:**
   - Keep `"bin": { "hopper": "./dist/index.js" }` (or override via `publishConfig.bin`), fix `packages/cli`'s JS build so `./dist/index.js` is built first, and require running the build before `bun link` (and avoid marking unpublished `@hopper/*` packages as `external` in the published bundle).

---

## Sources Cited

- `bunli.config.ts` (Hopper repo root, lines 1–38)
- `packages/cli/package.json` (lines 1–40), `packages/cli/src/index.ts` (lines 1–22)
- `packages/core/package.json` (lines 1–34), `packages/core/src/index.ts` (lines 1–3)
- `packages/utils/package.json` (lines 1–28)
- `node_modules/bunli/dist/cli.js` (`bunli@0.9.1`, lines 1–15 — `build` & `dev` command implementations)
- `node_modules/@bunli/core/src/config.ts` (`@bunli/core@0.9.1`, lines 52–200 — `bunliConfigSchema`)
- `node_modules/@bunli/core/src/config-loader.ts` (`@bunli/core@0.9.1`, lines 22–65 — `loadConfigResult`)
- `node_modules/@bunli/core/src/cli.ts` (`@bunli/core@0.9.1`, lines 141–208, 803–970 — `createCLI`, `PromptSession`, `PromptCancelledError`)
- `node_modules/@bunli/core/src/types.ts` (`@bunli/core@0.9.1`, lines 73–74, 190–224 — `HandlerArgs`, `PromptApi`)
- `node_modules/@bunli/runtime/src/prompt/index.ts` (`@bunli/runtime@0.3.2`, lines 21–88, 223–315, 833–1035, 1405–1757, 1964–2432 — `PromptApi`, `askPasswordNoEcho`, `askPasswordWithReveal`, `createPromptSession`)
- `node_modules/@bunli/runtime/package.json` (`@bunli/runtime@0.3.2`, lines 59–80 — `@opentui/core` dependency)
- `node_modules/@opentui/core/package.json` (`@opentui/core@0.1.97`, lines 65–76 — platform `optionalDependencies`)
- `node_modules/@bunli/test/dist/helpers.d.ts` (`@bunli/test@0.6.0`, lines 1–54 — `mockPromptResponses`, `mockInteractive`)
- Bun `1.4.4` CLI (`bun build --help`, `bun link --help`) and official documentation:
  - Single-file executables: <https://bun.com/docs/bundler/executables>
  - `bun link`: <https://bun.com/docs/cli/link>
- Bunli repository: <https://github.com/AryaLabsHQ/bunli>
