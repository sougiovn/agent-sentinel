import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { usePlatform } from "@sentinel/ui-kit/platform";
import { api } from "../lib/api";
import {
  formatRelativeTime,
  repoGroupFromPrId,
  sessionStatusVariant,
} from "@sentinel/ui-kit/lib";
import type { HumanCommentRow, PrListEntry } from "@sentinel/ui-kit/daemon";
import { Badge, TEXTAREA_CLS, UiButton } from "../components/ui/primitives";
import { SwipeBackView } from "../components/ui/SwipeBackView";

function PrCommentCard(props: {
  prId: string;
  comment: HumanCommentRow;
  onUpdated: () => void;
  onError: (msg: string) => void;
}) {
  const [editing, setEditing] = createSignal(false);
  const [replyText, setReplyText] = createSignal(props.comment.draft_reply ?? "");
  const [summaryText, setSummaryText] = createSignal(props.comment.draft_summary ?? "");
  const [busy, setBusy] = createSignal(false);

  const isResolved = () => Boolean(props.comment.gh_resolved || props.comment.resolved_at);

  async function handleToggleResolve() {
    setBusy(true);
    try {
      await api.resolvePrComment(props.prId, {
        item: props.comment.item_id,
        resolved: !isResolved(),
      });
      props.onUpdated();
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveDraft() {
    setBusy(true);
    try {
      await api.savePrDraft({
        pr: props.prId,
        item: props.comment.item_id,
        summary: summaryText().trim() || null,
        reply: replyText().trim() || null,
      });
      setEditing(false);
      props.onUpdated();
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="rounded-xl border border-border bg-card p-3.5 space-y-2.5">
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0">
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="text-xs font-semibold text-foreground">
              @{props.comment.author ?? "reviewer"}
            </span>
            <Badge variant={isResolved() ? "success" : "warning"}>
              {isResolved() ? "resolved" : "open"}
            </Badge>
            <Show when={props.comment.path}>
              {(path) => (
                <span class="truncate font-mono text-[11px] text-muted-foreground">
                  {path()}
                  {props.comment.line !== null ? `:${props.comment.line}` : ""}
                </span>
              )}
            </Show>
          </div>
        </div>
        <span class="text-[10px] text-muted-foreground shrink-0">
          {formatRelativeTime(props.comment.first_seen_at)}
        </span>
      </div>

      <p class="whitespace-pre-wrap text-xs leading-relaxed text-zinc-200 break-words">
        {props.comment.body}
      </p>

      {/* Existing Draft Preview */}
      <Show when={!editing() && (props.comment.draft_reply || props.comment.draft_summary)}>
        <div class="rounded-lg border border-sky-500/30 bg-sky-500/10 p-2.5 text-xs space-y-1">
          <div class="text-[10px] font-semibold uppercase tracking-wide text-sky-300">
            Draft {props.comment.draft_by ? `by ${props.comment.draft_by}` : ""}
          </div>
          <Show when={props.comment.draft_summary}>
            {(sum) => <div class="text-zinc-200">{sum()}</div>}
          </Show>
          <Show when={props.comment.draft_reply}>
            {(rep) => (
              <div class="rounded bg-background/60 p-2 font-mono text-[11px] text-zinc-100 whitespace-pre-wrap">
                {rep()}
              </div>
            )}
          </Show>
        </div>
      </Show>

      {/* Draft Editor */}
      <Show when={editing()}>
        <div class="space-y-2 rounded-lg border border-border bg-background p-2.5">
          <textarea
            rows={2}
            value={summaryText()}
            onInput={(e) => setSummaryText(e.currentTarget.value)}
            placeholder="Draft summary / planned change…"
            class={TEXTAREA_CLS}
          />
          <textarea
            rows={3}
            value={replyText()}
            onInput={(e) => setReplyText(e.currentTarget.value)}
            placeholder="Draft reply to reviewer…"
            class={TEXTAREA_CLS}
          />
          <div class="flex justify-end gap-2">
            <UiButton variant="secondary" size="sm" onClick={() => setEditing(false)}>
              Cancel
            </UiButton>
            <UiButton size="sm" disabled={busy()} onClick={handleSaveDraft}>
              {busy() ? "Saving…" : "Save Draft"}
            </UiButton>
          </div>
        </div>
      </Show>

      <div class="flex items-center gap-2 pt-0.5">
        <UiButton
          variant="secondary"
          size="sm"
          class="flex-1"
          disabled={busy()}
          onClick={handleToggleResolve}
        >
          {isResolved() ? "Reopen" : "Mark Resolved"}
        </UiButton>
        <UiButton
          variant="outline"
          size="sm"
          class="flex-1"
          onClick={() => {
            setReplyText(props.comment.draft_reply ?? "");
            setSummaryText(props.comment.draft_summary ?? "");
            setEditing((v) => !v);
          }}
        >
          {editing() ? "Close Draft" : "Edit Draft"}
        </UiButton>
      </div>
    </div>
  );
}

export function PrsTab(props: {
  prs: PrListEntry[];
  selectedPrId: string | null;
  onSelectPr: (prId: string | null) => void;
  onOpenSession: (sessionId: string) => void;
  onPrsUpdated: () => void;
  onError: (msg: string) => void;
}) {
  const platform = usePlatform();
  const [comments, setComments] = createSignal<HumanCommentRow[]>([]);
  const [loadingComments, setLoadingComments] = createSignal(false);
  const [refreshing, setRefreshing] = createSignal(false);
  const [commentsTick, setCommentsTick] = createSignal(0);

  const selectedPr = createMemo(
    () => props.prs.find((p) => p.id === props.selectedPrId) ?? null,
  );

  createEffect(
    () => ({ id: props.selectedPrId, tick: commentsTick() }),
    ({ id }) => {
      if (!id) {
        setComments([]);
        return;
      }
      let cancelled = false;
      setLoadingComments(true);
      void api
        .prComments(id)
        .then((rows) => {
          if (!cancelled) setComments(rows);
        })
        .catch((err) => {
          if (!cancelled) props.onError(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (!cancelled) setLoadingComments(false);
        });
      return () => {
        cancelled = true;
      };
    },
  );

  async function handleRefreshAll() {
    setRefreshing(true);
    try {
      await api.refreshPrs();
      props.onPrsUpdated();
      if (props.selectedPrId) setCommentsTick((t) => t + 1);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <div class="relative flex h-full min-h-0 flex-col overflow-hidden">
      <div
        aria-hidden={selectedPr() !== null ? "true" : undefined}
        class={[
          "flex h-full min-h-0 flex-col",
          selectedPr() !== null ? "pointer-events-none select-none" : "",
        ].join(" ")}
      >
        <header class="safe-top-header border-b border-border bg-card px-3.5 pb-3 shrink-0">
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <h1 class="text-lg font-bold tracking-tight text-foreground">PRs</h1>
              <Badge variant="secondary">{props.prs.length}</Badge>
              </div>
              <UiButton
                variant="secondary"
                size="sm"
                disabled={refreshing()}
                onClick={handleRefreshAll}
              >
                {refreshing() ? "Checking…" : "↻ Refresh"}
              </UiButton>
            </div>
          </header>

          <div class="flex-1 min-h-0 overflow-y-auto scroll-touch px-3.5 py-3 space-y-2.5">
            <Show
              when={props.prs.length > 0}
              fallback={
                <div class="flex flex-col items-center justify-center gap-2 py-16 text-center">
                  <div class="text-sm font-semibold text-foreground">No watched PRs</div>
                  <div class="max-w-xs text-xs text-muted-foreground">
                    Pull requests tracked by Sentinel will appear here with human review comments
                    and linked agent sessions.
                  </div>
                </div>
              }
            >
              <For each={props.prs} keyed={(p) => p.id}>
                {(pr) => {
                  const parts = () => repoGroupFromPrId(pr().id);
                  return (
                    <button
                      type="button"
                      onClick={() => props.onSelectPr(pr().id)}
                      class="w-full rounded-xl border border-border/80 bg-card p-3.5 text-left active:bg-accent"
                    >
                      <div class="flex items-start justify-between gap-2">
                        <div class="min-w-0">
                          <div class="font-mono text-[11px] text-muted-foreground truncate">
                            {parts().repo} <span class="text-foreground font-semibold">{parts().number}</span>
                          </div>
                          <div class="mt-0.5 text-sm font-semibold text-foreground line-clamp-2">
                            {pr().title || pr().id}
                          </div>
                        </div>
                        <Badge variant={sessionStatusVariant(pr().last_status)}>
                          {pr().last_status}
                        </Badge>
                      </div>

                      <div class="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                        <Show when={pr().human_open > 0}>
                          <Badge variant="warning">
                            {pr().human_open} comment{pr().human_open === 1 ? "" : "s"}
                          </Badge>
                        </Show>
                        <Show when={pr().mergeable}>
                          {(m) => <Badge variant="secondary">{m()}</Badge>}
                        </Show>
                        <span class="ml-auto text-muted-foreground">
                          {formatRelativeTime(pr().last_checked_at)}
                        </span>
                      </div>
                    </button>
                  );
                }}
              </For>
            </Show>
          </div>
      </div>

      <Show when={selectedPr()}>
        {(pr) => {
          const parts = () => repoGroupFromPrId(pr().id);
          return (
            <div class="absolute inset-0 z-10 flex flex-col">
              <SwipeBackView onBack={() => props.onSelectPr(null)}>
                <header class="safe-top-header border-b border-border bg-card px-2.5 pb-2.5 shrink-0">
                  <div class="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => props.onSelectPr(null)}
                      class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-secondary text-base text-foreground active:bg-accent"
                    >
                      ←
                    </button>
                <div class="min-w-0 flex-1">
                  <div class="truncate font-mono text-[11px] text-muted-foreground">
                    {parts().repo} {parts().number}
                  </div>
                  <div class="truncate text-sm font-semibold text-foreground">
                    {pr().title || pr().id}
                  </div>
                </div>
                <UiButton
                  size="sm"
                  onClick={() => props.onOpenSession(pr().session_id)}
                >
                  Chat →
                </UiButton>
              </div>
            </header>

            <div class="flex-1 min-h-0 overflow-y-auto scroll-touch px-3.5 py-3 space-y-3">
              <div class="rounded-xl border border-border bg-card p-3 space-y-2 text-xs">
                <div class="flex flex-wrap items-center gap-1.5">
                  <Badge variant={sessionStatusVariant(pr().last_status)}>
                    {pr().last_status}
                  </Badge>
                  <Badge variant="secondary" class="font-mono">
                    {pr().agent}
                  </Badge>
                  <Show when={pr().base_ref}>
                    {(b) => <Badge variant="secondary">base: {b()}</Badge>}
                  </Show>
                </div>
                <Show when={pr().last_reason}>
                  {(r) => <div class="text-muted-foreground">{r()}</div>}
                </Show>
                <div class="flex items-center gap-2 pt-1">
                  <a
                    href={pr().url}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(e) => {
                      e.preventDefault();
                      platform.openExternal(pr().url);
                    }}
                    class="inline-flex min-h-8 items-center rounded-lg border border-border bg-background px-3 text-xs font-medium text-sky-400"
                  >
                    Open on GitHub ↗
                  </a>
                  <UiButton
                    variant="secondary"
                    size="sm"
                    disabled={refreshing()}
                    onClick={handleRefreshAll}
                  >
                    {refreshing() ? "Checking…" : "↻ Check"}
                  </UiButton>
                </div>
              </div>

              <div class="flex items-center justify-between px-1">
                <h2 class="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Human Comments ({comments().length})
                </h2>
              </div>

              <Show
                when={!loadingComments()}
                fallback={
                  <div class="py-6 text-center text-xs text-muted-foreground">
                    Loading review comments…
                  </div>
                }
              >
                <Show
                  when={comments().length > 0}
                  fallback={
                    <div class="rounded-xl border border-border/70 bg-card/50 p-6 text-center text-xs text-muted-foreground">
                      No human review comments recorded on this PR yet.
                    </div>
                  }
                >
                  <div class="space-y-2.5">
                    <For each={comments()} keyed={(c) => c.item_id}>
                      {(comment) => (
                        <PrCommentCard
                          prId={pr().id}
                          comment={comment()}
                          onUpdated={() => {
                            setCommentsTick((t) => t + 1);
                            props.onPrsUpdated();
                          }}
                          onError={props.onError}
                        />
                      )}
                    </For>
                  </div>
                </Show>
              </Show>
            </div>
              </SwipeBackView>
            </div>
          );
        }}
      </Show>
    </div>
  );
}
