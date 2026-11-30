> Research notes written while designing v2. They record the options considered; the current behaviour is in docs/features.md and docs/architecture.md.

# Research: Agent Sentinel on Mobile (iOS) — PWA behind a reverse proxy vs. Tauri v2 iOS

**Date:** 2026-11-27
**Context:** Run `sentinel-daemon` persistently on a remote host (where `agy`, `opencode`, `claude`, `codex`, `rex` and `herdr` already run) and use an **iPhone** (on the same Tailscale network) as a rich client to talk to **Antigravity (`agy`)** and the other agents, without falling back to SSH or a terminal in Rex.

---

## Summary

1. **The architecture is sound.** `sentinel-daemon` stays on the remote host as a persistent control plane (keeping ACP sessions, SQLite, worktrees, diffs and `libghostty-vt` alive while the phone is off), and the iPhone is a **thin HTTP + WebSocket client** over Tailscale HTTPS.
2. **On iOS, both a PWA and Tauri v2 iOS run on the same WebKit engine (`WKWebView`).** The SolidJS 2.0 + Tailwind v4 UI (`apps/desktop-ui`) is fully reusable in both cases.
3. **Recommended path, in two steps:**
   - **Step 1 (best value now): a mobile-first PWA served behind an authenticating reverse proxy in front of the daemon (for example `tailscale serve`, Caddy or nginx)**, at something like `https://<host>.<tailnet>.ts.net/apps/sentinel/`. It gives a standalone home-screen app, **native Web Push on iOS 16.4+** (no paid Apple account), automatic Tailscale HTTPS, proxy-based authentication, no Mac or Xcode, no certificate expiry, and instant updates on the host.
   - **Step 2 (optional, later): Tauri v2 iOS**, using the same SolidJS UI pointed at the same HTTPS endpoint, if native Face ID/Keychain, haptics/Swift plugins or the Share Sheet become necessary. Costs: a Mac with Xcode is required, plus an Apple Developer account (US$99/year) to avoid the 7-day signing expiry.

---

## 1. Common architecture: daemon on the host + thin client on the iPhone

With Phase 2 already implemented on the `feat/v2-spike` branch, `sentinel-daemon` exposes everything over HTTP REST + WebSocket (`/api/*`, `/ws`, `/ws/terminals/{id}`), with CORS enabled and Bearer token authentication.

```text
┌──────────────────────────────┐          Tailscale WireGuard (HTTPS/WSS)          ┌──────────────────────────────────────────┐
│ iPhone (PWA or Tauri v2 iOS) │ ◄───────────────────────────────────────────────► │ Remote host (reverse proxy)              │
│                              │                                                   │                                          │
│ • Rich ACP chat (agy/etc.)   │   HTTPS + WSS (/apps/sentinel/api/* & /ws)        │  Authenticating reverse proxy            │
│ • Allow / Deny buttons       │                                                   │   └─ checks the tailnet identity and     │
│ • Diff viewer (unified)      │                                                   │      forwards it to the daemon           │
│ • Optional Ghostty terminal  │                                                   │              │                           │
│ • Web Push (APNs via VAPID)  │ ◄─────── Apple Push (Web Push / APNs) ──────────  │              ▼                           │
└──────────────────────────────┘                                                   │  sentinel-daemon (127.0.0.1:47821, host) │
                                                                                   │   • Serves static dist/ (SolidJS 2.0)    │
                                                                                   │   • ACP: agy, opencode, codex, claude    │
                                                                                   │   • SQLite WAL + diff + worktrees + PTY  │
                                                                                   └──────────────────────────────────────────┘
```

### Why `sentinel-daemon` should run natively on the host

Unlike typical apps behind the proxy that run in Docker Compose, Agent Sentinel has to execute host binaries (`agy acp`, `opencode acp`, `claude`, `codex`, `gh`, `git`, `rex`, `herdr`) and access the repositories on the host.

Other native host services already follow this pattern:
- They listen on loopback (`127.0.0.1:<port>`), never `0.0.0.0`.
- They are registered with the reverse proxy as owner-only apps and have no Docker `deploy` block.
- They need no extra ports on Tailscale Serve (the proxy stays the single HTTPS entry point).

---

## 2. Technical comparison: PWA behind a reverse proxy vs. Tauri v2 iOS

