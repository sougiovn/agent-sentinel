---
name: leash
description: Hand off GitHub pull requests to Leash so it watches them for new review comments, failing checks and merge conflicts, and resumes this agent session to fix them. Also manages local Leash projects that group sessions, rooms and PRs. Use after opening or pushing a PR when you want follow-up review feedback handled automatically, or when the user says "watch this PR", "hand off to leash", "monitor my PRs", asks what Leash is watching, or asks to organize/track work in a project.
---

# Leash

Leash is a background daemon that polls PRs, uses a cheap Claude model to decide whether new comments or failing checks need work, and then sends **this** agent session a prompt with the details. It resumes the session itself over the Agent Client Protocol (ACP), in the same working directory, and the user follows it in the Leash desktop app or the mobile PWA. A merge conflict with the base branch always resumes the session, once per head commit: bring the base into the PR branch, resolve the conflicts, run the tests and push.

## Hand off PRs

Run from the repository directory the PR belongs to:

```sh
leash watch <pr> [<pr>...]
```

`<pr>` is a PR URL (`https://github.com/owner/repo/pull/123`) or `owner/repo#123`.

Leash detects who you are from your environment:

- Claude Code: `$CLAUDE_CODE_SESSION_ID` → agent `claude`
- Codex: `$CODEX_THREAD_ID` → agent `codex`
- A terminal Leash opened: `$LEASH_SESSION_ID`
- Working directory: the current directory (the session is resumed there)

Override when needed: `--agent claude|codex|opencode|agy`, `--session <id>`, `--cwd <dir>`. If the command says it can't detect your session, pass `--agent` and `--session` explicitly.
Existing comments and checks are treated as already seen; pass `--include-existing` to evaluate them now. An existing merge conflict is not: it's delivered on the first poll.

If the daemon isn't running, `leash watch` starts it. If you run in a sandbox, the daemon's socket `~/.config/leash/leash.sock` must be allowed; if the command can't connect, tell the user rather than working around it.

## Other commands

