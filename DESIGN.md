---
name: Leash
version: 1.0.0
purpose: operate
platforms:
  - web-pwa-ios
  - web-pwa-ipados
  - macos-tauri
styling: tailwind-css
themes:
  light:
    name: sable
    colors:
      canvas: "#FBF8F3"
      surface: "#F3ECE1"
      surfaceElevated: "#FFFFFF"
      surfaceSubtle: "#EAE0D2"
      border: "#E2D5C3"
      borderStrong: "#CBB89E"
      inkPrimary: "#241710"
      inkSecondary: "#5E493A"
      inkMuted: "#8C7564"
      action: "#9A5B25"
      actionHover: "#7F481A"
      actionForeground: "#FFFDF9"
      accentGold: "#C59B27"
      accentGoldSoft: "#F5E9C6"
      statusRunning: "#2D7A4D"
      statusActive: "#2563EB"
      statusUnread: "#2D7A4D"
      statusWaiting: "#C58B1B"
      statusError: "#B83A2D"
      statusIdle: "#8C7564"
  dark:
    name: black-and-tan
    colors:
      canvas: "#111114"
      surface: "#18181D"
      surfaceElevated: "#222229"
      surfaceSubtle: "#151519"
      border: "#2A2A33"
      borderStrong: "#3D3A38"
      inkPrimary: "#F4EFE6"
      inkSecondary: "#B8AEA0"
      inkMuted: "#7E766C"
      action: "#D99B52"
      actionHover: "#E5AD68"
      actionForeground: "#14110E"
      accentGold: "#E6B84C"
      accentGoldSoft: "#2E2616"
      statusRunning: "#4CC38A"
      statusActive: "#5B9DFF"
      statusUnread: "#4CC38A"
      statusWaiting: "#E6B84C"
      statusError: "#E55D4F"
      statusIdle: "#7E766C"
typography:
  fontSans: "'Inter Variable', 'Inter', -apple-system, BlinkMacSystemFont, 'SF Pro Text', sans-serif"
  fontDisplay: "'Inter Variable', 'Inter', -apple-system, BlinkMacSystemFont, 'SF Pro Display', sans-serif"
  fontMono: "'OpenMono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace"
  scale:
    xs: "0.75rem"
    sm: "0.8125rem"
    base: "0.875rem"
    lg: "1rem"
    xl: "1.25rem"
    2xl: "1.5rem"
layout:
  baseUnit: "4px"
  sidebarWidth: "240px"
  inspectorWidth: "320px"
  headerHeight: "48px"
  macosTitlebarInset: "28px"
  maxContentWidth: "1440px"
shapes:
  radiusSm: "6px"
  radiusMd: "10px"
  radiusLg: "14px"
  radiusAppIcon: "22.5%"
  radiusFull: "9999px"
elevation:
  light:
    sm: "0 1px 2px rgba(36, 23, 16, 0.05)"
    md: "0 4px 12px rgba(36, 23, 16, 0.08)"
    lg: "0 12px 28px rgba(36, 23, 16, 0.12)"
  dark:
    sm: "0 1px 2px rgba(0, 0, 0, 0.35)"
    md: "0 6px 16px rgba(0, 0, 0, 0.45)"
    lg: "0 16px 36px rgba(0, 0, 0, 0.60)"
---

# Leash — Design System (`DESIGN.md`)

## 1. Overview

**Leash** is a control plane for AI agents—built for operators who need to supervise, steer, pause, and audit autonomous workflows with calm precision.

The visual language balances **warm, tactile restraint** (drawn from the Pomeranian Sable and Black-and-Tan brand icons) with **high-density operational clarity**. Because Leash ships from a single Tailwind CSS codebase to both **macOS (Tauri)** and **iOS/iPadOS (PWA)**, the interface feels native to Apple platforms: crisp hairlines, keyboard-first desktop ergonomics, and thumb-friendly mobile targets without visual clutter.

- **Design character:** Quiet, authoritative, tactile, and fast.
- **Primary mode:** Operate (dashboards, live agent streams, approval queues, tool-call logs).
- **Theme parity:** Light (`sable`) and Dark (`black-and-tan`) are first-class citizens, driven by semantic CSS custom properties mapped into Tailwind.

