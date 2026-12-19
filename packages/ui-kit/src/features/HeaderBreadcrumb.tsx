import { Menu, MenuContent, MenuItem, MenuTrigger } from "@ui-sdk/solid";
import { Match, Show, Switch, createEffect, createMemo, createSignal } from "solid-js";
import type { ShellView } from "../app/LeashApp";
import { useNavigation } from "../app/navigation";
import { useToasts } from "../app/toasts";
import { AgentIcon } from "../components/AgentIcon";
import { useShellChrome } from "../components/chrome";
import { PhosphorIcon } from "../components/PhosphorIcon";
import { useDaemon } from "../daemon/context";
import type { RoomSummary, SessionSummary, TerminalSummary } from "../daemon/generated/protocol";
import { upsertSession } from "../daemon/state";
import { folderName } from "../lib/format";
import { roomTitle } from "./rooms/RoomInfo";
import { DeleteSessionOverlay } from "./sessions/DeleteSessionOverlay";
import { optionalTerminalController } from "./terminal/controller";

export const MAX_BREADCRUMB_TITLE_CHARS = 250;

export function truncateSessionName(name: string, max = MAX_BREADCRUMB_TITLE_CHARS): string {
  const chars = Array.from(name);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : name;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function SessionBreadcrumb(props: { session: SessionSummary }) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const chrome = useShellChrome();

  const [editing, setEditing] = createSignal(false);
  const [draft, setDraft] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [deleteTarget, setDeleteTarget] = createSignal<SessionSummary | null>(null);
  const [inputEl, setInputEl] = createSignal<HTMLInputElement | null>(null);

  let suppressBlur = false;
  let suppressBlurUntil = 0;

  const fullTitle = () => props.session.title || folderName(props.session.cwd);

  createEffect(
    () => props.session.id,
    () => {
      suppressBlur = false;
      suppressBlurUntil = 0;
      setEditing(false);
    },
  );

  function focusAndSelect(el = inputEl()) {
    if (!el || !editing()) return;
    el.focus();
    el.select();
  }

  createEffect(
    () => (editing() ? inputEl() : null),
    (el) => {
      if (!el) return;
      focusAndSelect(el);
      queueMicrotask(() => focusAndSelect(el));
      if (typeof requestAnimationFrame !== "undefined") {
        requestAnimationFrame(() => focusAndSelect(el));
      }
    },
  );

  function startEditing(fromMenu = false) {
    if (saving()) return;
    suppressBlur = false;
    setDraft(fullTitle());
    if (fromMenu) suppressBlurUntil = performance.now() + 250;
    setEditing(true);
  }

  function cancelEdit() {
    suppressBlur = true;
    suppressBlurUntil = 0;
    setEditing(false);
  }

  async function commitEdit() {
    if (!editing() || saving() || suppressBlur) return;
    const next = draft().trim();
    const current = props.session.title;
    setEditing(false);
    if (!next || next === current) return;
    setSaving(true);
    try {
      const updated = await daemon.api.renameSession(props.session.id, next);
      daemon.update((d) => upsertSession(d, updated));
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <nav
        aria-label="Breadcrumb"
        data-header-breadcrumb="session"
        class="flex min-w-0 flex-1 items-center gap-1.5 text-xs"
      >
        <button
          type="button"
          data-breadcrumb-root="sessions"
          onClick={() => chrome?.setListRailCollapsed("sessions", false)}
          class="shrink-0 cursor-pointer rounded px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          Session
        </button>
        <PhosphorIcon name="caret-right" class="h-3 w-3 shrink-0 text-muted-foreground/70" />
        <AgentIcon agent={props.session.agent} labelled class="h-4 w-4 shrink-0" />

        <Show
          when={editing()}
          fallback={
            <span
              data-breadcrumb-session-name=""
              title={fullTitle()}
              onDblClick={() => startEditing(false)}
              class="min-w-0 cursor-text truncate font-medium text-foreground select-none"
            >
              {truncateSessionName(fullTitle())}
            </span>
          }
        >
          <span class="inline-grid min-w-0 max-w-full items-center">
            <span
              aria-hidden="true"
              class="invisible col-start-1 row-start-1 overflow-hidden whitespace-pre font-medium"
            >
              {draft() || " "}
            </span>
            <input
              ref={(el) => setInputEl(el)}
              type="text"
              data-breadcrumb-title-input=""
              aria-label="Session name"
              maxlength={MAX_BREADCRUMB_TITLE_CHARS}
              value={draft()}
              disabled={saving()}
              onInput={(e) => setDraft(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void commitEdit();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  cancelEdit();
                }
              }}
              onBlur={() => {
                if (suppressBlur || performance.now() < suppressBlurUntil) return;
                void commitEdit();
              }}
              class="col-start-1 row-start-1 m-0 w-full min-w-[2ch] appearance-none border-0 bg-transparent p-0 text-xs font-medium text-foreground shadow-none outline-none focus:outline-none focus:ring-0"
            />
          </span>
        </Show>

        <Menu
          onOpenChangeComplete={(open) => {
            if (!open && editing()) {
              focusAndSelect();
            }
          }}
        >
          <MenuTrigger
            data-breadcrumb-menu-trigger=""
            aria-label="Session options"
            title="Session options"
            class="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <PhosphorIcon name="dots-three" class="h-4 w-4" />
          </MenuTrigger>
          <MenuContent
            side="bottom"
            align="start"
            sideOffset={6}
            finalFocus={editing() ? "none" : "trigger"}
            class="z-50 min-w-36 overflow-hidden rounded-lg border border-border bg-popover p-1 text-xs text-foreground shadow-xl outline-none"
          >
            <MenuItem
              value="edit"
              data-breadcrumb-menu-edit=""
              onSelect={() => startEditing(true)}
              class="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left outline-none data-[highlighted]:bg-accent"
            >
              <PhosphorIcon name="pencil-simple" class="h-3.5 w-3.5 text-muted-foreground" />
              <span>Edit</span>
            </MenuItem>
            <MenuItem
              value="remove"
              data-breadcrumb-menu-remove=""
              onSelect={() => setDeleteTarget(props.session)}
              class="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-status-error outline-none data-[highlighted]:bg-status-error/12"
            >
              <PhosphorIcon name="trash" class="h-3.5 w-3.5" />
              <span>Remove</span>
            </MenuItem>
          </MenuContent>
        </Menu>
      </nav>

      <DeleteSessionOverlay session={deleteTarget()} onClose={() => setDeleteTarget(null)} />
    </>
  );
}

