# Architecture

Leash watches pull requests, decides which new review comments and failing checks need work, and hands that work to coding agents running over the Agent Client Protocol (ACP). It also runs agent sessions on demand, scheduled routines, multi-agent rooms and embedded terminals. A single local daemon owns all of this; every UI is a client of the daemon.

This document describes how the pieces fit together. For user-facing behaviour see `docs/features.md`; for exposing the daemon beyond localhost see `docs/deployment.md`.

## 1. Processes

```
                         +-----------------------------+
                         |  leash (CLI)             |
                         |  crates/cli                 |
                         +--------------+--------------+
                                        | HTTP over Unix socket
                                        | $LEASH_HOME/leash.sock (0600)
                                        v
+------------------+  loopback HTTP/WS  +---------------------------------------------+
| desktop webview  |  (token)           |  leash-daemon  (crates/daemon)           |
| apps/desktop-ui  +------------------->|                                             |
| inside Tauri     |                    |  axum router: /api/*, /ws, /ws/terminals/*  |
| crates/desktop   |                    |  LeashEngine   (PR / Jira / routines)    |
+--------+---------+                    |  AcpRuntimeManager (agent sessions)         |
         | spawns (setsid)              |  RoomManager      (bots, rooms)             |
         +----------------------------->|  EmbeddedGhosttyBackend (PTYs)              |
                                        |  MultiplexerRegistry, WebPushService,       |
+------------------+   HTTPS            |  RemoteHostManager                          |
| PWA (phone)      |   reverse proxy    |  SQLite: leash.db                        |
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

- **`leash-daemon`** is the only long-lived process that holds state. One daemon runs per `$LEASH_HOME` (default `~/.config/leash`). If the socket already answers, a second daemon exits.
- **`leash` (CLI)** is a short-lived client. `leash start` and every other command that needs a daemon start it detached (`setsid`) with `--listen 127.0.0.1:0` if none is running.
- **Desktop shell** (Tauri) starts the daemon the same way at launch if it is not running, reads `daemon-connection.json` and gives the webview the URL and token. Closing the window does not stop the daemon, so agents, terminals and pollers keep running. The bundled macOS app ships `leash-daemon` next to the app binary in `Contents/MacOS`.
- **PWA** is the same UI, built for the browser, used from a phone through the same daemon API. The daemon only binds loopback; remote access is a reverse proxy in front of it (see `docs/deployment.md`). The daemon can serve the built PWA itself with `--static-dir`.
- **ACP agent subprocesses** are spawned by the daemon, one per `(agent kind, command)` pair, and shared by all sessions of that kind (see section 3.2).
- **PTYs** are spawned by the daemon for embedded terminals.
- **External tools** (`gh`, `acli`, `claude -p`, `git`, `rex`, `herdr`, `hc`, `tmux`, `ssh`, `osascript`, `notify-send`, `open`) are run as subprocesses. None of them is a long-lived dependency.

Files in `$LEASH_HOME`:

| File | Purpose |
| --- | --- |
| `leash.sock` | Unix socket, mode 0600. The CLI talks to the daemon here. |
| `leash.pid` | Daemon PID. |
| `leash.log` | Daemon log. |
| `daemon-connection.json` | `{url, token}` of the loopback HTTP/WS listener, mode 0600. Written by the daemon on start, removed on shutdown. The desktop shell reads it. |
| `config.json` | User configuration (section 5.2). |
| `leash.db` | SQLite database (section 5.1). |
| `vapid.json` | VAPID key pair for Web Push, mode 0600, generated on first start. |
| `artifacts/` | Agent-published artifacts stored as `<id>.<ext>` (directory mode 0750, files mode 0640; section 3.8). |

## 2. Crates, packages and apps

The Rust workspace is `crates/protocol`, `crates/core`, `crates/daemon`, `crates/cli` and `crates/desktop`; the desktop shell is left out of the default members, so build it with `cargo tauri` or `-p leash-desktop` (see section 7). The frontends are a Bun workspace: the root `package.json` lists `apps/*` and `packages/*`, and one `bun.lock` at the root covers all of them. `packages/ui-kit` (`@leash/ui-kit`) holds the whole UI; `apps/desktop-ui` and `apps/pwa-ui` are thin entry points that render it.

Dependency direction: `protocol` <- `core` <- `daemon`; `cli` depends on `protocol` and `core`; `desktop` has no Leash crate dependency (it only spawns the daemon and exposes two commands). The UIs depend on nothing in Rust at runtime; they use the HTTP/WS API, with TypeScript types and a route table generated from the Rust code (section 6).

### `crates/protocol` (`leash-protocol`)

Serde types shared by the daemon, the CLI and (through generated TypeScript) the UIs: sessions, task lists, timeline items, approvals, terminals, PRs, human comments and drafts, tickets, routines, repos and worktrees, directory listings, diffs, remote hosts, Web Push, rooms and bots, local projects (`ProjectSummary`, `ProjectDetail`, attach/detach requests and previews), artifacts (`ArtifactKind`, `ArtifactSummary`, `ArtifactListResponse`, `PublishArtifactResponse`), `DaemonStatus`, and `DaemonEvent`. It is one file, `src/lib.rs`, with no logic beyond small helpers (`AgentKind::from_str_loose` and similar). It also defines `PROTOCOL_VERSION`. See section 6.

### `crates/core` (`leash-core`)

Domain logic that does not depend on the daemon's runtime state.

| Module | Responsibility |
| --- | --- |
| `db.rs` | `Store`: SQLite access (rusqlite, WAL), `MIGRATIONS`, all queries. |
| `config.rs` | `LeashConfig` and its sub-structs, `validate`, `load_or_create_config`, `save_config`. |
| `github.rs` | `GhCli`: wraps `gh` (PR view, GraphQL review threads, failed-check logs, viewer login, "my PRs"). Also normalises a PR's activity into `ActivityItem`s and filters them (bots, already seen, resolved threads). |
| `evaluator.rs` | Builds the evaluator prompt and parses the verdict. `EvaluatorProvider` trait, with `ClaudeEvaluator` (runs `claude -p`). Also renders the fix prompt. |
| `bun_runtime.rs` | Materializes `$LEASH_HOME/.runtime/` (`runner.ts`, `leash.d.ts`), runs `bun install`, and runs Bun validation checks for scripted routines. |
| `routines.rs` | Five-field cron parsing, next/last fire times, `ROUTINE.md` and `routine.toml` + `routine.ts`/`routine.js` scanning (including `timeout_sec` default 60 s, `[emits]` declarations, and `bun install`). |
| `worktrees.rs` | `git worktree` listing and parsing for session isolation and the repos view. |
| `fs.rs` | Directory listing and creation for the New Session folder browser: `~` expansion, canonical paths, hidden/git flags, one-level creation. |
| `diff.rs` | Git diff engine: working tree, staged, branch vs base; unified diff parser; untracked file synthesis; binary and truncation guards; stage/unstage a file. |
| `bots.rs` | Bot handle normalisation and `AGENT.md` spec file discovery/parsing. |
| `pr_ref.rs` | Parses PR URLs and `owner/repo#n` into a `PrRef` and a stable PR id (`host/owner/repo#n`). |
| `artifacts/mod.rs` | Secure artifact storage and validation: 128-bit random hex ids, kind/title inference, streaming `ArtifactSpool` (temp file `.tmp-<rand>`, per-kind size limit during the stream, incremental SHA-256, UTF-8 or magic-byte validation, atomic `rename` to `<id>.<ext>` with `0640` in a `0750` directory), safe reads that reject invalid ids, mismatched filenames, symlinks and non-regular files, sanitized `Content-Disposition` with RFC 5987 `filename*=UTF-8''…`, and the per-kind CSP constants (none allow `allow-same-origin`). |
| `artifacts/markdown.rs` | Server-side GFM rendering for Markdown artifacts with `pulldown-cmark` (tables, strikethrough, task lists, footnotes, heading attributes), raw HTML escaped to text and a self-contained mobile-first light/dark HTML5 document. |

### `crates/daemon` (`leash-daemon`)

The process that runs everything. `main.rs` parses flags, opens the store and config, builds the managers, binds the Unix socket and the optional loopback TCP listener, and waits for SIGINT/SIGTERM or `POST /api/stop`.

| Module | Responsibility |
| --- | --- |
| `server.rs` | axum router (`build_router`), `check_auth`, CORS, all `/api/*` handlers, `/ws` and `/ws/terminals/{id}`, optional static SPA serving. `AppState` holds the managers and the event bus. |
| `engine.rs` | `LeashEngine`: PR watching and polling, evaluation, the pending-fix queue and its delivery, routine scheduling (cron + `interval_sec`), internal/custom event dispatching, repo view. |
| `scripting.rs` | Bun subprocess runner with newline-delimited JSON-RPC over stdio for scripted routines, `timeout_sec` enforcement, `ctx.kv`/`ctx.items`, and `leash.*` host calls. |
| `acp.rs` | `AcpRuntimeManager`: ACP client, session workers, prompt queue, permission handling, timeline persistence, usage and config options. Tool-call image paths go through `tool_images.rs`. |
| `tool_images.rs` | Reads image files a tool call references (Playwright screenshots and similar) into the timeline, restricted to the session/worktree directory, the temp directory, the user cache and `$LEASH_HOME`, with a size cap and signature checks. |
| `rooms.rs` | `RoomManager`: bots, rooms, members, `@mention` routing, catch-up prompts and handoff pauses between bots. Built on top of `AgentRuntime`. Rooms belonging to a Project are archived on delete instead of hard-deleted. |
| `projects.rs` | Project summaries and details: project access/reopen guard (`ensure_project_for_write` returning typed `ProjectNotOpen`/`NotFound` errors), list/detail assembly (sessions including archived, rooms, MR-derived PR nodes, attention panel, artifact union including room member sessions, repo discovery from `worktrees::origin_of` + PR refs), detach validation/preview (including `affected_artifacts`), repo-key normalization and `emit_projects_changed`. |
| `artifacts.rs` | Artifact HTTP layer: streaming `POST /api/artifacts` upload into `ArtifactSpool` with per-kind limit enforcement, metadata query parsing and session/room/project resolution, authenticated `/api/artifacts*` management handlers, capability-route serving for `/artifacts/{id}` (direct sandboxed, Range `206`/`416`, `HEAD`), `/artifacts/{id}/embed` and `/artifacts/{id}/download`, response headers, URL resolution (`publicUrl` → loopback listener → relative), and `ArtifactsChanged` / `ProjectsChanged` emission. |
| `pty.rs` | `EmbeddedGhosttyBackend`: PTY plus headless `ghostty-vt` terminal emulator. |
| `mux.rs` | Multiplexer providers (`RexPowerUp`, `HerdrPowerUp`, `HcPowerUp`, `TmuxPowerUp`) and `MultiplexerRegistry`. |
| `push.rs` | `WebPushService`: VAPID keys, subscriptions, forwarding every `Notification` event and `ApprovalRequested` as Web Push. |
| `notify.rs` | `emit_notification` broadcasts `DaemonEvent::Notification` with its in-app `link` (`session_route`, `room_route`). `spawn_os_forwarder` turns those events into OS notifications through an `OsNotifier` (`SystemNotifier`: `mac-notification-sys` as the app's bundle id with `osascript` as fallback, `notify-send` on Linux), reading `notifications` per event and skipping while `FocusTracker` has a focused UI. A clicked macOS notification runs `open leash://{link}`. Because Notification Center reports clicks on the main run loop, `main.rs` runs tokio on another thread on macOS and pumps that loop (`pump_main_run_loop`) on the main thread. |
| `remotes.rs` | `RemoteHostManager`: probes configured remote daemons and opens SSH tunnels to them. |
| `diagnostics.rs` | Detects agent CLIs and ACP adapters, and can install an adapter. |
| `catalog.rs` | `AgentCatalogs`: each agent's models, thinking levels and permission modes for the forms. Probes every installed ACP agent once a day through `CatalogProber` (a throwaway session), caches the result in `agent_catalogs`, and falls back to the latest session's options. |
| `traits.rs` | The seams listed below. |

#### Traits (`crates/daemon/src/traits.rs`)

| Trait | Purpose | Implementations |
| --- | --- | --- |
| `AgentRuntime` | Create and list agent sessions, send prompts and manage the per-session queue, cancel, pause, ACP config options (the agent's permission mode among them), resolve approvals and agent questions, stop. Used by the engine and the room manager so they do not depend on ACP details. | `AcpRuntimeManager` (`acp.rs`) |
| `TerminalBackend` | Spawn, list, snapshot, subscribe to output, write input, resize and kill interactive terminals. | `EmbeddedGhosttyBackend` (`pty.rs`) |
| `MultiplexerPowerUp` | Detect an external multiplexer, list its sessions, and produce the command that attaches to one (`attach_command`). `supports_embed_attach` says whether that command can run inside an embedded terminal. | `RexPowerUp`, `HerdrPowerUp`, `HcPowerUp`, `TmuxPowerUp` (`mux.rs`) |

`leash-core` has one more trait, `EvaluatorProvider` (`evaluator.rs`), implemented by `ClaudeEvaluator`. Note that `LeashEngine` currently builds a `ClaudeEvaluator` directly when it evaluates a PR (`engine.rs`, in `check_single_pr_locked`) instead of taking an injected provider, so the trait is not yet a working seam for the engine.

### `crates/cli` (`leash`)

A single `main.rs` using clap. It talks HTTP/1.1 over the Unix socket with a small hand-written client (`uds_request`). With `--host <url|remote-id>` it instead sends requests through `curl` to a remote daemon (`http_request`), using `--token`/`LEASH_TOKEN` as a Bearer token. `start`, `stop` and `restart` only work on the local daemon.

Commands: `start`, `stop`, `restart`, `status`, `reload`, `watch`, `unwatch`, `resume`, `list`, `project` (`list`, `create`, `show`, `update`, `attach`, `detach`), `artifact` (`publish`, `list`, `show`, `delete`), `check`, `comments`, `draft`, `tickets`, `routines`, `repos`, `agents`, `mux`, `remotes`, `diff`, `skill show|install`, `completion`, `hook`. The embedded agent skill is `skills/leash/SKILL.md`, included at compile time. Non-2xx daemon responses carry the HTTP status and JSON body in a `DaemonHttpError` so commands can translate `409 project_not_open` or detach-preview failures into actionable messages.

### `crates/desktop` (`leash-desktop`)

A Tauri v2 shell. `lib.rs` finds or starts the daemon at launch (`ensure_daemon`), registers the deep-link, opener and clipboard-manager plugins, and exposes three commands to the webview. The deep-link plugin registers the `leash://` scheme (`plugins.deep-link` in `tauri.conf.json`, written into the bundle's `Info.plist`); on an opened link the shell raises the main window and the webview navigates (`onNavigate` below). The three commands:

- `daemon_connection` returns the daemon's URL and token. It reads `daemon-connection.json` again on every call, because a restarted daemon listens on a new port with a new token, and it never starts a daemon: one the user stopped stays stopped. When the socket doesn't answer, or the daemon runs without an HTTP listener, it returns an `error`.
- `start_daemon` runs `ensure_daemon` off the main thread (it can wait up to 10 seconds) and returns the same shape.
- `set_app_theme` updates the native window theme, persists the preference to `$LEASH_HOME/desktop-theme.json` (used on startup before the webview loads), updates the live macOS Dock icon (`NSApplication.setApplicationIconImage`), and in `icon.rs` persists the matching `.icns` icon onto the `.app` bundle via `NSWorkspace.setIcon(_:forFile:options:)` (with `lsregister -f`, without restarting the Dock) so the icon stays after quitting.

`crates/desktop/capabilities/default.json` grants the main window exactly these: `core:default`, `deep-link:default` (reading the link the app was launched with), `opener:allow-open-url` and `clipboard-manager:allow-write-text`. The window loads `apps/desktop-ui` (dev server at `127.0.0.1:5173`, or `apps/desktop-ui/dist` in a build). Before starting the daemon the shell reads `PATH` from the user's login shell, because apps opened from Finder get only launchd's minimal `PATH`. The CSP in `tauri.conf.json` allows loopback HTTP/WS and, for remote hosts, any `https:`/`wss:` origin. It also adds `frame-src 'self' http://127.0.0.1:* https:`, `img-src 'self' data: blob: http://127.0.0.1:* https:` and `media-src 'self' blob: http://127.0.0.1:* https:` so artifact iframes (`/artifacts/{id}/embed`), images and videos load from both the local loopback daemon and HTTPS remote hosts. `'wasm-unsafe-eval'` must be in `script-src`, not only in `default-src`: Tauri builds a `script-src` directive with hashes for the inline theme script in `index.html`, and that directive overrides `default-src`, which would otherwise block the `@wterm/ghostty` WebAssembly terminal emulator.

### `packages/ui-kit` (`@leash/ui-kit`)

Every view, the daemon client and the shell, shared by both apps. SolidJS 2 (`@solidjs/web`), `@ui-sdk/solid`, Tailwind v4 and `@wterm/ghostty` for terminal rendering. Nothing in it checks which app it runs in; what differs is behind the `Platform` contract.

| Path | Contents |
| --- | --- |
| `src/platform.ts` | The `Platform` interface and `PlatformProvider`/`usePlatform` (below). |
| `src/daemon/` | The daemon client: `client.ts` (route-checked `request`/`wsUrl`, `DaemonError`, `DaemonUnreachableError`), `endpoints.ts` (`ENDPOINTS` and `createDaemonApi`, one method per route), `events.ts` (the `/ws` stream), `hosts.ts` (host IDs, `WithHost<T>`, `HostDescriptor`), `state.ts` + `reducer.ts` + `store.ts` (per-host mirrored daemon states and unified multi-host selectors), `context.tsx` (`DaemonProvider`, concurrent remote stream lifecycle, and the `use…` hooks), `connection.ts` (local client plus multi-host remote pool), `recovery.ts` + `backoff.ts` (reconnecting), `version.ts` (protocol check), and `generated/` (section 6). |
| `src/app/` | The shell: `LeashApp.tsx` (`LeashProviders`, `LeashShell`), `navigation.ts` and `deep-link.ts` (view and selection in the URL hash, including `#/host/<id>/…`), `route-selection.ts` (per-view selected item and host in the URL), `screens.tsx` (connecting, daemon error and token screens), `indicators.tsx` (connection badge, offline and protocol banners, multi-host status button, Start daemon), `chips.tsx`, toasts. |
| `src/features/` | One folder per feature: `sessions`, `chat`, `approvals`, `new-session`, `diff`, `terminal`, `prs`, `projects`, `artifacts`, `tickets`, `routines`, `repos`, `rooms`, `bots`, `settings`, `remotes`, `palette`. `LeashFeatures.tsx` provides the terminals controller, bots manager and new-session overlay; `LeashUi.tsx` puts every view in the shell and is what the apps render. |
| `src/components/` | Primitives, overlays, bottom sheet, side drawer, split view, swipe-back view and tab pager; `PhosphorIcon` (the Phosphor Regular SVGs inlined from `@phosphor-icons/core`), `ListSkeleton` (placeholder rows until the first snapshot), `AgentIcon` (agent logos from `src/assets/agents/`) and `ModelEffortPicker` (model, effort and permission mode from the agent catalog). |
| `src/hooks/` | Breakpoints (`useBreakpoint`; "wide" is Tailwind's `lg`, 64rem), media queries, `useHotkeys`, `useVisualViewport` (iOS keyboard). |
| `src/lib/` | Formatting, markdown, mentions, timeline grouping, image resizing, swipe thresholds, device checks; `agent-catalog.ts` (choices from the catalog) and `agent-modes.ts` (the agent's permission modes and the Shift+Tab cycle). |
| `src/theme.css` | Theme tokens both apps import, the OpenMono `@font-face` rules (SIL OFL 1.1, files in `src/assets/fonts/`) and the rule that sizes inlined Phosphor SVGs. |
| `test/` | Vitest tests (section 7), with a fake daemon, fixtures and helpers. |

Code splitting: a feature's shell view is a small `view.tsx` (label, icon, badge, deep-link route) that loads the view itself with Solid's `lazy()` inside `<Deferred>` (`src/components/Deferred.tsx`). Sessions and Approvals load up front; PRs, Projects, Artifacts, Tickets, Routines, Repos, Terminals and Settings, the diff viewer (`features/diff/slot.tsx`) and the terminal emulator (`features/terminal/slot.tsx` and `features/terminal/view.tsx`, wterm and libghostty) are separate chunks fetched the first time they're shown. Projects is intentionally lazy (`features/projects/view.tsx` is only the light entry; the summary, attention panel and interactive SVG graph load in the chunk); Artifacts is lazy too (`features/artifacts/`), with its list and viewer loading on first open. Keep a new view's heavy code out of its `view.tsx`, and out of anything the shell imports, or it lands in the main bundle again.

Layout follows the window width, not the app: at 1024 px and wider the shell is a sidebar plus header and list/detail views sit side by side; below that it has bottom tabs with "More", and details push over their list. The desktop window can be resized below 1024 px (its minimum width is 960), and a tablet in landscape gets the wide layout.

**The `Platform` contract** (`src/platform.ts`):

| Member | Desktop (Tauri) | PWA |
| --- | --- | --- |
| `kind` | `"desktop"` | `"pwa"` |
| `localDaemon()` | `invoke("daemon_connection")`; throws with its `error` | The daemon serving the page (`baseUrl: ""`) with the token from `localStorage` (`leash_pwa_token`) |
| `startDaemon()` | `invoke("start_daemon")` | absent |
| `basePath` | `""` | the build's base path (`VITE_BASE_PATH`) |
| `setToken()` | absent (the shell supplies the token) | stores or clears the token |
| `onNavigate()` | `leash://` links from the deep-link plugin (`getCurrent` at start, `onOpenUrl` after), mapped to `#/…` by `appLinkToHash` | messages from `sw.js` when a push notification is tapped |
| `setTheme()` | `invoke("set_app_theme")` updates the native theme, Dock icon and `.app` bundle icon for the active theme | swaps the `<link rel="manifest">` and apple-touch icons to the resolved theme's files and persists the resolved theme in IndexedDB for `sw.js` notification icons (`src/lib/pwa-theme.ts`) |
| `openExternal`, `copyText` | opener and clipboard-manager plugins | `window.open`, `navigator.clipboard` |
| `push` | absent | Web Push through the service worker (`apps/pwa-ui/src/lib/push.ts`) |

`localDaemon()` is called again after every connection loss, so it must return the current address, not a cached one. Outside Tauri (`bun run dev` in a browser), `apps/desktop-ui/src/platform.ts` falls back to a browser platform: relative URLs proxied by Vite, the token from `?token=` or `localStorage` (`leash_token`), and a `setToken` so the token screen works.

### `apps/desktop-ui` and `apps/pwa-ui`

Each app is `src/main.tsx` (renders `<LeashUi platform={platform} />`), `src/platform.ts` and `src/index.css`. The PWA adds `src/lib/push.ts` (service worker registration and the browser side of Web Push), `src/lib/manifest.ts` and `src/lib/pwa-theme.ts` (theme-specific manifests, apple-touch/manifest switching and the IndexedDB theme mirror for notifications), `public/sw.js` and the manifests emitted by `vite.config.ts`; `VITE_BASE_PATH` sets its base path so it can be hosted under a sub-path behind a proxy. Features never go into an app.

**State flow in the UI.** `DaemonProvider` builds a multi-host store (`createDaemonStore`) over the connection. Each host (the local daemon and every connected remote) owns an independent `HostStore` (`createHostStore`) with its own `DaemonState`, `/ws` event stream, in-flight replay buffer, and timeline pagination state. On start and on every (re)connect each host fetches its own snapshot (`refreshAll`: status, sessions, approvals, questions, terminals, PRs, projects, tickets, routines, repos, rooms, bots) and reloads the session and room details that are open on that host. Every `/ws` event goes through `reduceDaemonEvent`, a pure function that patches that host's state in place and returns effects the event can't express: refetch a list (`prs_changed`, `projects_changed`, `artifacts_changed` and friends, plus status), reload a room, or show a notification (tagged with `{ hostId, hostName }`). Its `switch` is exhaustive over `DaemonEvent`, so a new Rust event fails `bun run typecheck` until the reducer handles it; at runtime an unknown event is ignored. Aggregated memos on the store (`allSessions`, `allRooms`, `allProjects`, `approvals`, `elicitations`, `allPrs`, `allRoutines`, `allArtifacts`, `allTerminals`) project records across all hosts tagged with `WithHost<T>` so views render unified collapsible host sections while routing every action to `daemon.apiFor(hostId)`.

**Hosts.** `connection.ts` owns the local daemon client (which also manages remote host definitions, SSH tunnels and tokens) plus a pool of direct remote clients keyed by `hostId` (`registerHost`, `unregisterHost`, `hostClient`, `hostApi`). Remote clients always use `basePath: ""` (never the local PWA subpath), and remote-management calls always go to `localApi`. On startup and reconnect, `DaemonProvider.syncRemotes()` attaches live `/ws` streams concurrently for every remote with `auto_connect !== false` (calling `connectRemote` via `localApi` first when an SSH tunnel or URL isn't up yet). Remote streams retry independently with backoff; the local stream relies on `createLocalRecovery` because its address has to be resolved again first. Routes for remote records use `#/host/<hostId>/…`, while local routes stay bare (`#/session/…`, `#/projects/…`).

**Recovery** (`recovery.ts`). When the local daemon's stream closes, a request finds nothing listening, or a request gets 401, `createLocalRecovery` takes over: each attempt asks the platform for the address again (`localDaemon()`), then probes `GET /api/status`, with a backoff of 1 s, 2 s, 4 s … capped at 10 s. A probe that answers reopens the stream and refetches; a 5xx from a proxy counts as down. Only a 401 that persists with the freshly resolved token shows the token screen. Until the daemon has answered once, the app shows a "Connecting…" screen, then an error screen with Retry (and Start daemon on the desktop); after that it keeps its data and shows a banner. Returning to the foreground, focus and `online` retry at once.

**Protocol check** (`version.ts`). The UI compares `DaemonStatus.protocol_version` with the `PROTOCOL_VERSION` it was generated from and shows a banner on a mismatch, saying which side is older. A daemon that sends no version counts as older.

## 3. Data flows

All flows end in the in-process event bus: a `tokio::sync::broadcast` channel of `DaemonEvent` created in `main.rs` and given to every manager. `/ws` forwards every event to each connected client, so UIs update from events and fetch full state with `GET` calls on load or reconnect.

### 3.1 PR fix: watch, poll, evaluate, queue, ACP prompt

1. **Watch.** `leash watch <pr>` (or the PWA/desktop UI) calls `POST /api/prs/watch`. `LeashEngine::watch_prs` parses the PR reference, checks with `gh` that the PR is open (live state, never only cached DB state), resolves the session identity (`resolve_session_by_native`: exact `session_id` or `(agent, native_session_id)` among non-archived sessions before falling back to a new session), and stores it in `prs` plus the `session_prs` join row. If the session belongs to a Project (directly or through a room), the PR automatically appears in that Project. By default the PR's current comments are marked as seen so only new activity is acted on.
2. **Poll.** `spawn_background_loops` runs a PR loop every `pollIntervalSec` (minimum 30). `poll_all_prs` takes `poll_lock` and calls `check_single_pr_locked` for each watched PR. `POST /api/prs/check` and `/api/prs/refresh` run the same path on demand.
3. **Fetch and filter.** `GhCli::fetch_activity` gets the PR view, comments, reviews, GraphQL review threads and check runs. `normalize_activity` turns them into `ActivityItem`s. Items already in `seen_items`, items from bots when configured, and resolved threads are dropped. For failing checks the engine also fetches the tail of the failed log. Closed or merged PRs are retained here: `mark_pr_terminal` records `pr_lifecycle`, `closed_at`, sets `watch_paused = 1` and clears pending items without deleting the PR, emitting `pr.merged`/`pr.closed` once and `projects_changed`. `leash unwatch` / `DELETE /api/prs` uses `pause_pr_watch` the same way, and `POST /api/prs/resume` re-checks live GitHub state before re-enabling the watcher.
4. **Human comments are not sent to the agent.** Human review comments are tracked in `human_comments`. The agent leaves a draft reply with `leash draft` (`POST /api/pr-draft`), and the user decides what to post.
5. **Evaluate.** Merge conflicts skip the evaluator and are queued directly. For the other fresh items the engine runs `ClaudeEvaluator`, which spawns `claude -p` with the evaluation prompt and a budget cap, and parses a JSON `Verdict` (act or not, with a reason). Cost and count are added to `prs` and `sessions` (`eval_cost_usd`, `eval_count`).
6. **Queue.** If the verdict says to act, `Store::add_pending` writes rows to `pending_items` for the PR's session. All fresh items are then marked seen.
7. **Deliver.** `deliver_pending_locked` runs after each poll. For each session with pending items it skips paused sessions and sessions that are already running, starting or waiting for approval, and stops when `spawn.maxConcurrent` is reached. It groups items by PR, renders `fixPromptTemplate` (`render_fix_prompt`, which fills `{{sessionId}}` and always leaves a `Leash Session ID: <id>` line) and calls `AgentRuntime::send_prompt`. On success it clears the pending rows and sets the PR status to `fix_running`. On failure it unmarks the items as seen so the next poll retries, and sets `spawn_failed`.
8. **ACP.** `send_prompt` pushes a `QueuedPrompt` onto the session's queue and tells the session worker to drain it. The worker sends an ACP `session/prompt` to the agent process and streams updates back (section 3.2).
9. Each step also writes `pr_events` (visible in the PR history) and emits `PrsChanged`.

Jira follows the same pattern (`poll_jira` creates a session for a picked ticket and sends it a prompt); routines (`tick_routines`) start or reuse a session on a cron schedule.

### 3.2 A user prompt from the PWA: HTTP, ACP, WebSocket events

1. The UI opens `GET /ws` once (with the token) and keeps it open. After a drop it reconnects (for the local daemon through recovery, section 2) and refetches; returning to the foreground does the same.
2. The user sends a message: `POST /api/sessions/{id}/prompt` with `{text, images, files}`. The route allows bodies up to 25 MB. `validate_prompt_images` and `validate_prompt_files` check them (images up to 15 MiB each; UTF-8 text files up to 256 KiB each and 1 MiB total), and `AgentRuntime::send_prompt` queues the prompt with `PromptSource::User`. The engine and the room manager call the same method with their own source (`PrHandoff`, `PrFix`, `Ticket`, `Routine`, `Room`), which the queued prompt and its `UserMessage` keep so the UI can show who sent it. The response is `{ok, queued, queue_id, queued_prompts}`. If a turn is already running the prompt waits in the queue and `QueueUpdated` and `SessionUpdated` are emitted.
3. `AcpRuntimeManager::ensure_worker` starts a worker task for the session if there is none. The worker (`run_acp_session`) gets a connection from `AcpProcessPool::get_or_spawn`. The pool keeps one child process per `(AgentKind, command)` and routes ACP session ids to the right Leash session, so several sessions, including bots in a room, share one process. When the agent supports `session/load`, a session is resumed from its stored `native_session_id` after a daemon restart.
4. The worker sends `session/prompt` to the agent over the child's stdio.
5. The agent streams `session/update` notifications. `handle_session_update` converts them into `TimelineItem`s (user and agent messages, thoughts, tool calls, plans) and emits `MessageDelta` for text chunks and `TimelineItem` for finished items. The timeline is persisted in `acp_events` incrementally: each checkpoint inserts only the items appended since the last sync and rewrites only the rows whose item changed in memory (`Store::sync_acp_timeline`), instead of deleting and reinserting the whole session timeline. Token usage, ACP config options (model, mode, effort) and available slash commands (skills included) update the session summary (`usage_json`, `config_options_json`, `available_commands_json`) and emit `SessionUpdated`. ACP v1 does not type skills, so `agent_skills.rs` scans the global skill directories, classifies advertised commands that match a skill (also honoring provider markers such as `$name` and `commandType: Skill`), and appends OpenCode's missing skills; command names are deduplicated.
6. When the turn ends the worker sets the status back to idle, drains the next queued prompt, and emits `SessionUpdated` plus a `Notification` (`turnFinished`). OpenCode's adapter doesn't report a title, so the worker also fills a default title from ACP `session/list` (again shortly after the turn, for the generated title), while an agent or explicit title is left alone.
7. The UI's reducer appends deltas from `/ws` to the session's timeline and replaces its copy of the session on `SessionUpdated`.

### 3.3 Approval request

1. During a turn the agent sends an ACP `session/request_permission` request; its own permission mode (an ACP config option) decides when. Leash never answers one itself.
2. The daemon stores a `PendingApproval` in the session state with a oneshot responder, appends a `PermissionRequest` timeline item, saves the approval to the `approvals` table, sets the status to `WaitingApproval`, and emits `TimelineItem`, `ApprovalRequested` and `SessionUpdated`. The ACP request stays open and the agent waits.
3. `emit_notification` broadcasts `Notification { event: "approvalNeeded" }`. `WebPushService` forwards it as a Web Push message, and the OS forwarder in `notify.rs` sends an OS notification if `notifications` allows it and no UI window is focused.
4. The user picks one of the agent's options, or Deny: `POST /api/sessions/{id}/approvals/{request_id}` with an option id (or `null` to cancel). The UI only offers option ids the agent sent, since any other id reaches the agent as a cancellation while the timeline records it as chosen; it adds a Deny (`null`) only when the agent offered no reject option. `AgentRuntime::resolve_approval` marks the timeline item, updates `approvals`, sends the choice through the oneshot responder to the waiting ACP handler, and emits `ApprovalResolved` and `SessionUpdated`. `GET /api/approvals` lists everything pending across sessions.

### 3.4 Question (form elicitation)

1. Leash initializes each ACP agent with the `elicitation.form` client capability. When an agent needs an answer it sends `elicitation/create` with a flat JSON Schema (`session_id`, optional `tool_call_id`, message and object properties).
2. The daemon stores a `PendingElicitation` in the session state with a oneshot responder, appends an `ElicitationRequest` timeline item, and emits `TimelineItem`, `ElicitationRequested` and `SessionUpdated`. It is not persisted as a separate table: an unanswered question can only be answered by the live ACP request, so `load_acp_timeline` marks leftovers `cancel`.
3. `emit_notification` broadcasts `Notification { event: "elicitationNeeded" }`, and the apps replace the chat composer with the question wizard (one question per step, Previous/Next, Submit on the last step, Dismiss always) and list the same question in the Approvals view.
4. `POST /api/sessions/{id}/elicitations/{request_id}` with `{"action":"accept","content":{...}}`, `decline` or `cancel` resolves it. `AgentRuntime::resolve_elicitation` marks the timeline item, stores the accepted content on it (`resolved_content`, so the timeline can show the Q&A later), sends the action through the oneshot responder, and emits `ElicitationResolved` (with the content) and `SessionUpdated`. Answers to fields marked `_meta.codex.isSecret` are masked before they are stored or broadcast. Only form mode is advertised; URL-mode requests are declined.
5. The task waiting on the responder also watches the request's `RequestCancellation` and the question's deadline (`expires_at_ms`, from `_meta.codex.autoResolutionMs`). If the agent sends `$/cancel_request` or the deadline passes, `withdraw_elicitation` removes the question, marks the timeline item `cancel`, and emits `ElicitationResolved` and `SessionUpdated`.

OpenCode (`question`), Claude Code (`AskUserQuestion`), Codex (`request_user_input`) and Antigravity (`ask_question`) reach Leash through their ACP adapters as the same `elicitation/create`, so no agent-specific path exists in the daemon. The schema differences (companion free-text keys such as `_custom`, `_other` and `_note`, Codex's "None of the above" option, secrets) are handled in `packages/ui-kit/src/lib/elicitations.ts`.

### 3.5 Todos (agent task lists)

1. A todo tool call is an ordinary ACP `ToolCall`/`ToolCallUpdate`, so it is persisted and streamed like any other tool. The daemon gives each agent a `TodoParser` (`crates/daemon/src/todos.rs`): OpenCode's `todowrite` reads `todos[{content,status}]`; Antigravity's `update_steps` reads `steps[{title,status}]` and `update_focus` supplies the current activity.
2. `TodoState` in the session state keeps the normalized `SessionTodo` list, the agent's focus, and when the list became terminal. It computes the total, the completed count, the current item, the finished flag and `completed_at_ms`; the UI only renders that snapshot.
3. On a change the daemon emits `SessionTodosUpdated`, and `SessionDetail.todos` carries the same snapshot for a detail fetch. When the list becomes terminal the daemon emits `todosCompleted` through `emit_notification` (the normal focus rule applies), and the UI keeps the strip visible for five seconds based on `completed_at_ms`.
4. A user prompt arms a one-shot reminder for a list created during that turn. If the turn ends normally with the list still open, the worker queues a `PromptSource::TodoReminder` prompt listing the open items and telling the agent to reconcile the list and stop. It skips cancelled/error turns, pending approvals or questions, already-queued prompts and room bots, and clears the arm at every turn end so it cannot loop. The reminder is a normal persisted `UserMessage`, shown as a Leash bubble; its turn does not send an OS notification.
5. On worker start and for a stopped session, `todos::rebuild` replays the persisted timeline through the same parser. No separate table is needed, and the UI never scans the timeline.

### 3.6 Terminal session

1. `POST /api/terminals` with a `CreateTerminalRequest` (command, cwd, size) calls `TerminalBackend::spawn`. `EmbeddedGhosttyBackend` opens a PTY with `portable-pty`, spawns the command (the user's shell by default) and starts two threads: a reader that pushes PTY output to the emulator and to subscribers, and an actor thread that owns the `ghostty-vt` terminal (it is not `Send`) and the PTY writer. It emits `TerminalUpdated`.
2. Attaching to a multiplexer session uses `POST /api/multiplexers/{name}/attach`. The `MultiplexerPowerUp` returns an attach command (for example `tmux attach -t x`) which is spawned as an embedded terminal.
3. A client opens `GET /ws/terminals/{id}`. The daemon first sends a `Snapshot` message (the VT state as base64 plus size and title) so a reconnecting client gets the current screen, then streams `Output`, `Title` and `Exited` messages.
4. The client sends `Input` and `Resize` messages (JSON with base64 payload), or binary frames, which are written to the PTY or applied as a resize.
5. `DELETE /api/terminals/{id}` kills the process and emits `TerminalRemoved`.

The message types are `TerminalServerMsg` and `TerminalClientMsg` in `crates/protocol`.

### 3.7 Projects and lifetime of archived work

Projects are a local grouping layer over sessions without adding runtime processes of their own.

1. **Create/update.** `POST /api/projects` inserts a `projects` row and optionally attaches `from_session_id`/`from_room_id` as `project_origin = attached`. `PATCH /api/projects/{id}` updates title, description or status (`open`, `completed`, `canceled`). Every write emits `ProjectsChanged`.
2. **Attach/detach.** `POST /api/projects/{id}/attach` first checks the reopen guard (`projects::ensure_project_for_write`): if the Project is `completed`/`canceled` and `reopen_project` is not true, the handler returns `409 {"error":"project_not_open"}`; with `reopen_project: true` it reopens the Project to `open` and proceeds. Detach always goes through `GET /api/projects/{id}/detach-preview`, which validates `project_origin == attached` and computes `affected_prs` from `session_prs` (PRs linked to that session/room members that have no other session/room left in the Project); `POST /api/projects/{id}/detach` re-runs that validation, clears `project_id`/`project_origin` and leaves the session, room and PR watchers running.
3. **Detail assembly.** `projects::detail` builds `ProjectDetail` in one pass: direct sessions and room members (including archived ones, reading live summary state before stored summaries), rooms, PR nodes from `session_prs` with lifecycle/paused state and session ids, repo nodes keyed by `host/owner/repo` (derived from session/room paths via `worktrees::origin_of` and PR refs), and the attention list (pending approvals/elicitations of active sessions/rooms plus open/drafted human comments on open PRs; archived members and merged/closed PRs are excluded). `GET /api/projects` reuses the same builder for summaries and supports `?status=`.
4. **Archive instead of delete.** `stop_session` (`acp.rs`) and `delete_room` (`rooms.rs`) check `project_of_session` / `rooms.project_id`. Outside a Project they keep hard delete. Inside a Project they cancel running work, pause PR watchers owned by the member(s) with `pause_pr_watch`, set `archived_at` (and room member sessions), keep the rows so history stays attached, emit `SessionRemoved`/`RoomRemoved` plus `PrsChanged` and `ProjectsChanged`, and reject later mutations with `409 Conflict` (`archived`). `prune_orphan_sessions` skips sessions with a Project link, archived sessions, and room members of a Project room.
5. **Clients.** The apps hold `ProjectSummary[]` in the daemon store; `reduceDaemonEvent` handles `projects_changed` as a refresh effect (and marks it replayable across snapshot refreshes), and `features/projects` is a lazily loaded view with an interactive graph loaded only when opened. Clicking a session or room node renders `SessionChat` / `RoomChat` in `embedded` mode inside the Project's resizable right rail (header actions are reported to the host header, and Actions stacks as an inline rail beside the chat on wide screens while narrow layouts use the drawer); archived members load read-only on demand, with their details kept in `archivedSessions` / `roomDetails` so they never re-enter the active Sessions/Rooms lists. Creating a session or room from the Project passes an `onCreated` callback to the New Session overlay (and `{ navigate: false }` to room creation) so the new member opens in that same rail while a pending-node guard keeps it selected until the Project detail refresh includes it. The CLI calls the same endpoints through `leash project ...`, using the shared daemon errors to translate the reopen guard and detach preview for users.

### 3.8 Artifacts: streaming publish and sandboxed serving

1. **Publish.** `leash artifact publish` streams the body to `POST /api/artifacts` as raw `application/octet-stream` with metadata in the query (`title`, `kind`/`format`, `agent`, `session_id`, `room_id`, `project_id`, `filename`); the Unix socket path copies the body into the request stream, and `--host` uses streaming `curl` with an extended timeout. Context comes from explicit flags or `$LEASH_SESSION_ID`, `$CLAUDE_CODE_SESSION_ID` and `$CODEX_THREAD_ID`, resolved by `resolve_session_by_native`; PR intro/fix and markdown-routine prompts carry a `Leash Session ID: <id>` line (from `{{sessionId}}` in the default templates, or appended when a custom template lacks it) so shared ACP sessions can pass `--session`; room membership fills `room_id`/`room_title`. An unresolved session or room publishes unlinked with a CLI stderr warning rather than guessing from `cwd` (stdout still prints only the URL), and the CLI also warns when no context was provided at all. `ArtifactSpool` spools chunks into `$LEASH_HOME/artifacts/.tmp-<rand>`, enforcing the `kind`'s configured limit as bytes arrive (`DefaultBodyLimit` is sized to the largest configured limit, while the specific kind limit is enforced during the stream) and updating a SHA-256 hasher. At commit it validates UTF-8 for `html`/`markdown` or magic bytes for `image`/`video`, resolves the title, assigns a fresh 128-bit hex id, atomically renames to `<id>.<ext>` (`0640`), and inserts the `artifacts` row. If the DB insert fails the file is removed. The handler emits `DaemonEvent::ArtifactsChanged` (wire name `artifacts_changed`), plus `ProjectsChanged` when a linked project is affected.
2. **URL resolution.** The publish response carries `url`: when `config.publicUrl` is set it is `<publicUrl>/artifacts/<id>` (trailing slash trimmed, subpath preserved); otherwise, if a loopback HTTP listener is active, `http://127.0.0.1:<port>/artifacts/<id>`; otherwise (Unix socket only) the relative `/artifacts/<id>`. Previews in the UIs never use `publicUrl`: they build preview/media/download URLs from the active connection's `baseUrl` plus `platform.basePath`.
3. **Serving.** Direct capability routes require no daemon token and are matched before the static PWA fallback. `GET|HEAD /artifacts/{id}` serves the sandboxed document/media (HTML/Markdown/rendered Markdown, images, and `file` as attachment); `video` supports `Accept-Ranges: bytes`, `206 Partial Content`, `416 Range Not Satisfiable` and `HEAD`, streaming from the file handle (`ReaderStream`). `GET /artifacts/{id}/embed` exists only for `html` and `markdown`; `GET /artifacts/{id}/download` forces `Content-Disposition: attachment` with the sanitized original filename (CR/LF, quotes, controls and path separators stripped) plus `filename*=UTF-8''…`. All `/artifacts/{id}*` responses send `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. The direct route adds `X-Frame-Options: DENY` and `frame-ancestors 'none'`; the embed route keeps the same per-kind `sandbox` CSP but uses `frame-ancestors *` and omits `X-Frame-Options`. CSP sandboxes never include `allow-same-origin` (opaque `null` origin), Markdown rendering is script-free, and SVG is never served inline. Management routes `/api/artifacts*` sit behind `check_auth`: `POST /api/artifacts`, `GET /api/artifacts` (filters and `total_bytes`), `GET`/`DELETE /api/artifacts/{id}`, and `GET /api/artifacts/{id}/content` (rendered HTML for API/tests). Deleting removes the row and file and emits `ArtifactsChanged` (and `ProjectsChanged` when linked).
4. **Embed instead of `srcdoc`.** HTML/Markdown previews in the apps use `<iframe sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox" src="{activeBase}/artifacts/{id}/embed">`, never `srcdoc`. A `srcdoc` iframe inherits the embedding document's CSP — inside Tauri the shell injects its own CSP into the webview document — which would block the artifact's inline scripts/styles and break charts. A real URL response carries its own `/artifacts/{id}/embed` CSP headers, while `frame-ancestors *` allows framing from the PWA, Desktop (`tauri://localhost`) and remote hosts.
5. **Project union and lifecycle.** Project artifact queries are a dynamic union mirroring `session_prs`: `artifacts.project_id = P`, sessions of the Project (including room member sessions, active or archived), or rooms of the Project (active or archived). Detach preview returns `affected_artifacts`; attaching later brings existing artifacts into view. Foreign keys are `ON DELETE SET NULL` (never `CASCADE`) and `session_title`/`room_title` snapshots survive deletion, pruning or archiving; publishing from a live session of a completed/canceled Project is permitted.

## 4. Transport and auth

The same axum router (`build_router`) is served on two listeners.

| | Unix socket | Loopback TCP |
| --- | --- | --- |
| Address | `$LEASH_HOME/leash.sock`, mode 0600 | `--listen 127.0.0.1:<port>`; the CLI and desktop use port 0 and the daemon publishes the real address in `daemon-connection.json` |
| Used by | the CLI | desktop webview, PWA (through a reverse proxy), browser dev |
| Access control | file permissions | token |
| Non-loopback bind | not applicable | refused at start-up |

`--listen` is optional. When the daemon generates a token, it is written to `daemon-connection.json`. `--token` (or `LEASH_DAEMON_TOKEN`) sets one explicitly, and `--no-auth` disables the check.

**Token check.** `check_auth` in `server.rs` accepts the token either as `Authorization: Bearer <token>` or as `?token=<token>` in the query string. Every `/api/*` handler and `/ws` calls it first. The query form exists because browsers cannot set headers on a WebSocket handshake; the PWA stores the token from its first `?token=` URL and then removes it from the address bar.

**Artifact capability routes.** `/artifacts/{id}`, `/artifacts/{id}/embed` and `/artifacts/{id}/download` are the one exception: they are registered explicitly in `build_router` before the static PWA fallback, skip `check_auth` and do not accept `?token=` or a `requireAuth` flag. The 32-character lowercase hex id (128 bits of entropy) is an unguessable bearer capability; the daemon still only binds loopback, so reachability is limited to loopback/tailnet and a deleted artifact's URL stops working immediately. Embedding relies on the artifact's own response CSP rather than the parent document's.

**WebSocket event stream.** `GET /ws` sends a `Hello` event (version, pid, start time, home), then every `DaemonEvent` as one JSON text frame, with a `type` tag in snake_case. The events are: `hello`, `session_updated`, `session_removed`, `timeline_item`, `session_todos_updated`, `message_delta`, `approval_requested`, `approval_resolved`, `elicitation_requested`, `elicitation_resolved`, `queue_updated`, `terminal_updated`, `terminal_removed`, `prs_changed`, `projects_changed`, `artifacts_changed`, `tickets_changed`, `routines_changed`, `notification`, `bots_changed`, `room_updated`, `room_removed`, `room_message_added`, `room_bot_stream`, `room_bot_tool_call`, `room_handoff_paused`. A client that falls behind the 1024-event buffer silently skips events (`RecvError::Lagged` is ignored), so after a reconnect a client should refetch state instead of trusting the stream. Events carry the changed object or an id; `prs_changed`, `projects_changed`, `artifacts_changed`, `tickets_changed`, `routines_changed` and `bots_changed` carry nothing and mean "refetch". The client may send `EventsClientMsg` frames: `client_state { focused }` sets this connection's entry in `FocusTracker`, which is dropped with the connection. `DaemonProvider` sends it to the local daemon on connect and on `focus`, `blur` and `visibilitychange`, only from platforms with `sameMachineAsDaemon` (the desktop app), so a PWA on another device never holds back the daemon's OS notifications.

**CORS.** `build_router` adds a permissive `CorsLayer` (any origin, any method, any header). This is what lets the Tauri webview (origin `tauri://localhost` or the Vite dev server) call the daemon on `127.0.0.1:<port>` directly. Security rests on the token, loopback-only binding and the reverse proxy in front of any remote access, not on CORS.

**Compression and timeline pages.** A `CompressionLayer` (tower-http, Brotli and gzip) wraps the router and compresses only compressible content types, so JSON and the static PWA shrink while artifact media, event streams and WebSocket upgrades pass through untouched. `GET /api/sessions/{id}` accepts `limit`/`before`/`after`/`around`: `crates/core/src/timeline_cursor.rs` defines the per-item cursor shared by the SQLite store (`acp_events.cursor`), the daemon's live sessions and the TypeScript client, so a page is anchored to an item identity instead of a shifting row count.

**Remote hosts.** `config.json` can list other Leash daemons (`remotes`) reachable over HTTP(S) or through an SSH loopback tunnel. `RemoteHostManager` probes `/api/status`, opens `ssh -N -L` tunnels on request and closes them on disconnect and shutdown. The UIs and `leash --host` can then target them. The token for a remote host comes from `token` or the environment variable named in `tokenEnv`.

## 5. Persistence

### 5.1 SQLite (`$LEASH_HOME/leash.db`)

`Store::open` enables WAL, foreign keys and a 3 s busy timeout, then applies every migration in `MIGRATIONS` (`crates/core/src/db.rs`) that is newer than `meta.schema_version`, each in its own transaction. To change the schema, append a new entry to `MIGRATIONS`; never edit an existing one. `store.schema_version()` returns the last applied number. Migrations 1 to 10 are the schema of the earlier TypeScript implementation, so an existing `leash.db` opens unchanged.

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
| 15 | `agent_catalogs` table (each agent's probed models, thinking levels and modes). |
| 16 | `sessions.mode` and `bots.mode`: the agent's own permission mode, filled from `permission_mode` (`auto_edit` → `acceptEdits`, `auto_all` → `auto`), which is no longer used. |
| 17 | `sessions.title_source` (`default`, `agent`, `explicit`): the agent's ACP title replaces only a default or agent one. Existing PR, ticket, routine and room-member sessions and non-generated titles become explicit; a PR session without a title takes `repo#N`. |
| 18 | `room_messages.files_json` (text-file attachments on room messages). |
| 19 | Scripted routines: `routine_kv`, `routine_items` (copies legacy `tickets` rows under `jira-tickets`), and `routine_runs` (`trigger`, `logs_json`, `session_ids_json`). |
| 20 | `sessions.available_commands_json` (the agent's ACP slash commands and skills). |
| 21 | Local-first Projects: `projects` table; `sessions`/`rooms` gain `project_id`, `project_origin` (`created`/`attached`) and `archived_at`; `prs` gains `pr_lifecycle` (`open`/`merged`/`closed`), `watch_paused` and `closed_at`; `session_prs` M:N join table backfilled from existing `prs.session_id` rows that match a session (with `session_prs_pr`, `sessions_project`, `rooms_project` indexes). |
| 22 | Artifacts: `artifacts` table (`id` primary key, title, kind, MIME type, stored `filename` `<id>.<ext>`, original filename, size, SHA-256, agent, nullable `session_id`/`room_id`/`project_id` foreign keys with `ON DELETE SET NULL`, `external_session_id`, title snapshots and `created_at`) plus `artifacts_created_at`, `artifacts_session`, `artifacts_room` and `artifacts_project` indexes. |
| 23 | Timeline pagination: `acp_events.cursor` (deterministic per-item cursor, backfilled) and the `acp_events_session_cursor` index. |

Sessions created by a PR watch, a ticket or a routine are pruned when their owner row goes away; sessions with `manual = 1` survive. Sessions that belong to a Project, archived sessions, and members of Project rooms are never pruned: stopping them archives them, and their PRs stay linked so Project history and closed/merged PRs are retained.

### 5.2 Config (`$LEASH_HOME/config.json`)

- **Load.** At start-up `load_or_create_config` writes a default file if none exists, otherwise parses it with `serde_json` (missing keys get defaults) and calls `LeashConfig::validate`. Keys are camelCase. If the file is invalid the daemon still starts with defaults, keeps the error text, and reports it in `/api/status` so UIs can show it.
- **Validate.** `validate` checks `pollIntervalSec >= 30`, `routines.tickSec` between 10 and 300, non-empty `routines.bunCommand`, and the allowed values of `routines.session` and `routines.overlap`. It also validates `publicUrl` (empty, or `http(s)://` with a host and no query/fragment; trailing `/` trimmed; supports a subpath) and each `artifacts.max*Bytes` limit (1 byte to `MAX_ARTIFACT_LIMIT_BYTES`, 2 GiB).
- **Save.** `PUT /api/config` validates, then `save_config` writes `config.json.tmp` and renames it over `config.json`, so a crash never leaves a half-written file. The engine's in-memory copy is replaced.
- **Reload.** `leash reload` / `POST /api/reload` re-reads the file after a manual edit. Polling loops read the config on every iteration, so interval changes apply on the next cycle.

## 6. Protocol types

Wire types live in `crates/protocol/src/lib.rs` and are the single source of truth. The daemon and CLI import them. Conventions: structs and enums serialise with snake_case field and variant names (`#[serde(rename_all = "snake_case")]`; structs without an attribute use their Rust field names, which are already snake_case), `DaemonEvent` and the terminal messages use `#[serde(tag = "type")]`. `LeashConfig` in `crates/core/src/config.rs` is the exception and is camelCase.

The UI's TypeScript types are generated from these, never written by hand:

- **Protocol types.** `crates/core/tests/bindings.rs` exports every type in its `types!` list (the protocol types plus `LeashConfig` and its sub-structs) with [ts-rs](https://github.com/Aleph-Alpha/ts-rs) into `packages/ui-kit/src/daemon/generated/protocol/`, one file per type plus an `index.ts` that also exports `PROTOCOL_VERSION`. The test fails when the checked-in files differ from what the Rust types produce, so drift shows up in `cargo test`. ts-rs writes `#[serde(default)]` fields as required; `endpoints.ts` relaxes them for request bodies (`WithDefaults`).
- **Route table.** `crates/daemon/tests/routes.rs` parses the `.route(...)` calls in `server.rs` and writes `packages/ui-kit/src/daemon/generated/routes.ts` (`DAEMON_ROUTES`), failing when it is stale. The ui-kit client's `request(method, path)` only type-checks for a `(method, path)` pair in that table, and `test/daemon-endpoints.test.ts` checks that every JSON route has exactly one `createDaemonApi` method and every method targets a served route (the WebSockets and the static PWA files are listed in `NON_JSON_ROUTES`).

Regenerate both after changing a type or a route:

```bash
UPDATE_BINDINGS=1 cargo test -p leash-core --test bindings
UPDATE_BINDINGS=1 cargo test -p leash-daemon --test routes
```

**Protocol version.** `PROTOCOL_VERSION` in `crates/protocol/src/lib.rs` is reported as `DaemonStatus.protocol_version`. Bump it on any change a client built against the previous version could break on: a removed or renamed field, endpoint or event, or a changed meaning. Adding an optional field or a new endpoint doesn't need a bump. The UI shows a banner when the daemon's version differs from the one it was generated from (section 2).

To add a field or an endpoint end to end:

1. **Rust type.** Add the field to the struct in `crates/protocol/src/lib.rs`. Use `#[serde(default)]` (and `Option` where it makes sense) so older stored JSON and older clients keep working. A new type derives `TS` and goes in the `types!` list in `crates/core/tests/bindings.rs`.
2. **Storage or config.** If it is stored, append a migration to `MIGRATIONS` in `crates/core/src/db.rs`, update the query and row mapper in `Store`, and extend the migration test at the bottom of `db.rs`. If it is config, add it to `LeashConfig` (with a default and, if needed, a `validate` rule) and to the field list in `packages/ui-kit/src/features/settings/fields.ts`.
3. **Daemon.** Fill the field in the daemon (`engine.rs`, `acp.rs`, `rooms.rs`, ...). For a new endpoint, add the route in `build_router` and the handler in `server.rs`, with `check_auth` first. A new `DaemonEvent` variant also needs a case in `packages/ui-kit/src/daemon/reducer.ts` (typecheck fails until it has one), and, if applying it twice gives the same result, an entry in `REPLAYABLE`.
4. **Regenerate** the protocol and the route table (above).
5. **Endpoint method.** For a new route, add an entry to `ENDPOINTS` and a method to `createDaemonApi` in `packages/ui-kit/src/daemon/endpoints.ts`. Ad-hoc JSON bodies the handler builds without a protocol type get a small type next to the others there, with a comment naming the handler.
6. **CLI.** If a CLI command should show it, update `crates/cli/src/main.rs`, and `skills/leash/SKILL.md` if agents are affected.
7. **UI.** Use it in the feature under `packages/ui-kit/src/features/`, with a test in `packages/ui-kit/test/`, then run the checks in section 7.
8. **Docs.** Update `docs/features.md` (and the config table if it is a setting).

## 7. Build and test

The toolchain is pinned in `mise.toml` (`mise install`). Use `mise exec -- <cmd>` if mise is not activated in your shell.

**Rust crates** (protocol, core, daemon, cli), from the repository root:

```bash
cargo build                         # target/debug/leash-daemon, target/debug/leash
cargo build --release
cargo test
cargo clippy --all-targets
cargo fmt --all --check
```

The daemon's embedded terminal uses `ghostty-vt`, whose build script downloads a prebuilt `libghostty-vt` from `release.files.ghostty.org` (sandboxed sessions must allow that host, plus crates.io). `GHOSTTY_VT_FROM_SOURCE=1` builds it from source with Zig instead (`mise.toml` pins `zig`); `GHOSTTY_RELEASE_DIR` uses an already downloaded release.

Run a throwaway daemon that does not touch your real data:

```bash
LEASH_HOME=$TMPDIR/leash-dev cargo run --bin leash-daemon -- --listen 127.0.0.1:47821 --token dev-secret
LEASH_HOME=$TMPDIR/leash-dev ./target/debug/leash status
```

`--no-pollers` turns off the background PR, Jira and routine loops. `--static-dir apps/pwa-ui/dist` serves a built PWA from the same listener.

**Frontends** (Bun workspace). Run `bun install` once at the repository root; it installs `packages/ui-kit` and both apps from the one `bun.lock`. The root `package.json` also has `bun run typecheck`, `bun run test` and `bun run build`, which run that script in every workspace package that has it.

`packages/ui-kit`:

```bash
cd packages/ui-kit
bunx playwright install chromium    # once: the browser the tests run in
bun run typecheck
bun run test                        # Vitest browser mode
bun test ./test                     # only the logic tests, without a browser
```

`bun run test` runs every file in `test/` in a real headless Chromium (Vitest browser mode with Playwright), twice: once as `desktop` at 1280×800 and once as `phone` at 390×844, so each feature is checked in both layouts. `*.browser.test.tsx` files render components; the other `*.test.ts` files are pure logic and also run under `bun test` (`bunfig.toml` skips the browser ones). `test/fake-daemon.ts` provides a fake WebSocket, a fake `fetch` and a fake platform, with fixtures in `test/fixtures.ts` and render helpers in `test/helpers-*.ts`.

Desktop UI (`apps/desktop-ui`) and PWA (`apps/pwa-ui`):

```bash
cd apps/desktop-ui
bun run dev          # Vite on 127.0.0.1:5173, proxies /api and /ws to LEASH_DAEMON_URL (default http://127.0.0.1:47821)
bun run typecheck
bun run build        # apps/desktop-ui/dist

cd apps/pwa-ui
bun run dev                                    # Vite on 127.0.0.1:5174, proxies like the desktop UI
bun run typecheck
VITE_BASE_PATH=/apps/leash/ bun run build   # apps/pwa-ui/dist; base path defaults to /
```

Open a dev server with `?token=<token>` when the daemon requires one. The apps have no tests of their own; their features live in ui-kit.

**Desktop shell** (`crates/desktop`, needs the Tauri CLI: `cargo install tauri-cli --version "^2"`):

```bash
cd crates/desktop
cargo tauri dev      # builds leash-daemon, runs `bun run dev` in apps/desktop-ui, builds and opens the shell
cargo tauri build    # builds leash-daemon --release and apps/desktop-ui/dist, then bundles the app
```

The shell looks for `leash-daemon` next to its own binary first, then on `PATH`. In `cargo tauri dev` both land in `target/debug/`. `cargo tauri build` copies `target/release/leash-daemon` into the bundle's `Contents/MacOS` (`bundle.macOS.files` in `tauri.conf.json`); Linux bundles don't carry the daemon yet, so install it on `PATH`. Set `LEASH_HOME` to a scratch directory to keep a dev app away from your real data.

`crates/desktop` is a workspace member but not a default member, so plain `cargo build` and `cargo test` skip Tauri; `cargo build -p leash-desktop` builds it.
