# Running Leash on a server

Leash's daemon can run on a machine other than the one you sit at, such as a home server or a VPS, so agents keep working while your laptop is closed. You then reach it in one of three ways:

- the mobile **PWA**, served by the daemon itself and installed to your phone's home screen;
- the **desktop app** or the **CLI** on your laptop, pointed at the server as a remote host;
- an **SSH tunnel**, when you'd rather not expose any HTTP endpoint.

The two layouts this page describes:

```
Option A — Opt-in Tailscale sidecar plugin (own tailnet device, port 443, zero-token WhoIs auth):

phone / laptop ──HTTPS──▶ leash-plugin-tailscale (<name>.<tailnet>.ts.net:443, userspace tsnet)
                               │  $LEASH_HOME/leash.sock (0600) + WhoIs check
                               ▼
                       leash-daemon (auto-discovers built apps/pwa-ui/dist)

Option B — External reverse proxy (tailscale serve, Caddy, nginx):

phone / laptop ──HTTPS──▶ reverse proxy (tailscale serve, Caddy, nginx)
                               │  http://127.0.0.1:47821
                               ▼
                       leash-daemon --listen 127.0.0.1:47821 --static-dir apps/pwa-ui/dist
```

## Quick start: Opt-in Tailscale device plugin

The core `leash-daemon` binary carries no Tailscale or WireGuard dependencies. If you want Leash to join your tailnet as its own device (with a dedicated `https://<hostname>.<tailnet>.ts.net` origin on port 443 for the standalone PWA, independent of any other web service on the host):

