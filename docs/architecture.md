# Architecture

Agent Sentinel watches pull requests, decides which new review comments and failing checks need work, and hands that work to coding agents running over the Agent Client Protocol (ACP). It also runs agent sessions on demand, scheduled routines, multi-agent rooms and embedded terminals. A single local daemon owns all of this; every UI is a client of the daemon.

This document describes how the pieces fit together. For user-facing behaviour see `docs/features.md`; for exposing the daemon beyond localhost see `docs/deployment.md`.

## 1. Processes

```
                         +-----------------------------+
                         |  sentinel (CLI)             |
                         |  crates/cli                 |
                         +--------------+--------------+
                                        | HTTP over Unix socket
                                        | $SENTINEL_HOME/sentinel.sock (0600)
                                        v
+------------------+  loopback HTTP/WS  +---------------------------------------------+
| desktop webview  |  (token)           |  sentinel-daemon  (crates/daemon)           |
| apps/desktop-ui  +------------------->|                                             |
| inside Tauri     |                    |  axum router: /api/*, /ws, /ws/terminals/*  |
| crates/desktop   |                    |  SentinelEngine   (PR / Jira / routines)    |
+--------+---------+                    |  AcpRuntimeManager (agent sessions)         |
         | spawns (setsid)              |  RoomManager      (bots, rooms)             |
         +----------------------------->|  EmbeddedGhosttyBackend (PTYs)              |
                                        |  MultiplexerRegistry, WebPushService,       |
+------------------+   HTTPS            |  RemoteHostManager                          |
| PWA (phone)      |   reverse proxy    |  SQLite: sentinel.db                        |
| apps/pwa-ui      +--> (TLS, auth) -->-|  files: config.json, vapid.json, ...        |
+------------------+   to 127.0.0.1     +-----+----------+-----------+-------+--------+
                                              |          |           |       |
                       stdio (ACP, JSON-RPC)  |          |           |       | spawn per call
                                              v          v           v       v
                          +-------------------+--+  +----+-----+  +--+---+  +------------------+
                          | ACP agent processes  |  |  PTYs    |  | ssh  |  | gh, acli,        |
                          | claude-agent-acp,    |  | shells,  |  | -L   |  | claude -p        |
                          | codex-acp,           |  | tmux/rex |  | tun- |  | (evaluator),     |
                          | opencode acp, agy acp|  | attach   |  | nels |  | git, rex, herdr  |
                          +----------------------+  +----------+  +------+  +------------------+
```

- **`sentinel-daemon`** is the only long-lived process that holds state. One daemon runs per `$SENTINEL_HOME` (default `~/.config/sentinel`). If the socket already answers, a second daemon exits.
- **`sentinel` (CLI)** is a short-lived client. `sentinel start` and every other command that needs a daemon start it detached (`setsid`) with `--listen 127.0.0.1:0` if none is running.
- **Desktop shell** (Tauri) starts the daemon the same way if it is not running, reads `daemon-connection.json` and gives the webview the URL and token. Closing the window does not stop the daemon, so agents, terminals and pollers keep running. The bundled macOS app ships `sentinel-daemon` next to the app binary in `Contents/MacOS`.
- **PWA** is the same daemon API used from a phone. The daemon only binds loopback; remote access is a reverse proxy in front of it (see `docs/deployment.md`). The daemon can serve the built PWA itself with `--static-dir`.
- **ACP agent subprocesses** are spawned by the daemon, one per `(agent kind, command)` pair, and shared by all sessions of that kind (see section 3.2).
- **PTYs** are spawned by the daemon for embedded terminals.
- **External tools** (`gh`, `acli`, `claude -p`, `git`, `rex`, `herdr`, `hc`, `tmux`, `ssh`, `terminal-notifier`, `notify-send`) are run as subprocesses. None of them is a long-lived dependency.

Files in `$SENTINEL_HOME`:

