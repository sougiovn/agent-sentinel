import { For, Show, createEffect, createMemo, createSignal, onCleanup, onSettled } from "solid-js";
import { Portal, type JSX } from "@solidjs/web";
import { AgentIcon } from "../../components/AgentIcon";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge } from "../../components/primitives";
import type { ProjectDetail, ProjectPrNode, ProjectRepoSummary, ProjectRoomNode, ProjectSessionNode } from "../../daemon/generated/protocol";
import { folderName, repoGroupFromPrId, sessionStatusVariant } from "../../lib/format";
import { isPrWatchPaused, prLifecycleOf } from "../prs/grouping";
import {
  buildGraphLayout,
  projectNodeKey,
  projectRoomTitle,
  projectSessionTitle,
  type GraphEdge,
  type GraphNode,
  type ProjectNodeKind,
  type ProjectNodeRef,
} from "./grouping";

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

function lifecycleVariant(pr: ProjectPrNode["pr"]): "success" | "secondary" | "info" {
  const lifecycle = prLifecycleOf(pr);
  return lifecycle === "merged" ? "success" : lifecycle === "closed" ? "secondary" : "info";
}

function SessionNodeLabel(props: { node: ProjectSessionNode }) {
  const archived = () => props.node.archived_at != null;
  return (
    <div class="flex min-w-0 flex-col gap-0.5">
      <div class="flex min-w-0 items-center gap-1.5">
        <AgentIcon agent={props.node.agent} class="h-3.5 w-3.5 shrink-0" />
        <span class="truncate text-xs font-semibold text-foreground">{projectSessionTitle(props.node)}</span>
      </div>
      <div class="flex min-w-0 items-center gap-1 text-[10px] text-muted-foreground">
        <span class={["h-1.5 w-1.5 shrink-0 rounded-full", props.node.status === "error" ? "bg-status-error" : props.node.status === "running" ? "bg-status-active" : "bg-status-idle"].join(" ")} />
        <span class="truncate">{props.node.status}</span>
        <Show when={props.node.project_origin === "attached"}>
          <span>· attached</span>
        </Show>
        <Show when={archived()}>
          <span class="text-status-warning">· archived</span>
        </Show>
      </div>
    </div>
  );
}

function RoomNodeLabel(props: { node: ProjectRoomNode }) {
  const archived = () => props.node.archived_at != null;
  return (
    <div class="flex min-w-0 flex-col gap-0.5">
      <div class="flex min-w-0 items-center gap-1.5">
        <PhosphorIcon name="robot" class="h-3.5 w-3.5 shrink-0 text-status-running" />
        <span class="truncate text-xs font-semibold text-foreground">{projectRoomTitle(props.node)}</span>
      </div>
      <div class="flex min-w-0 items-center gap-1 text-[10px] text-muted-foreground">
        <span class="shrink-0">Room · {props.node.member_count} bot{props.node.member_count === 1 ? "" : "s"}</span>
        <Show when={props.node.project_origin === "attached"}>
          <span>· attached</span>
        </Show>
        <Show when={archived()}>
          <span class="text-status-warning">· archived</span>
        </Show>
      </div>
    </div>
  );
}

function PrNodeLabel(props: { node: ProjectPrNode }) {
  const pr = () => props.node.pr;
  return (
    <div class="flex min-w-0 flex-col gap-0.5">
      <div class="flex min-w-0 items-center gap-1.5">
        <PhosphorIcon name="git-pull-request" class="h-3.5 w-3.5 shrink-0 text-action" />
        <span class="truncate text-xs font-semibold text-foreground">{pr().title || `${repoGroupFromPrId(pr().id).repo} ${repoGroupFromPrId(pr().id).number}`}</span>
      </div>
      <div class="flex min-w-0 items-center gap-1 text-[10px] text-muted-foreground">
        <Badge variant={lifecycleVariant(pr())} class="px-1 py-0 text-[9px]">{prLifecycleOf(pr())}</Badge>
        <Show when={isPrWatchPaused(pr()) && prLifecycleOf(pr()) === "open"}>
          <Badge variant="warning" class="px-1 py-0 text-[9px]">Paused</Badge>
        </Show>
        <Show when={pr().human_open > 0}>
          <span class="text-status-waiting">{pr().human_open} comment{pr().human_open === 1 ? "" : "s"}</span>
        </Show>
      </div>
    </div>
  );
}