| Criterion | PWA behind a reverse proxy (iOS Safari standalone) | Tauri v2 iOS (native app + WKWebView) |
|---|---|---|
| **Rendering engine** | WebKit (Safari standalone) | WebKit (`WKWebView`, same engine) |
| **UI code** | 100% SolidJS 2.0 (`apps/desktop-ui`) | 100% SolidJS 2.0 (`apps/desktop-ui`) |
| **Build requirement** | Builds directly on the host (`bun run build`) | **Requires a physical Mac + Xcode** (Apple rule) |
| **Cost / Apple signing** | **$0**, never expires | Free account: **expires every 7 days** (3-app limit). Paid account ($99/year): TestFlight builds last **90 days**, Ad-Hoc **1 year** |
| **Deploy and updates** | Instant after rebuilding on the host | Rebuild on the Mac, then upload to TestFlight or install via Xcode |
| **TLS / Tailscale network** | Automatic HTTPS via Tailscale Serve + proxy | With the proxy's HTTPS endpoint: works without touching ATS. With a plain-HTTP `100.x` IP: needs `NSAllowsArbitraryLoads` in `Info.plist` |
| **Authentication** | Automatic via Tailscale + the proxy (identity header, for example a JWT validated against a JWKS) | Must manage a Bearer token (or cookie/OAuth) stored in Keychain/storage |
| **Notifications (app closed)** | **Yes: native Web Push (iOS 16.4+)** with VAPID (free, no Apple Developer account) | Requires **APNs** + a plugin (`tauri-plugin-mobile-push`) + **a paid Apple Developer account** + the Push capability in Xcode |
| **WebSocket in background** | iOS suspends the WebSocket seconds after minimizing/locking | **Same restriction:** `WKWebView` also suspends WebSockets in background |
| **Safe area and virtual keyboard** | `viewport-fit=cover`, `env(safe-area-inset-*)`, `100dvh` and `window.visualViewport` | Same CSS, plus `scrollView.contentInsetAdjustmentBehavior = .never` via a Swift plugin (`tauri-plugin-ios-webview-insets`) |
| **WASM (`@wterm/ghostty`)** | Works in iOS Safari (terminal is an optional fallback; ACP chat mode does not need WASM) | Works in `WKWebView`; `SharedArrayBuffer` (if used) needs COOP/COEP headers |
| **Native-only features** | Limited to Web APIs (Clipboard, Share, Web Push, limited Vibration) | Face ID/biometrics, Keychain, native haptics, Siri Shortcuts, Share Extension |

---

## 3. Platform details (checked against primary sources)

### A. WebSocket suspension on iOS (applies to the PWA and to Tauri)

