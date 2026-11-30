import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { DiffFileSummary, DiffScope } from "../src/daemon/generated/protocol";
import { DiffView, type DiffViewProps } from "../src/features/diff/DiffView";
import { buildSplitRows, buildTreeRows, stepFile } from "../src/features/diff/model";
import {
  $,
  $$,
  buttonByText,
  file,
  fileDetail,
  installSockets,
  key,
  mountWithDaemon,
  summary,
  tap,
  type Harness,
  type RecordedRequest,
} from "./helpers-diff-terminal";

const wide = window.innerWidth >= 1024;

const FILES: Record<DiffScope, DiffFileSummary[]> = {
  working: [file("a.ts"), file("src/b.ts", { status: "added", staged: true, unstaged: false, additions: 3, deletions: 0 })],
  staged: [file("src/b.ts", { status: "added", staged: true, unstaged: false })],
  branch: [file("a.ts"), file("src/b.ts"), file("src/lib/c.ts")],
};

let harness: Harness | undefined;

function mountDiff(props: DiffViewProps, files: Record<DiffScope, DiffFileSummary[]> = FILES) {
  const handle = (req: RecordedRequest) => {
    const scope = (req.query.scope ?? "working") as DiffScope;
    if (req.path.endsWith("/diff/file")) {
      const f = files[scope].find((x) => x.path === req.query.path) ?? file(req.query.path!);
      return fileDetail(f);
    }
    if (req.path.endsWith("/diff")) return summary(files[scope], { scope });
    if (req.path === "/api/git/stage" || req.path === "/api/git/unstage") return { ok: true };
    return undefined;
  };
  harness = mountWithDaemon(() => <DiffView {...props} />, { handle });
  return harness;
}

const diffRequests = (path: string) => harness!.requests.filter((r) => r.method === "GET" && r.path === path);

async function fileRows(count: number) {
  await vi.waitFor(() => expect($$("[data-diff-file]")).toHaveLength(count));
}

beforeEach(installSockets);

afterEach(() => {
  harness?.dispose();
  harness = undefined;
  vi.unstubAllGlobals();
  history.replaceState(null, "", location.pathname + location.search);
});

describe("diff model", () => {
  test("pairs deletions with the additions after them", () => {
    const rows = buildSplitRows(fileDetail(file("x")).hunks[0]!.lines);
    expect(rows.map((r) => [r.left?.content ?? null, r.right?.content ?? null])).toEqual([
      ["same", "same"],
      ["old x", "new x"],
    ]);
  });

  test("the tree merges single-folder chains and hides collapsed folders", () => {
    const files = [file("README.md"), file("src/lib/a.ts"), file("src/lib/b.ts")];
    expect(buildTreeRows(files, new Set()).map((r) => (r.kind === "dir" ? `${r.name}/` : r.name))).toEqual([
      "src/lib/",
      "a.ts",
      "b.ts",
      "README.md",
    ]);
    expect(buildTreeRows(files, new Set(["src/lib"])).map((r) => r.kind)).toEqual(["dir", "file"]);
  });

  test("stepping clamps at the ends", () => {
    expect(stepFile(["a", "b"], "b", 1)).toBe("b");
    expect(stepFile(["a", "b"], null, 1)).toBe("a");
    expect(stepFile(["a", "b"], "a", 1)).toBe("b");
  });
});

