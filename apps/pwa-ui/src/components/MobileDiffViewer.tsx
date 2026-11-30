import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { api } from "../lib/api";
import type {
  DiffFileSummary,
  DiffScope,
  FileDiffDetail,
  HumanCommentRow,
  SessionDiffSummary,
} from "@sentinel/ui-kit/daemon";
import { Badge, BottomSheet, UiButton } from "./ui/primitives";

const SCOPES: Array<{ id: DiffScope; label: string }> = [
  { id: "working", label: "Working" },
  { id: "staged", label: "Staged" },
  { id: "branch", label: "Branch" },
];

function isDelKind(kind: string): boolean {
  return kind === "delete" || kind === "del";
}

function isMetaKind(kind: string): boolean {
  return kind === "header" || kind === "meta";
}

function normalizePath(p: string | null | undefined): string {
  if (!p) return "";
  return p.replace(/^\.\//, "").replace(/^\/+/, "");
}

function statusLetter(status: string): { letter: string; cls: string } {
  switch (status) {
    case "added":
      return { letter: "A", cls: "bg-emerald-500/15 text-emerald-400 border-emerald-500/35" };
    case "untracked":
      return { letter: "?", cls: "bg-emerald-500/15 text-emerald-400 border-emerald-500/35" };
    case "deleted":
      return { letter: "D", cls: "bg-red-500/15 text-red-400 border-red-500/35" };
    case "renamed":
      return { letter: "R", cls: "bg-sky-500/15 text-sky-400 border-sky-500/35" };
    default:
      return { letter: "M", cls: "bg-amber-500/15 text-amber-400 border-amber-500/35" };
  }
}

function fileBasename(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(idx + 1) : path;
}

export function MobileDiffViewer(props: {
  sessionId?: string;
  cwd?: string;
  prId?: string | null;
  refreshTrigger?: number;
  onError?: (msg: string) => void;
}) {
  const [scope, setScope] = createSignal<DiffScope>("working");
  const [summary, setSummary] = createSignal<SessionDiffSummary | null>(null);
  const [selectedPath, setSelectedPath] = createSignal<string | null>(null);
  const [fileDetail, setFileDetail] = createSignal<FileDiffDetail | null>(null);
  const [loadingList, setLoadingList] = createSignal(false);
  const [loadingFile, setLoadingFile] = createSignal(false);
  const [staging, setStaging] = createSignal(false);
  const [pickerOpen, setPickerOpen] = createSignal(false);
  const [prComments, setPrComments] = createSignal<HumanCommentRow[]>([]);
  const [refreshTick, setRefreshTick] = createSignal(0);

  const selectedFile = createMemo<DiffFileSummary | null>(() => {
    const p = selectedPath();
    if (!p) return null;
    return summary()?.files.find((f) => f.path === p) ?? null;
  });

  const matchingComments = createMemo(() => {
    const p = normalizePath(selectedPath());
    if (!p) return [];
    return prComments().filter((c) => normalizePath(c.path) === p);
  });

  // Load diff summary when target or scope changes
  createEffect(
    () => ({
      sid: props.sessionId,
      cwd: props.cwd,
      sc: scope(),
      tick: refreshTick(),
      extTick: props.refreshTrigger ?? 0,
    }),
    ({ sid, cwd, sc }) => {
      if (!sid && !cwd) return;
      let cancelled = false;
      if (!summary()) setLoadingList(true);
      const req = sid ? api.sessionDiff(sid, { scope: sc }) : api.gitDiff({ cwd: cwd!, scope: sc });
      void req
        .then((res) => {
          if (cancelled) return;
          setSummary(res);
          const cur = selectedPath();
          if (res.files.length === 0) {
            setSelectedPath(null);
            setFileDetail(null);
          } else if (!cur || !res.files.some((f) => f.path === cur)) {
            setSelectedPath(res.files[0]!.path);
          }
        })
        .catch((err) => {
          if (!cancelled) props.onError?.(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (!cancelled) setLoadingList(false);
        });
      return () => {
        cancelled = true;
      };
    },
  );

  // Load selected file diff detail
  createEffect(
    () => ({
      sid: props.sessionId,
      cwd: props.cwd,
      sc: scope(),
      path: selectedPath(),
      tick: refreshTick(),
      extTick: props.refreshTrigger ?? 0,
    }),
    ({ sid, cwd, sc, path }) => {
      if (!path || (!sid && !cwd)) {
        setFileDetail(null);
        return;
      }
      let cancelled = false;
      if (fileDetail()?.file.path !== path) setLoadingFile(true);
      const req = sid
        ? api.sessionFileDiff(sid, path, { scope: sc })
        : api.gitFileDiff(path, { cwd: cwd!, scope: sc });
      void req
        .then((detail) => {
          if (!cancelled) setFileDetail(detail);
        })
        .catch((err) => {
          if (!cancelled) props.onError?.(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (!cancelled) setLoadingFile(false);
        });
      return () => {
        cancelled = true;
      };
    },
  );

  // Load linked PR comments if prId provided
  createEffect(
    () => props.prId,
    (prId) => {
      if (!prId) {
        setPrComments([]);
        return;
      }
      let cancelled = false;
      void api
        .prComments(prId)
        .then((rows) => {
          if (!cancelled) setPrComments(rows);
        })
        .catch(() => {
          if (!cancelled) setPrComments([]);
        });
      return () => {
        cancelled = true;
      };
    },
  );

  async function handleToggleStage() {
    const file = selectedFile();
    const repoCwd = summary()?.cwd ?? props.cwd;
    if (!file || !repoCwd) return;
    setStaging(true);
    try {
      if (scope() === "staged" || (file.staged && !file.unstaged)) {
        await api.unstageFile({ cwd: repoCwd, path: file.path });
      } else {
        await api.stageFile({ cwd: repoCwd, path: file.path });
      }
      setRefreshTick((t) => t + 1);
    } catch (err) {
      props.onError?.(err instanceof Error ? err.message : String(err));
    } finally {
      setStaging(false);
    }
  }

  return (
    <div class="flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden bg-background">
      {/* Scope pills + refresh */}
      <div class="flex items-center justify-between gap-2 border-b border-border bg-card/60 px-3 py-2 shrink-0">
        <div class="inline-flex rounded-lg border border-border bg-background p-0.5">
          <For each={SCOPES}>
            {(sc) => (
              <button
                type="button"
                onClick={() => setScope(sc.id)}
                class={[
                  "rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                  scope() === sc.id
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground active:text-foreground",
                ].join(" ")}
              >
                {sc.label}
              </button>
            )}
          </For>
        </div>
        <div class="flex items-center gap-2 text-xs font-mono shrink-0">
          <Show when={summary()}>
            {(s) => (
              <>
                <span class="text-emerald-400">+{s().total_additions}</span>
                <span class="text-red-400">-{s().total_deletions}</span>
              </>
            )}
          </Show>
          <button
            type="button"
            onClick={() => setRefreshTick((t) => t + 1)}
            class="rounded-md border border-border bg-secondary px-2 py-1 text-xs text-foreground active:bg-accent"
          >
            ↻
          </button>
        </div>
      </div>

      {/* File picker bar + Stage/Unstage button */}
      <Show when={(summary()?.files.length ?? 0) > 0}>
        <div class="flex items-center gap-2 border-b border-border bg-card/40 px-3 py-2 shrink-0">
          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            class="flex flex-1 min-w-0 items-center justify-between gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5 text-left active:bg-accent"
          >
            <div class="flex items-center gap-2 min-w-0">
              <Show when={selectedFile()}>
                {(f) => {
                  const meta = statusLetter(f().status);
                  return (
                    <span
                      class={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border font-mono text-[10px] font-bold ${meta.cls}`}
                    >
                      {meta.letter}
                    </span>
                  );
                }}
              </Show>
              <span class="truncate font-mono text-xs text-foreground">
                {selectedPath() ? fileBasename(selectedPath()!) : "Choose file"}
              </span>
            </div>
            <span class="text-[11px] text-muted-foreground shrink-0">
              {summary()?.files.length ?? 0} files ▾
            </span>
          </button>

          <Show when={scope() !== "branch" ? selectedFile() : null}>
            {(f) => (
              <UiButton
                size="sm"
                variant={scope() === "staged" || (f().staged && !f().unstaged) ? "secondary" : "default"}
                disabled={staging()}
                onClick={handleToggleStage}
              >
                {scope() === "staged" || (f().staged && !f().unstaged) ? "Unstage" : "Stage"}
              </UiButton>
            )}
          </Show>
        </div>
      </Show>

      {/* Diff Body */}
      <div class="flex-1 min-h-0 overflow-y-auto scroll-touch pb-6">
        <Show
          when={!loadingList()}
          fallback={
            <div class="p-6 text-center text-xs text-muted-foreground">Loading git diff…</div>
          }
        >
          <Show
            when={(summary()?.files.length ?? 0) > 0}
            fallback={
              <div class="flex flex-col items-center justify-center gap-1 p-10 text-center">
                <div class="text-sm font-medium text-foreground">Working tree clean</div>
                <div class="text-xs text-muted-foreground">
                  No changes in <span class="font-mono">{scope()}</span> scope.
                </div>
              </div>
            }
          >
            {/* Full path banner */}
            <Show when={selectedPath()}>
              {(p) => (
                <div class="border-b border-border/60 bg-muted/40 px-3 py-1.5 font-mono text-[11px] text-muted-foreground break-all">
                  {p()}
                </div>
              )}
            </Show>

            {/* Linked PR Human Comments for this file */}
            <Show when={matchingComments().length > 0}>
              <div class="space-y-2 border-b border-border bg-amber-500/5 p-3">
                <div class="text-[11px] font-semibold uppercase tracking-wide text-amber-300">
                  PR Review Comments ({matchingComments().length})
                </div>
                <For each={matchingComments()} keyed={(c) => c.item_id}>
                  {(c) => (
                    <div class="rounded-lg border border-amber-500/30 bg-card p-2.5 text-xs">
                      <div class="flex items-center justify-between gap-2">
                        <span class="font-semibold text-foreground">
                          @{c().author ?? "reviewer"}
                        </span>
                        <div class="flex items-center gap-1.5">
                          <Show when={c().line !== null}>
                            <Badge variant="secondary">L{c().line}</Badge>
                          </Show>
                          <Badge variant={c().gh_resolved || c().resolved_at ? "success" : "warning"}>
                            {c().gh_resolved || c().resolved_at ? "resolved" : "open"}
                          </Badge>
                        </div>
                      </div>
                      <p class="mt-1.5 whitespace-pre-wrap text-zinc-200">{c().body}</p>
                    </div>
                  )}
                </For>
              </div>
            </Show>

            <Show
              when={!loadingFile()}
              fallback={
                <div class="p-6 text-center text-xs text-muted-foreground">Loading hunks…</div>
              }
            >
              <Show when={fileDetail()}>
                {(detail) => (
                  <Show
                    when={!detail().file.binary}
                    fallback={
                      <div class="p-6 text-center text-xs text-muted-foreground">
                        Binary file changed — diff preview unavailable.
                      </div>
                    }
                  >
                    <div class="divide-y divide-border/70">
                      <For each={detail().hunks}>
                        {(hunk) => (
                          <div class="bg-[#0c0d10]">
                            <div class="border-b border-border/50 bg-sky-500/10 px-3 py-1 font-mono text-[11px] text-sky-300 overflow-x-auto whitespace-nowrap">
                              {hunk.header}
                            </div>
                            <div class="overflow-x-auto">
                              <table class="w-full border-collapse font-mono text-[11.5px] leading-5">
                                <tbody>
                                  <For each={hunk.lines}>
                                    {(line) => {
                                      const isAdd = line.kind === "add";
                                      const isDel = isDelKind(line.kind);
                                      const isMeta = isMetaKind(line.kind);
                                      return (
                                        <tr
                                          class={
                                            isAdd
                                              ? "bg-emerald-500/12 text-emerald-100"
                                              : isDel
                                                ? "bg-red-500/12 text-red-100"
                                                : isMeta
                                                  ? "bg-zinc-900 text-muted-foreground"
                                                  : "text-zinc-300"
                                          }
                                        >
                                          <td class="w-8 select-none border-r border-border/40 px-1.5 text-right text-[10px] text-zinc-500">
                                            {line.old_line ?? ""}
                                          </td>
                                          <td class="w-8 select-none border-r border-border/40 px-1.5 text-right text-[10px] text-zinc-500">
                                            {line.new_line ?? ""}
                                          </td>
                                          <td class="w-4 select-none px-1 text-center font-bold">
                                            {isAdd ? "+" : isDel ? "-" : " "}
                                          </td>
                                          <td class="whitespace-pre pr-3">{line.content}</td>
                                        </tr>
                                      );
                                    }}
                                  </For>
                                </tbody>
                              </table>
                            </div>
                          </div>
                        )}
                      </For>
                    </div>
                    <Show when={detail().truncated}>
                      <div class="p-3 text-center text-xs text-amber-400">
                        Diff truncated due to file size.
                      </div>
                    </Show>
                  </Show>
                )}
              </Show>
            </Show>
          </Show>
        </Show>
      </div>

      {/* File Picker Bottom Sheet */}
      <BottomSheet
        open={pickerOpen()}
        onOpenChange={setPickerOpen}
        title="Changed Files"
        description={summary()?.branch ? `Branch: ${summary()!.branch}` : undefined}
      >
        <div class="space-y-1.5 pb-2">
          <For each={summary()?.files ?? []} keyed={(f) => f.path}>
            {(file) => {
              const meta = () => statusLetter(file().status);
              const active = () => selectedPath() === file().path;
              return (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedPath(file().path);
                    setPickerOpen(false);
                  }}
                  class={[
                    "flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2.5 text-left transition-colors",
                    active()
                      ? "border-primary bg-accent"
                      : "border-border/70 bg-background active:bg-muted",
                  ].join(" ")}
                >
                  <div class="flex items-center gap-2.5 min-w-0">
                    <span
                      class={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border font-mono text-[10px] font-bold ${meta().cls}`}
                    >
                      {meta().letter}
                    </span>
                    <div class="min-w-0">
                      <div class="truncate font-mono text-xs font-medium text-foreground">
                        {fileBasename(file().path)}
                      </div>
                      <div class="truncate font-mono text-[10px] text-muted-foreground">
                        {file().path}
                      </div>
                    </div>
                  </div>
                  <div class="flex items-center gap-1.5 font-mono text-[11px] shrink-0">
                    <span class="text-emerald-400">+{file().additions}</span>
                    <span class="text-red-400">-{file().deletions}</span>
                  </div>
                </button>
              );
            }}
          </For>
        </div>
      </BottomSheet>
    </div>
  );
}
