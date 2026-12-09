# Routines Guide

Sentinel automates recurring work and external stimuli with **routines** under `$SENTINEL_HOME/routines/<id>/` (default `~/.config/sentinel/routines/`). Each routine can be:

- **Markdown (`ROUTINE.md`)**: YAML frontmatter with a cron `schedule` plus instructions for an agent session.
- **Scripted Bun app (`routine.toml` + `routine.ts` or `routine.js`)**: a full [Bun](https://bun.sh) TypeScript/JavaScript app with optional `package.json`, npm/Git packages, and local helper modules — running on a cron schedule, a polling interval, or in reaction to Sentinel and custom routine events.

---

## Runtime, TypeScript & npm packages

Scripted routines run in **Bun** (`routines.bunCommand` in `config.json`, default `"bun"`):

- Write your entrypoint as **`routine.ts`** or **`routine.js`**, alongside any local modules (`./jira.ts`, `./helpers.ts`, etc.).
- Use standard ESM exports (`export async function onRun(ctx)`, `export async function onEvent(event, ctx)`) and full Bun/Node/Web APIs (`fetch`, `Bun.spawn`, `Bun.$`, `process.env`, `node:fs`, etc.).
- **npm & shared team packages:** each routine directory can have its own `package.json`. Install dependencies from npm, a Git repo, or a local path just like any Bun app:
  ```sh
  cd ~/.config/sentinel/routines/oncall-incident-io
  bun add zod github:my-org/sentinel-incident-io-helper
  # or install dependencies for one or all routines via Sentinel:
  sentinel routines install oncall-incident-io
  sentinel routines install
  ```
  If a routine has a `package.json` without `node_modules`, Sentinel also runs `bun install` automatically before executing or checking it.
- **Editor types:** the daemon materializes ambient TypeScript definitions at `$SENTINEL_HOME/.runtime/sentinel.d.ts` (covering `ctx` and `sentinel`).

---

## Routine formats

Each routine lives in a lower kebab-case directory under `$SENTINEL_HOME/routines/<id>/`. Hidden directories are ignored, and the directory is rescanned automatically on every tick and list request.

### 1. Markdown routine (`ROUTINE.md`)

Best when you just want an agent to run instructions on a cron schedule:

```md
---
name: Morning digest
description: PRs waiting on me
schedule: "0 8 * * 1-5"
model: sonnet
effort: low
cwd: ~/work
enabled: true
---
List the PRs where my review is requested and summarise each one.
```

### 2. Scripted routine (`routine.toml` + `routine.ts` or `routine.js`)

Best when you want to poll an API or CLI, use npm packages, deduplicate state, decide whether to open an agent session, track items in Sentinel's UI, or react to Sentinel / routine events.

#### `routine.toml` reference

```toml
name = "On-call incident.io"
description = "Poll incident.io every minute and open an investigation session for new incidents"
enabled = true

# Triggers (set one or more, or omit all for a manual-only routine)
interval_sec = 60                     # polling interval in seconds (minimum 10)
# schedule = "*/5 * * * *"            # 5-field local-time cron (or @hourly, @daily, ...)
events = ["pr.merged"]                # Sentinel or custom routine events that invoke onEvent()

timeout_sec = 60                      # hard execution timeout in seconds (default: 60, minimum: 1)
cwd = "~/work"                        # default working directory for created sessions

# Events this routine is allowed to emit via sentinel.emit(name, payload)
[emits]
"incident.detected" = { description = "Emitted when a new incident is found" }
"incident.resolved" = "Emitted when an active incident closes"

# Arbitrary routine-specific settings, exposed as `ctx.config`
[config]
agent = "claude"
model = "default"
effort = "default"
minSeverity = "minor"
```

#### `routine.ts` / `routine.js` hooks

- Export `export async function onRun(ctx)` for scheduled (`schedule`), polling (`interval_sec`), and manual (`sentinel routines run <id>`) runs.
- Export `export async function onEvent(event, ctx)` for events listed in `events = [...]`.
- `console.log`, `console.warn`, and `console.error` output is captured per run and shown in the UI and CLI.

---

## Complete example: Jira ticket polling (`jira-tickets`)

This self-contained example polls labelled Jira tickets via the Atlassian CLI (`acli`), spawns an agent session for each new ticket, tracks tickets in `ctx.items`, emits `ticket.picked` / `ticket.done` for downstream routines, and transitions tickets automatically when PRs are watched, merged, or closed.

1. Log in to the Atlassian CLI:
   ```sh
   acli jira auth login
   ```
2. Create `~/.config/sentinel/routines/jira-tickets/` with the three files below (`routine.toml`, `jira.ts`, and `routine.ts`). If you want to share `jira.ts` across routines or with your team, put it in a Git repo and add it to `package.json` with `bun add github:<org>/<repo>`.
3. Validate and test it:
   ```sh
   sentinel routines check
   sentinel routines run jira-tickets
   ```

> **Upgrading from an older Sentinel version:** database migration 19 copies any legacy rows from the old `tickets` table into `routine_items` under the routine ID `jira-tickets`, so naming your routine `jira-tickets` preserves previously tracked tickets and avoids re-picking them.

### `$SENTINEL_HOME/routines/jira-tickets/routine.toml`

```toml
name = "Jira Tickets"
description = "Poll labelled Jira tickets via acli, start agent sessions, and transition tickets across PR lifecycle events"
enabled = true
interval_sec = 600
timeout_sec = 60
cwd = "~/work"
events = ["pr.watched", "pr.merged", "pr.closed"]

[emits]
"ticket.picked" = { description = "Emitted when a new Jira ticket is picked up and an agent session is started" }
"ticket.done" = { description = "Emitted when a tracked Jira ticket reaches a final status" }

[config]
command = "acli"
label = "sentinel"
statuses = ["To Do", "In Progress"]
agent = "claude"
model = "default"
effort = "default"
agentMode = "default"
mode = "pr-watch"
transitionTo = "In Progress"
reviewStatus = "In Review"
mergedStatus = "Done"
closedStatus = "In Progress"
finalStatuses = ["Done", "CANCELED"]
promptTemplate = """Sentinel started this session to work on the Jira ticket {{key}}: {{summary}}
{{url}}

Ticket description:
{{description}}

Where to work:
- You are in {{cwd}}, which holds the user's local repositories. Work out from the ticket which repository it belongs to and work there.
- If you are not sure which repository to use, or it isn't available locally, stop and ask the user for instructions. Don't guess and don't clone without asking.

What to do:
{{modeInstructions}}

Rules:
- Never reply to, react to, or resolve comments written by humans."""
```

### `$SENTINEL_HOME/routines/jira-tickets/jira.ts`

```ts
export interface JiraTicket {
  key: string;
  summary: string;
  status: string;
  description: string;
  url: string;
}

export interface JiraOpts {
  command?: string;
  site?: string;
}

export function jqlString(s: string): string {
  return '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

export function ticketJql(label: string, statuses: string[]): string {
  const st = (statuses || []).map(jqlString).join(", ");
  return `assignee = currentUser() AND labels = ${jqlString(label)} AND status IN (${st}) ORDER BY created ASC`;
}

export function keysJql(keys: string[]): string {
  const ks = (keys || []).map(jqlString).join(", ");
  return `key IN (${ks})`;
}

export function adfToText(node: any): string {
  if (node == null) return "";
  if (typeof node === "string") return node;
  if (typeof node !== "object") return String(node);

  const nodeType = node.type || "";
  if (nodeType === "text") {
    const text = node.text || "";
    const marks = Array.isArray(node.marks) ? node.marks : [];
    const link = marks.find((m: any) => m && m.type === "link" && m.attrs && m.attrs.href);
    const href = link ? link.attrs.href : null;
    if (href && href !== text) return `${text} (${href})`;
    return text;
  }
  if (nodeType === "hardBreak") return "\n";
  if (nodeType === "inlineCard" || nodeType === "blockCard" || nodeType === "embedCard") {
    return (node.attrs && node.attrs.url) || "";
  }
  if (nodeType === "mention") return (node.attrs && node.attrs.text) || "";
  if (nodeType === "emoji") return (node.attrs && (node.attrs.text || node.attrs.shortName)) || "";
  if (nodeType === "rule") return "---\n";

  const children = Array.isArray(node.content) ? node.content.map(adfToText).join("") : "";
  if (nodeType === "listItem") return `- ${children.trimEnd()}\n`;
  if (
    nodeType === "paragraph" ||
    nodeType === "heading" ||
    nodeType === "codeBlock" ||
    nodeType === "blockquote"
  ) {
    return `${children}\n`;
  }
  return children;
}

function browseUrl(selfLink: string | undefined, key: string, site: string | null): string {
  if (site) {
    const cleaned = String(site).replace(/^https?:\/\//, "").replace(/\/+$/, "");
    return `https://${cleaned}/browse/${key}`;
  }
  if (selfLink) {
    const host = String(selfLink).replace(/^https?:\/\//, "").split("/")[0];
    if (host) return `https://${host}/browse/${key}`;
  }
  return key;
}

