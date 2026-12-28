import type { PhosphorIconName } from "../../components/PhosphorIcon";
import type { AgentKind, LeashConfig, SessionPreset } from "../../daemon/generated/protocol";
import { AGENT_ORDER } from "../../lib/format";

export type ConfigFieldKind =
  | "text"
  | "number"
  | "list"
  | "optionalList"
  | "bool"
  | "select"
  | "agentSelect"
  | "textarea"
  | "events"
  | "modelEffort";

export interface ConfigField {
  /** Dotted path into `LeashConfig`, as config.rs names it (camelCase). */
  path: string;
  label: string;
  kind: ConfigFieldKind;
  options?: Array<{ value: string; label: string }>;
  min?: number;
  max?: number;
  step?: number;
  /** Number must be a whole number (u64/usize in config.rs). */
  integer?: boolean;
  /** Text value cannot be blank. */
  nonEmpty?: boolean;
  placeholder?: string;
  hint?: string;
  mono?: boolean;
  /** Spans the section's full width. */
  wide?: boolean;
  /** `modelEffort`: the agent whose catalog the pickers offer, and the path of the paired effort. */
  agent?: AgentKind;
  /** `modelEffort`: reads the agent dynamically from another config path (e.g. `evaluator.agent`). */
  agentPath?: string;
  effortPath?: string;
  /** `modelEffort`: the path of the paired permission mode, when the setting has one. */
  modePath?: string;
  /** `agentSelect`: paths reset to `"default"` whenever the selected agent changes. */
  resetPaths?: string[];
}

export interface ConfigSection {
  id: string;
  title: string;
  description?: string;
  agent?: AgentKind;
  fields: ConfigField[];
}

export type ConfigGroupId =
  | "general"
  | "sessions"
  | "agents"
  | "runtime"
  | "prs"
  | "routines"
  | "notifications";

export type SettingsTabId = ConfigGroupId | "remotes" | "device" | "shortcuts" | "json";

export interface SettingsTabDef {
  id: SettingsTabId;
  label: string;
  icon: PhosphorIconName;
  description: string;
}

export const SETTINGS_TABS: SettingsTabDef[] = [
  { id: "general", label: "General", icon: "sliders-horizontal", description: "Appearance, polling cadence and evaluator defaults." },
  { id: "sessions", label: "Sessions & Presets", icon: "sparkle", description: "Default agent and saved one-click New Session presets." },
  { id: "agents", label: "Agents", icon: "robot", description: "Per-agent CLI commands, ACP adapters, defaults and diagnostics." },
  { id: "runtime", label: "Runtime & Mux", icon: "terminal-window", description: "Runtime mode, concurrency limits and external multiplexers." },
  { id: "prs", label: "Pull Requests", icon: "git-pull-request", description: "Watcher rules, new watch defaults and prompt templates." },
  { id: "routines", label: "Routines", icon: "clock-countdown", description: "Scheduled, polling and event-driven routine defaults." },
  { id: "notifications", label: "Notifications", icon: "bell", description: "OS notifications and per-event toggles." },
  { id: "remotes", label: "Remote Hosts", icon: "hard-drives", description: "Switch hosts and configure SSH tunnel or HTTP(S) remotes." },
  { id: "device", label: "Daemon & Device", icon: "desktop", description: "Daemon diagnostics, opt-in Tailscale plugin, token and Web Push settings." },
  { id: "shortcuts", label: "Shortcuts", icon: "keyboard", description: "Keyboard shortcuts available across Leash." },
  { id: "json", label: "JSON", icon: "code", description: "View and edit the full config.json directly." },
];

export interface ConfigGroup {
  id: ConfigGroupId;
  label: string;
  description?: string;
  sections: ConfigSection[];
}

export interface NotificationEventDef {
  key: string;
  label: string;
  group: "live" | "automation";
}

/**
 * Every notification event the daemon emits today plus every default key in
 * `NotificationsConfig::default()`. Unlisted keys default to enabled on the daemon.
 */
