# Antigravity CLI (`agy`) Authentication & Child-Process Invocation from Bun

- **Ticket**: [#3 — Research agy CLI authentication and child-process invocation behavior](https://github.com/robertsamarji/hopper/issues/3)
- **Date**: 2026-12-18
- **Local binary verified**: `agy 1.6.0` (`/Users/robertsamarji/.local/bin/agy`, macOS ARM64)
- **Primary sources**:
  - [CLI Reference (`cli/reference.md`)](https://antigravity.google/docs/cli/reference.md)
  - [Authenticate (`install.md`)](https://antigravity.google/docs/install.md)
  - [Get Started (`getting-started.md`)](https://antigravity.google/docs/getting-started.md)
  - [Headless Mode (`cli/headless.md`)](https://antigravity.google/docs/cli/headless.md)
  - [CLI Troubleshooting (`cli/troubleshooting.md`)](https://antigravity.google/docs/cli/troubleshooting.md)
  - [FAQ (`faq.md`)](https://antigravity.google/docs/faq.md)
  - [Changelog (`changelog.md`)](https://antigravity.google/docs/changelog.md)
  - [Official Unix installer (`install.sh`)](https://antigravity.google/cli/install.sh)
  - Direct read-only local `Bun.spawn` verification against `agy 1.6.0` (live signed-in check + isolated empty-`HOME` sandbox runs).

---

## Executive Summary

1. **Detection**: Use `Bun.which("agy")` first. If `null`, optionally check the default install path (`~/.local/bin/agy` on macOS/Linux; `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows) to distinguish "not installed" from "installed but missing from `PATH`".
2. **Auth preflight**: Run `agy login --status` via `Bun.spawn` with `stdin: "ignore", stdout: "pipe", stderr: "pipe"`. No TTY is required, it returns in ~320–365 ms warm, exits `0` when authenticated (printing the active identity/mode to `stdout`) and `1` otherwise (printing the error to `stderr`). **Always preflight with `agy login --status` before running `agy -p`** — empirically on `agy 1.6.0`, an unauthenticated `agy -p` with `stdin: "ignore"` prints an OAuth URL to `stderr` and waits up to 60 s instead of failing immediately.
3. **Interactive sign-in**: Spawn `agy login` (or `agy login --no-browser`) with `stdin: "inherit", stdout: "inherit", stderr: "inherit"`. `agy login` auto-detects SSH (`SSH_CONNECTION`, `SSH_CLIENT`, or `SSH_TTY`) and switches to manual paste-code mode, which reads a line from `stdin` and immediately cancels (exit `1`) if `stdin` is closed/`"ignore"`.
4. **Terms of Service & subscription compliance**: Invoking the **unmodified `agy` CLI** through its supported interfaces (including `agy -p` headless mode, `agy acp`, or calling it as a tool/subagent from a wrapper CLI) is explicitly permitted under Google Antigravity's FAQ/Terms of Service. Extracting OAuth tokens from `~/.gemini/` or the OS keyring, bypassing the runtime, or repurposing `agy` as a raw model proxy for an external agent loop is prohibited and risks Antigravity access suspension.

---

## 1. Detecting `agy` Installation and `PATH`

### Resolution Strategy in Bun

- **Primary check**: `Bun.which("agy")` searches `PATH` and returns the resolved absolute path (verified: `/Users/<user>/.local/bin/agy`) or `null` when absent from `PATH` (verified with `PATH=/usr/bin:/bin` returning `null`).
- **Default install locations** ([Get Started](https://antigravity.google/docs/getting-started.md), [CLI Troubleshooting](https://antigravity.google/docs/cli/troubleshooting.md), [`install.sh`](https://antigravity.google/cli/install.sh)):
  - **macOS / Linux / Googlebook**: `~/.local/bin/agy` (customizable via `install.sh --dir <path>`, after which the script runs `agy install` to update shell `PATH`).
  - **Windows**: `C:\Users\<username>\AppData\Local\agy\bin` (`%LOCALAPPDATA%\agy\bin\agy.exe`).
- **Distinguishing missing binary vs. missing `PATH`**: If `Bun.which("agy")` returns `null`, checking whether the default binary path exists on disk lets Hopper surface a targeted hint:
  - Exists on disk → tell the user to add `~/.local/bin` (or `%LOCALAPPDATA%\agy\bin`) to `PATH` (or run `~/.local/bin/agy install`).
  - Does not exist → show the official install instructions below.
- **Version requirement**: `agy login` (`--status`, `--no-browser`) and `agy logout` were introduced in **Antigravity CLI `v1.5.28`** (December 10, 2026) ([Changelog](https://antigravity.google/docs/changelog.md)). `agy --version` prints the bare semver string (e.g., `1.6.0`) to `stdout` and exits `0`.

### Official Install Commands (for Missing-Binary Instructions)

From [Get Started — Antigravity CLI](https://antigravity.google/docs/getting-started.md) and [Authenticate](https://antigravity.google/docs/install.md):

- **macOS / Linux**:
  ```bash
  curl -fsSL https://antigravity.google/cli/install.sh | bash
  ```
- **Windows (PowerShell)**:
  ```powershell
  irm https://antigravity.google/cli/install.ps1 | iex
  ```
- **Windows (CMD)**:
  ```cmd
  curl -fsSL https://antigravity.google/cli/install.cmd -o install.cmd && install.cmd && del install.cmd
  ```
- **Docs URL**: `https://antigravity.google/docs/getting-started?tab=cli#setup`

---

## 2. Exact Behavior of `agy login --status`

Documented in [CLI Reference](https://antigravity.google/docs/cli/reference.md), [Authenticate](https://antigravity.google/docs/install.md), and `agy login --help`:

```text
Usage: agy login [flags]

Sign in to your account

Flags:
  -h            Show help
  --help        Show help
  --no-browser  Print the sign-in URL and paste the authorization code instead of opening a browser
  --status      Check current authentication status and exit (0 if signed in, 1 otherwise)
```

### Empirical Verification Matrix (`agy 1.6.0` via `Bun.spawn`)

| Scenario | Exit Code | `stdout` | `stderr` |
| --- | --- | --- | --- |
| Signed in (Google OAuth, piped or inherit) | `0` | `Signed in as <email> (Google OAuth).\n` | `""` |
| Signed in via Gemini API key (`modelProvider: "gemini"` in `settings.json` + non-empty `GEMINI_API_KEY`) | `0` | `Signed in via Gemini API key (GEMINI_API_KEY).\n` | `""` |
| Not signed in (empty `HOME`, no stored session) | `1` | `""` | `Error: not signed in; run 'agy login' to sign in\n` |
| `modelProvider: "gemini"` set in `settings.json`, `GEMINI_API_KEY` unset | `1` | `""` | `Error: modelProvider is set to "gemini" in settings.json, but the GEMINI_API_KEY environment variable is not set. ...` |
| `AGY_ADC_AUTH=true` without valid ADC credentials | `1` | `""` | glog warning + `Error: application default credentials (ADC) are not configured or invalid (...); run 'gcloud auth application-default login' or unset AGY_ADC_AUTH\n` |
| Keyring locked / credential store unreadable | `1` | `""` | `Error: failed to load saved credentials: ...` or `Error: failed to retrieve token: secret keyring is locked` |
| Invalid / mutually exclusive flags (`agy login --status --no-browser`) | `2` | `""` | `Error: --no-browser cannot be used with --status\n` |

### Key Properties for Bun Child-Process Calls

- **No TTY required**: Works identically with `stdin: "ignore", stdout: "pipe", stderr: "pipe"` and with `stdio: "inherit"`.
- **Stream separation**: Success status goes cleanly to `stdout`; all errors (and any Go/glog warnings) go to `stderr`.
- **Latency**: ~320–365 ms on warm runs (up to ~1–3 s on cold start, as the `agy` static binary is ~312 MB).
- **Local check caveat**: For `GEMINI_API_KEY` mode, `agy` only checks that the variable is non-empty; revoked/invalid keys only surface on the first conversation ([Authenticate](https://antigravity.google/docs/install.md)).
- **Why preflighting `agy login --status` before `agy -p` matters**: Although [Headless Mode](https://antigravity.google/docs/cli/headless.md) states an unauthenticated non-interactive run exits with an `authentication required` error instead of hanging, empirical testing on `agy 1.6.0` showed that `agy -p "hi"` invoked with `stdin: "ignore"` and no saved credentials printed an OAuth URL to `stderr` and blocked on `Waiting for authentication (timeout 60s)...`. Preflighting `agy login --status` fails fast (~350 ms) and lets Hopper drive authentication intentionally.

---

## 3. Exact Behavior of `agy login` and `agy login --no-browser` from Bun

### Browser OAuth Flow (`agy login`, local session)

Empirically observed on `agy 1.6.0` (isolated empty `HOME`, no `SSH_*` env vars):

- Writes to `stdout`:
  ```text
  Opening your browser to sign in with Google...
  If the browser doesn't open automatically, visit:

    https://accounts.google.com/o/oauth2/auth?...&redirect_uri=http%3A%2F%2Flocalhost%3A<ephemeral-port>%2Fauth%2Fcallback&...

  Waiting for sign-in to complete...
  ```
- Opens the system default browser and listens on an ephemeral localhost callback (`http://localhost:<port>/auth/callback`) until OAuth completes or the process receives `SIGINT`/`SIGTERM`.
- On interruption/cancel: exits `1` and writes `Error: login cancelled\n` to `stderr`.

### Automatic SSH / Headless Fallback and `agy login --no-browser`

Empirically verified on `agy 1.6.0`:

- **SSH auto-detection**: Setting **any** of `SSH_CONNECTION`, `SSH_CLIENT`, or `SSH_TTY` in the child environment causes plain `agy login` to automatically switch to manual code entry without requiring `--no-browser`, printing to `stdout`:
  ```text
  Browser sign-in isn't available here (remote SSH session detected); switching to manual code entry.

  Open this URL in a browser to sign in with Google:

    https://accounts.google.com/o/oauth2/auth?...&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&...

  Paste the authorization code (or full callback URL) and press Enter:
  ```
  (On headless Linux without a browser launcher, `agy login` likewise falls back to paste-code mode per [Changelog v1.5.28](https://antigravity.google/docs/changelog.md).)
- **Explicit `--no-browser`**: Prints the same OAuth URL (`redirect_uri=https://antigravity.google/oauth-callback`) and `Paste the authorization code (or full callback URL) and press Enter:` prompt to `stdout`, then reads a line from `stdin`.
- **When `stdin` is piped/closed or `"ignore"`**: Both `agy login --no-browser` and SSH-fallback `agy login` immediately read EOF and fail with:
  - Exit code: `1`
  - `stderr`: `Error: login cancelled: no authorization code was entered\n`
- **Mutually exclusive flags**: Combining `--no-browser` and `--status` exits `2` with `Error: --no-browser cannot be used with --status\n` on `stderr` ([Authenticate](https://antigravity.google/docs/install.md), verified empirically).

### Recommended Bun Invocation Patterns

| Operation | `stdio` Configuration | Notes |
| --- | --- | --- |
| Status check (`agy login --status`) | `stdin: "ignore", stdout: "pipe", stderr: "pipe"` | Safe non-interactive check; parse exit code (`0` = signed in, `1` = not signed in / auth error) and trim `stdout`/`stderr`. |
| Interactive login (`agy login` or `agy login --no-browser`) | `stdin: "inherit", stdout: "inherit", stderr: "inherit"` | **Mandatory** so the user sees the fallback URL and can paste the authorization code (or full callback URL) in SSH / `--no-browser` flows and cancel with `Ctrl+C`. |

**Guard non-interactive callers**: Before spawning `agy login` or `agy login --no-browser`, check `process.stdin.isTTY` (or whether the user passed a non-interactive flag). If `!process.stdin.isTTY`, fail fast with an actionable message telling the user to run `agy login` (or `agy login --no-browser`) in an interactive terminal.

```ts
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type AgyInstallState =
  | { status: "found"; path: string }
  | { status: "installed-not-on-path"; path: string }
  | { status: "missing" };

export const detectAgyBinary = (): AgyInstallState => {
  const resolved = Bun.which("agy");
  if (resolved) {
    return { status: "found", path: resolved };
  }

  const defaultPath =
    process.platform === "win32"
      ? join(process.env.LOCALAPPDATA ?? "", "agy", "bin", "agy.exe")
      : join(homedir(), ".local", "bin", "agy");

  if (defaultPath && existsSync(defaultPath)) {
    return { status: "installed-not-on-path", path: defaultPath };
  }

  return { status: "missing" };
};

export const checkAgyAuthStatus = async (agyPath = "agy") => {
  const proc = Bun.spawn([agyPath, "login", "--status"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return {
    signedIn: exitCode === 0,
    exitCode,
    summary: stdout.trim(),
    error: stderr.trim(),
  };
};

export const runAgyLogin = async (
  opts: { agyPath?: string; noBrowser?: boolean } = {},
): Promise<number> => {
  const args = [opts.agyPath ?? "agy", "login"];
  if (opts.noBrowser) {
    args.push("--no-browser");
  }

  const proc = Bun.spawn(args, {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });

  return await proc.exited;
};
```

---

## 4. Environment Variables, Keyring & Terms of Service Caveats for Hopper

### Keeping the User's Google AI Subscription Valid (Terms of Service)

Per Google Antigravity's official [FAQ](https://antigravity.google/docs/faq.md):

- **Permitted**:
  - Running the **unmodified Antigravity CLI** through its supported interfaces — including **headless mode (`agy -p`)**, calling it as a **tool or subagent from another harness**, wrapping it via **Agent Client Protocol (`agy acp`)**, or extending it through **skills, rules, hooks, MCP servers, custom agents, and plugins**.
- **Prohibited** (violations may result in suspension of Antigravity access, though without affecting the broader Google account):
  - Using Antigravity entitlements or credentials (such as OAuth tokens) directly inside third-party software outside the official Antigravity runtime.
  - Modifying or bypassing the Antigravity runtime.
  - Repurposing the Antigravity harness as a raw model proxy for an external agent loop or inference backend.
  - Sharing, pooling, or reselling individual entitlements across multiple users.
- **Concrete rules for Hopper**:
  1. **Always invoke the unmodified `agy` binary** (`agy login --status`, `agy login`, `agy -p`, etc.) — never read or parse `~/.gemini/antigravity-unified-session` or OS keyring secrets directly.
  2. **Do not override `modelProvider`** to `"gemini"` in `--settings` or `~/.gemini/antigravity-cli/settings.json`; doing so routes requests to `GEMINI_API_KEY` (Google AI Studio billing) instead of the user's Google AI Pro/Ultra/Workspace/Enterprise subscription ([Authenticate](https://antigravity.google/docs/install.md)).
  3. **Use `agy` as a task-oriented agent/subagent**, not as a thin raw-completion proxy for an external agent loop.

### Environment Variables to Preserve or Be Aware Of

| Variable | Effect on `agy` | Guidance for Hopper |
| --- | --- | --- |
| `HOME`, `PATH` | Locates `~/.gemini/antigravity-cli/settings.json`, `~/.gemini/config/config.json`, `~/.gemini/antigravity-unified-session`, and helper binaries. | Always preserve from `process.env`. |
| `SSH_CONNECTION`, `SSH_CLIENT`, `SSH_TTY` | Triggers automatic SSH paste-code fallback in `agy login`. | Always preserve so remote SSH users automatically get the paste-code flow. |
| `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` (and lowercase variants) | Proxy configuration (with macOS/Windows OS system-proxy fallback when unset, per [Changelog v1.5.28](https://antigravity.google/docs/changelog.md)). | Always preserve. |
| `AGY_CLI_DISABLE_AUTO_UPDATE=true` | Disables the background self-updater (`~/.gemini/antigravity-cli/updater/update.lock`, 15-min TTL debounce) ([CLI Troubleshooting](https://antigravity.google/docs/cli/troubleshooting.md)). | Optional: leave user default unless concurrent child spawns hit `update.lock` warnings. |
| `AGY_ADC_AUTH=true` (+ `GOOGLE_CLOUD_QUOTA_PROJECT`, `GOOGLE_CLOUD_LOCATION`) | Switches `agy` to Google Cloud Application Default Credentials ([Authenticate](https://antigravity.google/docs/install.md)). | Preserve; affects `agy login --status` output/exit code. |
| `GEMINI_API_KEY` (+ `GOOGLE_GEMINI_BASE_URL`) | Only read when `modelProvider: "gemini"` in `~/.gemini/antigravity-cli/settings.json`; setting `GEMINI_API_KEY` alone (or `GOOGLE_API_KEY`) has no effect ([Authenticate](https://antigravity.google/docs/install.md)). | Preserve if user intentionally configured BYOK; never inject `modelProvider: "gemini"` unless explicitly requested. |
| `AGY_CLI_GRAPHICS`, `AGY_CLI_OSC94`, `AGY_CLI_MAC_OPTION_AS_ALT` | TUI rendering/keybinding overrides ([CLI Reference](https://antigravity.google/docs/cli/reference.md)). | Preserve for interactive TUI passthrough. |

### Credential Storage & Headless Keyring Caveats

- **Unified local authentication**: Signing in on any local Antigravity surface (App, CLI, or IDE extensions) shares credentials via the OS native keyring (Apple Keychain, Linux Secret Service/D-Bus, Windows Credential Manager) and `~/.gemini/antigravity-unified-session` ([Authenticate](https://antigravity.google/docs/install.md)).
- **Locked keyring in SSH/headless sessions**: If `agy login --status` exits `1` with `secret keyring is locked` or D-Bus errors, Hopper should surface the official remediation ([CLI Troubleshooting](https://antigravity.google/docs/cli/troubleshooting.md)):
  - **macOS SSH**: `security unlock-keychain ~/Library/Keychains/login.keychain-db`
  - **Linux headless/SSH**: ensure a D-Bus session and unlocked keyring daemon (e.g., `export $(dbus-launch)`).
- **Self-updater advisory lock**: If `agy` emits `Warning: another background updater process is already active (update.lock)`, the user can clear `~/.gemini/antigravity-cli/updater/update.lock` or set `AGY_CLI_DISABLE_AUTO_UPDATE=true` ([CLI Troubleshooting](https://antigravity.google/docs/cli/troubleshooting.md)).