| File | Purpose |
| --- | --- |
| `sentinel.sock` | Unix socket, mode 0600. The CLI talks to the daemon here. |
| `sentinel.pid` | Daemon PID. |
| `sentinel.log` | Daemon log. |
| `daemon-connection.json` | `{url, token}` of the loopback HTTP/WS listener, mode 0600. Written by the daemon on start, removed on shutdown. The desktop shell reads it. |
| `config.json` | User configuration (section 5.2). |
| `sentinel.db` | SQLite database (section 5.1). |
| `vapid.json` | VAPID key pair for Web Push, mode 0600, generated on first start. |

## 2. Crates and apps

The Rust workspace is `crates/protocol`, `crates/core`, `crates/daemon`, `crates/cli` and `crates/desktop`; the desktop shell is left out of the default members, so build it with `cargo tauri` or `-p sentinel-desktop` (see section 7). The frontends are Bun/Vite projects under `apps/`.

Dependency direction: `protocol` <- `core` <- `daemon`; `cli` depends on `protocol` and `core`; `desktop` has no Sentinel crate dependency (it only spawns the daemon and exposes one command). The UIs depend on nothing in Rust; they use the HTTP/WS API.

### `crates/protocol` (`sentinel-protocol`)

Serde types shared by the daemon, the CLI and (by hand-copy) the UIs: sessions, timeline items, approvals, terminals, PRs, human comments and drafts, tickets, routines, repos and worktrees, diffs, remote hosts, Web Push, rooms and bots, `DaemonStatus`, and `DaemonEvent`. It is one file, `src/lib.rs`, with no logic beyond small helpers (`AgentKind::from_str_loose` and similar). See section 6.

### `crates/core` (`sentinel-core`)

Domain logic that does not depend on the daemon's runtime state.

| Module | Responsibility |
| --- | --- |
| `db.rs` | `Store`: SQLite access (rusqlite, WAL), `MIGRATIONS`, all queries. |
| `config.rs` | `SentinelConfig` and its sub-structs, `validate`, `load_or_create_config`, `save_config`. |
| `github.rs` | `GhCli`: wraps `gh` (PR view, GraphQL review threads, failed-check logs, viewer login, "my PRs"). Also normalises a PR's activity into `ActivityItem`s and filters them (bots, already seen, resolved threads). |
| `evaluator.rs` | Builds the evaluator prompt and parses the verdict. `EvaluatorProvider` trait, with `ClaudeEvaluator` (runs `claude -p`). Also renders the fix prompt and ticket prompt. |
| `jira.rs` | `AcliJira`: wraps `acli` for ticket search and transitions; JQL builders and parsers. Jira specifics stay here. |
| `routines.rs` | Five-field cron parsing, next/last fire times, `ROUTINE.md` parsing and scanning. |
| `worktrees.rs` | `git worktree` listing and parsing for session isolation and the repos view. |
| `diff.rs` | Git diff engine: working tree, staged, branch vs base; unified diff parser; untracked file synthesis; binary and truncation guards; stage/unstage a file. |
| `bots.rs` | Bot handle normalisation and `AGENT.md` spec file discovery/parsing. |
| `pr_ref.rs` | Parses PR URLs and `owner/repo#n` into a `PrRef` and a stable PR id (`host/owner/repo#n`). |

### `crates/daemon` (`sentinel-daemon`)

The process that runs everything. `main.rs` parses flags, opens the store and config, builds the managers, binds the Unix socket and the optional loopback TCP listener, and waits for SIGINT/SIGTERM or `POST /api/stop`.