export const KNOWN_NOTIFICATION_EVENTS: NotificationEventDef[] = [
  { key: "approvalNeeded", label: "Tool approval requested", group: "live" },
  { key: "elicitationNeeded", label: "Agent input requested", group: "live" },
  { key: "turnFinished", label: "Agent turn finished", group: "live" },
  { key: "todosCompleted", label: "Agent task list completed", group: "live" },
  { key: "room_human_mention", label: "Mentioned in a bot room", group: "live" },
  { key: "room_handoff_paused", label: "Room handoff paused", group: "live" },
  { key: "prWatched", label: "PR added to watch list", group: "automation" },
  { key: "mergeConflict", label: "PR merge conflict", group: "automation" },
  { key: "fixNeeded", label: "PR fix needed", group: "automation" },
  { key: "humanComments", label: "New human PR comments", group: "automation" },
  { key: "routineStarted", label: "Routine started", group: "automation" },
  { key: "routineSkipped", label: "Routine skipped", group: "automation" },
  { key: "routineFailed", label: "Routine failed", group: "automation" },
  { key: "routineInvalid", label: "Routine invalid", group: "automation" },
  { key: "routineNotification", label: "Scripted routine notification", group: "automation" },
];

export const MAX_SESSION_PRESETS = 24;
export const MAX_SESSION_PRESET_NAME = 60;
export const MAX_SESSION_PRESET_OPT = 120;

export const AGENT_OPTIONS: Array<{ value: AgentKind; label: string }> = [
  { value: "agy", label: "Antigravity" },
  { value: "claude", label: "Claude Code" },
  { value: "codex", label: "Codex" },
  { value: "opencode", label: "OpenCode" },
];

const AGENT_LABELS: Record<AgentKind, string> = {
  agy: "Antigravity",
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
};

const AGENTS: AgentKind[] = [...AGENT_ORDER];

const agentSection = (agent: AgentKind): ConfigSection => ({
  id: `agent-${agent}`,
  title: AGENT_LABELS[agent],
  agent,
  fields: [
    { path: `agents.${agent}.command`, label: "Command", kind: "text", mono: true },
    { path: `agents.${agent}.args`, label: "Extra args (comma-separated)", kind: "list", mono: true },
    {
      path: `agents.${agent}.acpCommand`,
      label: "ACP adapter override (comma-separated, optional)",
      kind: "optionalList",
      mono: true,
      placeholder: "e.g. claude-agent-acp",
    },
    {
      path: `agents.${agent}.model`,
      label: "New session model and effort",
      kind: "modelEffort",
      agent,
      effortPath: `agents.${agent}.effort`,
      hint: "Preselected for new sessions of this agent; Default keeps the agent's own choice.",
      wide: true,
    },
  ],
});

