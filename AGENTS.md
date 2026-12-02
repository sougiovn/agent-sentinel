# Agent Sentinel — working agreement

Rust workspace (daemon, CLI, Tauri desktop shell) plus a Bun workspace for the UI: the shared SolidJS 2 package `packages/ui-kit` (`@sentinel/ui-kit`) and two thin apps that render it (`apps/desktop-ui`, `apps/pwa-ui`). `bun install` runs once at the root (one `bun.lock`). Behaviour reference: `docs/features.md`. Code layout and data flow: `docs/architecture.md`. Server/PWA setup: `docs/deployment.md`. Commands: `README.md`.

## Workflow

- **New features**: propose a plan and put open decisions to the user as numbered questions (Q1, Q2, …) before writing code. The user answers in that numbering.
- **A change is done** when its tests and docs are updated in the same change. Run through this before reporting back:
  - tests cover the new behaviour (Rust: `#[cfg(test)]` modules next to the code; UI: `packages/ui-kit/test/`)
  - `docs/features.md` (behaviour, config table, CLI reference, HTTP API, UI shortcuts), `README.md`, and `docs/deployment.md` / `docs/architecture.md` when they're affected
  - `skills/sentinel/SKILL.md` when anything an agent session does changes (`sentinel watch`, `draft`, prompts). The CLI embeds it, so `sentinel skill install` ships the new text.
- **Verify**: `cargo test`, `cargo clippy --all-targets`. For UI changes, `bun run typecheck` and `bun run test` in `packages/ui-kit` (the tests need `bunx playwright install chromium` once), and `bun run typecheck` plus `bun run build` in each app you touched. After changing a protocol type, a config struct or a route, regenerate the TypeScript with `UPDATE_BINDINGS=1 cargo test -p sentinel-core --test bindings` and `UPDATE_BINDINGS=1 cargo test -p sentinel-daemon --test routes`; plain `cargo test` fails while they're stale. For the desktop shell, `cargo build -p sentinel-desktop`. For changes the user will try live, `cargo build --release`; `~/.local/bin/sentinel` and `sentinel-daemon` link to `target/release/`, and the running daemon picks them up only after `sentinel restart`.
- **Commits**: only when asked. Plain `git` directly on `main` (no GitButler, no branch). Conventional commits, one per concern (feature, fix, tests, docs split when they stand alone). Push only when asked: `git push origin HEAD:main`.
- `SPEC.md` is local and gitignored; it stays out of history.

## Code conventions

