# Research: Bunli and OpenTUI Capabilities with `bun build --compile`

- **Ticket**: [#56 — Research Bunli and OpenTUI capabilities with `bun build --compile`](https://github.com/robertsamarji/hopper/issues/56)
- **Map**: [#55 — Spec `hopper issue <n>` and run history](https://github.com/robertsamarji/hopper/issues/55)
- **Scope**: Installed Hopper dependencies (`@bunli/core@0.9.1`, `@bunli/runtime@0.3.2`, `@bunli/tui@0.6.0`, `@opentui/core@0.1.97`, `@opentui/react@0.1.97`, `bun@1.5.0`), Hopper's build/release pipeline (`packages/cli/scripts/compile.ts`, `.github/workflows/release.yml`, `packages/cli/entitlements.plist`), and upstream OpenTUI (`0.9.x`) and Bun standalone executable docs.

---

## Executive Summary

**Hopper's compiled binaries already embed `@opentui/core@0.1.97` and `@opentui/react@0.1.97` today.** `@bunli/core@0.9.1` depends directly on `@bunli/runtime@^0.3.2`, whose prompt runtime (`@bunli/runtime/prompt`) and TUI command runner (`@bunli/runtime/renderer`) statically import `@opentui/core@0.1.97` and `@opentui/react@0.1.97`.

Consequently:

1. **No-new-deps capability**: `@bunli/core@0.9.1` already provides interactive `text` (single/multiline), `password`, `confirm`, `select`, `multiselect`, fuzzy `filter`, scrollable `pager`, and `spinner` via `handler({ prompt, spinner })`—*and* already wires `defineCommand({ render })` for OpenTUI React views. However, `prompt.select` does **not** scroll/paginate long lists, and `prompt.pager` lacks a non-TTY guard.
2. **Cross-compilation reality**: `@opentui/core` relies on a native Zig shared library (`libopentui.dylib` / `libopentui.so`) loaded via `bun:ffi` `dlopen()` from OS/CPU-scoped `optionalDependencies`. Cross-compilation via `bun build --compile --target=...` works **only when the target's `@opentui/core-<os>-<cpu>` optional package is installed** (`bun install --os <os> --cpu <cpu>` or `--os="*" --cpu="*"`). Hopper's GitHub Actions release workflow (`.github/workflows/release.yml`) **already handles all four targets cleanly** (native Linux x64/arm64 + native macOS arm64 + `--os darwin --cpu x64` cross-compile + macOS hardened-runtime `disable-library-validation` entitlement). Only local `bun run build:binary --all` on macOS lacks an optional-dep preinstall step.
3. **Binary size & runtime tradeoffs**: The ~69–82 MB compressed binary footprint is **already paid** in `v0.1.0-rc.3`; adopting `command.render` or `@bunli/tui@0.6.0` adds **< 0.5 MB uncompressed** (~428 KB JS/TSX). Any TUI command must provide a dual `render` + `handler` (plus explicit `stdin.isTTY` and `prompt.pager` guards) for piped/CI safety and must exit cleanly via `useRuntime().exit()` to restore terminal state.

---

## 1. Interactive Capabilities Already Shipped in `@bunli/core@0.9.1`

### Dependency Architecture

Inspecting `bun.lock` and the installed packages confirms that `@bunli/core@0.9.1` is **not** OpenTUI-free:

- `@bunli/core@0.9.1` depends on `@bunli/runtime@^0.3.2` (`bun.lock`, `node_modules/@bunli/core/package.json`).
- `@bunli/core/src/cli.ts` statically imports `createPromptSession` from `@bunli/runtime/prompt` and `runTuiRender` from `./runtime/tui-render.js` → `@bunli/runtime/renderer` (`node_modules/@bunli/core/src/cli.ts`, `node_modules/@bunli/core/src/runtime/tui-render.ts`).
- `@bunli/runtime@0.3.2` depends on `@opentui/core@0.1.97`, `@opentui/react@0.1.97`, and `fuse.js@^7.1.0`, and statically imports `createCliRenderer` from `@opentui/core` and `createRoot` from `@opentui/react` (`node_modules/@bunli/runtime/package.json`, `src/renderer.tsx`, `src/prompt/runtime/open-tui-session.tsx`).
- Every prompt except `prompt.password` runs on an `OpenTuiRendererSession` created with `screenMode: "main-screen"`, `consoleMode: "disabled"`, `externalOutputMode: "passthrough"`, `useMouse: false` (`@bunli/runtime/src/prompt/runtime/open-tui-session.tsx`).

### Primitives Available Today via `handler({ prompt, spinner, ... })`

All of the following are injected into every `@bunli/core` command handler with **zero new packages** (`@bunli/core/src/types.ts`, `@bunli/runtime/src/prompt/index.ts`, `@bunli/runtime/src/prompt/views/open-tui-prompt-views.tsx`):

| Primitive | Capabilities | Scrolling / Pagination | Non-TTY Guard |
| --- | --- | --- | --- |
| `prompt` / `prompt.text` | Single-line `<input>` or multiline `<textarea>` (`multiline`, `charLimit`, `height`, `placeholder`, `default`, `validate`, StandardSchema `schema`). Note: `.agents/skills/bunli/references/utils/prompts.md` says multiline is unwired, but `@bunli/runtime@0.3.2` *does* wire `<textarea>` in `TextPromptView`. | `textarea` box height (default `7`) | Yes (`assertInteractiveOrFallback`) |
| `prompt.password` | Native `stty -echo` + `readline` (falls back to raw-mode `*` masking with `Ctrl+R` reveal); no OpenTUI renderer spawned. | N/A | Yes (`assertInteractiveOrFallback`) |
| `prompt.confirm` | Arrow keys or `y`/`n` shortcuts, custom `affirmativeLabel`/`negativeLabel`, optional `timeout` (seconds). | N/A | Yes (`assertInteractiveOrFallback`) |
| `prompt.select` | Vertical single-choice list with `Up`/`Down`/`j`/`k`, disabled items, `hint`, `default`. | **No scrolling/windowing.** Renders every item via `<Menu>` (`@bunli/runtime/src/components/menu.tsx`), so long lists overflow small terminals. | Yes (`assertInteractiveOrFallback`) |
| `prompt.multiselect` | Checkbox list (`Space` toggle, `Ctrl+A` toggle all, `Up`/`Down`/`j`/`k`, `min`/`max`, `ordered`, `initialValues`). | **Yes** — centered slice windowing via `height` (default `10`). | Yes (`assertInteractiveOrFallback`) |
| `prompt.filter` | Searchable list backed by `fuse.js` (`fuzzy: true` default, or substring), single or `multiple` (`Tab` toggle, `limit`), `reverse`, `selectIfOne`. | **Yes** — centered slice windowing via `height` (default `10`). | Yes (`assertInteractiveOrFallback`) |
| `prompt.pager` | Bordered `<scrollbox>` text viewer: `j`/`k`/arrows, `d`/`u`/`Ctrl+D`/`Ctrl+U` (quarter-document jumps), `g`/`G`/`Home`/`End`, `/` substring search + `n`/`Shift+N` match cycling, `showLineNumbers`, `title`, `height`/`width`, `q`/`Esc` quit. | **Yes** — OpenTUI `<scrollbox scrollY>`. | **No!** Omits `assertInteractiveOrFallback` (`prompt/index.ts` lines 1820–1828, 2175–2188). |
| `prompt.group` | Sequential multi-step prompt runner returning a typed object. | Per step | Per step |
| `prompt.intro` / `outro` / `note` / `log.*` / `cancel` | Framed intro/outro, boxed notes with automatic `key: value` alignment, styled info/success/warn/error lines. | Static stdout/history | Plain ASCII fallback when `!stdout.isTTY` |
| `spinner` | `line` / `dots` / `braille` animations, `showTimer`, `start` / `update` / `succeed` / `fail` / `warn` / `info` / `stop`. | Single status line | Graceful `console.log` fallback when `!stdout.isTTY` |

In addition, `@bunli/core@0.9.1` already provides:
- **Built-in structured output & agent detection**: global `--format json|yaml|md|toon`, `agent` (`!stdout.isTTY`), `terminal` (`width`, `height`, `isInteractive`, `isCI`, `supportsColor`, `supportsMouse`), `output(data)`, and `outputPolicy` (`@bunli/core/src/global-flags.ts`, `src/output/policy.ts`, `src/cli.ts`).
- **Built-in `command.render` hook**: `defineCommand({ handler, render, tui: { renderer: { bufferMode } } })` is already wired in `@bunli/core@0.9.1` to mount OpenTUI React JSX via `@bunli/runtime/renderer` (`@bunli/core/src/cli.ts`, `@bunli/runtime/src/renderer.tsx`).

### What Adding `@bunli/tui@0.6.0` (or Direct OpenTUI JSX) Adds

`@bunli/core`'s prompt API is sequential and single-widget: you can prompt → pick a run → open a read-only `prompt.pager`, but you **cannot** build an interactive multi-pane viewer (e.g., collapsible/expandable Steps & Outcome Handlers, master-detail run list + output pane, live multi-step pipeline dashboard, or keyboard-driven deletion modal inside a viewer) with `prompt.*` alone.

- **`@bunli/tui@0.6.0`** (already in `bun.lock` as a devDependency of `bunli@0.9.1`) adds React TUI components built on `@opentui/react`: `ScrollPanel`, `SidebarLayout`, `NavList`, `DataTable`, `Tabs`, `Modal`, `Pager`, `Filter`, `Choose`, `Menu`, `CommandPalette`, `ProgressBar`, `Spinner`, `Badge`, `Alert`, `KeyValueList`, `Stat`, `EmptyState`, `Panel`, `Card`, `Stack`, `Grid`, `Form`, `SchemaForm` (`node_modules/@bunli/tui/src/components/index.ts`).
- **Peer dependency note**: Using `command.render` or `@bunli/tui` directly in Hopper requires adding `react` (`^19.2.4`) and configuring JSX (`/** @jsxImportSource @opentui/react */` or `jsxImportSource`) in the CLI/core package (`@bunli/tui/package.json`, `@bunli/runtime/package.json`).

---

## 2. Native/Zig/FFI Architecture and `bun build --compile` Cross-Compilation

### How `@opentui/core` Loads Native Code

`@opentui/core` is a TypeScript wrapper over a **native Zig rendering engine** loaded via **`bun:ffi` `dlopen()`** (`node_modules/@opentui/core/package.json`, `index-kgg0v67t.js` lines 11795–11875):

1. Prebuilt shared libraries (`libopentui.dylib` on macOS, `libopentui.so` on Linux, `opentui.dll` on Windows) are distributed as OS/CPU-scoped `optionalDependencies`:
   - `@opentui/core@0.1.97` ships 6 packages: `darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, `win32-arm64`, `win32-x64` (`bun.lock` lines 263–276).
   - Newer OpenTUI (`0.9.x`, documented in `.agents/skills/opentui/docs/getting-started/runtime-support.mdx`) expands this to 8 packages by adding `linux-x64-musl` and `linux-arm64-musl`.
2. Each platform package's entry point uses Bun's file-asset import attribute (`node_modules/@opentui/core-darwin-x64/index.ts`):
   ```ts
   const module = await import("./libopentui.dylib", { with: { type: "file" } });
   export default module.default;
   ```
3. `@opentui/core@0.1.97` dynamically resolves the platform package at runtime/bundle time (`index-kgg0v67t.js` lines 11796–11803):
   ```js
   var module = await import(`@opentui/core-${process.platform}-${process.arch}/index.ts`);
   ```
   When compiled with `bun build --compile`, Bun embeds the `.dylib`/`.so` (plus Tree-sitter `.wasm`/`.scm` assets) into the executable's virtual filesystem (`$bunfs`), and `dlopen()` loads the embedded library cleanly without sidecar extraction (`https://bun.com/docs/bundler/executables`, `.agents/skills/opentui/docs/reference/standalone-executables.mdx`).

### Cross-Compilation Behavior Across Hopper's Four Targets

Hopper's four release targets in `packages/cli/scripts/compile.ts` are:
- `darwin-arm64` → `bun-darwin-arm64`
- `darwin-x64` → `bun-darwin-x64-baseline`
- `linux-x64` → `bun-linux-x64`
- `linux-arm64` → `bun-linux-arm64`

**Does cross-compilation work out of the box?**
**No — not without target optional dependencies installed.** Bun does not cross-compile native code on the fly; it embeds whichever `@opentui/core-<os>-<cpu>` optional packages are present in `node_modules` at compile time (`https://bun.com/docs/bundler/executables`, `.agents/skills/opentui/docs/reference/standalone-executables.mdx`). Bunli's own `bunli build` command explicitly checks `require.resolve("@opentui/core-<os>-<cpu>/package.json")` before compiling and aborts with instructions to run `bun install --os <os> --cpu <cpu>` or `bun install --os '*' --cpu '*'` (`node_modules/bunli/dist/cli.js` lines 3–5).

**Status in Hopper's actual CI vs local builds:**

| Build Path | How Native Optional Deps Are Resolved | Works Today? |
| --- | --- | --- |
| **GitHub Actions `linux-x64`** (`.github/workflows/release.yml` lines 51–74) | Native `ubuntu-latest` runner; `bun install --frozen-lockfile` installs `@opentui/core-linux-x64@0.1.97`. | **Yes** (verified in `v0.1.0-rc.3`) |
| **GitHub Actions `linux-arm64`** (`.github/workflows/release.yml` lines 53–74) | Native `ubuntu-24.04-arm` runner; installs `@opentui/core-linux-arm64@0.1.97`. | **Yes** (verified in `v0.1.0-rc.3`) |
| **GitHub Actions `darwin-arm64`** (`.github/workflows/release.yml` lines 55–74) | Native `macos-latest` runner; installs `@opentui/core-darwin-arm64@0.1.97`. | **Yes** (verified in `v0.1.0-rc.3`) |
| **GitHub Actions `darwin-x64`** (`.github/workflows/release.yml` lines 76–83) | Cross-compiled on `macos-latest` after **explicitly running `bun install --frozen-lockfile --os darwin --cpu x64`**; smoke-tested under Rosetta 2 (`arch -x86_64`). | **Yes** (verified in `v0.1.0-rc.3`) |
| **macOS Hardened Runtime / Notarization** (`.github/workflows/release.yml` lines 143–192, `packages/cli/entitlements.plist`) | `packages/cli/entitlements.plist` already grants `com.apple.security.cs.disable-library-validation` (plus JIT/unsigned-exec-memory), permitting hardened-runtime `dlopen` of the embedded `libopentui.dylib`. | **Yes** (verified in `v0.1.0-rc.3`) |
| **Local `bun run build:binary --all`** (`packages/cli/scripts/compile.ts` lines 176–180) | Runs `bun build --compile --target=...` in parallel for all 4 targets without installing cross-target optional packages. | **Requires workaround**: run `bun install --os="*" --cpu="*"` first, or `compile.ts` will miss non-host `@opentui/core-*` packages. |

### Linux `musl` & Future OpenTUI Upgrade Caveats

1. **No `musl` support on pinned `@opentui/core@0.1.97`**: `0.1.97` only publishes `glibc` Linux packages (`@opentui/core-linux-x64`, `@opentui/core-linux-arm64`). This aligns with Hopper's current `bun-linux-x64` and `bun-linux-arm64` (glibc) targets, but Alpine/musl hosts will fail to load `libopentui.so`.
2. **Upgrading OpenTUI past `0.1.97` (to `0.9.x`) adds two release obligations** (`.agents/skills/opentui/docs/reference/standalone-executables.mdx`, `.agents/skills/opentui/docs/ship/deploy.mdx`):
   - **Build-time libc define**: Because `0.9.x` adds `-musl` branches, Linux builds must define `"process.env.OPENTUI_LIBC": JSON.stringify("glibc")` (or `"musl"`) at compile time so Bun tree-shakes the unused libc package branch; otherwise Bun can require both glibc and musl packages for the target arch.
   - **LGPL-2.1 FFmpeg licensing**: OpenTUI `0.9.x`'s default prebuilt native library bundles FFmpeg under LGPL-2.1-or-later even if video is unused, requiring release archives to include `LICENSE-FFMPEG` and `FFMPEG-SOURCE.md` (or rebuilding Zig from source with `zig build -Dvideo=false`). Hopper's current `@opentui/core@0.1.97` (`libopentui.dylib` = 856 KB) predates FFmpeg bundling and carries only the MIT `LICENSE` (`node_modules/@opentui/core-darwin-x64/LICENSE`).

---

## 3. Binary Size, Non-TTY / Piped Output, and Terminal Compatibility

### Binary Size Impact

**Baseline already shipped in `v0.1.0-rc.3`** (measured from `gh release view v0.1.0-rc.3`, which already bundles `@bunli/core@0.9.1` → `@bunli/runtime@0.3.2` → `@opentui/core@0.1.97` + `@opentui/react@0.1.97`):

| Release Artifact (`v0.1.0-rc.3`) | Compressed `.tar.gz` Size |
| --- | --- |
| `hopper-darwin-arm64.tar.gz` | 69.0 MB (69,009,198 B) |
| `hopper-darwin-x64.tar.gz` | 73.9 MB (73,904,553 B) |
| `hopper-linux-arm64.tar.gz` | 78.3 MB (78,312,084 B) |
| `hopper-linux-x64.tar.gz` | 81.9 MB (81,914,156 B) |

**Breakdown of OpenTUI's share inside that existing baseline** (measured on disk in `node_modules` and `packages/cli/dist`):
- Native Zig library (`@opentui/core-darwin-x64@0.1.97/libopentui.dylib`): **~856 KB**
- Tree-sitter default `.wasm` grammars + `.scm` queries (`@opentui/core@0.1.97/assets`, duplicated into `@bunli/core/dist` and `packages/cli/dist`): **~3.3 MB** (`typescript` 1.4 MB, `zig` 676 KB, `markdown_inline` 420 KB, `markdown` 412 KB, `javascript` 404 KB)
- Unminified CLI JS bundle (`packages/cli/dist/index.js`, containing `@bunli/core`, `@bunli/runtime`, `@opentui/core`, `@opentui/react`, `yoga-layout`, `jimp`, `marked`, `react`, `react-reconciler`, `fuse.js`, `zod`): **~3.1 MB** (smaller when `--minify` runs in `compile.ts`)
- Remaining ~60–75 MB compressed: the embedded Bun runtime itself.

**Incremental cost of using TUI in Hopper:**
- Using `command.render` with `@opentui/react` directly: **~0 MB incremental** (already embedded).
- Adding `@bunli/tui@0.6.0`: **~428 KB uncompressed** (`node_modules/@bunli/tui/dist`), roughly **~100–150 KB compressed** — negligible (< 0.3% of the existing archive).
- Future note: Bun supports `--trim` (`https://bun.com/docs/bundler/executables`) to strip unused Bun/Node APIs if Hopper later wants to shrink the baseline runtime footprint.

### Non-TTY / Piped-Output Behavior

1. **`command.render` gating in `@bunli/core@0.9.1`** (`@bunli/core/src/cli.ts` lines 212–231, 625–628, 813–860):
   - `@bunli/core` chooses `render` only when `!formatExplicit && terminal.isInteractive && !terminal.isCI`, where `terminal.isInteractive = Boolean(process.stdout.isTTY)`.
   - **Important gap**: `shouldUseRender` checks `process.stdout.isTTY` but **does not check `process.stdin.isTTY`** (e.g., `hopper list < /dev/null` on an interactive terminal would still enter `render`).
   - Passing `--format json|yaml|md|toon` forces the non-TUI `handler` path.
   - If `render` is skipped and the command has **no `handler`**, `@bunli/core` throws `CommandExecutionError("Command does not provide a handler for non-TUI execution")`. Any TUI command **must implement both `render` and `handler`**.
2. **Piped stdout auto-formatting** (`@bunli/core/src/output/policy.ts`):
   - When `!stdout.isTTY`, `resolveFormat()` sets `agent: true` and defaults `format` to `"json"` (vs `"toon"` on TTY) unless `--format` or `command.defaultFormat` is set.
3. **`prompt.*` and `spinner` non-TTY behavior** (`@bunli/runtime/src/prompt/index.ts` lines 244–285, 1820–1828, 2175–2188, 2263–2266):
   - `text`, `password`, `confirm`, `select`, `multiselect`, `filter` require `stdin.isTTY && stdout.isTTY` (and `!isCI` unless `mode: "interactive"`). Otherwise they return `fallbackValue` or throw `"Prompt requires an interactive terminal. Provide fallbackValue for non-interactive environments."`.
   - `spinner` falls back cleanly to plain `console.log` lines when `!stdout.isTTY`.
   - **`prompt.pager` gotcha**: `pager()` does **not** call `assertInteractiveOrFallback`. Calling it when piped will still invoke `createCliRenderer()`, emit terminal setup escape sequences to stdout, and wait for `q`/`Esc` on stdin. Callers **must** check `process.stdin.isTTY && process.stdout.isTTY` first and print plain text otherwise.
4. **Direct `createCliRenderer()` non-TTY behavior** (`@opentui/core@0.1.97/index-kgg0v67t.js` lines 18842–18875, 19564–19761):
   - `createCliRenderer()` does **not** reject non-TTY streams: it defaults to `80×24`, calls native `setupTerminal()` (writing ANSI/capability queries to stdout), skips `setRawMode` only if undefined, and resumes `stdin`. Never invoke `createCliRenderer()` without an explicit TTY check.

### Terminal Compatibility Caveats

- **Terminal cleanup & exit paths** (`.agents/skills/opentui/docs/core-concepts/lifecycle.mdx`, `troubleshooting.mdx`, `@bunli/runtime/src/prompt/runtime/open-tui-session.tsx` lines 69–86):
  - OpenTUI switches `stdin` to raw mode and enables terminal modes (focus reporting `?1004`, bracketed paste `?2004`, Kitty keyboard, optional mouse reporting).
  - `SIGKILL` or an abrupt `process.exit()` bypasses `renderer.destroy()`, leaving `-echo` / `-icanon` or stray mouse/focus sequences until the user runs `reset`.
  - `@bunli/runtime` mitigates normal teardown with an explicit `SHELL_TERMINAL_RESET_SEQUENCE` + `setRawMode(false)`, and `@bunli/core` writes `\x1b[?1004l` in `finally`. Commands using `render` should always exit via `useRuntime().exit()`, never raw `process.exit()`.
- **Buffer mode (`standard` vs `alternate`)** (`@bunli/core/src/cli.ts` line 77, `@bunli/runtime/src/options.ts` lines 15–22):
  - `@bunli/core` defaults `tui.renderer.bufferMode` to `"standard"` (main buffer, preserving scrollback). Fullscreen interactive viewers (e.g., a run history inspector) should explicitly set `command.tui = { renderer: { bufferMode: "alternate" } }` so closing the viewer cleanly restores the prior screen without polluting scrollback.
- **macOS `Terminal.app` (`Apple_Terminal`)** (`@bunli/core/src/cli.ts` line 229, `.agents/skills/opentui/docs/reference/terminal-capabilities.mdx`):
  - `@bunli/core` sets `supportsMouse: false` for `Apple_Terminal`. `Terminal.app` also lacks 24-bit truecolor (`rgb`) and Kitty keyboard/graphics protocols; design UIs to work cleanly with keyboard-only navigation (`useMouse: false`, Bunli's default) and 256-color fallback.
- **Multiplexers (`tmux`, `GNU Screen`, `Zellij`) & SSH** (`.agents/skills/opentui/docs/core-concepts/renderer.mdx`, `reference/terminal-capabilities.mdx`):
  - `tmux` does not route passthrough capability replies back to panes; OpenTUI skips Kitty/Sixel probes and disables synchronized output (`CSI ? 2026`) in `"auto"` mode over SSH/mosh inside multiplexers (preventing full-line redraw stalls at the cost of occasional partial frames).
  - `GNU Screen` strips 24-bit color unless configured with `truecolor` + `OPENTUI_FORCE_TRUECOLOR=1`, falling back to 256-color.
  - Capability queries settle asynchronously (up to a 5-second DA1 timeout); avoid gating core UI features on advanced capabilities.
- **Linux render thread** (`@opentui/core@0.1.97/index-kgg0v67t.js` lines 18860–18865):
  - `@opentui/core@0.1.97` forces `useThread = false` on Linux (main-thread rendering) while defaulting to `true` on macOS.
- **`NO_COLOR` / `TERM=dumb` / ASCII symbols** (`@bunli/core/src/cli.ts` line 228, `@bunli/runtime/src/prompt/index.ts` lines 123–134):
  - `@bunli/core` sets `supportsColor: false` when `!isInteractive || isCI || TERM === "dumb"`.
  - `@bunli/runtime/prompt` respects `NO_COLOR`, `BUNLI_TUI_SYMBOLS=ascii`, and auto-switches to ASCII symbols when `!stdout.isTTY`.

---

## Implications for Hopper (`#55`)

1. **TUI vs lightweight CLI is a UX & maintenance decision, not a binary-size or CI-pipeline blocker.** Hopper already pays the OpenTUI native-FFI build, macOS notarization entitlement, and binary-size cost via `@bunli/core@0.9.1`.
2. **For simple linear flows** (confirming deletion, picking from a short list, streaming live step status with `spinner` / styled stdout), `@bunli/core`'s built-in `prompt.*` + `spinner` suffice—except use `prompt.filter` (not `prompt.select`) for unbounded run lists, and guard `prompt.pager` on `stdin.isTTY && stdout.isTTY`.
3. **For a structured interactive run viewer** (master-detail run list + collapsible Step/Outcome Handler tree + scrollable output + in-place delete confirmation), `@bunli/core`'s built-in `defineCommand({ render, handler })` with `bufferMode: "alternate"` (optionally adding `@bunli/tui@0.6.0` + `react@^19.2.4`) fits cleanly into Hopper's existing four-target release workflow with negligible binary overhead.
4. **If keeping `packages/cli/scripts/compile.ts --all` working locally** for cross-OS builds, document or automate `bun install --os="*" --cpu="*"` (or guard missing `@opentui/core-<os>-<cpu>` packages the way `bunli build` does).

---

## Primary Sources Cited

- **Hopper repository**:
  - `packages/cli/package.json`, `package.json`, `bun.lock`
  - `packages/cli/scripts/compile.ts`
  - `.github/workflows/release.yml`
  - `packages/cli/entitlements.plist`
  - GitHub Release `v0.1.0-rc.3`: https://github.com/robertsamarji/hopper/releases/tag/v0.1.0-rc.3
- **Installed Bunli packages (`@bunli/core@0.9.1`, `@bunli/runtime@0.3.2`, `@bunli/tui@0.6.0`, `bunli@0.9.1`)** — upstream repo https://github.com/AryaLabsHQ/bunli:
  - `node_modules/@bunli/core/package.json`, `src/cli.ts`, `src/types.ts`, `src/global-flags.ts`, `src/output/policy.ts`, `src/runtime/tui-render.ts`
  - `node_modules/@bunli/runtime/package.json`, `src/renderer.tsx`, `src/options.ts`, `src/components/menu.tsx`, `src/prompt/index.ts`, `src/prompt/runtime/open-tui-session.tsx`, `src/prompt/views/open-tui-prompt-views.tsx`
  - `node_modules/@bunli/tui/package.json`, `src/components/index.ts`, `src/components/pager.tsx`, `src/components/scroll-panel.tsx`
  - `node_modules/bunli/dist/cli.js`
- **Installed OpenTUI packages (`@opentui/core@0.1.97`, `@opentui/core-darwin-x64@0.1.97`) & OpenTUI canonical docs** — upstream repo https://github.com/anomalyco/opentui, docs https://opentui.com:
  - `node_modules/@opentui/core/package.json`, `index-kgg0v67t.js`
  - `node_modules/@opentui/core-darwin-x64/index.ts`, `package.json`, `LICENSE`
  - `.agents/skills/opentui/docs/reference/standalone-executables.mdx`
  - `.agents/skills/opentui/docs/ship/deploy.mdx`
  - `.agents/skills/opentui/docs/getting-started/runtime-support.mdx`
  - `.agents/skills/opentui/docs/core-concepts/renderer.mdx`
  - `.agents/skills/opentui/docs/core-concepts/lifecycle.mdx`
  - `.agents/skills/opentui/docs/reference/terminal-capabilities.mdx`
  - `.agents/skills/opentui/docs/test-and-debug/troubleshooting.mdx`
- **Bun standalone executables documentation**:
  - https://bun.com/docs/bundler/executables
