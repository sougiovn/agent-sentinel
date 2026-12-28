import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import { useToasts } from "../../app/toasts";
import { HostSection } from "../../components/HostSection";
import { LeashLoader } from "../../components/LeashLoader";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { SplitView } from "../../components/SplitView";
import { useDaemon } from "../../daemon/context";
import type { RepoEntry, WorktreeEntry } from "../../daemon/generated/protocol";
import { hostKey, normalizeHostId } from "../../daemon/hosts";
import { upsertTerminal } from "../../daemon/state";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { errorMessage, folderName } from "../../lib/format";
import { Overlay } from "../../components/Overlay";
import { useFeatures, useNewSession } from "../context";
import { DiffView } from "../diff/DiffView";
import { PrChip, RoutineItemChip } from "../../app/chips";
import type { RouteSelection } from "../../app/route-selection";
import { DetailHeader, EmptyState, LIST_ROW_CLS, ListHeader, ListSkeleton, listRowState } from "../../components/panes";
export function worktreeLabel(wt: Pick<WorktreeEntry, "branch" | "head">): string {
  return wt.branch ?? `detached ${wt.head?.slice(0, 8) ?? ""}`.trim();
}

/** Matches the repo's path and remote, and its worktrees' branches, paths, PRs and routine items. */
export function filterRepos(repos: RepoEntry[], query: string): RepoEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return repos;
  const has = (v: string | null | undefined) => (v ?? "").toLowerCase().includes(q);
  return repos.filter(
    (r) =>
      has(r.path) ||
      has(r.remote) ||
      r.worktrees.some((w) => has(w.branch) || has(w.path) || w.prs.some(has) || w.items.some(has)),
  );
}

function RepoListRow(props: { repo: RepoEntry; selected: boolean; onSelect: () => void }) {
  const linkedPrs = () => props.repo.worktrees.reduce((n, w) => n + w.prs.length, 0);
  const linkedItems = () => props.repo.worktrees.reduce((n, w) => n + w.items.length, 0);
  return (
    <button
      type="button"
      data-repo-path={props.repo.path}
      aria-current={props.selected ? "true" : undefined}
      onClick={() => props.onSelect()}
      class={[LIST_ROW_CLS, "space-y-1", listRowState(props.selected)].join(" ")}
    >
      <div class="flex min-w-0 items-center justify-between gap-2">
        <span class="min-w-0 truncate text-sm font-semibold text-foreground pointer-fine:text-xs">{folderName(props.repo.path)}</span>
        <Badge variant="secondary" class="shrink-0">{props.repo.worktrees.length} wt</Badge>
      </div>
      <div class="truncate font-mono text-[11px] text-muted-foreground">{props.repo.path}</div>
      <div class="flex flex-wrap items-center gap-1">
        <Show when={linkedPrs() > 0}>
          <Badge variant="info">{linkedPrs()} PR</Badge>
        </Show>
        <Show when={linkedItems() > 0}>
          <Badge variant="secondary">{linkedItems()} item</Badge>
        </Show>
        <Show when={props.repo.error}>
          <Badge variant="destructive">scan error</Badge>
        </Show>
      </div>
    </button>
  );
}