function RepoNodeLabel(props: { node: ProjectRepoSummary }) {
  return (
    <div class="flex min-w-0 flex-col gap-0.5">
      <div class="flex min-w-0 items-center gap-1.5">
        <PhosphorIcon name="folders" class="h-3.5 w-3.5 shrink-0 text-action" />
        <span class="truncate text-xs font-semibold text-foreground">{props.node.label}</span>
      </div>
      <div class="truncate font-mono text-[10px] text-muted-foreground">{props.node.repo_key}</div>
    </div>
  );
}

function graphNodeVisual(node: GraphNode, detail: ProjectDetail) {
  switch (node.kind) {
    case "session": {
      const item = detail.sessions.find((s) => s.session_id === node.id);
      return item ? <SessionNodeLabel node={item} /> : null;
    }
    case "room": {
      const item = detail.rooms.find((r) => r.room_id === node.id);
      return item ? <RoomNodeLabel node={item} /> : null;
    }
    case "pr": {
      const item = detail.prs.find((p) => p.pr.id === node.id);
      return item ? <PrNodeLabel node={item} /> : null;
    }
    case "repo": {
      const item = detail.repos.find((r) => r.repo_key === node.id);
      return item ? <RepoNodeLabel node={item} /> : null;
    }
  }
}

function isArchivedNode(node: GraphNode, detail: ProjectDetail): boolean {
  if (node.kind === "session") return detail.sessions.find((s) => s.session_id === node.id)?.archived_at != null;
  if (node.kind === "room") return detail.rooms.find((r) => r.room_id === node.id)?.archived_at != null;
  return false;
}

type EdgeBox = { x: number; y: number; width: number; height: number };

function edgePath(edge: GraphEdge, nodes: Map<string, EdgeBox>): string | null {
  const from = nodes.get(edge.from);
  const to = nodes.get(edge.to);
  if (!from || !to) return null;
  const fy = from.y + from.height / 2;
  const ty = to.y + to.height / 2;
  if (from.x <= to.x) {
    const fx = from.x + from.width;
    const tx = to.x;
    const dx = Math.max(36, Math.abs(tx - fx) * 0.5);
    return `M ${fx} ${fy} C ${fx + dx} ${fy}, ${tx - dx} ${ty}, ${tx} ${ty}`;
  }
  const fx = from.x;
  const tx = to.x + to.width;
  const dx = Math.max(36, Math.abs(fx - tx) * 0.5);
  return `M ${fx} ${fy} C ${fx - dx} ${fy}, ${tx + dx} ${ty}, ${tx} ${ty}`;
}

function GraphControlButton(props: {
  control: string;
  label: string;
  active?: boolean;
  onClick: () => void;
  children: JSX.Element;
}) {
  return (
    <button
      type="button"
      data-graph-control={props.control}
      aria-label={props.label}
      title={props.label}
      aria-pressed={props.active === undefined ? undefined : props.active ? "true" : "false"}
      onClick={props.onClick}
      class={[
        "flex h-8 w-8 cursor-pointer touch-manipulation items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:h-9 pointer-coarse:w-9",
        props.active
          ? "bg-accent text-foreground"
          : "text-muted-foreground hover:bg-accent hover:text-foreground active:bg-accent active:text-foreground",
      ].join(" ")}
    >
      {props.children}
    </button>
  );
}

