import { For, Match, Show, Switch, createEffect, createMemo, createSignal, onSettled } from "solid-js";
import { useToasts } from "../../app/toasts";
import { ExternalLink } from "../../components/links";
import { HostSection } from "../../components/HostSection";
import { LeashLoader } from "../../components/LeashLoader";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { SplitView } from "../../components/SplitView";
import { useDaemon, usePrs } from "../../daemon/context";
import type { HumanCommentRow, PrEventRow, PrListEntry, PrScope } from "../../daemon/generated/protocol";
import { hostKey, normalizeHostId } from "../../daemon/hosts";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { errorMessage, formatRelativeTime, formatTimestamp, formatUsd, repoGroupFromPrId, sessionStatusVariant } from "../../lib/format";
import { CommentCard } from "./CommentCard";
import {
  filterPrs,
  filterPrsByScope,
  groupPrsByRepo,
  hasMergeConflict,
  isCommentResolved,
  isPrWatchPaused,
  prLifecycleOf,
} from "./grouping";
import { WatchPrOverlay } from "./WatchPrOverlay";
import { RoutineItemChip, SessionChip } from "../../app/chips";
import type { RouteSelection } from "../../app/route-selection";
import { DetailHeader, EmptyState, LIST_ROW_CLS, ListHeader, ListSkeleton, Notice, listRowState, type NoticeTone } from "../../components/panes";
function PrRow(props: { pr: PrListEntry; selected: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      data-pr-id={props.pr.id}
      data-pr-status={props.pr.last_status}
      aria-current={props.selected ? "true" : undefined}
      onClick={() => props.onSelect()}
      class={[LIST_ROW_CLS, "space-y-1.5", listRowState(props.selected)].join(" ")}
    >
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0 flex-1">
          <span class="mr-1.5 font-mono font-semibold text-action">{repoGroupFromPrId(props.pr.id).number}</span>
          <span class="font-medium break-words text-foreground">{props.pr.title || props.pr.id}</span>
        </div>
        <span class="shrink-0 text-[10px] text-muted-foreground">{formatRelativeTime(props.pr.last_checked_at)}</span>
      </div>
      <div class="flex flex-wrap items-center gap-1">
        <Badge variant={sessionStatusVariant(props.pr.last_status)}>{props.pr.last_status}</Badge>
        <Show when={prLifecycleOf(props.pr) === "merged"}>
          <Badge variant="success">Merged</Badge>
        </Show>
        <Show when={prLifecycleOf(props.pr) === "closed"}>
          <Badge variant="secondary">Closed</Badge>
        </Show>
        <Show when={isPrWatchPaused(props.pr) && prLifecycleOf(props.pr) === "open"}>
          <Badge variant="warning" title="Last known status">
            Paused
          </Badge>
        </Show>
        <Show when={hasMergeConflict(props.pr)}>
          <Badge variant="destructive">merge conflict</Badge>
        </Show>
        <Show when={props.pr.human_open > 0}>
          <Badge variant="warning">
            {props.pr.human_open} comment{props.pr.human_open === 1 ? "" : "s"}
          </Badge>
        </Show>
        <Show when={props.pr.session_paused}>
          <Badge variant="secondary">paused</Badge>
        </Show>
        <span class="ml-auto max-w-full truncate font-mono text-[10px] text-muted-foreground">
          {props.pr.agent} · {formatUsd(props.pr.eval_cost_usd)}
        </span>
      </div>
    </button>
  );
}

