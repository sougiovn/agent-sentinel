# Agent Sentinel v2 — Phase 0 Spike

This spike validates the three core architectural pillars of Agent Sentinel v2 alongside the existing Bun codebase (which remains untouched and passing under `bun test`):

1. **Detached Rust daemon (`crates/daemon`, `sentinel-daemon`)** listening on a `0600` Unix Domain Socket (`$SENTINEL_HOME/sentinel-v2.sock`) and an optional loopback HTTP/WS endpoint (`--listen 127.0.0.1:<port> --token <secret>`) for web preview.
2. **2-way door traits (`crates/daemon/src/traits.rs`):**
   - `AgentRuntime`: default `AcpRuntimeManager` (`agent-client-protocol` v5.6) driving native `agy acp` and `opencode acp` (and ready for `codex-acp` / `claude-agent-acp` in Phase 1A).
   - `TerminalBackend`: default `EmbeddedGhosttyBackend` (`portable-pty` + `libghostty-vt 1.0.1` headless in a dedicated `std::thread` actor per terminal, isolating `!Send + !Sync` handles and emitting full VT state snapshots on attach/reconnect).
   - `MultiplexerPowerUp`: extensibility trait for optional external multiplexers (`rex`, `herdr`, `hc`) in Phase 1B.
3. **Isolated SolidJS 2.0 frontend (`apps/desktop-ui`):**
   - `solid-js@^2.0.4`, `@solidjs/web@^2.0.4`, `@solidjs/vite-plugin@^3.0.1`
   - `@ui-sdk/core` + `@ui-sdk/solid` (Dialog, Tabs, Resizable, Button) styled with Tailwind CSS v4 using shadcn/ui tokens
   - `@wterm/dom` + `@wterm/ghostty` (`libghostty-vt` WASM renderer) hydrating from the daemon's VT snapshot on attach/reconnect

## Running the Spike Locally

1. Start `sentinel-daemon` against an isolated `SENTINEL_HOME` so it does not touch `~/.config/sentinel`:

```bash
SENTINEL_HOME=/tmp/sentinel-v2-dev \
  mise exec -- cargo run --bin sentinel-daemon -- \
  --listen 127.0.0.1:47821 \
  --token dev-secret
```

2. Start the SolidJS 2 frontend in another terminal:

```bash
cd apps/desktop-ui
bun install
SENTINEL_DAEMON_URL=http://127.0.0.1:47821 bun run dev
```

3. Open `http://127.0.0.1:5173/?token=dev-secret` in your browser.
   - Spawn an ACP session (`agy` or `opencode`) and a `libghostty-vt` shell terminal.
   - Close the browser tab completely and reopen it: both the ACP session (with its full timeline) and the terminal (rehydrated via `libghostty-vt` VT snapshot) remain alive in `sentinel-daemon`.