| Module | Responsibility |
| --- | --- |
| `server.rs` | axum router (`build_router`), `check_auth`, CORS, all `/api/*` handlers, `/ws` and `/ws/terminals/{id}`, optional static SPA serving. `AppState` holds the managers and the event bus. |
| `engine.rs` | `SentinelEngine`: PR watching and polling, evaluation, the pending-fix queue and its delivery, Jira polling, routine scheduling, repo view. Spawns three background loops (PR, Jira, routines). |
| `acp.rs` | `AcpRuntimeManager`: ACP client, session workers, prompt queue, permission handling, timeline persistence, usage and config options. |
| `rooms.rs` | `RoomManager`: bots, rooms, members, `@mention` routing, catch-up prompts and handoff pauses between bots. Built on top of `AgentRuntime`. |
| `pty.rs` | `EmbeddedGhosttyBackend`: PTY plus headless `ghostty-vt` terminal emulator. |
| `mux.rs` | Multiplexer providers (`RexPowerUp`, `HerdrPowerUp`, `HcPowerUp`, `TmuxPowerUp`) and `MultiplexerRegistry`. |
| `push.rs` | `WebPushService`: VAPID keys, subscriptions, forwarding every `Notification` event and `ApprovalRequested` as Web Push. |
| `notify.rs` | `emit_notification`: broadcasts `DaemonEvent::Notification` and optionally fires an OS notification. |
| `remotes.rs` | `RemoteHostManager`: probes configured remote daemons and opens SSH tunnels to them. |
| `diagnostics.rs` | Detects agent CLIs and ACP adapters, and can install an adapter. |
| `traits.rs` | The seams listed below. |

#### Traits (`crates/daemon/src/traits.rs`)

| Trait | Purpose | Implementations |
| --- | --- | --- |
| `AgentRuntime` | Create and list agent sessions, send prompts and manage the per-session queue, cancel, pause, permission mode, ACP config options, resolve approvals, stop. Used by the engine and the room manager so they do not depend on ACP details. | `AcpRuntimeManager` (`acp.rs`) |
| `TerminalBackend` | Spawn, list, snapshot, subscribe to output, write input, resize and kill interactive terminals. | `EmbeddedGhosttyBackend` (`pty.rs`) |
| `MultiplexerPowerUp` | Detect an external multiplexer, list its sessions, and produce the command that attaches to one (`attach_command`). `supports_embed_attach` says whether that command can run inside an embedded terminal. | `RexPowerUp`, `HerdrPowerUp`, `HcPowerUp`, `TmuxPowerUp` (`mux.rs`) |

`sentinel-core` has one more trait, `EvaluatorProvider` (`evaluator.rs`), implemented by `ClaudeEvaluator`. Note that `SentinelEngine` currently builds a `ClaudeEvaluator` directly when it evaluates a PR (`engine.rs`, in `check_single_pr_locked`) instead of taking an injected provider, so the trait is not yet a working seam for the engine.

### `crates/cli` (`sentinel`)

A single `main.rs` using clap. It talks HTTP/1.1 over the Unix socket with a small hand-written client (`uds_request`). With `--host <url|remote-id>` it instead sends requests through `curl` to a remote daemon (`http_request`), using `--token`/`SENTINEL_TOKEN` as a Bearer token. `start`, `stop` and `restart` only work on the local daemon.

Commands: `start`, `stop`, `restart`, `status`, `reload`, `watch`, `unwatch`, `list`, `check`, `comments`, `draft`, `tickets`, `routines`, `repos`, `agents`, `mux`, `remotes`, `diff`, `skill show|install`, `completion`, `hook`. The embedded agent skill is `skills/sentinel/SKILL.md`, included at compile time.

### `crates/desktop` (`sentinel-desktop`)

A Tauri v2 shell. `lib.rs` does three things: finds or starts the daemon, exposes the Tauri command `daemon_connection` that returns the daemon URL and token to the webview, and registers `tauri-plugin-notification`. The window loads `apps/desktop-ui` (dev server at `127.0.0.1:5173`, or `apps/desktop-ui/dist` in a build). At startup the UI calls `daemon_connection` (through `window.__TAURI_INTERNALS__`, so the UI has no Tauri npm dependency) and sends every local request to that URL; in a plain browser it uses the page's origin instead. If the shell couldn't reach or start the daemon, the command returns an `error` and the UI shows it in place of the app. Before starting the daemon the shell reads `PATH` from the user's login shell, because apps opened from Finder get only launchd's minimal `PATH`. The CSP in `tauri.conf.json` allows loopback HTTP/WS and, for remote hosts, any `https:`/`wss:` origin.