function ArchivedStackControl(props: {
  count: number;
  expanded: boolean;
  onToggle: () => void;
  class?: string;
  style?: JSX.CSSProperties;
}) {
  return (
    <div
      data-project-archived-stack=""
      data-count={props.count}
      data-expanded={props.expanded ? "true" : "false"}
      class={props.class ?? "relative"}
      style={props.style}
    >
      <Show when={!props.expanded && props.count > 1}>
        <div
          aria-hidden="true"
          class="pointer-events-none absolute inset-x-2 top-2 h-full rounded-xl border border-dashed border-border bg-card/50"
        />
        <div
          aria-hidden="true"
          class="pointer-events-none absolute inset-x-1 top-1 h-full rounded-xl border border-dashed border-border bg-card/70"
        />
      </Show>
      <button
        type="button"
        data-project-archived-stack-toggle=""
        aria-expanded={props.expanded ? "true" : "false"}
        aria-label={
          props.expanded
            ? `Collapse ${props.count} archived item${props.count === 1 ? "" : "s"}`
            : `Expand ${props.count} archived item${props.count === 1 ? "" : "s"}`
        }
        title={
          props.expanded ? "Collapse archived sessions and rooms" : "Expand archived sessions and rooms"
        }
        onClick={(e) => {
          e.stopPropagation();
          props.onToggle();
        }}
        onPointerDown={(e) => e.stopPropagation()}
        class={[
          "relative flex h-full w-full cursor-pointer touch-manipulation items-center rounded-xl border border-dashed border-border text-left shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          props.expanded
            ? "gap-1.5 bg-card/70 px-2.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            : "gap-2 bg-card px-2.5 py-1.5 hover:bg-accent active:bg-accent",
        ].join(" ")}
      >
        <Show
          when={!props.expanded}
          fallback={
            <>
              <PhosphorIcon name="archive" class="h-3.5 w-3.5 shrink-0" />
              <span class="min-w-0 flex-1 truncate text-[11px] font-medium">Archived ({props.count})</span>
            </>
          }
        >
          <span class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-secondary text-muted-foreground">
            <PhosphorIcon name="archive" class="h-4 w-4" />
          </span>
          <span class="min-w-0 flex-1">
            <span class="block truncate text-xs font-semibold text-foreground">Archived ({props.count})</span>
            <span class="block truncate text-[10px] text-muted-foreground">
              Sessions &amp; rooms · click to expand
            </span>
          </span>
        </Show>
        <PhosphorIcon
          name="caret-down"
          class={[
            "h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform",
            props.expanded ? "rotate-180" : "",
          ].join(" ")}
        />
      </button>
    </div>
  );
}

