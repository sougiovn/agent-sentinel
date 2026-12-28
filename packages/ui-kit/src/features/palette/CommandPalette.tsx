import { Dialog, DialogBackdrop, DialogContent, DialogDescription, DialogTitle } from "@ui-sdk/solid";
import { For, Show, createEffect, createMemo, createSignal, onSettled } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useNavigation } from "../../app/navigation";
import type { ShellView } from "../../app/LeashApp";
import { BottomSheet } from "../../components/BottomSheet";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import { isLocalHost } from "../../daemon/hosts";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { useHotkeys } from "../../hooks/useHotkeys";
import { folderName } from "../../lib/format";
import { ApprovalsOverlay } from "../approvals/Approvals";
import { useFeatures, type FeatureContextValue } from "../context";
import {
  CommandPaletteContext,
  createCommandPalette,
  filterCommands,
  useCommandPalette,
  type CommandPaletteController,
  type PaletteCommand,
} from "./commands";

function PaletteList(props: { controller: CommandPaletteController; autofocus: boolean }) {
  const [query, setQuery] = createSignal("");
  const [active, setActive] = createSignal(0);
  let inputEl: HTMLInputElement | undefined;
  const items = createMemo(() => filterCommands(props.controller.commands(), query()));

  createEffect(
    () => items().length,
    (len) => {
      if (active() >= len) setActive(Math.max(0, len - 1));
    },
  );
  queueMicrotask(() => {
    if (props.autofocus) inputEl?.focus();
  });

  function run(cmd: PaletteCommand) {
    props.controller.close();
    cmd.run();
  }

  function onKeyDown(e: KeyboardEvent) {
    const list = items();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (list.length > 0) setActive((i) => (i + 1) % list.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (list.length > 0) setActive((i) => (i - 1 + list.length) % list.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const cmd = list[active()];
      if (cmd) run(cmd);
    }
  }

  return (
    <div data-command-palette="" class="flex min-h-0 flex-1 flex-col">
      <div class="flex items-center gap-2 border-b border-border px-3 py-2.5">
        <PhosphorIcon name="magnifying-glass" class="h-4 w-4 shrink-0 text-muted-foreground" />
        <input
          ref={inputEl}
          type="search"
          name="palette-query"
          value={query()}
          onInput={(e) => {
            setQuery(e.currentTarget.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          placeholder="Search views, sessions, hosts or actions…"
          aria-label="Search commands"
          autocomplete="off"
          class="w-full bg-transparent text-[16px] text-foreground placeholder:text-muted-foreground focus:outline-none pointer-fine:text-sm"
        />
      </div>
      <div role="listbox" class="scroll-touch max-h-96 flex-1 overflow-y-auto p-1.5 pointer-coarse:max-h-none">
        <Show
          when={items().length > 0}
          fallback={<div class="px-3 py-8 text-center text-xs text-muted-foreground">No commands match "{query()}".</div>}
        >
          <For each={items()}>
            {(cmd, index) => (
              <>
                <Show when={index() === 0 || items()[index() - 1]?.group !== cmd.group}>
                  <div class="px-2.5 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">{cmd.group}</div>
                </Show>
                <button
                  type="button"
                  role="option"
                  data-command={cmd.id}
                  aria-selected={active() === index() ? "true" : "false"}
                  onMouseEnter={() => setActive(index())}
                  onClick={() => run(cmd)}
                  class={[
                    "flex w-full cursor-pointer touch-manipulation items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors pointer-coarse:py-3",
                    active() === index() ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-muted/70",
                  ].join(" ")}
                >
                  <div class="min-w-0 flex-1">
                    <div class="truncate font-medium text-foreground pointer-coarse:text-sm">{cmd.title}</div>
                    <Show when={cmd.subtitle}>{(sub) => <div class="truncate font-mono text-[10px] text-muted-foreground">{sub()}</div>}</Show>
                  </div>
                  <Show when={cmd.badge}>{(b) => <Badge variant={cmd.badgeVariant ?? "secondary"}>{b()}</Badge>}</Show>
                </button>
              </>
            )}
          </For>
        </Show>
      </div>
      <div class="hidden items-center justify-end border-t border-border bg-muted/30 px-3 py-1.5 text-[10px] text-muted-foreground lg:flex">
        <span>{items().length} results</span>
      </div>
    </div>
  );
}

/** A top-anchored dialog on wide screens, a tall sheet on narrow ones. */
export function CommandPalette(props: { controller: CommandPaletteController }) {
  const bp = useBreakpoint();
  return (
    <Show
      when={bp.isWide()}
      fallback={
        <BottomSheet open={props.controller.isOpen()} onOpenChange={props.controller.setOpen} title="Commands" tall>
          <Show when={props.controller.isOpen()}>
            <div class="-mx-4 -my-3 flex min-h-0 flex-col">
              <PaletteList controller={props.controller} autofocus={false} />
            </div>
          </Show>
        </BottomSheet>
      }
    >
      <Dialog open={props.controller.isOpen()} onOpenChange={(o) => props.controller.setOpen(o)}>
        <DialogBackdrop class="fixed inset-0 z-50 bg-black/45 dark:bg-black/70 backdrop-blur-xs" />
        <DialogContent
          data-overlay="palette"
          class="fixed left-1/2 top-[16%] z-50 flex w-full max-w-xl -translate-x-1/2 flex-col overflow-hidden rounded-lg border border-border bg-popover shadow-2xl"
        >
          <DialogTitle class="sr-only">Command palette</DialogTitle>
          <DialogDescription class="sr-only">Search views, sessions, hosts and actions</DialogDescription>
          <Show when={props.controller.isOpen()}>
            <PaletteList controller={props.controller} autofocus />
          </Show>
        </DialogContent>
      </Dialog>
    </Show>
  );
}

function optionalFeatures(): FeatureContextValue | null {
  try {
    return useFeatures();
  } catch {
    // Solid 2 throws for a context without a provider; the palette also works without features.
    return null;
  }
}

/**
 * Go to each view, open a session or room, start a session, open the approvals. Remote hosts
 * come from the remotes feature, which contributes its own commands.
 */
function useBuiltinCommands(views: () => ShellView[], openApprovals: () => void): () => PaletteCommand[] {
  const daemon = useDaemon();
  const nav = useNavigation();
  const features = optionalFeatures();
  return () => {
    const list: PaletteCommand[] = [];
    if (features) {
      list.push({
        id: "action:new-session",
        group: "Actions",
        title: "New session",
        subtitle: "Start an ACP session, a bot room or a PTY agent",
        keywords: "create start agent acp pty room",
        run: () => features.newSession.open(),
      });
    }
    const approvals = daemon.approvalCount();
    list.push({
      id: "action:approvals",
      group: "Actions",
      title: "Open approvals",
      subtitle: "Pending tool permission requests across sessions",
      badge: String(approvals),
      badgeVariant: approvals > 0 ? "warning" : "secondary",
      keywords: "permissions pending allow deny inbox",
      run: openApprovals,
    });
    for (const view of views()) {
      list.push({
        id: `view:${view.id}`,
        group: "Views",
        title: `Go to ${view.label}`,
        keywords: `view ${view.id}`,
        run: () => (view.id === "sessions" ? nav.select(null, { replace: true }) : nav.navigate(view.id)),
      });
    }
    for (const s of daemon.allSessions()) {
      const hostPrefix = isLocalHost(s.hostId) ? "" : `[${s.hostName}] `;
      list.push({
        id: isLocalHost(s.hostId) ? `session:${s.id}` : `session:${s.hostId}:${s.id}`,
        group: "Sessions",
        title: s.title || folderName(s.cwd),
        subtitle: `${hostPrefix}${s.agent} · ${s.cwd}${s.worktree_branch ? ` · branch ${s.worktree_branch}` : ""}`,
        badge: s.pending_approvals > 0 ? `${s.pending_approvals} approval` : s.status,
        badgeVariant: s.pending_approvals > 0 ? "warning" : "secondary",
        keywords: `${s.hostName} ${s.hostId} ${s.agent} ${s.status} ${s.worktree_branch ?? ""} ${s.id}`,
        run: () => nav.select({ kind: "session", id: s.id, hostId: s.hostId }),
      });
    }
    if (features?.slots.rooms) {
      for (const r of daemon.allRooms()) {
        const hostPrefix = isLocalHost(r.hostId) ? "" : `[${r.hostName}] `;
        list.push({
          id: isLocalHost(r.hostId) ? `room:${r.id}` : `room:${r.hostId}:${r.id}`,
          group: "Rooms",
          title: r.title || folderName(r.cwd),
          subtitle: `${hostPrefix}${r.members.map((m) => `@${m.handle}`).join(" ") || "no bots"} · ${r.cwd}`,
          badge: r.active_handle ? `@${r.active_handle}` : r.paused ? "paused" : undefined,
          keywords: `${r.hostName} ${r.hostId} room bots ${r.members.map((m) => m.handle).join(" ")}`,
          run: () => nav.select({ kind: "room", id: r.id, hostId: r.hostId }),
        });
      }
    }
    return list;
  };
}

/**
 * Holds the command palette for the app: Cmd/Ctrl+K opens it, `usePaletteCommands` adds to it,
 * and `<PaletteButton>` opens it from a header (the way in on touch screens).
 */
export function CommandPaletteProvider(props: {
  /** The shell's views, for "Go to …" (pass the same list as to `LeashShell`). */
  views?: ShellView[];
  controller?: CommandPaletteController;
  children?: JSX.Element;
}) {
  const controller = props.controller ?? createCommandPalette();
  const nav = useNavigation();
  const [approvalsOpen, setApprovalsOpen] = createSignal(false);
  const views = () => props.views ?? [];
  const openApprovals = () => {
    if (views().some((v) => v.id === "approvals")) nav.navigate("approvals");
    else setApprovalsOpen(true);
  };
  const builtins = useBuiltinCommands(views, openApprovals);
  onSettled(() => controller.register(builtins));

  useHotkeys([{ combo: "mod+k", allowInEditable: true, handler: () => controller.toggle() }]);

  return (
    <CommandPaletteContext value={controller}>
      {props.children}
      <CommandPalette controller={controller} />
      <ApprovalsOverlay open={approvalsOpen()} onOpenChange={setApprovalsOpen} />
    </CommandPaletteContext>
  );
}

/** Opens the palette; for the shell's header actions. */
export function PaletteButton(props: { class?: string }) {
  const palette = useCommandPalette();
  return (
    <Show when={palette}>
      {(p) => (
        <button
          type="button"
          data-palette-button=""
          onClick={() => p().open()}
          aria-label="Open command palette"
          title="Command palette"
          class={[
            "inline-flex h-7 shrink-0 cursor-pointer touch-manipulation items-center gap-1.5 rounded-md border border-border bg-background/70 px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground active:bg-accent pointer-coarse:h-9 pointer-coarse:px-2.5",
            props.class ?? "",
          ].join(" ")}
        >
          <PhosphorIcon name="magnifying-glass" class="h-3.5 w-3.5" />
        </button>
      )}
    </Show>
  );
}
