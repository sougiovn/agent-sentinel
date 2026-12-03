import type { PromptImage, PromptSource, TimelineItem } from "../daemon/generated/protocol";

const SENTINEL_PROMPT_LABELS: Record<Exclude<PromptSource, "user">, string> = {
  pr_handoff: "PR handoff",
  pr_fix: "PR fix",
  ticket: "Ticket",
  routine: "Routine",
  room: "Room",
};

/** Why Sentinel wrote a prompt, or `null` when the user did (prompts from before sources were recorded included). */
export function sentinelPromptLabel(source: PromptSource | null | undefined): string | null {
  if (!source || source === "user") return null;
  return SENTINEL_PROMPT_LABELS[source] ?? "Sentinel";
}

export type ActivityStepItem = Extract<
  TimelineItem,
  { type: "agent_thought" | "tool_call" | "permission_request" }
>;

export interface ActivityGroupEntry {
  type: "activity_group";
  id: string;
  items: ActivityStepItem[];
  thoughtCount: number;
  toolCallCount: number;
  permissionCount: number;
  runningToolCount: number;
  failedToolCount: number;
  latestActiveTitle: string | null;
  firstTsMs: number;
  lastTsMs: number;
}

/** Images a tool returned, shown as their own agent-side message in the chat. */
export interface ToolImageEntry {
  type: "tool_images";
  id: string;
  toolCallId: string;
  title: string;
  images: PromptImage[];
  tsMs: number;
}

export type DisplayTimelineEntry =
  | { type: "item"; id: string; item: TimelineItem }
  | ActivityGroupEntry
  | ToolImageEntry;

export function isToolStatusRunning(status: string | null | undefined): boolean {
  const s = (status ?? "").trim().toLowerCase();
  return (
    s === "" ||
    s === "running" ||
    s === "in_progress" ||
    s === "pending" ||
    s === "working" ||
    s === "started"
  );
}

export function isToolStatusFailed(status: string | null | undefined): boolean {
  const s = (status ?? "").trim().toLowerCase();
  return (
    s === "error" ||
    s === "failed" ||
    s === "denied" ||
    s === "cancelled" ||
    s === "canceled"
  );
}

function stableItemKey(item: TimelineItem, index: number): string {
  switch (item.type) {
    case "user_message":
      return `user:${item.id}`;
    case "agent_message":
      return `agent:${item.id}`;
    case "agent_thought":
      return `thought:${item.id}`;
    case "tool_call":
      return `tool:${item.tool_call_id}`;
    case "permission_request":
      return `perm:${item.request_id}`;
    case "elicitation_request":
      return `ask:${item.request_id}`;
    case "turn_finished":
      return `done:${item.ts_ms}:${index}`;
    case "error":
      return `err:${item.ts_ms}:${index}`;
  }
}

function isActivityStep(item: TimelineItem): item is ActivityStepItem {
  return (
    item.type === "agent_thought" ||
    item.type === "tool_call" ||
    item.type === "permission_request"
  );
}

export function groupTimelineItems(timeline: TimelineItem[]): DisplayTimelineEntry[] {
  const out: DisplayTimelineEntry[] = [];
  let buffer: Array<{ item: ActivityStepItem; index: number }> = [];
  // A screenshot tool call and a later read of the same file are one image message.
  const seenImages = new Set<string>();

  const flushBuffer = () => {
    if (buffer.length === 0) return;

    let thoughtCount = 0;
    let toolCallCount = 0;
    let permissionCount = 0;
    let runningToolCount = 0;
    let failedToolCount = 0;
    let latestActiveTitle: string | null = null;

    for (const { item } of buffer) {
      if (item.type === "agent_thought") {
        thoughtCount += 1;
      } else if (item.type === "tool_call") {
        toolCallCount += 1;
        if (isToolStatusRunning(item.status)) {
          runningToolCount += 1;
          latestActiveTitle = item.title || item.kind || "tool_call";
        } else if (isToolStatusFailed(item.status)) {
          failedToolCount += 1;
        }
      } else if (item.type === "permission_request") {
        permissionCount += 1;
      }
    }

    // If a run only contains standalone permission requests with no thoughts/tool calls,
    // emit them individually so nothing unexpected is hidden.
    if (thoughtCount === 0 && toolCallCount === 0) {
      for (const { item, index } of buffer) {
        out.push({ type: "item", id: stableItemKey(item, index), item });
      }
      buffer = [];
      return;
    }

    const first = buffer[0]!;
    const last = buffer[buffer.length - 1]!;
    out.push({
      type: "activity_group",
      id: `group:${stableItemKey(first.item, first.index)}`,
      items: buffer.map((b) => b.item),
      thoughtCount,
      toolCallCount,
      permissionCount,
      runningToolCount,
      failedToolCount,
      latestActiveTitle,
      firstTsMs: first.item.ts_ms,
      lastTsMs: last.item.ts_ms,
    });
    buffer = [];
  };

  for (let i = 0; i < timeline.length; i++) {
    const item = timeline[i]!;

    // Skip empty whitespace-only agent messages so they don't render empty bubbles
    // or split a contiguous run of tool calls / thinking steps.
    if (item.type === "agent_message" && item.text.trim().length === 0) {
      continue;
    }

    if (isActivityStep(item)) {
      buffer.push({ item, index: i });
      if (item.type === "tool_call" && (item.images?.length ?? 0) > 0) {
        flushBuffer();
        const images = (item.images ?? []).filter((image) => {
          const key = `${image.name ?? ""}:${image.data_b64}`;
          if (seenImages.has(key)) return false;
          seenImages.add(key);
          return true;
        });
        if (images.length > 0) {
          out.push({
            type: "tool_images",
            id: `tool-image:${item.tool_call_id}`,
            toolCallId: item.tool_call_id,
            title: item.title,
            images,
            tsMs: item.ts_ms,
          });
        }
      }
      continue;
    }

    flushBuffer();
    out.push({
      type: "item",
      id: stableItemKey(item, i),
      item,
    });
  }

  flushBuffer();
  return out;
}

export function formatActivityGroupSummary(group: ActivityGroupEntry): string {
  const parts: string[] = [];
  if (group.toolCallCount > 0) {
    parts.push(
      `${group.toolCallCount} ${group.toolCallCount === 1 ? "tool call" : "tool calls"}`,
    );
  }
  if (group.thoughtCount > 0) {
    parts.push(
      `${group.thoughtCount} ${group.thoughtCount === 1 ? "thought" : "thoughts"}`,
    );
  }
  if (group.permissionCount > 0) {
    parts.push(
      `${group.permissionCount} ${group.permissionCount === 1 ? "approval" : "approvals"}`,
    );
  }
  return parts.join(" · ") || `${group.items.length} steps`;
}