export function RepoList(props: { selection: RouteSelection }) {
  const daemon = useDaemon();
  const [query, setQuery] = createSignal("");
  const [rescanning, setRescanning] = createSignal(false);
  const totalRepos = createMemo(() => {
    let total = 0;
    for (const host of daemon.hosts()) total += daemon.stateFor(host.id).repoView?.repos.length ?? 0;
    return total;
  });

  async function rescan() {
    setRescanning(true);
    try {
      await daemon.refreshRepos();
    } finally {
      setRescanning(false);
    }
  }

  return (
    <div data-repo-list="" class="flex min-h-0 min-w-0 flex-1 flex-col">
      <ListHeader
        title="Repos"
        count={totalRepos()}
        actions={
          <UiButton variant="secondary" size="sm" disabled={rescanning()} onClick={rescan}>
            {rescanning() ? (
              <>
                <LeashLoader class="h-4 w-4" />
                Scanning…
              </>
            ) : (
              <>
                <PhosphorIcon name="arrows-clockwise" class="h-3.5 w-3.5" /> Rescan
              </>
            )}
          </UiButton>
        }
      >
        <input
          type="search"
          aria-label="Filter repos"
          value={query()}
          onInput={(e) => setQuery(e.currentTarget.value)}
          placeholder="Filter by name, branch, PR or item…"
          autocapitalize="off"
          autocorrect="off"
          spellcheck={false}
          class={`${INPUT_CLS} mt-2`}
        />
      </ListHeader>
      <div class="scroll-touch min-h-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto px-3 py-3">
        <For each={daemon.hosts()} keyed={(h) => h.id}>
          {(host) => {
            const hostState = () => daemon.stateFor(host().id);
            const hostRepos = () => hostState().repoView?.repos ?? [];
            const visible = createMemo(() => filterRepos(hostRepos(), query()));
            return (
              <HostSection
                view="repos"
                host={host()}
                count={visible().length}
                bare={!daemon.hasRemotes()}
                bodyClass="space-y-2"
              >
                <Show when={(hostState().repoView?.roots.length ?? 0) > 0}>
                  <div class="flex min-w-0 flex-wrap items-center gap-1 px-1 text-[10px] text-muted-foreground">
                    <span>roots:</span>
                    <For each={hostState().repoView?.roots ?? []}>
                      {(root) => <span class="max-w-full truncate rounded bg-muted px-1.5 py-0.5 font-mono">{root}</span>}
                    </For>
                  </div>
                </Show>
                <For
                  each={visible()}
                  keyed={(r) => r.path}
                  fallback={
                    <Show
                      when={hostState().loaded}
                      fallback={
                        <ListSkeleton
                          label={daemon.hasRemotes() ? `Loading repos on ${host().name}` : "Loading repos"}
                          rows={daemon.hasRemotes() ? 2 : 5}
                        />
                      }
                    >
                      <Show
                        when={!daemon.hasRemotes()}
                        fallback={
                          <div class="px-2 py-2 text-xs text-muted-foreground">
                            {hostRepos().length > 0 ? "No repos match the filter." : "No git repositories found."}
                          </div>
                        }
                      >
                        <EmptyState>
                          <Show
                            when={hostRepos().length > 0}
                            fallback={
                              <>
                                No git repositories found under the repo roots. Set <span class="font-mono">newWatch.repoRoots</span>{" "}
                                in Settings, then rescan.
                              </>
                            }
                          >
                            No repos match the filter.
                          </Show>
                        </EmptyState>
                      </Show>
                    </Show>
                  }
                >
                  {(r) => (
                    <RepoListRow
                      repo={r()}
                      selected={
                        props.selection.selected() === r().path &&
                        props.selection.selectedHost() === host().id
                      }
                      onSelect={() =>
                        props.selection.select(r().path, {
                          hostId: host().id,
                          replace: props.selection.selected() !== null,
                        })
                      }
                    />
                  )}
                </For>
              </HostSection>
            );
          }}
        </For>
      </div>
    </div>
  );
}

function WorktreeCard(props: { repo: RepoEntry; worktree: WorktreeEntry; hostId: string }) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const newSession = useNewSession();
  const { slots } = useFeatures();
  const [spawning, setSpawning] = createSignal(false);
  const [diffOpen, setDiffOpen] = createSignal(false);
  const wt = () => props.worktree;

  async function openShell() {
    setSpawning(true);
    try {
      const terminal = await daemon.apiFor(props.hostId).createTerminal({
        cwd: wt().path,
        title: `shell · ${wt().branch ?? folderName(wt().path)}`,
      });
      daemon.update((d) => upsertTerminal(d, terminal, "start"), props.hostId);
      slots.onTerminalCreated?.(terminal, props.hostId);
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setSpawning(false);
    }
  }

  return (
    <div data-worktree={wt().path} class="space-y-2 rounded-xl border border-border bg-card p-3 text-xs">
      <div class="flex flex-wrap items-center gap-1.5">
        <span class="flex items-center gap-1 font-mono font-medium break-all text-foreground">
          <PhosphorIcon name="git-branch" class="h-3.5 w-3.5" /> {worktreeLabel(wt())}
        </span>
        <Show when={wt().main}>
          <Badge variant="info">main</Badge>
        </Show>
        <Show when={wt().locked}>
          <Badge variant="warning">locked</Badge>
        </Show>
        <Show when={wt().prunable}>
          <Badge variant="destructive">prunable</Badge>
        </Show>
      </div>
      <div class="font-mono text-[11px] break-all text-muted-foreground">{wt().path}</div>
      <Show when={wt().prs.length > 0 || wt().items.length > 0}>
        <div class="flex flex-wrap items-center gap-1.5">
          <For each={wt().prs}>{(id) => <PrChip prId={id} hostId={props.hostId} />}</For>
          <For each={wt().items}>
            {(key) => {
              const routine = daemon.stateFor(props.hostId).routines.find((r) => r.items.some((i) => i.item_key === key));
              return routine ? (
                <RoutineItemChip routineId={routine.id} itemKey={key} hostId={props.hostId} />
              ) : (
                <Badge variant="secondary"><span class="font-mono">{key}</span></Badge>
              );
            }}
          </For>
        </div>
      </Show>
      <div class="flex flex-wrap gap-1.5 pt-0.5">
        <UiButton size="sm" onClick={() => newSession.open({ hostId: props.hostId, cwd: wt().path })}>
          <PhosphorIcon name="plus" class="h-3.5 w-3.5" /> Session
        </UiButton>
        <UiButton size="sm" variant="secondary" disabled={spawning()} onClick={openShell}>
          <PhosphorIcon name="plus" class="h-3.5 w-3.5" /> Shell
        </UiButton>
        <UiButton size="sm" variant="outline" onClick={() => setDiffOpen(true)}>
          Diff
        </UiButton>
      </div>
      <Overlay open={diffOpen()} onOpenChange={setDiffOpen} title={`${folderName(props.repo.path)} · ${worktreeLabel(wt())}`} size="xl" tall>
        <Show when={diffOpen()}>
          <div class="flex h-[70vh] min-h-0 flex-col">
            <DiffView
              cwd={wt().path}
              hostId={props.hostId}
              prId={wt().prs[0] ?? null}
              onError={(msg) => toasts.error(msg)}
              onClose={() => setDiffOpen(false)}
            />
          </div>
        </Show>
      </Overlay>
    </div>
  );
}