- **Sessions are the core entity.** PRs, tickets, routines and rooms hang off agent sessions; the Sessions view is the main view in both frontends.
- **Tickets are source-agnostic.** Jira is one flavour (GitHub Issues is planned): name settings, UI and types "ticket", and keep Jira specifics in `crates/core/src/jira.rs` and the Jira settings group.
- **Database**: schema changes append a migration to `MIGRATIONS` in `crates/core/src/db.rs` and extend its tests. Never edit an existing migration. Migrations 1–10 are shared with v1's schema; don't reuse their numbers. Edit the live DB (`~/.config/sentinel/sentinel.db`) only while the daemon is stopped.
- **Config**: a new key goes in `SentinelConfig` (`crates/core/src/config.rs`, camelCase via serde, with a default and any limits in `validate`), the Settings field list (`packages/ui-kit/src/features/settings/fields.ts`), and the config table in `docs/features.md`; then regenerate the bindings so the TypeScript `SentinelConfig` follows. Unknown keys are dropped on save, so renames need a migration path.
- **API**: request/response types live in `crates/protocol`. A new endpoint is a route plus handler in `crates/daemon/src/server.rs` (call `check_auth` first), a method on the CLI's client in `crates/cli/src/main.rs` if the CLI needs it, regenerated bindings and routes, and an entry in `ENDPOINTS` plus a method in `createDaemonApi` (`packages/ui-kit/src/daemon/endpoints.ts`); `test/daemon-endpoints.test.ts` fails until every route has one. Never hand-write protocol types in TypeScript: they come from `packages/ui-kit/src/daemon/generated/`. A new `DaemonEvent` needs a case in `daemon/reducer.ts`. Bump `PROTOCOL_VERSION` (`crates/protocol`) on a breaking change: a removed or renamed field, endpoint or event. The CLI and frontends only talk to the daemon over its API (Unix socket for the CLI, HTTP/WS for the frontends).
- **Daemon lifecycle**: one daemon per `$SENTINEL_HOME`; it exits if `sentinel.sock` already answers. The CLI and desktop app start it detached with `--listen 127.0.0.1:0`; it writes `daemon-connection.json`. Keep both starters in sync (`crates/cli/src/main.rs` `ensure_daemon_started`, `crates/desktop/src/lib.rs` `ensure_daemon`). The desktop shell starts it only at launch and on `start_daemon`; `daemon_connection` re-reads `daemon-connection.json` each call, since the UI resolves the daemon again after every connection loss.
- **Security**: HTTP/WS handlers require the token unless the daemon runs with `--no-auth`; the Unix socket is trusted (0600). Never bind non-loopback addresses.
- **Agents**: launched through ACP (`crates/daemon/src/acp.rs`), one shared adapter process per agent kind. Prompts to agents keep them from renaming the session and from answering human comments. Sentinel never answers a permission request: the agent's own ACP `mode` option decides when it asks, and every request goes to Approvals. Model, effort and mode are ACP config options; forms pick them from the agent catalog (`crates/daemon/src/catalog.rs`, probed daily), never free text.
- **Notifications**: emit through `emit_notification` (`crates/daemon/src/notify.rs`) with a `link` route (`session/{id}`, `room/{id}`, …); the daemon alone sends OS notifications (as the app's bundle id on macOS), skipped while a UI reports a focused window. The apps only toast, and the desktop app opens `sentinel://{route}` links. Keep the OS sender behind `OsNotifier` so tests never touch Notification Center.
- **Human PR comments** are for the user: Sentinel tracks them and agents leave drafts via `sentinel draft`; agents reply only to bots.
- **Frontends**: SolidJS 2 (`@solidjs/web`), `@ui-sdk/solid`, Tailwind v4. Features live in `packages/ui-kit` only, and both apps get them; an app provides its `Platform` (`packages/ui-kit/src/platform.ts`) and nothing else. Shared code asks the platform for what differs, never which app it runs in. Layout follows the width (`useBreakpoint().isWide()`, Tailwind `lg`), not the app: wide is sidebar plus side-by-side panes, narrow is bottom tabs plus pushed pages. Every new shortcut goes in the shortcuts table in `docs/features.md`. Any agent selector shows `AgentIcon`; any agent/model/effort/mode field uses `ModelEffortPicker`; lists show `ListSkeleton` until `state.loaded`. The UI must keep working on iOS standalone (visualViewport, 16px inputs, no hover-only actions).

## Tests

- Rust tests run against temp dirs; never point them at the real `~/.config/sentinel`. Use `--no-pollers` and a temp `SENTINEL_HOME` when running a daemon by hand.
- UI tests run in real Chromium (Vitest browser mode) at both viewports, `desktop` 1280×800 and `phone` 390×844; a feature test should pass in both. Use the fake daemon, fixtures and helpers in `packages/ui-kit/test/` (`fake-daemon.ts`, `fixtures.ts`, `helpers-*.ts`) instead of a real daemon. Pure logic goes in `*.test.ts` (also runs under `bun test ./test`), components in `*.browser.test.tsx`.
- The Claude Code sandbox delivers no `fs.watch` events and blocks most network; make watchers and external commands injectable and fake them in tests.

## Live testing

- `acli`, `gh`, `cargo` (crates.io) and Rex calls from a sandboxed session may need the user to allow the network or socket; ask rather than work around it.
- Stop every daemon, terminal and agent session you start for a test before finishing.