export function PrList(props: { selection: RouteSelection; onWatch: (hostId?: string) => void }) {
  const daemon = useDaemon();
  const prs = usePrs();
  const toasts = useToasts();
  const [refreshing, setRefreshing] = createSignal(false);
  const [notice, setNotice] = createSignal<{ tone: NoticeTone; text: string } | null>(null);
  const [query, setQuery] = createSignal("");
  const [scope, setScope] = createSignal<PrScope>("active");
  const scoped = createMemo(() => filterPrsByScope(prs(), scope()));
  const groups = createMemo(() => groupPrsByRepo(filterPrs(scoped(), query())));
  const spend = createMemo(() => prs().reduce((acc, p) => acc + (p.eval_cost_usd || 0), 0));
  const SCOPES: Array<{ id: PrScope; label: string }> = [
    { id: "active", label: "Active" },
    { id: "paused", label: "Paused" },
    { id: "closed", label: "Closed" },
    { id: "all", label: "All" },
  ];

  async function refreshAll() {
    setRefreshing(true);
    setNotice(null);
    try {
      const targets = daemon.hosts().filter((h) => h.isLocal || daemon.hostStore(h.id) !== null);
      const responses = await Promise.all(
        targets.map(async (h) => ({ host: h, res: await daemon.apiFor(h.id).refreshPrs() })),
      );
      const accepted = responses.filter((r) => r.res.accepted);
      if (accepted.length === 0) {
        const first = responses[0]?.res;
        const wait = first?.retry_after_sec != null ? ` Retry in ${first.retry_after_sec}s.` : "";
        setNotice({ tone: "warning", text: `${first?.error ?? "Refresh is cooling down."}${wait}` });
      } else {
        const total = accepted.reduce((acc, r) => acc + r.res.checked.length, 0);
        setNotice({ tone: "info", text: `Checked ${total} PR(s).` });
        void daemon.refreshPrs();
      }
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <div data-pr-list="" class="flex min-h-0 min-w-0 flex-1 flex-col">
      <ListHeader
        title="PRs"
        count={prs().length}
        badges={
          <Show when={spend() > 0}>
            <Badge variant="info">eval {formatUsd(spend())}</Badge>
          </Show>
        }
        actions={
          <>
            <UiButton variant="secondary" size="sm" disabled={refreshing()} onClick={refreshAll} title="Check every watched PR now">
              {refreshing() ? (
                <>
                  <LeashLoader class="h-4 w-4" />
                  Checking…
                </>
              ) : (
                <>
                  <PhosphorIcon name="arrows-clockwise" class="h-3.5 w-3.5" /> Refresh
                </>
              )}
            </UiButton>
            <UiButton size="sm" onClick={() => props.onWatch()}>
              <PhosphorIcon name="plus" class="h-3.5 w-3.5" /> Watch
            </UiButton>
          </>
        }
      >
        <input
          type="search"
          aria-label="Filter PRs"
          value={query()}
          onInput={(e) => setQuery(e.currentTarget.value)}
          placeholder="Filter by title, repo or PR number…"
          autocapitalize="off"
          autocorrect="off"
          spellcheck={false}
          class={`${INPUT_CLS} mt-2`}
        />
        <div role="tablist" aria-label="PR scope" class="mt-2 flex flex-wrap items-center gap-1.5">
          <For each={SCOPES}>
            {(item) => (
              <button
                type="button"
                role="tab"
                data-pr-scope={item.id}
                aria-selected={scope() === item.id ? "true" : "false"}
                onClick={() => setScope(item.id)}
                class={[
                  "cursor-pointer touch-manipulation rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors pointer-coarse:px-3 pointer-coarse:py-1.5",
                  scope() === item.id
                    ? "border-primary bg-accent text-foreground"
                    : "border-border bg-background text-muted-foreground hover:bg-muted",
                ].join(" ")}
              >
                {item.label}
              </button>
            )}
          </For>
        </div>
      </ListHeader>
      <Show when={notice()}>
        {(n) => (
          <Notice tone={n().tone} onDismiss={() => setNotice(null)}>
            {n().text}
          </Notice>
        )}
      </Show>
      <div class="scroll-touch min-h-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto px-3 py-3">
        <For each={daemon.hosts()} keyed={(h) => h.id}>
          {(host) => {
            const hostState = () => daemon.stateFor(host().id);
            const hostPrs = () => hostState().prs;
            const hostScoped = createMemo(() => filterPrsByScope(hostPrs(), scope()));
            const hostGroups = createMemo(() => groupPrsByRepo(filterPrs(hostScoped(), query())));
            const hostCount = createMemo(() => hostGroups().reduce((acc, g) => acc + g.items.length, 0));
            return (
              <HostSection
                view="prs"
                host={host()}
                count={hostCount()}
                bare={!daemon.hasRemotes()}
                bodyClass="space-y-3"
              >
                <Show
                  when={hostPrs().length > 0}
                  fallback={
                    <Show
                      when={hostState().loaded}
                      fallback={
                        <ListSkeleton
                          label={daemon.hasRemotes() ? `Loading pull requests on ${host().name}` : "Loading pull requests"}
                          rows={daemon.hasRemotes() ? 2 : 5}
                        />
                      }
                    >
                      <Show
                        when={!daemon.hasRemotes()}
                        fallback={<div class="px-2 py-2 text-xs text-muted-foreground">No pull requests are watched.</div>}
                      >
                        <EmptyState>
                          <div class="space-y-2">
                            <div>No pull requests are watched.</div>
                            <UiButton size="sm" onClick={() => props.onWatch(host().id)}>
                              + Watch your open PRs
                            </UiButton>
                          </div>
                        </EmptyState>
                      </Show>
                    </Show>
                  }
                >
                  <For
                    each={hostGroups()}
                    keyed={(g) => g.repo}
                    fallback={
                      <Show
                        when={!daemon.hasRemotes()}
                        fallback={
                          <div class="px-2 py-2 text-xs text-muted-foreground">
                            {query().trim()
                              ? `No PRs match “${query().trim()}”.`
                              : `No ${scope() === "all" ? "" : scope()} PRs.`}
                          </div>
                        }
                      >
                        <EmptyState>
                          {query().trim()
                            ? `No PRs match “${query().trim()}”.`
                            : `No ${scope() === "all" ? "" : scope()} PRs.`}
                        </EmptyState>
                      </Show>
                    }
                  >
                    {(group) => (
                      <section data-pr-group={group().repo} class="space-y-1.5">
                        <div class="flex min-w-0 items-center justify-between gap-2 px-1 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                          <span class="truncate font-mono">{group().repo}</span>
                          <span class="shrink-0">{group().items.length}</span>
                        </div>
                        <For each={group().items} keyed={(p) => p.id}>
                          {(pr) => (
                            <PrRow
                              pr={pr()}
                              selected={
                                props.selection.selected() === pr().id &&
                                props.selection.selectedHost() === host().id
                              }
                              onSelect={() =>
                                props.selection.select(pr().id, {
                                  hostId: host().id,
                                  replace: props.selection.selected() !== null,
                                })
                              }
                            />
                          )}
                        </For>
                      </section>
                    )}
                  </For>
                </Show>
              </HostSection>
            );
          }}
        </For>
      </div>
    </div>
  );
}

function EventCard(props: { event: PrEventRow }) {
  return (
    <div data-pr-event={props.event.id} class="rounded-xl border border-border bg-card px-3 py-2 text-xs">
      <div class="flex items-center justify-between gap-2">
        <Badge variant={sessionStatusVariant(props.event.kind)}>{props.event.kind}</Badge>
        <span class="font-mono text-[11px] text-muted-foreground">{formatTimestamp(props.event.ts)}</span>
      </div>
      <Show when={props.event.detail != null}>
        <pre class="mt-1.5 max-h-40 overflow-auto rounded bg-background/70 p-2 font-mono text-[11px] whitespace-pre-wrap break-words text-muted-foreground">
          {JSON.stringify(props.event.detail, null, 2)}
        </pre>
      </Show>
    </div>
  );
}

const TAB_CLS = (active: boolean) =>
  [
    "cursor-pointer touch-manipulation rounded-md px-2.5 py-1 text-xs font-medium transition-colors pointer-coarse:py-1.5",
    active ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground",
  ].join(" ");

export function PrDetail(props: { prId: string; hostId?: string; onBack?: () => void; onRemoved: () => void }) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const hostId = () => normalizeHostId(props.hostId);
  const hostState = () => daemon.stateFor(hostId());
  const hostApi = () => daemon.apiFor(hostId());
  const pr = createMemo(() => hostState().prs.find((p) => p.id === props.prId) ?? null);
  const linkedItems = createMemo(() =>
    hostState().routines.flatMap((r) => r.items).filter((i) => i.pr_id === props.prId && !i.dismissed),
  );
  const [comments, setComments] = createSignal<HumanCommentRow[]>([]);
  const [history, setHistory] = createSignal<PrEventRow[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [tab, setTab] = createSignal<"comments" | "history">("comments");
  const [showResolved, setShowResolved] = createSignal(true);
  const [checking, setChecking] = createSignal(false);
  const [pausing, setPausing] = createSignal(false);
  const [resuming, setResuming] = createSignal(false);
  let loadSeq = 0;

  const visibleComments = createMemo(() => (showResolved() ? comments() : comments().filter((c) => !isCommentResolved(c))));

  async function load() {
    if (!daemon.hostStore(hostId())) return;
    const seq = ++loadSeq;
    setLoading(true);
    try {
      const api = hostApi();
      const [c, h] = await Promise.all([api.prComments(props.prId), api.prHistory(props.prId)]);
      if (seq !== loadSeq) return;
      setComments(c);
      setHistory(h);
    } catch (err) {
      if (seq === loadSeq) toasts.error(errorMessage(err));
    } finally {
      if (seq === loadSeq) setLoading(false);
    }
  }

  // A poll that saw something new (checked again, new comments) refetches the detail.
  createEffect(
    () => {
      const p = pr();
      return `${hostId()}|${p ? `${p.last_checked_at ?? ""}|${p.human_open}|${p.last_status}` : ""}`;
    },
    () => void load(),
  );

  async function checkNow() {
    setChecking(true);
    try {
      await hostApi().checkPrs(props.prId);
      await daemon.refreshPrs(hostId());
      await load();
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setChecking(false);
    }
  }

  async function pauseWatching() {
    setPausing(true);
    try {
      await hostApi().unwatchPr(props.prId);
      await daemon.refreshPrs(hostId());
      void daemon.refreshProjects(hostId());
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setPausing(false);
    }
  }

  async function resumeWatching() {
    setResuming(true);
    try {
      await hostApi().resumePr({ pr_id: props.prId });
      await daemon.refreshPrs(hostId());
      void daemon.refreshProjects(hostId());
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setResuming(false);
    }
  }

  const repo = () => repoGroupFromPrId(props.prId);

  return (
    <div data-pr-detail={props.prId} class="flex min-h-0 flex-1 flex-col">
      <Show
        when={pr()}
        fallback={
          <>
            <DetailHeader onBack={props.onBack} eyebrow={repo().repo} title={props.prId} />
            <div class="p-4">
              <Show when={hostState().loaded} fallback={<ListSkeleton label="Loading the pull request" rows={2} />}>
                <EmptyState>This PR is not watched. It may be paused or merged.</EmptyState>
              </Show>
            </div>
          </>
        }
      >
        {(p) => (
          <>
            <DetailHeader
              onBack={props.onBack}
              eyebrow={
                <>
                  {repo().repo} {repo().number}
                </>
              }
              title={p().title || p().id}
              actions={
                <>
                  <ExternalLink
                    href={p().url}
                    class="inline-flex h-7 items-center rounded-md border border-border px-2.5 text-xs font-medium text-action hover:bg-accent pointer-coarse:h-8"
                  >
                    Open on GitHub <PhosphorIcon name="arrow-square-out" class="ml-1 inline h-3 w-3" />
                  </ExternalLink>
                  <UiButton size="sm" variant="secondary" disabled={checking()} onClick={checkNow}>
                    {checking() ? (
                      <>
                        <LeashLoader class="h-4 w-4" />
                        Checking…
                      </>
                    ) : (
                      <>
                        <PhosphorIcon name="arrows-clockwise" class="h-3.5 w-3.5" /> Check now
                      </>
                    )}
                  </UiButton>
                  <Show when={prLifecycleOf(p()) === "open" && !isPrWatchPaused(p())}>
                    <UiButton size="sm" variant="destructive" disabled={pausing()} onClick={pauseWatching}>
                      Pause watching
                    </UiButton>
                  </Show>
                  <Show when={prLifecycleOf(p()) === "open" && isPrWatchPaused(p())}>
                    <UiButton size="sm" disabled={resuming()} onClick={resumeWatching}>
                      {resuming() ? (
                        <>
                          <LeashLoader class="h-4 w-4" /> Resuming…
                        </>
                      ) : (
                        "Resume"
                      )}
                    </UiButton>
                  </Show>
                </>
              }
            >
              <div class="flex flex-wrap items-center gap-1.5">
                <Badge variant={sessionStatusVariant(p().last_status)}>{p().last_status}</Badge>
                <Show when={prLifecycleOf(p()) === "merged"}>
                  <Badge variant="success">Merged</Badge>
                </Show>
                <Show when={prLifecycleOf(p()) === "closed"}>
                  <Badge variant="secondary">Closed</Badge>
                </Show>
                <Show when={isPrWatchPaused(p()) && prLifecycleOf(p()) === "open"}>
                  <Badge variant="warning">Paused</Badge>
                </Show>
                <Show when={hasMergeConflict(p())}>
                  <Badge variant="destructive">merge conflict</Badge>
                </Show>
                <Show when={p().human_open > 0}>
                  <Badge variant="warning">{p().human_open} open human comments</Badge>
                </Show>
                <Show when={p().session_paused}>
                  <Badge variant="secondary">session paused</Badge>
                </Show>
                <SessionChip sessionId={p().session_id} hostId={hostId()} />
                <For each={linkedItems()} keyed={(i) => `${i.routine_id}:${i.item_key}`}>
                  {(i) => <RoutineItemChip routineId={i().routine_id} itemKey={i().item_key} hostId={hostId()} />}
                </For>
              </div>
              <div class="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-muted-foreground">
                <span>{p().agent}</span>
                <Show when={p().base_ref}>{(b) => <span>base: {b()}</span>}</Show>
                <span>
                  eval: {formatUsd(p().eval_cost_usd)} ({p().eval_count} runs)
                </span>
                <span>checked {formatRelativeTime(p().last_checked_at)}</span>
                <Show when={isPrWatchPaused(p())}>
                  <span>Last known status</span>
                </Show>
              </div>
              <Show when={p().last_reason}>{(r) => <div class="text-xs text-muted-foreground">{r()}</div>}</Show>
              <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div class="flex items-center gap-1">
                  <button type="button" data-pr-tab="comments" onClick={() => setTab("comments")} class={TAB_CLS(tab() === "comments")}>
                    Comments ({comments().length})
                  </button>
                  <button type="button" data-pr-tab="history" onClick={() => setTab("history")} class={TAB_CLS(tab() === "history")}>
                    History ({history().length})
                  </button>
                </div>
                <Show when={tab() === "comments"}>
                  <label class="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
                    <input type="checkbox" checked={showResolved()} onChange={(e) => setShowResolved(e.currentTarget.checked)} />
                    Show resolved
                  </label>
                </Show>
              </div>
            </DetailHeader>

            <div class="scroll-touch min-h-0 flex-1 space-y-3 overflow-y-auto p-3.5">
              <Show when={loading() && comments().length === 0 && history().length === 0}>
                <div role="status" class="flex items-center gap-2 text-xs text-muted-foreground">
                  <LeashLoader class="h-5 w-5" />
                  <span>Loading PR details…</span>
                </div>
              </Show>
              <Switch>
                <Match when={tab() === "comments"}>
                  <For
                    each={visibleComments()}
                    keyed={(c) => c.item_id}
                    fallback={
                      <Show when={!loading()}>
                        <EmptyState>No human review comments on this PR.</EmptyState>
                      </Show>
                    }
                  >
                    {(c) => <CommentCard prId={props.prId} hostId={hostId()} comment={c()} onUpdated={() => void load()} />}
                  </For>
                </Match>
                <Match when={tab() === "history"}>
                  <For
                    each={history()}
                    keyed={(ev) => ev.id}
                    fallback={
                      <Show when={!loading()}>
                        <EmptyState>No events logged for this PR yet.</EmptyState>
                      </Show>
                    }
                  >
                    {(ev) => <EventCard event={ev()} />}
                  </For>
                </Match>
              </Switch>
            </div>
          </>
        )}
      </Show>
    </div>
  );
}

/** `#/prs` and `#/prs/{id}`: watched PRs by repo, with the selected one's comments and history. */
export function PrsView(props: { selection: RouteSelection }) {
  const bp = useBreakpoint();
  const sel = props.selection;
  const [watchOpen, setWatchOpen] = createSignal(false);
  const [watchHostId, setWatchHostId] = createSignal<string | undefined>(undefined);
  const selectedComposite = () => {
    const id = sel.selected();
    return id ? hostKey(sel.selectedHost(), id) : null;
  };

  onSettled(() => sel.syncHash());

  return (
    <div data-view-root="prs" class="flex h-full min-h-0 flex-col">
      <SplitView
        railId="prs"
        list={
          <PrList
            selection={sel}
            onWatch={(hid) => {
              setWatchHostId(hid);
              setWatchOpen(true);
            }}
          />
        }
        hasDetail={sel.selected() !== null}
        onBack={() => sel.back()}
        listWidth="w-80 xl:w-96"
        empty={
          <div class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <h2 class="text-base font-semibold">Pull requests</h2>
            <p class="max-w-md text-xs text-muted-foreground">
              Pick a watched PR to see its human review comments, the agent's draft replies and its event history.
            </p>
          </div>
        }
        detail={
          <Show when={selectedComposite()} keyed>
            {(composite: string) => {
              const at = composite.indexOf("\0");
              const hid = at < 0 ? "local" : composite.slice(0, at);
              const id = at < 0 ? composite : composite.slice(at + 1);
              return (
                <PrDetail
                  prId={id}
                  hostId={hid}
                  onBack={bp.isWide() ? undefined : () => sel.back()}
                  onRemoved={() => sel.select(null, { replace: true })}
                />
              );
            }}
          </Show>
        }
      />
      <WatchPrOverlay open={watchOpen()} hostId={watchHostId()} onOpenChange={setWatchOpen} />
    </div>
  );
}

