import { For, Show, createSignal } from "solid-js";
import {
  Dialog,
  DialogBackdrop,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/solid";
import { folderName, repoGroupFromPrId } from "@sentinel/ui-kit/lib";
import type { RepoView } from "@sentinel/ui-kit/daemon";
import { Badge, UiButton } from "../components/ui/primitives";
import { DiffViewer } from "../components/DiffViewer";

export function ReposView(props: {
  repoView: RepoView | null;
  onRescan: () => Promise<void>;
  onStartAcpSession: (cwd: string) => void;
  onSpawnShell: (cwd: string, title?: string) => void;
  onJumpToPr: (prId: string) => void;
  onJumpToTickets: () => void;
  onError?: (msg: string) => void;
}) {
  const [rescanning, setRescanning] = createSignal(false);
  const [diffTarget, setDiffTarget] = createSignal<{
    cwd: string;
    title: string;
    prId: string | null;
  } | null>(null);

  async function handleRescan() {
    setRescanning(true);
    try {
      await props.onRescan();
    } finally {
      setRescanning(false);
    }
  }

  return (
    <div class="flex h-full min-h-0 flex-col overflow-hidden">
      {/* Header */}
      <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card/40 px-4 py-2">
        <div class="flex flex-wrap items-center gap-2">
          <h2 class="text-sm font-semibold">Local Repos & Worktrees</h2>
          <Badge variant="secondary">{props.repoView?.repos.length ?? 0} repos</Badge>
          <Show when={(props.repoView?.roots.length ?? 0) > 0}>
            <div class="flex flex-wrap items-center gap-1">
              <span class="text-[11px] text-muted-foreground">roots:</span>
              <For each={props.repoView?.roots ?? []}>
                {(root) => (
                  <span class="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                    {root}
                  </span>
                )}
              </For>
            </div>
          </Show>
        </div>

        <UiButton variant="outline" size="sm" disabled={rescanning()} onClick={handleRescan}>
          {rescanning() ? "Rescanning…" : "Rescan"}
        </UiButton>
      </div>

      {/* Repo Cards */}
      <div class="flex-1 overflow-y-auto p-4 space-y-4">
        <Show
          when={(props.repoView?.repos.length ?? 0) > 0}
          fallback={
            <div class="rounded-md border border-dashed border-border p-6 text-center text-xs text-muted-foreground space-y-2">
              <div>No local git repositories discovered under configured repo roots.</div>
              <div>
                Configure <span class="font-mono">newWatch.repoRoots</span> in Settings and click
                Rescan.
              </div>
            </div>
          }
        >
          <For each={props.repoView?.repos ?? []} keyed={(r) => r.path}>
            {(repo) => (
              <div class="rounded-lg border border-border bg-card overflow-hidden">
                {/* Repo Header */}
                <div class="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-4 py-2.5 text-xs">
                  <div class="min-w-0 space-y-0.5">
                    <div class="flex items-center gap-2">
                      <span class="text-sm font-semibold text-foreground">
                        {folderName(repo().path)}
                      </span>
                      <Badge variant="secondary">{repo().worktrees.length} worktrees</Badge>
                    </div>
                    <div class="flex flex-wrap items-center gap-3 font-mono text-[11px] text-muted-foreground">
                      <span>{repo().path}</span>
                      <Show when={repo().remote}>
                        {(rem) => <span class="text-sky-300/90">{rem()}</span>}
                      </Show>
                    </div>
                  </div>
                </div>

                <Show when={repo().error}>
                  {(err) => (
                    <div class="border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-300">
                      Scan error: {err()}
                    </div>
                  )}
                </Show>

                {/* Worktrees list */}
                <div class="divide-y divide-border/60">
                  <For each={repo().worktrees} keyed={(w) => w.path}>
                    {(wt) => (
                      <div class="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs hover:bg-muted/20">
                        <div class="min-w-0 space-y-1">
                          <div class="flex flex-wrap items-center gap-1.5">
                            <span class="font-mono font-medium text-foreground">
                              {wt().branch ?? `(detached ${wt().head?.slice(0, 8) ?? ""})`}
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
                            <For each={wt().prs}>
                              {(prId) => (
                                <button
                                  type="button"
                                  onClick={() => props.onJumpToPr(prId)}
                                  class="rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] text-sky-300 hover:bg-sky-500/20 cursor-pointer"
                                >
                                  PR {repoGroupFromPrId(prId).number || prId}
                                </button>
                              )}
                            </For>
                            <For each={wt().tickets}>
                              {(tKey) => (
                                <button
                                  type="button"
                                  onClick={() => props.onJumpToTickets()}
                                  class="rounded border border-border bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-foreground hover:bg-accent cursor-pointer"
                                >
                                  {tKey}
                                </button>
                              )}
                            </For>
                          </div>
                          <div class="truncate font-mono text-[11px] text-muted-foreground">
                            {wt().path}
                          </div>
                        </div>

                        <div class="flex shrink-0 items-center gap-1.5">
                          <UiButton
                            size="sm"
                            variant="outline"
                            onClick={() =>
                              setDiffTarget({
                                cwd: wt().path,
                                title: `${folderName(repo().path)} · ${wt().branch ?? folderName(wt().path)}`,
                                prId: wt().prs[0] ?? null,
                              })
                            }
                          >
                            Diff
                          </UiButton>
                          <UiButton
                            size="sm"
                            variant="default"
                            onClick={() => props.onStartAcpSession(wt().path)}
                          >
                            + ACP Session
                          </UiButton>
                          <UiButton
                            size="sm"
                            variant="secondary"
                            onClick={() =>
                              props.onSpawnShell(
                                wt().path,
                                `shell · ${wt().branch ?? folderName(wt().path)}`,
                              )
                            }
                          >
                            + Shell
                          </UiButton>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              </div>
            )}
          </For>
        </Show>
      </div>

      {/* Worktree Git Diff Modal */}
      <Dialog
        open={diffTarget() !== null}
        onOpenChange={(open) => {
          if (!open) setDiffTarget(null);
        }}
      >
        <DialogBackdrop class="fixed inset-0 z-40 bg-black/75 backdrop-blur-xs" />
        <DialogContent class="fixed left-1/2 top-1/2 z-50 flex h-[82vh] w-[94vw] max-w-6xl -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-2xl">
          <DialogTitle class="sr-only">
            {diffTarget()?.title ?? "Worktree Git Diff"}
          </DialogTitle>
          <DialogDescription class="sr-only">
            Inspect working tree, staged, and branch git diffs for this worktree
          </DialogDescription>
          <Show when={diffTarget()}>
            {(target) => (
              <DiffViewer
                cwd={target().cwd}
                prId={target().prId}
                title={target().title}
                onError={props.onError}
                onClose={() => setDiffTarget(null)}
              />
            )}
          </Show>
        </DialogContent>
      </Dialog>
    </div>
  );
}