async function runCmd(cmd: string, args: string[]) {
  const proc = Bun.spawn([cmd, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

export async function authSite(opts?: JiraOpts): Promise<string | null> {
  const res = await runCmd(opts?.command || "acli", ["jira", "auth", "status"]);
  if (res.code !== 0) return null;
  const m = res.stdout.match(/^\s*Site:\s*(\S+)/m);
  return m ? m[1] : null;
}

export async function search(jql: string, opts?: JiraOpts): Promise<JiraTicket[]> {
  const res = await runCmd(opts?.command || "acli", [
    "jira",
    "workitem",
    "search",
    "--jql",
    jql,
    "--fields",
    "key,summary,status,description",
    "--paginate",
    "--json",
  ]);
  if (res.code !== 0) {
    throw new Error(`acli search failed: ${(res.stderr || res.stdout).trim()}`);
  }
  const site = opts?.site || (await authSite(opts));
  const trimmed = res.stdout.trim();
  if (!trimmed) return [];
  const val = JSON.parse(trimmed);
  const issues = Array.isArray(val) ? val : Array.isArray(val.issues) ? val.issues : [];
  return issues
    .filter((issue: any) => issue && issue.key)
    .map((issue: any) => {
      const f = issue.fields || {};
      const status =
        typeof f.status === "string"
          ? f.status
          : f.status && typeof f.status.name === "string"
            ? f.status.name
            : "";
      return {
        key: issue.key,
        summary: f.summary || "",
        status,
        description: f.description != null ? adfToText(f.description).trim() : "",
        url: browseUrl(issue.self, issue.key, site),
      };
    });
}

export async function transition(key: string, status: string, opts?: JiraOpts) {
  const res = await runCmd(opts?.command || "acli", [
    "jira",
    "workitem",
    "transition",
    "--key",
    key,
    "--status",
    status,
    "--yes",
  ]);
  if (res.code !== 0) {
    throw new Error(`acli transition failed: ${(res.stderr || res.stdout).trim()}`);
  }
  return { ok: true, key, status };
}
```

### `$SENTINEL_HOME/routines/jira-tickets/routine.ts`

```ts
import * as jira from "./jira.ts";

function truncate(text: string | undefined, maxChars: number): string {
  if (!text) return "";
  return text.length > maxChars ? text.slice(0, maxChars) + "\n…(truncated)" : text;
}

function renderPrompt(cfg: Record<string, any>, ticket: jira.JiraTicket, cwd: string, sessionId: string): string {
  const mode = cfg.mode || "pr-watch";
  let modeInstructions: string;
  if (mode === "pr") {
    modeInstructions =
      "- Implement the ticket on a new branch, commit, push, and open a pull request that links the ticket.\n- Then stop and tell the user the PR is ready.";
  } else if (mode === "plan") {
    modeInstructions =
      "- Explore the code and write an implementation plan for the ticket.\n- Then stop and wait for the user to approve the plan. Don't change code before they do.";
  } else {
    modeInstructions =
      `- Implement the ticket on a new branch, commit, push, and open a pull request that links the ticket.\n` +
      `- Then hand the PR to Sentinel from this session: \`sentinel watch <pr-url> --session ${sessionId}\`. Sentinel moves the ticket to review and will resume this session with review comments and failing checks. Don't change the ticket's status yourself.`;
  }

  const desc =
    ticket.description && ticket.description.trim()
      ? truncate(ticket.description.trim(), 8000)
      : "(empty)";

  const template =
    cfg.promptTemplate ||
    "Work on Jira ticket {{key}}: {{summary}}\n{{url}}\n\n{{description}}\n\n{{modeInstructions}}";

  return template
    .replaceAll("{{key}}", ticket.key)
    .replaceAll("{{url}}", ticket.url || "")
    .replaceAll("{{summary}}", ticket.summary || "")
    .replaceAll("{{description}}", desc)
    .replaceAll("{{cwd}}", cwd)
    .replaceAll("{{modeInstructions}}", modeInstructions)
    .replaceAll("{{sessionId}}", sessionId);
}

function pref(val: unknown): string | null {
  const v = String(val || "").trim();
  return v && v !== "default" ? v : null;
}

export async function onRun(ctx: any) {
  const cfg = ctx.config || {};
  const jiraOpts = cfg.command ? { command: cfg.command } : undefined;
  const label = cfg.label || "sentinel";
  const statuses =
    Array.isArray(cfg.statuses) && cfg.statuses.length > 0 ? cfg.statuses : ["To Do", "In Progress"];
  const cwd = ctx.routine.cwd || cfg.cwd || "~/work";

  const jql = jira.ticketJql(label, statuses);
  const found = await jira.search(jql, jiraOpts);
  console.log(`Jira search returned ${found.length} ticket(s)`);

  const returnedKeys = new Set<string>();
  const picked: string[] = [];

  for (const ticket of found) {
    returnedKeys.add(ticket.key);
    const existing = await ctx.items.get(ticket.key);
    if (existing) continue;

    try {
      const session = await sentinel.sessions.create({
        agent: cfg.agent || "claude",
        cwd,
        title: `${ticket.key}: ${ticket.summary}`,
        mode: pref(cfg.agentMode),
        model: pref(cfg.model),
        effort: pref(cfg.effort),
      });

      await ctx.items.upsert({
        key: ticket.key,
        title: ticket.summary || ticket.key,
        url: ticket.url,
        status: "queued",
        session_id: session.id,
        cwd: session.cwd,
      });

      const prompt = renderPrompt(cfg, ticket, session.cwd, session.id);
      await sentinel.sessions.sendPrompt(session.id, prompt);

      const transitionTo = cfg.transitionTo || "";
      if (transitionTo && ticket.status.toLowerCase() !== transitionTo.toLowerCase()) {
        try {
          await jira.transition(ticket.key, transitionTo, jiraOpts);
          await ctx.items.setStatus(ticket.key, "started", null);
        } catch (err) {
          await ctx.items.setStatus(ticket.key, "transition_failed", String(err));
        }
      } else {
        await ctx.items.setStatus(ticket.key, "started", null);
      }

      await sentinel.notify({
        event: "routineNotification",
        title: `Jira: ${ticket.key}`,
        body: ticket.summary || ticket.key,
        session_id: session.id,
        link: `session/${encodeURIComponent(session.id)}`,
      });

      await sentinel.emit("ticket.picked", {
        key: ticket.key,
        summary: ticket.summary,
        url: ticket.url,
        session_id: session.id,
      });

      picked.push(ticket.key);
      console.log(`Picked up ${ticket.key} -> session ${session.id}`);
    } catch (err) {
      await ctx.items.upsert({
        key: ticket.key,
        title: ticket.summary || ticket.key,
        url: ticket.url,
        status: "spawn_failed",
        reason: String(err),
        cwd,
      });
      console.error(`Failed starting session for ${ticket.key}: ${err}`);
    }
  }

  // Check tracked non-done items that did not appear in the search for final statuses.
  const tracked = await ctx.items.list({ includeDismissed: true });
  const missing = tracked
    .filter((item: any) => item.status.toLowerCase() !== "done" && !returnedKeys.has(item.item_key))
    .map((item: any) => item.item_key);

  if (missing.length > 0) {
    const finalStatuses = (
      Array.isArray(cfg.finalStatuses) ? cfg.finalStatuses : ["Done", "CANCELED"]
    ).map((s: unknown) => String(s).toLowerCase());
    try {
      const checkJql = jira.keysJql(missing);
      const refreshed = await jira.search(checkJql, jiraOpts);
      for (const ticket of refreshed) {
        if (finalStatuses.includes(String(ticket.status || "").toLowerCase())) {
          await ctx.items.setStatus(ticket.key, "done", `Jira status: ${ticket.status}`);
          const row = tracked.find((r: any) => r.item_key === ticket.key);
          if (row && row.pr_id) {
            await sentinel.prs.unwatch(row.pr_id);
          }
          await sentinel.emit("ticket.done", {
            key: ticket.key,
            status: ticket.status,
            session_id: row ? row.session_id : null,
          });
          console.log(`Marked ${ticket.key} done (Jira status: ${ticket.status})`);
        }
      }
    } catch (err) {
      console.warn(`Failed checking final statuses: ${err}`);
    }
  }

  return { picked };
}

export async function onEvent(event: any, ctx: any) {
  const cfg = ctx.config || {};
  const jiraOpts = cfg.command ? { command: cfg.command } : undefined;
  const payload = event.payload || {};

  if (event.type === "pr.watched" && payload.session_id && payload.pr_id) {
    const item = await ctx.items.findBySession(payload.session_id);
    if (!item || item.pr_id) return;

    await ctx.items.linkPr(item.item_key, payload.pr_id);
    const reviewStatus = cfg.reviewStatus || "";
    if (reviewStatus) {
      try {
        await jira.transition(item.item_key, reviewStatus, jiraOpts);
        await ctx.items.setStatus(item.item_key, "in_review", `PR: ${payload.pr_id}`);
      } catch (err) {
        await ctx.items.setStatus(item.item_key, "transition_failed", String(err));
      }
    }
    return;
  }

  if (
    (event.type === "pr.merged" || event.type === "pr.closed") &&
    payload.session_id &&
    payload.pr_id
  ) {
    const item = await ctx.items.findBySession(payload.session_id);
    if (!item || item.pr_id !== payload.pr_id) return;

    const merged = event.type === "pr.merged";
    const target = merged ? cfg.mergedStatus || "" : cfg.closedStatus || "";
    if (target) {
      try {
        await jira.transition(item.item_key, target, jiraOpts);
      } catch (err) {
        console.warn(`Failed transitioning ${item.item_key} to ${target}: ${err}`);
      }
    }
    await ctx.items.setStatus(
      item.item_key,
      merged ? "done" : "started",
      merged ? `PR merged: ${payload.pr_id}` : `PR closed: ${payload.pr_id}`,
    );
    if (merged) {
      await sentinel.emit("ticket.done", {
        key: item.item_key,
        status: target || "done",
        session_id: item.session_id,
      });
    }
  }
}
```

---

## Complete example: On-call incident.io routine + event chaining

### Routine 1: `$SENTINEL_HOME/routines/oncall-incident-io/`

`routine.toml`:

```toml
name = "On-call (incident.io)"
description = "Watch for new active incidents and start an investigation session"
enabled = true
interval_sec = 60
timeout_sec = 60
cwd = "~/work"

[emits]
"incident.detected" = { description = "Fired when a new active incident is picked up" }

[config]
agent = "claude"
```

`routine.ts`:

```ts
async function listIncidents(status: string) {
  const token = process.env.INCIDENT_IO_API_KEY;
  if (!token) throw new Error("INCIDENT_IO_API_KEY is not set");
  const res = await fetch(
    `https://api.incident.io/v2/incidents?status[one_of]=${encodeURIComponent(status)}`,
    { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } },
  );
  if (!res.ok) throw new Error(`incident.io HTTP ${res.status}: ${await res.text()}`);
  const data = (await res.json()) as { incidents?: any[] };
  return data.incidents || [];
}

export async function onRun(ctx: any) {
  const incidents = await listIncidents("triage");
  console.log(`Found ${incidents.length} active incident(s)`);

  for (const inc of incidents) {
    const existing = await ctx.items.get(inc.reference);
    if (existing) continue;

    const session = await sentinel.sessions.create({
      agent: (ctx.config && ctx.config.agent) || "claude",
      cwd: ctx.routine.cwd,
      title: `${inc.reference}: ${inc.name}`,
    });

    await ctx.items.upsert({
      key: inc.reference,
      title: inc.name,
      url: inc.permalink,
      status: "investigating",
      reason: inc.severity ? `Severity: ${inc.severity.name}` : null,
      session_id: session.id,
      cwd: session.cwd,
    });

    await sentinel.sessions.sendPrompt(
      session.id,
      `Investigate incident ${inc.reference}: ${inc.name}\n${inc.permalink || ""}\n\nSummary:\n${inc.summary || "(none)"}`,
    );

    await sentinel.notify({
      title: `On-call: ${inc.reference}`,
      body: inc.name,
      session_id: session.id,
      link: `session/${encodeURIComponent(session.id)}`,
    });

    await sentinel.emit("incident.detected", {
      reference: inc.reference,
      name: inc.name,
      severity: inc.severity ? inc.severity.name : null,
      session_id: session.id,
    });
  }
}
```

### Routine 2: reacting to `incident.detected`

Another routine can subscribe to `"incident.detected"` (or the qualified form `"oncall-incident-io:incident.detected"`) in its `routine.toml`:

```toml
name = "Post-incident checklist"
enabled = true
events = ["incident.detected"]
```

```ts
export async function onEvent(event: any, ctx: any) {
  console.log("Chained from", event.source, event.payload.reference);
  await ctx.kv.set("last_incident", event.payload.reference);
}
```

---

## Timeouts and event safety

- **Routine timeout (`timeout_sec` in `routine.toml`, default `60`):** every scripted routine runs in a dedicated Bun subprocess that is terminated if it exceeds `timeout_sec`, recording a failed run with the timeout error.
- **Event safety:** `sentinel.emit(name, payload)` fails if `name` is not declared in the routine's `[emits]` table. Routine-to-routine event dispatch enforces a maximum chain depth of 8 and never bounces an event back into the emitting routine.

---

## Built-in events

| Event | Payload fields |
| --- | --- |
| `pr.watched` | `pr_id`, `url`, `title`, `repo`, `number`, `session_id`, `cwd` |
| `pr.merged` | `pr_id`, `url`, `title`, `session_id`, `cwd` |
| `pr.closed` | `pr_id`, `url`, `title`, `session_id`, `cwd` |
| `session.finished` | `session_id`, `title`, `agent`, `cwd`, `status` |

---

## Host API reference

All `ctx.*` and `sentinel.*` methods are asynchronous (`await`). Ambient TypeScript definitions live at `$SENTINEL_HOME/.runtime/sentinel.d.ts`.

- **`ctx.routine`**: `{ id, name, dir, cwd, slot?, manual?, trigger, eventSource? }`
- **`ctx.config`**: parsed `[config]` table from `routine.toml`
- **`ctx.kv`**: persistent per-routine key-value store in SQLite
  - `await ctx.kv.get(key)` → JSON value or `null`
  - `await ctx.kv.set(key, value)` → `true`
  - `await ctx.kv.delete(key)` → `boolean`
- **`ctx.items`**: tracked items displayed inside the routine's detail view in the UI
  - `await ctx.items.get(key)` → `RoutineItemRow | null`
  - `await ctx.items.list({ includeDismissed? })` → `RoutineItemRow[]`
  - `await ctx.items.upsert({ key, title?, url?, status?, reason?, session_id?, pr_id?, cwd?, metadata? })` → `RoutineItemRow`
  - `await ctx.items.setStatus(key, status, reason?)` → `boolean`
  - `await ctx.items.linkPr(key, prId)` → `boolean`
  - `await ctx.items.findBySession(sessionId)` → `RoutineItemRow | null`
  - `await ctx.items.dismiss(key)` → `boolean`
- **`sentinel.sessions`**:
  - `await sentinel.sessions.create({ agent?, cwd?, title?, mode?, model?, effort? })` → `SessionSummary`
  - `await sentinel.sessions.sendPrompt(sessionId, text)` → `true`
  - `await sentinel.sessions.get(sessionId)` → `SessionSummary | null`
  - `await sentinel.sessions.list()` → `SessionSummary[]`
- **`sentinel.prs`**:
  - `await sentinel.prs.watch({ prs, agent, session_id?, cwd, ... })` → `WatchPrResult`
  - `await sentinel.prs.unwatch(prId)` → `boolean`
  - `await sentinel.prs.list()` → `PrListEntry[]`
- **`await sentinel.notify({ event?, title, body, session_id?, url?, link? })`**: sends an in-app toast, Web Push, and OS notification (following the normal focus rule).
- **`await sentinel.emit(name, payload?)`**: emits an event declared in `[emits]` to any enabled routine subscribed to `name` or `<routine-id>:<name>`.