/** Every structured `LeashConfig` field group; `sessionPresets` and `remotes` have dedicated editors in their tabs. */
export const CONFIG_GROUPS: ConfigGroup[] = [
  {
    id: "general",
    label: "General",
    description: "Polling cadence and evaluator defaults.",
    sections: [
      {
        id: "polling",
        title: "Polling",
        description: "How often Leash checks watched GitHub PRs for new activity.",
        fields: [
          {
            path: "pollIntervalSec",
            label: "PR poll interval (sec, ≥ 30)",
            kind: "number",
            min: 30,
            integer: true,
          },
        ],
      },
      {
        id: "evaluator",
        title: "Evaluator",
        description: "Agent, model, effort and limits used to judge whether new PR activity needs a fix.",
        fields: [
          {
            path: "evaluator.agent",
            label: "Evaluator agent",
            kind: "agentSelect",
            options: AGENT_OPTIONS,
            resetPaths: ["evaluator.model", "evaluator.effort"],
            hint: "Runs PR triage in a throwaway ACP session without tool permissions.",
            wide: true,
          },
          {
            path: "evaluator.model",
            label: "Evaluator model and effort",
            kind: "modelEffort",
            agentPath: "evaluator.agent",
            effortPath: "evaluator.effort",
            hint: "Picked from the selected agent's catalog; Default keeps the agent's own choice.",
            wide: true,
          },
          {
            path: "evaluator.maxBudgetUsd",
            label: "Max budget USD (0 = unlimited)",
            kind: "number",
            min: 0,
            step: 0.05,
            hint: "Leash cancels the evaluation if the agent reports USD cost above this cap.",
          },
          {
            path: "evaluator.failedLogLines",
            label: "Failed CI log lines (0 = disabled)",
            kind: "number",
            min: 0,
            integer: true,
          },
        ],
      },
      {
        id: "artifacts",
        title: "Artifacts",
        description: "Public link base URL and upload limits for agent-published artifacts.",
        fields: [
          {
            path: "publicUrl",
            label: "Public URL",
            kind: "text",
            mono: true,
            placeholder: "https://host.tailnet.ts.net:8449",
            hint: "Base URL used in artifact links published by this daemon. Leave empty to use the local loopback listener.",
            wide: true,
          },
          {
            path: "artifacts.maxTextBytes",
            label: "Max HTML/Markdown size (bytes)",
            kind: "number",
            min: 1,
            max: 2147483648,
            integer: true,
            hint: "Default 10 MiB (10485760 bytes). Range 1 byte to 2 GiB.",
          },
          {
            path: "artifacts.maxImageBytes",
            label: "Max image size (bytes)",
            kind: "number",
            min: 1,
            max: 2147483648,
            integer: true,
            hint: "Default 25 MiB (26214400 bytes). Range 1 byte to 2 GiB.",
          },
          {
            path: "artifacts.maxVideoBytes",
            label: "Max video size (bytes)",
            kind: "number",
            min: 1,
            max: 2147483648,
            integer: true,
            hint: "Default 200 MiB (209715200 bytes). Range 1 byte to 2 GiB.",
          },
          {
            path: "artifacts.maxFileBytes",
            label: "Max file size (bytes)",
            kind: "number",
            min: 1,
            max: 2147483648,
            integer: true,
            hint: "Default 50 MiB (52428800 bytes). Range 1 byte to 2 GiB.",
          },
        ],
      },
    ],
  },
  {
    id: "sessions",
    label: "Sessions & Presets",
    description: "Default agent and saved one-click New Session presets.",
    sections: [
      {
        id: "new-session",
        title: "New sessions",
        description: "Default agent preselected when opening the New Session dialog.",
        fields: [
          {
            path: "defaultAgent",
            label: "Default agent",
            kind: "agentSelect",
            options: AGENT_OPTIONS,
            hint: "The New Session form starts with this agent. If it isn't ready, the first ready agent is used.",
            wide: true,
          },
        ],
      },
    ],
  },
  {
    id: "agents",
    label: "Agents",
    description: "Per-agent CLI commands, ACP adapters, defaults and diagnostics.",
    sections: AGENTS.map(agentSection),
  },
  {
    id: "runtime",
    label: "Runtime & Mux",
    description: "Execution runtime, concurrency limits and external multiplexer power-ups.",
    sections: [
      {
        id: "runtime",
        title: "Runtime",
        description: "Execution mode for agent sessions and legacy multiplexer fallback.",
        fields: [
          {
            path: "runtime",
            label: "Runtime mode",
            kind: "select",
            options: [
              { value: "embedded", label: "embedded (ACP + libghostty-vt)" },
              { value: "mux", label: "external multiplexer" },
            ],
          },
          {
            path: "multiplexer",
            label: "Multiplexer (legacy)",
            kind: "select",
            options: ["rex", "herdr", "hc"].map((v) => ({ value: v, label: v })),
          },
        ],
      },
      {
        id: "spawn",
        title: "Spawn & concurrency",
        description: "Concurrency caps, timeouts and legacy multiplexer layout options.",
        fields: [
          { path: "spawn.maxConcurrent", label: "Max concurrent (0 = ∞)", kind: "number", min: 0, integer: true },
          { path: "spawn.busyTimeoutMin", label: "Busy timeout (min)", kind: "number", min: 1, integer: true },
          { path: "spawn.startTimeoutSec", label: "Start timeout (sec)", kind: "number", min: 10, integer: true },
          { path: "spawn.layout", label: "Multiplexer layout", kind: "text", mono: true },
          { path: "spawn.maxPanesPerTab", label: "Max panes per tab", kind: "number", min: 1, integer: true },
          { path: "spawn.sessionName", label: "Multiplexer session name", kind: "text", mono: true },
        ],
      },
    ],
  },
  {
    id: "prs",
    label: "Pull Requests",
    description: "PR watcher rules, new watch defaults and prompt templates.",
    sections: [
      {
        id: "watcher",
        title: "Watcher rules",
        description: "Filter which authors and CI check conclusions trigger fixes.",
        fields: [
          { path: "ignoredAuthors", label: "Ignored authors (comma-separated)", kind: "list", mono: true },
          { path: "failingConclusions", label: "Failing CI conclusions (comma-separated)", kind: "list", mono: true },
        ],
      },
      {
        id: "new-watch",
        title: "New watch defaults",
        description: "Preselected options when adding a pull request to Leash.",
        fields: [
          { path: "newWatch.repoRoots", label: "Repo roots (comma-separated paths)", kind: "list", mono: true, wide: true },
          {
            path: "newWatch.model",
            label: "Default model, effort and permission mode (Claude Code; another agent starts on its own defaults)",
            kind: "modelEffort",
            agent: "claude",
            effortPath: "newWatch.effort",
            modePath: "newWatch.agentMode",
            wide: true,
          },
          { path: "newWatch.onlyMine", label: "Only list my PRs", kind: "bool" },
          { path: "newWatch.startNow", label: "Start the session immediately", kind: "bool" },
          { path: "newWatch.includeExisting", label: "Include existing comments and checks", kind: "bool" },
        ],
      },
      {
        id: "templates",
        title: "Prompt templates",
        description: "Templates sent to agents when introducing a PR or delivering fixes.",
        fields: [
          { path: "fixPromptTemplate", label: "Fix prompt template", kind: "textarea", wide: true },
          { path: "introPromptTemplate", label: "Intro prompt template", kind: "textarea", wide: true },
        ],
      },
    ],
  },
  {
    id: "routines",
    label: "Routines",
    description: "Scheduled, polling and event-driven routine defaults.",
    sections: [
      {
        id: "routines",
        title: "Routines scheduler",
        description: "Tick interval, Bun runtime, session policy and default prompt template.",
        fields: [
          { path: "routines.enabled", label: "Run routines", kind: "bool", wide: true },
          {
            path: "routines.tickSec",
            label: "Tick interval (sec, 10–300)",
            kind: "number",
            min: 10,
            max: 300,
            integer: true,
          },
          {
            path: "routines.bunCommand",
            label: "Bun command (for scripted routines)",
            kind: "text",
            mono: true,
            nonEmpty: true,
          },
          {
            path: "routines.session",
            label: "Session policy",
            kind: "select",
            options: [
              { value: "new", label: "new (fresh session each run)" },
              { value: "reuse", label: "reuse (existing session)" },
            ],
          },
          {
            path: "routines.overlap",
            label: "Overlap policy",
            kind: "select",
            options: ["skip", "queue"].map((v) => ({ value: v, label: v })),
          },
          {
            path: "routines.model",
            label: "Default model, effort and permission mode (Claude Code)",
            kind: "modelEffort",
            agent: "claude",
            effortPath: "routines.effort",
            modePath: "routines.agentMode",
            wide: true,
          },
          { path: "routines.promptTemplate", label: "Routine prompt template", kind: "textarea", wide: true },
        ],
      },
    ],
  },
  {
    id: "notifications",
    label: "Notifications",
    description: "OS notifications and per-event toggles.",
    sections: [
      {
        id: "notifications",
        title: "OS notifications",
        description: "Native OS alerts and per-event toggles (skipped while a window is focused).",
        fields: [
          { path: "notifications.enabled", label: "Send notifications", kind: "bool" },
          {
            path: "notifications.method",
            label: "Method (macOS)",
            kind: "select",
            options: [
              { value: "auto", label: "auto (as Leash, else osascript)" },
              { value: "osascript", label: "osascript (Script Editor)" },
            ],
            hint: "Not sent while a Leash window is focused; the app shows a toast instead.",
          },
          { path: "notifications.events", label: "Events", kind: "events", wide: true },
        ],
      },
    ],
  },
];

