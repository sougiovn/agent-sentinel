import type { AgentAvailability, AgentKind, SessionStatus, SessionUsage } from "../daemon/generated/protocol";

export type BadgeVariant = "default" | "secondary" | "success" | "warning" | "destructive" | "info";

// Also maps PR, ticket, routine and tool-call statuses, which share the badge palette.
export function sessionStatusVariant(status: SessionStatus | string | null | undefined): BadgeVariant {
  switch (status) {
    case "running":
    case "starting":
    case "busy":
    case "in_progress":
    case "working":
      return "info";
    case "waiting_approval":
    case "conflict":
    case "needs_fix":
    case "warn":
      return "warning";
    case "idle":
    case "ok":
    case "clean":
    case "done":
    case "merged":
    case "completed":
    case "started":
      return "success";
    case "error":
    case "failed":
    case "invalid":
      return "destructive";
    default:
      return "secondary";
  }
}

export function sessionStatusLabel(status: SessionStatus | string | null | undefined): string {
  switch (status) {
    case "waiting_approval":
      return "waiting approval";
    case null:
    case undefined:
    case "":
      return "unknown";
    default:
      return status;
  }
}

export function statusDotClass(
  status: SessionStatus | string | null | undefined,
  unread = false,
): string {
  if (unread && (!status || status === "idle")) return "bg-status-unread";
  switch (status) {
    case "running":
    case "starting":
      return "bg-status-active";
    case "waiting_approval":
      return "bg-status-waiting";
    case "idle":
      return "bg-status-idle";
    case "error":
      return "bg-status-error";
    default:
      return "bg-status-idle";
  }
}

/** Replaces a leading home directory with `~`, keeping paths outside home absolute. */
export function abbreviateHome(path: string, home: string | null | undefined): string {
  if (!path || !home) return path;
  const root = home.replace(/\/+$/, "");
  if (!root) return path;
  if (path === root) return "~";
  if (path.startsWith(`${root}/`)) return `~${path.slice(root.length)}`;
  return path;
}

export function formatRelativeTime(tsMs: number | null | undefined): string {
  if (!tsMs) return "never";
  const diffSec = Math.round((Date.now() - tsMs) / 1000);
  if (Math.abs(diffSec) < 5) return "just now";
  const future = diffSec < 0;
  const abs = Math.abs(diffSec);
  let label: string;
  if (abs < 60) label = `${abs}s`;
  else if (abs < 3600) label = `${Math.floor(abs / 60)}m`;
  else if (abs < 86400) label = `${Math.floor(abs / 3600)}h`;
  else label = `${Math.floor(abs / 86400)}d`;
  return future ? `in ${label}` : `${label} ago`;
}

export function formatTimestamp(tsMs: number | null | undefined): string {
  if (!tsMs) return "—";
  try {
    return new Date(tsMs).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return String(tsMs);
  }
}

export function formatTimeShort(tsMs: number | null | undefined): string {
  if (!tsMs) return "";
  try {
    return new Date(tsMs).toLocaleTimeString(undefined, {
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function formatUsd(amount: number | null | undefined): string {
  const val = amount ?? 0;
  if (val === 0) return "$0.00";
  if (val < 0.01) return `$${val.toFixed(4)}`;
  return `$${val.toFixed(2)}`;
}

export function formatCost(amount: number | null | undefined, currency?: string | null): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return "—";
  const cur = (currency ?? "USD").trim().toUpperCase();
  const formatted = amount >= 1 ? amount.toFixed(2) : amount >= 0.01 ? amount.toFixed(3) : amount.toFixed(4);
  if (cur === "USD" || cur === "$") return `$${formatted}`;
  return `${formatted} ${cur}`;
}

export function formatTokenCount(count: number | null | undefined): string {
  if (count === null || count === undefined || !Number.isFinite(count)) return "—";
  const abs = Math.abs(count);
  if (abs >= 1_000_000) {
    const m = count / 1_000_000;
    return `${m >= 10 ? m.toFixed(1) : m.toFixed(2)}M`;
  }
  if (abs >= 1_000) {
    const k = count / 1_000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1)}k`;
  }
  return String(Math.round(count));
}

export function contextUsagePercent(usage: SessionUsage | null | undefined): number | null {
  if (!usage) return null;
  const used = usage.context_used;
  const size = usage.context_size;
  if (
    used === null ||
    used === undefined ||
    size === null ||
    size === undefined ||
    !Number.isFinite(used) ||
    !Number.isFinite(size) ||
    size <= 0
  ) {
    return null;
  }
  return Math.max(0, Math.min(100, (used / size) * 100));
}

export function folderName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  if (!trimmed) return "/";
  const parts = trimmed.split("/");
  return parts[parts.length - 1] || trimmed;
}

// Accepts "github.com/owner/repo#123" or "owner/repo#123".
export function repoGroupFromPrId(prId: string): { repo: string; number: string } {
  const hashIdx = prId.lastIndexOf("#");
  if (hashIdx >= 0) {
    const left = prId.slice(0, hashIdx);
    const number = prId.slice(hashIdx);
    const cleaned = left.replace(/^github\.com\//, "");
    return { repo: cleaned || left, number };
  }
  return { repo: prId, number: "" };
}

/** Canonical alphabetical order for all agents (matches both slug and display name). */
export const AGENT_ORDER: readonly AgentKind[] = ["agy", "claude", "codex", "opencode"];

export function compareAgents(a: AgentKind | string, b: AgentKind | string): number {
  return agentDisplayName(a).localeCompare(agentDisplayName(b));
}

export function sortAgents<T>(items: readonly T[], agentOf: (item: T) => AgentKind | string): T[] {
  return [...items].sort((a, b) => compareAgents(agentOf(a), agentOf(b)));
}

/** Agents reported by daemon status as unavailable or lacking ACP support. Empty before status loads. */
export function disabledAgentsFromStatus(
  available: readonly AgentAvailability[] | null | undefined,
): Set<AgentKind> {
  if (!available || available.length === 0) return new Set();
  const ready = new Set(available.filter((a) => a.available && a.acp_supported).map((a) => a.agent));
  return new Set(AGENT_ORDER.filter((agent) => !ready.has(agent)));
}

export function agentDisplayName(agent: AgentKind | string): string {
  switch (agent) {
    case "agy":
      return "Antigravity (agy)";
    case "opencode":
      return "OpenCode";
    case "codex":
      return "Codex";
    case "claude":
      return "Claude Code";
    default:
      return agent;
  }
}

export function agentShortName(agent: AgentKind | string): string {
  return agent;
}


export function stringifyCompact(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val;
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

export function splitListInput(raw: string): string[] {
  return raw
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function joinListInput(items: string[]): string {
  return items.join(", ");
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