---

## 2. Colors

All UI colors must be consumed through semantic tokens (e.g., `bg-canvas`, `text-ink-primary`, `bg-action`) rather than raw hex values.

### Light Theme — `Sable`
Warm parchment surfaces paired with deep espresso ink and chestnut/sable interactive accents.

| Token | Hex | Role |
| :--- | :--- | :--- |
| `canvas` | `#FBF8F3` | Main app background and workspace backdrop |
| `surface` | `#F3ECE1` | Sidebar, secondary panels, and recessed log wells |
| `surfaceElevated` | `#FFFFFF` | Active cards, popovers, command palette, modals |
| `border` | `#E2D5C3` | Default 1px hairlines and dividers |
| `inkPrimary` | `#241710` | Primary headings, body text, and active icons |
| `inkSecondary` | `#5E493A` | Metadata, secondary labels, timestamps |
| `inkMuted` | `#8C7564` | Placeholders, disabled controls, subtle hints |
| `action` | `#9A5B25` | Primary buttons, active switches, focused links |
| `accentGold` | `#C59B27` | "Leash" highlights, active agent tether, badges |

### Dark Theme — `Black-and-Tan`
Obsidian surfaces with warm bone typography, rich tan interactive accents, and champagne-gold highlights.

| Token | Hex | Role |
| :--- | :--- | :--- |
| `canvas` | `#111114` | Main app background and workspace backdrop |
| `surface` | `#18181D` | Sidebar, secondary panels, and recessed log wells |
| `surfaceElevated` | `#222229` | Active cards, popovers, command palette, modals |
| `border` | `#2A2A33` | Default 1px hairlines and dividers |
| `inkPrimary` | `#F4EFE6` | Primary headings, body text, and active icons |
| `inkSecondary` | `#B8AEA0` | Metadata, secondary labels, timestamps |
| `inkMuted` | `#7E766C` | Placeholders, disabled controls, subtle hints |
| `action` | `#D99B52` | Primary buttons, active switches, focused links |
| `accentGold` | `#E6B84C` | "Leash" highlights, active agent tether, badges |

### Semantic Agent Status Colors
Status colors communicate live agent state at a glance and should always be paired with an accessible label (never color alone). Session status dots and the chat's tool-call activity dot use flat colors without pulse animation:

- **Running / Starting (`statusActive`):** `#2563EB` (Light) / `#5B9DFF` (Dark) — Active execution.
- **Waiting / Approval (`statusWaiting`):** `#C58B1B` (Light) / `#E6B84C` (Dark) — Agent awaiting human-in-the-loop sign-off.
- **Error / Halted (`statusError`):** `#B83A2D` (Light) / `#E55D4F` (Dark) — Failed tool call, guardrail trip, or emergency stop (shown as a regular warning-circle icon in the session list).
- **Idle (`statusIdle`):** `#8C7564` (Light) / `#7E766C` (Dark) — Dormant or completed agent with no unread messages; paused sessions also use gray with a filled pause icon.
- **Idle with unread messages (`statusUnread`):** `#2D7A4D` (Light) / `#4CC38A` (Dark) — Finished a turn whose latest messages the user has not opened yet.
- **Success / positive (`statusRunning`):** `#2D7A4D` (Light) / `#4CC38A` (Dark) — Kept as the general success token for checks and positive state outside session status dots.

---

## 3. Typography

Leash pairs **Inter** for broad interface chrome with **OpenMono** (SIL OFL 1.1, ligatures enabled) for code, logs, diffs, and terminals—both bundled locally in `@leash/ui-kit` so desktop and PWA stay crisp offline.

- **UI & Display (`font-sans`, `font-display`):** `'Inter Variable'`, `'Inter'` with `-apple-system, BlinkMacSystemFont, 'SF Pro Text'` fallback. Used for all interface chrome, headings, labels, chat prose, and descriptions.
- **Monospace (`font-mono`):** `'OpenMono'` with `ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace` fallback. Used for code blocks, diffs, JSON payloads, tool calls, token counts, latency metrics, paths, agent IDs, and terminals.

