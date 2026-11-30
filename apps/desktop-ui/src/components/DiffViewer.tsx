import { For, Show, createEffect, createMemo, createSignal, onSettled } from "solid-js";
import { api } from "../lib/api";
import type {
  DiffFileSummary,
  DiffLine,
  DiffScope,
  FileDiffDetail,
  HumanCommentRow,
  SessionDiffSummary,
} from "@sentinel/ui-kit/daemon";
import { usePlatform } from "@sentinel/ui-kit/platform";
import { Badge, ExternalLink, UiButton } from "./ui/primitives";

type DiffViewMode = "unified" | "split";

interface SplitRow {
  kind: "pair" | "meta";
  left: DiffLine | null;
  right: DiffLine | null;
  metaText?: string;
}

const SCOPES: Array<{ id: DiffScope; label: string }> = [
  { id: "working", label: "Working Tree" },
  { id: "staged", label: "Staged" },
  { id: "branch", label: "Branch vs Base" },
];

function statusBadgeMeta(status: string): { letter: string; cls: string; title: string } {
  switch (status) {
    case "added":
      return {
        letter: "A",
        cls: "bg-emerald-500/15 text-emerald-400 border-emerald-500/35",
        title: "Added",
      };
    case "untracked":
      return {
        letter: "?",
        cls: "bg-emerald-500/15 text-emerald-400 border-emerald-500/35",
        title: "Untracked",
      };
    case "deleted":
      return {
        letter: "D",
        cls: "bg-red-500/15 text-red-400 border-red-500/35",
        title: "Deleted",
      };
    case "renamed":
      return {
        letter: "R",
        cls: "bg-sky-500/15 text-sky-400 border-sky-500/35",
        title: "Renamed",
      };
    default:
      return {
        letter: "M",
        cls: "bg-amber-500/15 text-amber-400 border-amber-500/35",
        title: "Modified",
      };
  }
}

function splitPathParts(filePath: string): { name: string; dir: string } {
  const idx = filePath.lastIndexOf("/");
  if (idx < 0) return { name: filePath, dir: "" };
  return { name: filePath.slice(idx + 1), dir: filePath.slice(0, idx) };
}

function normalizePath(p: string | null | undefined): string {
  if (!p) return "";
  return p.replace(/^\.\//, "").replace(/^\/+/, "");
}

function isDelKind(kind: string): boolean {
  return kind === "delete" || kind === "del";
}

function isMetaKind(kind: string): boolean {
  return kind === "header" || kind === "meta";
}

function buildSplitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.kind === "context") {
      rows.push({ kind: "pair", left: line, right: line });
      i += 1;
      continue;
    }
    if (isMetaKind(line.kind)) {
      rows.push({ kind: "meta", left: null, right: null, metaText: line.content });
      i += 1;
      continue;
    }
    if (isDelKind(line.kind)) {
      const dels: DiffLine[] = [];
      while (i < lines.length && isDelKind(lines[i]!.kind)) {
        dels.push(lines[i]!);
        i += 1;
      }
      const adds: DiffLine[] = [];
      while (i < lines.length && lines[i]!.kind === "add") {
        adds.push(lines[i]!);
        i += 1;
      }
      const count = Math.max(dels.length, adds.length);
      for (let k = 0; k < count; k++) {
        rows.push({
          kind: "pair",
          left: dels[k] ?? null,
          right: adds[k] ?? null,
        });
      }
      continue;
    }
    if (line.kind === "add") {
      rows.push({ kind: "pair", left: null, right: line });
      i += 1;
      continue;
    }
    // Fallback for any unexpected line kind
    rows.push({ kind: "pair", left: line, right: line });
    i += 1;
  }
  return rows;
}

