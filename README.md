# Agent Sentinel

A background daemon that runs and watches AI coding agents (Claude Code, Codex, OpenCode, Antigravity). Hand it a GitHub PR from an agent session and it polls for new review comments, failing checks and merge conflicts, asks a cheap Claude model whether they need work, and sends the agent a prompt to fix them. It can also pick up labelled Jira tickets and run scheduled routines, each in an agent session of its own.

Sentinel talks to agents over the [Agent Client Protocol](https://agentclientprotocol.com) (ACP), so it owns their sessions: it starts them, resumes them, queues prompts and holds their permission requests until you answer. You follow and steer them from:

- the **desktop app** (Tauri, macOS and Linux) and the **PWA** (served by the daemon, for phones and for a daemon on a server you reach over Tailscale). They are the same UI: sessions and multi-bot rooms, approvals, agent task lists, PRs and human comment drafts, tickets, routines, repos and worktrees, a diff viewer, embedded terminals, settings and remote hosts, laid out for a wide window or a phone;
- the **`sentinel` CLI**, which agents use to hand off PRs.

The daemon keeps running when the app is closed, so agents and pollers don't stop with the window.

See [docs/features.md](docs/features.md) for how each part behaves, [docs/deployment.md](docs/deployment.md) for running the daemon on a server, and [docs/architecture.md](docs/architecture.md) for how the code is laid out.

## Install (macOS)

Requirements: Xcode command-line tools (`xcode-select --install`) and [mise](https://mise.jdx.dev). `mise` installs Rust, Bun, `gh` and Zig. The first build downloads a prebuilt `libghostty-vt` for the embedded terminal from `release.files.ghostty.org`; Zig is only used when building it from source (`GHOSTTY_VT_FROM_SOURCE=1`), and `GHOSTTY_RELEASE_DIR` points the build at a downloaded copy for offline builds.

```sh
mise trust && mise install
bun install                                # once, at the repository root: the UI workspace (packages/ui-kit and both apps)
cargo build --release                      # → target/release/sentinel, target/release/sentinel-daemon
ln -s "$PWD/target/release/sentinel" "$PWD/target/release/sentinel-daemon" ~/.local/bin/
sentinel skill install                     # teaches Claude Code, Codex, OpenCode and Antigravity to hand off PRs
gh auth login                              # if gh isn't authenticated yet
```

Agents need their CLI and, for Claude and Codex, an ACP adapter:

| Agent | Needs |
| --- | --- |
| Claude Code | `claude`, plus `claude-agent-acp` on `PATH` or `npx` (Sentinel then runs `npx -y @agentclientprotocol/claude-agent-acp`) |
| Codex | `codex`, plus `codex-acp` on `PATH` or `npx` |
| OpenCode | `opencode` (`opencode acp`) |
| Antigravity | `agy` (`agy acp`) |

`sentinel agents` shows what the daemon finds. Jira tickets also need the [Atlassian CLI](https://developer.atlassian.com/cloud/acli/) (`acli jira auth login`). Rex, Herdr, `hc` and tmux are optional: Sentinel can attach their sessions inside its own terminals.

If you run Claude Code with its sandbox on, add `~/.config/sentinel/sentinel.sock` to `sandbox.network.allowUnixSockets` in `~/.claude/settings.json`, or `sentinel watch` from your sessions can't reach the daemon.

### Desktop app

Install the Tauri CLI once with `cargo install tauri-cli --version "^2" --locked`. Then:

```sh
cd crates/desktop
cargo tauri dev        # development: builds the daemon, starts the UI dev server and opens the app
cargo tauri build      # → target/release/bundle/macos/Agent Sentinel.app and a .dmg
```

The bundled app carries its own `sentinel-daemon`. On launch it attaches to the daemon already running for `~/.config/sentinel` (started by the CLI or a previous launch), or starts one in the background. When the daemon restarts, the app finds it again by itself; when it is stopped, the app says so and offers **Start daemon**. Apps opened from Finder don't get your shell's `PATH`, so the app reads it from your login shell before starting the daemon; if `sentinel agents` in the app shows an agent as missing that works in your terminal, that's where to look.

Notifications: the daemon sends macOS notifications as Agent Sentinel (its name and icon; clicking one opens the session or room in the app) once the app has been opened once (e.g. from `/Applications`) so macOS knows it; run `sentinel restart` if the daemon was already running. Until then they come from Script Editor, which macOS mutes until you allow it in System Settings → Notifications. No `terminal-notifier` is needed. While a Sentinel window is focused you get the in-app toast instead.

## Usage

```sh
sentinel start                 # start the daemon in the background
sentinel watch <pr>...         # from inside an agent session: hand off PRs
sentinel list | status | check [<pr>] | unwatch <pr> | reload | stop | restart
sentinel comments <pr>         # human comments on a PR and the agent's drafts
sentinel draft <pr> <item> --summary … --change … --reply …   # from inside an agent session
sentinel tickets [check | dismiss <key>]
sentinel routines [run <id> | check]
sentinel repos | agents | mux | remotes | diff [<dir>]
sentinel --host <remote-id|url> <command>                    # run against a remote daemon
```

`watch` detects the agent from `$CLAUDE_CODE_SESSION_ID` or `$CODEX_THREAD_ID` and uses the current directory as the place to resume in. Override with `--agent`, `--session` and `--cwd`. Activity that already exists when a PR is registered counts as seen; pass `--include-existing` to evaluate it. The full CLI reference is in [docs/features.md](docs/features.md#cli-reference).

Bash completion: `sentinel completion bash > ~/.local/share/bash-completion/completions/sentinel`.

### Jira tickets

Set `jira.enabled`, then assign yourself a ticket in To Do or In Progress and add the label `sentinel` (`jira.label`). On the next Jira poll Sentinel starts an agent session in `jira.cwd` with the ticket and moves it to In Progress. `jira.mode` sets how far the agent goes: `pr-watch` (default: implement, open a PR and hand it back with `sentinel watch`; the ticket then follows the PR to In Review and Done), `pr`, or `plan`. See [Jira tickets](docs/features.md#jira-tickets).

### Routines

Scheduled tasks, each a directory `~/.config/sentinel/routines/<id>/` with a `ROUTINE.md`:

```md
---
name: Morning digest
description: PRs waiting on me
schedule: "0 8 * * 1-5"   # cron, local time
model: sonnet             # optional; also effort, cwd, enabled
---
List the PRs where my review is requested and summarise each one.
```

A time missed while the machine was off still runs later that day, once. See [Routines](docs/features.md#routines).

### Phone access

Run the daemon on a machine that stays on, put `tailscale serve` in front of it, and install the PWA from Safari or Chrome. [docs/deployment.md](docs/deployment.md) walks through it, including the token and Web Push.

## How it works

1. **Poll** (every `pollIntervalSec`). For each watched PR, Sentinel reads state, checks and mergeability with `gh pr view`, comments and reviews with `gh api`, and review-thread resolution with `gh api graphql`.
2. **Diff** against the items it has already seen. Comments from `ignoredAuthors` (by default you) don't count; checks count only with a conclusion in `failingConclusions`; a merge conflict counts once per head commit.
3. **Evaluate** the new batch in one `claude -p --model <evaluator.model>` call with a JSON schema. Merge conflicts skip the evaluator. On an error nothing is marked seen and the next poll retries.
4. **Queue** flagged items per agent session, one fix at a time per session, at most `spawn.maxConcurrent` sessions at once.
5. **Deliver** the fix prompt to the session over ACP. If the agent isn't running, Sentinel starts its adapter and resumes the session (`session/load`) in the session's directory. The conversation, tool calls and permission requests show up live in the desktop app and the PWA.
6. **Clean up**: merged or closed PRs stop being watched.

Human comments are for you: agents never answer them, and record a proposed reply with `sentinel draft` instead.

## Files (`~/.config/sentinel`, override with `SENTINEL_HOME`)

| File | Purpose |
| --- | --- |
| `config.json` | Settings, created with defaults on first start. Edit it in the app's Settings view or by hand, then `sentinel reload`. |
| `sentinel.db` | SQLite: PRs, seen and pending items, sessions and their timelines, tickets, human comments, rooms, bots, push subscriptions |
| `sentinel.sock`, `sentinel.pid`, `sentinel.log` | Daemon socket (`0600`), pidfile and log |
| `daemon-connection.json` | URL and token of the daemon's loopback HTTP/WS listener (`0600`), used by the desktop app |
| `vapid.json` | Web Push keys (`0600`) |
| `routines/` | Routine definitions |
| `worktrees/` | Isolated git worktrees for sessions started with worktree isolation |

The config reference is in [docs/features.md](docs/features.md#configuration).

## Upgrading from v1 (the Bun TUI)

v2 replaces the TypeScript daemon and the terminal dashboard. It reads the same `~/.config/sentinel/config.json` and `sentinel.db`: watched PRs, sessions, tickets and drafts carry over, and the database gains new tables.

1. Stop the old daemon with the old binary: `sentinel stop`. A v2 daemon refuses to start while another daemon answers on `sentinel.sock`.
2. Replace the binary: remove the old `~/.local/bin/sentinel` link (it pointed at `dist/sentinel`) and link `target/release/sentinel` and `target/release/sentinel-daemon` as in [Install](#install-macos).
3. Run `sentinel skill install` again; the skill now describes v2.
4. `sentinel start`, then `sentinel list` to check your PRs are there.

What changes:

- **Fixes no longer go into a multiplexer pane.** Sentinel resumes the agent session itself over ACP and you follow it in the desktop app or PWA. If you still have that session open in a terminal, close it before Sentinel resumes it, or two processes work on the same session. `multiplexer`, `spawn.layout`, `spawn.maxPanesPerTab` and `spawn.sessionName` stay in the config for compatibility but no longer decide where fixes run.
- **Gone:** the terminal dashboard and `theme.json`, the SwiftBar plugin, `sentinel notify test`, prompt files under `prompts/` and `hooks/claude-settings.json`.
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
UPDATE_BINDINGS=1 cargo test -p sentinel-core --test bindings
UPDATE_BINDINGS=1 cargo test -p sentinel-daemon --test routes

# Daemon against a throwaway home, with the UI in a browser
SENTINEL_HOME=/tmp/sentinel-dev cargo run -p sentinel-daemon -- --listen 127.0.0.1:47821 --token dev-secret
(cd apps/desktop-ui && SENTINEL_DAEMON_URL=http://127.0.0.1:47821 bun run dev)   # open http://127.0.0.1:5173/?token=dev-secret
(cd apps/pwa-ui && SENTINEL_DAEMON_URL=http://127.0.0.1:47821 bun run dev)       # open http://127.0.0.1:5174/?token=dev-secret
```

Both apps render the same UI from `packages/ui-kit`; resize the browser below 1024 px to get the phone layout. [docs/architecture.md](docs/architecture.md#2-crates-packages-and-apps) describes the package.
