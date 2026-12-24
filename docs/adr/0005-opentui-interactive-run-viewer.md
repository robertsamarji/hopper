# Interactive OpenTUI Run Viewer with Non-TTY CLI Fallback

Hopper implements the interactive `hopper runs` browser as a full-screen alternate-buffer TUI built with `@opentui/react` (`command.render`) and `@bunli/tui`, paired with non-TUI plain `stdout` and `--format json` fallbacks (plus dedicated non-TUI `hopper runs show <run-id>` and `hopper runs delete <run-id...>` subcommands). `@bunli/core` already embeds `@opentui/core` and `@opentui/react` in Hopper's standalone compiled binaries across all four CI release targets (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`), so adopting `@bunli/tui` adds minimal binary overhead (~100–150 KB compressed) while giving **Runs** a collapsible structured `Step: <name>` viewer and single-key highlight-and-delete ergonomics for nested retries, `jump` visits, **Outcome Handlers**, and verbose command/prompt outputs.

## Considered Options

- **Sequential `@bunli/core` prompts (`prompt.filter`, `prompt.select`, `prompt.pager`, `prompt.confirm`)**: Rejected because although it adds zero new dependencies, `prompt.pager` only displays a flat rendered text dump without collapsible per-**Step** / attempt navigation, and inspecting or deleting multiple **Runs** requires looping through sequential prompts.
- **Interactive-only TUI without non-TUI subcommands**: Rejected because piping output (`hopper runs show <id> | less`), scripting with `--format json`, and direct single-shot deletion (`hopper runs delete <id>`) should work cleanly without launching an alternate-screen renderer.

## Consequences

- Adds `@bunli/tui` (and peer `react`) to Hopper's dependencies; local cross-compilation with `bun run build:binary --all` continues to require pre-installed cross-target `@opentui/core-*` optional dependencies (`bun install --os="*" --cpu="*"`), while CI release builds already satisfy this per target.
- `hopper runs` must guard interactive rendering on `stdout.isTTY && stdin.isTTY && !isCI && !formatExplicit`, exit strictly via `useRuntime().exit()` to restore terminal state, and remain keyboard-only with 256-color fallback (`useMouse: false`, `bufferMode: "alternate"`) for `Apple_Terminal`, `tmux`, and SSH compatibility.
- Bare piped `stdout` without an explicit `--format` flag emits human-readable plain text rather than Bunli's auto-JSON-on-pipe default; machine-readable output is requested explicitly via Bunli's global `--format json` (also supporting `yaml`, `md`, and `toon`).