function InlinePrCommentCard(props: { comment: HumanCommentRow }) {
  const isResolved = () => Boolean(props.comment.gh_resolved || props.comment.resolved_at);
  const hasDraft = () =>
    Boolean(props.comment.draft_reply || props.comment.draft_summary || props.comment.draft_at);

  return (
    <div class="mx-3 my-1.5 rounded-md border border-sky-500/30 bg-card/95 px-3 py-2 text-xs shadow-sm">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="font-semibold text-foreground">
            @{props.comment.author ?? "reviewer"}
          </span>
          <Show when={props.comment.line != null}>
            <span class="font-mono text-[10px] text-muted-foreground">
              L{props.comment.line}
            </span>
          </Show>
          <Badge
            variant={isResolved() ? "success" : hasDraft() ? "info" : "warning"}
          >
            {isResolved() ? "resolved" : hasDraft() ? "drafted" : "open"}
          </Badge>
        </div>
        <Show when={props.comment.url}>
          {(u) => (
            <ExternalLink href={u()} class="text-[10px] text-sky-400 underline hover:text-sky-300">
              GitHub ↗
            </ExternalLink>
          )}
        </Show>
      </div>
      <div class="mt-1 whitespace-pre-wrap text-[11px] leading-relaxed text-foreground/90">
        {props.comment.body}
      </div>
      <Show when={props.comment.draft_summary || props.comment.draft_reply}>
        <div class="mt-2 rounded border border-emerald-500/25 bg-emerald-500/5 px-2.5 py-1.5 space-y-1">
          <div class="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-400">
            <span>Draft Reply</span>
            <Show when={props.comment.draft_by}>
              {(by) => <span class="font-mono font-normal text-muted-foreground">· {by()}</span>}
            </Show>
          </div>
          <Show when={props.comment.draft_summary}>
            {(sum) => <div class="text-[11px] text-muted-foreground">{sum()}</div>}
          </Show>
          <Show when={props.comment.draft_reply}>
            {(reply) => (
              <div class="whitespace-pre-wrap text-[11px] text-emerald-200">{reply()}</div>
            )}
          </Show>
        </div>
      </Show>
    </div>
  );
}

