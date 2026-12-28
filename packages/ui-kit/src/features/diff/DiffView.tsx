import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useDaemon } from "../../daemon/context";
import type {
  DiffFileSummary,
  DiffHunk,
  DiffScope,
  FileDiffDetail,
  HumanCommentRow,
  SessionDiffSummary,
  SessionSummary,
} from "../../daemon/generated/protocol";
import { CopyButton, ExternalLink } from "../../components/links";
import { LeashLoader } from "../../components/LeashLoader";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { SplitView } from "../../components/SplitView";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { useHotkeys } from "../../hooks/useHotkeys";
import {
  DIFF_SCOPES,
  buildSplitRows,
  buildTreeRows,
  canStage,
  canUnstage,
  commentCounts,
  commentsForFile,
  filterFiles,
  isDelKind,
  isMetaKind,
  normalizePath,
  splitPath,
  statusMeta,
  stepFile,
  type FileComments,
  type TreeRow,
} from "./model";

export type DiffLayout = "unified" | "split";
export type DiffFileListMode = "list" | "tree";

export interface DiffViewProps {
  /** Shorthand for `sessionId` + `cwd`; what the chat's diff segment passes. */
  session?: SessionSummary;
  /** Daemon host that owns the session or repo (defaults to local). */
  hostId?: string;
  /** Diff of a session's worktree (`/api/sessions/{id}/diff`); wins over `cwd`. */
  sessionId?: string;
  /** Diff of any repo (`/api/git/diff?cwd=`). */
  cwd?: string;
  /** Shows this PR's review comments next to the lines they are on. */
  prId?: string | null;
  /** Scope to start in; changing it switches the view. */
  scope?: DiffScope;
  /** Bumping it reloads the file list and the open file. */
  refreshTick?: number;
  title?: string;
  onError?: (message: string) => void;
  onClose?: () => void;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function segmentClass(active: boolean): string {
  return [
    "rounded px-2 py-0.5 pointer-coarse:px-2.5 pointer-coarse:py-1 text-[11px] pointer-coarse:text-xs font-medium transition-colors cursor-pointer touch-manipulation",
    active ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground active:text-foreground",
  ].join(" ");
}

function Segmented<T extends string>(props: {
  label: string;
  value: T;
  options: ReadonlyArray<{ id: T; label: string }>;
  onChange: (value: T) => void;
  attr?: string;
}) {
  return (
    <div class="inline-flex items-center rounded-md border border-border bg-background p-0.5" role="group" aria-label={props.label}>
      <For each={props.options}>
        {(opt) => (
          <button
            type="button"
            {...{ [props.attr ?? "data-segment"]: opt.id }}
            aria-pressed={props.value === opt.id ? "true" : "false"}
            onClick={() => props.onChange(opt.id)}
            class={segmentClass(props.value === opt.id)}
          >
            {opt.label}
          </button>
        )}
      </For>
    </div>
  );
}

function StatusBadge(props: { status: string; large?: boolean }) {
  const meta = () => statusMeta(props.status);
  return (
    <span
      title={meta().title}
      class={[
        "flex shrink-0 items-center justify-center rounded border font-mono text-[10px] font-bold leading-none",
        props.large ? "h-5 w-5" : "h-4 w-4",
        meta().cls,
      ].join(" ")}
    >
      {meta().letter}
    </span>
  );
}

function PrCommentCard(props: { comment: HumanCommentRow }) {
  const resolved = () => Boolean(props.comment.gh_resolved || props.comment.resolved_at);
  const drafted = () => Boolean(props.comment.draft_reply || props.comment.draft_summary || props.comment.draft_at);
  return (
    <div data-diff-comment={props.comment.item_id} class="mx-3 my-1.5 rounded-md border border-accent-gold/40 bg-popover/95 px-3 py-2 font-sans text-xs shadow-sm">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="font-semibold text-foreground">@{props.comment.author ?? "reviewer"}</span>
          <Show when={props.comment.line != null}>
            <span class="font-mono text-[10px] text-muted-foreground">L{props.comment.line}</span>
          </Show>
          <Badge variant={resolved() ? "success" : drafted() ? "info" : "warning"}>
            {resolved() ? "resolved" : drafted() ? "drafted" : "open"}
          </Badge>
        </div>
        <Show when={props.comment.url}>
          {(u) => (
            <ExternalLink href={u()} class="text-[10px] text-action underline hover:text-action-hover">
              GitHub ↗
            </ExternalLink>
          )}
        </Show>
      </div>
      <div class="mt-1 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-foreground/90">{props.comment.body}</div>
      <Show when={props.comment.draft_summary || props.comment.draft_reply}>
        <div class="mt-2 space-y-1 rounded border border-status-running/25 bg-status-running/8 px-2.5 py-1.5">
          <div class="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-status-running">
            <span>Draft Reply</span>
            <Show when={props.comment.draft_by}>
              {(by) => <span class="font-mono font-normal text-muted-foreground">· {by()}</span>}
            </Show>
          </div>
          <Show when={props.comment.draft_summary}>{(sum) => <div class="text-[11px] text-muted-foreground">{sum()}</div>}</Show>
          <Show when={props.comment.draft_reply}>
            {(reply) => <div class="whitespace-pre-wrap text-[11px] text-foreground">{reply()}</div>}
          </Show>
        </div>
      </Show>
    </div>
  );
}

function LineComments(props: { comments: HumanCommentRow[] }) {
  return (
    <Show when={props.comments.length > 0}>
      <div class="border-y border-accent-gold/25 bg-accent-gold-soft/35 py-1">
        <For each={props.comments} keyed={(c) => c.item_id}>
          {(comment) => <PrCommentCard comment={comment()} />}
        </For>
      </div>
    </Show>
  );
}

function UnifiedHunk(props: { hunk: DiffHunk; comments: FileComments; compact: boolean }) {
  const gutter = () =>
    props.compact
      ? "w-8 shrink-0 select-none border-r border-border/40 px-1.5 text-right text-[10px]"
      : "w-11 shrink-0 select-none border-r border-border/40 px-2 text-right text-[11px]";
  return (
    <div class="min-w-max">
      <For each={props.hunk.lines}>
        {(line) => {
          const isAdd = line.kind === "add";
          const isDel = isDelKind(line.kind);
          const isMeta = isMetaKind(line.kind);
          const comments = () =>
            !isDel && !isMeta && line.new_line != null ? (props.comments.byLine.get(line.new_line) ?? []) : [];
          return (
            <>
              <div
                data-diff-line={line.kind}
                class={[
                  "flex items-stretch",
                  isAdd
                    ? "bg-status-running/12 text-emerald-950 dark:text-emerald-200"
                    : isDel
                      ? "bg-status-error/12 text-red-950 dark:text-red-200"
                      : isMeta
                        ? "bg-muted/40 italic text-muted-foreground"
                        : "text-foreground/85 hover:bg-muted/30",
                ].join(" ")}
              >
                <span class={[gutter(), isDel ? "text-status-error/80" : "text-muted-foreground/60"].join(" ")}>{line.old_line ?? ""}</span>
                <span class={[gutter(), isAdd ? "text-status-running/80" : "text-muted-foreground/60"].join(" ")}>{line.new_line ?? ""}</span>
                <span class="w-5 shrink-0 select-none text-center opacity-75">{isAdd ? "+" : isDel ? "-" : isMeta ? "\\" : " "}</span>
                <span class="whitespace-pre pr-4">{line.content}</span>
              </div>
              <LineComments comments={comments()} />
            </>
          );
        }}
      </For>
    </div>
  );
}

function SplitHunk(props: { hunk: DiffHunk; comments: FileComments }) {
  const side = "w-11 shrink-0 select-none border-r border-border/40 px-2 text-right text-[11px]";
  return (
    <div class="w-full min-w-[720px]">
      <For each={buildSplitRows(props.hunk.lines)}>
        {(row) => {
          if (row.kind === "meta") {
            return <div class="bg-muted/30 px-4 py-0.5 text-[11px] italic text-muted-foreground">{row.metaText}</div>;
          }
          const leftDel = row.left !== null && isDelKind(row.left.kind);
          const rightAdd = row.right?.kind === "add";
          const comments = () => {
            const ln = row.right?.new_line;
            return ln != null ? (props.comments.byLine.get(ln) ?? []) : [];
          };
          return (
            <>
              <div data-diff-split-row="" class="grid grid-cols-2 divide-x divide-border/60">
                <div class={["flex min-w-0", row.left === null ? "bg-muted/35" : leftDel ? "bg-status-error/12 text-red-950 dark:text-red-200" : "text-foreground/85"].join(" ")}>
                  <span class={[side, leftDel ? "text-status-error/80" : "text-muted-foreground/60"].join(" ")}>{row.left?.old_line ?? ""}</span>
                  <span class="w-5 shrink-0 select-none text-center opacity-70">{leftDel ? "-" : " "}</span>
                  <span class="min-w-0 flex-1 whitespace-pre-wrap break-all pr-2">{row.left?.content ?? ""}</span>
                </div>
                <div class={["flex min-w-0", row.right === null ? "bg-muted/35" : rightAdd ? "bg-status-running/12 text-emerald-950 dark:text-emerald-200" : "text-foreground/85"].join(" ")}>
                  <span class={[side, rightAdd ? "text-status-running/80" : "text-muted-foreground/60"].join(" ")}>{row.right?.new_line ?? ""}</span>
                  <span class="w-5 shrink-0 select-none text-center opacity-70">{rightAdd ? "+" : " "}</span>
                  <span class="min-w-0 flex-1 whitespace-pre-wrap break-all pr-2">{row.right?.content ?? ""}</span>
                </div>
              </div>
              <LineComments comments={comments()} />
            </>
          );
        }}
      </For>
    </div>
  );
}

/**
 * A repo's changes by scope (working tree, index, branch vs base): the changed files as a list or
 * folder tree, the selected file's hunks, and staging per file. Wide screens show both side by
 * side and move through files with j/k or the arrow keys; narrow ones show the list and push the
 * file over it.
 */
export function DiffView(props: DiffViewProps) {
  const daemon = useDaemon();
  const bp = useBreakpoint();

  const sessionId = () => props.sessionId ?? props.session?.id;
  const cwd = () => props.cwd ?? props.session?.cwd;

  const [scope, setScope] = createSignal<DiffScope>(props.scope ?? "working");
  const [layout, setLayout] = createSignal<DiffLayout>("unified");
  const [listMode, setListMode] = createSignal<DiffFileListMode>("list");
  const [collapsed, setCollapsed] = createSignal<ReadonlySet<string>>(new Set());
  const [query, setQuery] = createSignal("");
  const [tick, setTick] = createSignal(0);

  const [summary, setSummary] = createSignal<SessionDiffSummary | null>(null);
  const [loadingSummary, setLoadingSummary] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const [selectedPath, setSelectedPath] = createSignal<string | null>(null);
  // Narrow screens: whether the selected file is pushed over the list.
  const [pushed, setPushed] = createSignal(false);
  const [detail, setDetail] = createSignal<FileDiffDetail | null>(null);
  const [loadingFile, setLoadingFile] = createSignal(false);
  const [fileError, setFileError] = createSignal<string | null>(null);
  const [mutatingPath, setMutatingPath] = createSignal<string | null>(null);
  const [prComments, setPrComments] = createSignal<HumanCommentRow[]>([]);

  let rootEl: HTMLDivElement | undefined;
  let listEl: HTMLDivElement | undefined;
  let summarySeq = 0;
  let fileSeq = 0;

  const report = (message: string) => props.onError?.(message);

  createEffect(
    () => props.scope,
    (next) => {
      if (next) setScope(next);
    },
  );

  // The file the detail pane shows: on narrow screens only once the user opened one.
  const openPath = () => (bp.isWide() || pushed() ? selectedPath() : null);

  createEffect(
    () => ({ sid: sessionId(), cwd: cwd(), hostId: props.hostId, scope: scope(), tick: tick(), ext: props.refreshTick ?? 0 }),
    (next) => {
      if (!next.sid && !next.cwd) {
        setSummary(null);
        setSelectedPath(null);
        return;
      }
      const seq = ++summarySeq;
      setLoadingSummary(true);
      setError(null);
      const api = daemon.apiFor(next.hostId);
      const req = next.sid
        ? api.sessionDiff(next.sid, { scope: next.scope })
        : api.gitDiff({ cwd: next.cwd!, scope: next.scope });
      void req
        .then((res) => {
          if (seq !== summarySeq) return;
          setSummary(res);
          const cur = selectedPath();
          if (cur && res.files.some((f) => f.path === cur)) return;
          setSelectedPath(bp.isWide() ? (res.files[0]?.path ?? null) : null);
          setPushed(false);
        })
        .catch((err) => {
          if (seq !== summarySeq) return;
          setError(errorText(err));
          report(errorText(err));
        })
        .finally(() => {
          if (seq === summarySeq) setLoadingSummary(false);
        });
    },
  );

  createEffect(
    () => ({ sid: sessionId(), cwd: cwd(), hostId: props.hostId, path: openPath(), scope: scope(), tick: tick(), ext: props.refreshTick ?? 0 }),
    (next) => {
      const seq = ++fileSeq;
      if (!next.path || (!next.sid && !next.cwd)) {
        setDetail(null);
        setFileError(null);
        setLoadingFile(false);
        return;
      }
      if (detail()?.file.path !== next.path) setLoadingFile(true);
      setFileError(null);
      const api = daemon.apiFor(next.hostId);
      const req = next.sid
        ? api.sessionFileDiff(next.sid, next.path, { scope: next.scope })
        : api.gitFileDiff(next.path, { cwd: next.cwd!, scope: next.scope });
      void req
        .then((res) => {
          if (seq === fileSeq) setDetail(res);
        })
        .catch((err) => {
          if (seq !== fileSeq) return;
          setFileError(errorText(err));
          report(errorText(err));
        })
        .finally(() => {
          if (seq === fileSeq) setLoadingFile(false);
        });
    },
  );

  createEffect(
    () => ({ pr: props.prId ?? null, hostId: props.hostId, tick: tick(), ext: props.refreshTick ?? 0 }),
    ({ pr, hostId }) => {
      if (!pr) {
        setPrComments([]);
        return;
      }
      let cancelled = false;
      void daemon
        .apiFor(hostId)
        .prComments(pr)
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

  const files = createMemo(() => filterFiles(summary()?.files ?? [], query()));
  const treeRows = createMemo(() => (listMode() === "tree" ? buildTreeRows(files(), collapsed()) : []));
  // j/k follow what is on screen: the tree's order (minus collapsed folders) or the list's.
  const navOrder = createMemo(() =>
    listMode() === "tree"
      ? treeRows().flatMap((r) => (r.kind === "file" ? [r.file.path] : []))
      : files().map((f) => f.path),
  );
  const counts = createMemo(() => commentCounts(prComments()));
  const openFile = createMemo<DiffFileSummary | null>(() => {
    const path = openPath();
    if (!path) return null;
    return summary()?.files.find((f) => f.path === path) ?? (detail()?.file.path === path ? detail()!.file : null);
  });
  const fileComments = createMemo(() => commentsForFile(prComments(), openPath()));

  const refresh = () => setTick((t) => t + 1);

  function select(path: string) {
    setSelectedPath(path);
    if (!bp.isWide()) setPushed(true);
  }

  function step(delta: number) {
    const next = stepFile(navOrder(), selectedPath(), delta);
    if (!next || next === selectedPath()) return;
    setSelectedPath(next);
    queueMicrotask(() => {
      listEl?.querySelector(`[data-diff-file="${CSS.escape(next)}"]`)?.scrollIntoView({ block: "nearest" });
    });
  }

  async function toggleStage(file: DiffFileSummary, action: "stage" | "unstage") {
    const repo = summary()?.cwd ?? cwd();
    if (!repo) return;
    setMutatingPath(file.path);
    try {
      const api = daemon.apiFor(props.hostId);
      if (action === "stage") await api.stageFile({ cwd: repo, path: file.path });
      else await api.unstageFile({ cwd: repo, path: file.path });
      refresh();
    } catch (err) {
      setError(errorText(err));
      report(errorText(err));
    } finally {
      setMutatingPath(null);
    }
  }

  function toggleDir(path: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  // The chat keeps the diff mounted while another segment shows, so keys only count while visible.
  const keysActive = () => bp.isWide() && Boolean(rootEl?.isConnected && rootEl.getClientRects().length > 0);
  const inList = (e: KeyboardEvent) => e.target instanceof Node && Boolean(listEl?.contains(e.target));
  useHotkeys([
    { combo: "j", handler: () => step(1), when: keysActive },
    { combo: "k", handler: () => step(-1), when: keysActive },
    { combo: "arrowdown", allowInEditable: true, handler: () => step(1), when: (e) => keysActive() && inList(e) },
    { combo: "arrowup", allowInEditable: true, handler: () => step(-1), when: (e) => keysActive() && inList(e) },
  ]);

  const emptyMessage = () => {
    switch (scope()) {
      case "staged":
        return "No staged changes in the index.";
      case "branch":
        return "No differences on this branch compared to base.";
      default:
        return "Working tree is clean — no changes in this scope.";
    }
  };

  const StageButtons = (p: { file: DiffFileSummary; size: "row" | "header" }) => {
    const busy = () => mutatingPath() === p.file.path;
    const rowCls = (tone: string) =>
      [
        "flex shrink-0 items-center justify-center rounded border font-mono font-bold cursor-pointer touch-manipulation disabled:opacity-40",
        "h-5 w-5 text-xs pointer-coarse:h-9 pointer-coarse:w-9 pointer-coarse:text-base",
        tone,
      ].join(" ");
    return (
      <>
        <Show when={canStage(p.file, scope())}>
          <Show
            when={p.size === "header"}
            fallback={
              <button
                type="button"
                data-diff-stage={p.file.path}
                disabled={busy()}
                title="Stage file"
                onClick={(e) => {
                  e.stopPropagation();
                  void toggleStage(p.file, "stage");
                }}
                class={rowCls("border-status-running/35 bg-status-running/10 text-status-running hover:bg-status-running/20 active:bg-status-running/20")}
              >
                +
              </button>
            }
          >
            <span data-diff-stage={p.file.path} class="contents">
              <UiButton size="sm" variant="outline" disabled={busy()} onClick={() => void toggleStage(p.file, "stage")}>
                Stage
              </UiButton>
            </span>
          </Show>
        </Show>
        <Show when={canUnstage(p.file, scope())}>
          <Show
            when={p.size === "header"}
            fallback={
              <button
                type="button"
                data-diff-unstage={p.file.path}
                disabled={busy()}
                title="Unstage file"
                onClick={(e) => {
                  e.stopPropagation();
                  void toggleStage(p.file, "unstage");
                }}
                class={rowCls("border-status-waiting/35 bg-status-waiting/10 text-status-waiting hover:bg-status-waiting/20 active:bg-status-waiting/20")}
              >
                −
              </button>
            }
          >
            <span data-diff-unstage={p.file.path} class="contents">
              <UiButton size="sm" variant="outline" disabled={busy()} onClick={() => void toggleStage(p.file, "unstage")}>
                Unstage
              </UiButton>
            </span>
          </Show>
        </Show>
      </>
    );
  };

  const FileRow = (p: { file: DiffFileSummary; depth?: number; name?: string }) => {
    const parts = () => splitPath(p.file.path);
    const selected = () => selectedPath() === p.file.path && (bp.isWide() || pushed());
    const count = () => counts().get(normalizePath(p.file.path)) ?? 0;
    return (
      <div
        role="option"
        data-diff-file={p.file.path}
        data-selected={selected() ? "true" : undefined}
        aria-selected={selected() ? "true" : "false"}
        title={p.file.path}
        onClick={() => select(p.file.path)}
        style={p.depth ? { "padding-left": `${0.5 + p.depth * 0.75}rem` } : undefined}
        class={[
          "group flex cursor-pointer touch-manipulation items-start gap-2 rounded-md border px-2 py-1.5 text-xs transition-colors pointer-coarse:min-h-11 pointer-coarse:items-center pointer-coarse:py-2",
          selected() ? "border-ring bg-accent text-foreground" : "border-transparent hover:bg-muted/70 active:bg-muted/70",
        ].join(" ")}
      >
        <StatusBadge status={p.file.status} />
        <div class="min-w-0 flex-1">
          <div class="flex items-center justify-between gap-1">
            <span class="truncate font-mono text-[11px] font-medium text-foreground pointer-coarse:text-xs">{p.name ?? parts().name}</span>
            <Show when={count() > 0}>
              <span
                title={`${count()} PR review comment(s)`}
                class="inline-flex items-center gap-0.5 rounded bg-accent-gold-soft px-1 font-mono text-[9px] text-action"
              >
                <PhosphorIcon name="chats-circle" class="h-2.5 w-2.5" />
                {count()}
              </span>
            </Show>
          </div>
          <Show when={p.name === undefined && parts().dir}>
            <div class="truncate font-mono text-[10px] text-muted-foreground">{parts().dir}</div>
          </Show>
          <div class="mt-0.5 flex items-center gap-1.5 font-mono text-[10px]">
            <Show when={!p.file.binary} fallback={<span class="text-muted-foreground">binary</span>}>
              <Show when={p.file.additions > 0}>
                <span class="text-status-running">+{p.file.additions}</span>
              </Show>
              <Show when={p.file.deletions > 0}>
                <span class="text-status-error">-{p.file.deletions}</span>
              </Show>
            </Show>
            <Show when={p.file.staged}>
              <span class="rounded bg-status-running/15 px-1 text-[9px] text-status-running">staged</span>
            </Show>
            <Show when={p.file.unstaged}>
              <span class="rounded bg-status-waiting/15 px-1 text-[9px] text-status-waiting">unstaged</span>
            </Show>
          </div>
        </div>
        <div class="flex shrink-0 items-center gap-1 pt-0.5 pointer-coarse:pt-0">
          <StageButtons file={p.file} size="row" />
        </div>
      </div>
    );
  };

  const fileList = (
    <div ref={listEl} data-diff-file-list="" class="flex min-h-0 flex-1 flex-col bg-card/40">
      <div class="flex shrink-0 items-center gap-1.5 border-b border-border p-2">
        <input
          type="text"
          value={query()}
          onInput={(e) => setQuery(e.currentTarget.value)}
          placeholder={bp.isWide() ? "Filter files… (j/k to navigate)" : "Filter files…"}
          class={INPUT_CLS}
        />
        <Segmented
          label="File list"
          attr="data-diff-list-mode"
          value={listMode()}
          options={[
            { id: "list", label: "List" },
            { id: "tree", label: "Tree" },
          ]}
          onChange={setListMode}
        />
      </div>
      <div role="listbox" tabindex={0} aria-label="Changed files" class="scroll-touch min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5 outline-none">
        <Show
          when={!loadingSummary() || (summary()?.files.length ?? 0) > 0}
          fallback={
            <div role="status" class="flex flex-col items-center justify-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground">
              <LeashLoader class="h-8 w-8" />
              <span>Loading changed files…</span>
            </div>
          }
        >
          <Show
            when={files().length > 0}
            fallback={
              <div data-diff-empty="" class="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-muted-foreground">
                <Show when={(summary()?.files.length ?? 0) === 0} fallback={<span>No files match "{query()}".</span>}>
                  <Badge variant="success">Clean</Badge>
                  <span>{emptyMessage()}</span>
                </Show>
              </div>
            }
          >
            <Show
              when={listMode() === "tree"}
              fallback={<For each={files()} keyed={(f) => f.path}>{(file) => <FileRow file={file()} />}</For>}
            >
              <For each={treeRows()} keyed={(r) => (r.kind === "dir" ? `d:${r.path}` : `f:${r.file.path}`)}>
                {(row) => {
                  const first = row();
                  if (first.kind === "file") {
                    const file = () => row() as Extract<TreeRow, { kind: "file" }>;
                    return <FileRow file={file().file} depth={file().depth} name={file().name} />;
                  }
                  const dir = () => row() as Extract<TreeRow, { kind: "dir" }>;
                  return (
                    <button
                      type="button"
                      data-diff-dir={dir().path}
                      aria-expanded={dir().collapsed ? "false" : "true"}
                      onClick={() => toggleDir(dir().path)}
                      style={{ "padding-left": `${0.5 + dir().depth * 0.75}rem` }}
                      class="flex w-full cursor-pointer touch-manipulation items-center gap-1.5 rounded-md px-2 py-1 text-left font-mono text-[11px] text-muted-foreground hover:bg-muted/60 active:bg-muted/60 pointer-coarse:min-h-10 pointer-coarse:text-xs"
                    >
                      <PhosphorIcon
                        name={dir().collapsed ? "caret-right" : "caret-down"}
                        class="h-3 w-3 shrink-0"
                      />
                      <span class="truncate">{dir().name}/</span>
                    </button>
                  );
                }}
              </For>
            </Show>
          </Show>
        </Show>
      </div>
    </div>
  );

  const filePane = (
    <div data-diff-file-pane={openPath() ?? ""} class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
      <Show when={openFile()}>
        {(file) => (
          <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/70 px-3 py-2 text-xs">
            <div class="flex min-w-0 flex-1 items-center gap-2">
              <Show when={!bp.isWide()}>
                <button
                  type="button"
                  data-diff-back=""
                  aria-label="Back to files"
                  onClick={() => setPushed(false)}
                  class="flex h-9 w-9 shrink-0 cursor-pointer touch-manipulation items-center justify-center rounded-lg bg-secondary text-foreground active:bg-accent"
                >
                  <PhosphorIcon name="arrow-left" class="h-4 w-4" />
                </button>
              </Show>
              <StatusBadge status={file().status} />
              <span class="min-w-0 truncate font-mono text-xs font-medium text-foreground" title={file().path}>
                <Show when={file().old_path}>{(old) => <span class="text-muted-foreground">{old()} → </span>}</Show>
                {file().path}
              </span>
              <Show when={file().binary}>
                <Badge variant="warning">binary</Badge>
              </Show>
              <Show when={detail()?.truncated}>
                <Badge variant="warning">truncated</Badge>
              </Show>
              <Show when={!file().binary}>
                <span class="shrink-0 font-mono text-[11px] text-status-running">+{file().additions}</span>
                <span class="shrink-0 font-mono text-[11px] text-status-error">-{file().deletions}</span>
              </Show>
            </div>
            <div class="flex shrink-0 items-center gap-1.5">
              <StageButtons file={file()} size="header" />
              <CopyButton text={file().path} label="Copy Path" copiedLabel="Copied!" onError={report} />
            </div>
          </div>
        )}
      </Show>

      <div class="scroll-touch min-h-0 flex-1 overflow-auto pb-6">
        <Show when={fileComments().fileLevel.length > 0}>
          <div class="border-b border-border bg-accent-gold-soft/35 py-1.5">
            <div class="px-3 pb-1 text-[10px] font-semibold uppercase tracking-wider text-action">File Review Comments</div>
            <For each={fileComments().fileLevel} keyed={(c) => c.item_id}>
              {(comment) => <PrCommentCard comment={comment()} />}
            </For>
          </div>
        </Show>
        <Show when={fileError()}>
          {(err) => (
            <div class="m-3 rounded-md border border-status-error/35 bg-status-error/10 px-3 py-2 text-xs text-status-error">Failed to load diff: {err()}</div>
          )}
        </Show>
        <Show
          when={!loadingFile() || detail()}
          fallback={
            <div role="status" class="flex flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
              <LeashLoader class="h-10 w-10" />
              <span>Loading file diff…</span>
            </div>
          }
        >
          <Show when={detail()}>
            {(d) => (
              <Show
                when={!d().file.binary}
                fallback={
                  <div class="flex flex-col items-center justify-center gap-2 p-10 text-center text-xs text-muted-foreground">
                    <Badge variant="secondary">Binary file</Badge>
                    <span>Binary file — inline text diff preview is unavailable.</span>
                  </div>
                }
              >
                <Show
                  when={d().hunks.length > 0}
                  fallback={
                    <div class="p-8 text-center text-xs text-muted-foreground">
                      No textual hunk changes to display (mode change, rename only, or empty file).
                    </div>
                  }
                >
                  <div class={["font-mono leading-[1.45]", bp.isWide() ? "text-[12px]" : "text-[11.5px]"].join(" ")}>
                    <For each={d().hunks}>
                      {(hunk) => (
                        <div data-diff-hunk={hunk.header} class="border-b border-border/60">
                          <div class="sticky top-0 z-10 overflow-x-auto whitespace-nowrap border-y border-border/60 bg-accent-gold-soft/55 px-3 py-1 text-[11px] text-action backdrop-blur-xs">
                            {hunk.header}
                          </div>
                          <Show
                            when={bp.isWide() && layout() === "split"}
                            fallback={<UnifiedHunk hunk={hunk} comments={fileComments()} compact={!bp.isWide()} />}
                          >
                            <SplitHunk hunk={hunk} comments={fileComments()} />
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
    </div>
  );

  const toolbar = (): JSX.Element => (
    <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/60 px-3 py-2 text-xs">
      <div class="flex min-w-0 flex-wrap items-center gap-2">
        <Show when={props.title}>{(t) => <span class="truncate font-semibold text-foreground">{t()}</span>}</Show>
        <Show when={bp.isWide() ? summary()?.branch : null}>
          {(branch) => (
            <Badge variant="info" class="font-mono">
              <PhosphorIcon name="git-branch" class="h-3 w-3" /> {branch()}
              <Show when={summary()?.base_ref}>{(base) => <span class="opacity-75">vs {base()}</span>}</Show>
            </Badge>
          )}
        </Show>
        <Segmented
          label="Diff scope"
          attr="data-diff-scope"
          value={scope()}
          options={DIFF_SCOPES.map((s) => ({ id: s.id, label: bp.isWide() ? s.label : s.short }))}
          onChange={setScope}
        />
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <Show when={summary()}>
          {(sum) => (
            <div data-diff-totals="" class="flex items-center gap-1.5 font-mono text-[11px]">
              <Show when={bp.isWide()}>
                <Badge variant="secondary">
                  {sum().files.length} {sum().files.length === 1 ? "file" : "files"}
                </Badge>
              </Show>
              <span class="text-status-running">+{sum().total_additions}</span>
              <span class="text-status-error">-{sum().total_deletions}</span>
            </div>
          )}
        </Show>
        <Show when={bp.isWide()}>
          <Segmented
            label="Diff layout"
            attr="data-diff-layout"
            value={layout()}
            options={[
              { id: "unified", label: "Unified" },
              { id: "split", label: "Split" },
            ]}
            onChange={setLayout}
          />
        </Show>
        <UiButton size="sm" variant="outline" disabled={loadingSummary()} onClick={refresh} title="Reload the diff">
          <Show
            when={loadingSummary()}
            fallback={bp.isWide() ? "Refresh" : <PhosphorIcon name="arrows-clockwise" class="h-3.5 w-3.5" />}
          >
            <LeashLoader class="h-4 w-4" />
            <span class={bp.isWide() ? "" : "sr-only"}>Loading…</span>
          </Show>
        </UiButton>
        <Show when={props.onClose}>
          <UiButton size="sm" variant="ghost" onClick={() => props.onClose?.()}>
            Close
          </UiButton>
        </Show>
      </div>
    </div>
  );

  return (
    <div ref={rootEl} data-diff-view="" class="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background text-foreground">
      {toolbar()}
      <Show when={error()}>
        {(err) => (
          <div data-diff-error="" class="flex shrink-0 items-center justify-between gap-2 border-b border-status-error/35 bg-status-error/10 px-3 py-1.5 text-xs text-status-error">
            <span class="min-w-0 break-words">{err()}</span>
            <button type="button" class="cursor-pointer underline opacity-85 hover:opacity-100" onClick={() => setError(null)}>
              dismiss
            </button>
          </div>
        )}
      </Show>
      <div class="min-h-0 flex-1">
        <SplitView
          list={fileList}
          detail={filePane}
          hasDetail={bp.isWide() ? Boolean(openFile()) : pushed() && Boolean(selectedPath())}
          onBack={() => setPushed(false)}
          listWidth="w-[264px]"
          empty={
            <div class="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-xs text-muted-foreground">
              {loadingSummary() ? (
                <>
                  <LeashLoader class="h-10 w-10" />
                  <span>Loading git diff…</span>
                </>
              ) : (summary()?.files.length ?? 0) === 0 ? (
                emptyMessage()
              ) : (
                "Select a file"
              )}
            </div>
          }
        />
      </div>
    </div>
  );
}