### `apps/desktop-ui` and `apps/pwa-ui`

Two separate SolidJS 2 + Tailwind v4 + Vite projects with their own `package.json`, `bun.lock` and copy of the types. Both use `@ui-sdk/solid` and `@wterm/ghostty` (terminal rendering).

- `desktop-ui`: desktop layout with views for sessions, PRs, tickets, routines, repos, agents and settings, a multi-host switcher, a diff viewer and a terminal drawer.
- `pwa-ui`: phone-first layout with four tabs (Sessions, Approvals, PRs, More), full-screen chat, approvals with one-tap allow/deny, rooms and bots, service worker, and Web Push registration. `VITE_BASE_PATH` sets the base path so it can be hosted under a sub-path behind a proxy.

Both talk only to the daemon HTTP/WS API (`src/lib/api.ts`), and both keep a "host" abstraction: the local daemon plus any remote hosts configured in `config.json`.

## 3. Data flows

All flows end in the in-process event bus: a `tokio::sync::broadcast` channel of `DaemonEvent` created in `main.rs` and given to every manager. `/ws` forwards every event to each connected client, so UIs update from events and fetch full state with `GET` calls on load or reconnect.

### 3.1 PR fix: watch, poll, evaluate, queue, ACP prompt

1. **Watch.** `sentinel watch <pr>` (or the PWA/desktop UI) calls `POST /api/prs/watch`. `SentinelEngine::watch_prs` parses the PR reference, checks with `gh` that the PR is open, and stores it in `prs`. If no existing session id was given, it creates a session through `AgentRuntime::create_session`, because every watched PR hangs off an agent session. By default the PR's current comments are marked as seen so only new activity is acted on.
2. **Poll.** `spawn_background_loops` runs a PR loop every `pollIntervalSec` (minimum 30). `poll_all_prs` takes `poll_lock` and calls `check_single_pr_locked` for each watched PR. `POST /api/prs/check` and `/api/prs/refresh` run the same path on demand.
3. **Fetch and filter.** `GhCli::fetch_activity` gets the PR view, comments, reviews, GraphQL review threads and check runs. `normalize_activity` turns them into `ActivityItem`s. Items already in `seen_items`, items from bots when configured, and resolved threads are dropped. For failing checks the engine also fetches the tail of the failed log. Closed or merged PRs are cleaned up here, and a linked Jira ticket may be transitioned.
4. **Human comments are not sent to the agent.** Human review comments are tracked in `human_comments`. The agent leaves a draft reply with `sentinel draft` (`POST /api/pr-draft`), and the user decides what to post.
5. **Evaluate.** Merge conflicts skip the evaluator and are queued directly. For the other fresh items the engine runs `ClaudeEvaluator`, which spawns `claude -p` with the evaluation prompt and a budget cap, and parses a JSON `Verdict` (act or not, with a reason). Cost and count are added to `prs` and `sessions` (`eval_cost_usd`, `eval_count`).
6. **Queue.** If the verdict says to act, `Store::add_pending` writes rows to `pending_items` for the PR's session. All fresh items are then marked seen.
7. **Deliver.** `deliver_pending_locked` runs after each poll. For each session with pending items it skips paused sessions and sessions that are already running, starting or waiting for approval, and stops when `spawn.maxConcurrent` is reached. It groups items by PR, renders `fixPromptTemplate` (`render_fix_prompt`) and calls `AgentRuntime::send_prompt`. On success it clears the pending rows and sets the PR status to `fix_running`. On failure it unmarks the items as seen so the next poll retries, and sets `spawn_failed`.
8. **ACP.** `send_prompt` pushes a `QueuedPrompt` onto the session's queue and tells the session worker to drain it. The worker sends an ACP `session/prompt` to the agent process and streams updates back (section 3.2).
9. Each step also writes `pr_events` (visible in the PR history) and emits `PrsChanged`.

