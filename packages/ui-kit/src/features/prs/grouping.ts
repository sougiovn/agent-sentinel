import type { HumanCommentRow, MyPr, PrLifecycle, PrListEntry, PrScope } from "../../daemon/generated/protocol";
import { repoGroupFromPrId } from "../../lib/format";

export function prLifecycleOf(pr: Pick<PrListEntry, "pr_lifecycle">): PrLifecycle {
  return pr.pr_lifecycle ?? "open";
}

export function isPrWatchPaused(pr: Pick<PrListEntry, "watch_paused">): boolean {
  return Boolean(pr.watch_paused);
}

export function isPrTerminal(pr: Pick<PrListEntry, "pr_lifecycle">): boolean {
  return prLifecycleOf(pr) !== "open";
}

export function isPrActive(pr: Pick<PrListEntry, "pr_lifecycle" | "watch_paused">): boolean {
  return prLifecycleOf(pr) === "open" && !isPrWatchPaused(pr);
}

/** Client-side mirror of the daemon's `/api/prs?scope=` filter. */
export function filterPrsByScope(prs: PrListEntry[], scope: PrScope): PrListEntry[] {
  switch (scope) {
    case "active":
      return prs.filter(isPrActive);
    case "paused":
      return prs.filter((p) => prLifecycleOf(p) === "open" && isPrWatchPaused(p));
    case "closed":
      return prs.filter(isPrTerminal);
    case "all":
      return prs;
  }
}

export interface PrGroup {
  repo: string;
  items: PrListEntry[];
}

/** Watched PRs by repo (alphabetical), each repo's PRs by number, newest first. */
export function groupPrsByRepo(prs: PrListEntry[]): PrGroup[] {
  const map = new Map<string, PrListEntry[]>();
  for (const pr of prs) {
    const { repo } = repoGroupFromPrId(pr.id);
    const list = map.get(repo) ?? [];
    list.push(pr);
    map.set(repo, list);
  }
  const num = (pr: PrListEntry) => Number(repoGroupFromPrId(pr.id).number.slice(1)) || 0;
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([repo, items]) => ({ repo, items: [...items].sort((a, b) => num(b) - num(a)) }));
}

export function hasMergeConflict(pr: Pick<PrListEntry, "mergeable" | "last_status">): boolean {
  return pr.mergeable === "CONFLICTING" || pr.last_status === "conflict";
}

export function isCommentResolved(c: Pick<HumanCommentRow, "gh_resolved" | "resolved_at">): boolean {
  return c.gh_resolved || c.resolved_at != null;
}

/** Watched PRs whose title, `owner/repo`, `#number` or full id contains `query` (any case). */
export function filterPrs(prs: PrListEntry[], query: string): PrListEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return prs;
  return prs.filter((p) => {
    const { repo, number } = repoGroupFromPrId(p.id);
    return (
      (p.title ?? "").toLowerCase().includes(q) ||
      repo.toLowerCase().includes(q) ||
      number.includes(q) ||
      p.id.toLowerCase().includes(q)
    );
  });
}

export function filterMyPrs(prs: MyPr[], query: string): MyPr[] {
  const q = query.trim().toLowerCase();
  if (!q) return prs;
  return prs.filter(
    (p) =>
      p.title.toLowerCase().includes(q) ||
      `${p.owner}/${p.repo}`.toLowerCase().includes(q) ||
      `#${p.number}`.includes(q) ||
      p.id.toLowerCase().includes(q),
  );
}

/** Picked URLs plus pasted refs (comma or newline separated), without duplicates. */
export function watchRefs(picked: string[], pasted: string): string[] {
  const manual = pasted
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([...picked, ...manual])];
}
