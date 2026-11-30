> Research notes written while designing v2. They record the options considered; the current behaviour is in docs/features.md and docs/architecture.md.

# Research & Architecture: Agent Sentinel v2 Multi-Agent Rooms ("Bots")

**Date:** 2026-11-29  
**Branch:** `feat/v2-rooms` (branched from `sentinel/cd0e1b6f` @ `4589e8f`)  
**Scope:** Evolving Sentinel v2's 1:1 ACP chat into **Multi-Agent Rooms**, where a human collaborates with multiple named, persona-driven **Bots** (powered by ACP agents like `agy`, `opencode`, `claude`, `codex`) in a shared room using `@mentions`, bot-to-bot handoffs, and swipe-to-reply auto-tagging.

---

## Executive Summary (TL;DR)

1. **Yes — Sentinel v2's existing Rust + ACP + SQLite + SolidJS stack is an ideal foundation for Multi-Agent Rooms.** You do **not** need an LLM router to coordinate the room; deterministic control-plane orchestration in `sentinel-daemon` is faster, cheaper, predictable, and immune to routing hallucinations.
2. **Primary-source ACP probes on the dev host (`agy acp` v1.5.18 & `opencode acp` v2.2.5) confirmed three game-changing capabilities:**
   - **Multi-session multiplexing in one process:** Both `agy acp` and `opencode acp` natively serve multiple distinct `session/new` sessions over a single stdio process. Eight `agy` bots can share **1 process (~600 MB RAM)** instead of 8 processes (~4.8 GB RAM).
   - **Session resumption (`loadSession: true`):** Both advertise `loadSession: true` + `session/resume`, so bots can resume their native ACP sessions across daemon restarts.
   - **Rich prompt context (`embeddedContext: true`, `image: true`):** Both accept `ContentBlock::Resource` and `ContentBlock::Image` alongside `Text`. `agy` also advertises `_meta.antigravity.systemPrompt.append: true`, while `opencode` advertises `mcpCapabilities.http: true`.
3. **Answering the core doubt — How to synchronize sessions across N bots without burning N× tokens:**
   - **Never eagerly broadcast** every message to all bots.
   - Use **Cursor-Based Lazy Delta Sync (`last_seen_seq`)**: Sentinel's SQLite `room_messages` table (with strictly monotonic `seq` per room) is the single source of truth. Each bot member stores a `last_seen_seq` cursor.
   - Silent bots receive **0 ACP calls and 0 tokens**. When a bot is `@mentioned` (by the human or another bot), Sentinel builds a compact **Catch-Up Envelope** containing only `seq > bot.last_seen_seq` (human + bot final messages, excluding verbose tool logs) plus the triggering message, sends a single `session/prompt` to that bot's ACP session, and advances `last_seen_seq`.
4. **Clean 2-way door data model:** Keep `sessions` as the low-level ACP execution unit (zero breakage to existing 1:1 chats, PR watcher, Jira, Routines, Approvals, Diff, Terminal, or live model switching) and add an additive **Rooms + Bots** layer (`bots`, `rooms`, `room_members`, `room_messages`) on top. Every bot in a room automatically inherits live model/effort switching, token usage tracking, approvals, and worktrees.

---

## 1. Primary-Source Verification of Current Stack & ACP Capabilities

### 1.1 Live ACP Agent Probes (verified on the dev host, 2026-11-29)

Direct JSON-RPC `initialize` + dual `session/new` probes against the installed binaries:

| Capability | `agy acp` (`1.5.18`) | `opencode acp` (`2.2.5`) | Impact on Rooms |
| --- | --- | --- | --- |
| `loadSession` / `session/resume` | `true` (`load`, `resume`, `close`, `list`) | `true` (`resume`, `close`, `list`, `fork`, `delete`) | Survives daemon restarts without losing per-bot context |
| Multiple `session/new` per process | **Verified** (`distinct: true`) | **Verified** (`distinct: true`) | Enables **ACP process pooling** (8 bots in 1 process) |
| `promptCapabilities.image` | `true` | `true` | Images attached in room can be forwarded to targeted bots |
| `promptCapabilities.embeddedContext` | `true` | `true` | Can attach persona specs / catch-up transcripts cleanly as `ContentBlock::Resource` |
| Native `systemPrompt` | `_meta.antigravity.systemPrompt.append: true` (vendor ext) | Not advertised | Must support **portable bootstrap framing** as universal baseline + optional native append |
| `mcpCapabilities.http` | Not advertised | `true` | Optional Room MCP tools later, but core room orchestration must **not** depend on MCP |

### 1.2 Sentinel v2 Primitives We Reuse Directly