| Command | What it does |
| --- | --- |
| `leash list [--scope active\|paused\|closed\|all] [--all]` | PRs being watched (default `active`), with lifecycle and watcher state |
| `leash unwatch <pr>` | Pause watching a PR, keeping its history and last known status |
| `leash resume <pr> [--session <id>] [--include-existing]` | Resume a paused PR after checking its live GitHub state |
| `leash project list [--status open\|completed\|canceled]` | Local projects and their counts |
| `leash project create <title> [--description <text>] [--from-session <id> \| --from-room <id>]` | Create a project, optionally from an existing session or room |
| `leash project show [<id>]` | Project summary, sessions/rooms, PRs, repos and attention items (infers the current session's project when `<id>` is omitted) |
| `leash project update <id> [--title <text>] [--description <text>] [--status open\|completed\|canceled]` | Update a project |
| `leash project attach <id> [--session <id> \| --room <id>] [--reopen]` | Attach an existing session or room (defaults to the current session) |
| `leash project detach <id> [--session <id> \| --room <id>] [--yes]` | Detach an `attached` session or room after reading the detach preview |
| `leash check [<pr>]` | Poll now instead of waiting for the interval |
| `leash comments <pr>` | Human comments on the PR, whether they're resolved, and their drafts |
| `leash draft <pr> <item-id> --summary … --change … --reply …` | Record a draft for a human comment (see below) |
| `leash artifact publish [--file <path> \| -] [--kind html\|markdown\|image\|video\|file] [--title <text>] [--session <id>] [--room <id>] [--project <id>] [--filename <name>] [--agent <name>] [--json]` | Publish a hosted artifact (HTML, Markdown, image, video or file) and print its URL |
| `leash artifact list [--kind <kind>] [--agent <name>] [--session <id>] [--room <id>] [--project <id>] [-q <text>] [--limit <n>] [--json]` | List published artifacts with sizes and total disk usage |
| `leash artifact show <id> [--json]` | Show an artifact's metadata and URL |
| `leash artifact delete <id>` | Delete an artifact from disk and history |
| `leash status` | Daemon status |
| `leash routines [check \| run <id> \| install [<id>]]` | Inspect, validate, run, or install npm deps for routines |
| `leash start` | Start the daemon in the background |

If a routine (such as a Jira ticket routine) started you and the prompt says to hand off your PR, run `leash watch <pr-url> --session <id>` from this same session once the PR is open.

## Projects

Projects are local groups above Leash sessions. A project (`open`, `completed` or `canceled`) aggregates sessions and rooms (rooms count as one session), their PRs — including paused, merged and closed history — and repos discovered from the working directories and PRs.

Behaviour rules for agents:

- `leash watch <pr>` automatically associates the PR with the current session's project (and attaches nothing new if the session is already in one). In an agent without reliable per-session environment variables (for example Antigravity, OpenCode or a room bot, where one adapter process serves many sessions), pass `--session <id>` explicitly.
- `leash unwatch <pr>` **pauses** the watcher (`watch_paused`) and keeps the PR and its last known status in project history; it does not delete data. Use `leash resume <pr>` to resume a paused watcher — both `watch` and `resume` check the PR's live state on GitHub. Closed or merged PRs are retained automatically, cannot be re-watched while merged/closed, and are never polled again; if the PR is reopened on GitHub, `watch`/`resume` can pick it up again.
- **Never run `leash project detach ... --yes` without explicit user confirmation.** First run the detach (or preview) command without `--yes`; it lists the exact PRs and artifacts that will lose their link to the project (artifacts leave the project view; their files are not deleted). Show that list to the user and only pass `--yes` after they confirm. Sessions or rooms created *in* a project (`project_origin = created`) cannot be detached; only `attached` ones can.
- When creating a session in or attaching a session/room to a `completed` or `canceled` project, the daemon refuses with `project_not_open`. Confirm with the user first, then pass `--reopen` (which reopens the project to `open`).
- Completing or canceling a project does not stop its active sessions. Closing a session or room that belongs to a project archives it as a read-only history node instead of deleting it.
- `leash project show` with no `<id>` uses the current session from `$LEASH_SESSION_ID` / `$CLAUDE_CODE_SESSION_ID` / `$CODEX_THREAD_ID` and prints the project's sessions/rooms, PRs with lifecycle and paused state, repos, and its attention panel (pending approvals, agent questions and open/drafted human PR comments).
- Use `leash list --scope paused` or `leash list --all` to see paused and retained PR history instead of only active watchers.
- There are no local ticket or worktree-reporting commands in v1.

## Artifacts

Leash hosts artifacts (HTML pages, Markdown reports, images, videos and generic files) on the daemon and gives each one a capability URL. Publish with `leash artifact publish` and **always return the clickable URL it prints to the user** in your reply.

```sh
leash artifact publish --file report.html --kind html --title "Q4 report"
leash artifact publish --file notes.md --kind markdown
leash artifact publish --file chart.png --kind image
leash artifact publish --file demo.mp4 --kind video
leash artifact publish --file bundle.zip --kind file
cat report.html | leash artifact publish --kind html --title "Inline report"   # `--file -` or omitted reads stdin
```

- Kinds: `html` (self-contained HTML/CSS/JS), `markdown` (rendered GFM), `image` (PNG, JPEG, WebP or GIF), `video` (MP4 with H.264/AAC recommended, or WebM; streamed with Range support), and `file` (anything else, download-only — including SVG and PDF). Pass image files directly to `leash artifact publish` — **never base64-encode images inside HTML** or inline payloads when the native image/video kind applies.
- `--format` is an alias for `--kind`; if omitted, Leash infers the kind from the filename or content and the title from the Markdown `# heading`, HTML `<title>` or filename stem. `--file -` or no `--file` reads the payload from stdin.
- **Link the artifact to its context explicitly**: pass `--session <id>`, `--room <id>` or `--project <id>`. In a Leash PTY session these are detected from the environment (`$LEASH_SESSION_ID`, `$CLAUDE_CODE_SESSION_ID`, `$CODEX_THREAD_ID`), but in shared ACP sessions or rooms (OpenCode, Antigravity, room bots) there is no per-session env var: use the exact IDs from the prompt (`Leash Session ID: ...` in PR intro/fix and routine prompts; custom templates without `{{sessionId}}` still get a `Leash Session ID:` line appended; rooms also include `Room ID: ...`, `Leash Session ID: ...` in `<room_context>`). Never guess by working directory. When nothing is detected and no ID is passed, the command warns that the artifact is being published unlinked; passing an unresolved `--session` or `--room` also warns after publishing.
- `leash artifact list` shows published artifacts (filter with `--session`, `--room`, `--project`, `--kind`, `--agent`, `-q`, `--limit`) including sizes and total disk usage; `leash artifact show <id>` shows metadata and URL; `leash artifact delete <id>` removes one. `publish`, `list` and `show` accept `--json`.
- Artifacts survive session, room and project deletion or archiving; detaching a session/room/project only removes the artifact from that project view.

## When Leash resumes you

You'll receive a prompt listing the PR items that need work: comment author (`user.login`, `user.type`), body, file/line, or failing check with a log tail. Follow its instructions: fix, commit, push. Only reply to bot comments. Never reply to, react to or resolve human comments; the user answers them.

## Human comments: record a draft

For every human comment in the prompt (`(human)` after the author), once you've dealt with it, tell Leash what happened so the user can review it in Leash and post the reply themselves:

```sh
leash draft <pr> <item-id> \
  --summary "<what the comment asks>" \
  --change "<what you changed, with the commit, or why you changed nothing>" \
  --reply "<a reply the user can post as is>"
```

- `<item-id>` is the bracketed id from the prompt, like `inline:123`, `issue:456` or `review:789`.
- Write the reply as the user, addressed to the reviewer. Keep it short.
- Run it again to replace a draft. Bot comments don't need one.

Merged or closed PRs are kept automatically with their watcher paused (they stay in project history, are no longer polled, and cannot be re-watched while merged or closed). `leash unwatch <pr>` pauses a watcher the same way; `leash resume <pr>` resumes it after checking the PR's live GitHub state.
