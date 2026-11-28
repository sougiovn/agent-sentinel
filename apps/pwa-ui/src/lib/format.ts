import type { BadgeVariant } from "../components/ui/primitives";
import type { AgentKind, PermissionMode, SessionStatus } from "./types";

export function sessionStatusVariant(status: SessionStatus | string | null | undefined): BadgeVariant {
  switch (status) {
    case "running":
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

export function statusDotClass(status: SessionStatus | string | null | undefined): string {
  switch (status) {
    case "running":
    case "starting":
      return "bg-sky-400 animate-pulse";
    case "waiting_approval":
      return "bg-amber-400 animate-pulse";
    case "idle":
      return "bg-emerald-400";
    case "error":
      return "bg-red-400";
    default:
      return "bg-zinc-500";
  }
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

export function folderName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  if (!trimmed) return "/";
  const parts = trimmed.split("/");
  return parts[parts.length - 1] || trimmed;
}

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
  switch (agent) {
    case "agy":
      return "agy";
    case "opencode":
      return "opencode";
    case "codex":
      return "codex";
    case "claude":
      return "claude";
    default:
      return agent;
  }
}

export function permissionModeLabel(mode: PermissionMode): string {
  switch (mode) {
    case "ask":
      return "Ask";
    case "auto_edit":
      return "Auto-Edit";
    case "auto_all":
      return "Auto-All";
  }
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
