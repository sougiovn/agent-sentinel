import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPaths } from "../src/core/paths.ts";
import type { PrRef } from "../src/core/pr-ref.ts";
import { prId } from "../src/core/pr-ref.ts";
import { Daemon } from "../src/daemon/daemon.ts";
import type { Exec } from "../src/core/exec.ts";
import type { EvalInput } from "../src/evaluator/prompt.ts";
import type { Evaluator, Verdict } from "../src/evaluator/evaluator.ts";
import type { GhClient, GhComment, GhCheck, GhPrView, ListPrsOptions, PrActivity, PrSummary } from "../src/github/gh.ts";
import type { JiraClient, Ticket } from "../src/jira/acli.ts";
import type { Notification } from "../src/notify/notifier.ts";
import { MuxUnavailableError, type CreatePaneOptions, type Multiplexer, type PaneRef } from "../src/mux/mux.ts";

export class FakeGh implements GhClient {
  prs = new Map<string, PrActivity>();
  login = "me";
  failNext = false;
  /** PRs returned by listMyPrs, keyed by whether they were authored by the viewer. */
  searchable: { summary: PrSummary; mine: boolean }[] = [];
  listCalls: ListPrsOptions[] = [];

  /** Adds a PR to both the activity map and the search results. */
  addSearchable(ref: PrRef, title: string, opts: { mine?: boolean; isDraft?: boolean; updatedAt?: string } = {}) {
    this.add(ref, { title });
    this.searchable.push({
      summary: {
        ref,
        title,
        url: `https://${ref.host}/${ref.owner}/${ref.repo}/pull/${ref.number}`,
        isDraft: opts.isDraft ?? false,
        updatedAt: opts.updatedAt ?? "2026-01-01T00:00:00Z",
      },
      mine: opts.mine ?? true,
    });
  }
  async listMyPrs(opts: ListPrsOptions) {
    this.listCalls.push(opts);
    return this.searchable.filter((s) => !opts.onlyMine || s.mine).map((s) => structuredClone(s.summary));
  }

  add(ref: PrRef, patch: Partial<GhPrView> = {}) {
    this.prs.set(prId(ref), {
      view: { state: "OPEN", title: "Test PR", body: "body", headRefOid: "sha1", statusCheckRollup: [], ...patch },
      inlineComments: [],
      conversationComments: [],
      reviews: [],
      reviewThreads: [],
    });
  }
  /** Puts inline comments in one review thread with the given resolution. */
  thread(ref: PrRef, commentIds: number[], isResolved: boolean) {
    const threads = this.get(ref).reviewThreads;
    const existing = threads.find((t) => t.commentIds[0] === commentIds[0]);
    if (existing) Object.assign(existing, { commentIds, isResolved });
    else threads.push({ commentIds, isResolved });
  }
  get(ref: PrRef): PrActivity {
    const a = this.prs.get(prId(ref));
    if (!a) throw new Error(`no such PR ${prId(ref)}`);
    return a;
  }
  comment(ref: PrRef, c: Partial<GhComment> & { id: number }, kind: "inline" | "issue" = "issue") {
    const full: GhComment = { user: { login: "reviewer", type: "User" }, body: "please fix", ...c };
    (kind === "inline" ? this.get(ref).inlineComments : this.get(ref).conversationComments).push(full);
  }
  check(ref: PrRef, c: Partial<GhCheck>) {
    this.get(ref).view.statusCheckRollup!.push({ __typename: "CheckRun", status: "COMPLETED", ...c } as GhCheck);
  }
  async fetchActivity(ref: PrRef) {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("gh boom");
    }
    return structuredClone(this.get(ref));
  }
  async prState(ref: PrRef) {
    return this.get(ref).view.state;
  }
  async viewerLogin() {
    return this.login;
  }
  async failedLog() {
    return "line1\nline2\nError: test failed";
  }
}

export class FakeEvaluator implements Evaluator {
  calls: EvalInput[] = [];
  next: Verdict | Error | ((i: EvalInput) => Verdict) = (i) => ({
    shouldFix: true,
    reason: "needs fix",
    items: i.items.map((x) => x.id),
  });
  async evaluate(input: EvalInput) {
    this.calls.push(structuredClone(input));
    const n = this.next;
    if (n instanceof Error) throw n;
    return typeof n === "function" ? n(input) : n;
  }
}

export class FakeMux implements Multiplexer {
  readonly name = "rex" as const;
  available = true;
  panes = new Map<string, { tab: string; lines: string[]; opts: CreatePaneOptions }>();
  private n = 0;