Jira follows the same pattern (`poll_jira` creates a session for a picked ticket and sends it a prompt); routines (`tick_routines`) start or reuse a session on a cron schedule.

### 3.2 A user prompt from the PWA: HTTP, ACP, WebSocket events

1. The PWA opens `GET /ws` once (with the token) and keeps it open. It reconnects on `visibilitychange`.
2. The user sends a message: `POST /api/sessions/{id}/prompt` with `{text, images}`. The route allows bodies up to 25 MB for images. `validate_prompt_images` checks them and `AgentRuntime::send_prompt` queues the prompt. The response is `{ok, queued, queue_id, queued_prompts}`. If a turn is already running the prompt waits in the queue and `QueueUpdated` and `SessionUpdated` are emitted.
3. `AcpRuntimeManager::ensure_worker` starts a worker task for the session if there is none. The worker (`run_acp_session`) gets a connection from `AcpProcessPool::get_or_spawn`. The pool keeps one child process per `(AgentKind, command)` and routes ACP session ids to the right Sentinel session, so several sessions, including bots in a room, share one process. When the agent supports `session/load`, a session is resumed from its stored `native_session_id` after a daemon restart.
4. The worker sends `session/prompt` to the agent over the child's stdio.
5. The agent streams `session/update` notifications. `handle_session_update` converts them into `TimelineItem`s (user and agent messages, thoughts, tool calls, plans) and emits `MessageDelta` for text chunks and `TimelineItem` for finished items. The timeline is persisted in `acp_events`. Token usage and ACP config options (model, mode, effort) update the session summary (`usage_json`, `config_options_json`) and emit `SessionUpdated`.
6. When the turn ends the worker sets the status back to idle, drains the next queued prompt, and emits `SessionUpdated` plus a `Notification` (`turnFinished`).
7. The PWA appends deltas from `/ws` to the open chat and replaces its copy of the session on `SessionUpdated`.

### 3.3 Approval request

1. During a turn the agent sends an ACP `session/request_permission` request. `handle_permission_request` reads the session's `permission_mode`:
   - `auto_all` picks an allow option immediately.
   - `auto_edit` auto-approves read and edit tool calls and asks for the rest.
   - `ask` always asks.
2. When asking, the daemon stores a `PendingApproval` in the session state with a oneshot responder, appends a `PermissionRequest` timeline item, saves the approval to the `approvals` table, sets the status to `WaitingApproval`, and emits `TimelineItem`, `ApprovalRequested` and `SessionUpdated`. The ACP request stays open and the agent waits.
3. `emit_notification` broadcasts `Notification { event: "approvalNeeded" }`. `WebPushService` forwards it as a Web Push message; the OS notification path is used if enabled in `notifications`.
4. The user taps Allow or Deny: `POST /api/sessions/{id}/approvals/{request_id}` with an option id (or none to cancel). `AgentRuntime::resolve_approval` marks the timeline item, updates `approvals`, sends the choice through the oneshot responder to the waiting ACP handler, and emits `ApprovalResolved` and `SessionUpdated`. `GET /api/approvals` lists everything pending across sessions.

### 3.4 Terminal session