- **ACP Runtime (`crates/daemon/src/acp.rs`):** Already manages `agent-client-protocol` v5.6.1 (`schema` v1.22.0), streaming deltas (`AgentMessage`, `AgentThought`), tool calls, permission approvals, FIFO prompt queues, token usage (`SessionUsage`), and live `config_options` (`model`, `thought_level`).
- **SQLite (`crates/core/src/db.rs`):** Currently at `schema_version = 13` with clean additive migrations (`11..=13`).
- **Worktrees (`crates/core/src/worktrees.rs`):** Already creates/cleans isolated git worktrees per session — directly usable if a room enables parallel coder bots.
- **PWA (`apps/pwa-ui`):** SolidJS 2.0 + Tailwind v4 with our simplified chat header (clickable title → metadata/model sheet, top-right panel icon → `SideDrawer` for Diff/Terminal/Actions) and `SwipeBackView`.

---

## 2. Solving Session Synchronization Across Multiple Bots

### Why Eager Broadcasting Fails
If Sentinel calls `session/prompt` on all 8 bots whenever anyone speaks:
- **8× token burn & quota exhaustion**, even when 7 bots were instructed "don't reply unless mentioned".
- **Accidental chatter / leaks**, because LLMs occasionally still output `"Understood, staying silent."`.
- **Rate-limit storms** when multiple bots share the same provider key/quota.

### Recommended Architecture: Cursor-Based Lazy Delta Sync (`last_seen_seq`)

Sentinel owns the canonical **Room Log** (`room_messages`, with a strictly increasing `seq` per room). Each bot in `room_members` owns:
- Its own `session_id` (linked to a `sessions` row + ACP `native_session_id`)
- Its own `last_seen_seq: i64` cursor (default `0`)

```mermaid
sequenceDiagram
    participant H as Human (PWA)
    participant S as Sentinel Room Orchestrator (SQLite)
    participant B1 as @architect (ACP sess_1)
    participant B2 as @rust (ACP sess_2)
    participant B3 as @qa (ACP sess_3)

    H->>S: "@architect design auth flow" (seq=1)
    Note over B2,B3: Silent (0 ACP calls, last_seen_seq=0)
    S->>B1: Prompt(Bootstrap + seq=1)
    B1-->>S: "Plan ready. @rust please implement" (seq=2)
    Note over S: B1.last_seen_seq = 2; detects @rust (hop=1)
    S->>B2: Prompt(Bootstrap + CatchUp[seq 1..2] + Trigger seq=2)
    B2-->>S: "Implemented in auth.rs. @qa verify?" (seq=3)
    Note over S: B2.last_seen_seq = 3; detects @qa (hop=2)
    S->>B3: Prompt(Bootstrap + CatchUp[seq 1..3] + Trigger seq=3)
    B3-->>S: "Tests pass! @human ready to review" (seq=4)
    Note over S: B3.last_seen_seq = 4; stops (no bot tagged)
```

### Exact Catch-Up Envelope Algorithm

When bot `B` is triggered by message `M` (`seq = T`):

