import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/solid";
import { api } from "../lib/api";
import {
  agentDisplayName,
  formatRelativeTime,
  formatTimestamp,
  formatUsd,
  repoGroupFromPrId,
  sessionStatusVariant,
} from "../lib/format";
import type {
  AgentKind,
  HumanCommentRow,
  MyPr,
  PrEventRow,
  PrListEntry,
  WatchPrResult,
} from "../lib/types";
import { Badge, INPUT_CLS, TEXTAREA_CLS, UiButton } from "../components/ui/primitives";

const AGENTS: AgentKind[] = ["agy", "opencode", "codex", "claude"];

function CommentDraftCard(props: {
  prId: string;
  comment: HumanCommentRow;
  onUpdated: () => void;
  onError: (msg: string) => void;
}) {
  const [summary, setSummary] = createSignal(() => props.comment.draft_summary ?? "");
  const [change, setChange] = createSignal(() => props.comment.draft_change ?? "");
  const [reply, setReply] = createSignal(() => props.comment.draft_reply ?? "");
  const [saving, setSaving] = createSignal(false);
  const [resolving, setResolving] = createSignal(false);
  const [savedNotice, setSavedNotice] = createSignal(false);
  const [copiedNotice, setCopiedNotice] = createSignal(false);

  const isResolved = createMemo(
    () => props.comment.gh_resolved || props.comment.resolved_at !== null,
  );

  async function handleSaveDraft() {
    setSaving(true);
    try {
      await api.savePrDraft({
        pr: props.prId,
        item: props.comment.item_id,
        summary: summary().trim() || null,
        change: change().trim() || null,
        reply: reply().trim() || null,
        by: "user",
      });
      setSavedNotice(true);
      window.setTimeout(() => setSavedNotice(false), 1800);
      props.onUpdated();
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleResolve() {
    setResolving(true);
    try {
      await api.resolvePrComment(props.prId, {
        item: props.comment.item_id,
        resolved: !isResolved(),
      });
      props.onUpdated();
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setResolving(false);
    }
  }

  async function handleCopyReply() {
    const text = reply().trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedNotice(true);
      window.setTimeout(() => setCopiedNotice(false), 1500);
    } catch {
      props.onError("Clipboard copy failed");
    }
  }

  return (
    <div
      class={[
        "rounded-lg border p-3 text-xs space-y-2.5",
        isResolved() ? "border-border/60 bg-card/40 opacity-75" : "border-border bg-card",
      ]}
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-1.5 min-w-0">
          <span class="font-semibold text-foreground">{props.comment.author ?? "reviewer"}</span>
          <Badge variant="secondary">{props.comment.kind}</Badge>
          <Show when={props.comment.path}>
            {(p) => (
              <span class="truncate font-mono text-[11px] text-sky-300">
                {p()}
                <Show when={props.comment.line !== null}>:{props.comment.line}</Show>
              </span>
            )}
          </Show>
          <Badge variant={isResolved() ? "success" : "warning"}>
            {isResolved() ? "resolved" : "open"}
          </Badge>
        </div>
        <div class="flex items-center gap-2">
          <Show when={props.comment.url}>
            {(u) => (
              <a
                href={u()}
                target="_blank"
                rel="noreferrer"
                class="text-[11px] text-sky-400 hover:underline"
              >
                GitHub ↗
              </a>
            )}
          </Show>
          <UiButton
            size="sm"
            variant={isResolved() ? "outline" : "secondary"}
            disabled={resolving()}
            onClick={handleToggleResolve}
          >
            {isResolved() ? "Reopen" : "Mark Resolved"}
          </UiButton>
        </div>
      </div>

      {/* Original reviewer comment */}
      <div class="rounded-md border border-border/70 bg-background/70 px-3 py-2 text-xs whitespace-pre-wrap text-foreground/90">
        {props.comment.body}
      </div>

      {/* Draft editor */}
      <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div>
          <label class="mb-1 block text-[11px] font-medium text-muted-foreground">
            Draft Summary
          </label>
          <input
            type="text"
            value={summary()}
            onInput={(e) => setSummary(e.currentTarget.value)}
            placeholder="What the reviewer asked…"
            class={INPUT_CLS}
          />
        </div>
        <div>
          <label class="mb-1 block text-[11px] font-medium text-muted-foreground">
            Change Made
          </label>
          <input
            type="text"
            value={change()}
            onInput={(e) => setChange(e.currentTarget.value)}
            placeholder="Commit / fix or why no change…"
            class={INPUT_CLS}
          />
        </div>
        <div class="sm:col-span-2">
          <label class="mb-1 block text-[11px] font-medium text-muted-foreground">
            Draft Reply
          </label>
          <textarea
            rows={2}
            value={reply()}
            onInput={(e) => setReply(e.currentTarget.value)}
            placeholder="Draft reply to post on GitHub…"
            class={TEXTAREA_CLS}
          />
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="text-[10px] text-muted-foreground font-mono">
          {props.comment.item_id}
          <Show when={props.comment.draft_at}>
            {" "}
            · draft saved {formatRelativeTime(props.comment.draft_at)}
            <Show when={props.comment.draft_by}> by {props.comment.draft_by}</Show>
          </Show>
        </span>
        <div class="flex items-center gap-1.5">
          <UiButton
            size="sm"
            variant="outline"
            disabled={!reply().trim()}
            onClick={handleCopyReply}
          >
            {copiedNotice() ? "Copied!" : "Copy Reply"}
          </UiButton>
          <UiButton size="sm" variant="default" disabled={saving()} onClick={handleSaveDraft}>
            {saving() ? "Saving…" : savedNotice() ? "Saved ✓" : "Save Draft"}
          </UiButton>
        </div>
      </div>
    </div>
  );
}

export function PrsView(props: {
  prs: PrListEntry[];
  selectedPrId: string | null;
  onSelectPr: (id: string | null) => void;
  onRefreshData: () => Promise<void>;
  onJumpToSession: (sessionId: string) => void;
  onError: (msg: string) => void;
}) {
  const [refreshing, setRefreshing] = createSignal(false);
  const [refreshBanner, setRefreshBanner] = createSignal<{
    kind: "info" | "warning" | "error";
    text: string;
  } | null>(null);

  // Detail state
  const [comments, setComments] = createSignal<HumanCommentRow[]>([]);
  const [history, setHistory] = createSignal<PrEventRow[]>([]);
  const [loadingDetail, setLoadingDetail] = createSignal(false);
  const [detailTab, setDetailTab] = createSignal<"comments" | "history">("comments");
  const [showResolvedComments, setShowResolvedComments] = createSignal(true);
  const [checkingSingle, setCheckingSingle] = createSignal(false);

  // Watch PR picker dialog state
  const [watchOpen, setWatchOpen] = createSignal(false);
  const [myPrs, setMyPrs] = createSignal<MyPr[]>([]);
  const [loadingMyPrs, setLoadingMyPrs] = createSignal(false);
  const [myPrsError, setMyPrsError] = createSignal<string | null>(null);
  const [myPrFilter, setMyPrFilter] = createSignal("");
  const [selectedUrls, setSelectedUrls] = createSignal<string[]>([]);
  const [manualPrInput, setManualPrInput] = createSignal("");
  const [watchAgent, setWatchAgent] = createSignal<AgentKind>("agy");
  const [watchCwd, setWatchCwd] = createSignal("/home/user/repos");
  const [watchIncludeExisting, setWatchIncludeExisting] = createSignal(true);
  const [watchStartNow, setWatchStartNow] = createSignal(true);
  const [watching, setWatching] = createSignal(false);
  const [watchResults, setWatchResults] = createSignal<WatchPrResult[]>([]);

  const selectedPr = createMemo(
    () => props.prs.find((p) => p.id === props.selectedPrId) ?? null,
  );

  const totalSpend = createMemo(() =>
    props.prs.reduce((acc, p) => acc + (p.eval_cost_usd || 0), 0),
  );

  const groupedPrs = createMemo(() => {
    const map = new Map<string, PrListEntry[]>();
    for (const pr of props.prs) {
      const { repo } = repoGroupFromPrId(pr.id);
      const list = map.get(repo) ?? [];
      list.push(pr);
      map.set(repo, list);
    }
    return Array.from(map.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([repo, items]) => ({ repo, items }));
  });

  const visibleComments = createMemo(() =>
    showResolvedComments()
      ? comments()
      : comments().filter((c) => !c.gh_resolved && c.resolved_at === null),
  );

  const filteredMyPrs = createMemo(() => {
    const q = myPrFilter().trim().toLowerCase();
    if (!q) return myPrs();
    return myPrs().filter(
      (p) =>
        p.title.toLowerCase().includes(q) ||
        p.repo.toLowerCase().includes(q) ||
        p.owner.toLowerCase().includes(q) ||
        `#${p.number}`.includes(q) ||
        p.id.toLowerCase().includes(q),
    );
  });

  async function loadPrDetail(prId: string) {
    setLoadingDetail(true);
    try {
      const [c, h] = await Promise.all([api.prComments(prId), api.prHistory(prId)]);
      setComments(c);
      setHistory(h);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDetail(false);
    }
  }

  // Reload detail when selectedPrId or prs array updates
  createEffect(
    () => ({ id: props.selectedPrId, count: props.prs.length }),
    (next) => {
      if (!next.id) {
        setComments([]);
        setHistory([]);
        return;
      }
      void loadPrDetail(next.id);
    },
  );

  // Auto-fetch my PRs whenever Watch dialog opens
  createEffect(
    () => watchOpen(),
    (isOpen) => {
      if (!isOpen) return;
      setWatchResults([]);
      void fetchMyPrs();
    },
  );

  async function fetchMyPrs() {
    setLoadingMyPrs(true);
    setMyPrsError(null);
    try {
      const list = await api.listMyPrs();
      setMyPrs(list);
    } catch (err) {
      setMyPrsError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMyPrs(false);
    }
  }

  async function handleRefreshAll() {
    setRefreshing(true);
    setRefreshBanner(null);
    try {
      const res = await api.refreshPrs();
      if (!res.accepted) {
        const waitText =
          res.retry_after_sec != null ? ` Retry in ${res.retry_after_sec}s.` : "";
        setRefreshBanner({
          kind: "warning",
          text: `${res.error ?? "Refresh on cooldown."}${waitText}`,
        });
      } else {
        setRefreshBanner({
          kind: "info",
          text: `Refreshed ${res.checked.length} PR(s) and ${res.tickets.length} ticket(s).`,
        });
        await props.onRefreshData();
        const cur = props.selectedPrId;
        if (cur) void loadPrDetail(cur);
      }
    } catch (err) {
      setRefreshBanner({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setRefreshing(false);
    }
  }

  async function handleCheckSingle(prId: string) {
    setCheckingSingle(true);
    try {
      await api.checkPrs(prId);
      await props.onRefreshData();
      await loadPrDetail(prId);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingSingle(false);
    }
  }

  async function handleUnwatch(prId: string) {
    try {
      await api.unwatchPr(prId);
      if (props.selectedPrId === prId) props.onSelectPr(null);
      await props.onRefreshData();
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    }
  }

  function togglePickUrl(url: string) {
    setSelectedUrls((prev) =>
      prev.includes(url) ? prev.filter((u) => u !== url) : [...prev, url],
    );
  }

  async function handleWatchSubmit() {
    const manual = manualPrInput()
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const allRefs = Array.from(new Set([...selectedUrls(), ...manual]));
    if (allRefs.length === 0) {
      props.onError("Select at least one PR or enter a PR URL/ref");
      return;
    }
    setWatching(true);
    try {
      const results = await api.watchPrs({
        prs: allRefs,
        agent: watchAgent(),
        cwd: watchCwd().trim() || "/home/user/repos",
        include_existing: watchIncludeExisting(),
        start_now: watchStartNow(),
      });
      setWatchResults(results);
      await props.onRefreshData();
      const firstOk = results.find((r) => r.ok && r.pr_id);
      if (firstOk?.pr_id) {
        props.onSelectPr(firstOk.pr_id);
      }
      if (results.every((r) => r.ok)) {
        setSelectedUrls([]);
        setManualPrInput("");
        setWatchOpen(false);
      }
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setWatching(false);
    }
  }

  return (
    <div class="flex h-full min-h-0 flex-col overflow-hidden">
      {/* Top Toolbar */}
      <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/40 px-4 py-2">
        <div class="flex items-center gap-2.5">
          <h2 class="text-sm font-semibold">Watched Pull Requests</h2>
          <Badge variant="secondary">{props.prs.length}</Badge>
          <Badge variant="info">Eval spend: {formatUsd(totalSpend())}</Badge>
        </div>
        <div class="flex items-center gap-2">
          <UiButton
            variant="outline"
            size="sm"
            disabled={refreshing()}
            onClick={handleRefreshAll}
          >
            {refreshing() ? "Refreshing…" : "Refresh Now"}
          </UiButton>
          <UiButton variant="default" size="sm" onClick={() => setWatchOpen(true)}>
            + Watch PR
          </UiButton>
        </div>
      </div>

      {/* Cooldown / Refresh Banner */}
      <Show when={refreshBanner()}>
        {(banner) => (
          <div
            class={[
              "flex shrink-0 items-center justify-between border-b px-4 py-1.5 text-xs",
              banner().kind === "warning"
                ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                : banner().kind === "error"
                  ? "border-red-500/30 bg-red-500/10 text-red-300"
                  : "border-sky-500/30 bg-sky-500/10 text-sky-300",
            ]}
          >
            <span>{banner().text}</span>
            <button
              type="button"
              onClick={() => setRefreshBanner(null)}
              class="underline opacity-80 hover:opacity-100 cursor-pointer"
            >
              dismiss
            </button>
          </div>
        )}
      </Show>

      {/* Master-Detail Split */}
      <div class="flex min-h-0 flex-1 overflow-hidden">
        {/* Left List grouped by repo */}
        <aside class="flex w-80 shrink-0 flex-col border-r border-border bg-card/30 overflow-y-auto p-2.5 space-y-3">
          <Show
            when={props.prs.length > 0}
            fallback={
              <div class="rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground space-y-2">
                <div>No pull requests are currently watched.</div>
                <UiButton size="sm" onClick={() => setWatchOpen(true)}>
                  + Watch your open PRs
                </UiButton>
              </div>
            }
          >
            <For each={groupedPrs()} keyed={(g) => g.repo}>
              {(group) => (
                <div class="space-y-1.5">
                  <div class="flex items-center justify-between px-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    <span class="truncate font-mono">{group().repo}</span>
                    <span>{group().items.length}</span>
                  </div>
                  <For each={group().items} keyed={(p) => p.id}>
                    {(pr) => (
                      <div
                        onClick={() => props.onSelectPr(pr().id)}
                        class={[
                          "group cursor-pointer rounded-md border p-2.5 text-xs space-y-1.5 transition-colors",
                          props.selectedPrId === pr().id
                            ? "border-ring bg-accent text-foreground"
                            : "border-border/70 bg-card hover:bg-muted/70",
                        ]}
                      >
                        <div class="flex items-start justify-between gap-2">
                          <div class="min-w-0">
                            <span class="font-mono font-semibold text-sky-300 mr-1.5">
                              {repoGroupFromPrId(pr().id).number}
                            </span>
                            <span class="font-medium break-words">
                              {pr().title ?? pr().id}
                            </span>
                          </div>
                        </div>

                        <div class="flex flex-wrap items-center gap-1">
                          <Badge variant={sessionStatusVariant(pr().last_status)}>
                            {pr().last_status}
                          </Badge>
                          <Show
                            when={
                              pr().mergeable === "CONFLICTING" || pr().last_status === "conflict"
                            }
                          >
                            <Badge variant="destructive">Merge Conflict</Badge>
                          </Show>
                          <Show when={pr().human_open > 0}>
                            <Badge variant="warning">{pr().human_open} human</Badge>
                          </Show>
                          <Show when={pr().session_paused}>
                            <Badge variant="secondary">paused</Badge>
                          </Show>
                        </div>

                        <div class="flex items-center justify-between text-[10px] text-muted-foreground">
                          <span class="font-mono">
                            {pr().agent} · {formatUsd(pr().eval_cost_usd)} ({pr().eval_count})
                          </span>
                          <span>{formatRelativeTime(pr().last_checked_at)}</span>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              )}
            </For>
          </Show>
        </aside>

        {/* Right Detail Panel */}
        <div class="flex min-w-0 flex-1 flex-col overflow-hidden">
          <Show
            when={selectedPr()}
            fallback={
              <div class="flex flex-1 flex-col items-center justify-center p-6 text-center text-xs text-muted-foreground">
                Select a watched PR on the left to inspect human comments, draft replies, and event
                history.
              </div>
            }
          >
            {(pr) => (
              <>
                <div class="shrink-0 border-b border-border bg-card/40 px-4 py-3 space-y-2">
                  <div class="flex flex-wrap items-start justify-between gap-2">
                    <div class="min-w-0 space-y-1">
                      <div class="flex flex-wrap items-center gap-2">
                        <a
                          href={pr().url}
                          target="_blank"
                          rel="noreferrer"
                          class="text-sm font-semibold text-foreground hover:text-sky-300 hover:underline"
                        >
                          {pr().title ?? pr().id} ↗
                        </a>
                        <Badge variant={sessionStatusVariant(pr().last_status)}>
                          {pr().last_status}
                        </Badge>
                        <Show
                          when={pr().mergeable === "CONFLICTING" || pr().last_status === "conflict"}
                        >
                          <Badge variant="destructive">Merge Conflict</Badge>
                        </Show>
                        <Show when={pr().human_open > 0}>
                          <Badge variant="warning">{pr().human_open} open human comments</Badge>
                        </Show>
                      </div>
                      <div class="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground font-mono">
                        <span>{pr().id}</span>
                        <Show when={pr().base_ref}>
                          {(b) => <span>base: {b()}</span>}
                        </Show>
                        <span>
                          eval: {formatUsd(pr().eval_cost_usd)} ({pr().eval_count} runs)
                        </span>
                        <span>checked {formatRelativeTime(pr().last_checked_at)}</span>
                      </div>
                      <Show when={pr().last_reason}>
                        {(r) => (
                          <div class="text-xs text-muted-foreground">Reason: {r()}</div>
                        )}
                      </Show>
                    </div>

                    <div class="flex flex-wrap items-center gap-1.5">
                      <UiButton
                        size="sm"
                        variant="outline"
                        onClick={() => props.onJumpToSession(pr().session_id)}
                      >
                        Jump to Session
                      </UiButton>
                      <UiButton
                        size="sm"
                        variant="secondary"
                        disabled={checkingSingle()}
                        onClick={() => handleCheckSingle(pr().id)}
                      >
                        {checkingSingle() ? "Checking…" : "Check Now"}
                      </UiButton>
                      <UiButton
                        size="sm"
                        variant="destructive"
                        onClick={() => handleUnwatch(pr().id)}
                      >
                        Unwatch
                      </UiButton>
                    </div>
                  </div>

                  {/* Detail sub-tabs */}
                  <div class="flex items-center justify-between pt-1">
                    <div class="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setDetailTab("comments")}
                        class={[
                          "rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors",
                          detailTab() === "comments"
                            ? "bg-accent text-foreground"
                            : "text-muted-foreground hover:bg-muted hover:text-foreground",
                        ]}
                      >
                        Human Comments & Drafts ({comments().length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setDetailTab("history")}
                        class={[
                          "rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors",
                          detailTab() === "history"
                            ? "bg-accent text-foreground"
                            : "text-muted-foreground hover:bg-muted hover:text-foreground",
                        ]}
                      >
                        Event History ({history().length})
                      </button>
                    </div>
                    <Show when={detailTab() === "comments"}>
                      <label class="flex items-center gap-1.5 text-[11px] text-muted-foreground cursor-pointer">
                        <input
                          type="checkbox"
                          checked={showResolvedComments()}
                          onChange={(e) => setShowResolvedComments(e.currentTarget.checked)}
                        />
                        Show resolved
                      </label>
                    </Show>
                  </div>
                </div>

                {/* Detail Body */}
                <div class="flex-1 overflow-y-auto p-4 space-y-3">
                  <Show when={loadingDetail()}>
                    <div class="text-xs text-muted-foreground">Loading PR details…</div>
                  </Show>

                  <Show when={detailTab() === "comments"}>
                    <For
                      each={visibleComments()}
                      keyed={(c) => `${c.pr_id}:${c.item_id}`}
                      fallback={
                        <div class="rounded-md border border-dashed border-border p-4 text-xs text-muted-foreground">
                          No human review comments recorded for this PR.
                        </div>
                      }
                    >
                      {(comment) => (
                        <CommentDraftCard
                          prId={pr().id}
                          comment={comment()}
                          onUpdated={() => {
                            void loadPrDetail(pr().id);
                            void props.onRefreshData();
                          }}
                          onError={props.onError}
                        />
                      )}
                    </For>
                  </Show>

                  <Show when={detailTab() === "history"}>
                    <For
                      each={history()}
                      keyed={(ev) => ev.id}
                      fallback={
                        <div class="rounded-md border border-dashed border-border p-4 text-xs text-muted-foreground">
                          No events logged for this PR yet.
                        </div>
                      }
                    >
                      {(ev) => (
                        <div class="rounded-md border border-border bg-card px-3 py-2 text-xs">
                          <div class="flex items-center justify-between gap-2">
                            <Badge variant={sessionStatusVariant(ev().kind)}>{ev().kind}</Badge>
                            <span class="font-mono text-[11px] text-muted-foreground">
                              {formatTimestamp(ev().ts)}
                            </span>
                          </div>
                          <Show when={ev().detail != null}>
                            <pre class="mt-1.5 max-h-40 overflow-auto rounded bg-background/70 p-2 font-mono text-[11px] text-muted-foreground">
                              {JSON.stringify(ev().detail, null, 2)}
                            </pre>
                          </Show>
                        </div>
                      )}
                    </For>
                  </Show>
                </div>
              </>
            )}
          </Show>
        </div>
      </div>

      {/* Watch PR Picker Dialog */}
      <Dialog open={watchOpen()} onOpenChange={(o) => setWatchOpen(o)}>
        <DialogBackdrop class="fixed inset-0 z-40 bg-black/70 backdrop-blur-xs" />
        <DialogContent class="fixed left-1/2 top-1/2 z-50 flex max-h-[85vh] w-full max-w-2xl -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg border border-border bg-card p-5 shadow-xl">
          <DialogTitle class="text-sm font-semibold">Watch Pull Requests</DialogTitle>
          <DialogDescription class="mt-1 text-xs text-muted-foreground">
            Pick from your open GitHub pull requests or paste PR URLs to monitor with Sentinel.
          </DialogDescription>

          <div class="mt-4 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto text-xs pr-1">
            {/* Search + Reload My PRs */}
            <div class="flex items-center gap-2">
              <input
                type="text"
                value={myPrFilter()}
                onInput={(e) => setMyPrFilter(e.currentTarget.value)}
                placeholder="Instant search by repo, #number, or title…"
                class={INPUT_CLS}
              />
              <UiButton
                size="sm"
                variant="outline"
                disabled={loadingMyPrs()}
                onClick={fetchMyPrs}
              >
                {loadingMyPrs() ? "Loading…" : "Reload"}
              </UiButton>
            </div>

            <Show when={myPrsError()}>
              {(err) => (
                <div class="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-red-300">
                  Failed to load open PRs: {err()}
                </div>
              )}
            </Show>

            {/* Open PRs List */}
            <div class="max-h-56 overflow-y-auto rounded-md border border-border bg-background/60 divide-y divide-border/60">
              <Show
                when={!loadingMyPrs()}
                fallback={
                  <div class="p-3 text-muted-foreground">Fetching your open pull requests…</div>
                }
              >
                <For
                  each={filteredMyPrs()}
                  keyed={(p) => p.id}
                  fallback={
                    <div class="p-3 text-muted-foreground">No matching open PRs found.</div>
                  }
                >
                  {(item) => (
                    <label
                      class={[
                        "flex items-center gap-2.5 px-3 py-2 cursor-pointer hover:bg-muted/60",
                        { "opacity-50": item().watched },
                      ]}
                    >
                      <input
                        type="checkbox"
                        disabled={item().watched}
                        checked={item().watched || selectedUrls().includes(item().url)}
                        onChange={() => togglePickUrl(item().url)}
                      />
                      <div class="min-w-0 flex-1">
                        <div class="flex items-center gap-1.5">
                          <span class="font-mono text-[11px] text-sky-300">
                            {item().owner}/{item().repo}#{item().number}
                          </span>
                          <Show when={item().is_draft}>
                            <Badge variant="secondary">draft</Badge>
                          </Show>
                          <Show when={item().watched}>
                            <Badge variant="success">watched</Badge>
                          </Show>
                        </div>
                        <div class="truncate text-foreground">{item().title}</div>
                      </div>
                    </label>
                  )}
                </For>
              </Show>
            </div>

            {/* Manual PR refs */}
            <div>
              <label class="mb-1 block font-medium text-muted-foreground">
                Or paste PR URLs / refs (comma or newline separated)
              </label>
              <input
                type="text"
                value={manualPrInput()}
                onInput={(e) => setManualPrInput(e.currentTarget.value)}
                placeholder="https://github.com/owner/repo/pull/123"
                class={`${INPUT_CLS} font-mono`}
              />
            </div>

            {/* Agent & Workspace options */}
            <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div>
                <label class="mb-1 block font-medium text-muted-foreground">Agent</label>
                <select
                  value={watchAgent()}
                  onChange={(e) => setWatchAgent(e.currentTarget.value as AgentKind)}
                  class={INPUT_CLS}
                >
                  <For each={AGENTS}>
                    {(a) => <option value={a}>{agentDisplayName(a)}</option>}
                  </For>
                </select>
              </div>
              <div>
                <label class="mb-1 block font-medium text-muted-foreground">
                  Working Directory (cwd)
                </label>
                <input
                  type="text"
                  value={watchCwd()}
                  onInput={(e) => setWatchCwd(e.currentTarget.value)}
                  class={`${INPUT_CLS} font-mono`}
                />
              </div>
            </div>

            <div class="flex flex-wrap items-center gap-4">
              <label class="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={watchIncludeExisting()}
                  onChange={(e) => setWatchIncludeExisting(e.currentTarget.checked)}
                />
                Include existing comments/checks
              </label>
              <label class="flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={watchStartNow()}
                  onChange={(e) => setWatchStartNow(e.currentTarget.checked)}
                />
                Start agent session immediately
              </label>
            </div>

            <Show when={watchResults().length > 0}>
              <div class="space-y-1 rounded-md border border-border bg-background/70 p-2.5">
                <For each={watchResults()}>
                  {(res) => (
                    <div class="flex items-center justify-between gap-2">
                      <span class="truncate font-mono">{res.pr_id ?? res.input}</span>
                      <Badge variant={res.ok ? "success" : "destructive"}>
                        {res.ok ? "watched" : (res.error ?? "failed")}
                      </Badge>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>

          <div class="mt-4 flex items-center justify-between border-t border-border pt-3">
            <span class="text-[11px] text-muted-foreground">
              {selectedUrls().length} selected from picker
            </span>
            <div class="flex gap-2">
              <DialogClose class="inline-flex h-8 items-center rounded-md border border-border px-3 text-xs font-medium hover:bg-accent cursor-pointer">
                Close
              </DialogClose>
              <UiButton disabled={watching()} onClick={handleWatchSubmit}>
                {watching() ? "Watching…" : "Watch Selected"}
              </UiButton>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