export function ProjectGraph(props: {
  detail: ProjectDetail;
  selectedKey: string | null;
  onSelect: (node: ProjectNodeRef) => void;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onRenameNode?: (node: { kind: "session" | "room"; id: string }) => void;
  onArchiveNode?: (node: { kind: "session" | "room"; id: string }) => void;
}) {
  const [archivedExpanded, setArchivedExpanded] = createSignal(false);
  let activeProjectId = props.detail.project.id;
  createEffect(
    () => props.detail.project.id,
    (projectId) => {
      if (projectId === activeProjectId) return;
      activeProjectId = projectId;
      setArchivedExpanded(false);
    },
  );
  const layout = createMemo(() => buildGraphLayout(props.detail, { archivedExpanded: archivedExpanded() }));
  const edgeBoxes = createMemo(() => {
    const boxes = new Map<string, EdgeBox>();
    for (const node of layout().nodes) boxes.set(node.key, node);
    const stack = layout().archivedStack;
    if (stack && !stack.expanded) {
      for (const key of stack.keys) boxes.set(key, stack);
    }
    return boxes;
  });
  const paths = createMemo(() =>
    layout()
      .edges.map((edge) => ({ edge, d: edgePath(edge, edgeBoxes()) }))
      .filter((e): e is { edge: GraphEdge; d: string } => e.d != null),
  );
  const [scale, setScale] = createSignal(1);
  const [pan, setPan] = createSignal({ x: 0, y: 0 });
  const [container, setContainer] = createSignal<HTMLDivElement | null>(null);
  const [size, setSize] = createSignal({ w: 0, h: 0 });
  const [menu, setMenu] = createSignal<{ kind: "session" | "room"; id: string; x: number; y: number } | null>(null);
  let drag: { pointerId: number; startX: number; startY: number; panX: number; panY: number; moved: boolean } | null = null;
  let fitTimer: number | null = null;

  const cancelScheduledFit = () => {
    if (fitTimer !== null) {
      window.clearTimeout(fitTimer);
      fitTimer = null;
    }
  };
  onCleanup(cancelScheduledFit);

  const fit = () => {
    cancelScheduledFit();
    const l = layout();
    const w = size().w;
    if (w <= 0) return;
    const nextScale = clamp(w / l.width, 0.25, 1);
    setScale(nextScale);
    setPan({
      x: Math.max(0, (w - l.width * nextScale) / 2),
      y: 12,
    });
  };

  onSettled(() => {
    const el = container();
    if (!el) return;
    let lastWidth = 0;
    const measure = (autoFit: boolean) => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const widthChanged = Math.abs(rect.width - lastWidth) >= 1;
      lastWidth = rect.width;
      setSize({ w: rect.width, h: rect.height });
      // Refit after a resize settles (e.g. the node panel stops dragging), not on every pixel.
      if (autoFit && widthChanged) {
        cancelScheduledFit();
        fitTimer = window.setTimeout(() => {
          fitTimer = null;
          fit();
        }, 120);
      }
    };
    measure(false);
    fit();
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => measure(true));
      ro.observe(el);
    }
    return () => {
      cancelScheduledFit();
      ro?.disconnect();
    };
  });

  createEffect(
    () => ({ id: props.detail.project.id, w: layout().width, h: layout().height }),
    () => {
      queueMicrotask(fit);
    },
  );

  const zoomAt = (clientX: number, clientY: number, factor: number) => {
    const el = container();
    if (!el) return;
    cancelScheduledFit();
    const rect = el.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const prev = scale();
    const next = clamp(prev * factor, 0.25, 2.5);
    const ratio = next / prev;
    const current = pan();
    setScale(next);
    setPan({ x: x - (x - current.x) * ratio, y: y - (y - current.y) * ratio });
  };

  const zoomBy = (factor: number) => {
    const el = container();
    if (!el) return;
    const rect = el.getBoundingClientRect();
    zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, factor);
  };

  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    zoomAt(e.clientX, e.clientY, factor);
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const target = e.target as Element | null;
    if (
      target?.closest("[data-project-node]") ||
      target?.closest("[data-graph-control]") ||
      target?.closest("[data-project-archived-stack]")
    )
      return;
    const current = pan();
    drag = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, panX: current.x, panY: current.y, moved: false };
    const el = container();
    try {
      el?.setPointerCapture?.(e.pointerId);
    } catch {
      // Synthetic events in tests may not carry a pointer id.
    }
  };

  const onPointerMove = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (Math.abs(dx) + Math.abs(dy) > 2) drag.moved = true;
    setPan({ x: drag.panX + dx, y: drag.panY + dy });
  };

  const endDrag = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    try {
      container()?.releasePointerCapture?.(e.pointerId);
    } catch {
      // ignore
    }
    drag = null;
  };

  onCleanup(() => {
    drag = null;
  });

  createEffect(
    () => menu(),
    (open) => {
      if (!open) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        setMenu(null);
      };
      const onDown = (e: PointerEvent) => {
        const target = e.target as Element | null;
        if (target?.closest?.("[data-context-menu]")) return;
        setMenu(null);
      };
      const onScroll = () => setMenu(null);
      window.addEventListener("keydown", onKey);
      document.addEventListener("pointerdown", onDown, true);
      window.addEventListener("scroll", onScroll, true);
      onCleanup(() => {
        window.removeEventListener("keydown", onKey);
        document.removeEventListener("pointerdown", onDown, true);
        window.removeEventListener("scroll", onScroll, true);
      });
    },
  );

  const menuAction = (action: "edit-name" | "archive") => {
    const target = menu();
    setMenu(null);
    if (!target) return;
    if (action === "edit-name") props.onRenameNode?.({ kind: target.kind, id: target.id });
    else props.onArchiveNode?.({ kind: target.kind, id: target.id });
  };

  return (
    <div
      ref={setContainer}
      data-project-graph=""
      data-fullscreen={props.fullscreen ? "true" : undefined}
      class={[
        "relative w-full touch-none overflow-hidden select-none",
        props.fullscreen
          ? "min-h-0 flex-1 rounded-none border-0 bg-card/40"
          : "h-[420px] min-h-[300px] rounded-xl border border-border bg-card/40",
      ].join(" ")}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onWheel={onWheel}
      tabindex={0}
      aria-label="Project graph. Drag to pan, scroll to zoom."
    >
      <div
        class="absolute right-2 top-2 z-10 flex items-center gap-0.5 rounded-lg border border-border bg-card/95 p-0.5 shadow-xs backdrop-blur-sm"
        data-graph-control
      >
        <GraphControlButton control="zoom-in" label="Zoom in" onClick={() => zoomBy(1.2)}>
          <PhosphorIcon name="plus" class="h-[18px] w-[18px]" />
        </GraphControlButton>
        <GraphControlButton control="zoom-out" label="Zoom out" onClick={() => zoomBy(1 / 1.2)}>
          <PhosphorIcon name="minus" class="h-[18px] w-[18px]" />
        </GraphControlButton>
        <GraphControlButton control="fit" label="Fit to view" onClick={fit}>
          <PhosphorIcon name="frame-corners" class="h-[18px] w-[18px]" />
        </GraphControlButton>
        <Show when={props.onToggleFullscreen}>
          <GraphControlButton
            control="fullscreen"
            label={props.fullscreen ? "Exit full screen" : "Full screen"}
            active={props.fullscreen}
            onClick={() => props.onToggleFullscreen?.()}
          >
            <PhosphorIcon name={props.fullscreen ? "corners-in" : "corners-out"} class="h-[18px] w-[18px]" />
          </GraphControlButton>
        </Show>
      </div>
      <div
        data-graph-canvas=""
        style={{
          width: `${layout().width}px`,
          height: `${layout().height}px`,
          transform: `translate(${pan().x}px, ${pan().y}px) scale(${scale()})`,
          "transform-origin": "0 0",
        }}
        class="absolute left-0 top-0"
      >
        <svg
          width={layout().width}
          height={layout().height}
          viewBox={`0 0 ${layout().width} ${layout().height}`}
          class="pointer-events-none absolute inset-0 text-border-strong"
          aria-hidden="true"
        >
          <For each={layout().columns}>
            {(col) => (
              <text x={col.x} y={22} class="fill-muted-foreground text-[11px] font-semibold uppercase tracking-wider">
                {col.label}
              </text>
            )}
          </For>
          <For each={paths()}>
            {(item) => (
              <path
                data-project-edge={`${item.edge.from}->${item.edge.to}`}
                d={item.d}
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-opacity="0.55"
              />
            )}
          </For>
        </svg>
        <Show when={layout().archivedStack}>
          {(stack) => (
            <ArchivedStackControl
              count={stack().count}
              expanded={stack().expanded}
              onToggle={() => setArchivedExpanded((open) => !open)}
              class="absolute"
              style={{
                left: `${stack().x}px`,
                top: `${stack().y}px`,
                width: `${stack().width}px`,
                height: `${stack().height}px`,
              }}
            />
          )}
        </Show>
        <For each={layout().nodes} keyed={(n) => n.key}>
          {(node) => {
            const archived = () => isArchivedNode(node(), props.detail);
            return (
              <button
                type="button"
                tabindex={0}
                data-project-node={node().key}
                data-node-kind={node().kind}
                data-archived={archived() ? "true" : undefined}
                aria-pressed={props.selectedKey === node().key ? "true" : "false"}
                aria-haspopup={
                  !archived() && (node().kind === "session" || node().kind === "room") ? "menu" : undefined
                }
                onClick={(e) => {
                  e.stopPropagation();
                  props.onSelect({ kind: node().kind, id: node().id });
                }}
                onContextMenu={(e) => {
                  const target = node();
                  if (target.kind !== "session" && target.kind !== "room") return;
                  e.preventDefault();
                  e.stopPropagation();
                  if (archived()) return;
                  setMenu({ kind: target.kind, id: target.id, x: e.clientX, y: e.clientY });
                }}
                onPointerDown={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    e.stopPropagation();
                    props.onSelect({ kind: node().kind, id: node().id });
                  }
                }}
                title={node().key}
                style={{
                  left: `${node().x}px`,
                  top: `${node().y}px`,
                  width: `${node().width}px`,
                  height: `${node().height}px`,
                }}
                class={[
                  "absolute flex cursor-pointer touch-manipulation items-center gap-2 rounded-xl border bg-card px-2.5 py-1.5 text-left shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  props.selectedKey === node().key
                    ? "border-ring ring-2 ring-ring/40"
                    : "border-border hover:bg-accent active:bg-accent",
                  archived() ? "border-dashed opacity-65" : "",
                ].join(" ")}
              >
                <span class="min-w-0 flex-1">{graphNodeVisual(node(), props.detail)}</span>
              </button>
            );
          }}
        </For>
      </div>
      <Show when={menu()}>
        {(m) => {
          const itemCls =
            "flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs font-medium text-foreground hover:bg-accent active:bg-accent focus-visible:outline-none focus-visible:bg-accent";
          return (
            <Portal>
              <div
                data-context-menu=""
                data-graph-node-menu=""
                role="menu"
                aria-label={m().kind === "session" ? "Session actions" : "Room actions"}
                style={{
                  left: `${Math.max(8, Math.min(m().x, window.innerWidth - 184))}px`,
                  top: `${Math.max(8, Math.min(m().y, window.innerHeight - 112))}px`,
                }}
                class="fixed z-[100] min-w-[152px] rounded-lg border border-border bg-popover p-1 shadow-lg"
                onContextMenu={(e) => e.preventDefault()}
                onPointerDown={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  role="menuitem"
                  data-graph-node-action="edit-name"
                  onClick={(e) => {
                    e.stopPropagation();
                    menuAction("edit-name");
                  }}
                  class={itemCls}
                >
                  <PhosphorIcon name="pencil-simple" class="h-3.5 w-3.5 text-muted-foreground" /> Edit name
                </button>
                <div class="my-1 h-px bg-border" />
                <button
                  type="button"
                  role="menuitem"
                  data-graph-node-action="archive"
                  onClick={(e) => {
                    e.stopPropagation();
                    menuAction("archive");
                  }}
                  class={itemCls}
                >
                  <PhosphorIcon name="archive" class="h-3.5 w-3.5 text-muted-foreground" /> Archive
                </button>
              </div>
            </Portal>
          );
        }}
      </Show>
    </div>
  );
}