1. `POST /api/terminals` with a `CreateTerminalRequest` (command, cwd, size) calls `TerminalBackend::spawn`. `EmbeddedGhosttyBackend` opens a PTY with `portable-pty`, spawns the command (the user's shell by default) and starts two threads: a reader that pushes PTY output to the emulator and to subscribers, and an actor thread that owns the `ghostty-vt` terminal (it is not `Send`) and the PTY writer. It emits `TerminalUpdated`.
2. Attaching to a multiplexer session uses `POST /api/multiplexers/{name}/attach`. The `MultiplexerPowerUp` returns an attach command (for example `tmux attach -t x`) which is spawned as an embedded terminal.
3. A client opens `GET /ws/terminals/{id}`. The daemon first sends a `Snapshot` message (the VT state as base64 plus size and title) so a reconnecting client gets the current screen, then streams `Output`, `Title` and `Exited` messages.
4. The client sends `Input` and `Resize` messages (JSON with base64 payload), or binary frames, which are written to the PTY or applied as a resize.
5. `DELETE /api/terminals/{id}` kills the process and emits `TerminalRemoved`.

The message types are `TerminalServerMsg` and `TerminalClientMsg` in `crates/protocol`.

## 4. Transport and auth

The same axum router (`build_router`) is served on two listeners.

| | Unix socket | Loopback TCP |
| --- | --- | --- |
| Address | `$SENTINEL_HOME/sentinel.sock`, mode 0600 | `--listen 127.0.0.1:<port>`; the CLI and desktop use port 0 and the daemon publishes the real address in `daemon-connection.json` |
| Used by | the CLI | desktop webview, PWA (through a reverse proxy), browser dev |
| Access control | file permissions | token |
| Non-loopback bind | not applicable | refused at start-up |

`--listen` is optional. When the daemon generates a token, it is written to `daemon-connection.json`. `--token` (or `SENTINEL_DAEMON_TOKEN`) sets one explicitly, and `--no-auth` disables the check.

**Token check.** `check_auth` in `server.rs` accepts the token either as `Authorization: Bearer <token>` or as `?token=<token>` in the query string. Every handler calls it first. The query form exists because browsers cannot set headers on a WebSocket handshake; the PWA stores the token from its first `?token=` URL and then removes it from the address bar.

**WebSocket event stream.** `GET /ws` sends a `Hello` event (version, pid, start time, home), then every `DaemonEvent` as one JSON text frame, with a `type` tag in snake_case. The events are: `hello`, `session_updated`, `session_removed`, `timeline_item`, `message_delta`, `approval_requested`, `approval_resolved`, `queue_updated`, `terminal_updated`, `terminal_removed`, `prs_changed`, `tickets_changed`, `routines_changed`, `notification`, `bots_changed`, `room_updated`, `room_removed`, `room_message_added`, `room_bot_stream`, `room_bot_tool_call`, `room_handoff_paused`. A client that falls behind the 1024-event buffer silently skips events (`RecvError::Lagged` is ignored), so after a reconnect a client should refetch state instead of trusting the stream. Events carry the changed object or an id; `prs_changed`, `tickets_changed`, `routines_changed` and `bots_changed` carry nothing and mean "refetch".

**CORS.** `build_router` adds a permissive `CorsLayer` (any origin, any method, any header). This is what lets the Tauri webview (origin `tauri://localhost` or the Vite dev server) call the daemon on `127.0.0.1:<port>` directly. Security rests on the token, loopback-only binding and the reverse proxy in front of any remote access, not on CORS.

**Remote hosts.** `config.json` can list other Sentinel daemons (`remotes`) reachable over HTTP(S) or through an SSH loopback tunnel. `RemoteHostManager` probes `/api/status`, opens `ssh -N -L` tunnels on request and closes them on disconnect and shutdown. The UIs and `sentinel --host` can then target them. The token for a remote host comes from `token` or the environment variable named in `tokenEnv`.

## 5. Persistence

### 5.1 SQLite (`$SENTINEL_HOME/sentinel.db`)

`Store::open` enables WAL, foreign keys and a 3 s busy timeout, then applies every migration in `MIGRATIONS` (`crates/core/src/db.rs`) that is newer than `meta.schema_version`, each in its own transaction. To change the schema, append a new entry to `MIGRATIONS`; never edit an existing one. `store.schema_version()` returns the last applied number. Migrations 1 to 10 are the schema of the earlier TypeScript implementation, so an existing `sentinel.db` opens unchanged.

| # | Change |
| --- | --- |
| 1 | Base schema: `prs`, `seen_items`, `pending_items`, `sessions`, `events` (+ index `events_pr`). |
| 2 | `sessions`: `model`, `effort`, `started`. |
| 3 | `prs.title`. |
| 4 | `tickets` table. |
| 5 | `tickets.pr_id`. |
| 6 | `human_comments` table (tracked human PR comments and drafts). |
| 7 | `prs`: `mergeable`, `base_ref`. |
| 8 | `sessions`: `awaiting_ack_since`, `awaiting_ack`. |
| 9 | Evaluator cost: `eval_cost_usd`, `eval_count` on `prs` and `sessions`. |
| 10 | `routines` and `routine_runs` tables (+ indexes). |
| 11 | ACP sessions: new `sessions` columns (`runtime_kind`, `native_session_id`, `permission_mode`, `worktree_path`, `worktree_branch`, `title`, `created_at`, `updated_at`, `manual`, `last_error`); tables `acp_events` (timeline), `approvals`, `terminals`. |
| 12 | `push_subscriptions` table. |
| 13 | `sessions.usage_json` (token usage). |
| 14 | `sessions.config_options_json`; tables `bots`, `rooms`, `room_members`, `room_messages` (+ index `room_messages_room_ts`). |

Sessions created by a PR watch, a ticket or a routine are pruned when their owner row goes away; sessions with `manual = 1` survive.

### 5.2 Config (`$SENTINEL_HOME/config.json`)

- **Load.** At start-up `load_or_create_config` writes a default file if none exists, otherwise parses it with `serde_json` (missing keys get defaults) and calls `SentinelConfig::validate`. Keys are camelCase. If the file is invalid the daemon still starts with defaults, keeps the error text, and reports it in `/api/status` so UIs can show it.
- **Validate.** `validate` checks `pollIntervalSec >= 30`, `jira.pollIntervalSec >= 60`, non-empty `jira.statuses`, `routines.tickSec` between 10 and 300, and the allowed values of `jira.mode`, `routines.session` and `routines.overlap`.
- **Save.** `PUT /api/config` validates, then `save_config` writes `config.json.tmp` and renames it over `config.json`, so a crash never leaves a half-written file. The engine's in-memory copy is replaced.
- **Reload.** `sentinel reload` / `POST /api/reload` re-reads the file after a manual edit. Polling loops read the config on every iteration, so interval changes apply on the next cycle.

## 6. Protocol types

Wire types live in `crates/protocol/src/lib.rs` and are the single source of truth. The daemon and CLI import them. Conventions: structs and enums serialise with snake_case field and variant names (`#[serde(rename_all = "snake_case")]`; structs without an attribute use their Rust field names, which are already snake_case), `DaemonEvent` and the terminal messages use `#[serde(tag = "type")]`. `SentinelConfig` in `crates/core/src/config.rs` is the exception and is camelCase.

`apps/desktop-ui/src/lib/types.ts` and `apps/pwa-ui/src/lib/types.ts` are **hand-maintained TypeScript copies**; there is no code generation (no `ts-rs`, `specta` or similar). They are also not identical to each other: each holds only what that app uses. The desktop UI also has the config interfaces (`SentinelConfig` and friends) and `WatchPrRequest`, `PrEventRow` and `MyPr`; the PWA also has the room, bot, queue, usage and Web Push types. There is no check that either file matches the Rust types, so drift only shows up at runtime.

To add a field end to end:

1. Add the field to the struct in `crates/protocol/src/lib.rs`. Use `#[serde(default)]` (and `Option` where it makes sense) so older stored JSON and older clients keep working.
2. If it is stored, append a migration to `MIGRATIONS` in `crates/core/src/db.rs`, update the query and row mapper in `Store`, and extend the migration test at the bottom of `db.rs`. If it is config, add it to `SentinelConfig` (with a default and, if needed, a `validate` rule).
3. Fill the field in the daemon (`engine.rs`, `acp.rs`, `rooms.rs`, ...). If a handler is new, add the route in `build_router` and the handler in `server.rs`, with `check_auth` first.
4. If a CLI command should show it, update `crates/cli/src/main.rs`, and `skills/sentinel/SKILL.md` if agents are affected.
5. Add the field to the matching interface in `apps/desktop-ui/src/lib/types.ts` and/or `apps/pwa-ui/src/lib/types.ts`, whichever apps use it, and to `src/lib/api.ts` if there is a new call.
6. Use it in the views, then run the checks in section 7 for every part you touched.
7. Update `docs/features.md` (and the config table if it is a setting).

## 7. Build and test

The toolchain is pinned in `mise.toml` (`mise install`). Use `mise exec -- <cmd>` if mise is not activated in your shell.

**Rust crates** (protocol, core, daemon, cli), from the repository root:

```bash
cargo build                         # target/debug/sentinel-daemon, target/debug/sentinel
cargo build --release
cargo test
cargo clippy --all-targets
cargo fmt --all --check
```

The daemon's embedded terminal uses `ghostty-vt`, whose build script downloads a prebuilt `libghostty-vt` from `release.files.ghostty.org` (sandboxed sessions must allow that host, plus crates.io). `GHOSTTY_VT_FROM_SOURCE=1` builds it from source with Zig instead (`mise.toml` pins `zig`); `GHOSTTY_RELEASE_DIR` uses an already downloaded release.

Run a throwaway daemon that does not touch your real data:

```bash
SENTINEL_HOME=$TMPDIR/sentinel-dev cargo run --bin sentinel-daemon -- --listen 127.0.0.1:47821 --token dev-secret
SENTINEL_HOME=$TMPDIR/sentinel-dev ./target/debug/sentinel status
```

`--no-pollers` turns off the background PR, Jira and routine loops. `--static-dir apps/pwa-ui/dist` serves a built PWA from the same listener.

**Desktop UI** (`apps/desktop-ui`):

```bash
cd apps/desktop-ui
bun install
bun run dev          # Vite on 127.0.0.1:5173, proxies /api and /ws to SENTINEL_DAEMON_URL (default http://127.0.0.1:47821)
bun run typecheck
bun run build        # apps/desktop-ui/dist
```

Open the dev server with `?token=<token>` when the daemon requires one.

**PWA** (`apps/pwa-ui`):

```bash
cd apps/pwa-ui
bun install
bun run dev                             # Vite on 127.0.0.1:5174, proxies like the desktop UI
bun run typecheck
bun test                                # unit tests in apps/pwa-ui/test
VITE_BASE_PATH=/apps/sentinel/ bun run build   # base path defaults to /
```

**Desktop shell** (`crates/desktop`, needs the Tauri CLI: `cargo install tauri-cli --version "^2"`):

```bash
cd crates/desktop
cargo tauri dev      # builds sentinel-daemon, runs `bun run dev` in apps/desktop-ui, builds and opens the shell
cargo tauri build    # builds sentinel-daemon --release and apps/desktop-ui/dist, then bundles the app
```

The shell looks for `sentinel-daemon` next to its own binary first, then on `PATH`. In `cargo tauri dev` both land in `target/debug/`. `cargo tauri build` copies `target/release/sentinel-daemon` into the bundle's `Contents/MacOS` (`bundle.macOS.files` in `tauri.conf.json`); Linux bundles don't carry the daemon yet, so install it on `PATH`. Set `SENTINEL_HOME` to a scratch directory to keep a dev app away from your real data.

`crates/desktop` is a workspace member but not a default member, so plain `cargo build` and `cargo test` skip Tauri; `cargo build -p sentinel-desktop` builds it.
