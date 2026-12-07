import type { AgentKind, SentinelConfig } from "../../daemon/generated/protocol";

export type ConfigFieldKind =
  | "text"
  | "number"
  | "list"
  | "optionalList"
  | "bool"
  | "select"
  | "textarea"
  | "events"
  | "modelEffort";

export interface ConfigField {
  /** Dotted path into `SentinelConfig`, as config.rs names it (camelCase). */
  path: string;
  label: string;
  kind: ConfigFieldKind;
  options?: Array<{ value: string; label: string }>;
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
  hint?: string;
  mono?: boolean;
  /** Spans the section's full width. */
  wide?: boolean;
  /** `modelEffort`: the agent whose catalog the pickers offer, and the path of the paired effort. */
  agent?: AgentKind;
  effortPath?: string;
  /** `modelEffort`: the path of the paired permission mode, when the setting has one. */
  modePath?: string;
}

export interface ConfigSection {
  id: string;
  title: string;
  fields: ConfigField[];
}

export type ConfigGroupId = "general" | "agents" | "prs" | "tickets" | "routines" | "notifications";

export interface ConfigGroup {
  id: ConfigGroupId;
  label: string;
  sections: ConfigSection[];
}

const AGENTS: AgentKind[] = ["claude", "codex", "agy", "opencode"];