### Rules
- Use `tabular-nums` (`font-variant-numeric: tabular-nums`) on all live counters, token usage, costs, and timestamps so numbers never jitter while streaming.
- Default body size on desktop (Tauri) is `14px` (`text-sm` / `0.875rem`) with `1.45` line-height.
- Keep log and trace lines at `13px` (`0.8125rem`) in `font-mono`.

---

## 4. Layout

Leash adapts cleanly between a multi-pane desktop control plane and a focused mobile PWA.

- **Spacing grid:** Strict `4px` base unit (`p-1` = 4px, `p-2` = 8px, `p-3` = 12px, `p-4` = 16px).
- **macOS (Tauri Desktop):**
  - 3-column shell: **Navigation Sidebar** (`240px`) + **Main Agent Canvas** (`flex-1`) + collapsible **Inspector / Trace Drawer** (`320px`).
  - Reserve `28px` top inset (`data-tauri-drag-region`) for native macOS traffic lights when using an overlay titlebar.
- **iPadOS (PWA):**
  - 2-column split view with slide-over Inspector.
- **iOS (PWA):**
  - Single-column stack with a sticky bottom tab bar (respecting `env(safe-area-inset-bottom)` and `env(safe-area-inset-top)`).
  - Minimum touch target size of `44×44px` for all interactive controls on touch devices.

---

## 5. Elevation & Depth

Depth is communicated primarily through **surface tone shifts and 1px hairlines**, not heavy drop shadows.

- **Level 0 (`canvas`):** Base workspace.
- **Level 1 (`surface`):** Sidebars and recessed log containers, separated by `1px solid var(--border)`.
- **Level 2 (`surfaceElevated`):** Agent cards, approval banners, and floating panels with subtle `sm` shadow in Light mode and a `1px` top/outer border highlight in Dark mode.
- **Level 3 (Overlays):** Command palette (`⌘K`), dropdowns, and confirmation dialogs use `lg` shadow and subtle backdrop blur (`backdrop-blur-md`).

---

## 6. Shapes

Corners are softly rounded to echo the macOS squircle and the Leash app icon without feeling overly playful.

- **Small (`6px` / `rounded-md`):** Inputs, inline badges, compact icon buttons, code snippets.
- **Medium (`10px` / `rounded-[10px]`):** Agent cards, dropdown menus, primary buttons.
- **Large (`14px` / `rounded-[14px]`):** Modals, command palette, approval sheets.
- **Full (`9999px` / `rounded-full`):** Status dots, filter pills, toggle switches.

---

## 7. Components

### Primary Action Button
- Uses `action` background with `actionForeground` text.
- Reserve for the single most important action in a view (e.g., **Approve**, **Deploy Agent**, **Resume**).
- Keep secondary actions quieter (`surfaceElevated` with `border` hairline and `inkPrimary` text).
- Always maintain a visible `2px` focus ring (`ring-accent-gold/60 ring-offset-2 ring-offset-canvas`) for keyboard navigation.

### Emergency Stop ("Pull Leash") Control
- High-contrast destructive button using `statusError` for immediately halting a runaway agent.
- Requires either a single-click with immediate confirmation toast or a press-and-hold on mobile PWA to prevent accidental taps.

### Session List Card (reference design)

The canonical row pattern for session and room listings across Leash. Reference implementation: `packages/ui-kit/src/features/sessions/SessionList.tsx`; behavior details in `docs/features.md` (Sessions view). New list cards should follow this structure and restraint.