export function ProjectGroupedList(props: {
  detail: ProjectDetail;
  selectedKey: string | null;
  onSelect: (node: ProjectNodeRef) => void;
}) {
  const [archivedExpanded, setArchivedExpanded] = createSignal(false);
  let activeProjectId = props.detail.project.id;
  createEffect(
    () => props.detail.project.id,
    (projectId) => {
      if (projectId === activeProjectId) return;
      activeProjectId = projectId;
      setArchivedExpanded(false);
    },
  );
  const groups = createMemo(() => {
    const detail = props.detail;
    const sessions = detail.sessions.filter((s) => s.archived_at == null);
    const rooms = detail.rooms.filter((r) => r.archived_at == null);
    const archivedSessions = detail.sessions.filter((s) => s.archived_at != null);
    const archivedRooms = detail.rooms.filter((r) => r.archived_at != null);
    return {
      sessions,
      rooms,
      prs: detail.prs,
      repos: detail.repos,
      archivedSessions,
      archivedRooms,
      archivedCount: archivedSessions.length + archivedRooms.length,
    };
  });

  const nodeButton = (
    kind: ProjectNodeKind,
    id: string,
    content: () => any,
    extra?: () => any,
    archived = false,
  ) => {
    const key = `${kind}:${id}`;
    return (
      <button
        type="button"
        tabindex={0}
        data-project-list-node={key}
        data-archived={archived ? "true" : undefined}
        aria-pressed={props.selectedKey === key ? "true" : "false"}
        onClick={() => props.onSelect({ kind, id })}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            props.onSelect({ kind, id });
          }
        }}
        class={[
          "flex w-full min-w-0 cursor-pointer touch-manipulation items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          props.selectedKey === key
            ? "border-ring bg-accent"
            : archived
              ? "border-dashed border-border bg-card/60 opacity-75 hover:bg-accent hover:opacity-100"
              : "border-border bg-card hover:bg-muted",
        ].join(" ")}
      >
        <span class="min-w-0 flex-1">{content()}</span>
        {extra?.()}
      </button>
    );
  };

  return (
    <div data-project-grouped-list="" class="space-y-4">
      <Show when={groups().sessions.length > 0}>
        <section class="space-y-1.5">
          <h3 class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Sessions</h3>
          <For each={groups().sessions} keyed={(s) => s.session_id}>
            {(session) =>
              nodeButton(
                "session",
                session().session_id,
                () => (
                  <span class="flex min-w-0 items-center gap-2">
                    <AgentIcon agent={session().agent} class="h-4 w-4 shrink-0" />
                    <span class="min-w-0 flex-1">
                      <span class="block truncate text-xs font-semibold text-foreground">{projectSessionTitle(session())}</span>
                      <span class="block truncate font-mono text-[10px] text-muted-foreground">{session().cwd}</span>
                    </span>
                  </span>
                ),
                () => (
                  <Badge variant={sessionStatusVariant(session().status)}>{session().status}</Badge>
                ),
              )
            }
          </For>
        </section>
      </Show>
      <Show when={groups().rooms.length > 0}>
        <section class="space-y-1.5">
          <h3 class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Rooms</h3>
          <For each={groups().rooms} keyed={(r) => r.room_id}>
            {(room) =>
              nodeButton(
                "room",
                room().room_id,
                () => (
                  <span class="min-w-0">
                    <span class="block truncate text-xs font-semibold text-foreground">{projectRoomTitle(room())}</span>
                    <span class="block truncate text-[10px] text-muted-foreground">
                      {room().member_count} bot{room().member_count === 1 ? "" : "s"} · {folderName(room().cwd)}
                    </span>
                  </span>
                ),
                () => <Badge variant="info">Room</Badge>,
              )
            }
          </For>
        </section>
      </Show>
      <Show when={groups().prs.length > 0}>
        <section class="space-y-1.5">
          <h3 class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Pull requests</h3>
          <For each={groups().prs} keyed={(p) => p.pr.id}>
            {(item) =>
              nodeButton(
                "pr",
                item().pr.id,
                () => (
                  <span class="min-w-0">
                    <span class="block truncate text-xs font-semibold text-foreground">
                      {item().pr.title || item().pr.id}
                    </span>
                    <span class="block truncate font-mono text-[10px] text-muted-foreground">{item().pr.id}</span>
                  </span>
                ),
                () => (
                  <span class="flex shrink-0 items-center gap-1">
                    <Badge variant={lifecycleVariant(item().pr)}>{prLifecycleOf(item().pr)}</Badge>
                    <Show when={isPrWatchPaused(item().pr) && prLifecycleOf(item().pr) === "open"}>
                      <Badge variant="warning">Paused</Badge>
                    </Show>
                  </span>
                ),
              )
            }
          </For>
        </section>
      </Show>
      <Show when={groups().repos.length > 0}>
        <section class="space-y-1.5">
          <h3 class="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Repositories</h3>
          <For each={groups().repos} keyed={(r) => r.repo_key}>
            {(repo) =>
              nodeButton(
                "repo",
                repo().repo_key,
                () => (
                  <span class="min-w-0">
                    <span class="block truncate text-xs font-semibold text-foreground">{repo().label}</span>
                    <span class="block truncate font-mono text-[10px] text-muted-foreground">{repo().repo_key}</span>
                  </span>
                ),
                () => (
                  <Badge variant="secondary">
                    {repo().session_ids.length + repo().room_ids.length} linked
                  </Badge>
                ),
              )
            }
          </For>
        </section>
      </Show>
      <Show when={groups().archivedCount > 0}>
        <section data-project-archived-section="" class="space-y-1.5">
          <ArchivedStackControl
            count={groups().archivedCount}
            expanded={archivedExpanded()}
            onToggle={() => setArchivedExpanded((open) => !open)}
            class={archivedExpanded() ? "relative h-8" : "relative h-14"}
          />
          <Show when={archivedExpanded()}>
            <div data-project-archived-list="" class="space-y-2 pt-1">
              <For each={groups().archivedSessions} keyed={(s) => s.session_id}>
                {(session) =>
                  nodeButton(
                    "session",
                    session().session_id,
                    () => (
                      <span class="flex min-w-0 items-center gap-2">
                        <AgentIcon agent={session().agent} class="h-4 w-4 shrink-0" />
                        <span class="min-w-0 flex-1">
                          <span class="block truncate text-xs font-semibold text-foreground">
                            {projectSessionTitle(session())}
                          </span>
                          <span class="block truncate font-mono text-[10px] text-muted-foreground">
                            {session().cwd}
                          </span>
                        </span>
                      </span>
                    ),
                    () => (
                      <span class="flex shrink-0 items-center gap-1">
                        <Badge variant={sessionStatusVariant(session().status)}>{session().status}</Badge>
                        <Badge variant="secondary">archived</Badge>
                      </span>
                    ),
                    true,
                  )
                }
              </For>
              <For each={groups().archivedRooms} keyed={(r) => r.room_id}>
                {(room) =>
                  nodeButton(
                    "room",
                    room().room_id,
                    () => (
                      <span class="min-w-0">
                        <span class="block truncate text-xs font-semibold text-foreground">
                          {projectRoomTitle(room())}
                        </span>
                        <span class="block truncate text-[10px] text-muted-foreground">
                          {room().member_count} bot{room().member_count === 1 ? "" : "s"} ·{" "}
                          {folderName(room().cwd)}
                        </span>
                      </span>
                    ),
                    () => (
                      <span class="flex shrink-0 items-center gap-1">
                        <Badge variant="info">Room</Badge>
                        <Badge variant="secondary">archived</Badge>
                      </span>
                    ),
                    true,
                  )
                }
              </For>
            </div>
          </Show>
        </section>
      </Show>
      <Show
        when={
          groups().sessions.length +
            groups().rooms.length +
            groups().prs.length +
            groups().repos.length +
            groups().archivedCount >
          0
        }
        fallback={
          <div class="rounded-xl border border-dashed border-border p-6 text-center text-xs text-muted-foreground">
            This project has no sessions, rooms, PRs or repositories yet.
          </div>
        }
      >
        {null}
      </Show>
    </div>
  );
}