export const CONFIG_FIELDS: ConfigField[] = CONFIG_GROUPS.flatMap((g) => g.sections.flatMap((s) => s.fields));

export function getConfigValue(cfg: LeashConfig, path: string): unknown {
  let cur: unknown = cfg;
  for (const key of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** Writes in place, so it works on a store draft. */
export function setConfigValue(cfg: LeashConfig, path: string, value: unknown): void {
  const keys = path.split(".");
  const last = keys.pop()!;
  let cur = cfg as unknown as Record<string, unknown>;
  for (const key of keys) {
    const next = cur[key];
    if (next === null || typeof next !== "object") cur[key] = {};
    cur = cur[key] as Record<string, unknown>;
  }
  cur[last] = value;
}

/** Client-side validation matching `crates/core/src/config.rs` and field constraints. */
export function validateConfigField(field: ConfigField, value: unknown): string | null {
  // Older daemons omit publicUrl/artifacts from GET /api/config; don't block editing other fields.
  if (value === undefined && (field.path === "publicUrl" || field.path.startsWith("artifacts."))) return null;
  if (field.kind === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return `${field.path} must be a valid number`;
    }
    if (field.integer && !Number.isInteger(value)) {
      return `${field.path} must be a whole number`;
    }
    if (field.min !== undefined && field.max !== undefined && (value < field.min || value > field.max)) {
      return `${field.path} must be between ${field.min} and ${field.max}`;
    }
    if (field.min !== undefined && value < field.min) {
      return `${field.path} must be >= ${field.min}`;
    }
    if (field.max !== undefined && value > field.max) {
      return `${field.path} must be <= ${field.max}`;
    }
  }
  if (field.kind === "text" && field.nonEmpty) {
    if (typeof value !== "string" || value.trim().length === 0) {
      return `${field.path} cannot be empty`;
    }
  }
  if ((field.kind === "select" || field.kind === "agentSelect") && field.options) {
    if (field.path === "routines.session" && value !== "new" && value !== "reuse") {
      return "routines.session must be new or reuse";
    }
    if (field.path === "routines.overlap" && value !== "skip" && value !== "queue") {
      return "routines.overlap must be skip or queue";
    }
    if (field.path === "defaultAgent" && !AGENTS.includes(value as AgentKind)) {
      return "defaultAgent must be agy, claude, codex or opencode";
    }
    if (field.path === "evaluator.agent" && !AGENTS.includes(value as AgentKind)) {
      return "evaluator.agent must be agy, claude, codex or opencode";
    }
  }
  return null;
}

export function validateSessionPresets(presets: SessionPreset[]): string | null {
  if (!Array.isArray(presets)) return "sessionPresets must be an array";
  if (presets.length > MAX_SESSION_PRESETS) {
    return `sessionPresets allows at most ${MAX_SESSION_PRESETS} presets`;
  }
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const preset of presets) {
    const id = (preset.id ?? "").trim();
    if (!id || ids.has(id)) return "sessionPresets ids must be non-empty and unique";
    ids.add(id);
    const name = (preset.name ?? "").trim();
    if (!name) return "sessionPresets names cannot be empty";
    if ([...name].length > MAX_SESSION_PRESET_NAME) {
      return `sessionPresets names are at most ${MAX_SESSION_PRESET_NAME} characters`;
    }
    const lower = name.toLowerCase();
    if (names.has(lower)) return "sessionPresets names must be unique";
    names.add(lower);
    if (!AGENTS.includes(preset.agent)) {
      return "sessionPresets agent must be claude, codex, agy or opencode";
    }
    for (const opt of [preset.model ?? "", preset.effort ?? "", preset.mode ?? ""]) {
      if ([...opt].length > MAX_SESSION_PRESET_OPT) {
        return `sessionPresets model, effort and mode are at most ${MAX_SESSION_PRESET_OPT} characters`;
      }
    }
  }
  return null;
}