- iOS suspends WebSocket connections and JS execution as soon as the app goes to background or the screen locks (both in a Safari PWA and in Tauri's `WKWebView`).
- **Why the architecture already copes with this:**
  1. The agents (`agy`, `opencode`, etc.) run **in `sentinel-daemon` on the host**, not on the phone. If the iPhone sleeps in the middle of a long `agy` turn, the turn continues on the host and everything is persisted in SQLite.
  2. When the phone is unlocked and the app is reopened, it reconnects immediately on `visibilitychange` (`document.visibilityState === "visible"`) + `online` + `focus`, and resyncs the session history via `GET /api/sessions/{id}`.
  3. While the phone is locked, **Web Push** notifies the lock screen when the agent:
     - needs an approval (`approval_requested`),
     - finishes its turn (`turn_finished`),
     - hits an error or a new human PR comment.

### B. Web Push in an iOS PWA (iOS 16.4+): the four Apple requirements

Per the official WebKit and Apple documentation:
1. **Installed on the Home Screen ("Add to Home Screen"):** Web Push on iOS only works when the app is opened from the Home Screen icon, never in a regular Safari tab.
2. **Manifest with `display: "standalone"` (or `"fullscreen"`):** `manifest.webmanifest` served under the mount (`/apps/sentinel/manifest.webmanifest`) with `start_url: "/apps/sentinel/"`, `scope: "/apps/sentinel/"` and PNG icons at `192x192` and `512x512`.
3. **Subscription started by a user gesture:** `pushManager.subscribe()` must be called from the click of an explicit button (for example "Enable notifications").
4. **No silent push:** every `push` event in the Service Worker **must** call `self.registration.showNotification(...)`. If it repeatedly fails to, iOS revokes the permission automatically. Also, VAPID JWT tokens should not be regenerated more than once per hour (Apple APNs rate limit).

> Web Push via VAPID uses Apple's public Web Push service (`web.push.apple.com`) **without a paid Apple Developer account ($99/year)** and without generating `.p8` certificates in the Apple portal. In Rust, lightweight crates such as `web-push` can sign VAPID directly in `sentinel-daemon`.

### C. Serving Agent Sentinel as a PWA behind a reverse proxy

Assuming the proxy mounts each app under `/apps/<slug>/`:
1. **Base path at build time:** `VITE_BASE_PATH=/apps/sentinel/`. All assets, `manifest.webmanifest`, icons, `/api/*` calls and WebSockets (`/ws`, `/ws/terminals/{id}`) derive from `import.meta.env.BASE_URL` instead of hardcoding `/api` at the root, which would hit the proxy's own API.
2. **Service Worker with an isolated scope:** `navigator.serviceWorker.register(`${base}sw.js`, { scope: base })`. Never register at `/sw.js` in the root, to avoid colliding with other apps behind the same proxy.
3. **Zero-friction authentication through the proxy:**
   - The proxy strips any forged identity header and injects its own signed identity (for example a JWT) on both HTTP requests and the **WebSocket upgrade**.
   - `sentinel-daemon` can validate that token against the proxy's public keys (JWKS), checking the algorithm, audience and role, which removes the need to paste `?token=...` into the phone's URL.
   - The `--token` Bearer stays available in parallel for direct access (desktop, Tauri, CLI).
4. **Proxy-injected UI chrome (optional):** Agent Sentinel has its own mobile navigation (bottom bar / drawer). If the proxy adds a floating button that overlaps the chat composer on the iPhone, it should be disabled for this app.

### D. What changes in the UI to work well on a phone (vs. Rex / terminal)

Using `agy` through a structured chat on a phone is much better than a 45-column SSH terminal:
- **Fluid text and real Markdown:** no broken line wrapping or horizontal TUI scrolling.
- **Collapsible tool calls:** a compact chip (`edit_file · server.rs · completed`), expanding the JSON/output only on demand.
- **One-tap approvals:** a pinned banner or bottom sheet with large buttons (**Allow Once / Allow Always / Deny**), instead of typing keys on a small screen.
- **Composer designed for iPhone:** `100dvh` + a `window.visualViewport` listener + `pb-[env(safe-area-inset-bottom)]`, a large **Send** button (no dependency on `Ctrl+Enter`), a **Cancel Turn** button, and quick agent/mode switching (`ask | auto_edit | auto_all`).
- **Responsive mobile layout (`< md`):**
  - The fixed `w-72` sidebar becomes a full-screen drawer/list (session list, tap a session to open the chat, `← Sessions` button to go back).
  - The 7-item top navigation becomes a **bottom tab bar** (`Sessions`, `PRs`, `Diff`, `More`) with a badge for pending approvals.
  - `DiffViewer` forces **unified** mode on narrow screens (`< 768px`) and shows the file selector as a dropdown/drawer.
  - The `libghostty-vt` terminal is collapsed by default on mobile but available on demand for a quick shell.

### E. When and how to add the Tauri v2 iOS app later

If, after using the PWA day to day, a native iPhone app is still wanted:
1. In `crates/desktop`, split desktop and mobile behaviour with `#[cfg(not(mobile))]`:
   - On **desktop**, Tauri keeps starting the local `sentinel-daemon` via `setsid`.
   - On **iOS (`#[cfg(mobile)]`)**, Tauri does **not** spawn a local daemon. It opens as a **thin client** pointed at the remote host's HTTPS URL (`https://<host>.<tailnet>.ts.net/apps/sentinel/` or a configured endpoint), stored in secure storage.
2. Because the connection uses valid Tailscale HTTPS, ATS (`NSAllowsArbitraryLoads`) does not need to be disabled.
3. It requires a Mac with Xcode (`cargo tauri ios init && cargo tauri ios build`) and ideally a paid Apple Developer account ($99/year) to avoid re-signing every 7 days.

---

## 4. Suggested implementation plan

A lean delivery in **one focused sprint** would put Agent Sentinel on the iPhone as a PWA behind the reverse proxy:

1. **Daemon and proxy integration (Rust):**
   - `--static-dir <path>` on `sentinel-daemon` (`tower_http::services::ServeDir` with a fallback to `index.html`) to serve the UI + `/api/*` + `/ws` from a single loopback process (`127.0.0.1:47821`).
   - Optional validation of the proxy's identity token against its JWKS (algorithm, audience and owner role checks).
   - A `systemd` user/host service on the host, plus a `slug: sentinel` entry in the proxy configuration, restricted to the owner.
2. **Base path and PWA (SolidJS 2.0):**
   - `VITE_BASE_PATH` in `vite.config.ts` and automatic prefixing in `src/lib/api.ts` (HTTP and WS derived from `import.meta.env.BASE_URL`).
   - `manifest.webmanifest`, `192/512` icons, iOS meta tags (`viewport-fit=cover`, `apple-mobile-web-app-capable`), and a `sw.js` Service Worker scoped to `/apps/sentinel/`.
   - Immediate WebSocket reconnect on `visibilitychange` (essential to wake from iPhone sleep).
3. **Mobile-first UX (SolidJS 2.0):**
   - Responsive layout in `App.tsx` (bottom tab bar on mobile) and `SessionsView.tsx` (list-to-chat navigation without the fixed `w-72` sidebar, mobile composer with `100dvh`/`visualViewport`, large approval buttons).
   - `DiffViewer.tsx` adapted to narrow screens (unified by default + collapsible file selector).
4. **Web Push (iOS 16.4+ VAPID):**
   - `GET /api/push/vapid-key`, `POST /api/push/subscribe` and `DELETE /api/push/subscribe` endpoints on the daemon, with automatic sends on `approval_requested`, `turn_finished` and PR alerts.

---

## Primary sources consulted

- **Tauri v2 official docs** (`v2.tauri.app`): iOS build requirements (macOS + Xcode), code signing, `Info.plist` merge, mobile plugins (`tauri-plugin-notification`), COOP/COEP for WebAssembly.
- **WebKit / Apple Developer docs** (`webkit.org`, `developer.apple.com`): Web Push for Home Screen web apps on iOS 16.4+, `display: standalone` requirements, user gesture requirement, ban on silent push, VAPID JWT rate limit (1 hour), free provisioning expiry (7 days) and TestFlight expiry (90 days).
- **Reverse proxy app contract:** the `/apps/<slug>/` base-path convention, owner-only registration, identity header injection (signed JWT with published keys) and Service Worker scoping.