describe("DiffView", () => {
  test("lists the changed files and renders the open file's hunks", async () => {
    mountDiff({ sessionId: "s1", cwd: "/repo" });
    await fileRows(2);
    expect(diffRequests("/api/sessions/s1/diff")[0]!.query).toEqual({ scope: "working" });
    expect($("[data-diff-totals]")!.textContent).toContain("+4");

    if (!wide) tap($('[data-diff-file="a.ts"]'));
    await vi.waitFor(() => expect($$("[data-diff-hunk]")).toHaveLength(1));
    expect($('[data-diff-file-pane="a.ts"]')).not.toBeNull();
    expect($$("[data-diff-line]").map((l) => l.dataset.diffLine)).toEqual(["context", "delete", "add"]);
    expect($("[data-diff-hunk]")!.textContent).toContain("new a.ts");
    expect(diffRequests("/api/sessions/s1/diff/file").at(-1)!.query).toEqual({ scope: "working", path: "a.ts" });
  });

  test("switching scope asks for that scope", async () => {
    mountDiff({ sessionId: "s1" });
    await fileRows(2);
    tap($('[data-diff-scope="staged"]'));
    await fileRows(1);
    expect(diffRequests("/api/sessions/s1/diff").at(-1)!.query).toEqual({ scope: "staged" });
    expect($('[data-diff-scope="staged"]')!.getAttribute("aria-pressed")).toBe("true");
  });

  test("a repo diff by folder goes through the git endpoints", async () => {
    mountDiff({ cwd: "/repo", scope: "branch" });
    await fileRows(3);
    expect(diffRequests("/api/git/diff")[0]!.query).toEqual({ cwd: "/repo", scope: "branch" });
    expect(diffRequests("/api/sessions/s1/diff")).toHaveLength(0);
  });

  test("stage and unstage call the daemon, then reload", async () => {
    mountDiff({ sessionId: "s1", cwd: "/repo" });
    await fileRows(2);
    const before = diffRequests("/api/sessions/s1/diff").length;

    tap($('[data-diff-file="a.ts"] [data-diff-stage="a.ts"]'));
    await vi.waitFor(() =>
      expect(harness!.requests.filter((r) => r.path === "/api/git/stage").map((r) => r.body)).toEqual([{ cwd: "/repo", path: "a.ts" }]),
    );
    await vi.waitFor(() => expect(diffRequests("/api/sessions/s1/diff").length).toBe(before + 1));

    // A staged-only file offers unstage in the working tree, but not stage.
    expect($('[data-diff-file="src/b.ts"] [data-diff-stage]')).toBeNull();
    tap($('[data-diff-file="src/b.ts"] [data-diff-unstage="src/b.ts"]'));
    await vi.waitFor(() =>
      expect(harness!.requests.filter((r) => r.path === "/api/git/unstage").map((r) => r.body)).toEqual([
        { cwd: "/repo", path: "src/b.ts" },
      ]),
    );
    await vi.waitFor(() => expect(diffRequests("/api/sessions/s1/diff").length).toBe(before + 2));
  });

  test("the branch scope offers no staging", async () => {
    mountDiff({ sessionId: "s1", scope: "branch" });
    await fileRows(3);
    expect($$("[data-diff-stage], [data-diff-unstage]")).toHaveLength(0);
  });

  test("the tree view groups files by folder", async () => {
    mountDiff({ sessionId: "s1", scope: "branch" });
    await fileRows(3);
    tap($('[data-diff-list-mode="tree"]'));
    await vi.waitFor(() => expect($('[data-diff-dir="src"]')).not.toBeNull());
    tap($('[data-diff-dir="src"]'));
    await fileRows(1);
  });

  test("a bumped refreshTick reloads", async () => {
    const { createSignal } = await import("solid-js");
    const [tick, setTick] = createSignal(0);
    harness = mountWithDaemon(() => <DiffView sessionId="s1" refreshTick={tick()} />, {
      handle: (req) => (req.path.endsWith("/diff") ? summary(FILES.working) : req.path.endsWith("/file") ? fileDetail(FILES.working[0]!) : undefined),
    });
    await fileRows(2);
    const before = diffRequests("/api/sessions/s1/diff").length;
    setTick(1);
    await vi.waitFor(() => expect(diffRequests("/api/sessions/s1/diff").length).toBe(before + 1));
  });

  test.skipIf(!wide)("j/k and the arrow keys move through the files", async () => {
    mountDiff({ sessionId: "s1" });
    await fileRows(2);
    await vi.waitFor(() => expect($('[data-diff-file="a.ts"]')!.dataset.selected).toBe("true"));

    key("j");
    await vi.waitFor(() => expect($('[data-diff-file="src/b.ts"]')!.dataset.selected).toBe("true"));
    await vi.waitFor(() => expect($('[data-diff-file-pane="src/b.ts"]')).not.toBeNull());
    key("j");
    expect($('[data-diff-file="src/b.ts"]')!.dataset.selected).toBe("true");
    key("k");
    await vi.waitFor(() => expect($('[data-diff-file="a.ts"]')!.dataset.selected).toBe("true"));

    // Arrows only while focus is in the file list, so they still scroll the hunks elsewhere.
    key("ArrowDown");
    expect($('[data-diff-file="a.ts"]')!.dataset.selected).toBe("true");
    key("ArrowDown", $('[data-diff-file-list] [role="listbox"]')!);
    await vi.waitFor(() => expect($('[data-diff-file="src/b.ts"]')!.dataset.selected).toBe("true"));
  });

  test.skipIf(!wide)("wide screens show the list and the file side by side, with a split layout", async () => {
    mountDiff({ sessionId: "s1" });
    await fileRows(2);
    expect($('[data-split="side-by-side"]')).not.toBeNull();
    await vi.waitFor(() => expect($$("[data-diff-hunk]")).toHaveLength(1));
    tap($('[data-diff-layout="split"]'));
    await vi.waitFor(() => expect($$("[data-diff-split-row]")).toHaveLength(2));
  });

  test.skipIf(wide)("narrow screens push the file over the list and go back", async () => {
    mountDiff({ sessionId: "s1" });
    await fileRows(2);
    expect($('[data-split="stacked"]')).not.toBeNull();
    expect($("[data-split-detail]")).toBeNull();
    expect(diffRequests("/api/sessions/s1/diff/file")).toHaveLength(0);
    expect($("[data-diff-layout]")).toBeNull();

    tap($('[data-diff-file="src/b.ts"]'));
    await vi.waitFor(() => expect($('[data-split-detail] [data-diff-file-pane="src/b.ts"] [data-diff-hunk]')).not.toBeNull());
    expect(buttonByText("Unstage")).not.toBeNull();

    tap($("[data-diff-back]"));
    await vi.waitFor(() => expect($("[data-split-detail]")).toBeNull());
    expect($$("[data-diff-file]")).toHaveLength(2);
  });

  test.skipIf(wide)("j/k do nothing on narrow screens", async () => {
    mountDiff({ sessionId: "s1" });
    await fileRows(2);
    key("j");
    expect($("[data-split-detail]")).toBeNull();
    expect($$('[data-diff-file][data-selected="true"]')).toHaveLength(0);
  });
});