export function RepoDetail(props: { path: string; hostId?: string; onBack?: () => void }) {
  const daemon = useDaemon();
  const hostId = () => normalizeHostId(props.hostId);
  const hostState = () => daemon.stateFor(hostId());
  const repo = createMemo(() => hostState().repoView?.repos.find((r) => r.path === props.path) ?? null);
  return (
    <div data-repo-detail={props.path} class="flex min-h-0 flex-1 flex-col">
      <Show
        when={repo()}
        fallback={
          <>
            <DetailHeader onBack={props.onBack} title={folderName(props.path)} eyebrow={props.path} />
            <div class="p-4">
              <Show when={hostState().loaded} fallback={<ListSkeleton label="Loading the repo" rows={2} />}>
                <EmptyState>This repo is not under the repo roots any more.</EmptyState>
              </Show>
            </div>
          </>
        }
      >
        {(r) => (
          <>
            <DetailHeader onBack={props.onBack} eyebrow={r().path} title={folderName(r().path)}>
              <Show when={r().remote}>{(rem) => <div class="truncate font-mono text-[11px] text-action">{rem()}</div>}</Show>
            </DetailHeader>
            <div class="scroll-touch min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3.5">
              <Show when={r().error}>
                {(err) => (
                  <div class="rounded-xl border border-status-error/35 bg-status-error/10 px-3 py-2 text-xs text-status-error">Scan error: {err()}</div>
                )}
              </Show>
              <For each={r().worktrees} keyed={(w) => w.path} fallback={<EmptyState>No worktrees.</EmptyState>}>
                {(w) => <WorktreeCard repo={r()} worktree={w()} hostId={hostId()} />}
              </For>
            </div>
          </>
        )}
      </Show>
    </div>
  );
}

/** `#/repos` and `#/repos/{path}`: repos across all connected hosts and their worktrees. */
export function ReposView(props: { selection: RouteSelection }) {
  const bp = useBreakpoint();
  const sel = props.selection;
  const selectedComposite = () => {
    const path = sel.selected();
    return path ? hostKey(sel.selectedHost(), path) : null;
  };
  onSettled(() => sel.syncHash());
  return (
    <div data-view-root="repos" class="flex h-full min-h-0 flex-col">
      <SplitView
        railId="repos"
        list={<RepoList selection={sel} />}
        hasDetail={sel.selected() !== null}
        onBack={() => sel.back()}
        listWidth="w-80 xl:w-96"
        empty={
          <div class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <h2 class="text-base font-semibold">Repos & worktrees</h2>
            <p class="max-w-md text-xs text-muted-foreground">
              Pick a repo to see its worktrees, the PRs and tickets on each, and start a session or a shell in one.
            </p>
          </div>
        }
        detail={
          <Show when={selectedComposite()} keyed>
            {(composite: string) => {
              const at = composite.indexOf("\0");
              const hid = at < 0 ? "local" : composite.slice(0, at);
              const path = at < 0 ? composite : composite.slice(at + 1);
              return <RepoDetail path={path} hostId={hid} onBack={bp.isWide() ? undefined : () => sel.back()} />;
            }}
          </Show>
        }
      />
    </div>
  );
}