**Row chrome**
- Rows are borderless on `canvas` — no per-card border, background or radius. The selected row uses `bg-accent` with rounded corners; hover uses a subtle muted tint; pressed uses `accent`.
- Every adjacent pair of rows in a group is separated by a 1px `border` hairline inset from the rail edges (20px each side, from rail padding plus row inset), never full rail width; the first row has no top divider. Folder group headings use Inter (`font-sans`), semibold, uppercase, tracked; the group count is tabular.
- Each row has a title line, a cwd line, an optional branch line, and a bottom footer line:
  1. **Title line:** `AgentIcon` (14px desktop / 16px touch, tooltip with full agent name) + status slot + title (12px semibold desktop / 14px touch; falls back to folder name). Room rows omit the agent icon.
  2. **cwd line:** mono 11px, abbreviated under the host's `$HOME` to `~/…` (`DaemonStatus.home` via `abbreviateHome`).
  3. **Branch line:** when present, mono 11px with the git-branch icon. Extra branches discovered from linked worktrees add a `+N` badge beside the primary branch; hovering/focusing `+N` opens a tooltip listing all branches.
  4. **Footer line (always last):** left side holds muted colored icon + count indicators — git-pull-request (linked PRs; hover/focus tooltip lists each PR as a link), clock (queued prompts, count only), ticket (linked tickets; hover/focus tooltip lists each ticket as a link, falling back to the Routines route when no URL), and a tiny mono runtime label when `runtime_kind !== "acp"`. Right side holds evaluator cost (`eval_cost_usd > 0`, mono 10px) · relative time (11px tabular-nums). Nothing renders below the footer, even when indicators or room chips are present.
- **Status slot:** flat colors only, never pulse animation. Waiting approval = amber (`statusWaiting`); idle read/no new message = gray (`statusIdle`); idle with unread latest messages = green (`statusUnread`, tracked per session in localStorage `leash_session_read`); running/starting = blue (`statusActive`); paused = filled gray pause icon replacing the dot; error = regular (not filled) red warning-circle replacing the dot, with no `last_error` text in the list. When the conversation has a draft prompt (non-whitespace draft text or pending draft attachments), the dot is replaced by a gray `pencil-simple` icon (`statusIdle`) labeled “Draft prompt”; pause and error icons still take precedence. The slot always carries an accessible label/title.
- **Notification counter:** pending approvals + pending questions (elicitations) are summed into an amber round badge (18px, dark `#14110e` text) positioned absolute at the card's top-right corner: 30% outside / 70% inside (`-top-[5.4px] -right-[5.4px]`), ring matching canvas/accent, hidden at zero. Tooltip breaks the count down (`2 approvals · 1 question`).
- **Removal:** there is no visible delete button. Right-clicking, long-pressing (~500ms on touch), or opening the context menu shows a single-item dropdown with a trash icon and **Remove** in `statusError`; it triggers the existing delete confirmation overlay. Escape, outside click, or scroll closes it.
- **Rooms & scope:** room rows share the borderless row, inset dividers, status/pause slot, abbreviated cwd, message preview, room chips, overflowing approval counter, bottom time, and context-menu Remove. Routine-owned sessions are hidden from the sessions rail (they live in the Routines view) and the header count reflects listed sessions. The Done group stays collapsed at the bottom.
- **Reference checks:** toasts/overlays unchanged; touch controls keep 44px effective targets; text never relies on color alone.

### Live Trace & Tool-Call Stream
- Recessed `surface` container with `font-mono` rows, collapsible JSON arguments, and copy-to-clipboard actions on hover.

### Command Palette (`⌘K`)
- First-class navigation on macOS/Tauri for switching agents, pausing all runs, or toggling `Sable` / `Black-and-Tan` themes.

---

## 8. Do's and Don'ts

### Do
- **Do** use semantic Tailwind tokens so `sable` (light) and `black-and-tan` (dark) stay in sync automatically.
- **Do** use `accentGold` sparingly—reserve it for active focus rings, pending approvals, and brand moments so it keeps its visual weight.
- **Do** design every desktop workflow to be reachable via keyboard shortcuts (`⌘K`, `Esc`, arrow keys).
- **Do** respect iOS PWA safe-area insets and macOS Tauri window drag regions.

### Don't
- **Don't** use pure `#FFFFFF` as the main Light canvas or pure `#000000` as the Dark canvas—always use warm `sable` (`#FBF8F3`) and deep `black-and-tan` (`#111114`).
- **Don't** rely on color alone to indicate agent status; always pair with a label or distinct icon.
- **Don't** animate layout properties on streaming log rows; keep telemetry calm and readable.
- **Don't** introduce off-palette blues, purples, or neon gradients—keep the entire control plane grounded in the warm sable, espresso, tan, and gold palette (the semantic `statusActive` running/starting blue is the deliberate exception).