import type { JSX } from "@solidjs/web";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@ui-sdk/solid";
import { Match, Show, Switch, createEffect, createMemo, createSignal } from "solid-js";
import type { ShellView } from "../app/LeashApp";
import { selectionHostId, useNavigation } from "../app/navigation";
import { useToasts } from "../app/toasts";
import { AgentIcon } from "../components/AgentIcon";
import { HostBadge } from "../components/HostSection";
import { useShellChrome } from "../components/chrome";
import { PhosphorIcon } from "../components/PhosphorIcon";
import { useDaemon } from "../daemon/context";
import type { RoomSummary, SessionSummary, TerminalSummary } from "../daemon/generated/protocol";
import type { WithHost } from "../daemon/hosts";
import { upsertRoom, upsertSession } from "../daemon/state";
import { folderName } from "../lib/format";
import { roomTitle } from "./rooms/RoomInfo";
import { DeleteRoomOverlay, DeleteSessionOverlay } from "./sessions/DeleteSessionOverlay";
import { optionalTerminalController } from "./terminal/controller";

export const MAX_BREADCRUMB_TITLE_CHARS = 250;

export function truncateSessionName(name: string, max = MAX_BREADCRUMB_TITLE_CHARS): string {
  const chars = Array.from(name);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : name;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function EditableBreadcrumb(props: {
  kind: "session" | "room";
  itemId: string;
  hostId: string;
  label: string;
  icon: JSX.Element;
  /** Full display title, falling back to the folder name when untitled. */
  title: string;
  /** Stored title (may be empty) used to skip unchanged saves. */
  currentValue: string;
  onSave: (next: string) => Promise<void>;
  onRemove: () => void;
}) {
  const chrome = useShellChrome();
  const toasts = useToasts();

  const [editing, setEditing] = createSignal(false);
  const [draft, setDraft] = createSignal("");
  const [saving, setSaving] = createSignal(false);
  const [inputEl, setInputEl] = createSignal<HTMLInputElement | null>(null);

  let suppressBlur = false;
  let suppressBlurUntil = 0;

  createEffect(
    () => props.itemId,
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
    setDraft(props.title);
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
    const current = props.currentValue;
    setEditing(false);
    if (!next || next === current) return;
    setSaving(true);
    try {
      await props.onSave(next);
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  const nameDataAttr = () =>
    props.kind === "session" ? { "data-breadcrumb-session-name": "" } : { "data-breadcrumb-room-name": "" };

  return (
    <nav
      aria-label="Breadcrumb"
      data-header-breadcrumb={props.kind}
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
      <HostBadge hostId={props.hostId} />
      {props.icon}

      <Show
        when={editing()}
        fallback={
          <span
            {...nameDataAttr()}
            title={props.title}
            onDblClick={() => startEditing(false)}
            class="min-w-0 cursor-text truncate font-medium text-foreground select-none"
          >
            {truncateSessionName(props.title)}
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
            aria-label={`${props.label} name`}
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
          aria-label={`${props.label} options`}
          title={`${props.label} options`}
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
            onSelect={() => props.onRemove()}
            class="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-status-error outline-none data-[highlighted]:bg-status-error/12"
          >
            <PhosphorIcon name="trash" class="h-3.5 w-3.5" />
            <span>Remove</span>
          </MenuItem>
        </MenuContent>
      </Menu>
    </nav>
  );
}

function SessionBreadcrumb(props: { session: SessionSummary; hostId: string }) {
  const daemon = useDaemon();
  const [deleteTarget, setDeleteTarget] = createSignal<SessionSummary | null>(null);
  const fullTitle = () => props.session.title || folderName(props.session.cwd);
  return (
    <>
      <EditableBreadcrumb
        kind="session"
        itemId={props.session.id}
        hostId={props.hostId}
        label="Session"
        icon={<AgentIcon agent={props.session.agent} labelled class="h-4 w-4 shrink-0" />}
        title={fullTitle()}
        currentValue={props.session.title}
        onSave={async (next) => {
          const updated = await daemon.apiFor(props.hostId).renameSession(props.session.id, next);
          daemon.update((d) => upsertSession(d, updated), props.hostId);
        }}
        onRemove={() => setDeleteTarget(props.session)}
      />
      <DeleteSessionOverlay session={deleteTarget()} hostId={props.hostId} onClose={() => setDeleteTarget(null)} />
    </>
  );
}

function RoomBreadcrumb(props: { room: RoomSummary; hostId: string }) {
  const daemon = useDaemon();
  const [deleteTarget, setDeleteTarget] = createSignal<RoomSummary | null>(null);
  const title = () => roomTitle(props.room);
  return (
    <>
      <EditableBreadcrumb
        kind="room"
        itemId={props.room.id}
        hostId={props.hostId}
        label="Room"
        icon={<PhosphorIcon name="chats-circle" class="h-4 w-4 shrink-0 text-muted-foreground" />}
        title={title()}
        currentValue={props.room.title}
        onSave={async (next) => {
          const updated = await daemon.apiFor(props.hostId).updateRoom(props.room.id, { title: next });
          daemon.update((d) => upsertRoom(d, updated), props.hostId);
        }}
        onRemove={() => setDeleteTarget(props.room)}
      />
      <DeleteRoomOverlay room={deleteTarget()} hostId={props.hostId} onClose={() => setDeleteTarget(null)} />
    </>
  );
}

function TerminalBreadcrumb(props: { terminal: WithHost<TerminalSummary> }) {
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
      <HostBadge hostId={props.terminal.hostId} hostName={props.terminal.hostName} />
      <PhosphorIcon name="terminal-window" class="h-4 w-4 shrink-0 text-muted-foreground" />
      <span data-breadcrumb-terminal-name="" title={title()} class="min-w-0 truncate font-mono font-medium text-foreground">
        {truncateSessionName(title())}
      </span>
    </nav>
  );
}

function ViewBreadcrumb(props: { view: ShellView }) {
  const custom = createMemo(() => props.view.breadcrumb);
  return (
    <Show
      when={custom()}
      fallback={
        <nav
          aria-label="Breadcrumb"
          data-header-breadcrumb={props.view.id}
          class="flex min-w-0 flex-1 items-center gap-1.5 text-xs"
        >
          <span data-breadcrumb-root={props.view.id} class="truncate font-medium text-foreground">
            {props.view.label}
          </span>
        </nav>
      }
    >
      {(render) => render()()}
    </Show>
  );
}

/**
 * Top-bar breadcrumb for desktop/wide screens:
 * - On Sessions: `Session > [agent icon] [session name] [...]` (or empty when nothing is open).
 * - On Rooms: `Session > [room icon] [room name] [...]`.
 * - On Terminals: `Terminals > [terminal icon] [terminal title]` (or `Terminals` when none open).
 * - On Projects: the view's own breadcrumb (`Projects > [icon] title [status] [...]`) or `Projects`.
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
    const hid = selectionHostId(sel);
    const session = daemon.stateFor(hid).sessions.find((s) => s.id === sel.id);
    return session ? { session, hostId: hid } : null;
  });

  const activeRoom = createMemo(() => {
    if (activeView()?.id !== "sessions") return null;
    const sel = nav.selection();
    if (!sel || sel.kind !== "room") return null;
    const hid = selectionHostId(sel);
    const room = daemon.stateFor(hid).rooms.find((r) => r.id === sel.id);
    return room ? { room, hostId: hid } : null;
  });

  const activeTerminal = createMemo(() => {
    if (activeView()?.id !== "terminals") return null;
    return terminals?.active() ?? null;
  });

  return (
    <Switch>
      <Match when={activeSession()}>
        {(item) => <SessionBreadcrumb session={item().session} hostId={item().hostId} />}
      </Match>
      <Match when={activeRoom()}>
        {(item) => <RoomBreadcrumb room={item().room} hostId={item().hostId} />}
      </Match>
      <Match when={activeTerminal()}>
        {(term) => <TerminalBreadcrumb terminal={term()} />}
      </Match>
      <Match when={activeView() && activeView()!.id !== "sessions" ? activeView() : null}>
        {(view) => <ViewBreadcrumb view={view()} />}
      </Match>
    </Switch>
  );
}