export const MAX_TAILSCALE_ALLOWED_USERS = 64;

/** Matches `validate_tailscale_hostname` in `crates/core/src/config.rs` (DNS label 1..=63 chars). */
export function validateTailscaleHostname(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "plugins.tailscale.hostname cannot be empty";
  if (trimmed.length > 63) return "plugins.tailscale.hostname must be at most 63 characters";
  if (trimmed.startsWith("-") || trimmed.endsWith("-")) {
    return "plugins.tailscale.hostname cannot start or end with '-'";
  }
  if (!/^[A-Za-z0-9-]+$/.test(trimmed)) {
    return "plugins.tailscale.hostname may only contain ASCII letters, digits and '-'";
  }
  return null;
}

export function validateConfig(cfg: LeashConfig): { path: string; message: string } | null {
  for (const field of CONFIG_FIELDS) {
    const err = validateConfigField(field, getConfigValue(cfg, field.path));
    if (err) return { path: field.path, message: err };
  }
  const presetErr = validateSessionPresets(cfg.sessionPresets ?? []);
  if (presetErr) return { path: "sessionPresets", message: presetErr };
  const ts = cfg.plugins?.tailscale;
  if (ts) {
    const host = (ts.hostname ?? "").trim();
    if (ts.enabled && !host) {
      return {
        path: "plugins.tailscale.hostname",
        message: "plugins.tailscale.hostname is required when plugins.tailscale.enabled is true",
      };
    }
    if (host) {
      const hostErr = validateTailscaleHostname(host);
      if (hostErr) return { path: "plugins.tailscale.hostname", message: hostErr };
    }
    const allowed = ts.allowedUsers ?? [];
    if (!Array.isArray(allowed) || allowed.length > MAX_TAILSCALE_ALLOWED_USERS) {
      return {
        path: "plugins.tailscale.allowedUsers",
        message: `plugins.tailscale.allowedUsers allows at most ${MAX_TAILSCALE_ALLOWED_USERS} entries`,
      };
    }
    for (const entry of allowed) {
      const u = typeof entry === "string" ? entry.trim() : "";
      if (!u || u.length > 254 || /[\s,]/.test(u)) {
        return {
          path: "plugins.tailscale.allowedUsers",
          message: "plugins.tailscale.allowedUsers entries must be valid logins without whitespace or commas",
        };
      }
    }
  }
  return null;
}

/**
 * The field a daemon validation error is about. config.rs words them as
 * "`<path>` must …" or "`<path>` cannot …" (e.g. "routines.bunCommand cannot be empty").
 */
export function fieldForError(error: string): ConfigField | null {
  const path = /^\s*([A-Za-z][\w.]*)\s+(?:must|cannot|is|allows)\b/.exec(error)?.[1];
  if (!path) return null;
  return CONFIG_FIELDS.find((f) => f.path === path || f.effortPath === path || f.modePath === path) ?? null;
}

export function groupOfField(path: string): SettingsTabId | null {
  if (path === "sessionPresets" || path.startsWith("sessionPresets.")) return "sessions";
  if (path === "remotes" || path.startsWith("remotes.")) return "remotes";
  if (path === "plugins" || path.startsWith("plugins.")) return "device";
  for (const g of CONFIG_GROUPS) {
    if (g.sections.some((s) => s.fields.some((f) => f.path === path || f.effortPath === path || f.modePath === path))) {
      return g.id;
    }
  }
  return null;
}