function RoomBreadcrumb(props: { room: RoomSummary }) {
  const chrome = useShellChrome();
  const title = () => roomTitle(props.room);
  return (
    <nav
      aria-label="Breadcrumb"
      data-header-breadcrumb="room"
      class="flex min-w-0 flex-1 items-center gap-1.5 text-xs"
    >
      <button
        type="button"
        data-breadcrumb-root="sessions"
        onClick={() => chrome?.setListRailCollapsed("sessions", false)}
        class="shrink-0 cursor-pointer rounded px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        Session
      </button>
      <PhosphorIcon name="caret-right" class="h-3 w-3 shrink-0 text-muted-foreground/70" />
      <PhosphorIcon name="chats-circle" class="h-4 w-4 shrink-0 text-muted-foreground" />
      <span title={title()} class="min-w-0 truncate font-medium text-foreground">
        {truncateSessionName(title())}
      </span>
    </nav>
  );
}

function TerminalBreadcrumb(props: { terminal: TerminalSummary }) {
  const chrome = useShellChrome();
  const title = () => props.terminal.title || props.terminal.id.slice(0, 8);
  return (
    <nav
      aria-label="Breadcrumb"
      data-header-breadcrumb="terminal"
      class="flex min-w-0 flex-1 items-center gap-1.5 text-xs"
    >
      <button
        type="button"
        data-breadcrumb-root="terminals"
        onClick={() => chrome?.setListRailCollapsed("terminals", false)}
        class="shrink-0 cursor-pointer rounded px-1 py-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        Terminals
      </button>
      <PhosphorIcon name="caret-right" class="h-3 w-3 shrink-0 text-muted-foreground/70" />
      <PhosphorIcon name="terminal-window" class="h-4 w-4 shrink-0 text-muted-foreground" />
      <span data-breadcrumb-terminal-name="" title={title()} class="min-w-0 truncate font-mono font-medium text-foreground">
        {truncateSessionName(title())}
      </span>
    </nav>
  );
}

/**
 * Top-bar breadcrumb for desktop/wide screens:
 * - On Sessions: `Session > [agent icon] [session name] [...]` (or empty when nothing is open).
 * - On Terminals: `Terminals > [terminal icon] [terminal title]` (or `Terminals` when none open).
 * - On other top-level views: shows the active view label as the breadcrumb root.
 */
export function HeaderBreadcrumb(props: { views: ShellView[] }) {
  const nav = useNavigation();
  const daemon = useDaemon();
  const terminals = optionalTerminalController();

  const activeView = createMemo(() => {
    const requested = nav.view();
    return props.views.find((v) => v.id === requested) ?? props.views[0] ?? null;
  });

  const activeSession = createMemo(() => {
    if (activeView()?.id !== "sessions") return null;
    const sel = nav.selection();
    if (!sel || sel.kind !== "session") return null;
    return daemon.state.sessions.find((s) => s.id === sel.id) ?? null;
  });

  const activeRoom = createMemo(() => {
    if (activeView()?.id !== "sessions") return null;
    const sel = nav.selection();
    if (!sel || sel.kind !== "room") return null;
    return daemon.state.rooms.find((r) => r.id === sel.id) ?? null;
  });

  const activeTerminal = createMemo(() => {
    if (activeView()?.id !== "terminals") return null;
    return terminals?.active() ?? null;
  });

  return (
    <Switch>
      <Match when={activeSession()}>
        {(sess) => <SessionBreadcrumb session={sess()} />}
      </Match>
      <Match when={activeRoom()}>
        {(rm) => <RoomBreadcrumb room={rm()} />}
      </Match>
      <Match when={activeTerminal()}>
        {(term) => <TerminalBreadcrumb terminal={term()} />}
      </Match>
      <Match when={activeView() && activeView()!.id !== "sessions" ? activeView() : null}>
        {(view) => (
          <nav
            aria-label="Breadcrumb"
            data-header-breadcrumb={view().id}
            class="flex min-w-0 flex-1 items-center gap-1.5 text-xs"
          >
            <span data-breadcrumb-root={view().id} class="truncate font-medium text-foreground">
              {view().label}
            </span>
          </nav>
        )}
      </Match>
    </Switch>
  );
}
