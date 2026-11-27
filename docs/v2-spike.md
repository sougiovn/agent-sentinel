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
- `crates/cli` (`sentinel-v2`) — Rust CLI with parity + v2 commands (`start`, `stop`, `restart`, `status`, `reload`, `watch`, `unwatch`, `list`, `check`, `comments`, `draft`, `tickets`, `routines`, `repos`, `agents`, `mux`, **`remotes`**, **`diff`**, `skill show/install`, `completion bash`, `hook`) plus **`--host <url|remote-id>`** (`SENTINEL_HOST`) and **`--token`** (`SENTINEL_TOKEN`) to target any remote daemon.
- `crates/desktop` — Tauri v2 desktop shell (auto-spawns detached `sentinel-daemon` via `setsid` + `tauri-plugin-notification`).
- `apps/desktop-ui` — Isolated **SolidJS 2.0** (`solid-js@^2.0.4`, `@solidjs/web@^2.0.4`, `@solidjs/vite-plugin@^3.0.1`) + **`@ui-sdk/solid`** (Tailwind v4 shadcn/ui styling) + **`@wterm/dom` + `@wterm/ghostty`** (WASM):
  - 7 views: **Sessions** (session-first grouped by workspace + `Done` group, ACP chat, live permission switcher, 1-click git worktree isolation & cleanup, Pure TUI mode, and **inline Diff tab**), **PRs** (Watch PR picker + Human Comments & Drafts), **Tickets**, **Routines**, **Repos** (with per-worktree **Diff Viewer** modal), **Agents & Mux** (diagnostics, assisted adapter install, multiplexer power-up attach), and **Settings** (tabbed).
  - **Multi-Host Switcher & Remote Hosts Manager** in the header (seamless HTTP + WebSocket + `libghostty-vt` terminal switching across Local and Remote daemons).
  - **Rich Git Diff Viewer** (Unified & Side-by-Side Split modes, Working Tree / Staged / Branch vs Base scopes, per-file Stage/Unstage, and inline PR Human Comment & Draft cards).
  - Global **Approvals Inbox**, **Notification toasts + OS notifications**, **`Cmd/Ctrl+K` Command Palette**, and resizable **`libghostty-vt` Terminal Drawer**.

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

### 4. Run Tauri v2 Desktop (on macOS / Linux desktop)
```bash
cd crates/desktop
cargo tauri dev
```
