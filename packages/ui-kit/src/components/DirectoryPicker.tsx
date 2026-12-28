import { Portal } from "@solidjs/web";
import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import { useDaemon } from "../daemon/context";
import type { DirEntryInfo, DirListing } from "../daemon/generated/protocol";
import { useBreakpoint } from "../hooks/useBreakpoint";
import { folderName } from "../lib/format";
import { LeashLoader } from "./LeashLoader";
import { Overlay } from "./Overlay";
import { ListSkeleton } from "./panes";
import { PhosphorIcon } from "./PhosphorIcon";
import { INPUT_CLS, UiButton } from "./primitives";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function joinPath(parent: string, name: string): string {
  const base = parent === "/" ? "" : parent.replace(/\/+$/, "");
  return `${base}/${name}`;
}

/** `/home/dev/x` as clickable segments, root included. */
function crumbs(path: string): Array<{ label: string; path: string }> {
  if (!path.startsWith("/")) return [];
  const out = [{ label: "/", path: "/" }];
  let current = "";
  for (const part of path.split("/").filter(Boolean)) {
    current += `/${part}`;
    out.push({ label: part, path: current });
  }
  return out;
}

/**
 * The working-directory field for forms: a path input plus **Browse**, which opens a folder
 * browser (breadcrumbs, quick places, hidden toggle and folder creation). The input stays
 * editable for pasting a path directly.
 */
