# Agent Sentinel v2 — Usage & Architecture Guide (Phases 0, 1A, 1B & 2)

Agent Sentinel v2 evolves `/home/user/repos/agent-sentinel` in-place while keeping the legacy Bun codebase (`src/`, `test/`, 279 passing tests) intact until cutover.

## Workspace Layout

- `crates/protocol` — Shared Rust DTOs for sessions, ACP timelines, approvals, terminals, PRs, human comments/drafts, Jira tickets, routines, repos/worktrees, agent diagnostics, multiplexer power-ups, **remote hosts**, and **structured Git diffs**.
- `crates/core` — Domain engine: SQLite (`rusqlite`, WAL mode, migrations 1–10 compatible with `main` + additive v11), camelCase `config.json`, GitHub PR watcher + GraphQL `reviewThreads`, `EvaluatorProvider` (`ClaudeEvaluator`), Jira (`acli`), Routines (5-field cron + `ROUTINE.md`), Git worktree isolation/cleanup, and **Git diff engine** (Working Tree / Staged / Branch vs Base, unified hunk parser, untracked file synthesis, binary/truncation guards, per-file stage/unstage).
- `crates/daemon` (`sentinel-daemon`) — Detached Rust daemon (`$SENTINEL_HOME/sentinel-v2.sock` `0600` + optional loopback HTTP/WS with Bearer token):
  - `AgentRuntime` trait → `AcpRuntimeManager` (`agy acp`, `opencode acp`, `codex-acp`, `claude-agent-acp`) + SQLite persistence across restarts + per-session permission modes (`ask`, `auto_edit`, `auto_all`) + notifications.
  - `TerminalBackend` trait → `EmbeddedGhosttyBackend` (`portable-pty` + headless `libghostty-vt 1.0.1` actor thread with VT snapshot rehydration).
  - `MultiplexerPowerUp` trait → `RexPowerUp`, `HerdrPowerUp`, `HcPowerUp`, `TmuxPowerUp` (including attaching external multiplexers directly inside the embedded `libghostty-vt` terminal!).
  - `RemoteHostManager` → manages **Remote Hosts** over **Tailscale / HTTPS (`http`)** or **SSH loopback tunnels (`ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote>`)**, resolves `tokenEnv`/`token` safely, probes `/api/status`, and cleans up tunnels on disconnect/shutdown.
  - `WebPushService` (`sad-web-push` pure-Rust `rustls`, SQLite v12 `push_subscriptions`, auto-generated `$SENTINEL_HOME/vapid.json` `0600`) → W3C VAPID Web Push notifications (iOS 16.4+ Safari PWA, Android, Desktop) for pending approvals, turn completions, and alerts.
  - Optional `--static-dir <path>` (`SENTINEL_STATIC_DIR`) to serve a built SPA bundle (e.g. `apps/pwa-ui/dist`) alongside `/api/*`, `/ws`, and `/sw.js` (`Cache-Control: no-cache`) from a single loopback listener.
- `crates/cli` (`sentinel-v2`) — Rust CLI with parity + v2 commands (`start`, `stop`, `restart`, `status`, `reload`, `watch`, `unwatch`, `list`, `check`, `comments`, `draft`, `tickets`, `routines`, `repos`, `agents`, `mux`, **`remotes`**, **`diff`**, `skill show/install`, `completion bash`, `hook`) plus **`--host <url|remote-id>`** (`SENTINEL_HOST`) and **`--token`** (`SENTINEL_TOKEN`) to target any remote daemon.
- `crates/desktop` — Tauri v2 desktop shell (auto-spawns detached `sentinel-daemon` via `setsid` + `tauri-plugin-notification`).
- `apps/desktop-ui` — Isolated **SolidJS 2.0** desktop UI (`@ui-sdk/solid` + Tailwind v4 + `@wterm/ghostty`) with 7 views, Multi-Host Switcher, Rich Git Diff Viewer, Global Approvals Inbox, `Cmd/Ctrl+K` Command Palette, and resizable `libghostty-vt` terminal drawer.
- `apps/pwa-ui` — Dedicated, standalone **Mobile-First SolidJS 2.0 PWA** (`@ui-sdk/solid` + Tailwind v4 + `@wterm/ghostty`) built specifically for phones (iOS Safari standalone & Android):
  - Generic base-path support (`VITE_BASE_PATH`, defaults to `/`, works behind any subpath reverse proxy such as `/apps/agent-sentinel/`).
  - 4-tab mobile bottom nav (**Sessions**, **Approvals**, **PRs**, **More**), full-screen ACP Chat (`MarkdownText` with 1-tap code copy, collapsible Thoughts & Tool Calls, sticky 1-tap Allow/Deny approvals, `Chat | Diff | Term` switcher, iOS keyboard `visualViewport` + `16px` no-zoom composer, `visibilitychange` instant reconnect), scoped Service Worker (`sw.js`), PNG/SVG icons, and W3C Web Push settings.

## How to Test Locally

### 1. Run `sentinel-daemon` (isolated `$SENTINEL_HOME`)
```bash
SENTINEL_HOME=/tmp/sentinel-v2-dev \
  mise exec -- cargo run --bin sentinel-daemon -- \
  --listen 127.0.0.1:47821 \
  --token dev-secret
```

### 2. Run the SolidJS 2.0 Web UI (browser preview)
```bash
cd apps/desktop-ui
SENTINEL_DAEMON_URL=http://127.0.0.1:47821 mise exec -- bun run dev
```
Open `http://127.0.0.1:5173/?token=dev-secret`.

### 3. Test the Rust CLI (`sentinel-v2`) & Remote Hosts
```bash
SENTINEL_HOME=/tmp/sentinel-v2-dev ./target/debug/sentinel-v2 status
SENTINEL_HOME=/tmp/sentinel-v2-dev ./target/debug/sentinel-v2 agents
SENTINEL_HOME=/tmp/sentinel-v2-dev ./target/debug/sentinel-v2 mux
SENTINEL_HOME=/tmp/sentinel-v2-dev ./target/debug/sentinel-v2 repos
SENTINEL_HOME=/tmp/sentinel-v2-dev ./target/debug/sentinel-v2 diff
SENTINEL_HOME=/tmp/sentinel-v2-dev ./target/debug/sentinel-v2 remotes

# Target a configured remote host by ID (auto-connects SSH tunnel + resolves token)
SENTINEL_HOME=/tmp/sentinel-v2-dev ./target/debug/sentinel-v2 --host my-server status

# Or target a remote Tailscale/HTTP URL directly
./target/debug/sentinel-v2 --host https://my-server.my-tailnet.ts.net/apps/sentinel --token "$SENTINEL_TOKEN" status
```

### 4. Run the Dedicated Mobile-First PWA (`apps/pwa-ui`)
```bash
# Build PWA for root (`/`) or any subpath reverse proxy (e.g. `/apps/agent-sentinel/`)
cd apps/pwa-ui
VITE_BASE_PATH=/apps/agent-sentinel/ mise exec -- bun run build

# Serve PWA + API + WebSockets + Web Push from a single loopback sentinel-daemon
cd /home/user/repos/agent-sentinel
./target/debug/sentinel-daemon \
  --listen 127.0.0.1:47821 \
  --static-dir /home/user/repos/agent-sentinel/apps/pwa-ui/dist
```
On iPhone Safari, open the HTTPS URL, tap **Share → Add to Home Screen**, open from the Home Screen icon, and tap **Enable Push Notifications** in **More → PWA & Push**.

### 5. Run Tauri v2 Desktop (on macOS / Linux desktop)
```bash
cd crates/desktop
cargo tauri dev
```