  async ensureAvailable() {
    if (!this.available) throw new MuxUnavailableError("rex down");
  }
  async paneExists(id: string) {
    return this.panes.has(id);
  }
  async createPane(opts: CreatePaneOptions): Promise<PaneRef> {
    const id = `block:${++this.n}`;
    this.panes.set(id, { tab: "window:1", lines: [], opts });
    if (this.swallowNewPanes) this.swallowing.add(id);
    return { paneId: id, tabId: "window:1", homeId: opts.homeId ?? "session:home" };
  }
  /** Text typed into each pane since its last Enter. */
  typed = new Map<string, string>();
  async typeText(id: string, text: string) {
    this.typed.set(id, (this.typed.get(id) ?? "") + text);
  }
  async pressEnter(id: string) {
    this.panes.get(id)!.lines.push(this.typed.get(id) ?? "");
    this.typed.delete(id);
  }
  /**
   * Screen reads per pane; a new pane's shell shows a prompt unless `slowShell` is set, followed by what
   * was typed. A pane in `swallowing` is stuck in something else reading the keyboard and shows no typing.
   */
  reads = new Map<string, number>();
  slowShell = false;
  swallowing = new Set<string>();
  /** Makes every pane created from now on swallow its input, like a shell startup question. */
  swallowNewPanes = false;
  async readScreen(id: string) {
    this.reads.set(id, (this.reads.get(id) ?? 0) + 1);
    if (this.swallowing.has(id)) return "Trust them? All";
    return `${this.slowShell ? "" : "$ "}${this.typed.get(id) ?? ""}`;
  }
  focused: PaneRef[] = [];
  focusWarning: string | undefined;
  async focusPane(ref: PaneRef) {
    this.focused.push(ref);
    return this.focusWarning;
  }
  allLines() {
    return [...this.panes.values()].flatMap((p) => p.lines);
  }
}

/**
 * git stand-in: every repo has the origin in `origins` (keyed by directory), anything else fails.
 * `worktrees` holds `git worktree list --porcelain` output by directory; a repo without one has only its main worktree.
 */
export function fakeGit(origins: Record<string, string> = {}, worktrees: Record<string, string> = {}): Exec {
  return async (cmd) => {
    const dir = cmd[2]!;
    if (cmd.includes("worktree")) {
      const out = worktrees[dir] ?? (dir in origins ? `worktree ${dir}\nHEAD 0123456789abcdef\nbranch refs/heads/main\n\n` : undefined);
      return out ? { code: 0, stdout: out, stderr: "" } : { code: 128, stdout: "", stderr: "not a git repository" };
    }
    if (cmd.includes("rev-parse")) return { code: dir in origins ? 0 : 128, stdout: "true\n", stderr: "" };
    const o = origins[dir];
    return o ? { code: 0, stdout: `${o}\n`, stderr: "" } : { code: 2, stdout: "", stderr: "no origin" };
  };
}

export class FakeJira implements JiraClient {
  tickets: Ticket[] = [];
  searches: string[] = [];
  transitions: { key: string; status: string }[] = [];
  failSearch: Error | null = null;
  failTransition: Error | null = null;

  add(key: string, patch: Partial<Ticket> = {}) {
    this.tickets.push({
      key,
      summary: `Summary of ${key}`,
      status: "To Do",
      description: `Do the ${key} thing`,
      url: `https://acme.atlassian.net/browse/${key}`,
      ...patch,
    });
  }
  async search(jql: string) {
    this.searches.push(jql);
    if (this.failSearch) throw this.failSearch;
    // Honours the two JQL shapes Sentinel sends: `key IN (...)` and `... status IN (...) ...`.
    const list = (m: RegExpExecArray | null) => (m ? [...m[1]!.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]!.toLowerCase()) : null);
    const keys = list(/^key IN \(([^)]*)\)/.exec(jql));
    const statuses = list(/status IN \(([^)]*)\)/.exec(jql));
    return structuredClone(
      this.tickets.filter((t) => (keys ? keys.includes(t.key.toLowerCase()) : !statuses || statuses.includes(t.status.toLowerCase()))),
    );
  }
  async transition(key: string, status: string) {
    if (this.failTransition) throw this.failTransition;
    this.transitions.push({ key, status });
    const t = this.tickets.find((x) => x.key === key);
    if (t) t.status = status;
  }
}

export function makeDaemon(opts: { now?: () => number; exec?: Exec; failNotifications?: boolean } = {}) {
  const notifications: Notification[] = [];
  const home = mkdtempSync(join(tmpdir(), "sentinel-test-"));
  const paths = getPaths(home);
  const gh = new FakeGh();
  const evaluator = new FakeEvaluator();
  const mux = new FakeMux();
  const jira = new FakeJira();
  const daemon = new Daemon(paths, {
    gh,
    jira,
    evaluator,
    muxFactory: () => mux,
    noTimer: true,
    quiet: true,
    now: opts.now,
    exec: opts.exec ?? fakeGit(),
    sleep: async () => {},
    sendNotification: async (n) => {
      notifications.push(n as Notification);
      if (opts.failNotifications) throw new Error("notifier down");
    },
  });
  return { daemon, gh, evaluator, mux, jira, paths, store: daemon.store, notifications };
}