const agentSection = (agent: AgentKind): ConfigSection => ({
  id: `agent-${agent}`,
  title: `Agent · ${agent}`,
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

/** Every `SentinelConfig` field except `remotes`, which the remote-hosts manager owns. */
export const CONFIG_GROUPS: ConfigGroup[] = [
  {
    id: "general",
    label: "General",
    sections: [
      {
        id: "polling",
        title: "Polling",
        fields: [
          { path: "pollIntervalSec", label: "PR poll interval (sec, ≥ 30)", kind: "number", min: 30 },
        ],
      },
      {
        id: "evaluator",
        title: "Evaluator",
        fields: [
          { path: "evaluator.model", label: "Model", kind: "text", mono: true },
          { path: "evaluator.maxBudgetUsd", label: "Max budget USD (0 = unlimited)", kind: "number", min: 0, step: 0.05 },
          { path: "evaluator.failedLogLines", label: "Failed CI log lines", kind: "number", min: 10 },
        ],
      },
    ],
  },
  {
    id: "agents",
    label: "Agents & Mux",
    sections: [
      {
        id: "new-session",
        title: "New sessions",
        fields: [
          {
            path: "defaultAgent",
            label: "Default agent",
            kind: "select",
            options: [
              { value: "claude", label: "Claude Code" },
              { value: "codex", label: "Codex" },
              { value: "agy", label: "Antigravity" },
              { value: "opencode", label: "OpenCode" },
            ],
            hint: "The New Session form starts with this agent. If it isn't ready, the first ready agent is used.",
          },
        ],
      },
      ...AGENTS.map(agentSection),
      {
        id: "runtime",
        title: "Runtime",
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
        fields: [
          { path: "spawn.maxConcurrent", label: "Max concurrent (0 = ∞)", kind: "number", min: 0 },
          { path: "spawn.busyTimeoutMin", label: "Busy timeout (min)", kind: "number", min: 1 },
          { path: "spawn.startTimeoutSec", label: "Start timeout (sec)", kind: "number", min: 10 },
          { path: "spawn.layout", label: "Multiplexer layout", kind: "text", mono: true },
          { path: "spawn.maxPanesPerTab", label: "Max panes per tab", kind: "number", min: 1 },
          { path: "spawn.sessionName", label: "Multiplexer session name", kind: "text", mono: true },
        ],
      },
    ],
  },
  {
    id: "prs",
    label: "Pull requests",
    sections: [
      {
        id: "watcher",
        title: "Watcher rules",
        fields: [
          { path: "ignoredAuthors", label: "Ignored authors (comma-separated)", kind: "list", mono: true },
          { path: "failingConclusions", label: "Failing CI conclusions (comma-separated)", kind: "list", mono: true },
        ],
      },
      {
        id: "new-watch",
        title: "New watch defaults",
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
        fields: [
          { path: "fixPromptTemplate", label: "Fix prompt template", kind: "textarea", wide: true },
          { path: "introPromptTemplate", label: "Intro prompt template", kind: "textarea", wide: true },
        ],
      },
    ],
  },
  {
    id: "tickets",
    label: "Tickets",
    sections: [
      {
        id: "jira",
        title: "Jira",
        fields: [
          { path: "jira.enabled", label: "Pick up Jira tickets", kind: "bool", wide: true },
          { path: "jira.command", label: "CLI command", kind: "text", mono: true },
          { path: "jira.pollIntervalSec", label: "Poll interval (sec, ≥ 60)", kind: "number", min: 60 },
          { path: "jira.label", label: "Label", kind: "text", mono: true },
          {
            path: "jira.mode",
            label: "Mode",
            kind: "select",
            options: ["pr-watch", "pr", "plan"].map((v) => ({ value: v, label: v })),
          },
          { path: "jira.cwd", label: "Working directory", kind: "text", mono: true, wide: true },
          { path: "jira.statuses", label: "Pick-up statuses (comma-separated, not empty)", kind: "list", wide: true },
          { path: "jira.transitionTo", label: "Transition to", kind: "text" },
          { path: "jira.reviewStatus", label: "Review status", kind: "text" },
          { path: "jira.mergedStatus", label: "Merged status", kind: "text" },
          { path: "jira.closedStatus", label: "Closed status", kind: "text" },
          { path: "jira.finalStatuses", label: "Final statuses (comma-separated)", kind: "list", wide: true },
          {
            path: "jira.model",
            label: "Model, effort and permission mode (Claude Code)",
            kind: "modelEffort",
            agent: "claude",
            effortPath: "jira.effort",
            modePath: "jira.agentMode",
            wide: true,
          },
          { path: "jira.promptTemplate", label: "Ticket prompt template", kind: "textarea", wide: true },
        ],
      },
    ],
  },
  {
    id: "routines",
    label: "Routines",
    sections: [
      {
        id: "routines",
        title: "Routines scheduler",
        fields: [
          { path: "routines.enabled", label: "Run routines", kind: "bool", wide: true },
          { path: "routines.tickSec", label: "Tick interval (sec, 10–300)", kind: "number", min: 10, max: 300 },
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
    sections: [
      {
        id: "notifications",
        title: "OS notifications",
        fields: [
          { path: "notifications.enabled", label: "Send notifications", kind: "bool" },
          {
            path: "notifications.method",
            label: "Method (macOS)",
            kind: "select",
            options: [
              { value: "auto", label: "auto (as Agent Sentinel, else osascript)" },
              { value: "osascript", label: "osascript (Script Editor)" },
            ],
            hint: "Not sent while a Sentinel window is focused; the app shows a toast instead.",
          },
          { path: "notifications.events", label: "Events", kind: "events", wide: true },
        ],
      },
    ],
  },
];

export const CONFIG_FIELDS: ConfigField[] = CONFIG_GROUPS.flatMap((g) => g.sections.flatMap((s) => s.fields));

export function getConfigValue(cfg: SentinelConfig, path: string): unknown {
  let cur: unknown = cfg;
  for (const key of path.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** Writes in place, so it works on a store draft. */
export function setConfigValue(cfg: SentinelConfig, path: string, value: unknown): void {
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

/**
 * The field a daemon validation error is about. config.rs words them as
 * "`<path>` must …" (e.g. "jira.statuses must not be empty").
 */
export function fieldForError(error: string): ConfigField | null {
  const path = /^\s*([A-Za-z][\w.]*)\s+must\b/.exec(error)?.[1];
  if (!path) return null;
  return CONFIG_FIELDS.find((f) => f.path === path || f.effortPath === path || f.modePath === path) ?? null;
}

export function groupOfField(path: string): ConfigGroupId | null {
  for (const g of CONFIG_GROUPS) {
    if (g.sections.some((s) => s.fields.some((f) => f.path === path || f.effortPath === path || f.modePath === path))) return g.id;
  }
  return null;
}
