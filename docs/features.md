# Leash features

This page describes what Leash does today and how each part behaves. The [README](../README.md) has install steps and a quick overview, [architecture.md](architecture.md) explains how the crates and processes fit together, and [deployment.md](deployment.md) covers running the daemon behind a reverse proxy for remote access.

- [How it fits together](#how-it-fits-together)
- [The PR flow end to end](#the-pr-flow-end-to-end)
- [Handing off PRs](#handing-off-prs)
- [Polling](#polling)
- [Detecting new activity](#detecting-new-activity)
- [Human comments and drafts](#human-comments-and-drafts)
- [Evaluation](#evaluation)
- [Queueing and delivery](#queueing-and-delivery)
- [PR statuses](#pr-statuses)
- [Closed and merged PRs](#closed-and-merged-prs)
- [Projects (local-first)](#projects-local-first)
- [Routines](#routines)
- [Agent sessions (ACP)](#agent-sessions-acp)
- [Multi-agent rooms and bots](#multi-agent-rooms-and-bots)
- [Artifacts](#artifacts)
- [Worktree isolation](#worktree-isolation)
- [Git diff](#git-diff)
- [Embedded terminals](#embedded-terminals)
- [Multiplexer power-ups](#multiplexer-power-ups)
- [Remote hosts](#remote-hosts)
- [Notifications](#notifications)
- [Web Push](#web-push)
- [Agent diagnostics](#agent-diagnostics)
- [The daemon](#the-daemon)
- [HTTP API](#http-api)
- [CLI reference](#cli-reference)
- [Desktop app and PWA](#desktop-app-and-pwa)
- [Configuration](#configuration)
- [Data on disk](#data-on-disk)
- [Agent skill](#agent-skill)
- [Known limits](#known-limits)

## How it fits together

- **`leash-daemon`** does all the work: it polls GitHub and Jira, runs routines, talks to agents over the [Agent Client Protocol](https://agentclientprotocol.com) (ACP), hosts embedded terminals, and is the only process that writes to the database.
- **`leash`** is the CLI. Agents use it to hand off PRs (`leash watch`) and to record draft replies (`leash draft`); you use it to inspect and control the daemon. It talks to the local daemon over a Unix socket, or to a remote one over HTTP (`--host`).
- **The desktop app** (Tauri) and **the PWA** are the user interfaces. They talk to the daemon over its loopback HTTP and WebSocket listener.

**Sessions are the core entity.** Every piece of work runs in an agent session: a PR watch, a Jira ticket and a routine run each own one, and you can start sessions by hand. A session is an ACP conversation with one agent (Claude, Codex, Antigravity or OpenCode) in one directory.

Everything Leash stores lives in `$LEASH_HOME`, by default `~/.config/leash` (see [Data on disk](#data-on-disk)).

## The PR flow end to end

1. An agent runs `leash watch <pr>` from its working directory, or you watch a PR from the desktop app. Leash records the PR, the agent kind, the session ID and the directory, and treats everything already on the PR as seen.
2. Every poll interval, the daemon fetches each PR's comments, reviews, review threads and checks with `gh`.
3. Anything new is batched per PR and sent to one headless `claude -p` call, the evaluator, which decides whether the agent needs to act.
4. Flagged items go into a queue per session. When the session isn't busy, Leash renders them into one prompt and sends it to the session's ACP agent, starting the agent if it isn't running.
   - For human comments, the prompt tells the agent to record a draft reply with `leash draft` instead of answering on GitHub.
5. When the PR is closed or merged, Leash keeps the PR and its history, records its terminal lifecycle (`merged` or `closed`) and pauses its watcher instead of deleting it. Paused, merged and closed PRs remain visible in the PRs history and in any [Project](#projects-local-first) they belong to.

Code map: `crates/daemon/src/engine.rs` (steps 1, 3 to 5), `crates/core/src/github.rs` (step 2), `crates/core/src/evaluator.rs` (step 3), `crates/daemon/src/acp.rs` (step 4).

## Handing off PRs

```sh
leash watch <pr> [<pr>...] [--agent claude|codex|agy|opencode] [--session <id>] [--cwd <dir>] [--include-existing]
```

- **PR formats:** a PR URL (`https://github.com/owner/repo/pull/123`, trailing paths, query strings and fragments allowed), `owner/repo#123`, or `host/owner/repo#123` for GitHub Enterprise. Hosts are lowercased. Internally a PR is identified as `host/owner/repo#123`.
- **Agent and session detection:**
  - Without `--agent`: `$CLAUDE_CODE_SESSION_ID` set → agent `claude` with that session. Otherwise `$CODEX_THREAD_ID` → `codex`. Otherwise `$LEASH_SESSION_ID` (set inside Leash's [embedded terminals](#embedded-terminals)) → `agy`.
  - With `--agent` (`claude`/`claude-code`, `codex`, `agy`/`antigravity`, `opencode`): the session comes from `--session`, else the first of `$LEASH_SESSION_ID`, `$CLAUDE_CODE_SESSION_ID`, `$CODEX_THREAD_ID`.
  - `--session` overrides the detected session. If neither can be determined, `watch` exits with an error.
  - The current directory, or `--cwd`, becomes the session's directory.
- **The session ID is Leash's, and the conversation carries over.** The ID becomes the Leash session that owns the PR, and is also recorded as the agent's native session id. If the detected id already matches an existing non-archived Leash session (as `session_id`), or matches an existing session's `(agent, native_session_id)`, Leash resolves to that Leash session instead of creating a duplicate; that is how agents started by Leash keep feeding the same session. The first delivery asks the adapter to `session/load` it in that directory, so the agent continues the conversation you ran `watch` from. If the adapter doesn't know the id, Leash starts a new ACP session instead. Close the terminal session before the first fix arrives, or two processes work on the same conversation.
- **Projects:** when the owning session belongs to a Project (directly or as a member of a room in that Project), Leash automatically associates the PR with that Project, including PRs already linked to the session before the Project existed. PRs can belong to several Projects and sessions; they are associated through `session_prs`.
- **Baseline:** comments, reviews, checks and a current merge conflict that exist at registration are marked seen, so only later activity triggers anything. Human comments already on the PR are recorded (see [Human comments](#human-comments-and-drafts)). The PR's status starts as `no_changes` with the reason "Baseline recorded". With `--include-existing`, nothing is marked seen and the PR is checked immediately.
- **Re-registering** a PR that's already watched replaces its owner (agent, session, directory), and items already queued for it move to the new session. A session that no longer owns a PR, ticket or routine is removed, unless you started it by hand (or it belongs to a Project, in which case stopping it archives it).
- **Rejected:** PRs that are closed or merged at registration time (checked live with `gh`, never from cached state), PRs `gh` can't read, and references that don't parse. Each PR in a multi-PR `watch` is reported separately (`✓` or `✗`), and the command exits non-zero if any failed. If a previously closed/merged PR was reopened on GitHub, `watch` accepts it again and clears its terminal state.
- **Starts the daemon:** if it isn't running, `watch` starts it first (local daemon only).
- **Routine events:** watching a PR emits `pr.watched` (and merging/closing emits `pr.merged` / `pr.closed`, once per transition), so scripted routines subscribed to those events (such as the Jira example in [docs/routines.md](routines.md)) can link the PR to a tracked item and transition ticket status.

### Watching with a new session

The desktop app can watch one of your PRs with a new session. It lists your open PRs with `gh search prs --author=@me --state=open` (up to 200; `newWatch.onlyMine: false` uses `--involves=@me`), marking those Leash already watches. The request carries the agent, directory, model and effort, and two switches:

- **Start now:** Leash creates the ACP session right away (in the picked permission mode, titled `repo#number`) and sends it `introPromptTemplate`, which tells the agent to check out the PR branch, read the change and wait. The rendered prompt includes a `Leash Session ID: <id>` line (from `{{sessionId}}`, or appended when a custom template lacks it) so the agent can link artifacts with `leash artifact publish --session <id>`. The PR's history records `session_started`. Without it, nothing starts until a poll finds something to fix.
- **Include existing:** the same as `--include-existing`.

## Polling

- One global interval, `pollIntervalSec` (default 300, minimum 30). The first poll runs about 3 seconds after the daemon starts; each later one is scheduled after the previous pass finishes, and the interval is read again every cycle.
- **Manual refresh** (`POST /api/prs/refresh`, the refresh button in the apps): a full pass over every watched PR. It is refused while a poll is running and for 30 seconds after the previous accepted refresh; the response says how long to wait. It doesn't restart the countdown to the next scheduled poll.
- `leash check [<pr>]` polls one PR, or all of them, immediately.
- PRs are checked one at a time. Scheduled polls, checks, refreshes, registrations and Jira polls share one lock, so they never overlap.
- After every pass, Leash tries to deliver anything still queued.
- Per PR, Leash fetches, in parallel:
  - `gh pr view --json state,title,body,headRefOid,mergeable,baseRefName,statusCheckRollup`
  - `gh api repos/{owner}/{repo}/pulls/{n}/comments` (inline review comments)
  - `gh api repos/{owner}/{repo}/issues/{n}/comments` (conversation comments)
  - `gh api repos/{owner}/{repo}/pulls/{n}/reviews` (review summaries)
  - `reviewThreads { isResolved }` through `gh api graphql`, since REST has no resolved state
- The API calls are paginated, use `--hostname` for the PR's host, and keep each author's `user.login` and `user.type`.
- If any fetch fails, the PR's status becomes `error` with the message, and the next poll tries again.

## Detecting new activity

Everything fetched is turned into items with stable IDs, and new items are those whose ID isn't in the PR's seen set.

| Source | Item ID | Included when |
| --- | --- | --- |
| Inline review comment | `inline:<id>` | Always |
| Conversation comment | `issue:<id>` | Always |
| Review summary | `review:<id>` | The review has a non-empty body and isn't `PENDING`. The body is prefixed with the review state, e.g. `[CHANGES_REQUESTED]` |
| Check run | `check:<workflow> / <name>:<details URL>` | The run is completed and its conclusion is in `failingConclusions` |
| Commit status | `status:<context>:<head SHA>` | Its state is in `failingConclusions` |
| Merge conflict | `conflict:<head SHA>` | GitHub reports `mergeable: CONFLICTING` |

- **Ignored authors:** comments and reviews from anyone in `ignoredAuthors` are skipped (case-insensitive). `@me` is resolved to the authenticated `gh` user for the PR's host, so the agent's own replies don't trigger another round.
- **Checks:** passing, skipped and in-progress checks are never items. A re-run produces a new details URL and therefore a new item; a commit status is keyed by head SHA, so each new commit can fail again.
- **Merge conflicts** skip the evaluator, since they always need the agent, and are queued with whatever else the evaluator flags. The prompt names the base branch and asks the agent to bring it into the PR branch, resolve the conflicts, run the tests and push. The item is keyed by head SHA, so it's delivered once per head commit.
- **Edits are ignored:** an edited comment keeps its ID, so it's never re-evaluated.
- **Failed-run logs:** for failed check runs that have an Actions run ID, Leash attaches the last `evaluator.failedLogLines` lines (default 150) of `gh run view <run> --log-failed`, for at most 5 checks per batch. Set `failedLogLines` to 0 to skip this.

## Human comments and drafts

Agents never reply to, react to, or resolve comments written by humans; you do. Leash tracks those comments so you can see which ones still need you, and gets a draft answer for each one from the agent.

**Tracking** (`human_comments` table, updated on every poll and at registration):
- A human comment is an inline review comment, conversation comment or review body whose author isn't a bot (`user.type` `Bot` or a login ending in `[bot]`) and isn't in `ignoredAuthors`. An author that can't be identified counts as human.
- Tracking doesn't depend on the evaluator or on the seen set: baselined comments, and comments the evaluator found nothing to change for (a question for you, say), are tracked too.
- **Inline review comments** follow their GitHub review thread: the comment counts as resolved while its thread is resolved on GitHub.
- **Conversation comments and review bodies** have no resolved state on GitHub. They stay open until you mark them resolved (`POST /api/pr-resolve-comment`, or the apps), even after someone replies. Marking one resolved can be undone the same way.

**Drafts from the agent:**
- The fix prompt tells the agent to run `leash draft <pr> <item-id> --summary … --change … --reply …` for every human comment it was given: what the comment asks, what it changed (or why nothing), and a reply you can post. Fields left out keep their previous value. The draft is stored with `by: agent`.
- Drafts are accepted only for tracked human comments; anything else is "comment not found".
- Leash never posts anything to GitHub.

`leash comments <pr>` lists them with a state of `open`, `drafted` or `resolved`.

## Evaluation

All new items for one PR, except merge conflicts, are evaluated in a single throwaway ACP session on the configured `evaluator.agent` (`crates/core/src/evaluator.rs`, `crates/daemon/src/acp.rs`):

- **Agent, model & effort:** `evaluator.agent` selects which agent runs triage (`agy`, `claude`, `codex`, or `opencode`; default `claude`), and `evaluator.model` / `evaluator.effort` are applied via ACP session config options (`model`, `thought_level`).
- **Input:** the PR URL, title and description, plus each item's ID, type, author (`user.login`, `user.type`, bot or human), file and line, URL, body and log tail. The diff is not sent. Descriptions and bodies are cut at 4,000 characters.
- **Output:** the prompt asks for a raw JSON object `{ shouldFix, reason, items }` with no tools or commentary. `items` lists the IDs that need action.
- **Isolation:** the throwaway session runs in `$LEASH_HOME/eval/`, is never persisted in Leash's session list, and any ACP tool permission or elicitation request it emits is automatically cancelled.
- **Cost tracking & budget:** any USD cost reported via ACP `UsageUpdate` is added to the PR's and its session's totals in the database (the session total survives the PR being merged or unwatched). When `evaluator.maxBudgetUsd` is positive, Leash enforces the cap itself and cancels the evaluation turn if reported USD spend exceeds it.
- **Results:**
  - `shouldFix: false` → every item is marked seen and the status becomes `no_action` with the evaluator's reason (unless a merge conflict was found too).
  - `shouldFix: true` → every item is marked seen, and the flagged ones (all of them, if `items` is empty or matches none) are queued for the PR's session with the reason.
  - Error, budget exceeded, timeout (120s), or invalid output → nothing is marked seen, the status becomes `error`, and the same items are evaluated again next poll together with anything newer.

## Queueing and delivery

Queued items wait in SQLite (`pending_items`) until their session can take them.

- **One delivery at a time per session.** A session that is starting, running a turn or waiting for an approval gets nothing new; flagged items pile up and go out together in the next delivery, even if they come from different PRs owned by the same session.
- **Sessions run in parallel.** `spawn.maxConcurrent` caps how many sessions can be starting or running at once, counting every session the daemon knows; the default 0 means unlimited.
- **Pause:** a paused session (`POST /api/sessions/{id}/pause`) keeps queueing but receives no PR deliveries until it's resumed. Prompts you send it yourself still go through.
- **Prompt:** items are grouped by PR, and each group is rendered with `fixPromptTemplate`, which supports `{{prUrl}}`, `{{reason}}`, `{{items}}` and `{{sessionId}}`. Groups are joined with `---`. Every rendered prompt carries a `Leash Session ID: <id>` line (appended when a custom template lacks it) for `leash artifact publish --session`. The default template asks the agent to fix, commit and push, to reply only to bot comments, never to reply to or resolve human comments, and to record a draft for each human comment.
- **Sending:** the prompt goes into the session's [prompt queue](#prompts-and-the-queue). If the session's ACP agent isn't running, Leash starts it first. On success the queued items are cleared, each PR's status becomes `fix_running` with "Fix delivered via ACP", and its history gets `fix_delivered`.
- **When sending fails** (for example the session row is gone or its worker can't be reached): the queued items are dropped and un-marked as seen, and each PR becomes `spawn_failed` with the error. The next poll sees them as new again and evaluates them together with anything newer, so nothing is lost.
- A failure that happens later inside the session (the adapter can't start, the agent returns an error) shows on the session as `error`, not on the PR.

## PR statuses

| Status | Meaning |
| --- | --- |
| `pending` | Registered, not checked yet |
| `no_changes` | Last poll found nothing new, or the baseline was just recorded |
| `no_action` | New items were found and the evaluator said no work is needed |
| `fix_spawned` | Flagged items are queued, waiting for the session |
| `fix_running` | A fix prompt was handed to the session |
| `spawn_failed` | The prompt couldn't be handed to the session; items will be re-evaluated on the next poll |
| `error` | The GitHub fetch or the evaluation failed; retried on the next poll |

A poll that finds nothing new keeps `fix_spawned` and `fix_running` as they are, instead of overwriting them with `no_changes`.

PR history (`GET /api/pr-history`) keeps the newest 50 events per PR: `registered`, `reassigned`, `session_started`, `new_items`, `evaluated` (verdict, reason, cost), `fix_delivered`, `error`.

## Closed and merged PRs

PRs are no longer deleted when they close or merge. A PR row tracks three separate things: its GitHub lifecycle (`pr_lifecycle`: `open`, `merged` or `closed`, plus `closed_at`), whether its watcher is active (`watch_paused`), and its last poll/fix status (`last_status`).

- **Polling:** only PRs with `pr_lifecycle = open` and `watch_paused = 0` are polled. Draft PRs keep being watched.
- **Terminal transitions:** when a poll finds `CLOSED` or `MERGED`, Leash records the lifecycle and `closed_at`, sets `watch_paused = 1`, clears pending items and keeps the PR, its history, comments and `session_prs` links. `pr.merged` / `pr.closed` are emitted only when the lifecycle transitions out of `open`, and `prs_changed` plus `projects_changed` are emitted. The owning session is not removed by a terminal transition.
- **Pausing (`leash unwatch <pr>`, `DELETE /api/prs`):** pauses the watcher (`watch_paused = 1`) and clears pending items while preserving the PR, its lifecycle, last known status and history. The response reports `{ "ok": true, "paused": true, "pr_id": … }`; it is a pause, not a delete. This is also what happens when a session or room in a Project is archived.
- **Resuming (`leash resume <pr>`, `POST /api/prs/resume`):** resumes a paused watcher using its current session (if not archived) or an explicitly given `session_id`. `watch` and `resume` always check the PR's live state on GitHub, never only the cached DB state:
  - `CLOSED`/`MERGED`: sync the terminal lifecycle and `watch_paused = 1`, and refuse with a clear error (`PR is MERGED/CLOSED and cannot be resumed`).
  - `OPEN` (including a PR that was closed and later reopened on GitHub): set `pr_lifecycle = open`, `watch_paused = 0`, clear `closed_at`, re-baseline unless `--include-existing`, update the active watcher (`prs.session_id`) and add the session link in `session_prs` without dropping older links.
- **Listing:** `GET /api/prs` and `leash list` default to `scope=active` (open and not paused). `?scope=paused|closed|all` (and `leash list --scope …` or `--all`) exposes paused watchers and retained merged/closed PRs. Each entry carries `pr_lifecycle`, `watch_paused` and `closed_at`. Merged/closed PRs are retained history and cannot be resumed while terminal; a reopened PR becomes resumable again after the live GitHub check.

## Projects (local-first)

Projects (`crates/daemon/src/projects.rs`) are local groups above sessions. They do not replace Sessions, PRs, Routines or Repos; they add a consolidated view of related work. v1 is local-first: there are no local tickets and no ticket or worktree-reporting CLI commands (third-party links are reserved for a later phase).

### Model

- The `projects` table stores `id`, `title`, `description`, `status`, `created_at` and `updated_at`. Status is `open`, `completed` or `canceled`; there is no physical delete in v1.
- Completing or canceling a Project does not stop any active session or room; they keep running and can still surface attention items.
- A session or room belongs to at most one Project; rooms count as one session (`session_count` includes rooms). `sessions` and `rooms` carry `project_id`, `project_origin` and `archived_at`.
- `project_origin` is `created` for a session/room created inside a Project, or `attached` for an existing one associated with it.
  - `created` members are exclusive and cannot be detached.
  - `attached` members can be detached (rollback). Detach always consults `GET /api/projects/{id}/detach-preview` first; it returns `can_detach`, a `reason` when false, and `affected_prs`: the PRs linked to that session (or the room's members) through `session_prs` that have no other remaining session/room in the same Project. `POST /api/projects/{id}/detach` refuses `created` members. Detaching does not stop the session or its PR watcher; only its link to the Project (and the affected PRs' link to it) goes away.
- **Creating from an existing session/room:** `POST /api/projects` accepts `from_session_id` or `from_room_id`. The member joins as `attached`, and PRs already linked to the session/room are included automatically in the Project.
- **Reopen guard:** creating a session/room in, or attaching to, a `completed`/`canceled` Project requires confirmation to reopen it to `open`. The API accepts `reopen_project: true` on `POST /api/sessions`, `POST /api/rooms` and `POST /api/projects/{id}/attach`; without it the daemon returns `409 Conflict` with `{ "error": "project_not_open", "project_id": …, "status": … }`. The CLI flag is `--reopen`; the apps show a confirmation dialog.
- **Promoting to a room:** `POST /api/sessions/{id}/promote-room` transfers the session's `project_id` and `project_origin` to the new room and clears them from the member session so the Project does not count it twice.
- **Archiving on delete:** stopping a session (`DELETE /api/sessions/{id}`) or deleting a room (`DELETE /api/rooms/{id}`) that belongs to a Project archives it (`archived_at`) rather than hard-deleting it. Archived members disappear from the active Sessions/rooms lists (and room-member sessions from the session list), keep their timeline/member history, are shown as read-only historical nodes in the Project, block mutating endpoints (`prompt`, config, approvals, elicitations, promote, room messages/members, attach) with `409 Conflict` ("archived"), and have their active PR watchers paused (`watch_paused = 1`) with pending items cleared. Sessions/rooms outside a Project keep hard delete. `prune_orphan_sessions` never removes sessions with `project_id`, `archived_at`, or membership in a Project room.
- **Associating PRs:** `session_prs` is the M:N source of truth between sessions and PRs (backfilled from `prs.session_id` during Migration 21), while `prs.session_id` remains the single active watcher owner per PR to avoid duplicate deliveries. A Project's PRs are the union of `session_prs` for all of its sessions and room members (archived ones included), across all lifecycles (`open`, `merged`, `closed`) and paused states.
- **Repositories:** discovered automatically in `ProjectDetail` and `ProjectSummary` from every session and room in the Project (active and archived; `cwd` and `worktree_path` resolved to a git remote, falling back to a local path) plus each PR's `host/owner/repo`. They are deduplicated under a canonical `host/owner/repo` key. Worktrees are details on session nodes rather than separate nodes; there is no worktree-report command.
- **Attention panel:** `attention_count` on summaries and `attention` items on detail aggregate pending approvals and agent questions (elicitations) from active sessions/rooms in the Project, plus unresolved human PR comments (`open` and `drafted`, since drafts still need the user to post them) on the Project's `open` PRs. Archived sessions/rooms and merged/closed PRs are excluded. Completed/canceled Projects still show attention items while their active sessions need the user.

### API and CLI

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/api/projects` | List `ProjectSummary` (optional `?status=open\|completed\|canceled`) |
| `POST` | `/api/projects` | Create a project (`title`, `description`, optional `from_session_id` / `from_room_id`) |
| `GET` | `/api/projects/{id}` | Full `ProjectDetail`: summary, sessions/rooms (with archived flags, worktrees and repo keys), PRs with lifecycle/pause and session links, repos, attention items |
| `PATCH` | `/api/projects/{id}` | Update `title`, `description` or `status` |
| `POST` | `/api/projects/{id}/attach` | Attach an existing session or room (`session_id` or `room_id`, optional `reopen_project`) |
| `GET` | `/api/projects/{id}/detach-preview` | Preview `can_detach`, `reason` and PRs that will lose their Project link |
| `POST` | `/api/projects/{id}/detach` | Detach an `attached` session or room |

`leash project` mirrors these (`list`, `create`, `show`, `update`, `attach`, `detach`). `leash project show` without an id resolves the current session from `$LEASH_SESSION_ID`, `$CLAUDE_CODE_SESSION_ID` or `$CODEX_THREAD_ID` and prints its Project, or a clear error when the session is not in one. `leash project detach` always calls the preview first; when `affected_prs` is non-empty it prints them and refuses to proceed without `--yes`, and `attach` reports `project_not_open` with a reminder to pass `--reopen`. Other Project changes arrive over `/ws` as `projects_changed`, which means "refetch".

### Interactive graph in the apps

The Projects view is lazy-loaded (`packages/ui-kit/src/features/projects/`). The list filters by `open` / `completed` / `canceled`, shows an attention-count badge and session, PR and repo counts, and placeholder rows (`ListSkeleton`) until state has loaded.

- **Breadcrumb and detail header:** on wide screens the top-bar breadcrumb shows `Projects > [kanban icon] [project title] [status pill] [⋯]`; on narrow screens the same row sits in the project detail header beside the back button. The title truncates at 250 characters (full title on hover); double-clicking it or choosing **Edit title** in the `…` menu turns it into a focused, selected inline input (`Enter` or blur saves with `PATCH /api/projects/{id}`, `Escape` cancels). The status pill beside the title opens a dropdown to change `open`/`completed`/`canceled`; the `…` menu also offers **Edit title**, **Edit description** and the three statuses. The description is read-only text in the detail header: double-clicking it or choosing **Edit description** swaps it for a textarea with explicit **Save**/**Cancel** buttons (`Cmd/Ctrl+Enter` saves, `Escape` cancels). Blurring without saving shows the previously saved description again but keeps the draft in the client; re-entering edit restores that draft and **Cancel** discards it. Descriptions longer than 250 characters truncate with **Show more** / **Show less**. On wide screens the project reload button lives at the right of the global topbar; on narrow screens it stays in the detail header. Below are the summary cards: counts for Sessions (including rooms), PRs by lifecycle and Repos, **New Session**, **New Room** and **Attach existing**. Creating a session or room from the Project keeps you on the Project and opens the new member in the right rail (drawer or full-screen overlay on narrower screens) instead of navigating away.
- **Attention panel:** clickable cards for pending approvals, agent questions and human PR comments (`open`/`drafted`) in the Project, refreshed on `approval_*`, `elicitation_*`, `prs_changed`, `projects_changed` and `session_updated` events. Clicking a session or room attention item opens that session or room in-page in the Project right rail; PR comment items open the PR view.
- **Interactive graph:** a lightweight hierarchical SVG graph arranged in columns `Sessions & Rooms`, `Repos` and `PRs`; nodes are `Session` (agent icon; rooms marked as multi-agent), `PR` (`open`/`merged`/`closed` plus a `Paused` badge) and `Repo`; edges are `Session/Room → PR`, `Session/Room → Repo` and `PR → Repo`. Archived sessions and rooms are grouped into a stack pinned to the bottom of the `Sessions & Rooms` column; their edges stay visible from the stack while collapsed, clicking the stack expands or collapses the muted historical nodes, and clicking an archived session or room opens its read-only chat. It supports pan/zoom by mouse and touch, layering, and collapse/grouping for large Projects. Clicking a `Session` or `Room` node opens the live session or room chat directly in-page inside a resizable right-hand column on wide screens (with its own wider persisted width, header controls for context/actions, jumping to Sessions, detaching attached members, and closing), easing open and closed with the same width and content slide/fade animation as the left rail, falling back to a side drawer when the detail pane is narrow and a full-screen overlay on phones; archived sessions and rooms open in read-only chat mode showing their preserved history without adding them to the active Sessions/Rooms lists. Clicking a `PR` or `Repo` node opens the contextual node details panel (inline resizable column on wide screens, side drawer when narrow, bottom sheet on phones; drag the left edge to resize, double-click or press `0`/`Backspace` to reset, width persisted in `localStorage`). A keyboard-navigable icon-only **Graph / Grouped list** toggle (graph and list icons with tooltips) offers the same information on phones and to keyboard users. In the Grouped list view, archived sessions and rooms are likewise folded into an expandable **Archived** stack at the bottom; expanding lists their read-only rows and clicking one opens its archived chat. The graph's floating toolbar uses uniform icon-only buttons with tooltips: zoom in, zoom out, fit to view (`frame-corners`) and full screen (`corners-out` / `corners-in`). Full screen expands the graph to fill the Project details pane while leaving an open inline session/room panel visible beside it; the toggle or `Escape` exits. Right-clicking a Session or Room node opens a context menu with **Edit name** (a rename dialog) and **Archive** (archives it via the existing Project archive path, keeping its read-only history in the graph); archived nodes do not show the menu. Archiving a session/room that is open in the Project panel switches its chat to the read-only archived state immediately, hiding the composer.
- **Integrations:** Session and Room menus (and the mobile swipe-left actions) offer **Create Project from here** and **Associate to Project**; detaching opens a confirmation listing the PRs from the preview, and creating/attaching into a `completed`/`canceled` Project asks before reopening it. Deep links `#/projects`, `#/projects/{id}` and `leash://projects/{id}` open the view or project.

## Routines

Routines automate recurring work and react to stimuli (`crates/core/src/routines.rs`, `crates/core/src/bun_runtime.rs`, `crates/daemon/src/scripting.rs`). They are on by default (`routines.enabled`). For a complete guide with examples (including `jira-tickets` and an on-call `incident.io` setup), see [docs/routines.md](routines.md).

- **Two routine formats** under `$LEASH_HOME/routines/<id>/` (lower kebab-case id; hidden folders ignored; rescanned on every tick and list):
  - **Markdown (`ROUTINE.md`)**: YAML frontmatter (`name`, `schedule` cron, optional `description`, `model`, `effort`, `cwd`, `enabled`) plus prompt body.
  - **Scripted (`routine.toml` + `routine.ts` or `routine.js`)**: a full Bun TypeScript/JavaScript app (`routines.bunCommand`, default `bun`) with optional `package.json`, npm/Git dependencies, and local modules. Supports `schedule` (5-field cron), `interval_sec` (polling, minimum 10 s), `timeout_sec` (default 60 s), internal Leash events (`pr.watched`, `pr.merged`, `pr.closed`, `session.finished`), and custom routine-to-routine events declared in the `[emits]` table (`leash.emit(name, payload)`).
- **Persistent state & tracked items**: scripted routines get per-routine KV storage (`ctx.kv.*`) and tracked items (`ctx.items.*` — shown in the routine's detail view with status, session/PR chips and Dismiss), plus captured `console.*` logs in `routine_runs`.
- **Schedules & catch-up**: cron routines follow standard 5-field local-time cron (plus `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly`) with same-day catch-up; `interval_sec` routines run whenever at least `interval_sec` has elapsed since the last attempt. Overlapping runs of the same routine are skipped.
- **Validation, dependencies & CLI**: `leash routines check` validates manifests and loads scripted routines through Bun, exiting 1 if any are invalid. `leash routines install [<id>]` installs npm dependencies (`bun install`) for routines with `package.json`. Missing `node_modules` are also installed automatically before running or checking.

## Agent sessions (ACP)

Every agent session runs through the Agent Client Protocol: Leash starts an ACP adapter process, speaks JSON-RPC to it over stdio, and turns its updates into a timeline that the apps render (`crates/daemon/src/acp.rs`).

### Supported agents

| Agent | `agent` value | ACP command, when `agents.<agent>.acpCommand` isn't set |
| --- | --- | --- |
| Claude Code | `claude` | `claude-agent-acp` when it is on the daemon's `PATH`, else `npx -y @agentclientprotocol/claude-agent-acp` |
| Codex | `codex` | `codex-acp` when it is on `PATH`, else `npx -y @agentclientprotocol/codex-acp` |
| Antigravity | `agy` | `agy acp` |
| OpenCode | `opencode` | `opencode acp` |

- `agents.<agent>.acpCommand` (an argument list, e.g. `["/opt/bin/claude-agent-acp", "--debug"]`) replaces the default. The adapter command is resolved when a session's worker starts.
- **One process per adapter:** sessions with the same agent and command share one adapter process, multiplexed by ACP session id. This keeps rooms with several bots of the same agent cheap. If the process exits, its sessions go back to idle and the next prompt starts a new one.
- Leash reads the adapter's capabilities on `initialize`: whether it accepts images in prompts, whether it supports `session/load`, and whether it can list sessions (`session/list`, used for OpenCode titles).
- **Slash commands:** agents advertise their own commands through ACP `available_commands_update`; skills are ordinary commands in ACP, so they arrive the same way. Leash marks known skills from provider markers and the global skill directories (`~/.claude/skills`, `~/.agents/skills`, `~/.codex/skills`, `~/.gemini/config/skills`, `~/.config/opencode/skills`), and keeps the latest list per session (`available_commands`, persisted in `sessions.available_commands_json`), so it survives restarts, and lists it in the composer's `/` menu. Commands that arrive before `session/new` returns are buffered until the session is routed. `POST /api/sessions/{id}/commands/refresh` starts a restored session's worker when it has no persisted list; the composer calls it the first time you type `/`. OpenCode's adapter does not advertise its global skills yet, so OpenCode sessions also read the global skill sources OpenCode uses, respect its hidden-skill flags, and append them after the agent's own commands. Duplicate names are dropped, so a future OpenCode version that lists skills itself won't double them. ACP runs commands only at the start of a prompt; skills can be mentioned inline, any number of times.

### Starting and resuming

- **Creating a session** (`POST /api/sessions`, or a PR, ticket or routine) stores it in SQLite and starts its worker. The worker asks the adapter for `session/new` in the session's directory and stores the agent's own session id (`native_session_id`).
- **Resuming:** a session restored from the database (after a daemon restart, or one whose worker stopped) gets a worker again the first time something needs it, such as a prompt or a config change. When it has a native session id and the adapter supports `session/load`, Leash loads that ACP session, so the agent keeps its context. Messages the agent replays while loading are ignored, since the timeline is already in SQLite. If loading fails, Leash falls back to `session/new`.
- **Titles:** the agent names its session. Claude Code titles it from the first prompt a few seconds into the first turn, and Codex sends its thread name; each arrives as an ACP `session_info_update` (also on `session/load`), and the list and header follow it live. OpenCode's adapter sends no title notification, but lists its generated title through ACP `session/list`; Leash reads it after a turn and on `session/load`, skipping OpenCode's "New session - <time>" placeholder, and only while the session still has its default title. Until then a session is "<Agent> · <directory>". Leash's own titles stay: `repo#123` for a PR's session, `KEY: summary` for a ticket, `routine: <name>`, and `<room> (@handle)` for a room member. A rename (`PATCH /api/sessions/{id}` with `{ "title": … }`, 1–250 characters, via the wide header breadcrumb or the mobile [session info sheet](#session-info-sheet)) is yours, and the agent never replaces it. `title_source` on the session says which applies: `default`, `agent` or `explicit`. An agent that sends neither a title notification nor a `session/list` title (Antigravity, untested) keeps the default until you rename it.
- **Statuses:** `starting`, `idle`, `running`, `waiting_approval`, `error`, `exited`.
- **Timeline:** user messages (with images and text files), agent messages and thoughts (streamed as deltas), tool calls and their updates, permission requests, agent questions, errors and turn ends. It is persisted in `acp_events` and survives restarts. A tool call also keeps up to four images whose local paths appear in its input or output (for example a Playwright screenshot); each image appears as its own agent-side **Screenshot** message in the chat, outside the tool-call card, and opens in the lightbox. The daemon reads those files only from the session/worktree directory, the temp directory, the user cache or `$LEASH_HOME`, up to 8 MiB each, and checks the image signature before attaching them.

### Prompts and the queue

- `POST /api/sessions/{id}/prompt` takes text, up to 8 images (PNG, JPEG, WebP or GIF, 15 MiB each) and up to 8 text files (256 KiB each, 1 MiB total; UTF-8 source, logs, Markdown, JSON, YAML, TOML, CSV, XML and similar). Images go to ACP as image blocks; each text file is embedded as a text block with its name and type. Request body up to 25 MiB. An image prompt to an adapter that doesn't advertise image input fails with an error on the timeline.
- Every prompt goes into the session's queue. If the session is idle, the queue starts draining at once; the response says whether the prompt was `queued` behind others. Queued prompts run one after another, each as one ACP turn.
- Each queued prompt, and the `user_message` it becomes on the timeline, carries a `source`: `user` (omitted from the JSON) for prompts sent through the API, or why Leash wrote it: `pr_handoff`, `pr_fix`, `ticket`, `routine` or `room`. The queue tray tags Leash's prompts the same way the timeline does. When a session is promoted to a room, its Leash prompts are imported under the name "Leash" instead of "You".
- The queue can be inspected in the session detail, a single prompt removed (`DELETE /api/sessions/{id}/queue/{queueId}`), the whole queue cleared (`DELETE /api/sessions/{id}/queue`), or a stalled queue restarted (`POST /api/sessions/{id}/queue/drain`).
- After a turn that ends in an error, or a cancelled turn, the queue stops: the remaining prompts wait until you drain the queue or send another prompt.
- The queue lives in memory; prompts still queued when the daemon stops are lost.

### Cancel, pause and stop

- **Cancel** (`POST /api/sessions/{id}/cancel`) sends ACP `session/cancel` for the running turn. The session goes back to idle and the queue stops.
- **Pause** only holds back PR deliveries (see [Queueing and delivery](#queueing-and-delivery)).
- **Stop** (`DELETE /api/sessions/{id}`) cancels the running turn, ends the worker, and deletes the session, its timeline and its approvals from the database. It doesn't remove an [isolated worktree](#worktree-isolation).

### Permission modes and approvals

Leash uses each agent's own permission modes and never answers a permission request itself. An agent that has modes advertises them as its ACP `mode` option (Claude Code: `default`, `acceptEdits`, `plan`, `auto`, `bypassPermissions`), and the mode decides when it asks; your own agent settings (for Claude Code, `~/.claude/settings.json` and the project's settings, with their allow and deny rules, hooks and sandbox) still apply.

- A session starts in the `mode` it was created with (`POST /api/sessions`, the watch request, a bot, or `newWatch.agentMode`, `jira.agentMode`, `routines.agentMode`), applied after `session/new` like model and effort; without one it starts in the agent's default.
- The mode changes like any config option (`POST /api/sessions/{id}/config`); an agent that switches mode by itself (leaving plan mode, say) updates the session too.
- An agent without modes asks for every tool it needs.
- Sessions and bots saved with Leash's former modes keep their meaning: `auto_edit` became `acceptEdits` and `auto_all` became `auto` (migration 16); `ask` became the agent's default. Bot files may still say `permission_mode: auto_edit` or `auto_all`; `mode:` takes the agent's value directly.

Every request the agent sends:
- is added to the timeline and to the pending approvals (`GET /api/approvals` lists them across all sessions), and the session's status becomes `waiting_approval`;
- sends an `approvalNeeded` notification and a Web Push;
- waits until you pick one of the agent's options (`POST /api/sessions/{id}/approvals/{requestId}` with `option_id`) or dismiss it (no option, which cancels the request).

Pending approvals are held by the running worker; a daemon restart cancels them.

### Questions (ACP form elicitation)

Agents can ask structured questions, not just permissions. Leash advertises ACP form elicitation and renders the question's JSON Schema as fields.

| Agent | What asks | Notes |
| --- | --- | --- |
| OpenCode | its `question` tool | MCP servers' form elicitations and the web-search provider prompt use the same form path. |
| Claude Code | the `AskUserQuestion` tool | `claude-agent-acp` enables the tool only for clients with form elicitation, which Leash advertises. Option previews aren't shown. |
| Codex | `request_user_input`, and its async questions | Codex asks only in its Plan collaboration mode. Every question is required. Async questions let Codex keep working; `codex-acp` sends the answer as a new message. |
| Antigravity | its `ask_question` tool | Questions arrive as a `q<n>` field with options plus an optional `q<n>_other` free-text answer. |

- The request is added to the timeline and to the pending questions (`GET /api/elicitations` lists them across all sessions), and the session summary counts it in `pending_elicitations`.
- The chat replaces the composer with the question wizard, so no prompt can be sent while an agent waits for an answer; the Approvals view lists the same questions with permission requests.
- One question is shown at a time. Previous/Next move between them (skipping is allowed unless the question is required), Submit appears on the last step, and Dismiss is always available. Choices are radio buttons for single selection and checkboxes for multi-select; an optional Other textarea accepts a multi-line free-text answer and takes focus when Other is selected. The wizard pairs each question with its free-text field: `<name>_custom` (OpenCode, Claude), `<name>_other` (Antigravity), or Codex's `<id>_note`, whose "None of the above" option becomes Other.
- Answers Codex marks secret use a password field and are stored as `••••••` on the timeline; only the agent gets the real answer.
- A question with a deadline (Codex's `autoResolutionMs`) shows an "Expires in m:ss" countdown. When the deadline passes, or the agent withdraws the question (`$/cancel_request`), it leaves the wizard and is marked `cancel` on the timeline.
- Answering posts `POST /api/sessions/{id}/elicitations/{requestId}` with `{"action":"accept","content":{…}}`; Dismiss posts `cancel`.
- Fields may be strings, numbers, integers, booleans, string enums, or multi-select string arrays, all flat properties of an object schema.
- Questions are held by the running worker and are marked `cancel` in the timeline when the turn is cancelled or the daemon restarts. Only form-mode elicitation is advertised; URL-mode requests are declined.
- Sends an `elicitationNeeded` notification and a Web Push.
- The timeline keeps the questions and the accepted answers, so tapping the question row reopens the Q&A after the wizard is gone. On wide screens the row expands in place inside the same question card, like a tool call, and a second tap collapses it; on narrow screens it opens a sheet.

PR, ticket and routine sessions start in `ask` mode, so an agent working in the background waits for you at its first tool request. Change the session's mode if you want it to run unattended.

### Todos (agent task lists)

OpenCode and Antigravity can keep an agent-owned task list. The daemon recognizes their todo tool calls, normalizes them, and sends the list to the apps; the UI never reads the chat timeline to reconstruct it.

| Agent | Tool | Shape |
| --- | --- | --- |
| OpenCode | `todowrite` | `{ todos: [{ content, status }] }` with `pending`, `in_progress`, `completed`, `cancelled`; enable it with `experimental.todo: true` in the OpenCode config |
| Antigravity | `update_steps` | `{ steps: [{ title, status }] }`, at most 12 steps; statuses `pending`, `in_progress`, `done`, `skipped`, `failed` |

Antigravity's `update_focus` tool supplies the finer-grained “Now: …” line; without it the first `in_progress` step is shown.

- The chat shows a collapsible **Tasks** strip above the composer with `completed/total`, the current item, and the full checklist.
- It stays visible while any item is pending or in progress. When the list reaches a terminal state it stays for five seconds so the completion is visible, then hides.
- Reaching a terminal state sends a `todosCompleted` notification and Web Push, opening the session. Toasts follow the usual rule: the session already open in the Sessions view does not toast, except on the Diff or Terminal segment where the strip is not visible.
- The strip is read-only. The list is normalized around the session, not the timeline; a daemon restart rebuilds it from the persisted ACP calls.
- When a prompt you sent creates a new todo list and the turn ends with items still pending or in progress, Leash queues one visible **Todo reminder** prompt. It lists the open items and asks the agent to reconcile the list and stop, without continuing the work. The reminder is skipped for cancelled or failed turns, while an approval or question is pending, when another prompt is already queued, and for room bots. It never repeats for the same list, so it cannot loop; the extra turn does not send an OS notification.
- OpenCode's tool is experimental and off by default. An OpenCode session without `experimental.todo` simply has no list.

### Model, effort and other options

Adapters advertise their settings as ACP config options (for example model, thinking level or mode). Leash stores them on the session and shows them in the apps.

- `POST /api/sessions/{id}/config` with `config_id` and `value` changes one through `session/set_config_option`; the adapter's answer updates the session. This works while a turn is running.
- **Defaults for new sessions:** each agent has `agents.<agent>.model` and `.effort` (Settings › Agents & Mux, picked from that agent's catalog). A session request that sets a model or effort wins; when it doesn't, the daemon fills the agent's configured default before starting the session. A resumed session keeps the model and effort it already had. The New Session dialog's **Last used** quick start and saved presets send their stored model, effort and permission mode explicitly, so they win over these defaults.
- **Model catalog:** forms offer each agent's models and thinking levels before a session exists. `GET /api/agents/catalog` returns, per agent, the models, each model's thinking levels (`efforts_by_model`), the defaults, and where the list came from (`source`):
  - `probe`: the daemon asked the agent. It opens a throwaway ACP session in `$TMPDIR/leash-agent-probe` on the agent's shared process, reads the options, and switches through each model to read its levels. The result is stored (`agent_catalogs` table) and refreshed once it is a day old: at daemon start and whenever an app asks for the list (on open). A failed probe keeps the stored list and is retried after an hour; a whole probe gives up after 90 seconds. ACP can't close a session, so the throwaway one stays in the adapter until it exits (Claude Code keeps it in its history for that folder). With `--no-pollers` nothing is probed.
  - `session`: until a probe succeeds, the options of the agent's latest session that reported any.
  - `none`: nothing known yet; the pickers offer only the agent's default.
  An `agent_catalogs_changed` event follows each probe, and the apps refetch the list.
- A session created with a `model` or `effort` has it applied after `session/new` or `session/load`: Leash looks for the option in the `model` or `thought_level` category (or with that id) and picks the choice whose value or name matches, ignoring case. A value that matches no choice is ignored.
- The session's `model` and `effort` show the selected choice's name.

### Token usage and cost

Leash keeps per-session usage from what the adapter reports: context used and context size, token counts per turn (total, input, output, thought, cached read, cached write, summed across turns), and the cost the adapter reports with its currency. It is stored on the session and survives restarts. The evaluator's cost is tracked separately (see [Evaluation](#evaluation)).

## Multi-agent rooms and bots

A room is a group chat in one directory where you talk to several agents, each in its own ACP session, and the agents can hand work to each other by @mention (`crates/daemon/src/rooms.rs`, `crates/core/src/bots.rs`).

### Bots

A bot is a reusable persona: handle (slug), display name, avatar, colour, agent, model, effort, permission mode, role and Markdown instructions.

- **Handles** are lowercase, start with a letter, use letters, digits, `-` and `_`, are at most 24 characters, and must be unique. Spaces become `-`. `all`, `everyone`, `here`, `human`, `user` and `system` are reserved.
- Bots are created and edited over the API (`/api/bots`) or from Markdown files:
  - `$LEASH_HOME/bots/<slug>.md` for global bots;
  - `<repo>/.leash/bots/<slug>.md` for a repository's bots.
- **Bot files:** optional YAML frontmatter with `slug`, `name`, `avatar`, `color`, `agent`, `model`, `effort`, `mode` (the agent's permission mode; the former `permission_mode: auto_edit`/`auto_all` still map to `acceptEdits`/`auto`), `role` and `can_edit`, then the instructions. The slug defaults to the file name, the name to the title-cased slug, the agent to `agy`, the mode to the agent's default.

  ```md
  ---
  name: System Architect
  avatar: "🏗️"
  agent: claude
  role: Designs clean APIs and reviews tradeoffs
  ---
  Focus on boundaries and simplicity.
  ```
- **Syncing files:** the daemon imports the global bot files when it starts. `POST /api/bots/sync-files` imports again, also reading `<cwd>/.leash/bots/` when a `cwd` is given. New slugs are imported; existing ones are skipped unless `overwrite_existing` is set. Invalid files are skipped and logged.

### Rooms and members

- A room has a title (default `Room · <directory name>`), a directory, members, and a hop limit (`max_bot_hops`, default 6, 1 to 50).
- Adding a bot makes it a member with its own handle (the bot's slug, or `slug-2`, `slug-3` … when it's taken in that room) and its own session in the room's directory, with the bot's agent, model, effort and permission mode. The session isn't started until the bot is first mentioned.
- Removing a member stops and deletes its session; deleting a room outside a Project stops and deletes it and all of them. Deleting a room that belongs to a [Project](#projects-local-first) archives the room and its bot sessions instead, keeping their history and pausing their PR watchers. Member sessions are hidden from the session list unless `include_room_members=true` is passed.
- A paused room keeps messages but wakes no bot until it is unpaused.

### Mentions and routing

- `@handle` in a message wakes that member (invisible zero-width characters such as `U+200B` after `@` or inside a handle are ignored so models that emit them still trigger handoffs). Mentions inside code blocks or backticks, in email addresses, and of unknown handles are ignored. `@all` or `@everyone` from you wakes every member.
- **Untagged messages:** in a room with one bot, they go to that bot. With two or more bots, they are posted as a passive note and wake nobody; the bots see them in their catch-up later.
- The apps can also target members directly (reply to a bot's message).
- **One bot at a time.** Woken bots queue and take their turns in order; a bot's turn starts when the previous one finishes.

### What a bot receives

Each turn's prompt has up to three parts:
- `<room_context>` on the bot's first turn: the room, the directory, its handle, role and instructions, the roster, and the rules (only @mention a bot to hand it the next turn, wrap passive mentions in backticks, tag `@human` to hand back to you, never tag yourself);
- `<room_catchup>`: the messages it missed since its last turn. Beyond 16,000 characters, all but the last 10 are shortened to one line of 180 characters;
- `<room_message>`: the message that woke it, with the message it replies to.

The bot's streamed reply is posted to the room when its turn ends. A turn that ends without text but with an error posts a system message with the error.

### Hand-offs and the hop limit

- When a bot's reply mentions other members, they are queued next. `@all` from a bot is ignored, so bots can't broadcast.
- Each bot-to-bot hand-off counts as a hop. Your messages start at zero. When a hand-off would exceed `max_bot_hops`, Leash pauses it, posts a system message, and sends a `room_handoff_paused` notification. `POST /api/rooms/{id}/continue` resumes the paused hand-off with the count reset; a new message from you also clears the pause.
- A reply that mentions `@human` sends a `room_human_mention` notification.
- `POST /api/rooms/{id}/stop` cancels the running turn, clears the queue and every member's prompt queue, and drops a paused hand-off.
- The turn queue and a paused hand-off live in memory and are lost when the daemon stops; messages and each member's read position are in SQLite.

### Promoting a session to a room

`POST /api/sessions/{id}/promote-room` turns a standalone session into a room. Its user and agent messages are imported as room history, and the session joins as the first member, already caught up, under a bot for its agent (created if needed, handle = the agent name, or `existing_bot_handle`). Other bots can be added in the same request. Promoting a session that is already a room member returns that room. If the session belonged to a Project, the room takes over its Project membership and origin without double-counting it.

## Artifacts

Agents publish deliverables — HTML reports, Markdown documents, images, videos and arbitrary files — directly to the daemon (`crates/core/src/artifacts/`, `crates/daemon/src/artifacts.rs`). Files live under `$LEASH_HOME/artifacts/`, survive session/room deletion, and are viewable from the desktop app, the PWA (including over Tailscale) and remote hosts. `publicUrl` and the `artifacts.*` size limits are configurable in Settings and in the [Configuration](#configuration) table.

### Formats

| `kind` | Extensions / MIME | How it is served | Security |
| --- | --- | --- | --- |
| `html` | `.html` (`text/html; charset=utf-8`) | Self-contained HTML5 as-is | CSP `sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox` (**no** `allow-same-origin` → opaque `null` origin), `base-uri 'none'` |
| `markdown` | `.md` (`text/html; charset=utf-8`) | GFM rendered server-side (`pulldown-cmark`, mobile-first light/dark template, raw HTML escaped) | CSP `sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: https:`, no scripts, `base-uri 'none'` |
| `image` | `.png`, `.jpg`, `.webp`, `.gif` (validated by magic bytes) | Inline with the sniffed MIME type; viewer supports zoom and download | `default-src 'none'; img-src 'self'; sandbox`. **SVG is never served inline** — it is forced to `file` / attachment to avoid script execution on the daemon origin |
| `video` | `.mp4`, `.webm` (validated by magic bytes; H.264/AAC recommended) | Streaming with `HEAD`, `Accept-Ranges: bytes`, `206 Partial Content` and `416 Range Not Satisfiable`; player uses `playsinline` for iOS | `default-src 'none'; media-src 'self'; sandbox` |
| `file` | Any binary (`.pdf`, `.zip`, `.csv`, `.svg`, …) | `Content-Type: application/octet-stream` + `Content-Disposition: attachment` | Download-only; filename sanitized with an ASCII `filename="…"` fallback and RFC 5987 `filename*=UTF-8''…` |

When the caller omits `kind`, the daemon infers it from the filename extension or, for content with no extension, magic bytes/content sniffing; `.svg` always resolves to `file`. Images and videos are only accepted if their leading bytes match one of the supported formats. HTML and Markdown must be valid, non-blank UTF-8. Titles come from `--title`, else a Markdown `# heading` / HTML `<title>`, else the original filename stem, else `Untitled artifact`. Out of scope for v1: an inline PDF viewer, M:N project links, automatic expiry/TTL (artifacts are retained until explicitly deleted).

### Security model

- **Capability URLs.** Each artifact gets a random 128-bit id (32 lowercase hex characters) that doubles as an unguessable bearer capability. Direct document routes are `GET|HEAD /artifacts/{id}` (full-screen view, media streaming, or download for `file`), `GET /artifacts/{id}/embed` (HTML/Markdown for `<iframe>` previews in the apps) and `GET /artifacts/{id}/download` (forced attachment). These routes take no daemon token, have no `?token=` support and there is no `requireAuth` flag; reachability is limited to loopback and whatever private network fronts the daemon (the tailnet). Deleting an artifact removes its file and row, revoking the URL. Management routes under `/api/artifacts*` still require normal daemon auth.
- **Isolation headers.** Every `/artifacts/{id}*` response sends `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. The direct route always adds `X-Frame-Options: DENY` and `frame-ancestors 'none'`. The embed route uses the same per-kind `sandbox` CSP but sets `frame-ancestors *` and omits `X-Frame-Options`, so the PWA, Desktop webview and remote-host UIs can frame it without inheriting the parent document's CSP. Every sandbox omits `allow-same-origin`, giving the document an opaque `null` origin: scripts and charts work, but cannot call `/api/*`, read cookies/storage or reach the embedding app.
- **Storage safety.** Files live in `$LEASH_HOME/artifacts/` (`0750` directory, `0640` files) with server-only names `<id>.<ext>`; caller metadata never influences the path. Uploads stream into `.tmp-<rand>` while bytes are counted against the `kind` size limit and hashed with SHA-256, then undergo UTF-8/magic-byte validation and an atomic `rename`. A database failure removes the stored file. Reads validate the 32-hex id, require a matching `<id>.<allowed-ext>` filename, reject symlinks and non-regular files, and never read outside the artifacts directory.

### Relationship with Sessions, Rooms and Projects

- **Links and survival.** An artifact records `agent`, optional `session_id`, `room_id` and `project_id`, plus `session_title` and `room_title` snapshots. Foreign keys use `ON DELETE SET NULL` (never `CASCADE`): artifacts survive session/room deletion or pruning and archiving, keeping their title snapshots and agent. Publishing from a live session of a `completed` or `canceled` Project is allowed; the reopen guard still applies to creating/attaching sessions/rooms or passing an explicit `--project`.
- **Context resolution.** `leash artifact publish` accepts `--session`, `--room`, `--project` and `--agent`; when omitted it checks `$LEASH_SESSION_ID`, `$CLAUDE_CODE_SESSION_ID` and `$CODEX_THREAD_ID`, and the daemon resolves the session via `resolve_session_by_native` (exact session id or `(agent, native_session_id)`). Shared ACP adapters have no per-session environment variables, so PR intro/fix and markdown-routine prompts always include a `Leash Session ID: <id>` line — from the `{{sessionId}}` placeholder in the default templates, or appended by the daemon when a custom template lacks it (room prompts already carry `Room ID:` and `Leash Session ID:` in `<room_context>`). A session that is a room member automatically fills `room_id` and `room_title`. If nothing resolves, the CLI never guesses from `cwd`: it publishes unlinked and prints a clear warning. Passing `--session` or `--room` with an ID the daemon cannot resolve also prints a warning on stderr after publishing when the artifact stayed unlinked, while stdout still prints only the URL.
- **Projects use a dynamic union.** A Project aggregates artifacts where `artifacts.project_id = P`, **or** `session_id` belongs to a session of the Project (direct sessions and room member sessions, active or archived), **or** `room_id` belongs to a room of the Project (active or archived). Attaching a session or room to a Project later automatically brings its artifacts into view; detaching removes them from Project view without drift. `GET /api/projects/{id}/detach-preview` reports `affected_artifacts` alongside `affected_prs`, and `leash project detach` lists them before confirmation (`--yes`).
- **Protocol.** `SessionDetail.artifacts`, `RoomDetail.artifacts`, `ProjectDetail.artifacts` and `ProjectSummary.artifact_count` carry summaries; `ProjectDetachPreview.affected_artifacts` is additive. Publishing or deleting emits `artifacts_changed` (plus `projects_changed` when a Project is affected) so clients refetch.

### In the apps and CLI

- **Artifacts view.** A lazy `Artifacts` view (`#/artifacts`, `#/artifacts/{id}`, `leash://artifacts/{id}`) lists artifacts with `ListSkeleton` placeholders until loaded, text search, kind filters (`All`, `HTML`, `Markdown`, `Image`, `Video`, `File`), context filters (Project/Room/Session) and total disk usage. The viewer is a split pane on wide screens and stacked on narrow ones, building preview URLs from the active connection's `baseUrl` (plus `platform.basePath` for a subpath PWA) — never from `publicUrl`. HTML/Markdown render in `<iframe sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox" src="{activeBase}/artifacts/{id}/embed">`; images preview via `{activeBase}/artifacts/{id}` with zoom/download; videos use `<video controls playsinline preload="metadata" src="{activeBase}/artifacts/{id}">`; files show metadata and a **Download** button to `{activeBase}/artifacts/{id}/download`. Actions: **Open in full screen**, **Copy link**, **Download**, **Delete** (with confirmation), plus chips jumping to the linked Session, Room or Project. The command palette also offers Artifacts and recent artifacts.
- **No inline chat card.** Session and Room artifacts appear in the **Actions right rail** (`ChatActionsPanel` — `SessionActionsContent` for sessions, `RoomActionsContent` for rooms; a drawer via **Actions** on narrow screens), fed by `SessionDetail.artifacts` / `RoomDetail.artifacts`, and open the viewer when clicked.
- **Projects.** Project summary stats gain an **Artifacts** `StatCard` next to Sessions, PRs and Repos (from `ProjectSummary.artifact_count`), and the Project detail shows a dedicated artifacts section listing `ProjectDetail.artifacts` outside the SVG graph so it doesn't clutter the graph.

## Worktree isolation

A new session can get its own git worktree (`isolate_worktree` on `POST /api/sessions`), so parallel agents don't edit the same checkout (`crates/core/src/worktrees.rs`).

- The directory must be inside a git repository. Leash creates a worktree under `$LEASH_HOME/worktrees/<repo>-<branch slug>-<8 hex>` on a new branch, `leash/<8 hex>` by default or `worktree_branch` if given. An existing branch of that name is checked out instead of created.
- The session runs in the worktree, and stores its path and branch.
- **Ad-hoc worktree detection:** for sessions without a pre-created worktree, Leash snapshots `git worktree list --porcelain` before and after each turn; if the agent creates a new worktree during the turn (ignoring worktrees already claimed by other sessions and disambiguating concurrent worktrees via turn tool output), Leash records its path and branch on the session so the delete confirmation offers the opt-in worktree removal checkbox and **Cleanup worktree** works for it too.
- `POST /api/sessions/{id}/cleanup-worktree` removes it with `git worktree remove --force` (uncommitted changes are lost) and `git worktree prune`. The branch is kept.

**Repos view** (`GET /api/repos`, `leash repos`): every git repo found two levels deep under `newWatch.repoRoots`, with all of its worktrees (from `git worktree list --porcelain`) and the watched PRs and tickets that belong to each one. A PR goes under the worktree containing its session's directory (the deepest one when worktrees are nested); a ticket under the worktree of the PR it handed off, every worktree whose branch or directory name contains the ticket key as a whole token, or else the worktree containing its session's directory.

## Git diff

The daemon serves structured git diffs for a session's directory or any directory (`crates/core/src/diff.rs`).

- **Scopes:** `working` (unstaged changes plus untracked files), `staged`, and `branch` (`<base>...HEAD`). The base is `base` if given, else the first of `origin/main`, `main`, `origin/master`, `master` that exists.
- **Summary:** branch, base, and per file its path (and old path for renames), status, staged/unstaged flags, additions, deletions and whether it is binary.
- **File detail:** unified diff with three lines of context, parsed into hunks with old and new line numbers. Untracked files are shown as all-added. Binary files have no hunks. Output stops at 4,000 lines and says so.
- **Staging:** `POST /api/git/stage` (`git add`) and `POST /api/git/unstage` (`git restore --staged`, falling back to `git rm --cached`) for one file.
- `leash diff [<dir>] [--scope …]` prints the summary.

## Embedded terminals

The daemon hosts terminals itself (`crates/daemon/src/pty.rs`): a PTY per terminal, with a headless [libghostty-vt](https://ghostty.org) emulator keeping the screen and scrollback (up to 10 MiB) in memory even when nothing is attached.

- `POST /api/terminals` starts one in a directory, running `$SHELL` (default `/bin/bash`) or a given command, at the given size (at least 20×5). It sets `TERM=xterm-256color`, `COLORTERM=truecolor`, `LEASH_TERMINAL_ID`, and `LEASH_SESSION_ID` when the terminal belongs to a session.
- `GET /ws/terminals/{id}` attaches: it first sends a snapshot of the current screen, then output, title changes and the exit code as they happen. The client sends input (base64 text frames, or binary frames) and resizes.
- A snapshot is also available over HTTP, and terminals can be resized, listed and killed.
- Creating a session with `runtime_kind: pty_tui` starts the agent's own TUI (`claude`, `codex`, `agy` or `opencode`) in a 120×34 terminal instead of an ACP session.
- Terminals live in the daemon's memory and end when it stops.

## Multiplexer power-ups

Leash can show sessions of a terminal multiplexer you already use, and open them inside an embedded terminal (`crates/daemon/src/mux.rs`, `leash mux`).

| Name | Detects | Attach command |
| --- | --- | --- |
| `rex` | `rex ls --json` | `rex attach <target>`, or `rex` |
| `herdr` | `herdr workspace list` | none: Herdr uses its own app |
| `hc` | `hc ls --json` | `hc attach <address>`, or `hc run` |
| `tmux` | `tmux list-sessions` | `tmux attach -t <target>`, or `tmux new-session -A -s leash` |

`POST /api/multiplexers/{name}/attach` runs the attach command in a new 120×34 embedded terminal (titled `mux:<name>` or `mux:<name> · <target>`), in the given directory or your home directory.

## Remote hosts

The apps and the CLI can work with other Leash daemons (`crates/daemon/src/remotes.rs`, config `remotes`).

- **Transports:** `http` connects to `url` directly (for example a Tailscale Serve URL). `ssh_tunnel` runs `ssh -N -L 127.0.0.1:<free port>:127.0.0.1:<remotePort> <sshTarget>` with `BatchMode=yes` and keep-alives, and uses `http://127.0.0.1:<free port>`. `remotePort` defaults to 47821.
- **Token:** the value of the environment variable named in `tokenEnv` when it is set, else `token`.
- **Status:** each host is probed with `GET /api/status` (3-second timeout) for its version and session, terminal and PR counts.
- **Connect / disconnect:** connecting an SSH host opens its tunnel (waiting up to 3 seconds for it) and reuses one that is still alive. Tunnels close on disconnect and when the daemon stops. Adding or replacing a host over the API connects it straight away; deleting it disconnects it first.
- **From the CLI:** `--host <url>` sends requests straight to that URL (with `--token`). `--host <id>` asks the local daemon to connect that remote host, then uses its URL and token.

Running a daemon that others reach remotely is described in [deployment.md](deployment.md).

## Sidecar plugins and Tailscale device

`leash-daemon` ships with no embedded VPN or tunnel libraries (`crates/daemon/src/plugins.rs`, `plugins/tailscale/`). Optional capabilities run as out-of-process sidecar binaries under `$LEASH_HOME/plugins/<id>/`, managed from **Settings › Daemon & Device** or `leash plugin`.

- **Installing and removing:** `leash plugin install tailscale` (`POST /api/plugins/tailscale/install`) downloads the platform archive and `.sha256` file from GitHub Releases, verifies the SHA-256 digest before writing anything, and extracts `leash-plugin-tailscale` (`0755`) plus `manifest.json` under `$LEASH_HOME/plugins/tailscale/` (`0700`). During local development, the daemon also checks `LEASH_PLUGIN_DIR`, a sibling binary, `plugins/tailscale/leash-plugin-tailscale` in the workspace, and `PATH`. `leash plugin uninstall tailscale` (`DELETE /api/plugins/tailscale`) stops the sidecar, sets `plugins.tailscale.enabled` to `false`, and deletes `$LEASH_HOME/plugins/tailscale/`.
- **Tailscale device lifecycle:** `leash tailscale up --hostname <name>` (`POST /api/tailscale/connect`) requires a user-chosen DNS label (`1..=63` ASCII letters, digits or `-`, no leading/trailing `-`); Leash never invents a default device name. The Go `tsnet` sidecar runs in userspace (`$LEASH_HOME/plugins/tailscale/state/`, no `root` or kernel `tun`), terminates Let's Encrypt TLS on port `443` (`https://<hostname>.<tailnet>.ts.net`), and emits single-line JSON status transitions (`starting`, `needs_login` with `auth_url`, `running` with `fqdn`/`url`/`owner_login`, `error`) on `stdout`, which broadcast `plugins_changed` over `/ws`. One-off `TS_AUTHKEY` / `auth_key` values are passed in memory to the child process environment and are never persisted to `config.json`. Closing the daemon's `stdin` pipe shuts the sidecar down automatically so crashes leave no orphan process.
- **Zero-token Tailscale identity auth:** before forwarding any HTTP request or WebSocket upgrade over `$LEASH_HOME/leash.sock` (`0600`), the sidecar calls Tailscale `WhoIs` on the peer connection, blocks Tailscale Funnel traffic, strips any client-supplied `X-Tailscale-*` headers, and authorizes only the node's tailnet owner login plus any logins in `plugins.tailscale.allowedUsers` (ACL-tagged nodes `tagged-devices` fail closed until `allowedUsers` lists human logins).
- **PWA auto-discovery:** when `--static-dir` / `LEASH_STATIC_DIR` is not set, `leash-daemon` automatically looks for a built `apps/pwa-ui/dist` bundle next to its binary (`pwa-ui`, Tauri `Resources/pwa-ui`, Linux `lib/Leash/pwa-ui`, workspace `apps/pwa-ui/dist`) or `$LEASH_HOME/pwa`, and reports `pwa_ready` in `DaemonStatus` and `TailscaleStatus`.

## Notifications

The daemon sends a notification event to connected apps over the WebSocket, and a native OS notification, when:

| Event | When | Opens |
| --- | --- | --- |
| `approvalNeeded` | A session needs you to answer a permission request | the session |
| `elicitationNeeded` | A session needs you to answer a question | the session |
| `turnFinished` | A session's turn ends normally (not when cancelled, not while more prompts are queued) | the session |
| `todosCompleted` | An agent's task list reaches a terminal state | the session |
| `room_human_mention` | A bot in a room mentions you (`@human` or `@user`) | the room |
| `room_handoff_paused` | A room's bot-to-bot handoff hit its turn limit | the room |

Each event carries `link`, the in-app route it opens: `session/{id}` or `room/{id}` (later events may use `prs/{id}`, `tickets/{key}` or `routines/{id}`), ids percent-encoded. The apps show it as a toast whose **Open** button goes there, except for the session or room already open in the Sessions view (see [Notifications and toasts](#notifications-and-toasts)); `todosCompleted` still toasts when that session is on the Diff or Terminal segment.

**Who sends the OS notification.** The daemon does, whether or not an app is open; the apps never send their own.

- **macOS:** the daemon sends it as the desktop app (bundle id `com.github.sougiovn.leash`), so it shows Leash's name and icon and is listed under Leash in System Settings → Notifications. Clicking it opens `leash://{link}`, which launches or focuses the app on that item. That needs the app installed and opened once, so LaunchServices knows it; `LEASH_APP_BUNDLE_ID` in the daemon's environment picks another identifier (a dev build). When the identifier isn't registered the daemon falls back to `osascript` and logs why once; it checks at its first notification, so after installing the app run `leash restart`. `osascript` notifications belong to Script Editor, don't open anything when clicked, and macOS drops them silently until Script Editor is allowed in System Settings → Notifications. `notifications.method` = `osascript` forces that path.
- **Linux:** `notify-send`, when it is on the daemon's `PATH`. Clicking does nothing.
- **Focus rule:** while a desktop app window connected to this daemon is focused, no OS notification is sent; the toast in that window is enough. The desktop app reports focus over `/ws` (`client_state`), and a closed connection counts as unfocused. The PWA never reports focus: it may be on another device (your phone), and a phone in your hand shouldn't silence the Mac.
- They are off when `notifications.enabled` is false, and an event set to `false` under `notifications.events` is skipped. Both are read for every notification, so a saved setting applies at once. A notification that can't be sent is ignored.
- `terminal-notifier` is no longer used; a config that still says `"method": "terminal-notifier"` means `auto`.

At most 8 notifications at a time wait for a click (a wait lasts until the notification is clicked or cleared from Notification Center). Beyond that they are sent without waiting: clicking one still brings up the app, as macOS does for the sender, but not the item.

## Web Push

PWA clients can subscribe to Web Push (`crates/daemon/src/push.rs`), so notifications reach a phone with the app closed.

- On first start the daemon creates a VAPID key pair in `$LEASH_HOME/vapid.json` (mode 0600). The VAPID `subject` is the project URL, since Apple rejects a `mailto:...@localhost` claim; an old `mailto:leash@localhost` is replaced on load. `GET /api/push/vapid-key` returns the public key.
- `POST /api/push/subscribe` stores a browser subscription; `POST /api/push/unsubscribe` removes it.
- Every notification event (above, and the room ones) and every approval request is pushed to all subscriptions, with a title, body, tag and a link into the app (the session, or the room). Messages expire after an hour. Subscriptions the push service reports as gone are deleted.
- `POST /api/push/test` sends a test push and reports how many were sent, failed and pruned.
- Push doesn't follow `notifications.enabled` or `notifications.events`.

## Agent diagnostics

`leash agents` and `GET /api/agents/diagnostics` check each agent (`crates/daemon/src/diagnostics.rs`):

- whether its CLI (`agents.<agent>.command`) is on the daemon's `PATH`, and its `--version` (4-second timeout);
- the ACP command Leash would run;
- for Claude and Codex, whether the adapter binary (`claude-agent-acp`, `codex-acp`) is installed;
- whether ACP is ready: the CLI for Antigravity and OpenCode; the adapter, or the CLI plus `npx`, for Claude and Codex;
- an install hint when something is missing.

`POST /api/agents/{agent}/install-adapter` installs the Claude or Codex adapter globally with `npm install -g` (or `bun install -g` when npm is missing). Antigravity and OpenCode have ACP built in. `PUT /api/agents/{agent}/config` sets an agent's `command` and `acpCommand` in `config.json`; **Settings › Agents & Mux** edits the same config, including the per-agent new-session model and effort.

## The daemon

- **Starting:** `leash start`, `leash restart` and `leash watch` start `leash-daemon` in the background when it isn't answering: the binary next to `leash`, else the one on `PATH`, detached into its own session, with `--listen 127.0.0.1:0`. The CLI waits up to about 5 seconds for it to answer. The desktop app starts it the same way.
- **Single instance:** only one daemon runs per `$LEASH_HOME`. A daemon that finds the socket answering exits with an error; a leftover socket from a crashed daemon is removed.
- **Listeners:** the Unix socket `$LEASH_HOME/leash.sock` (mode 0600) always; file permissions are its access control, so requests on it need no token. With `--listen`, also a loopback HTTP/WebSocket listener. Port 0 picks a free port, and the daemon writes the URL and token to `$LEASH_HOME/daemon-connection.json` (mode 0600), which the desktop app reads. A non-loopback `--listen` address is refused. Remote access goes through a reverse proxy; see [deployment.md](deployment.md).
- **Token:** with `--listen`, every HTTP and WebSocket request needs the token. `--token` (or `LEASH_DAEMON_TOKEN`) sets it; otherwise the daemon generates one at each start, unless `--no-auth` is passed (for a reverse proxy that authenticates on its own).
- **Logs:** to the terminal when run in one, else appended to `$LEASH_HOME/leash.log` (or `--log-file`). `RUST_LOG` overrides the default level (`leash_daemon=info,tower_http=info`).
- **Config:** an invalid `config.json` at start is reported in `status`, and the daemon runs on the defaults. See [Configuration](#configuration) for reloading.
- **Stopping:** `leash stop` (`POST /api/stop`), `SIGINT` or `SIGTERM` shut it down: SSH tunnels are closed and the socket, `leash.pid` and `daemon-connection.json` are removed.
- **Restarting:** `leash restart` asks the daemon to stop, waits up to 5 seconds for the socket to go quiet, then starts a new one. Use it after upgrading, since a daemon started from the old build keeps running until it's stopped.

`leash-daemon` options:

| Option | Default | Meaning |
| --- | --- | --- |
| `--leash-home <dir>` (`LEASH_HOME`) | `~/.config/leash` | State directory |
| `--socket <path>` | `<home>/leash.sock` | Unix socket |
| `--listen <addr>` | off | Loopback HTTP/WS address, e.g. `127.0.0.1:47821`; port 0 picks one |
| `--token <token>` (`LEASH_DAEMON_TOKEN`) | generated with `--listen` | Bearer token for HTTP/WS |
| `--no-auth` | off | Serve HTTP/WS without a token; can't be combined with `--token` |
| `--log-file <path>` | `<home>/leash.log` | Log file when stdout isn't a terminal |
| `--static-dir <dir>` (`LEASH_STATIC_DIR`) | off | Serve a built web app (e.g. `apps/pwa-ui/dist`) next to the API, with `index.html` as the fallback and `index.html`/`sw.js` sent uncached |
| `--no-pollers` | off | Don't start the PR, Jira and routine loops |
| `LEASH_APP_BUNDLE_ID` (environment only) | `com.github.sougiovn.leash` | macOS: the app identity [OS notifications](#notifications) are sent as |

## HTTP API

The CLI, the apps and remote clients all use the same HTTP API; the Unix socket and the loopback listener serve the same routes.

**Auth:** on the loopback listener, when the daemon has a token, every route except `GET /api/health` needs it, either as `Authorization: Bearer <token>` or as a `?token=<token>` query parameter (browsers can't set headers on a WebSocket handshake). A wrong or missing token gets `401 {"error":"unauthorized"}`. CORS allows any origin; the token is the protection. Errors are JSON `{"error": "…"}`.

| Group | Routes |
| --- | --- |
| Daemon | `GET /api/health`, `GET /api/status`, `GET`/`PUT /api/config`, `POST /api/reload`, `POST /api/stop`, `POST /api/hook` |
| Sessions | `GET`/`POST /api/sessions` (`?include_room_members=true`), `GET` (`?limit=&before=&after=&around=`)/`PATCH` (rename)/`DELETE /api/sessions/{id}`, `POST /api/sessions/{id}/prompt`, `DELETE /api/sessions/{id}/queue`, `POST /api/sessions/{id}/queue/drain`, `DELETE /api/sessions/{id}/queue/{queueId}`, `POST /api/sessions/{id}/cancel`, `POST /api/sessions/{id}/pause`, `POST /api/sessions/{id}/config`, `POST /api/sessions/{id}/commands/refresh`, `POST /api/sessions/{id}/cleanup-worktree`, `POST /api/sessions/{id}/promote-room` |
| Approvals | `GET /api/approvals`, `POST /api/sessions/{id}/approvals/{requestId}` |
| Questions | `GET /api/elicitations`, `POST /api/sessions/{id}/elicitations/{requestId}` |
| Bots | `GET`/`POST /api/bots`, `POST /api/bots/sync-files`, `GET`/`PATCH`/`DELETE /api/bots/{id}` |
| Rooms | `GET`/`POST /api/rooms`, `GET`/`PATCH`/`DELETE /api/rooms/{id}`, `POST /api/rooms/{id}/members`, `DELETE /api/rooms/{id}/members/{handle}`, `POST /api/rooms/{id}/messages`, `POST /api/rooms/{id}/stop`, `POST /api/rooms/{id}/continue` |
| Agents | `GET /api/agents/diagnostics`, `GET /api/agents/catalog`, `PUT /api/agents/{agent}/config`, `POST /api/agents/{agent}/install-adapter` |
| Multiplexers | `GET /api/multiplexers`, `POST /api/multiplexers/{name}/attach` |
| Remote hosts | `GET`/`POST /api/remotes`, `DELETE /api/remotes/{id}`, `POST /api/remotes/{id}/connect`, `POST /api/remotes/{id}/disconnect`, `GET /api/remotes/{id}/token` |
| Plugins & Tailscale | `GET /api/plugins`, `POST /api/plugins/{id}/install`, `DELETE /api/plugins/{id}`, `GET /api/tailscale`, `POST /api/tailscale/connect`, `POST /api/tailscale/disconnect` |
| Git | `GET /api/sessions/{id}/diff`, `GET /api/sessions/{id}/diff/file`, `GET /api/git/diff?cwd=…`, `GET /api/git/diff/file?cwd=…&path=…`, `POST /api/git/stage`, `POST /api/git/unstage` (diff routes take `scope` and `base`) |
| Terminals | `GET`/`POST /api/terminals`, `GET`/`DELETE /api/terminals/{id}`, `GET /api/terminals/{id}/snapshot`, `POST /api/terminals/{id}/resize` |
| PRs and comments | `GET /api/prs` (`?scope=active\|paused\|closed\|all`, default `active`), `DELETE /api/prs?pr=…` (pauses the watcher), `POST /api/prs/watch`, `POST /api/prs/resume`, `GET /api/prs/my`, `POST /api/prs/check` (optional `?pr=`), `POST /api/prs/refresh`, `GET /api/pr-history?pr=…`, `GET /api/pr-comments?pr=…`, `POST /api/pr-draft`, `POST /api/pr-resolve-comment?pr=…` |
| Projects | `GET`/`POST /api/projects`, `GET`/`PATCH /api/projects/{id}`, `POST /api/projects/{id}/attach`, `GET /api/projects/{id}/detach-preview` (`?session_id=` or `?room_id=`), `POST /api/projects/{id}/detach` |
| Artifacts | `POST /api/artifacts`, `GET /api/artifacts` (`?kind=&agent=&session_id=&room_id=&project_id=&q=&limit=&offset=`), `GET`/`DELETE /api/artifacts/{id}`, `GET /api/artifacts/{id}/content`; capability routes `GET\|HEAD /artifacts/{id}`, `GET /artifacts/{id}/embed`, `GET /artifacts/{id}/download` |
| Routines | `GET /api/routines`, `POST /api/routines/{id}/run`, `POST /api/routines/{id}/items/{key}/dismiss` |
| Repos | `GET /api/repos` |
| Filesystem | `GET /api/fs/dirs?path=…`, `POST /api/fs/dirs` |
| Web Push | `GET /api/push/vapid-key`, `POST /api/push/subscribe`, `POST /api/push/unsubscribe`, `POST /api/push/test` |
| WebSockets | `GET /ws` (event stream), `GET /ws/terminals/{id}` (one terminal) |

- `GET /api/sessions/{id}` returns the whole timeline by default. With `limit`, it returns a page (maximum 500 items) of the session detail; `before`/`after` take a timeline-item cursor (from `timeline_older_offset`/`timeline_newer_offset` of a previous page) and return items strictly older/newer than it, and `around` returns a window centred on a cursor (used to resume at the last read message). `limit=0` returns the detail with an empty timeline. An unknown cursor is a `400`. Cursors identify an item, not a position count, so concurrent appends never shift or duplicate a page.
- Responses are compressed with Brotli or gzip when the client sends `Accept-Encoding` and the response is compressible (JSON, text, HTML/CSS/JS, SVG, WASM). Media, artifact downloads, event streams and already-encoded responses are sent as-is.
- `PUT /api/config` validates and saves the whole config, then applies it.
- `GET /api/fs/dirs?path=…` lists a directory for the New Session folder browser: home when `path` is empty, otherwise an absolute path or `~`-relative; it returns the canonical path, its parent, home, and its immediate subdirectories with `hidden` and `git` flags (at most 1000, with `truncated`). `POST /api/fs/dirs` with `{ "path": "…" }` creates one directory under an existing parent and returns `{ ok: true, path }`. Both use the daemon's own permissions and the usual token auth.
- `POST /api/hook` with `{session_id, signal}` sets a known session's stored state (`busy`, `exit`, anything else counts as idle). Leash doesn't install agent hooks that call it; it backs `leash hook`.
- **Artifacts:** `POST /api/artifacts` uploads a raw `application/octet-stream` body in streaming mode, with metadata in the query (`title`, `kind`/`format`, `agent`, `session_id`, `room_id`, `project_id`, `filename`); the `kind`-specific byte limit is enforced during the stream and the response carries the artifact plus the absolute URL built by the daemon that received it. `GET /api/artifacts` lists newest first with `kind`, `agent`, `session_id`, `room_id`, `project_id`, `q`, `limit`, `offset` filters and `total_bytes`; `GET /api/artifacts/{id}` returns metadata plus `url`; `GET /api/artifacts/{id}/content` returns rendered HTML (for API/tests); `DELETE /api/artifacts/{id}` removes the row and file. Publishing and deleting emit `artifacts_changed` (plus `projects_changed` when a Project is affected). All `/api/artifacts*` routes require the daemon token. By contrast `GET|HEAD /artifacts/{id}`, `GET /artifacts/{id}/embed` and `GET /artifacts/{id}/download` are [capability URLs](#artifacts) with no token check — the 32-hex id is the credential.
- `GET /ws` sends a `hello` event, then every daemon event as one JSON text frame with a `type` tag: session, timeline, delta, approval, queue, terminal, room and notification events, plus `prs_changed`, `projects_changed`, `artifacts_changed`, `tickets_changed`, `routines_changed` and `bots_changed`, which mean "fetch again". A client that falls behind skips events, so it should refetch after reconnecting. [architecture.md](architecture.md) lists every event. The client may send `{"type":"client_state","focused":true|false}` to say whether its window is focused (see the [focus rule](#notifications)); anything else it sends is ignored.

## CLI reference

Global options go before the command (`leash --host dev status`):

| Option | Meaning |
| --- | --- |
| `--leash-home <dir>` (`LEASH_HOME`) | State directory, default `~/.config/leash` |
| `--host <url\|id>` (`LEASH_HOST`) | Send the command to a remote daemon: an `http(s)://` URL, or the id of a [remote host](#remote-hosts) the local daemon knows |
| `--token <token>` (`LEASH_TOKEN`) | Bearer token for `--host`; with a host id, the configured token is used when this is unset |

| Command | Description |
| --- | --- |
| `leash start` | Start the daemon in the background if it isn't running, and print its PID, runtime and counts (local only) |
| `leash stop` | Stop the daemon |
| `leash restart` | Stop the daemon and start it again (local only) |
| `leash status [--json]` | PID, home directory, runtime, sessions, terminals, PRs, routines, config error |
| `leash reload` | Re-read `config.json` |
| `leash watch <pr>... [--agent …] [--session <id>] [--cwd <dir>] [--include-existing]` | Hand off PRs (see [Handing off PRs](#handing-off-prs)); resolves the Leash session and associates its Project |
| `leash unwatch <pr>` | Pause watching a PR, keeping its history, last known status and Project links |
| `leash resume <pr> [--session <id>] [--include-existing]` | Resume a paused PR watcher after checking the PR's live GitHub state |
| `leash list [--scope active\|paused\|closed\|all] [--all] [--json]` | PRs: ID, agent, lifecycle/paused state, status, open human comments, reason (default `active`) |
| `leash project list [--status open\|completed\|canceled] [--json]` | Local projects with status, session/PR/repo counts and attention count |
| `leash project create <title> [--description <text>] [--from-session <id> \| --from-room <id>]` | Create a project, optionally attached from an existing session or room |
| `leash project show [<id>] [--json]` | Project summary, sessions/rooms, PRs with lifecycle and pause state, repos and attention items; without `<id>`, uses the current session's Project |
| `leash project update <id> [--title <text>] [--description <text>] [--status open\|completed\|canceled]` | Update a project's title, description or status |
| `leash project attach <id> [--session <id> \| --room <id>] [--reopen]` | Attach an existing session or room (defaults to the current session); `--reopen` reopens a `completed`/`canceled` project |
| `leash project detach <id> [--session <id> \| --room <id>] [--yes]` | Always reads the detach preview first; prints affected PRs (and artifacts) and refuses without `--yes` when PRs would lose their link to the Project |
| `leash artifact publish [--file <path> \| -] [--kind \| --format html\|markdown\|image\|video\|file] [--title <text>] [--agent <name>] [--session <id>] [--room <id>] [--project <id>] [--filename <name>] [--json]` | Publish an artifact from a file or stdin (`--file -`), streaming the upload. Infers `kind` from the extension/magic bytes and `title` from the `# heading`, `<title>` or filename stem when omitted. Prints the absolute URL returned by the daemon ([Artifacts](#artifacts)) |
| `leash artifact list [--kind …] [--session <id>] [--room <id>] [--project <id>] [--agent <name>] [--json]` | List artifacts newest first, showing each size and the total size on disk |
| `leash artifact show <id> [--json]` | Show one artifact's metadata and URL |
| `leash artifact delete <id>` | Delete an artifact from SQLite and disk, revoking its capability URL |
| `leash check [<pr>]` | Poll one PR, or all of them, now, then deliver queued fixes |
| `leash comments <pr> [--json]` | The PR's human comments: item ID, state, author, first line |
| `leash draft <pr> <item-id> [--summary …] [--change …] [--reply …]` | Record a draft for a human comment. Run by agents; see [Human comments](#human-comments-and-drafts) |
| `leash routines [--json]` | Routines: id, kind (`md`/`script`), status, trigger (or why it is invalid) |
| `leash routines run <id> [--json]` | Run a routine now, outside its schedule, printing captured logs and emitted events |
| `leash routines check` | Validate every routine (Markdown and Script) using Bun; exits 1 if any is invalid |
| `leash routines install [<id>]` | Run `bun install` for a routine with `package.json` (or all such routines when `<id>` is omitted) |
| `leash routines dismiss <routine> <key>` | Dismiss a tracked item on a routine |
| `leash repos [--json]` | Repos under `newWatch.repoRoots` and their worktrees, with PR and routine item counts |
| `leash agents [--json]` | [Agent diagnostics](#agent-diagnostics) |
| `leash mux [--json]` | [Multiplexer power-ups](#multiplexer-power-ups) and their sessions |
| `leash remotes [--json]` | Configured [remote hosts](#remote-hosts) and whether they answer |
| `leash plugin list [--json]` | Available opt-in [sidecar plugins](#sidecar-plugins-and-tailscale-device) and whether they are installed/running |
| `leash plugin install <id> [--json]` | Download, SHA-256 verify and install a sidecar plugin (`tailscale`) into `$LEASH_HOME/plugins/<id>/` |
| `leash plugin uninstall <id>` | Stop a sidecar plugin and remove `$LEASH_HOME/plugins/<id>/` |
| `leash tailscale [status] [--json]` | Show the Tailscale device plugin's state, hostname, `https://<hostname>.<tailnet>.ts.net` URL, owner, OAuth login URL and PWA readiness |
| `leash tailscale up [--hostname <name>] [--auth-key <key>] [--allow-user <login>...] [--json]` | Connect this daemon as a Tailscale device (`TS_AUTHKEY` also read from env; never saved to `config.json`) |
| `leash tailscale down [--clear-state] [--json]` | Stop the Tailscale sidecar and disable autostart (`--clear-state` also wipes `$LEASH_HOME/plugins/tailscale/state`) |
| `leash diff [<dir>] [--scope working\|staged\|branch] [--json]` | [Git diff](#git-diff) summary for a directory (default: the current one) |
| `leash skill show` | Print the agent skill |
| `leash skill install` | Install the skill for Claude Code, Codex, OpenCode and Antigravity (see [Agent skill](#agent-skill)) |
| `leash completion [bash]` | Print a bash completion script |
| `leash hook <idle\|busy\|exit> [--session <id>]` | Report a session's state; the session comes from `--session`, `$LEASH_SESSION_ID`, `$CLAUDE_CODE_SESSION_ID` or `$CODEX_THREAD_ID`. Always succeeds |

Commands other than `start`, `restart` and `watch` need a running daemon and fail with "Leash daemon is not running" otherwise. `start` and `restart` refuse `--host`. `--host <id>` needs the local daemon, which resolves the id.

## Desktop app and PWA

Leash has one graphical UI, `packages/ui-kit`, shipped two ways. Both talk to `leash-daemon` over HTTP (`/api/*`) and WebSocket (`/ws`, `/ws/terminals/{id}`), and neither replaces the daemon: closing the window or the browser tab does not stop agents, terminals or pollers.

| App | Source | Shown in |
| --- | --- | --- |
| Desktop app | `apps/desktop-ui`, shell in `crates/desktop` | Tauri window (macOS, Linux) |
| PWA | `apps/pwa-ui` | Phone, tablet or desktop browser, or an installed home-screen app |

Both apps have the same views and features. What differs is only what the platform provides: the desktop app finds and starts the local daemon and opens `leash://` links from clicked notifications; the PWA stores a token, receives Web Push and installs to the home screen. The layout depends on the window width, not on the app: a phone gets the narrow layout, a wide browser window or a landscape tablet gets the wide one, and so does a desktop window resized below 1024 px wide (its minimum is 960 px).

Typography and icons: the whole UI uses **OpenMono** (SIL OFL 1.1, `packages/ui-kit/src/assets/fonts/`), including code and terminal text, with its ligatures on. UI icons are **Phosphor Regular** SVGs from `@phosphor-icons/core`, inlined by `PhosphorIcon` so they follow the text color and scale with the viewport. Agent logos, the Leash logo and the terminal's key labels stay as artwork/text rather than Phosphor icons. Loading screens, working rows and busy states use the animated barking Pomeranian SVG loaders in `packages/ui-kit/src/assets/loaders/`, picking Sable in light mode and Black-and-Tan in dark mode with the active theme; list and chat skeletons stay pulse-only without a loader.

### Connecting to the daemon

The daemon accepts HTTP/WS clients only when started with `--listen <addr>`, and only on a loopback address (`127.0.0.1:47821`, or port `0` for a free port). It refuses anything else. Without `--token` (or `LEASH_DAEMON_TOKEN`) it generates a bearer token. It writes the URL and token to `<LEASH_HOME>/daemon-connection.json`. `--no-auth` turns the token check off, for a reverse proxy that authenticates on its own.

Every request carries the token as `Authorization: Bearer <token>` and as a `?token=` query parameter. WebSockets carry it only in the query string.

Desktop app:

- At launch, the Tauri shell attaches to the daemon for its `LEASH_HOME` (default `~/.config/leash`). If none is running it starts `leash-daemon --listen 127.0.0.1:0` detached with `setsid`, waits up to 10 seconds, and reads `daemon-connection.json`.
- Before starting the daemon it reads `PATH` from your login shell, since an app opened from Finder only gets `/usr/bin:/bin:/usr/sbin:/sbin` and the daemon would not find `gh`, `claude` or `npx`.
- The UI asks the shell for the daemon's URL and token, and asks again after every lost connection, since a restarted daemon has a new port and token. The shell reads `daemon-connection.json` fresh each time and never starts a daemon on its own after launch: a daemon you stopped stays stopped until you press **Start daemon**.
- If the daemon isn't running at startup, the window shows the reason with **Start daemon** and **Retry**, and keeps looking in the background. A daemon started by an older CLI without an HTTP listener is reported as such: run `leash restart`.
- The app handles the `leash://` URL scheme: `leash://session/{id}`, `leash://room/{id}`, `leash://prs/{id}`, `leash://projects/{id}`, `leash://artifacts/{id}`, `leash://tickets/{key}`, `leash://routines/{id}` and `leash://{view}` open that item or view (the same routes as `#/…`), raising the window, or launching the app with the link when it isn't running. macOS hands a link to the running app, so there is never a second instance. The scheme is registered by the built `.app` bundle; `cargo tauri dev` doesn't register it on macOS. `open 'leash://session/<id>'` tries it from a terminal.
- Opened in a plain browser instead (`bun run dev` in `apps/desktop-ui`, port 5173), the UI uses relative `/api/...` and `/ws` paths, proxied to `LEASH_DAEMON_URL` (default `http://127.0.0.1:47821`), and takes the token from a `?token=` query parameter or the `localStorage` key `leash_token`.

PWA:

- Serve the built bundle from the daemon: `leash-daemon --listen 127.0.0.1:47821 --static-dir apps/pwa-ui/dist` (or `LEASH_STATIC_DIR`). The daemon serves `index.html` for unknown paths, `sw.js` and the manifests without caching.
- The manifest and app icons follow the device's active theme: **Sable** (`manifest.webmanifest`, `#FBF8F3` and light icons) or **Black-and-Tan** (`manifest-black-and-tan.webmanifest`, `#111114` and dark icons). `index.html` selects the matching manifest and apple-touch icons while the page loads, and `Platform.setTheme` keeps them in sync whenever the resolved theme changes, including **System** following the OS. Both manifests share the same `id`, `start_url` and `scope` so the app identity is unchanged.
- Because the daemon only binds loopback, a phone reaches it through something that forwards to that port, such as Tailscale Serve or a reverse proxy.
- Token handling, in order:
  1. If the page URL has `?token=<token>`, the PWA stores it in `localStorage` under `leash_pwa_token` and removes the parameter from the address bar.
  2. Every request reads the token from `localStorage`.
  3. If the daemon keeps answering 401, the PWA shows a full-screen "enter your access token" form. The value you submit is stored, checked against `/api/status`, and the connection is retried.
  4. Settings › This device has a field to replace or clear the stored token.
- The token is not stored in the page URL, but it is in plain `localStorage` on that device.

#### Reconnecting

Both apps recover from a daemon restart or a dropped network on their own:

- When the event stream closes, a request gets no answer, or a request gets 401, the app looks for the local daemon again: it asks the platform for the address (the desktop shell re-reads `daemon-connection.json`; the PWA uses the page's origin and stored token), then probes `GET /api/status`. Attempts back off 1 s, 2 s, 4 s, 8 s, then every 10 s.
- While it retries, a banner reads **Reconnecting…**, or **Daemon not running · retrying** when nothing answers (a proxy answering 5xx counts as not running). On the desktop the second banner has **Start daemon**. The sidebar's connection badge turns red ("offline" or "daemon down").
- Once the daemon answers, the app reopens the event stream and fetches everything again, including the open session or room. The lists and the open chat stay on screen meanwhile.
- The token screen appears only if 401 persists with the address and token the platform just resolved. In the desktop app, which gets its token from the shell, that screen says to run `leash restart` and offers Retry.
- Returning to the app (tab visible again, window focus, network back online) retries at once instead of waiting for the next step, and refetches, since a backgrounded tab or a suspended iOS PWA misses events.
- A remote host's event stream retries on its own with the same backoff.
- Until the daemon has answered once, the app shows "Connecting to the daemon…", then the error screen described above.

If the daemon's protocol version differs from the one the app was built against, a **Protocol mismatch** banner shows both versions and which side to update (an older daemon: update it and run `leash restart`; an older app: update or reload it).

#### Hosting under a subpath

Build with `VITE_BASE_PATH` to serve the PWA from a subpath, for example `VITE_BASE_PATH=/apps/leash bun run build` inside `apps/pwa-ui`. The value gets a leading and a trailing slash. This changes:

- asset URLs, the service worker scope, the manifest `id`, `start_url` and `scope`;
- the paths the app calls: `<base>api/...` and `<base>ws`.

The daemon serves everything at `/`, so the proxy in front of it must strip the prefix before forwarding. The Vite dev server does this itself (`LEASH_DAEMON_URL` selects the target). With the default base `/`, nothing needs stripping. Settings › This device shows the base path the build was made with.

#### Installing the PWA

Open the daemon URL in the phone's browser first. Web Push needs HTTPS and a browser with service worker and push support.

- iPhone or iPad: in Safari, tap Share, then Add to Home Screen, and open Leash from the home screen. iOS only allows Web Push for installed home-screen apps; in a normal Safari tab, Settings › This device shows this hint.
- Android: use the browser's install or "Add to Home screen" action. The manifest names the app "Leash" (short name "Leash") and opens it standalone.
- The app icon and push notification icon match the active theme: Sable in light mode and Black-and-Tan in dark mode.

The service worker (`apps/pwa-ui/public/sw.js`, scope `VITE_BASE_PATH` or `/`) handles push notifications and notification clicks, using the resolved theme persisted by the platform for its notification icon. It does not cache app assets, so the app does not work offline.

### Layout

**Wide** (1024 px and up): a sidebar on the left and a header bar over the active view.

- Sidebar: starts with a **Search** trigger (opens the command palette, `Cmd/Ctrl+K`) above **Sessions**, followed by one entry per primary view with its count badge (**Terminals** sits last after **Repos**), then **Settings** and the host switcher at the bottom (amber while a remote host is active; see [Remote hosts](#remote-hosts-in-the-apps)).
- Header: left-aligned breadcrumb for the active view and open item, plus a contextual right-side action slot that views can populate based on what is open (no fixed global buttons).
- Sidebar: collapsible to a slim icon rail from the bottom toggle button, the command palette (**Collapse/Expand sidebar**), or `Cmd/Ctrl+/`. The expanded/collapsed state is saved in `localStorage` and restored across restarts.
- List/detail views (Sessions, PRs, Routines, Repos, Terminals) show the list and the selected item side by side. The list rail is independently collapsible per view via the centered bump/caret handle on its right border, the command palette (**Collapse/Expand list panel**), or `Cmd/Ctrl+Shift+/`, persisted in `localStorage`. Dragging the right border resizes the list rail between `220 px` and `50%` of the available width (stopping at `220 px` without collapsing; double-click resets to the default width), sharing one saved width in `localStorage` across all views.
- Toasts appear in the bottom-right corner.

**Narrow** (below 1024 px): no header bar; each view has its own. Bottom tabs: **Sessions**, **Approvals**, **PRs**, **Routines** and **More**. More opens a sheet with buttons for the command palette and a new session at the top, then the other views: Repos, Terminals, Settings and Hosts. A tab shows its view's count badge; More shows the sum of the views under it.

- A selected item is pushed over its list, with a back button, a swipe from the left and the system back gesture to close it. The bottom tabs hide while it is open. The list stays mounted, so its scroll position is kept.
- Tapping the active tab again goes back to its list.
- Chats switch to Diff and Terminal from their Actions drawer; the floating title pill shows the active segment and the round back button returns to chat.
- Toasts, the offline banner and the protocol banner float at the top.

Until the daemon's first answer arrives (at launch, or after switching hosts), the lists (Sessions, PRs, Routines, Repos, Terminals) and a deep-linked item show placeholder rows instead of their empty state or "no longer tracked".

Every agent picker (new session, **+ Watch**, bots) shows each agent's logo: Claude Code, Codex, Antigravity and OpenCode. An agent without a logo gets a round badge with its first letter. The logos come from [lobe-icons](https://github.com/lobehub/lobe-icons) (MIT), in `packages/ui-kit/src/assets/agents/`.

Views and their badges:

| View | Badge | What it shows |
| --- | --- | --- |
| Sessions (◈) | none | Sessions and rooms, with the open session's chat |
| Approvals (✓) | pending approvals and questions | Permission requests and agent questions across all sessions |
| PRs (⇄) | open human comments | Watched and retained PRs across lifecycles, their human comments and drafts, and their history |
| Projects (◫) | attention count (amber) | Local projects: summary, attention panel, interactive graph/grouped list, sessions, PRs and repos |
| Artifacts | none | [Artifacts](#artifacts): searchable/filterable list, total disk usage and a viewer for HTML, Markdown, images, videos and downloadable files |
| Routines (⏱) | invalid routines (red) | Markdown and scripted routines, their tracked items, logs and runs |
| Repos (▦) | none | Repos and worktrees under the repo roots |
| Terminals (⌨) | open terminals (muted) | Standalone PTY shells, PTY TUI sessions and attached multiplexers |
| Settings (⚙) | config error (red) | The daemon config, agent diagnostics, multiplexer power-ups, and this device's token, push and info |
| Hosts (⌂), narrow only | hosts in error (red) | Local daemon and remote hosts; wide screens reach it from the sidebar's host switcher |

#### Deep links

The URL hash follows what is on screen, so a link opens the same place, the browser's back goes back, and a reload keeps your place:

| Hash | Opens |
| --- | --- |
| `#/{view}` | A view: `sessions`, `approvals`, `prs`, `projects`, `artifacts`, `routines`, `repos`, `terminals`, `settings`, `remotes` |
| `#/session/{id}` | A session in the Sessions view (`#/sessions/{id}` also works) |
| `#/room/{id}` | A room in the Sessions view (`#/rooms/{id}` also works) |
| `#/prs/{id}` | A PR (its id is `host/owner/repo#n`) |
| `#/projects/{id}` | A Project in the Projects view |
| `#/artifacts/{id}` | An artifact in the [Artifacts](#artifacts) view |
| `#/routines/{id}` | A routine |
| `#/repos/{path}` | A repo, by its path |
| `#/terminals/{id}` | A terminal in the Terminals view |

Opening an item from a list adds a history entry, so back closes it; picking another item while one is open replaces that entry. Each view remembers its selection while you switch tabs. Notifications use the same links: a toast's **Open Session** or **Open** button, a tapped Web Push while the PWA is open, and the daemon's push URLs.

#### Notifications and toasts

Daemon notifications (`approvalNeeded`, `turnFinished`, `todosCompleted`, the room ones) appear as toasts, at most five at a time, each for 6.5 seconds. A notification for the session or room already open in the Sessions view is not toasted: that conversation is on screen, and notifications for other sessions still show. `todosCompleted` still toasts on the Diff or Terminal segment of that session, because the task strip is only on the Chat segment. A toast has **Open Session** (or **Open** for another in-app link, **Open Link** for a URL) and a dismiss button; errors are red. It opens the notification's `link`, else its session, else its URL. The apps send no OS notifications themselves: the daemon does, while no window connected to it is focused (see [Notifications](#notifications)). The PWA also gets [Web Push](#web-push-in-the-pwa).

### Sessions view

The list, newest activity first, grouped by working directory (folder name as the group label in Inter, full path on hover). Rows are borderless, with an inset horizontal divider between every adjacent pair of rows in a group (the first row has no top divider). Rooms are listed with the sessions. Sessions created by routines are hidden from this rail and appear only in the [Routines view](#routines); the header count reflects the listed sessions. A session that has exited, or has no linked PR and only `done` tickets, moves into a collapsed **Done** group. The header shows the count, the active host (green while the event stream is up), **🤖 Bots** (the [bots manager](#bots-and-rooms)), **↻** (refetch everything) and **+ New**. The search box matches a session's title, directory, agent, ID and worktree branch, and a room's title, directory and members.

- Session row: the agent's logo (its name on hover), a flat status slot (amber for awaiting approval, gray for idle with no new messages, green for idle with unread messages, blue for running/starting, a filled gray pause icon when paused, a red `warning-circle` icon on error, and a gray `pencil-simple` icon when the session has a draft prompt — non-whitespace draft text or pending attachments — no pulse animation and no last-error text), the title, the cwd abbreviated under the host's `$HOME` (`~/…`), and the worktree branch with a `+N` badge when linked worktrees add more branches (hovering/focusing `+N` lists them). Pending approvals and questions sum into an amber notification badge that overflows the top-right corner (tooltip breaks the count down). The bottom line shows linked PRs, queued prompts and linked tickets as muted icon + count indicators on the left (PR and ticket indicators open tooltips listing their PRs/tickets as links; queued is count-only) and evaluator spend + relative time on the right, always on the bottom line. A session is green-unread when it is idle and its latest update is newer than the last view recorded for it (`leash_session_read` in local storage); opening it marks it read.
- Room row: borderless with the same inset dividers, a flat status dot or filled pause icon (replaced by the gray draft pencil while the room composer has a draft), title, abbreviated cwd, last-message preview, room chips (bot count, running bot, "handoff paused", member chips), an approvals badge overflowing the top-right corner, time on the bottom line, and the same right-click / long-press **Remove** menu.
- Rows have no visible delete button: right-clicking (or long-pressing on touch) opens a menu with a single **Remove** item with a trash icon. It opens the same delete confirmation as before.
- Deleting a session stops its agent and deletes it with its history. When it has an isolated worktree you can tick **Also remove isolated git worktree** (best effort; the session is deleted either way). Deleting a room stops its bots and deletes it and its log; the bots themselves are kept. When the session or room belongs to a [Project](#projects-local-first), Leash archives it instead of deleting: it leaves the active list, its PR watchers pause, and its history stays in the Project as a read-only chat.

On wide screens the most recently active session opens automatically when none is selected. With nothing to show, the detail pane offers **+ New agent session**.

### Session chat

On **wide screens**, the top header bar shows a left-aligned breadcrumb:

- On Sessions with a session open: `Session > [agent icon] [session name]` followed by an ellipsis (`…`) menu. The session name is truncated at 250 characters and also truncates responsively with ellipsis when the window narrows (full name on hover). Clicking **Edit** in the menu — or double-clicking the session name — turns it into an inline input with the whole title focused and selected so typing immediately replaces it (`Enter` or blur saves, `Escape` cancels). Clicking **Remove** opens the delete confirmation dialog, showing the opt-in worktree removal checkbox only when the session has a Leash-created or agent-created worktree.
- On Sessions with a room open: `Session > [room icon] [room name]` followed by the same ellipsis menu and inline rename behavior (double-click or **Edit**, saved with `PATCH /api/rooms/{id}` and `{ "title": … }`); **Remove** opens the room delete confirmation.
- On **Projects** with a project open: `Projects > [kanban icon] [project title] [status pill]` followed by an ellipsis (`…`) menu with **Edit title**, **Edit description** and status choices; the title supports the same inline rename (double-click or **Edit title**), the status pill opens the status dropdown, and the **Projects** root expands a collapsed list rail. With no project open the breadcrumb shows `Projects`.
- On Sessions with no session or room open, the breadcrumb is empty; on **Terminals** with a terminal open it shows `Terminals > [terminal icon] [terminal title]`; on other top-level views (**Approvals**, **PRs**, **Routines**, **Repos**, or **Terminals** when none is selected), the breadcrumb shows that view's name as its root.
- Inside the chat pane (sessions and rooms), there is no floating title pill or floating Chat / Diff / Term bar. On wide screens the actions button sits at the right of the topbar, next to a muted context indicator: a small ring showing the context consumed (amber from 70%, red from 90%) followed by the rounded percentage (for example `79%`); sessions show their own usage and rooms aggregate their members' usage. Clicking the context ring opens an anchored popover with the token statistics (context window bar, used/size tokens, cost, and input/output/total/cache read/cache write/reasoning counts; rooms show the room total and each bot's stats). Clicking the actions button opens an inline right-hand actions rail inside the chat's main section (not an overlay dialog), sliding open and closed with the same eased width/opacity/transform transition as the sidebar rail: resizable from its left edge, double-click or `0`/`Backspace` resets its width, arrow keys resize it, the width is persisted in `localStorage`, and it closes from its × button or Escape. It provides Workspace switching (**View diff**, **Terminal**, **Back to chat**), the session's or room's [artifacts](#artifacts) list, the room controls for rooms, and for sessions the full session metadata (context window bar, cost, token breakdown, working directory with Copy, status, agent, runtime, worktree, native ID, last error) and session actions (**+ Add bots**, **Pause/Resume**, **Cleanup worktree**, **Delete session**). Escape closes the open actions rail from anywhere in the chat, including the composer. Linked PR or ticket chips float at the top of the chat. In the Projects view's embedded chat rail, the actions button opens the same stacked inline actions rail beside the chat on wide screens instead of an overlay drawer, sliding open and closed with the same eased width and content slide/fade animation as the Project session rail; narrow layouts keep the drawer. Escape closes the actions rail first, then the Project session/room rail when the actions rail is already closed. The rail header carries the context ring and actions button.

On **narrow screens**, the header floats over the chat as a transparent overlay: a centred, rounded title pill (tap it for the [session info sheet](#session-info-sheet)) with the title, agent and status, and a paused badge, flanked by the round back and actions buttons (the actions ring shows context usage). Linked PRs and tickets float as chips under it and jump to them. The actions drawer (round button, or swipe left on the chat) offers **View diff**, **Terminal** (a green dot means a shell is attached), **Back to chat** while one of those is open, the session's or room's [artifacts](#artifacts) list, and the agent's permission modes. The timeline runs behind the header and fades and blurs out at the top, mirroring the composer.

Timeline:

- Agent messages are rendered as markdown: headings, bold, italic, strikethrough, inline code, fenced code blocks with a copy button, ordered and unordered lists, block quotes, tables, horizontal rules, and links (opened outside the app). File paths with a line reference are shown as chips that copy `path:line` when tapped. A copy icon under each agent message copies its raw markdown. Known `/commands` and `/skills` from the session's command list are shown as inline code in both user and agent messages; paths and unknown slashes are left alone.
- Consecutive thoughts, tool calls and permission requests are folded into one activity line that summarises the counts, failures and the running step, led by a flat status dot in the session status colors (blue while a step is running, red when any step failed, gray once finished) instead of the bark loader. On wide screens clicking it expands the steps in place, under the line, in a box capped at ten lines that scrolls; click again to collapse. On narrow screens tapping it opens an **Agent steps** sheet instead. Either way each step has collapsible input and output, with **Expand all** and **Collapse all**.
- Your messages show attached images as thumbnails that open in a full-screen lightbox, and attached text files as chips. In the lightbox, pinch or the mouse wheel zooms from 1× to 4×, double-tap toggles 1×/2.5×, and dragging pans a zoomed image within its edges; X, a backdrop click or Escape closes it, and on touch screens swiping down closes it at 1×. "Turn done" lines mark the end of each turn; errors show in red.
- Prompts Leash sent itself (PR handoff, PR fix, ticket, routine, or a room message forwarded to a bot) sit centered in the chat in a warm gold bubble headed by the Leash icon, **Leash** and the reason (for example `Leash · PR fix`). They're collapsed to two lines: tap the text or the header to expand, and the header to collapse again. Expanded, the text can be selected. Prompts from before Leash recorded the source still look like yours.
- **↓ Latest** appears when you scroll up; new output keeps the view pinned to the bottom only while you are at the bottom.
- Chat history is paged: opening a session loads the latest 50 timeline items, and scrolling up loads earlier pages (**Loading earlier messages…**, with Retry on failure). Reopening a chat resumes at the last message you saw (kept per host and session on the device) with newer messages below it; scrolling down loads those newer pages. While a page gap is open, live events update already-loaded items and session status but are not spliced over the gap; **↓ Latest** jumps to the live tail and resumes following it.
- While the session loads, a pulsing timeline skeleton is shown. While a turn is running, the theme-matched bark loader sits to the left of the **Working…** row (primary text colour, slightly muted, rather than the green running colour). A failed load shows **Retry**. A session in an error state offers Retry and Delete session.

An agent-owned [**Tasks** panel](#todos-agent-task-lists) sits as a stacked card tucked behind the composer (matching the composer's width and corner radius on both desktop and mobile) when OpenCode or Antigravity uses its todo tool: it slides smoothly up in collapsed state when tasks appear, glides further up to reveal the full checklist when expanded, and slides back down five seconds after completion. Approvals for the session are pinned above the composer too (see [Approvals](#approvals)). On wide screens approvals keep their full-width bar centred at the width of the timeline, while the composer and its stacked cards float in the centred column (rooms too). The chat scrolls behind the floating composer: its last part fades and blurs into the background, fully invisible by the bottom of the composer, with no solid footer bar cutting it off. The same happens under the floating header at the top.

Composer:

- A floating capsule: on wide screens it stays expanded at all times, showing the prompt box plus the row with the permission mode, model and thinking level. On narrow screens the empty state collapses to one line — the round **+**, the `Message` placeholder and the round action button — and expands once you type or attach something; clearing the draft collapses it back to that same centered one-line state. Cmd/Ctrl+Enter sends; Enter adds a new line. The action is an arrow up: it sends the prompt, or queues it while the agent is working. While a turn is running it becomes a stop square once the box is empty and loses focus; focusing the box or typing a new prompt brings the arrow back.
- Type `/` anywhere in a message to list the session agent's commands and skills in a stacked card that matches the composer's width and corner radius and slides smoothly up from (and back down behind) the composer on both desktop and mobile. Keep typing to filter; ↑/↓ prevents textarea caret movement, highlights and scrolls the active item into view, Enter or Tab inserts `/name ` without sending, and Esc closes the list. The command stays in the composer so you can add arguments or attachments before sending. Skills are tagged in the list and inserted where the caret is, so you can mention several in one prompt; ACP runs commands only at the start of a prompt, so a command picked from the middle of a draft moves to the front and leaves the rest of the draft as its input. The list comes from the agent (ACP `available_commands_update`), so it includes whatever skills that agent advertises. If a restored session has no stored list yet, typing `/` starts its worker once and shows **Loading commands…** while it asks the agent.
- Draft persistence: typed prompt text is saved per host and session (or room) in `localStorage`, surviving window resizes across breakpoints, session/view switches, and app close/restart; pending attachments are kept in memory across resizes and switches during the same app run. Drafts clear automatically when sent or when the session/room is removed (and restore if sending fails).
- Attachments: the round **+** button opens the file picker for images and text files, and pasting an image also attaches it. Images keep their resize/recompress pipeline (at most eight; PNG, JPEG, WebP and GIF up to 600 KB and 1600 px on the longest side pass through, GIFs up to 4 MB; anything else is scaled and recompressed as JPEG). Text files are limited to eight per message, 256 KiB each and 1 MiB total; source, logs, Markdown, JSON, YAML, TOML, CSV, XML and similar text types are embedded into the prompt as text. Non-text files are rejected with a toast.
- The controls row shows the agent's permission mode, model and thinking level as slim-bordered chips (compact on desktop alongside smaller circular attach/send/stop buttons; context usage lives in the topbar indicator and actions rail on desktop — and in the floating actions button ring on narrow screens — rather than the composer); each chip opens a filterable select — type to narrow the choices (including by provider group), then use ↑/↓ and Enter or tap one. When an agent advertises model groups over ACP (or `provider/model` IDs across multiple providers), model selectors group options by provider in the composer, session info drawer, and catalog pickers. On wide screens the mode chip also follows Shift+Tab, which cycles the modes in the agent's order and never into `bypassPermissions`; the select itself lists every mode. The model chip shows the agent's logo, and the thinking level is left out when the agent reports none. On phones the chips stay inline and the select opens as a bottom sheet with its own search field.
- Prompt queue: while a turn is running, a message you send is queued instead of interrupting the agent and appears at the bottom of the chat timeline as a muted message bubble with a clock icon in its bottom-right corner (Leash-sourced queued prompts sit centered in Leash's gold tint). Incoming tool calls and agent output stream in above queued bubbles without disturbing their order; once a queued prompt is dispatched, it becomes a normal sent message bubble. On desktop, compact Edit and Cancel icon buttons sit below each queued bubble (Edit moves its text and attachments back into the composer). On mobile, swipe a queued bubble left to reveal Edit and Remove behind it, or full-swipe left to cancel immediately. When a turn stops or errors while items remain queued, an inline **Queue paused** confirmation card offers **Retry** (re-runs the last prompt ahead of the queue), **Run next**, or **Clear**. The queue is held by the daemon.

Diff and Term: Diff shows the [diff viewer](#diff-viewer) for the session's directory, with the linked PR's human comments inline. Term opens a shell in the session's directory, embedded in the chat; it stays attached when you switch back to Chat.

#### Session info sheet

- Title: edit it and **Rename**. The agent's later titles never replace a name you gave it.
- Model: the current model with **Change** to pick another, and thinking-level buttons. They appear only when the agent exposes model and thought-level options over ACP; otherwise the sheet says so.
- Context window usage as a percentage bar (amber at 70%, red at 90%), cost, and token counts: input, output, total, cache read, cache write and reasoning.
- Working directory with a copy button, agent, runtime, worktree branch and path, native session ID, and the last error.
- **+ Add bots (convert to room)** turns the session into a room, with the session as its first bot. **Pause session** / **Resume session**, **Cleanup worktree** (for isolated-worktree sessions), and **Delete session**.

### New session dialog

Opened from the Sessions view's **+ New**, the empty Sessions pane, the palette, More, or a worktree's **+ Session**. Modes:

| Mode | Behaviour |
| --- | --- |
| 1:1 Chat | An ACP session with a timeline, tool calls and inline approvals |
| Bot Room | A [room](#bots-and-rooms) with the bots you pick and a maximum of bot-to-bot hops (3, 6, 10 or 15; default 6) |
| PTY TUI | The agent's own CLI in an embedded terminal; it opens in the terminal, not as a session |

Fields: the agent (only agents whose CLI and ACP adapter are ready; each shows its logo and command; the form starts with `defaultAgent` from Settings › Agents & Mux, or the first ready agent if that one isn't ready, and points there when none are), the working directory (required; chips for the repos and worktrees the daemon found, and an editable path with **Browse**), **Isolate git worktree** with an optional branch name (default `leash/<auto>`), a title for a room only (a session takes the name its agent gives it), and the model and effort for ACP sessions, picked from the agent's [model catalog](#model-effort-and-other-options) ("Default" keeps the agent's own; effort lists the picked model's levels and is left out when it has none), and the agent's permission mode (left out for an agent without modes); switching agent resets all three to that agent's configured defaults. The model and effort start from **Settings › Agents & Mux** (`agents.<agent>.model` / `.effort`), and the daemon applies the same defaults to any new session that doesn't set its own (watching a PR, tickets, routines, bots). The directory starts as the one asked for, else the open session's or room's, else the first repo, else `~` (the daemon expands `~`). A new session opens straight away.

**Working directory.** The path stays editable for pasting, and **Browse** opens a folder browser over the daemon's filesystem (the active host, so a remote host lists its own): a path field with **Go**, clickable breadcrumbs, quick places for Home, `/`, and the repos and worktrees the daemon found, the current folder's subdirectories (only directories; git checkouts and worktrees are marked), **Show hidden** for `.*` folders, and **New folder** to create one under the current folder and open it. **Use this folder** writes the canonical path back; navigating alone does not change the form. The browser starts at the current value, or home when it is blank or relative, and lists at most 1000 folders per directory (`truncated` says when there are more). On wide screens it is a dialog over the session dialog; on phones it opens as a full-screen overlay on top of the New Session sheet (which stays open behind it), so only the folder browser is in view; closing it or using **Use this folder** returns to the form.

**Start from.** For 1:1 Chat, one-click starts sit above the form as full-width stacked cards: **Last used** and every saved preset. A card shows the agent's logo, its name (or `Last used`), the model, the thinking level and the permission mode, using the catalog's display names. Last used is the most recent ACP session you started by hand, so PR, ticket, routine and bot sessions never fill it; presets are combinations saved from the dialog. When the last-used combination matches a saved preset (including blank preset fields that resolve to the agent's default), the **Last used** card is not repeated and that preset is preselected instead. Picking a card hides the agent, model, effort and mode fields (the directory and worktree switch stay) and the footer starts that combination. **Custom** shows the full form and keeps whatever the card had filled in. Only ready agents are offered: a last-used entry or preset whose agent is not ready is hidden, and when nothing is left the form opens. In Custom, **Save as preset** names the current combination (suggested as `Agent · Model · Mode`, editable, at most 60 characters) and stores it; a selected saved card offers **×** to remove it. Presets live in `sessionPresets` in the daemon config, so every app sees them, and Settings preserves them when saving other fields.

### Approvals

The Approvals view lists pending permission requests across all sessions, oldest first ("All caught up" when empty). A card shows the agent, the session, the tool title, the age, and the tool's raw input behind **Inspect tool input**, with **Open chat →** to jump to the session. The same cards sit above the composer of the session (or room) they belong to.

The buttons are exactly the options the agent offered, under the agent's own names, coloured by kind (allow green, reject red). The app sends only an option ID the agent offered, or `null` to deny: any other ID would reach the agent as a cancellation while the timeline recorded it as chosen, so there is never a made-up "Allow". A **Deny** button (`null`, which cancels the request) is added only when the agent offered no reject option of its own. A request with no options at all can only be declined.

### PRs view

The list groups PRs by repository, newest number first, with a scope switch for **Active** (the default: open and watching), **Paused**, **Closed** (merged/closed history) and **All**. Each entry shows the number, title, status, merge conflict, open human comment count, paused/lifecycle badge, agent, evaluator cost and when it was last checked. The header shows the count and total evaluator spend, **↻ Refresh** (polls every watched PR; a cooldown shows the retry delay) and **+ Watch**. The search box below it filters the list as you type, ignoring case, by title, repo (`owner/repo`), PR number (`#12`) or full id (`github.com/owner/repo#12`); repos with no match are hidden, and "No PRs match" shows when nothing does.

- Detail: **Open on GitHub ↗**, **Check now** (this PR only), **Pause watching** (for active watchers) and **Resume** (for paused open PRs); status, merge conflict, open comments, paused; the session and ticket chips; agent, base branch, evaluator cost and runs, last check, and the last reason. Paused PRs show a **Paused** badge with their last known status; merged/closed PRs stay in history and are not resumable unless reopened on GitHub.
- **Comments** tab: the human review comments Leash tracks, with **Show resolved**. Each shows author, kind, file and line, a GitHub link and its state, and three fields: draft summary, change made and draft reply. **Save draft**, **Copy reply** (paste it on GitHub yourself) and **Mark resolved** / **Reopen**. Leash never posts these replies. See [Human comments](#human-comments-and-drafts).
- **History** tab: the events logged for the PR with their JSON detail.
- **+ Watch** opens a dialog: pick from your open GitHub PRs (with a filter; watched ones are marked) and/or paste PR URLs or refs separated by commas or newlines. Choose an existing session or a new one, the agent (buttons with each agent's logo; an existing session fixes it to that session's agent), the working directory, the model and effort (pickers from the agent's [model catalog](#model-effort-and-other-options); switching agent resets them), and two checkboxes: include existing comments and checks, and start the agent now. Defaults come from `newWatch` (Claude Code); for another agent the form starts blank and that agent's configured defaults apply. Results are listed per PR; the dialog closes only if every PR succeeded, and opens the first PR watched.

The detail reloads when a poll changes the PR.

### Routines view

Routines with the scheduler state, the routines folder and the next run. Invalid routines come first, with their error. **↻ Check** reloads them from disk. Each routine shows whether it is Markdown (`md`) or scripted (`script`), its trigger (cron schedule, `every Ns` interval, or subscribed events), declared `[emits]` events, timeout, **Tracked items** (with All / Active / Done filter, session/PR chips, external link, and Dismiss), **▶ Run now**, and **Recent runs** with trigger badge, sessions, and captured `console` logs.

### Repos view

The repositories found under `newWatch.repoRoots`, with a filter that also matches branches, PRs and tickets, and **↻ Rescan**. A repo's detail shows its remote, any scan error and its worktrees. Each worktree shows the branch (or detached head), main, locked and prunable badges, and its linked PRs and tickets, with:

- **+ Session**: the new session dialog in that directory;
- **+ Shell**: a terminal in that directory;
- **Diff**: the [diff viewer](#diff-viewer) for that worktree in a dialog, with the first linked PR's comments.

### Diff viewer

Used in a session's or room's Diff, and in the Repos view.

- Scope: working tree, staged, or branch vs base. Totals of files, additions and deletions.
- File list with a filter and a List / Tree toggle. Each file shows its status, review comment count, additions and deletions, and staged/unstaged tags, with **+** (stage, in the working scope) and **−** (unstage, outside the branch scope). A clean directory says so for its scope.
- File detail: paths, binary and truncated badges, Stage/Unstage and **Copy Path**. Hunks have sticky headers. Binary files are not rendered.
- When a PR is linked, its human review comments appear under their line, with the draft reply; comments not tied to a line appear in a "File Review Comments" box.
- Wide: the file list and the file side by side, unified or split view, the first file selected automatically, and `j` / `k` for the next and previous file (also ↑/↓ while focus is in the file list). Narrow: unified only; tapping a file pushes it over the list.

### Terminals

The **Terminals** root view (`#/terminals` and `#/terminals/{id}`, last item in the wide left rail after Repos, or under More on narrow screens) manages standalone PTY shells, PTY TUI sessions and attached multiplexers. Opening a shell from a worktree's **+ Shell**, attaching a multiplexer in Settings, starting a PTY TUI session, or running **New shell** from the command palette opens the terminal here.

- **List rail:** shows every open terminal with its running/exited status, title, directory, relative age, linked session badge (when attached to one) and a delete button to kill it, plus a filter box and **+ Shell** button. On wide screens the first terminal opens automatically when none is selected; with none open, the empty pane offers **+ New shell**.
- **Detail pane:** on wide screens renders the terminal emulator full height beside the list (with `Terminals > [title]` in the topbar breadcrumb). On narrow screens tapping a terminal pushes it full screen with ←, **+** (another shell) and **Kill**, closed by ←, a swipe from the left edge or the system back gesture. An extra key row (ESC, TAB, ^C, ↑, ↓, ↵) appears on narrow and touch screens and keeps the keyboard up.
- Each terminal is connected to `/ws/terminals/{id}`, sends your keystrokes and its size to the daemon, and keeps 5,000 lines of scrollback. The status bar shows its state, with **Reconnect** once the stream closes. Spawning **+ Shell** (or **New shell** from the command palette) always starts in `$HOME` (`~`). Switching views does not stop running shells. Per-session and per-room terminals remain available directly inside the chat's Terminal segment.

### Bots and rooms

A **room** puts several bots in one chat, working on one directory. A **bot** is a reusable persona. Rooms are listed with the sessions and open in the same place.

Bots manager (**🤖 Bots** in the Sessions view, or from a room):

- Lists the bots with avatar, handle, role, agent, permission mode and model.
- **+ New bot** creates one. Fields: display name, handle (the `@tag`: lowercase letters, digits, `-` and `_`, 24 characters at most, filled in from the name), a short role shown to the other bots, the agent (with its logo), the model and effort (pickers from the agent's [model catalog](#model-effort-and-other-options); switching agent resets them), the agent's permission mode, "Can edit files" (stored, not enforced yet), an avatar and an accent colour, and the persona and goals (the bot's `AGENT.md` instructions).
- A bot can be edited or deleted.
- **Import .md** imports the Markdown bot specs in `~/.config/leash/bots/*.md` and the open session's or room's folder, without overwriting existing bots.

Rooms are created from the new session dialog (Bot Room) or by converting a session (session info › **+ Add bots**). Room chat:

- Messages show the sender's avatar, handle and colour and the model. Mentions of room bots in the message text are styled inline in each bot's colour (code spans and emails are left alone) instead of being repeated as chips under the message. System messages are centred.
- Type `@` in the composer for an autocomplete of the room's bots, filtered by handle or name; ↑/↓ moves and Enter or Tab picks. Focusing the composer reveals one-tap member chips (and `@all`), which insert a handle; an `@` in the middle of a word or in code is ignored, so email addresses are not mentions.
- A message with no mention stays a quiet room note. In a room with more than one bot, a message wakes only the bots it tags.
- Reply to a message with its ↩ button or by swiping it right; replying to a bot tags it.
- Bots take turns one at a time ("serial"). The active bot's reply streams in with its current tool. The room counts bot-to-bot hand-offs; when the count reaches the maximum (default 6), it pauses auto-handoff and shows **Continue (+N hops)**, which allows another N bot turns, and **Dismiss**, which stops the room.
- The same composer as session chat: the floating capsule, a round **+** for images and text files, paste, Cmd/Ctrl+Enter to send, and a single arrow-up/stop button (the arrow sends, or queues a message while a bot is working; the stop square appears while a bot is working and the box is empty and unfocused). The empty state is one line; typing or attaching something expands it and reveals the one-tap `@member` chips, while the `@` autocomplete still opens while typing.
- The header behaves like the session chat's: on wide screens there is no floating title pill or Chat / Diff / Term capsule (the actions button and aggregated room context indicator sit at the right of the topbar; Diff and Terminal switch from the inline actions rail), while the room title, inline rename and Remove live in the top-bar breadcrumb. On narrow screens the header floats over the room with the title pill (member count and active bot), the round back button, the round actions button, and the segment in the subtitle.
- Approvals from any bot in the room appear above the composer.
- Room actions rail (inline on wide, drawer on narrow): **View diff** and **Terminal** for the room's directory, the max hops, **Stop all active bots**, **+ Add / manage room bots**, **Edit bot personas**, **Pause room** / **Resume room** and **Delete room**.
- Room info (narrow: tap the title pill; wide: **+ Add / manage room bots** in the actions rail): rename it, add and remove bots, and per bot its model, thinking level and permission mode.

### Settings

On wide screens, Settings opens as a large modal overlay over the current view—from the **Settings** button at the bottom of the left sidebar, the command palette, `#/settings` deep links, or `Cmd/Ctrl+,`—with all section tabs in a left rail and a broad content pane beside it. On narrow screens it opens as a full-screen page under **More** with a horizontal chip strip.

Changes autosave: text, number, list, textarea and JSON fields save when they lose focus, and checkboxes, selects, agent pickers, presets and notification event toggles save immediately. Invalid values are blocked from saving and highlighted inline (with an error dot on their tab) so you can fix them in place. **Reload** re-reads `config.json` from disk. A "config error" badge appears if the daemon reports an invalid config file.

| Tab | Contents |
| --- | --- |
| General | Appearance (client-local theme switcher: **System** default, **Light (Sable)**, **Dark (Black-and-Tan)**, syncing in-app icons, loaders, favicons, the PWA manifest and app icon, push notification icons, the macOS Dock icon, and the `.app` bundle's on-disk icon so it persists after quitting); Polling (PR poll interval, at least 30 seconds); Evaluator (agent, model, effort, max budget USD, failed CI log lines) |
| Sessions & Presets | Default agent for New Session (`defaultAgent`); full CRUD manager for `sessionPresets` (name, agent, model, effort and permission mode) |
| Agents | One section per agent combining its CLI/ACP status (with **Install adapter**) and config (command, extra args, ACP adapter override, new-session model and effort); uninstalled agents are truncated by default with a **Configure** toggle |
| Runtime & Mux | Runtime mode and legacy multiplexer; Spawn & concurrency; **Multiplexer power-ups** (Rex, Herdr, hc, tmux) with **Attach** |
| Pull Requests | Watcher rules (ignored authors, failing CI conclusions); New watch defaults (repo roots, model/effort/mode, checkboxes); Prompt templates |
| Routines | Scheduler: enabled, tick interval (10 to 300 seconds), Bun command, session and overlap policy, default model/effort/mode, prompt template |
| Notifications | OS notifications: enabled, method, checkboxes for every daemon-emitted and default event, plus adding/removing custom event keys |
| Remote Hosts | Manage configured SSH tunnel and HTTP(S) remotes, connect/disconnect, edit, delete, or switch active host |
| Daemon & Device | Daemon & app info (host, version, PID, protocol versions, Leash home), plus stored token (Save token, Clear) and [Web Push](#web-push-in-the-pwa) where the platform supports them |
| Shortcuts | Complete reference list of every keyboard shortcut available in the app, grouped by context with platform-aware keycaps |
| JSON | View and edit the full `config.json` directly with live syntax and schema validation, **Format**, **Revert**, **Apply**, and autosave on blur |

List fields take comma-separated values. See [Configuration](#configuration) for every key.

In **Agents**, each agent section shows its inline CLI/ACP readiness (CLI path, version, ACP command, adapter status, install hint, and **Install adapter** when available) together with its CLI command, ACP adapter override, and default model and effort (picked from that agent's [model catalog](#model-effort-and-other-options); Default keeps the agent's own). Agents not installed locally are truncated to a compact summary with a **Configure** toggle to reveal path overrides. In **Runtime & Mux**, **Multiplexer power-ups** lists Rex, Herdr, hc and tmux, whether each is available and embeddable, and its sessions; **Attach** opens the multiplexer, or one of its sessions, in a terminal.

### Remote hosts in the apps

The host switcher (sidebar, wide) or the Hosts view (narrow, under More) lists the local daemon and every configured remote, with **Refresh** and **+ Add host**. See [Remote hosts](#remote-hosts) for how the daemon reaches them.

- **Use host** connects the remote if needed, fetches its token from the local daemon, and switches the whole app to it: all lists are cleared and loaded again, the event stream reconnects, and the switcher shows the remote's name in amber. **Switch to local** (or the palette) goes back.
- **Connect** and **Disconnect** open and close the remote's connection; disconnecting or deleting the active remote switches back to local. **Edit** changes a host (its ID is fixed), **Delete** removes it after a confirmation.
- Each remote shows connected or not, transport, whether it has a token, the remote daemon version, the URL (or SSH target, remote port and local tunnel port), and when connected its session, terminal and PR counts, or its error.
- The add/edit form takes an ID (letters, digits, `.`, `_` and `-`; `local` is reserved), a display name, and a transport: **SSH tunnel** (SSH target such as `me@my-server`, and the remote port, default 47821) or **HTTP(S)** (the daemon URL, for example a Tailscale URL). Authentication is none (the remote runs `--no-auth`), an environment variable holding the token (recommended), or an inline token stored in the config; editing with the inline token left blank keeps the saved one.

The local daemon stores the remote definitions and opens the SSH tunnels; the app then talks to the remote's URL directly with its token. Web Push always stays with the daemon serving the PWA.

### Command palette

Cmd+K on macOS, Ctrl+K elsewhere, opens it from anywhere (also while typing), and the same keys close it. On narrow screens it opens as a sheet from the More sheet. The search matches every word you type against the item's group, title, subtitle and keywords. ↑/↓ move through the list (they wrap), Enter runs the highlighted item, Esc closes it, and hovering highlights an item.

| Group | Items |
| --- | --- |
| Actions | New session, Open approvals (with the pending count), Refresh PRs and tickets, New shell |
| Appearance | Switch theme between **System**, **Light (Sable)** and **Dark (Black-and-Tan)** |
| Views | Go to each view |
| Artifacts | Open Artifacts and recent artifacts, with kind and context |
| Sessions | Every session, with agent, directory, branch and status or approval count |
| Rooms | Every room, with its bots and directory |
| Terminals | Every terminal, with its directory and running or exited |
| Hosts | Switch host / manage remote hosts, Use the local daemon (while a remote is active), Use each other remote |

### Keyboard shortcuts

These are all the shortcuts the UI defines (also listed in **Settings › Shortcuts**). "Cmd/Ctrl" is Cmd on macOS and Ctrl elsewhere.

| Keys | Where | Action |
| --- | --- | --- |
| Cmd/Ctrl+K | Anywhere, also in text fields | Open or close the command palette |
| Cmd/Ctrl+, | Anywhere, also in text fields | Open or close Settings (modal on wide screens, page on narrow screens) |
| Cmd/Ctrl+/ | Wide screens, also in text fields | Collapse or expand the left sidebar (persisted across restarts) |
| Cmd/Ctrl+Shift+/ | Wide screens, also in text fields | Collapse or expand the active view's list rail (persisted per view across restarts) |
| Arrow Up / Arrow Down | Command palette | Move the selection, wrapping at the ends |
| Enter | Command palette | Run the selected item |
| Esc | Command palette, dialogs | Close it |
| Cmd/Ctrl+Enter | Session or room composer | Send the message |
| Arrow Up / Arrow Down | Session composer, while the `/` list is open | Move through the agent's commands |
| Enter or Tab | Session composer, while the `/` list is open | Insert the highlighted `/command` without sending |
| Esc | Session composer, while the `/` list is open | Close the list |
| Shift+Tab | Session prompt box, wide screens | The agent's next permission mode (skips `bypassPermissions`) |
| Arrow Up / Arrow Down | Room composer, while the `@` list is open | Move through the bots |
| Enter or Tab | Room composer, while the `@` list is open | Insert the highlighted `@handle` |
| `j` / `k` | Diff viewer, wide screens (not in a text field, no modifier) | Next or previous file |
| Arrow Down / Arrow Up | Diff viewer file list, wide screens | Next or previous file |
| Tab | Settings › JSON raw editor | Insert two spaces |

There are no shortcuts for switching views; use the palette.

### Swipe gestures

Touch gestures, for phones and tablets. The thresholds are in `packages/ui-kit/src/lib/swipe.ts`.

| Gesture | Where | Effect |
| --- | --- | --- |
| Swipe right | An open session, room, PR, ticket, routine, repo or diff file on narrow screens | Goes back. The page follows your finger and completes after about 28% of the screen width (at least 64 px, at most 110 px), or on a fast flick |
| Swipe right from the left edge (first 36 px) | Fullscreen terminal | Goes back. Only the edge starts it, because the terminal needs the rest of the screen |
| Swipe left | Session chat | Opens the Actions drawer, which follows your finger |
| Swipe right | Actions drawer | Closes it |
| Swipe right on a message | Room chat (not from the first 28 px) | Replies to that message and tags its sender (at 44 px) |
| Swipe down | Image lightbox at 1× | Closes the preview. While zoomed, dragging pans instead |

A swipe only counts as horizontal when it moves clearly more sideways than vertically, so scrolling is not hijacked. A swipe that starts in a text field, in the terminal, or in a horizontally scrolled area is left to that element, except when it starts in the 36 px edge zone. Swipes do nothing while a dialog or sheet is open, except the image lightbox closes on a downward swipe at 1×. In a session or room chat the back swipe is only active on Chat, not on Diff or Term.

### Web Push in the PWA

Settings › This device:

- **Enable push notifications** asks for the notification permission, subscribes the browser with the daemon's VAPID public key, and registers the subscription with the daemon under a label (iOS PWA, Android PWA or Mobile Web). It is unavailable when the browser doesn't support push (on iOS, until the app is on the home screen) or the daemon reports push as disabled.
- When subscribed, the card shows "enabled" and offers **Send test push** (reports how many deliveries were sent, failed or pruned) and **Unsubscribe** (removes the subscription from the daemon and the browser).
- The card shows whether daemon push is ready and how many devices are subscribed.
- A notification shows the daemon's title and body with the active theme's app icon. Tapping it focuses an open Leash window and opens the session or room, or opens the app at the notification's URL.

Subscriptions always go to the daemon serving the PWA, even while a remote host is active.

## Configuration

`$LEASH_HOME/config.json` is created with defaults on first run (`crates/core/src/config.rs`). Keys are camelCase. Missing fields take their defaults, so a partial file is valid, and a v1 `config.json` loads unchanged.

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `runtime` | string | `"embedded"` | Reported in `status`; not otherwise used by the daemon yet |
| `multiplexer` | string | `"rex"` | Legacy; not used by the daemon. See [Multiplexer power-ups](#multiplexer-power-ups) |
| `pollIntervalSec` | integer | `300` | PR poll interval. Minimum 30 |
| `evaluator.agent` | string | `"claude"` | Agent used to evaluate PR activity over ACP (`agy`, `claude`, `codex` or `opencode`) |
| `evaluator.model` | string | `"sonnet"` | Model for `evaluator.agent` from its model catalog; `"default"` keeps the agent's own |
| `evaluator.effort` | string | `"default"` | Thinking level for `evaluator.agent` from its model catalog; `"default"` keeps the agent's own |
| `evaluator.maxBudgetUsd` | number | `0` | Per-evaluation USD cap enforced by Leash via ACP `UsageUpdate` cost; `0` = no cap |
| `evaluator.failedLogLines` | integer | `150` | Lines of failed-run log per check; 0 disables log tails |
| `ignoredAuthors` | string list | `["@me"]` | Case-insensitive logins; `@me` = the authenticated `gh` user for the PR's host |
| `failingConclusions` | string list | `FAILURE`, `ERROR`, `TIMED_OUT`, `CANCELLED`, `ACTION_REQUIRED`, `STARTUP_FAILURE` | Check conclusions and status states that count as failures (case-insensitive) |
| `defaultAgent` | string | `"claude"` | Agent the New Session form starts with: `claude`, `codex`, `agy` or `opencode`; if it isn't ready, the first ready agent is used |
| `sessionPresets` | list | `[]` | Saved New Session combinations, one object per preset with `id`, `name`, `agent`, `model`, `effort` and `mode` (empty model, effort or mode keeps the agent's own choice). At most 24, with unique ids and names (case-insensitive); names are at most 60 characters. Managed in Settings › Sessions & Presets and in the New Session dialog |
| `agents.claude.command` | string | `"claude"` | Claude CLI: runs the evaluator, and is checked by diagnostics |
| `agents.codex.command` | string | `"codex"` | Checked by diagnostics |
| `agents.agy.command` | string | `"agy"` | Checked by diagnostics |
| `agents.opencode.command` | string | `"opencode"` | Checked by diagnostics |
| `agents.<agent>.args` | string list | `[]` | Legacy; not used by the daemon |
| `agents.<agent>.acpCommand` | string list | unset | ACP adapter command and arguments, replacing the [default](#supported-agents). An empty list counts as unset |
| `agents.<agent>.model` / `agents.<agent>.effort` | string | `"default"` / `"default"` | Default model and thinking level for new sessions of that agent, from its [model catalog](#model-effort-and-other-options); `default` keeps the agent's own. A request that sets them wins, and resumed sessions keep theirs |
| `spawn.maxConcurrent` | integer | `0` | Most sessions starting or running at once before PR deliveries wait; 0 = unlimited |
| `spawn.layout` | string | `"leash-tab"` | Legacy; not used by the daemon |
| `spawn.maxPanesPerTab` | integer | `4` | Legacy; not used by the daemon |
| `spawn.busyTimeoutMin` | integer | `60` | Legacy; not used by the daemon |
| `spawn.startTimeoutSec` | integer | `300` | Legacy; not used by the daemon |
| `spawn.sessionName` | string | `"leash"` | Legacy; not used by the daemon |
| `fixPromptTemplate` | string | built-in | Placeholders `{{prUrl}}`, `{{reason}}`, `{{items}}`, `{{sessionId}}`. A `Leash Session ID: <id>` line is appended if the rendered prompt lacks one |
| `introPromptTemplate` | string | built-in | First prompt for a session started with a PR watch. Placeholders `{{prUrl}}`, `{{title}}`, `{{repo}}`, `{{number}}`, `{{cwd}}`, `{{sessionId}}`. A `Leash Session ID: <id>` line is appended if the rendered prompt lacks one |
| `newWatch.onlyMine` | boolean | `true` | PR picker lists only PRs you authored; `false` = any open PR involving you |
| `newWatch.repoRoots` | string list | `["~/work"]` | Scanned two levels deep for the [repos view](#worktree-isolation) |
| `newWatch.model` / `newWatch.effort` | string | `"default"` / `"default"` | Defaults for the watch form in the apps; Settings picks them from Claude Code's [model catalog](#model-effort-and-other-options) |
| `newWatch.agentMode` | string | `"default"` | The permission mode new watch sessions start in (an agent `mode` value); `default` keeps the agent's own |
| `newWatch.startNow` | boolean | `true` | Default for the watch form's "start now" |
| `newWatch.includeExisting` | boolean | `true` | Default for the watch form's "include existing" |
| `routines.enabled` | boolean | `true` | Run [routines](#routines) on their schedules and intervals |
| `routines.tickSec` | integer | `30` | 10 to 300. How often the scheduler checks for due runs |
| `routines.bunCommand` | string | `"bun"` | Bun binary name or path used to execute scripted routines and `bun install` |
| `routines.session` | string | `"new"` | `new` or `reuse` |
| `routines.overlap` | string | `"skip"` | `skip` or `queue`. Validated, but the daemon doesn't use it yet |
| `routines.model` / `routines.effort` | string | `"default"` / `"default"` | Used when `ROUTINE.md` sets none; `default` keeps the agent's own; Settings picks them from Claude Code's model catalog |
| `routines.agentMode` | string | `"default"` | The permission mode routine sessions start in; `default` keeps Claude Code's own |
| `routines.promptTemplate` | string | built-in | Placeholders `{{id}}`, `{{name}}`, `{{description}}`, `{{schedule}}`, `{{slot}}`, `{{dir}}`, `{{cwd}}`, `{{instructions}}`, `{{sessionId}}`. A `Leash Session ID: <id>` line is appended if the rendered prompt lacks one |
| `notifications.enabled` | boolean | `true` | Native OS [notifications](#notifications) |
| `notifications.method` | string | `"auto"` | macOS only. `auto` sends as the desktop app, falling back to `osascript`; `osascript` always uses Script Editor. Any other value (such as the old `terminal-notifier`) means `auto` |
| `notifications.events` | object of booleans | 12 event names, all `true` | `false` turns that event's OS notification off; an event that isn't listed is on. The daemon emits `approvalNeeded`, `elicitationNeeded`, `turnFinished`, `todosCompleted`, `room_human_mention` and `room_handoff_paused`; the other names in the default (`prWatched`, `ticketFound`, `ticketTransitioned`, `ticketDone`, `mergeConflict`, `fixNeeded`, `humanComments`, `routineStarted`, `routineSkipped`, `routineFailed`, `routineInvalid`) aren't emitted yet |
| `remotes` | list | `[]` | [Remote hosts](#remote-hosts), each with the fields below |
| `remotes[].id` / `.name` | string | required | Both must be non-empty when added over the API |
| `remotes[].transport` | string | `"http"` | `http` or `ssh_tunnel` |
| `remotes[].url` | string | unset | `http(s)://` URL, required for `http` |
| `remotes[].sshTarget` | string | unset | SSH destination such as `me@my-server`, required for `ssh_tunnel` |
| `remotes[].remotePort` | integer | `47821` | The remote daemon's loopback port, for `ssh_tunnel` |
| `remotes[].token` | string | unset | Bearer token for that host |
| `remotes[].tokenEnv` | string | unset | Environment variable holding the token; wins over `token` |
| `publicUrl` | string | `""` | Public base URL this daemon is reachable at, used to build absolute artifact URLs on publish (for example `https://dev-vps.tailfd4916.ts.net:8449`, or a subpath). Empty uses the daemon's loopback listener (`http://127.0.0.1:<port>`) or relative `/artifacts/<id>`. Must be empty or `http(s)://…` with a host; whitespace, query strings and fragments are rejected and trailing `/` is trimmed |
| `artifacts.maxTextBytes` | integer | `10485760` (10 MiB) | Maximum size of an `html` or `markdown` artifact. Range 1 byte to 2 GiB |
| `artifacts.maxImageBytes` | integer | `26214400` (25 MiB) | Maximum size of an `image` artifact. Range 1 byte to 2 GiB |
| `artifacts.maxVideoBytes` | integer | `209715200` (200 MiB) | Maximum size of a `video` artifact. Range 1 byte to 2 GiB |
| `artifacts.maxFileBytes` | integer | `52428800` (50 MiB) | Maximum size of a `file` artifact. Range 1 byte to 2 GiB |
| `plugins.tailscale.enabled` | boolean | `false` | Autostart the opt-in [Tailscale sidecar plugin](#sidecar-plugins-and-tailscale-device) when the daemon starts (requires `plugins.tailscale.hostname` and the installed plugin binary) |
| `plugins.tailscale.hostname` | string | `""` | User-chosen Tailscale device hostname (DNS label: 1–63 ASCII letters, digits or `-`, not starting/ending with `-`). Required when `plugins.tailscale.enabled` is `true` |
| `plugins.tailscale.allowedUsers` | string list | `[]` | Additional tailnet user logins permitted beyond the device owner (at most 64 entries, no whitespace or commas) |

**Saving and reloading:**
- `PUT /api/config` (the apps' settings) validates the new config, writes it through a temporary file and applies it.
- After editing the file by hand, run `leash reload`. The daemon doesn't watch the file.
- An invalid file (bad JSON or a value that fails validation) on reload is reported in `status`, and the daemon keeps the config it has.
- Loops read the config each cycle: a new poll interval applies after the current wait, other settings from the next poll, tick or delivery. Agent sessions pick up adapter and notification settings when their worker starts.

## Data on disk

Everything lives in `~/.config/leash/`, or in `$LEASH_HOME` if that's set.

| Path | Contents |
| --- | --- |
| `config.json` | Settings |
| `leash.db` | SQLite database (WAL mode) |
| `leash.sock` | Daemon socket (0600) |
| `leash.pid` | Daemon PID |
| `leash.log` | Daemon log, when the daemon isn't run in a terminal |
| `daemon-connection.json` | Loopback URL, token and PID of the running daemon (0600); removed on shutdown |
| `vapid.json` | Web Push VAPID keys (0600) |
| `eval/` | Working directory for evaluator calls |
| `routines/<id>/` | Your [routines](#routines), one directory each (`ROUTINE.md` or `routine.toml` + `routine.ts`/`routine.js`) |
| `.runtime/` | Auto-materialized Bun runner (`runner.ts`) and ambient TypeScript types (`leash.d.ts`) |
| `bots/<slug>.md` | Global [bot](#bots) files |
| `worktrees/` | [Isolated worktrees](#worktree-isolation) created for sessions |
| `artifacts/` | [Artifacts](#artifacts) stored as `<id>.<ext>` (`0750` directory, `0640` files) |
| `plugins/<id>/` | Opt-in [sidecar plugins](#sidecar-plugins-and-tailscale-device) (`leash-plugin-tailscale`, `manifest.json` and `state/`, `0700`) |

Bot files can also live in a repository at `.leash/bots/<slug>.md`.

Database tables (`crates/core/src/db.rs`, versioned migrations in `meta.schema_version`; a v1 database is upgraded in place):

| Table | Holds |
| --- | --- |
| `prs` | One row per PR, retained after close/merge: URL, title, agent, active watcher session, directory, registration and last check time, poll/fix status, reason, mergeable state, base branch, evaluator cost, GitHub lifecycle (`pr_lifecycle`, `closed_at`) and `watch_paused` |
| `projects` | Local project: title, description, `status` (`open`/`completed`/`canceled`), timestamps |
| `artifacts` | Agent-published artifacts: id, title, kind, MIME type, stored/original filename, size, SHA-256, agent, nullable session/room/project links (`ON DELETE SET NULL`) with title snapshots, creation time |
| `seen_items` | Item IDs already handled, per PR |
| `pending_items` | Flagged items waiting for delivery, with the evaluator's reason |
| `sessions` | Per session: agent, runtime, directory, title and who gave it (`title_source`), state, paused, the agent's permission mode (`mode`; `permission_mode` is no longer used), model, effort, native ACP session id, worktree, whether you started it by hand, usage, config options, evaluator cost, last error, Project link (`project_id`, `project_origin`) and `archived_at` |
| `session_prs` | M:N links between sessions and PRs (the source of truth for a Project's PRs) |
| `acp_events` | Each session's timeline |
| `approvals` | Permission requests and how they were answered |
| `events` | Per-PR history, trimmed to the newest 50 |
| `human_comments` | Human comments per PR: author, body, location, URL, resolved on GitHub, resolved by you, and the draft (summary, change, reply, who wrote it, when) |
| `routines` | One row per routine seen: directory, name, when it was first seen, the latest scheduled time run, the latest run's session, status, reason |
| `routine_runs` | The newest 20 runs per routine, including trigger, sessions and captured console logs |
| `routine_kv` | Per-routine persistent JSON key-value store (`ctx.kv`) |
| `routine_items` | Tracked items created by scripted routines (`ctx.items`; legacy `tickets` rows are copied here under `jira-tickets`) |
| `bots`, `rooms`, `room_members`, `room_messages` | Bots, rooms (with Project link and `archived_at`), members with their session and read position, and room history |
| `push_subscriptions` | Web Push subscriptions |
| `terminals` | Reserved; terminals aren't persisted yet |

The database is open for inspection, for example `sqlite3 ~/.config/leash/leash.db 'select id, last_status from prs'`. Write to it only while the daemon is stopped.

## Agent skill

`skills/leash/SKILL.md` is built into the `leash` binary. It tells agents when to hand off a PR, the `watch`, `unwatch`, `resume`, `list`, `project`, `check`, `comments`, `draft` and `status` syntax, how their identity is detected, what to expect when Leash sends them feedback, how to record a draft for each human comment, and the Projects rules (automatic Project association on `watch`, `unwatch` as a pause, never detaching with `--yes` without user confirmation, and confirming before `--reopen` on completed/canceled Projects). `leash skill install` writes it to `~/.claude/skills/leash/`, `~/.codex/skills/leash/`, `~/.config/opencode/skills/leash/` and `~/.gemini/config/skills/leash/`; `leash skill show` prints it.

## Known limits

- **Session queues and room turns are in memory:** queued prompts, pending approvals, pending questions, a room's turn queue and a paused hand-off are lost when the daemon stops. PR items waiting in `pending_items` are kept.
- **No "agent finished" signal for PRs:** a PR stays `fix_running` after the agent's turn ends, until a later poll finds new activity.
- **Background sessions ask for permission:** PR, ticket and routine sessions start in `ask` mode, so they wait at their first tool request until you answer or change the mode.
- **Human comments:** deleted comments aren't dropped and edits don't update the stored body.
- **Projects (v1):** local-first only — no local tickets and no ticket or worktree-reporting CLI commands (third-party links are planned for a later phase), and Projects cannot be physically deleted.
- **Artifacts (v1):** no inline PDF viewer, no M:N project links and no automatic expiry/TTL; SVG files are download-only and always served as attachments.
- **Jira:** a ticket whose session failed to start stays `spawn_failed`; it isn't retried. Deleting its row (with the daemon stopped) is the only way to have Leash pick it up again. A ticket whose PR was closed unmerged isn't moved to review again by a new hand-off.
- **Routines:** `routines.overlap` and `spawn.maxConcurrent` don't apply to routines, a manual run isn't refused while the previous run is busy, and a run that failed to start is tried again on every tick for the rest of the day.
- **Rooms:** turns are always serial; the room's `concurrency_mode` and a bot's `can_edit` are stored but not enforced.
- Only the default `gh` account is used for each host.
- Webhooks, launch at login and Windows are not supported.