1. **Query missed messages:** `SELECT * FROM room_messages WHERE room_id = ? AND seq > B.last_seen_seq AND seq < T ORDER BY seq ASC`.
2. **Filter out noise:** Include human messages, bot final messages, and concise system notices (e.g., `"@rust modified 3 files"`). **Exclude** raw `agent_thought` blocks and full tool call stdout/stderr (keeps context crisp and avoids blowing up `B`'s context window).
3. **Bound the delta size:** If missed text exceeds a configurable budget (e.g., `16,000` chars):
   - Keep the most recent `K` messages (e.g. last 10) verbatim.
   - Collapse older missed messages into a compact digest (`[seq #4] @architect: <first 200 chars>…`), optionally referencing a room transcript file inside the room's scratch dir if the bot needs full history.
4. **Build the ACP `PromptRequest` blocks:**
   - **If `B.last_seen_seq == 0` (first turn in room, or after fresh session reset):** prepend the **Bot Bootstrap Block**:
     - Bot identity (`You are @<handle> (<name>)`)
     - Bot persona/spec (`instructions_md` / `AGENT.md` content)
     - Current Room Roster (all other `@handles`, display names, and 1-line roles)
     - Room `@mention` protocol rules (how to address another bot, how to yield to `@human`, use backticks `` `@bot` `` when referring to a handle without invoking them)
   - **If missed messages exist:** include a `<room_catchup from_seq="…" to_seq="…">` block formatted clearly with `[#seq] @sender: ...` (or `[#seq] @human: ...`).
   - **Trigger block:** `<room_message seq="T" from="@sender" reply_to="#R">…</room_message>` plus any attached `ContentBlock::Image` blocks from `M`.
5. **Advance cursor & record reply:**
   - Once `session/prompt` finishes (or streams into `room_messages` as `seq = T+1`), set `B.last_seen_seq = T+1` (so `B` doesn't get fed its own message back on the next turn!).
6. **Recovery after daemon restart or broken `session/load`:**
   - Primary path: resume `B`'s native ACP session via `session/load` (`loadSession: true` verified on both `agy` and `opencode`), keeping `B.last_seen_seq` intact.
   - Fallback path (if an agent drops its native session): create a fresh `session/new` and reset `B.last_seen_seq = 0` — the exact same catch-up builder automatically rehydrates the bot from SQLite!

---

## 3. Orchestration, Mention Parsing & Guardrails

Sentinel's Room Orchestrator (`crates/daemon/src/rooms.rs`) runs **100% deterministically in Rust** — no extra LLM calls needed for routing:

### 3.1 Mention Parsing Rules
- **Handle format:** `@([a-z][a-z0-9_-]{0,23})`, case-insensitive match against active `room_members.handle` in that room.
- **Only parse final `agent_message` text** — NEVER parse `agent_thought`, tool inputs/outputs, fenced code blocks (`` ```...``` ``), or inline code (`` `@bot` ``). This prevents code snippets or internal reasoning from triggering unintended bot turns.
- **Self-mentions ignored:** `@bot1` writing `@bot1` never re-triggers itself.
- **Special mentions:**
  - `@all`: allowed for **human messages only** by default (prevents bot-triggered broadcast storms).
  - `@human` / `@user`: explicitly signals "awaiting human input" and triggers a Web Push notification.
- **Messages with NO `@mention`:**
  - **From a bot:** turn completes cleanly; no other bot is triggered (prevents accidental loops).
  - **From the human:**
    - If room has **1 bot**: routes automatically to that bot (seamless 1:1 compatibility).
    - If room has **multiple bots** and a `default_bot_handle` (lead/coordinator) is set: routes to that lead bot.
    - Otherwise: either posts as a shared room note (captured in `room_messages` for future catch-up) or the UI gently prompts the user to pick a `@bot` chip before sending.

### 3.2 Concurrency & File-Edit Safety
Coding agents mutate files on disk. Running two writer bots simultaneously in the same `cwd` causes git index locks and clobbered edits.

| Room Concurrency Mode | Behavior | Best For |
| --- | --- | --- |
| **`serial` (default)** | One bot executes a turn at a time in the room (FIFO room dispatch queue). If `@bot1 @bot2` are both tagged, `@bot1` runs first, then `@bot2` runs with `@bot1`'s result already in its catch-up! | Shared single worktree/repo — safest, zero merge conflicts, and sequential handoff gives `@bot2` fresher context! |
| **`parallel_readonly`** | Read-only bots (e.g., `@reviewer`, `@security`, `@architect` with `can_edit = false`) can run concurrently; writer bots still serialize. | Fast multi-perspective reviews or brainstorming |
| **`isolated_worktrees`** | Each bot member gets its own git worktree (reusing `crates/core/src/worktrees.rs`) and can run in parallel. | True parallel coding across branches/slices |

### 3.3 Anti-Loop & Runaway Cost Guardrails (Essential!)
1. **`max_bot_hops` (default `6`, configurable per room):**
   - Human message sets `hop_count = 0`.
   - Every bot-triggered handoff increments `hop_count += 1`.
   - When `hop_count >= max_bot_hops`, Sentinel holds the pending handoff(s), emits a system notice in the room (`"Paused automatic bot handoffs after 6 turns"`), sends a push notification, and offers a **Continue (+6 hops)** button in the chat UI.
2. **Global Room Pause & Stop All:**
   - One tap cancels all active ACP turns in the room (`CancelNotification`), clears pending room handoff queue, and sets `room.paused = true`.
3. **Per-Bot Approvals in Room Stream:**
   - Approvals still flow through Sentinel's existing `approvals` table, tagged with `room_id` + `bot_handle`, so inline approval cards clearly display e.g. **`@rust · Approval Needed: Run cargo test`**.

---

## 4. Bot Personas & Spec Files (`AGENT.md`)

Users should be able to define reusable **Bot Profiles** once and add them to any room:

- **Storage:** SQLite `bots` table + optional file backing under `~/.config/sentinel/bots/<slug>.md` (YAML frontmatter + Markdown persona body, or repo-local `.sentinel/bots/<slug>.md` override).
- **Bot fields:**
  - `id`, `slug` (default `@handle`), `name`, `avatar` (emoji/icon), `color` (accent token)
  - `agent` (`agy` | `opencode` | `codex` | `claude`)
  - `model` (optional default model), `effort` (optional default thinking level)
  - `permission_mode` (`ask` | `auto_edit` | `auto_all`)
  - `role` (short 1-line description shown in the room roster so *other bots* know when to tag this bot)
  - `can_edit` (boolean hint for `parallel_readonly` scheduling)
  - `instructions_md` (full persona, goals, tone, constraints, skills — equivalent to a per-bot `AGENT.md`)
- **How `instructions_md` is delivered to ACP:**
  - **Primary (universal):** Injected cleanly in the bot's first-turn `<bot_identity>` bootstrap block (guaranteed to work on `agy`, `opencode`, `claude`, and `codex`).
  - **Enhancement for `agy`:** Optionally also pass via `_meta.antigravity.systemPrompt.append` once tested against `agy acp` `session/new`, so persona stays anchored in the system tier across long conversations.

---

## 5. ACP Process Multiplexing (Scaling to 4–8 Bots)

Today `AcpRuntimeManager` spawns 1 child process per `session_id`. On the dev host (`15 GiB` RAM, `~12 GiB` available), 1 `agy acp` process with its 4 MCP servers uses ~600 MB:
- **Phase 1 (MVP with 2–4 bots):** Existing 1-process-per-session runtime works **immediately** with lazy spawning (only bots actually tagged ever spawn a process!).
- **Phase 2 (Scaling to 6–8+ bots):** Upgrade `AcpRuntimeManager` to pool one shared `AcpConnection` per `(AgentKind, env_profile)` and route `SessionNotification` / `RequestPermissionRequest` by `native_session_id`. Both `agy acp` and `opencode acp` already passed our live multi-session multiplexing probe (`distinct: true`). Also wire `session/load` on worker wake so daemon restarts preserve native ACP history instead of calling `session/new`!

---

## 6. Data Model & API Design (Additive Migration 14)

### 6.1 SQLite Tables (Additive — Zero Breaking Changes to v2)

```sql
CREATE TABLE bots (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  avatar TEXT NOT NULL DEFAULT '🤖',
  color TEXT NOT NULL DEFAULT 'emerald',
  agent TEXT NOT NULL,
  model TEXT,
  effort TEXT,
  permission_mode TEXT NOT NULL DEFAULT 'ask',
  role TEXT NOT NULL DEFAULT '',
  can_edit INTEGER NOT NULL DEFAULT 1,
  instructions_md TEXT NOT NULL DEFAULT '',
  instructions_path TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE rooms (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  cwd TEXT NOT NULL,
  worktree_path TEXT,
  worktree_branch TEXT,
  concurrency_mode TEXT NOT NULL DEFAULT 'serial',
  max_bot_hops INTEGER NOT NULL DEFAULT 6,
  default_bot_handle TEXT,
  paused INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE room_members (
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id),
  handle TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  last_seen_seq INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, handle)
);

CREATE TABLE room_messages (
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  id TEXT NOT NULL UNIQUE,
  sender_kind TEXT NOT NULL,        -- 'human' | 'bot' | 'system'
  sender_handle TEXT,               -- NULL for human/system, bot handle for bot
  sender_name TEXT,
  sender_session_id TEXT,
  reply_to_msg_id TEXT,
  mentions_json TEXT NOT NULL DEFAULT '[]',
  text TEXT NOT NULL,
  images_json TEXT NOT NULL DEFAULT '[]',
  hop_count INTEGER NOT NULL DEFAULT 0,
  ts_ms INTEGER NOT NULL,
  PRIMARY KEY (room_id, seq)
);
```

### 6.2 REST & WebSocket Surface

- **Bots CRUD:** `GET/POST /api/bots`, `PATCH/DELETE /api/bots/{id}`
- **Rooms CRUD & Membership:**
  - `GET/POST /api/rooms`, `GET/PATCH/DELETE /api/rooms/{id}`
  - `POST /api/rooms/{id}/members` (add a bot → creates its underlying `sessions` row)
  - `DELETE /api/rooms/{id}/members/{handle}`
  - `POST /api/rooms/{id}/messages` (`{ text, images, reply_to_msg_id, target_handles? }`)
  - `POST /api/rooms/{id}/stop` (cancel all active bot turns + clear handoff queue)
  - `POST /api/rooms/{id}/continue` (resume paused hop-limit handoff)
- **WS `DaemonEvent` additions:** `RoomUpdated`, `RoomRemoved`, `RoomMessageAdded`, `RoomBotDelta` (live streaming text/thought/tool activity attributed to `room_id` + `handle`), `RoomHandoffPaused`.

---

## 7. Mobile-First Room UX (`apps/pwa-ui`)

Designed to extend our newly simplified chat UI cleanly without clutter:

1. **Attributed Message Bubbles:**
   - Each bot message shows a compact attribution row: **Avatar/Color badge + Bot Name + `@handle` + timestamp** (plus collapsible per-turn Steps/Activity pill attributed to that bot while streaming!).
   - Rendered `@mentions` inside message text appear as highlighted inline chips (`@rust`, `@qa`) in that bot's accent color.
   - If a message replies to an earlier message, show a compact quoted preview bar (`↩ @architect: "Plan ready..."`) that taps to scroll to the original message.
2. **Swipe-to-Reply with Auto-Tagging:**
   - Swiping a message bubble horizontally (e.g., rightward from outside the `28px` left screen edge — with `data-swipe-ignore="true"` so it never conflicts with `SwipeBackView`!) reveals a reply icon, snaps back smoothly, and:
     1. Attaches a compact **"Replying to @bot1"** banner above the composer (with `✕` to clear).
     2. Automatically inserts/prepends `@bot1 ` into the composer (unless already tagged) and focuses the textarea!
   - Also support **long-press / tap reply icon** as a desktop & accessibility fallback.
3. **`@` Autocomplete Picker & Quick-Mention Bar:**
   - Typing `@` opens a lightweight popover right above the composer listing all room bots (`avatar`, `@handle`, `role`, live status dot) + `@all`.
   - Tapping a bot inserts `@handle `.
4. **Fits Seamlessly with the New Header + Right-Side Drawer:**
   - **Header title tap → Room Info & Roster Sheet:** Shows all bots in the room, their live status (`idle` / `running` / `queued`), their active **AI Model + Thinking Level** (using the exact same live model switcher per bot!), token usage, Working Directory, and **+ Add Bot**.
   - **Top-right Panel Icon → Right-Side `SideDrawer`:** `View Diff`, `Terminal`, **Room Settings** (concurrency mode, max bot hops, Pause/Stop All), **Manage Bots**, and `Delete Room`.

---

## 8. Phased Implementation Plan

| Phase | Deliverable | Value Unlocked |
| --- | --- | --- |
| **Phase 1: Core Bots + Rooms Backend** | Migration 14 (`bots`, `rooms`, `room_members`, `room_messages`), deterministic `@mention` parser, **Cursor-Based Lazy Delta Sync (`last_seen_seq`)**, `serial` turn scheduler, `max_bot_hops` guard, REST + WS events, unit tests. | Full working multi-bot orchestration over existing ACP workers (lazy spawned). |
| **Phase 2: Mobile PWA Room UI** | Bot management view (create/edit bots & `AGENT.md` persona), Create/Open Room, attributed bubbles + live streaming per bot, `@` autocomplete, **swipe-to-reply auto-tagging**, Room Roster & per-bot model switcher sheet, right-side drawer integration. | End-to-end usable Multi-Agent Rooms on mobile & desktop. |
| **Phase 3: Scaling & Polish** | **ACP process multiplexing** (1 shared `agy`/`opencode` process per agent kind for 4–8+ bots), `session/load` resume across restarts, `parallel_readonly` + `isolated_worktrees` modes, context compaction for very long catch-up deltas, and "Promote 1:1 Chat to Room". | Smooth 8-bot rooms with low RAM and resilient restarts. |

---

## Open Design Questions to Confirm Before Coding Phase 1

1. **Room vs Chat List:** Should existing 1:1 chats and multi-bot Rooms live together in the main **Sessions/Rooms** list (with a subtle badge showing bot count, e.g. `3 bots`, and option to "+ Add Bot" to any chat), or as two separate sections?
2. **Unmentioned Human Messages in Multi-Bot Rooms:** When a room has 3+ bots and you send a message *without* any `@tag` (and not replying to a specific bot), should Sentinel:
   - **(a)** Require picking a bot / auto-route to a designated **lead/default bot** (recommended), or
   - **(b)** Post it as a passive room note without waking any bot until someone is tagged?
3. **Default Workspace Mode for Multi-Bot Rooms:** Start with **`serial` turns on a shared worktree/cwd** (safest, zero git conflicts, sequential bots see each other's latest edits), and add per-bot isolated worktrees in Phase 3?
4. **Where Bot Personas (`AGENT.md`) Live:** Store them in SQLite + editable right from the PWA UI, with optional import/sync from `~/.config/sentinel/bots/*.md` (and repo `.sentinel/bots/*.md`)?
