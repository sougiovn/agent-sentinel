import { describe, expect, test } from "vitest";
import type { PrListEntry, RepoView, RoutineItemRow, RoutineListEntry } from "../src/daemon/generated/protocol";
import { approvalChoices } from "../src/features/approvals/choices";
import {
  firstSessionId,
  groupSessions,
  isSessionDone,
  linksBySession,
  routineSessionIds,
  sessionBranches,
} from "../src/features/sessions/grouping";
import { room, session } from "./fixtures";

const opt = (option_id: string, kind: string) => ({ option_id, name: option_id, kind });

describe("approvalChoices", () => {
  test("keeps the agent's options and adds no Deny when one rejects", () => {
    const choices = approvalChoices({ options: [opt("a", "allowonce"), opt("aa", "allowalways"), opt("r", "rejectonce")] });
    expect(choices.map((c) => [c.optionId, c.tone])).toEqual([
      ["a", "allow"],
      ["aa", "allow"],
      ["r", "reject"],
    ]);
  });

  test("adds a cancelling Deny when no option rejects", () => {
    const choices = approvalChoices({ options: [opt("a", "allowonce")] });
    expect(choices.at(-1)).toMatchObject({ label: "Deny", optionId: null, tone: "reject" });
  });

  test("never invents an option id: without options only the cancel remains", () => {
    expect(approvalChoices({ options: [] })).toEqual([{ key: "cancel", label: "Deny", optionId: null, tone: "reject" }]);
  });
});

describe("groupSessions", () => {
  const pr = (session_id: string) => ({ id: "o/r#1", session_id, human_open: 0 }) as PrListEntry;
  const item = (session_id: string, status: string) =>
    ({ routine_id: "jira-tickets", item_key: "T-1", session_id, status, dismissed: false }) as RoutineItemRow;

  test("a session is done when exited, or when all its routine items are done and no PR is watched", () => {
    const none = linksBySession([], []);
    expect(isSessionDone(session("a", { status: "exited" }), none)).toBe(true);
    expect(isSessionDone(session("a"), none)).toBe(false);
    expect(isSessionDone(session("a"), linksBySession([], [item("a", "Done")]))).toBe(true);
    expect(isSessionDone(session("a"), linksBySession([pr("a")], [item("a", "Done")]))).toBe(false);
    expect(isSessionDone(session("a"), linksBySession([], [item("a", "Done"), item("a", "In Progress")]))).toBe(false);
  });

  test("groups by folder with rooms, ordered by latest activity", () => {
    const grouped = groupSessions({
      sessions: [
        session("old", { cwd: "/a", updated_at_ms: 1 }),
        session("new", { cwd: "/b", updated_at_ms: 5 }),
        session("mid", { cwd: "/a", updated_at_ms: 3 }),
        session("gone", { cwd: "/a", status: "exited", updated_at_ms: 9 }),
      ],
      rooms: [room("r", { cwd: "/a", updated_at_ms: 4 })],
      links: linksBySession([], []),
    });
    expect(grouped.groups.map((g) => [g.cwd, g.items.map((i) => i.key)])).toEqual([
      ["/b", ["session:new"]],
      ["/a", ["room:r", "session:mid", "session:old"]],
    ]);
    expect(grouped.done.map((s) => s.id)).toEqual(["gone"]);
    expect(firstSessionId(grouped)).toBe("new");
  });

  test("filters on title, folder, agent and branch", () => {
    const sessions = [
      session("a", { title: "Fix login", agent: "claude", updated_at_ms: 1 }),
      session("b", { title: "Other", agent: "codex", worktree_branch: "feat/login", updated_at_ms: 2 }),
    ];
    const ids = (query: string) =>
      groupSessions({ sessions, links: linksBySession([], []), query }).groups.flatMap((g) => g.items.map((i) => i.key));
    expect(ids("login")).toEqual(["session:b", "session:a"]);
    expect(ids("CODEX")).toEqual(["session:b"]);
  });

  test("hides routine-owned sessions from the rail and exposes their ids", () => {
    const routine = {
      id: "nightly",
      session_id: "routine-main",
      recent_runs: [{ id: 1, session_id: "routine-run", session_ids: ["routine-run", "routine-extra"] }],
    } as unknown as RoutineListEntry;
    expect([...routineSessionIds([routine])].sort()).toEqual(["routine-extra", "routine-main", "routine-run"]);
    const sessions = [
      session("normal", { title: "Normal", updated_at_ms: 1 }),
      session("routine-main", { title: "Routine", updated_at_ms: 5 }),
      session("routine-run", { title: "Routine run", status: "exited", updated_at_ms: 6 }),
    ];
    const grouped = groupSessions({
      sessions,
      links: linksBySession([], []),
      routines: [routine],
    });
    expect(grouped.groups.flatMap((g) => g.items.map((i) => i.key))).toEqual(["session:normal"]);
    expect(grouped.done).toEqual([]);
  });

  test("collects branches from the session worktree and worktrees linked by its PRs", () => {
    const prs = [
      { id: "o/r#1", session_id: "a" },
      { id: "o/r#2", session_id: "a" },
    ] as PrListEntry[];
    const repoView = {
      roots: ["/work"],
      repos: [
        {
          path: "/work/repo",
          root: "/work",
          worktrees: [
            { path: "/work/repo/.wt/a", branch: "feat/a", main: false, locked: false, prunable: false, prs: ["o/r#1"], items: [] },
            { path: "/work/repo/.wt/b", branch: "feat/b", main: false, locked: false, prunable: false, prs: ["o/r#2"], items: [] },
            { path: "/work/repo/.wt/other", branch: "feat/other", main: false, locked: false, prunable: false, prs: ["o/r#9"], items: [] },
          ],
        },
      ],
    } as unknown as RepoView;
    expect(sessionBranches(session("a", { worktree_branch: "feat/current", worktree_path: "/work/repo/.wt/b" }), prs, repoView)).toEqual([
      "feat/current",
      "feat/a",
      "feat/b",
    ]);
    expect(sessionBranches(session("a", { worktree_branch: "feat/current" }), [], repoView)).toEqual(["feat/current"]);
  });
});