1. **Install the sidecar plugin** (from **Settings › Daemon & Device** or the CLI, which verifies the release archive's SHA-256 checksum and writes `$LEASH_HOME/plugins/tailscale/leash-plugin-tailscale`):
   ```sh
   leash plugin install tailscale
   ```
   *(When developing from a checkout, build it locally with `(cd plugins/tailscale && go build -o leash-plugin-tailscale .)` and the daemon discovers it automatically.)*
2. **Choose a device hostname and connect** (interactive browser OAuth, or a one-off `TS_AUTHKEY` on a headless VPS — the auth key is passed in memory only and never written to `config.json`):
   ```sh
   leash tailscale up --hostname my-leash
   # Headless VPS with 1Password / env var:
   TS_AUTHKEY=tskey-auth-... leash tailscale up --hostname leash-vps
   ```
3. **Open or scan the URL on your phone:** once authenticated, `leash tailscale status` (and **Settings › Daemon & Device**, with a QR code) prints `https://<hostname>.<tailnet>.ts.net`. Because the sidecar verifies Tailscale `WhoIs` peer identity on every HTTP and WebSocket request, **only the tailnet user who owns the device** (plus any logins listed in `plugins.tailscale.allowedUsers` / `--allow-user`) can reach the daemon — no `?token=` URL parameter is required, and Tailscale Funnel is blocked in code.

To disconnect or completely remove the plugin and its node state:

```sh
leash tailscale down                 # stop the sidecar and disable autostart
leash plugin uninstall tailscale     # stop and delete $LEASH_HOME/plugins/tailscale/
```

## Security model

Read this before exposing anything.

- **The daemon only binds loopback.** It refuses a `--listen` address other than `127.0.0.1`/`::1`. Anything that reaches it from another machine goes through a proxy you run.
- **Whoever has the token controls the agents.** The HTTP API starts agent sessions, answers their permission requests and opens terminals. An agent in a permissive mode of its own (Claude Code's `auto` or `bypassPermissions`) runs commands without asking. So a leaked token means command execution on the server as your user.
- **A token is always required unless you opt out.** With `--listen` and no `--token`, the daemon generates one at start and writes it to `$LEASH_HOME/daemon-connection.json` (mode `0600`). On a server, pass a fixed `--token` (or `LEASH_DAEMON_TOKEN`) so the URL you saved on your phone survives restarts. `--no-auth` turns the check off; use it only behind a proxy that authenticates every request itself.
- **The token is accepted as `?token=` as well as `Authorization: Bearer`.** The PWA and WebSockets use the query form, so the token can end up in proxy access logs and browser history. Keep the proxy private to your tailnet or your own users, and don't turn on request logging with full URLs.
- **The Unix socket has no token.** `leash.sock` is `0600`; anyone who can open it already runs as you.
- **Artifact URL is a bearer capability.** Published artifacts are reachable at `/artifacts/{id}` without the daemon token. The 32-hex-character id carries 128 bits of entropy and is unguessable, but anyone in your tailnet who has the URL can view or download the artifact until you delete it (`leash artifact delete <id>` or the app's Delete action), which revokes the URL immediately. Management routes (`/api/artifacts*`) still require the token. Keep the tailnet (or your authenticated proxy) private; never use `tailscale funnel`.

## 1. Install on the server

Follow the install steps in the [README](../README.md#install) on the server. The desktop app isn't needed there; build the daemon, the CLI and the PWA:

```sh
cargo build --release -p leash-daemon -p leash-cli
bun install                                            # once, at the repo root (Bun workspace)
(cd apps/pwa-ui && bun run build)                      # → apps/pwa-ui/dist
ln -s "$PWD/target/release/leash" "$PWD/target/release/leash-daemon" ~/.local/bin/
```

The daemon needs the same tools there as on a laptop: `gh` (authenticated), `claude` and the ACP adapters you use (`leash agents` lists what it finds), `acli` for Jira. They must be on the `PATH` of the service, not only of your login shell.

## 2. Run the daemon as a service

Pick a fixed port (`47821` is what SSH-tunnel remotes expect by default) and a long random token:

```sh
mkdir -p ~/.config/leash
printf 'LEASH_DAEMON_TOKEN=%s\n' "$(openssl rand -hex 32)" > ~/.config/leash/daemon.env
chmod 600 ~/.config/leash/daemon.env
```

**Linux (systemd user service)**, `~/.config/systemd/user/leash.service`:

```ini
[Unit]
Description=Leash daemon
After=network-online.target

[Service]
EnvironmentFile=%h/.config/leash/daemon.env
# The service doesn't read your shell profile; list every directory gh, claude, npx, acli live in.
Environment=PATH=%h/.local/bin:%h/.local/share/mise/shims:/usr/local/bin:/usr/bin:/bin
ExecStart=%h/.local/bin/leash-daemon --listen 127.0.0.1:47821 --static-dir %h/work/leash/apps/pwa-ui/dist
Restart=on-failure

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now leash
loginctl enable-linger "$USER"     # keep it running while you're logged out
```

**macOS (launchd agent)**: put the same command in `~/Library/LaunchAgents/dev.leash.daemon.plist` with `ProgramArguments`, an `EnvironmentVariables` dict holding `PATH` and `LEASH_DAEMON_TOKEN`, `RunAtLoad` and `KeepAlive`, then `launchctl load` it.

Don't also start the daemon with `leash start` or the desktop app on that machine: only one daemon runs per `$LEASH_HOME`, and the second one exits.

The log is `~/.config/leash/leash.log` (or the service's stdout when it's attached to a terminal). `leash status` on the server checks that it's up.

## 3. Put HTTPS in front of it

Service workers, "Add to Home Screen" and Web Push only work over HTTPS. With Tailscale, `tailscale serve` gives the machine a certificate for `<host>.<tailnet>.ts.net` and keeps it private to your tailnet:

```sh
tailscale serve --bg 47821
tailscale serve status          # shows the https://<host>.<tailnet>.ts.net URL
```

Don't use `tailscale funnel`: it publishes the daemon — and its artifact capability URLs — to the public internet. Only `tailscale serve` keeps access inside your tailnet.

Any other reverse proxy works the same way: terminate TLS, forward to `http://127.0.0.1:47821`, and pass WebSocket upgrades through (`/ws`, `/ws/terminals/*`).

**Serving under a subpath** (`https://example.com/apps/leash/`): build the PWA with that base path, and have the proxy strip the prefix before forwarding, since the daemon serves the PWA and the API from `/`:

```sh
(cd apps/pwa-ui && VITE_BASE_PATH=/apps/leash/ bun run build)
```

## 4. Install the PWA on your phone

1. Open `https://<host>.<tailnet>.ts.net/?token=<token>` once in Safari (iOS) or Chrome (Android). The PWA saves the token and drops it from later requests' page URL.
2. iOS: **Share → Add to Home Screen**. Android: **Install app** from the menu.
3. Open it from the home screen icon. On iOS, Web Push only works from the installed app, on iOS 16.4 or later.
4. **More → PWA & Push → Enable Push Notifications**, and allow notifications when asked.

The daemon creates its Web Push keys in `~/.config/leash/vapid.json` (`0600`) on first start. Its `subject` defaults to `https://github.com/sougiovn/leash`; Apple rejects a `mailto:...@localhost` contact with `BadJwtToken`, so an existing `mailto:leash@localhost` is replaced on load. Set `subject` in that file to your own `mailto:` or `https:` URL and restart the daemon if you prefer. Deleting `vapid.json` makes new keys and invalidates every existing subscription, so phones must enable push again.

## 5. Point your laptop at it

Add the server as a remote host, in the desktop app (host switcher → **Remote hosts**) or in `config.json`:

```jsonc
"remotes": [
  // over the tailnet, through the proxy
  { "id": "server", "name": "Home server", "transport": "http",
    "url": "https://<host>.<tailnet>.ts.net", "tokenEnv": "LEASH_SERVER_TOKEN" },
  // or over SSH, with no proxy at all: ssh -N -L 127.0.0.1:<local>:127.0.0.1:47821
  { "id": "server-ssh", "name": "Home server (ssh)", "transport": "ssh_tunnel",
    "sshTarget": "me@server", "remotePort": 47821, "tokenEnv": "LEASH_SERVER_TOKEN" }
]
```

Prefer `tokenEnv` (the name of an environment variable holding the token) over `token`, which stores it in `config.json` in plain text. The local daemon opens SSH tunnels itself, so `ssh me@server` must work without a password prompt (keys or an agent).

The CLI takes the same remote by id, or a URL directly:

```sh
leash --host server status
leash --host https://<host>.<tailnet>.ts.net --token "$LEASH_SERVER_TOKEN" list
```

`LEASH_HOST` and `LEASH_TOKEN` set the same thing for every command.

## 6. Hosting artifacts (`publicUrl`)

Each daemon hosts its own artifacts in `$LEASH_HOME/artifacts/` (`~/.config/leash/artifacts/` by default). When an agent publishes an artifact, the daemon that received the publish returns the URL and stores the file locally; the desktop app and CLI only use the local daemon or the remote hosts configured in Leash.

- **On a server**, set `publicUrl` to the HTTPS address where this daemon's artifact routes are reachable — normally the `tailscale serve` origin, including a non-default port if you use one, for example `https://<host>.<tailnet>.ts.net:8449` (or `https://<host>.<tailnet>.ts.net` on port 443). It also accepts a subpath such as `https://example.com/apps/leash` (matching the PWA base path and proxy prefix; a trailing `/` is trimmed). The value must be `http://` or `https://` with a host and no query string or fragment. Published URLs then look like `<publicUrl>/artifacts/<id>`.
- **On a local machine**, leave `publicUrl` empty. The daemon returns `http://127.0.0.1:<port>/artifacts/<id>` using its loopback HTTP listener (the desktop app and CLI start it with `--listen 127.0.0.1:0`), or relative `/artifacts/<id>` when the daemon runs with only the Unix socket. Previews in the apps always go through the active connection (local or remote host), not `publicUrl`.

```jsonc
// ~/.config/leash/config.json on the server (then `leash reload`)
"publicUrl": "https://<host>.<tailnet>.ts.net:8449",
"artifacts": {
  "maxTextBytes": 10485760,    // HTML and Markdown, 10 MiB
  "maxImageBytes": 26214400,   // PNG/JPEG/WebP/GIF, 25 MiB
  "maxVideoBytes": 209715200,  // MP4/WebM, 200 MiB
  "maxFileBytes": 52428800     // generic download-only files, 50 MiB
}
```

All four limits accept 1 byte to 2 GiB; tighten them to control upload size and disk use.

### Backups and disk usage

The artifact metadata lives in `leash.db` (Migration 22) while the bytes live in `$LEASH_HOME/artifacts/`, so **back up `$LEASH_HOME/artifacts/` alongside `leash.db`**. A database-only backup leaves `artifacts` rows pointing at missing files. For a consistent copy, stop the daemon (or use `sqlite3 ~/.config/leash/leash.db ".backup …"`) and copy `artifacts/` (for example with `rsync -a`, preserving the `0750` directory and `0640` files), plus `config.json`.

Artifacts are kept until explicitly deleted (no TTL/expiry in v1), and videos can be large — up to 200 MiB each by default, given the `artifacts.maxVideoBytes` limit. Watch disk usage with `du -sh ~/.config/leash/artifacts` (or `leash artifact list`, which prints the total size on disk) and delete artifacts you no longer need with `leash artifact delete <id>` or from the Artifacts view in the app. Deleting an artifact removes both the database row and the file on disk and revokes its capability URL.

### Security reminders for artifacts

- Capability URLs (`/artifacts/{id}`, `/artifacts/{id}/embed`, `/artifacts/{id}/download`) are bearer credentials: there is no token on those routes (`requireAuth` doesn't exist, and there is no `?token=` option). Anyone in your tailnet who obtains a URL can open or download the artifact until it is deleted; deletion revokes it. Treat published URLs as secrets and avoid logging full URLs in reverse proxies.
- Keep artifact sharing inside the tailnet. Never use `tailscale funnel`: a funneled daemon exposes these capability URLs to the public internet. If you put another reverse proxy in front, require authentication or keep it tailnet-only, in addition to the capability id's 128-bit unguessability.
- The `/api/artifacts*` management routes (publish, list, show, delete, content) remain behind the daemon token like the rest of the API.

## Upgrading

```sh
git pull
cargo build --release -p leash-daemon -p leash-cli
bun install
(cd apps/pwa-ui && bun run build)
systemctl --user restart leash
```

The PWA's service worker (`/sw.js`) is served with `Cache-Control: no-cache`, so phones pick up the new build the next time the app opens.
