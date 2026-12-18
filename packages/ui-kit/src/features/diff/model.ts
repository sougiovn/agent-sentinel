import type { DiffFileSummary, DiffLine, DiffScope, HumanCommentRow } from "../../daemon/generated/protocol";

export const DIFF_SCOPES: ReadonlyArray<{ id: DiffScope; label: string; short: string }> = [
  { id: "working", label: "Working Tree", short: "Working" },
  { id: "staged", label: "Staged", short: "Staged" },
  { id: "branch", label: "Branch vs Base", short: "Branch" },
];

export interface StatusMeta {
  letter: string;
  cls: string;
  title: string;
}

export function statusMeta(status: string): StatusMeta {
  switch (status) {
    case "added":
      return { letter: "A", cls: "bg-status-running/15 text-status-running border-status-running/35", title: "Added" };
    case "untracked":
      return { letter: "?", cls: "bg-status-running/15 text-status-running border-status-running/35", title: "Untracked" };
    case "deleted":
      return { letter: "D", cls: "bg-status-error/15 text-status-error border-status-error/35", title: "Deleted" };
    case "renamed":
      return { letter: "R", cls: "bg-accent-gold-soft text-action border-accent-gold/40", title: "Renamed" };
    default:
      return { letter: "M", cls: "bg-status-waiting/15 text-status-waiting border-status-waiting/35", title: "Modified" };
  }
}

export function splitPath(path: string): { name: string; dir: string } {
  const idx = path.lastIndexOf("/");
  return idx < 0 ? { name: path, dir: "" } : { name: path.slice(idx + 1), dir: path.slice(0, idx) };
}

/** PR comment paths and diff paths differ in leading `./` or `/`. */
export function normalizePath(p: string | null | undefined): string {
  return p ? p.replace(/^\.\//, "").replace(/^\/+/, "") : "";
}

export const isDelKind = (kind: string) => kind === "delete" || kind === "del";
export const isMetaKind = (kind: string) => kind === "header" || kind === "meta";

/** Staging only makes sense against the index: the working tree stages, both index scopes unstage. */
export const canStage = (file: DiffFileSummary, scope: DiffScope) => scope === "working" && file.unstaged;
export const canUnstage = (file: DiffFileSummary, scope: DiffScope) => scope !== "branch" && file.staged;

export function filterFiles(files: DiffFileSummary[], query: string): DiffFileSummary[] {
  const q = query.trim().toLowerCase();
  if (!q) return files;
  return files.filter((f) => f.path.toLowerCase().includes(q) || (f.old_path?.toLowerCase().includes(q) ?? false));
}

export interface SplitRow {
  kind: "pair" | "meta";
  left: DiffLine | null;
  right: DiffLine | null;
  metaText?: string;
}

/** Pairs each run of deletions with the additions that follow it, side by side. */
export function buildSplitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (isMetaKind(line.kind)) {
      rows.push({ kind: "meta", left: null, right: null, metaText: line.content });
      i += 1;
    } else if (isDelKind(line.kind)) {
      const dels: DiffLine[] = [];
      while (i < lines.length && isDelKind(lines[i]!.kind)) dels.push(lines[i++]!);
      const adds: DiffLine[] = [];
      while (i < lines.length && lines[i]!.kind === "add") adds.push(lines[i++]!);
      for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
        rows.push({ kind: "pair", left: dels[k] ?? null, right: adds[k] ?? null });
      }
    } else if (line.kind === "add") {
      rows.push({ kind: "pair", left: null, right: line });
      i += 1;
    } else {
      rows.push({ kind: "pair", left: line, right: line });
      i += 1;
    }
  }
  return rows;
}

export type TreeRow =
  | { kind: "dir"; path: string; name: string; depth: number; collapsed: boolean }
  | { kind: "file"; file: DiffFileSummary; name: string; depth: number };

interface DirNode {
  name: string;
  path: string;
  dirs: Map<string, DirNode>;
  files: DiffFileSummary[];
}

/**
 * The changed files as a folder tree, flattened into the rows to draw. Folders with a single
 * subfolder and no files of their own are merged (`src/lib`), like editors do.
 */
export function buildTreeRows(files: DiffFileSummary[], collapsed: ReadonlySet<string>): TreeRow[] {
  const root: DirNode = { name: "", path: "", dirs: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split("/");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      let next = node.dirs.get(part);
      if (!next) {
        next = { name: part, path: node.path ? `${node.path}/${part}` : part, dirs: new Map(), files: [] };
        node.dirs.set(part, next);
      }
      node = next;
    }
    node.files.push(file);
  }

  const rows: TreeRow[] = [];
  const walk = (node: DirNode, depth: number) => {
    const dirs = [...node.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
    for (let dir of dirs) {
      let name = dir.name;
      while (dir.files.length === 0 && dir.dirs.size === 1) {
        dir = [...dir.dirs.values()][0]!;
        name = `${name}/${dir.name}`;
      }
      const isCollapsed = collapsed.has(dir.path);
      rows.push({ kind: "dir", path: dir.path, name, depth, collapsed: isCollapsed });
      if (!isCollapsed) walk(dir, depth + 1);
    }
    const own = [...node.files].sort((a, b) => a.path.localeCompare(b.path));
    for (const file of own) rows.push({ kind: "file", file, name: splitPath(file.path).name, depth });
  };
  walk(root, 0);
  return rows;
}

export interface FileComments {
  fileLevel: HumanCommentRow[];
  byLine: Map<number, HumanCommentRow[]>;
}

export function commentsForFile(comments: HumanCommentRow[], path: string | null): FileComments {
  const fileLevel: HumanCommentRow[] = [];
  const byLine = new Map<number, HumanCommentRow[]>();
  const p = normalizePath(path);
  if (!p) return { fileLevel, byLine };
  for (const c of comments) {
    if (normalizePath(c.path) !== p) continue;
    if (c.line == null) fileLevel.push(c);
    else byLine.set(c.line, [...(byLine.get(c.line) ?? []), c]);
  }
  return { fileLevel, byLine };
}

export function commentCounts(comments: HumanCommentRow[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const c of comments) {
    const p = normalizePath(c.path);
    if (p) counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  return counts;
}

/** The file `delta` steps from `current` in `order`, clamped to the ends; the first one when none is selected. */
export function stepFile(order: string[], current: string | null, delta: number): string | null {
  if (order.length === 0) return null;
  const idx = current ? order.indexOf(current) : -1;
  if (idx < 0) return order[0]!;
  return order[Math.min(order.length - 1, Math.max(0, idx + delta))]!;
}