export function DirectoryPicker(props: {
  id?: string;
  value: string;
  onChange: (path: string) => void;
  /** Daemon host whose filesystem to browse (defaults to local). */
  hostId?: string;
  /** Extra quick places, normally the repos and worktrees the daemon knows. */
  quickPaths?: string[];
  placeholder?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = createSignal(false);
  // A relative value can't be browsed; start at home in that case.
  const start = () => {
    const value = props.value.trim();
    return value.startsWith("/") || value.startsWith("~") ? value : "~";
  };

  return (
    <>
      <div class="flex gap-1.5">
        <input
          id={props.id}
          type="text"
          value={props.value}
          onInput={(e) => props.onChange(e.currentTarget.value)}
          placeholder={props.placeholder ?? "/path/to/repo"}
          autocapitalize="off"
          autocorrect="off"
          spellcheck={false}
          disabled={props.disabled}
          class={`${INPUT_CLS} font-mono`}
        />
        <UiButton
          variant="secondary"
          class="shrink-0"
          disabled={props.disabled}
          title="Browse folders"
          onClick={() => setOpen(true)}
        >
          <PhosphorIcon name="folders" class="h-4 w-4" />
          <span>Browse</span>
        </UiButton>
      </div>

      <Show when={open()}>
        <Portal>
          <DirectoryBrowser
            start={start()}
            hostId={props.hostId}
            quickPaths={props.quickPaths ?? []}
            onPick={(path) => {
              props.onChange(path);
              setOpen(false);
            }}
            onClose={() => setOpen(false)}
          />
        </Portal>
      </Show>
    </>
  );
}

function DirectoryBrowser(props: {
  start: string;
  hostId?: string;
  quickPaths: string[];
  onPick: (path: string) => void;
  onClose: () => void;
}) {
  const daemon = useDaemon();
  const bp = useBreakpoint();
  // The mobile overlay covers the viewport, so let the list take the free space instead of a
  // bottom-sheet-style 45vh cap.
  const full = () => !bp.isWide();
  const [listing, setListing] = createSignal<DirListing | null>(null);
  const [pathInput, setPathInput] = createSignal(props.start);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [showHidden, setShowHidden] = createSignal(false);
  // null hides the new-folder row; "" is an open, empty name field.
  const [newName, setNewName] = createSignal<string | null>(null);
  const [creating, setCreating] = createSignal(false);
  // Ignore a slow listing that lands after a newer navigation.
  let requestSeq = 0;

  async function load(path: string) {
    const seq = ++requestSeq;
    setLoading(true);
    setError(null);
    try {
      const next = await daemon.apiFor(props.hostId).listDirs(path);
      if (seq !== requestSeq) return;
      setListing(next);
      setPathInput(next.path);
    } catch (err) {
      if (seq !== requestSeq) return;
      setListing(null);
      setPathInput(path);
      setError(message(err));
    } finally {
      if (seq === requestSeq) setLoading(false);
    }
  }

  onSettled(() => void load(props.start));

  const entries = createMemo(() => listing()?.entries.filter((e) => showHidden() || !e.hidden) ?? []);
  const hiddenCount = createMemo(() => listing()?.entries.filter((e) => e.hidden).length ?? 0);
  const homePath = createMemo(() => listing()?.home ?? "~");
  const quick = createMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ label: string; path: string }> = [];
    for (const q of [
      { label: "Home", path: homePath() },
      { label: "Root", path: "/" },
      ...props.quickPaths.map((path) => ({ label: folderName(path), path })),
    ]) {
      if (!q.path || seen.has(q.path)) continue;
      seen.add(q.path);
      out.push(q);
    }
    return out;
  });

  function go() {
    void load(pathInput().trim() || homePath());
  }

  async function create() {
    const name = (newName() ?? "").trim();
    const current = listing();
    if (!current) return;
    if (!name) {
      setError("Folder name is required");
      return;
    }
    if (name === "." || name === ".." || name.includes("/")) {
      setError("Folder name cannot contain / or be . or ..");
      return;
    }
    setCreating(true);
    setError(null);
    try {
      const created = await daemon.apiFor(props.hostId).createDir(joinPath(current.path, name));
      setNewName(null);
      await load(created.path);
    } catch (err) {
      setError(message(err));
    } finally {
      setCreating(false);
    }
  }

  const rowCls =
    "flex w-full cursor-pointer touch-manipulation items-center gap-2.5 border-b border-border/60 px-3 py-2 text-left last:border-b-0 hover:bg-muted active:bg-accent";

  return (
    <Overlay
      open
      onOpenChange={(o) => {
        if (!o) props.onClose();
      }}
      title="Choose folder"
      description="Navigate the daemon's filesystem or create a folder, then use it as the working directory."
      size="lg"
      tall
      cover
      footer={
        <UiButton size="lg" class="w-full lg:w-auto" disabled={!listing() || loading()} onClick={() => props.onPick(listing()!.path)}>
          Use this folder
        </UiButton>
      }
    >
      <div data-directory-picker="" class={["space-y-3 pb-2", full() ? "flex h-full min-h-0 flex-col" : ""].join(" ")}>
        <div class="flex gap-1.5">
          <input
            type="text"
            value={pathInput()}
            onInput={(e) => setPathInput(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                go();
              }
            }}
            aria-label="Folder path"
            placeholder="/path/to/folder"
            autocapitalize="off"
            autocorrect="off"
            spellcheck={false}
            class={`${INPUT_CLS} font-mono`}
          />
          <UiButton variant="secondary" class="shrink-0" onClick={go}>
            Go
          </UiButton>
        </div>

        <Show when={listing()}>
          <div class="no-scrollbar flex items-center gap-0.5 overflow-x-auto pb-0.5">
            <For each={crumbs(listing()!.path)}>
              {(crumb, i) => (
                <span class="flex shrink-0 items-center">
                  <Show when={i() > 0}>
                    <PhosphorIcon name="caret-right" class="h-3 w-3 text-muted-foreground" />
                  </Show>
                  <button
                    type="button"
                    title={crumb.path}
                    onClick={() => void load(crumb.path)}
                    class="max-w-[12rem] truncate rounded px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    {crumb.label}
                  </button>
                </span>
              )}
            </For>
          </div>
        </Show>

        <div class="no-scrollbar flex gap-1.5 overflow-x-auto pb-0.5">
          <For each={quick()}>
            {(place) => (
              <button
                type="button"
                data-dir-quick={place.path}
                title={place.path}
                onClick={() => void load(place.path)}
                class="max-w-[12rem] shrink-0 truncate rounded-full border border-border bg-background px-2.5 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                {place.label}
              </button>
            )}
          </For>
        </div>

        <div class="flex items-center justify-between gap-2">
          <label class="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
            <input
              type="checkbox"
              checked={showHidden()}
              onChange={(e) => setShowHidden(e.currentTarget.checked)}
              class="h-3.5 w-3.5 rounded border-input accent-action"
            />
            Show hidden{hiddenCount() > 0 ? ` (${hiddenCount()})` : ""}
          </label>
          <UiButton
            variant="outline"
            size="sm"
            disabled={!listing() || creating()}
            onClick={() => setNewName(newName() === null ? "" : null)}
          >
            <PhosphorIcon name="plus" class="h-3.5 w-3.5" /> New folder
          </UiButton>
        </div>

        <Show when={newName() !== null}>
          <div class="flex flex-col gap-1.5 rounded-xl border border-border bg-background p-2.5 sm:flex-row sm:items-center">
            <input
              type="text"
              value={newName() ?? ""}
              onInput={(e) => setNewName(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void create();
                }
              }}
              ref={(el) => queueMicrotask(() => el.focus())}
              disabled={creating()}
              aria-label="New folder name"
              placeholder="New folder name"
              autocapitalize="off"
              autocorrect="off"
              spellcheck={false}
              maxlength={255}
              class={INPUT_CLS}
            />
            <div class="flex shrink-0 gap-1.5">
              <UiButton size="sm" disabled={creating() || !(newName() ?? "").trim()} onClick={() => void create()}>
                {creating() ? (
                  <>
                    <LeashLoader class="h-4 w-4" />
                    Creating…
                  </>
                ) : (
                  "Create"
                )}
              </UiButton>
              <UiButton variant="ghost" size="sm" disabled={creating()} onClick={() => setNewName(null)}>
                Cancel
              </UiButton>
            </div>
          </div>
        </Show>

        <Show when={error()} keyed>
          {(text) => (
            <div class="rounded-lg border border-status-error/35 bg-status-error/10 px-3 py-2 text-xs text-status-error">{text}</div>
          )}
        </Show>

        <div
          class={[
            "rounded-xl border border-border bg-card",
            full() ? "min-h-0 flex-1 overflow-y-auto" : "max-h-[45vh] overflow-y-auto",
          ].join(" ")}
        >
          <Show when={!loading()} fallback={<div class="p-2"><ListSkeleton label="Loading folders" rows={4} /></div>}>
            <Show when={listing()}>
              <Show when={listing()!.parent} keyed>
                {(parent) => (
                  <button
                    type="button"
                    data-dir-parent=""
                    title={parent}
                    onClick={() => void load(parent)}
                    class={rowCls}
                  >
                    <PhosphorIcon name="arrow-u-up-left" class="h-4 w-4 shrink-0 text-muted-foreground" />
                    <span class="flex-1 text-sm text-muted-foreground">..</span>
                  </button>
                )}
              </Show>
              <For each={entries()}>
                {(entry) => <DirRow entry={entry} onOpen={() => void load(entry.path)} />}
              </For>
              <Show when={entries().length === 0}>
                <div class="px-3 py-6 text-center text-xs text-muted-foreground">
                  No folders here. Create one with New folder.
                </div>
              </Show>
            </Show>
          </Show>
        </div>

        <Show when={listing()?.truncated}>
          <div class="text-[11px] text-muted-foreground">Showing the first 1000 folders.</div>
        </Show>
      </div>
    </Overlay>
  );
}

function DirRow(props: { entry: DirEntryInfo; onOpen: () => void }) {
  return (
    <button
      type="button"
      data-dir-entry={props.entry.path}
      title={props.entry.path}
      onClick={props.onOpen}
      class="flex w-full cursor-pointer touch-manipulation items-center gap-2.5 border-b border-border/60 px-3 py-2 text-left last:border-b-0 hover:bg-muted active:bg-accent"
    >
      <PhosphorIcon name="folders" class="h-4 w-4 shrink-0 text-muted-foreground" />
      <span class="min-w-0 flex-1 truncate text-sm text-foreground">{props.entry.name}</span>
      <Show when={props.entry.git}>
        <span title="Git repository" class="shrink-0 text-status-running">
          <PhosphorIcon name="git-branch" class="h-3.5 w-3.5" />
        </span>
      </Show>
      <PhosphorIcon name="caret-right" class="h-3 w-3 shrink-0 text-muted-foreground" />
    </button>
  );
}
