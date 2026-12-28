# Leash

A background daemon that runs and watches AI coding agents (Claude Code, Codex, OpenCode, Antigravity). Hand it a GitHub PR from an agent session and it polls for new review comments, failing checks and merge conflicts, asks a cheap Claude model whether they need work, and sends the agent a prompt to fix them. It also runs scheduled, polling, and event-driven routines — either Markdown prompts or full Bun/TypeScript apps with npm packages.

Leash talks to agents over the [Agent Client Protocol](https://agentclientprotocol.com) (ACP), so it owns their sessions: it starts them, resumes them, queues prompts and holds their permission requests until you answer. You follow and steer them from:

- the **desktop app** (Tauri, macOS and Linux) and the **PWA** (served by the daemon, for phones and for a daemon on a server you reach over Tailscale). They are the same UI: sessions and multi-bot rooms, approvals, agent task lists, PRs and human comment drafts, local projects with an interactive graph, routines, repos and worktrees, a diff viewer, embedded terminals, settings and remote hosts, laid out for a wide window or a phone;
- the **`leash` CLI**, which agents use to hand off PRs and organize work in projects.

The daemon keeps running when the app is closed, so agents and pollers don't stop with the window.

See [docs/features.md](docs/features.md) for how each part behaves, [docs/routines.md](docs/routines.md) for scripting routines with Bun, [docs/deployment.md](docs/deployment.md) for running the daemon on a server, and [docs/architecture.md](docs/architecture.md) for how the code is laid out.

## Install (macOS)

Requirements: Xcode command-line tools (`xcode-select --install`) and [mise](https://mise.jdx.dev). `mise` installs Rust, Bun, `gh` and Zig. The first build downloads a prebuilt `libghostty-vt` for the embedded terminal from `release.files.ghostty.org`; Zig is only used when building it from source (`GHOSTTY_VT_FROM_SOURCE=1`), and `GHOSTTY_RELEASE_DIR` points the build at a downloaded copy for offline builds.

```sh
mise trust && mise install
bun install                                # once, at the repository root: the UI workspace (packages/ui-kit and both apps)
cargo build --release                      # → target/release/leash, target/release/leash-daemon
ln -s "$PWD/target/release/leash" "$PWD/target/release/leash-daemon" ~/.local/bin/
leash skill install                     # teaches Claude Code, Codex, OpenCode and Antigravity to hand off PRs
gh auth login                              # if gh isn't authenticated yet
```

Agents need their CLI and, for Claude and Codex, an ACP adapter:

| Agent | Needs |
| --- | --- |
| Claude Code | `claude`, plus `claude-agent-acp` on `PATH` or `npx` (Leash then runs `npx -y @agentclientprotocol/claude-agent-acp`) |
| Codex | `codex`, plus `codex-acp` on `PATH` or `npx` |
| OpenCode | `opencode` (`opencode acp`) |
| Antigravity | `agy` (`agy acp`) |

`leash agents` shows what the daemon finds. Jira tickets also need the [Atlassian CLI](https://developer.atlassian.com/cloud/acli/) (`acli jira auth login`). Rex, Herdr, `hc` and tmux are optional: Leash can attach their sessions inside its own terminals.

If you run Claude Code with its sandbox on, add `~/.config/leash/leash.sock` to `sandbox.network.allowUnixSockets` in `~/.claude/settings.json`, or `leash watch` from your sessions can't reach the daemon.

### Desktop app

Install the Tauri CLI once with `cargo install tauri-cli --version "^2" --locked`. Then:

```sh
mise run dev           # development: builds the daemon, starts the UI dev server and opens the app
mise run build         # release: builds CLI, daemon, PWA and target/release/bundle/macos/Leash.app
mise run install       # builds and installs CLI/daemon symlinks, /Applications/Leash.app, skills and restarts daemon
```

Or run Tauri directly from `crates/desktop`:

```sh
cd crates/desktop
cargo tauri dev        # development: builds the daemon, starts the UI dev server and opens the app
cargo tauri build      # → target/release/bundle/macos/Leash.app and a .dmg
```

The bundled app carries its own `leash-daemon`. On launch it attaches to the daemon already running for `~/.config/leash` (started by the CLI or a previous launch), or starts one in the background. When the daemon restarts, the app finds it again by itself; when it is stopped, the app says so and offers **Start daemon**. Apps opened from Finder don't get your shell's `PATH`, so the app reads it from your login shell before starting the daemon; if `leash agents` in the app shows an agent as missing that works in your terminal, that's where to look.

Notifications: the daemon sends macOS notifications as Leash (its name and icon; clicking one opens the session or room in the app) once the app has been opened once (e.g. from `/Applications`) so macOS knows it; run `leash restart` if the daemon was already running. Until then they come from Script Editor, which macOS mutes until you allow it in System Settings → Notifications. No `terminal-notifier` is needed. While a Leash window is focused you get the in-app toast instead.

## Usage

```sh
leash start                 # start the daemon in the background
leash watch <pr>...         # from inside an agent session: hand off PRs (links to the session's Project)
leash list [--scope active|paused|closed|all] | status | check [<pr>] | unwatch <pr> (pause) | resume <pr> | reload | stop | restart
leash project list | create <title> | show [<id>] | update <id> | attach <id> | detach <id>
leash comments <pr>         # human comments on a PR and the agent's drafts
leash draft <pr> <item> --summary … --change … --reply …   # from inside an agent session
leash routines [run <id> | check | install [<id>] | dismiss <routine> <key>]
leash artifact publish|list|show|delete   # agent-published artifacts (HTML, Markdown, image, video, file)
leash plugin list|install|uninstall       # opt-in sidecar plugins (e.g. tailscale)
leash tailscale [status | up --hostname <name> | down]
leash repos | agents | mux | remotes | diff [<dir>]
leash --host <remote-id|url> <command>                    # run against a remote daemon
```

`watch` detects the agent from `$CLAUDE_CODE_SESSION_ID` or `$CODEX_THREAD_ID` and uses the current directory as the place to resume in. Override with `--agent`, `--session` and `--cwd`. Activity that already exists when a PR is registered counts as seen; pass `--include-existing` to evaluate it. Projects group sessions, rooms and PRs (including paused, merged and closed history) with a consolidated attention panel and graph; `leash project show` without an id uses the current session's project, and `leash project detach` always previews the PRs that will lose their project link first. The full CLI reference is in [docs/features.md](docs/features.md#cli-reference).

Bash completion: `leash completion bash > ~/.local/share/bash-completion/completions/leash`.

### Routines

Automations live under `~/.config/leash/routines/<id>/` in one of two formats:

- **Markdown (`ROUTINE.md`)**: YAML frontmatter with a cron `schedule` plus agent instructions.
- **Scripted (`routine.toml` + `routine.ts`/`routine.js`)**: a full [Bun](https://bun.sh) TypeScript/JavaScript app with optional `package.json` and npm/Git dependencies, running on a cron schedule, polling `interval_sec`, or Leash/custom events (`[emits]`), with configurable timeouts, persistent KV state, and tracked items.

See [docs/routines.md](docs/routines.md) for a full guide with complete scripted routine examples for **Jira tickets** and **on-call `incident.io`**.

### Phone access

Install the opt-in **Tailscale plugin** (`leash plugin install tailscale && leash tailscale up --hostname <name>`, or in **Settings › Daemon & Device**) to expose Leash as its own Tailscale device on `https://<name>.<tailnet>.ts.net` (port 443) with zero-token Tailscale identity authentication and a scannable QR code — or put `tailscale serve` / any HTTPS reverse proxy in front of the loopback listener. [docs/deployment.md](docs/deployment.md) walks through both setups, including Web Push.

## How it works

1. **Poll** (every `pollIntervalSec`). For each watched PR, Leash reads state, checks and mergeability with `gh pr view`, comments and reviews with `gh api`, and review-thread resolution with `gh api graphql`.
2. **Diff** against the items it has already seen. Comments from `ignoredAuthors` (by default you) don't count; checks count only with a conclusion in `failingConclusions`; a merge conflict counts once per head commit.
3. **Evaluate** the new batch in a throwaway ACP session on `evaluator.agent` (with configured `evaluator.model`, `evaluator.effort`, and optional `evaluator.maxBudgetUsd` cap). Merge conflicts skip the evaluator. On an error nothing is marked seen and the next poll retries.
4. **Queue** flagged items per agent session, one fix at a time per session, at most `spawn.maxConcurrent` sessions at once.
5. **Deliver** the fix prompt to the session over ACP. If the agent isn't running, Leash starts its adapter and resumes the session (`session/load`) in the session's directory. The conversation, tool calls and permission requests show up live in the desktop app and the PWA.
6. **Retain**: merged or closed PRs stop being polled but stay in history and in any Project they belong to (`leash unwatch` pauses a watcher the same way). Sessions and rooms in a Project are archived rather than deleted when stopped, while keeping their group history.

Human comments are for you: agents never answer them, and record a proposed reply with `leash draft` instead.

## Files (`~/.config/leash`, override with `LEASH_HOME`)

| File | Purpose |
| --- | --- |
| `config.json` | Settings, created with defaults on first start. Edit it in the app's Settings view or by hand, then `leash reload`. |
| `leash.db` | SQLite: PRs (with lifecycle and pause state), seen and pending items, sessions and their timelines, projects, human comments, rooms, bots, push subscriptions |
| `leash.sock`, `leash.pid`, `leash.log` | Daemon socket (`0600`), pidfile and log |
| `daemon-connection.json` | URL and token of the daemon's loopback HTTP/WS listener (`0600`), used by the desktop app |
| `desktop-theme.json` | Saved desktop app theme preference used on launch and for persisting the macOS `.app` bundle icon |
| `vapid.json` | Web Push keys (`0600`) |
| `routines/` | Routine definitions (`ROUTINE.md` or `routine.toml` + `routine.ts`/`routine.js`) |
| `worktrees/` | Isolated git worktrees for sessions started with worktree isolation |
| `artifacts/` | Agent-published [artifacts](docs/features.md#artifacts) (HTML, Markdown, images, videos and downloadable files), stored as `<id>.<ext>` (`0750` dir, `0640` files) |
| `plugins/<id>/` | Opt-in sidecar plugin binaries, `manifest.json` and plugin state (e.g. `plugins/tailscale/leash-plugin-tailscale` and `state/`, `0700`) |

The config reference is in [docs/features.md](docs/features.md#configuration).

## Upgrading from v1 (the Bun TUI)

v2 replaces the TypeScript daemon and the terminal dashboard. It reads the same `~/.config/leash/config.json` and `leash.db`: watched PRs, sessions, tickets and drafts carry over, and the database gains new tables.

1. Stop the old daemon with the old binary: `leash stop`. A v2 daemon refuses to start while another daemon answers on `leash.sock`.
2. Replace the binary: remove the old `~/.local/bin/leash` link (it pointed at `dist/leash`) and link `target/release/leash` and `target/release/leash-daemon` as in [Install](#install-macos).
3. Run `leash skill install` again; the skill now describes v2.
4. `leash start`, then `leash list` to check your PRs are there.

What changes:

- **Fixes no longer go into a multiplexer pane.** Leash resumes the agent session itself over ACP and you follow it in the desktop app or PWA. If you still have that session open in a terminal, close it before Leash resumes it, or two processes work on the same session. `multiplexer`, `spawn.layout`, `spawn.maxPanesPerTab` and `spawn.sessionName` stay in the config for compatibility but no longer decide where fixes run.
- **Gone:** the terminal dashboard and `theme.json`, the SwiftBar plugin, `leash notify test`, prompt files under `prompts/` and `hooks/claude-settings.json`.
- **Config keys v2 doesn't know are dropped** the next time the config is saved from the app (for example v1's `copyOnSelect`).
- Downgrading still works: v1 ignores the tables v2 adds. Stop the v2 daemon first.

## Development

```sh
cargo test                                  # Rust crates (protocol, core, daemon, cli)
cargo clippy --all-targets

bun install                                 # once, at the repository root (one bun.lock for the workspace)
(cd packages/ui-kit && bunx playwright install chromium)   # once: the browser the UI tests run in
(cd packages/ui-kit && bun run typecheck && bun run test)  # the shared UI, in Chromium at desktop and phone sizes
(cd apps/desktop-ui && bun run typecheck && bun run build)
(cd apps/pwa-ui && bun run typecheck && bun run build)

# After changing a protocol type, config struct or route: regenerate the UI's TypeScript
UPDATE_BINDINGS=1 cargo test -p leash-core --test bindings
UPDATE_BINDINGS=1 cargo test -p leash-daemon --test routes

# Daemon against a throwaway home, with the UI in a browser
LEASH_HOME=/tmp/leash-dev cargo run -p leash-daemon -- --listen 127.0.0.1:47821 --token dev-secret
(cd apps/desktop-ui && LEASH_DAEMON_URL=http://127.0.0.1:47821 bun run dev)   # open http://127.0.0.1:5173/?token=dev-secret
(cd apps/pwa-ui && LEASH_DAEMON_URL=http://127.0.0.1:47821 bun run dev)       # open http://127.0.0.1:5174/?token=dev-secret
```

Both apps render the same UI from `packages/ui-kit`; resize the browser below 1024 px to get the phone layout. [docs/architecture.md](docs/architecture.md#2-crates-packages-and-apps) describes the package.