export function DiffViewer(props: {
  sessionId?: string;
  cwd?: string;
  prId?: string | null;
  title?: string;
  onError?: (msg: string) => void;
  onClose?: () => void;
}) {
  const platform = usePlatform();
  const [scope, setScope] = createSignal<DiffScope>("working");
  const [viewMode, setViewMode] = createSignal<DiffViewMode>("unified");
  const [fileQuery, setFileQuery] = createSignal("");
  const [refreshTick, setRefreshTick] = createSignal(0);

  const [summary, setSummary] = createSignal<SessionDiffSummary | null>(null);
  const [loadingSummary, setLoadingSummary] = createSignal(false);
  const [summaryError, setSummaryError] = createSignal<string | null>(null);

  const [selectedPath, setSelectedPath] = createSignal<string | null>(null);
  const [fileDetail, setFileDetail] = createSignal<FileDiffDetail | null>(null);
  const [loadingFile, setLoadingFile] = createSignal(false);
  const [fileError, setFileError] = createSignal<string | null>(null);

  const [mutatingPath, setMutatingPath] = createSignal<string | null>(null);
  const [copiedPath, setCopiedPath] = createSignal(false);

  const [prComments, setPrComments] = createSignal<HumanCommentRow[]>([]);

  let summaryReqSeq = 0;
  let fileReqSeq = 0;
  let commentsReqSeq = 0;

  // Fetch diff summary whenever target, scope, or manual refresh changes
  createEffect(
    () => ({
      sessionId: props.sessionId,
      cwd: props.cwd,
      scope: scope(),
      tick: refreshTick(),
    }),
    (next) => {
      if (!next.sessionId && !next.cwd) {
        setSummary(null);
        setSelectedPath(null);
        setFileDetail(null);
        return;
      }
      const reqId = ++summaryReqSeq;
      setLoadingSummary(true);
      setSummaryError(null);

      const promise = next.sessionId
        ? api.sessionDiff(next.sessionId, { scope: next.scope })
        : api.gitDiff({ cwd: next.cwd!, scope: next.scope });

      void promise
        .then((res) => {
          if (reqId !== summaryReqSeq) return;
          setSummary(res);
          const cur = selectedPath();
          if (cur && res.files.some((f) => f.path === cur)) {
            // Keep current file selected
          } else {
            setSelectedPath(res.files[0]?.path ?? null);
          }
          if (res.files.length === 0) {
            setFileDetail(null);
          }
        })
        .catch((err) => {
          if (reqId !== summaryReqSeq) return;
          const msg = err instanceof Error ? err.message : String(err);
          setSummaryError(msg);
          props.onError?.(msg);
        })
        .finally(() => {
          if (reqId === summaryReqSeq) setLoadingSummary(false);
        });
    },
  );

  // Fetch active file diff detail
  createEffect(
    () => ({
      sessionId: props.sessionId,
      cwd: props.cwd,
      path: selectedPath(),
      scope: scope(),
      tick: refreshTick(),
    }),
    (next) => {
      if (!next.path || (!next.sessionId && !next.cwd)) {
        setFileDetail(null);
        setFileError(null);
        return;
      }
      const reqId = ++fileReqSeq;
      setLoadingFile(true);
      setFileError(null);

      const promise = next.sessionId
        ? api.sessionFileDiff(next.sessionId, next.path, { scope: next.scope })
        : api.gitFileDiff(next.path, { cwd: next.cwd!, scope: next.scope });

      void promise
        .then((detail) => {
          if (reqId !== fileReqSeq) return;
          setFileDetail(detail);
        })
        .catch((err) => {
          if (reqId !== fileReqSeq) return;
          const msg = err instanceof Error ? err.message : String(err);
          setFileError(msg);
          props.onError?.(msg);
        })
        .finally(() => {
          if (reqId === fileReqSeq) setLoadingFile(false);
        });
    },
  );

  // Fetch PR human comments when prId is provided
  createEffect(
    () => ({ prId: props.prId ?? null, tick: refreshTick() }),
    (next) => {
      if (!next.prId) {
        setPrComments([]);
        return;
      }
      const reqId = ++commentsReqSeq;
      void api
        .prComments(next.prId)
        .then((rows) => {
          if (reqId !== commentsReqSeq) return;
          setPrComments(rows);
        })
        .catch(() => {
          if (reqId !== commentsReqSeq) return;
          setPrComments([]);
        });
    },
  );

  const filteredFiles = createMemo<DiffFileSummary[]>(() => {
    const files = summary()?.files ?? [];
    const q = fileQuery().trim().toLowerCase();
    if (!q) return files;
    return files.filter(
      (f) =>
        f.path.toLowerCase().includes(q) ||
        (f.old_path ? f.old_path.toLowerCase().includes(q) : false),
    );
  });

  const selectedFileSummary = createMemo<DiffFileSummary | null>(() => {
    const path = selectedPath();
    if (!path) return null;
    return summary()?.files.find((f) => f.path === path) ?? fileDetail()?.file ?? null;
  });

  // Group PR comments by normalized path -> counts & line maps
  const commentsByFile = createMemo(() => {
    const counts = new Map<string, number>();
    for (const c of prComments()) {
      const p = normalizePath(c.path);
      if (!p) continue;
      counts.set(p, (counts.get(p) ?? 0) + 1);
    }
    return counts;
  });

  const activeFileComments = createMemo(() => {
    const path = normalizePath(selectedPath());
    const fileLevel: HumanCommentRow[] = [];
    const byLine = new Map<number, HumanCommentRow[]>();
    if (!path) return { fileLevel, byLine };
    for (const c of prComments()) {
      if (normalizePath(c.path) !== path) continue;
      if (c.line == null) {
        fileLevel.push(c);
      } else {
        const list = byLine.get(c.line) ?? [];
        list.push(c);
        byLine.set(c.line, list);
      }
    }
    return { fileLevel, byLine };
  });

  // Keyboard file navigation (j / k) when not focused inside an input
  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const files = filteredFiles();
      if (files.length === 0) return;

      if (e.key === "j" || e.key === "k") {
        const cur = selectedPath();
        const idx = files.findIndex((f) => f.path === cur);
        const delta = e.key === "j" ? 1 : -1;
        const nextIdx =
          idx < 0 ? 0 : Math.min(files.length - 1, Math.max(0, idx + delta));
        const nextFile = files[nextIdx];
        if (nextFile && nextFile.path !== cur) {
          e.preventDefault();
          setSelectedPath(nextFile.path);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  function triggerRefresh() {
    setRefreshTick((t) => t + 1);
  }

  async function handleStageToggle(file: DiffFileSummary, action: "stage" | "unstage") {
    const cwd = summary()?.cwd ?? props.cwd;
    if (!cwd) return;
    setMutatingPath(file.path);
    try {
      if (action === "stage") {
        await api.stageFile({ cwd, path: file.path });
      } else {
        await api.unstageFile({ cwd, path: file.path });
      }
      triggerRefresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSummaryError(msg);
      props.onError?.(msg);
    } finally {
      setMutatingPath(null);
    }
  }

  async function handleCopyPath(path: string) {
    try {
      await platform.copyText(path);
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1500);
    } catch {
      // Clipboard unavailable in restricted contexts
    }
  }

  const emptyScopeMessage = () => {
    switch (scope()) {
      case "staged":
        return "No staged changes in the index.";
      case "branch":
        return "No differences on this branch compared to base.";
      default:
        return "Working tree is clean — no changes in this scope.";
    }
  };

  return (
    <div class="flex h-full min-h-0 flex-col overflow-hidden bg-background text-foreground">
      {/* Diff Toolbar */}
      <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/60 px-3 py-2 text-xs">
        <div class="flex min-w-0 flex-wrap items-center gap-2">
          <Show when={props.title}>
            {(t) => <span class="truncate font-semibold text-foreground">{t()}</span>}
          </Show>
          <Show when={summary()?.branch}>
            {(branch) => (
              <Badge variant="info" class="font-mono">
                ⎇ {branch()}
                <Show when={summary()?.base_ref}>
                  {(base) => <span class="opacity-75">vs {base()}</span>}
                </Show>
              </Badge>
            )}
          </Show>
          <Show when={summary()}>
            {(sum) => (
              <div class="flex items-center gap-1.5 font-mono text-[11px]">
                <Badge variant="secondary">
                  {sum().files.length} {sum().files.length === 1 ? "file" : "files"}
                </Badge>
                <span class="rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-emerald-400">
                  +{sum().total_additions}
                </span>
                <span class="rounded border border-red-500/25 bg-red-500/10 px-1.5 py-0.5 text-red-400">
                  -{sum().total_deletions}
                </span>
              </div>
            )}
          </Show>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          {/* Scope Switcher */}
          <div
            class="inline-flex items-center rounded-md border border-border bg-background p-0.5"
            role="group"
            aria-label="Diff scope"
          >
            <For each={SCOPES}>
              {(s) => (
                <button
                  type="button"
                  onClick={() => setScope(s.id)}
                  class={[
                    "rounded px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
                    scope() === s.id
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  ]}
                >
                  {s.label}
                </button>
              )}
            </For>
          </div>

          {/* View Mode Toggle */}
          <div
            class="inline-flex items-center rounded-md border border-border bg-background p-0.5"
            role="group"
            aria-label="Diff layout"
          >
            <button
              type="button"
              onClick={() => setViewMode("unified")}
              class={[
                "rounded px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
                viewMode() === "unified"
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              ]}
            >
              Unified
            </button>
            <button
              type="button"
              onClick={() => setViewMode("split")}
              class={[
                "rounded px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer",
                viewMode() === "split"
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              ]}
            >
              Split
            </button>
          </div>

          <UiButton
            size="sm"
            variant="outline"
            disabled={loadingSummary()}
            onClick={triggerRefresh}
          >
            {loadingSummary() ? "Loading…" : "Refresh"}
          </UiButton>

          <Show when={props.onClose}>
            <UiButton size="sm" variant="ghost" onClick={() => props.onClose?.()}>
              Close
            </UiButton>
          </Show>
        </div>
      </div>

      {/* Summary Error Banner */}
      <Show when={summaryError()}>
        {(err) => (
          <div class="flex shrink-0 items-center justify-between border-b border-red-500/30 bg-red-500/10 px-3 py-1.5 text-xs text-red-300">
            <span>{err()}</span>
            <button
              type="button"
              class="text-red-200 underline hover:text-white cursor-pointer"
              onClick={() => setSummaryError(null)}
            >
              dismiss
            </button>
          </div>
        )}
      </Show>

      {/* Main Split: File List Sidebar + Hunk Viewer */}
      <div class="flex min-h-0 flex-1 overflow-hidden">
        {/* Left File List Sidebar (~260px) */}
        <aside class="flex w-[264px] shrink-0 flex-col border-r border-border bg-card/40">
          <div class="border-b border-border p-2">
            <input
              type="text"
              value={fileQuery()}
              onInput={(e) => setFileQuery(e.currentTarget.value)}
              placeholder="Filter files… (j/k to navigate)"
              class="w-full rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            />
          </div>

          <div class="flex-1 overflow-y-auto p-1.5 space-y-0.5">
            <Show
              when={!loadingSummary() || (summary()?.files.length ?? 0) > 0}
              fallback={
                <div class="px-2 py-6 text-center text-xs text-muted-foreground">
                  Loading changed files…
                </div>
              }
            >
              <Show
                when={filteredFiles().length > 0}
                fallback={
                  <div class="px-2 py-6 text-center text-xs text-muted-foreground">
                    {(summary()?.files.length ?? 0) === 0
                      ? "No changed files."
                      : `No files match "${fileQuery()}".`}
                  </div>
                }
              >
                <For each={filteredFiles()} keyed={(f) => f.path}>
                  {(file) => {
                    const meta = () => statusBadgeMeta(file().status);
                    const parts = () => splitPathParts(file().path);
                    const isSelected = () => selectedPath() === file().path;
                    const isMutating = () => mutatingPath() === file().path;
                    const commentCount = () =>
                      commentsByFile().get(normalizePath(file().path)) ?? 0;

                    return (
                      <div
                        onClick={() => setSelectedPath(file().path)}
                        title={file().path}
                        class={[
                          "group flex cursor-pointer items-start gap-2 rounded-md border px-2 py-1.5 text-xs transition-colors",
                          isSelected()
                            ? "border-ring bg-accent text-foreground"
                            : "border-transparent hover:bg-muted/70",
                        ]}
                      >
                        <span
                          title={meta().title}
                          class={[
                            "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border font-mono text-[10px] font-bold leading-none",
                            meta().cls,
                          ]}
                        >
                          {meta().letter}
                        </span>

                        <div class="min-w-0 flex-1">
                          <div class="flex items-center justify-between gap-1">
                            <span class="truncate font-mono text-[11px] font-medium text-foreground">
                              {parts().name}
                            </span>
                            <Show when={commentCount() > 0}>
                              <span
                                title={`${commentCount()} PR review comment(s)`}
                                class="rounded bg-sky-500/20 px-1 font-mono text-[9px] text-sky-300"
                              >
                                💬{commentCount()}
                              </span>
                            </Show>
                          </div>
                          <Show when={parts().dir}>
                            <div class="truncate font-mono text-[10px] text-muted-foreground">
                              {parts().dir}
                            </div>
                          </Show>
                          <div class="mt-0.5 flex items-center gap-1.5 font-mono text-[10px]">
                            <Show when={!file().binary} fallback={<span class="text-muted-foreground">binary</span>}>
                              <Show when={file().additions > 0}>
                                <span class="text-emerald-400">+{file().additions}</span>
                              </Show>
                              <Show when={file().deletions > 0}>
                                <span class="text-red-400">-{file().deletions}</span>
                              </Show>
                            </Show>
                            <Show when={file().staged}>
                              <span class="rounded bg-emerald-500/15 px-1 text-[9px] text-emerald-300">
                                staged
                              </span>
                            </Show>
                            <Show when={file().unstaged}>
                              <span class="rounded bg-amber-500/15 px-1 text-[9px] text-amber-300">
                                unstaged
                              </span>
                            </Show>
                          </div>
                        </div>

                        {/* Quick Stage / Unstage Buttons */}
                        <div class="flex shrink-0 items-center gap-0.5 pt-0.5">
                          <Show when={scope() === "working" && file().unstaged}>
                            <button
                              type="button"
                              disabled={isMutating()}
                              title="Stage file"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleStageToggle(file(), "stage");
                              }}
                              class="flex h-5 w-5 items-center justify-center rounded border border-emerald-500/35 bg-emerald-500/10 font-mono text-xs font-bold text-emerald-300 opacity-75 hover:bg-emerald-500/25 hover:opacity-100 disabled:opacity-40 cursor-pointer"
                            >
                              +
                            </button>
                          </Show>
                          <Show when={file().staged && scope() !== "branch"}>
                            <button
                              type="button"
                              disabled={isMutating()}
                              title="Unstage file"
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleStageToggle(file(), "unstage");
                              }}
                              class="flex h-5 w-5 items-center justify-center rounded border border-amber-500/35 bg-amber-500/10 font-mono text-xs font-bold text-amber-300 opacity-75 hover:bg-amber-500/25 hover:opacity-100 disabled:opacity-40 cursor-pointer"
                            >
                              −
                            </button>
                          </Show>
                        </div>
                      </div>
                    );
                  }}
                </For>
              </Show>
            </Show>
          </div>
        </aside>

        {/* Right Hunk Viewer */}
        <div class="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
          <Show
            when={selectedPath() && (summary()?.files.length ?? 0) > 0}
            fallback={
              <div class="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
                <Show
                  when={!loadingSummary()}
                  fallback={<span class="text-xs text-muted-foreground">Loading git diff…</span>}
                >
                  <Badge variant="success">Clean</Badge>
                  <p class="max-w-md text-xs text-muted-foreground">{emptyScopeMessage()}</p>
                </Show>
              </div>
            }
          >
            {/* Sticky File Header */}
            <Show when={selectedFileSummary()}>
              {(file) => (
                <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/70 px-3 py-2 text-xs">
                  <div class="flex min-w-0 flex-wrap items-center gap-2">
                    <span
                      class={[
                        "flex h-4 w-4 shrink-0 items-center justify-center rounded border font-mono text-[10px] font-bold leading-none",
                        statusBadgeMeta(file().status).cls,
                      ]}
                    >
                      {statusBadgeMeta(file().status).letter}
                    </span>
                    <span class="truncate font-mono text-xs font-medium text-foreground">
                      <Show when={file().old_path}>
                        {(old) => (
                          <span class="text-muted-foreground">
                            {old()} →{" "}
                          </span>
                        )}
                      </Show>
                      {file().path}
                    </span>
                    <Show when={file().binary}>
                      <Badge variant="warning">binary</Badge>
                    </Show>
                    <Show when={fileDetail()?.truncated}>
                      <Badge variant="warning">truncated</Badge>
                    </Show>
                    <Show when={!file().binary}>
                      <span class="font-mono text-[11px] text-emerald-400">
                        +{file().additions}
                      </span>
                      <span class="font-mono text-[11px] text-red-400">
                        -{file().deletions}
                      </span>
                    </Show>
                  </div>

                  <div class="flex shrink-0 items-center gap-1.5">
                    <Show when={scope() === "working" && file().unstaged}>
                      <UiButton
                        size="sm"
                        variant="outline"
                        disabled={mutatingPath() === file().path}
                        onClick={() => void handleStageToggle(file(), "stage")}
                      >
                        Stage
                      </UiButton>
                    </Show>
                    <Show when={file().staged && scope() !== "branch"}>
                      <UiButton
                        size="sm"
                        variant="outline"
                        disabled={mutatingPath() === file().path}
                        onClick={() => void handleStageToggle(file(), "unstage")}
                      >
                        Unstage
                      </UiButton>
                    </Show>
                    <UiButton
                      size="sm"
                      variant="ghost"
                      onClick={() => void handleCopyPath(file().path)}
                    >
                      {copiedPath() ? "Copied!" : "Copy Path"}
                    </UiButton>
                  </div>
                </div>
              )}
            </Show>

            {/* File Diff Scroll Area */}
            <div class="flex-1 overflow-auto">
              {/* File-level PR Comments */}
              <Show when={activeFileComments().fileLevel.length > 0}>
                <div class="border-b border-border bg-sky-500/5 py-1.5">
                  <div class="px-3 pb-1 text-[10px] font-semibold uppercase tracking-wider text-sky-400">
                    File Review Comments
                  </div>
                  <For each={activeFileComments().fileLevel} keyed={(c) => c.item_id}>
                    {(comment) => <InlinePrCommentCard comment={comment()} />}
                  </For>
                </div>
              </Show>

              <Show when={fileError()}>
                {(err) => (
                  <div class="m-3 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                    Failed to load diff: {err()}
                  </div>
                )}
              </Show>

              <Show
                when={!loadingFile() || fileDetail()}
                fallback={
                  <div class="p-6 text-center text-xs text-muted-foreground">
                    Loading file diff…
                  </div>
                }
              >
                <Show when={fileDetail()}>
                  {(detail) => (
                    <Show
                      when={!detail().file.binary}
                      fallback={
                        <div class="flex flex-col items-center justify-center gap-2 p-10 text-center text-xs text-muted-foreground">
                          <Badge variant="secondary">Binary file</Badge>
                          <span>Binary file — inline text diff preview is unavailable.</span>
                        </div>
                      }
                    >
                      <Show
                        when={detail().hunks.length > 0}
                        fallback={
                          <div class="p-8 text-center text-xs text-muted-foreground">
                            No textual hunk changes to display (mode change, rename only, or empty
                            file).
                          </div>
                        }
                      >
                        <div class="font-mono text-[12px] leading-[1.45]">
                          <For each={detail().hunks}>
                            {(hunk) => (
                              <div class="border-b border-border/60">
                                {/* Hunk Header */}
                                <div class="sticky top-0 z-10 border-y border-border/60 bg-sky-500/10 px-3 py-1 text-[11px] text-sky-300/90 backdrop-blur-xs">
                                  {hunk.header}
                                </div>

                                <Show
                                  when={viewMode() === "unified"}
                                  fallback={
                                    /* Split Side-by-Side View */
                                    <div class="w-full min-w-[720px]">
                                      <For each={buildSplitRows(hunk.lines)}>
                                        {(row) => {
                                          if (row.kind === "meta") {
                                            return (
                                              <div class="bg-muted/30 px-4 py-0.5 text-[11px] italic text-muted-foreground">
                                                {row.metaText}
                                              </div>
                                            );
                                          }
                                          const lineComments = () => {
                                            const ln = row.right?.new_line;
                                            return ln != null
                                              ? (activeFileComments().byLine.get(ln) ?? [])
                                              : [];
                                          };

                                          return (
                                            <>
                                              <div class="grid grid-cols-2 divide-x divide-border/60">
                                                {/* Left (Old) Side */}
                                                <div
                                                  class={[
                                                    "flex min-w-0",
                                                    row.left === null
                                                      ? "bg-muted/25"
                                                      : isDelKind(row.left.kind)
                                                        ? "bg-red-500/12 text-red-200"
                                                        : "text-foreground/85",
                                                  ]}
                                                >
                                                  <span
                                                    class={[
                                                      "w-11 shrink-0 select-none border-r border-border/40 px-2 text-right text-[11px]",
                                                      row.left && isDelKind(row.left.kind)
                                                        ? "text-red-400/70"
                                                        : "text-muted-foreground/60",
                                                    ]}
                                                  >
                                                    {row.left?.old_line ?? ""}
                                                  </span>
                                                  <span class="w-5 shrink-0 select-none text-center opacity-70">
                                                    {row.left && isDelKind(row.left.kind) ? "-" : " "}
                                                  </span>
                                                  <span class="min-w-0 flex-1 whitespace-pre-wrap break-all pr-2">
                                                    {row.left?.content ?? ""}
                                                  </span>
                                                </div>

                                                {/* Right (New) Side */}
                                                <div
                                                  class={[
                                                    "flex min-w-0",
                                                    row.right === null
                                                      ? "bg-muted/25"
                                                      : row.right.kind === "add"
                                                        ? "bg-emerald-500/12 text-emerald-200"
                                                        : "text-foreground/85",
                                                  ]}
                                                >
                                                  <span
                                                    class={[
                                                      "w-11 shrink-0 select-none border-r border-border/40 px-2 text-right text-[11px]",
                                                      row.right?.kind === "add"
                                                        ? "text-emerald-400/70"
                                                        : "text-muted-foreground/60",
                                                    ]}
                                                  >
                                                    {row.right?.new_line ?? ""}
                                                  </span>
                                                  <span class="w-5 shrink-0 select-none text-center opacity-70">
                                                    {row.right?.kind === "add" ? "+" : " "}
                                                  </span>
                                                  <span class="min-w-0 flex-1 whitespace-pre-wrap break-all pr-2">
                                                    {row.right?.content ?? ""}
                                                  </span>
                                                </div>
                                              </div>

                                              {/* Inline PR Comments on Right Line */}
                                              <Show when={lineComments().length > 0}>
                                                <div class="border-y border-sky-500/20 bg-sky-500/5 py-1 font-sans">
                                                  <For
                                                    each={lineComments()}
                                                    keyed={(c) => c.item_id}
                                                  >
                                                    {(comment) => (
                                                      <InlinePrCommentCard comment={comment()} />
                                                    )}
                                                  </For>
                                                </div>
                                              </Show>
                                            </>
                                          );
                                        }}
                                      </For>
                                    </div>
                                  }
                                >
                                  {/* Unified View */}
                                  <div class="min-w-max">
                                    <For each={hunk.lines}>
                                      {(line) => {
                                        const isAdd = line.kind === "add";
                                        const isDel = isDelKind(line.kind);
                                        const isMeta = isMetaKind(line.kind);
                                        const lineComments = () =>
                                          !isDel && !isMeta && line.new_line != null
                                            ? (activeFileComments().byLine.get(line.new_line) ?? [])
                                            : [];

                                        return (
                                          <>
                                            <div
                                              class={[
                                                "flex items-stretch",
                                                isAdd
                                                  ? "bg-emerald-500/12 text-emerald-200"
                                                  : isDel
                                                    ? "bg-red-500/12 text-red-200"
                                                    : isMeta
                                                      ? "bg-muted/30 italic text-muted-foreground"
                                                      : "text-foreground/85 hover:bg-muted/20",
                                              ]}
                                            >
                                              <span
                                                class={[
                                                  "w-11 shrink-0 select-none border-r border-border/35 px-2 text-right text-[11px]",
                                                  isDel
                                                    ? "text-red-400/75"
                                                    : "text-muted-foreground/60",
                                                ]}
                                              >
                                                {line.old_line ?? ""}
                                              </span>
                                              <span
                                                class={[
                                                  "w-11 shrink-0 select-none border-r border-border/45 px-2 text-right text-[11px]",
                                                  isAdd
                                                    ? "text-emerald-400/75"
                                                    : "text-muted-foreground/60",
                                                ]}
                                              >
                                                {line.new_line ?? ""}
                                              </span>
                                              <span class="w-5 shrink-0 select-none text-center opacity-75">
                                                {isAdd ? "+" : isDel ? "-" : isMeta ? "\\" : " "}
                                              </span>
                                              <span class="whitespace-pre pr-4">
                                                {line.content}
                                              </span>
                                            </div>

                                            {/* Inline PR Review Comments */}
                                            <Show when={lineComments().length > 0}>
                                              <div class="border-y border-sky-500/20 bg-sky-500/5 py-1 font-sans">
                                                <For
                                                  each={lineComments()}
                                                  keyed={(c) => c.item_id}
                                                >
                                                  {(comment) => (
                                                    <InlinePrCommentCard comment={comment()} />
                                                  )}
                                                </For>
                                              </div>
                                            </Show>
                                          </>
                                        );
                                      }}
                                    </For>
                                  </div>
                                </Show>
                              </div>
                            )}
                          </For>
                        </div>
                      </Show>
                    </Show>
                  )}
                </Show>
              </Show>
            </div>
          </Show>
        </div>
      </div>
    </div>
  );
}
