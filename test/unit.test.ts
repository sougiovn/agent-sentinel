import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultConfig, loadConfig, parseConfig, saveConfig } from "../src/core/config.ts";
import { parsePrRef, prId } from "../src/core/pr-ref.ts";
import { detectAgent, hookSessionId, hookStopActive } from "../src/cli/detect.ts";
import { draftState, formatHumanComments, formatList, humanCommentLocation, mergeLabel, prGroup, prLabel, prLine, sortByGroup } from "../src/cli/format.ts";
import type { HumanCommentRow } from "../src/core/types.ts";
import { DaemonUnavailableError, type Client } from "../src/cli/client.ts";
import { stopDaemon } from "../src/cli/daemon-control.ts";
import { ClaudeEvaluator, EvaluatorError, evaluatorArgs, scrubbedAgentEnv } from "../src/evaluator/evaluator.ts";
import { renderFixPrompt, rexNamingNote } from "../src/evaluator/prompt.ts";
import { humanItems, newItems, normalize, resolvedInlineIds } from "../src/github/snapshot.ts";
import { claudeHookSettings, launchCommand, sq, writeClaudeHookSettings } from "../src/spawn/launcher.ts";
import { getPaths } from "../src/core/paths.ts";
import { cycleEnum, FIELDS, filterFields, fullLabel, parseValue, SECTIONS, settingsRows } from "../src/tui/settings.ts";
import { DEFAULT_THEME, loadTheme, parseTheme, saveTheme, statusColor } from "../src/tui/theme.ts";
import { fakeGit } from "./fakes.ts";
import { claudeConfigFile, dismissTrustAlert, isDirTrusted, trustAlertDismissed } from "../src/core/claude-trust.ts";
import type { Exec } from "../src/core/exec.ts";
import { Store } from "../src/core/db.ts";
import { clipLabel, RexMux } from "../src/mux/rex.ts";
import { runInShell, ShellNotReadyError, waitForShell, type CreatePaneOptions, type Multiplexer } from "../src/mux/mux.ts";
import { GhCli } from "../src/github/gh.ts";
import { normalizeRemote, RepoLocator } from "../src/core/repo-locate.ts";
import { linkWorktrees, listRepos, namesTicket, parseWorktreeList } from "../src/core/worktrees.ts";
import { filterRepos, tilde } from "../src/tui/repo-labels.ts";
import { filterHints, fitHints } from "../src/tui/shortcuts.ts";
import type { MyPr } from "../src/daemon/protocol.ts";
import { filterPrs } from "../src/tui/pr-filter.ts";

describe("pr-ref", () => {
  test("parses URLs and short forms", () => {
    expect(prId(parsePrRef("https://github.com/acme/web/pull/42"))).toBe("github.com/acme/web#42");
    expect(prId(parsePrRef("https://github.com/acme/web/pull/42/files?x=1"))).toBe("github.com/acme/web#42");
    expect(prId(parsePrRef("acme/web#7"))).toBe("github.com/acme/web#7");
    expect(prId(parsePrRef("ghe.corp.io/acme/web#7"))).toBe("ghe.corp.io/acme/web#7");
    expect(prId(parsePrRef("https://GHE.corp.io/a/b/pull/1"))).toBe("ghe.corp.io/a/b#1");
  });
  test("rejects garbage", () => {
    expect(() => parsePrRef("not a pr")).toThrow();
    expect(() => parsePrRef("acme/web/42")).toThrow();
  });
});

describe("config", () => {
  test("defaults", () => {
    const c = defaultConfig();
    expect(c.multiplexer).toBe("rex");
    expect(c.pollIntervalSec).toBe(300);
    expect(c.evaluator.model).toBe("sonnet");
    expect(c.evaluator.maxBudgetUsd).toBe(0);
    expect(c.spawn.layout).toBe("sentinel-tab");
    expect(c.spawn.maxPanesPerTab).toBe(4);
    expect(c.spawn.maxConcurrent).toBe(0);
    expect(c.spawn.busyTimeoutMin).toBe(60);
    expect(c.agents.claude.args).toEqual([]);
  });
  test("partial config is filled with defaults", () => {
    const r = parseConfig(JSON.stringify({ multiplexer: "herdr", spawn: { maxPanesPerTab: 2 } }));
    expect(r.ok && r.config.multiplexer).toBe("herdr");
    expect(r.ok && r.config.spawn.maxPanesPerTab).toBe(2);
    expect(r.ok && r.config.spawn.busyTimeoutMin).toBe(60);
  });
  test("invalid JSON and invalid values are reported", () => {
    expect(parseConfig("{nope").ok).toBe(false);
    expect(parseConfig(JSON.stringify({ multiplexer: "tmux" })).ok).toBe(false);
  });
  test("load creates file; save round-trips", () => {
    const dir = mkdtempSync(join(tmpdir(), "cfg-"));
    const p = join(dir, "config.json");
    expect(loadConfig(p).ok).toBe(true);
    const c = defaultConfig();
    c.pollIntervalSec = 60;
    saveConfig(p, c);
    const r = loadConfig(p);
    expect(r.ok && r.config.pollIntervalSec).toBe(60);
    writeFileSync(p, "{bad");
    expect(loadConfig(p).ok).toBe(false);
  });
});

describe("theme", () => {
  test("load creates a full default theme file", () => {
    const p = join(mkdtempSync(join(tmpdir(), "theme-")), "theme.json");
    const r = loadTheme(p);
    expect(r.ok && r.theme.accent).toBe("#2ecc71");
    const saved = JSON.parse(readFileSync(p, "utf8"));
    expect(saved.text).toBe("#ecf0f1");
    expect(saved.selectionBackground).toBe("#2c3e50");
    expect(saved.statuses.in_review).toBe("#2ecc71");
  });
  test("partial theme falls back to defaults and merges status colours", () => {
    const r = parseTheme(JSON.stringify({ accent: "#ff00ff", statuses: { in_review: "#123456" } }));
    expect(r.ok && r.theme.accent).toBe("#ff00ff");
    expect(r.ok && r.theme.text).toBe(DEFAULT_THEME.text);
    expect(r.ok && r.theme.statuses.in_review).toBe("#123456");
    expect(r.ok && r.theme.statuses.error).toBe("#e74c3c");
  });
  test("invalid colours and unknown keys are reported", () => {
    expect(parseTheme("{nope").ok).toBe(false);
    expect(parseTheme(JSON.stringify({ accent: "not a colour" })).ok).toBe(false);
    expect(parseTheme(JSON.stringify({ accent: "#ff00ff", accentt: "#ffffff" })).ok).toBe(false);
  });
  test("status colours fall back to the text colour", () => {
    expect(statusColor(DEFAULT_THEME, "in_review")).toBe("#2ecc71");
    expect(statusColor(DEFAULT_THEME, "done")).toBe("#27ae60");
    expect(statusColor(DEFAULT_THEME, "unknown")).toBe(DEFAULT_THEME.text);
    expect(statusColor({ ...DEFAULT_THEME, statuses: {} }, "in_review")).toBe(DEFAULT_THEME.text);
  });
  test("save round-trips and rejects invalid values", () => {
    const p = join(mkdtempSync(join(tmpdir(), "theme-")), "theme.json");
    saveTheme(p, { ...DEFAULT_THEME, accent: "red" });
    const r = loadTheme(p);
    expect(r.ok && r.theme.accent).toBe("red");
    expect(() => saveTheme(p, { ...DEFAULT_THEME, accent: "nope!" })).toThrow();
  });
});

describe("snapshot", () => {
  const activity = {
    view: {
      state: "OPEN" as const,
      title: "t",
      body: "b",
      headRefOid: "abc",
      statusCheckRollup: [
        { __typename: "CheckRun" as const, name: "test", workflowName: "CI", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/a/b/actions/runs/99/job/1" },
        { __typename: "CheckRun" as const, name: "lint", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "u2" },
        { __typename: "CheckRun" as const, name: "slow", status: "IN_PROGRESS", conclusion: null },
        { __typename: "StatusContext" as const, context: "ci/legacy", state: "ERROR", targetUrl: "u3" },
      ],
    },
    inlineComments: [{ id: 1, user: { login: "coderabbitai[bot]", type: "Bot" }, body: "fix", path: "a.ts", line: 3 }],
    conversationComments: [{ id: 2, user: { login: "Me", type: "User" }, body: "self" }],
    reviews: [
      { id: 3, user: { login: "bob", type: "User" }, body: "", state: "COMMENTED" },
      { id: 4, user: { login: "bob", type: "User" }, body: "changes pls", state: "CHANGES_REQUESTED" },
    ],
    reviewThreads: [{ isResolved: true, commentIds: [1] }],
  };
  const opts = { ignoredAuthors: new Set(["me"]), failingConclusions: new Set(["FAILURE", "ERROR"]) };

  test("normalizes and filters", () => {
    const items = normalize(activity);
    const fresh = newItems(items, new Set(), opts);
    const ids = fresh.map((i) => i.id);
    expect(ids).toContain("inline:1");
    expect(ids).toContain("review:4");
    expect(ids).not.toContain("review:3"); // empty body
    expect(ids).not.toContain("issue:2"); // ignored author, case-insensitive
    expect(ids).toContain("check:CI / test:https://github.com/a/b/actions/runs/99/job/1");
    expect(ids).toContain("status:ci/legacy:abc");
    expect(ids.some((i) => i.includes("lint") || i.includes("slow"))).toBe(false);
    expect(fresh.find((i) => i.kind === "check" && i.checkName === "CI / test")?.runId).toBe("99");
  });
  test("seen items are excluded", () => {
    const items = normalize(activity);
    expect(newItems(items, new Set(items.map((i) => i.id)), opts)).toEqual([]);
  });
  test("human items skip bots, ignored authors and checks", () => {
    expect(humanItems(normalize(activity), opts).map((i) => i.id)).toEqual(["review:4"]);
  });
  test("resolved inline ids come from review threads", () => {
    expect([...resolvedInlineIds(activity)]).toEqual(["inline:1"]);
  });
  test("a conflict is an item keyed by head SHA, only when GitHub says CONFLICTING", () => {
    const withMerge = (mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN") => ({
      ...activity,
      view: { ...activity.view, mergeable, baseRefName: "main" },
    });
    const conflict = normalize(withMerge("CONFLICTING")).find((i) => i.kind === "merge_conflict");
    expect(conflict).toMatchObject({ id: "conflict:abc", baseRef: "main" });
    expect(newItems([conflict!], new Set(), opts)).toHaveLength(1);
    expect(humanItems(normalize(withMerge("CONFLICTING")), opts).map((i) => i.id)).toEqual(["review:4"]);
    for (const m of ["MERGEABLE", "UNKNOWN"] as const) {
      expect(normalize(withMerge(m)).some((i) => i.kind === "merge_conflict")).toBe(false);
    }
  });
});

describe("launcher", () => {
  const paths = getPaths(mkdtempSync(join(tmpdir(), "launch-")));
  test("shell quoting", () => {
    expect(sq("it's")).toBe(`'it'\\''s'`);
  });
  test("claude launch command", () => {
    const cfg = defaultConfig();
    cfg.agents.claude.args = ["--permission-mode", "acceptEdits"];
    const cmd = launchCommand({ agent: "claude", sessionId: "s-1", cwd: "/w/my repo", promptFile: "/p/f.md" }, cfg, paths, ["/bin/sentinel"]);
    expect(cmd).toStartWith(`cd '/w/my repo' && 'claude' --resume 's-1' --settings `);
    expect(cmd).toContain(`'--permission-mode' 'acceptEdits'`);
    expect(cmd).toEndWith(`"$(cat '/p/f.md')"`);
  });
  test("claude prompt is never swallowed by the variadic --add-dir", () => {
    const cmd = launchCommand({ agent: "claude", sessionId: "s-1", cwd: "/w", promptFile: "/p/f.md", newSession: true }, defaultConfig(), paths, ["/bin/sentinel"]);
    expect(cmd).toMatch(/--add-dir '[^']+' -- "\$\(cat '\/p\/f\.md'\)"$/);
  });
  test("without a prompt file the agent just opens the session", () => {
    const claude = launchCommand({ agent: "claude", sessionId: "s-1", cwd: "/w" }, defaultConfig(), paths, ["/bin/sentinel"]);
    expect(claude).toStartWith(`cd '/w' && 'claude' --resume 's-1' `);
    expect(claude).not.toContain(" -- ");
    expect(claude).not.toContain("$(cat");
    const codex = launchCommand({ agent: "codex", sessionId: "t-1", cwd: "/w" }, defaultConfig(), paths, ["/bin/sentinel"]);
    expect(codex).toEndWith(`'t-1'`);
  });
  test("codex launch command", () => {
    const cmd = launchCommand({ agent: "codex", sessionId: "t-1", cwd: "/w", promptFile: "/p/f.md" }, defaultConfig(), paths, ["/bin/sentinel"]);
    expect(cmd).toStartWith(`cd '/w' && 'codex' resume '-c' `);
    expect(cmd).toContain(`'t-1' "$(cat '/p/f.md')"`);
  });
  test("claude hook settings", () => {
    const s = claudeHookSettings(["/bin/sentinel"], "/h/sentinel.sock");
    expect(s.hooks.Stop[0]!.hooks[0]!.command).toBe("'/bin/sentinel' hook idle");
    expect(s.hooks.UserPromptSubmit[0]!.hooks[0]!.command).toBe("'/bin/sentinel' hook busy");
    expect(s.hooks.SessionEnd[0]!.hooks[0]!.command).toBe("'/bin/sentinel' hook exit");
    expect(s.sandbox.network.allowUnixSockets).toEqual(["/h/sentinel.sock"]);
  });
  test("the settings file passed to launched sessions lets their sandbox reach this daemon's socket", () => {
    const home = getPaths(mkdtempSync(join(tmpdir(), "hooks-")));
    const written = JSON.parse(readFileSync(writeClaudeHookSettings(home, ["/bin/sentinel"]), "utf8"));
    expect(written.sandbox.network.allowUnixSockets).toEqual([home.socket]);
    expect(launchCommand({ agent: "claude", sessionId: "s", cwd: "/w", promptFile: "/p.md" }, defaultConfig(), home, ["/bin/sentinel"])).toContain(
      `--settings '${join(home.hooksDir, "claude-settings.json")}'`,
    );
  });
});

describe("claude trust", () => {
  const file = (projects: Record<string, unknown>) => {
    const f = join(mkdtempSync(join(tmpdir(), "trust-")), ".claude.json");
    writeFileSync(f, JSON.stringify({ projects }));
    return f;
  };
  test("a directory is trusted when it or an ancestor accepted the trust dialog", () => {
    const f = file({ "/h": { hasTrustDialogAccepted: false }, "/h/.config/sentinel": { hasTrustDialogAccepted: true } });
    expect(isDirTrusted("/h/.config/sentinel/prompts", f)).toBe(true);
    expect(isDirTrusted("/h/.config/sentinel", f)).toBe(true);
    expect(isDirTrusted("/h/.config", f)).toBe(false);
    expect(isDirTrusted("/elsewhere", f)).toBe(false);
  });
  test("a missing or broken state file means not trusted", () => {
    expect(isDirTrusted("/h", "/does/not/exist.json")).toBe(false);
    const f = join(mkdtempSync(join(tmpdir(), "trust-")), ".claude.json");
    writeFileSync(f, "{oops");
    expect(isDirTrusted("/h", f)).toBe(false);
  });
  test("CLAUDE_CONFIG_DIR moves Claude Code's state file", () => {
    expect(claudeConfigFile({ CLAUDE_CONFIG_DIR: "/c" })).toBe("/c/.claude.json");
    expect(claudeConfigFile({})).toEndWith("/.claude.json");
  });
  test("dismissing the alert is remembered", () => {
    const f = join(mkdtempSync(join(tmpdir(), "setup-")), "setup.json");
    expect(trustAlertDismissed(f)).toBe(false);
    dismissTrustAlert(f);
    expect(trustAlertDismissed(f)).toBe(true);
  });
});

describe("evaluator args", () => {
  test("budget flag only when > 0", () => {
    expect(evaluatorArgs({ model: "sonnet", maxBudgetUsd: 0, cwd: "/" })).not.toContain("--max-budget-usd");
    const a = evaluatorArgs({ model: "sonnet", maxBudgetUsd: 0.1, cwd: "/" });
    expect(a[a.indexOf("--max-budget-usd") + 1]).toBe("0.1");
    expect(a).toContain("--no-session-persistence");
  });
  test("reads the verdict from a plain result or a verbose message array", async () => {
    const result = {
      type: "result",
      is_error: false,
      subtype: "success",
      structured_output: { shouldFix: true, reason: "fix it", items: ["issue:1"] },
    };
    const input = { prUrl: "https://x/1", title: "t", body: "", items: [] };
    for (const stdout of [JSON.stringify(result), JSON.stringify([{ type: "system" }, { type: "assistant" }, result])]) {
      const ev = new ClaudeEvaluator(
        () => ({ model: "sonnet", maxBudgetUsd: 0, cwd: "/" }),
        async () => ({ code: 0, stdout, stderr: "" }),
      );
      expect(await ev.evaluate(input)).toEqual({ shouldFix: true, reason: "fix it", items: ["issue:1"], costUsd: undefined });
    }
  });
  test("verbose array with no result message is an evaluator failure", async () => {
    const ev = new ClaudeEvaluator(
      () => ({ model: "sonnet", maxBudgetUsd: 0, cwd: "/" }),
      async () => ({ code: 0, stdout: JSON.stringify([{ type: "system" }]), stderr: "" }),
    );
    await expect(ev.evaluate({ prUrl: "https://x/1", title: "t", body: "", items: [] })).rejects.toThrow("Evaluator failed");
  });
  test("a failed run still reports what it cost", async () => {
    const ev = new ClaudeEvaluator(
      () => ({ model: "sonnet", maxBudgetUsd: 0.1, cwd: "/" }),
      async () => ({ code: 1, stdout: JSON.stringify({ type: "result", is_error: true, subtype: "error_max_budget_usd", total_cost_usd: 0.12 }), stderr: "" }),
    );
    const err = await ev.evaluate({ prUrl: "https://x/1", title: "t", body: "", items: [] }).catch((e) => e);
    expect(err).toBeInstanceOf(EvaluatorError);
    expect(err.costUsd).toBe(0.12);
  });
  test("scrubs inherited agent env but keeps auth", () => {
    const out = scrubbedAgentEnv({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "x", CLAUDE_CODE_OAUTH_TOKEN: "t", PATH: "/bin" });
    expect(Object.keys(out).sort()).toEqual(["CLAUDECODE", "CLAUDE_CODE_SESSION_ID"]);
  });
});

describe("prompt", () => {
  test("fix template renders per PR", () => {
    const text = renderFixPrompt("PR {{prUrl}} because {{reason}}\n{{items}}", [
      { prUrl: "https://x/1", reason: "r1", items: [{ id: "issue:1", kind: "conversation_comment", author: "bot[bot]", authorType: "Bot", body: "hello" }] },
      { prUrl: "https://x/2", reason: "r2", items: [{ id: "check:a", kind: "check", checkName: "a", conclusion: "FAILURE" }] },
    ]);
    expect(text).toContain("PR https://x/1 because r1");
    expect(text).toContain("user.login=bot[bot] user.type=Bot (bot)");
    expect(text).toContain("PR https://x/2 because r2");
    expect(text).toContain("Failed check: a (FAILURE)");
  });
  test("a merge conflict names the base branch and how to resolve it", () => {
    const text = renderFixPrompt("{{items}}", [
      { prUrl: "u", reason: "r", items: [{ id: "conflict:abc", kind: "merge_conflict", baseRef: "main" }] },
    ]);
    expect(text).toContain("[conflict:abc] Merge conflict with `main`");
    expect(text).toContain("resolve the conflicts, run the tests, and push");
    expect(text).not.toContain("Author:");
  });
});

describe("detect", () => {
  test("claude / codex / none", () => {
    expect(detectAgent({ CLAUDE_CODE_SESSION_ID: "c1" }, "/w")).toEqual({ agent: "claude", sessionId: "c1", cwd: "/w" });
    expect(detectAgent({ CODEX_THREAD_ID: "x1" }, "/w")).toEqual({ agent: "codex", sessionId: "x1", cwd: "/w" });
    expect(detectAgent({}, "/w")).toEqual({ cwd: "/w" });
  });
  test("hook session id", () => {
    expect(hookSessionId('{"session_id":"abc"}', {})).toBe("abc");
    expect(hookSessionId("", { CODEX_THREAD_ID: "t" })).toBe("t");
  });
  test("stop_hook_active", () => {
    expect(hookStopActive('{"session_id":"abc","stop_hook_active":true}')).toBe(true);
    expect(hookStopActive('{"session_id":"abc","stop_hook_active":false}')).toBe(false);
    expect(hookStopActive('{"session_id":"abc"}')).toBe(false);
    expect(hookStopActive("not json")).toBe(false);
  });
});

describe("human comment formatting", () => {
  const row = (patch: Partial<HumanCommentRow> = {}): HumanCommentRow => ({
    pr_id: "github.com/a/b#1",
    item_id: "issue:1",
    kind: "conversation_comment",
    author: "alice",
    body: "Why?",
    url: "https://github.com/a/b/pull/1#issuecomment-1",
    path: null,
    line: null,
    created_at: null,
    first_seen_at: 1,
    gh_resolved: 0,
    resolved_at: null,
    delivered_at: null,
    delivered_session: null,
    draft_requested_at: null,
    draft_summary: null,
    draft_change: null,
    draft_reply: null,
    draft_at: null,
    draft_by: null,
    ...patch,
  });

  test("draft state", () => {
    expect(draftState(row(), false)).toBe("not sent");
    expect(draftState(row({ delivered_at: 5 }), true)).toBe("waiting");
    expect(draftState(row({ delivered_at: 5 }), false)).toBe("no draft");
    expect(draftState(row({ delivered_at: 5, draft_at: 6, draft_reply: "Done." }), false)).toBe("drafted");
    expect(draftState(row({ draft_at: 6, draft_reply: "Done.", resolved_at: 7 }), false)).toBe("resolved");
    expect(draftState(row({ gh_resolved: 1 }), false)).toBe("resolved");
  });

  test("location and CLI listing", () => {
    expect(humanCommentLocation(row({ kind: "inline_comment", path: "a.ts", line: 3 }))).toBe("a.ts:3");
    expect(humanCommentLocation(row({ kind: "review" }))).toBe("review");
    expect(humanCommentLocation(row())).toBe("conversation");
    expect(formatHumanComments([])).toBe("No human comments.");
    const out = formatHumanComments([row({ draft_summary: "Asks why", draft_change: "Nothing", draft_reply: "Because.", draft_at: 2 })]);
    expect(out).toContain("[issue:1] @alice · conversation · drafted");
    expect(out).toContain("About: Asks why");
    expect(out).toContain("Reply: Because.");
  });

  test("list shows open human comments", () => {
    const pr = {
      id: "github.com/a/b#1",
      url: "u",
      agent: "claude" as const,
      session_id: "sess-123456",
      cwd: "/r",
      registered_at: 1,
      last_checked_at: null,
      last_status: "no_changes" as const,
      last_reason: null,
      title: "t",
      mergeable: "CONFLICTING",
      base_ref: "main",
      eval_cost_usd: 0,
      eval_count: 0,
      session: null,
      humanOpen: 2,
    };
    const [head, line] = formatList([pr]).split("\n");
    expect(head).toContain("HUMAN");
    expect(line!.split(/\s{2,}/)).toContain("2");
    expect(head).toContain("MERGE");
    expect(line!.split(/\s{2,}/)).toContain("conflict");
    expect(mergeLabel({ mergeable: "MERGEABLE" })).toBe("ok");
    expect(mergeLabel({ mergeable: null })).toBe("-");
  });
});

describe("tui settings", () => {
  test("parse and cycle", () => {
    const interval = FIELDS.find((f) => f.key === "pollIntervalSec")!;
    expect(parseValue(interval, "60")).toBe(60);
    expect(() => parseValue(interval, "1.5")).toThrow();
    const authors = FIELDS.find((f) => f.key === "ignoredAuthors")!;
    expect(parseValue(authors, "@me, bot ,")).toEqual(["@me", "bot"]);
    const mux = FIELDS.find((f) => f.key === "multiplexer")!;
    expect(cycleEnum(mux, defaultConfig())).toBe("herdr");
  });
});

describe("new sessions", () => {
  const paths = getPaths(mkdtempSync(join(tmpdir(), "launch-")));
  const self = ["/bin/sentinel"];
  test("claude starts a new session with --session-id and passes model/effort", () => {
    const cmd = launchCommand(
      { agent: "claude", sessionId: "u-1", cwd: "/w", promptFile: "/p/f.md", newSession: true, model: "opus", effort: "high" },
      defaultConfig(),
      paths,
      self,
    );
    expect(cmd).toContain(`--session-id 'u-1'`);
    expect(cmd).not.toContain("--resume");
    expect(cmd).toContain(`'--model' 'opus' '--effort' 'high'`);
  });
  test("resume keeps model/effort; default omits the flags", () => {
    const base = { agent: "claude" as const, sessionId: "u-1", cwd: "/w", promptFile: "/p/f.md" };
    expect(launchCommand({ ...base, model: "sonnet", effort: "low" }, defaultConfig(), paths, self)).toContain(
      `--resume 'u-1' --settings`,
    );
    const dflt = launchCommand({ ...base, model: "default", effort: null }, defaultConfig(), paths, self);
    expect(dflt).not.toContain("--model");
    expect(dflt).not.toContain("--effort");
  });
  test("codex maps model/effort and refuses new sessions", () => {
    const base = { agent: "codex" as const, sessionId: "t-1", cwd: "/w", promptFile: "/p/f.md" };
    expect(launchCommand({ ...base, model: "gpt-5", effort: "high" }, defaultConfig(), paths, self)).toContain(
      `'-m' 'gpt-5' '-c' 'model_reasoning_effort="high"'`,
    );
    expect(() => launchCommand({ ...base, newSession: true }, defaultConfig(), paths, self)).toThrow("only start new sessions for claude");
  });
});

describe("repo-locate", () => {
  test("normalizes ssh and https remotes", () => {
    expect(normalizeRemote("git@github.com:Acme/Web.git\n")).toBe("github.com/acme/web");
    expect(normalizeRemote("https://github.com/acme/web")).toBe("github.com/acme/web");
    expect(normalizeRemote("https://github.com/acme/web.git/")).toBe("github.com/acme/web");
    expect(normalizeRemote("ssh://git@ghe.corp.io:22/acme/web.git")).toBe("ghe.corp.io/acme/web");
    expect(normalizeRemote("not a url")).toBeNull();
  });

  test("finds a clone two levels deep and prefers one named after the repo", async () => {
    const root = mkdtempSync(join(tmpdir(), "roots-"));
    for (const d of ["org/web", "web-fork", "other"]) mkdirSync(join(root, d, ".git"), { recursive: true });
    const loc = new RepoLocator(
      fakeGit({
        [join(root, "org/web")]: "git@github.com:acme/web.git",
        [join(root, "web-fork")]: "https://github.com/acme/web",
        [join(root, "other")]: "https://github.com/acme/other",
      }),
    );
    const repo = { host: "github.com", owner: "acme", repo: "web" };
    expect(await loc.suggest(repo, [root])).toBe(join(root, "org/web"));
    expect(await loc.suggest({ ...repo, repo: "missing" }, [root])).toBeNull();

    expect((await loc.validate(join(root, "org/web"), repo)).warning).toBeUndefined();
    expect((await loc.validate(join(root, "other"), repo)).warning).toContain("not acme/web");
    expect((await loc.validate(join(root, "nope"), repo)).error).toContain("not a directory");
    mkdirSync(join(root, "plain"));
    expect((await loc.validate(join(root, "plain"), repo)).error).toContain("not a git repository");
  });
});

describe("pr filter", () => {
  const pr = (owner: string, repo: string, number: number, title: string): MyPr => ({
    id: `github.com/${owner}/${repo}#${number}`,
    host: "github.com",
    owner,
    repo,
    number,
    title,
    url: "",
    isDraft: false,
    updatedAt: "",
    watched: false,
  });
  const prs = [pr("acme", "web", 12, "Fix login redirect"), pr("acme", "api", 345, "Add rate limits"), pr("other", "web", 7, "Bump deps")];
  const ids = (q: string) => filterPrs(prs, q).map((p) => p.number);
  test("matches org, repo, number and title tokens", () => {
    expect(ids("")).toEqual([12, 345, 7]);
    expect(ids("acme")).toEqual([12, 345]);
    expect(ids("WEB")).toEqual([12, 7]);
    expect(ids("#345")).toEqual([345]);
    expect(ids("7")).toEqual([7]);
    expect(ids("acme login")).toEqual([12]);
    expect(ids("acme/api")).toEqual([345]);
    expect(ids("nothing")).toEqual([]);
  });
});

describe("settings filter", () => {
  const labels = (q: string) => filterFields(FIELDS, q).map((f) => f.label);
  test("matches label and key words, case-insensitive", () => {
    expect(labels("")).toHaveLength(FIELDS.length);
    expect(labels("busy")).toEqual(["Busy timeout (min)"]);
    expect(labels("NEW WATCH effort")).toEqual(["Default effort", "Effort choices"]);
    expect(labels("jira model")).toEqual(["Model"]);
    expect(labels("spawn.layout")).toEqual(["Layout"]);
    expect(labels("zzz")).toEqual([]);
  });

  test("splits fields into tabs and lays them out under group headings", () => {
    expect(SECTIONS).toEqual(["General", "Pull requests", "Tickets", "Routines"]);
    const pr = FIELDS.filter((f) => f.section === "Pull requests");
    const rows = settingsRows(filterFields(pr, "model"));
    expect(rows.map((r) => (r.kind === "field" ? r.field.key : `group:${r.title}`))).toEqual([
      "group:Evaluator",
      "evaluator.model",
      "group:New watch",
      "newWatch.model",
      "newWatch.models",
    ]);
    expect(settingsRows(FIELDS.filter((f) => f.section === "General"))[0]).toEqual({ kind: "field", field: FIELDS[0]! });
    expect(fullLabel(FIELDS.find((f) => f.key === "jira.model")!)).toBe("Tickets › Agent › Model");
  });

  test("cycles enums both ways, wrapping", () => {
    const mode = FIELDS.find((f) => f.key === "jira.mode")!;
    const c = defaultConfig();
    c.jira.mode = "pr-watch";
    expect(cycleEnum(mode, c)).toBe("pr");
    expect(cycleEnum(mode, c, -1)).toBe("plan");
  });
});

describe("pr label", () => {
  test("[org/repo/n] title, host only for enterprise", () => {
    expect(prLabel({ id: "github.com/acme/web#12", title: "Fix login" })).toBe("[acme/web/12] Fix login");
    expect(prLabel({ id: "github.com/acme/web#12", title: null })).toBe("[acme/web/12]");
    expect(prLabel({ id: "ghe.corp.io/acme/web#3", title: "X" })).toBe("[ghe.corp.io/acme/web/3] X");
  });
});

describe("stopDaemon", () => {
  const fakeClient = (opts: { up: boolean; aliveChecks?: number }) => {
    let left = opts.aliveChecks ?? 0;
    const calls: string[] = [];
    const c = {
      calls,
      async call(method: string) {
        calls.push(method);
        if (!opts.up) throw new DaemonUnavailableError();
        return { ok: true };
      },
      async alive() {
        return left-- > 0;
      },
    };
    return c as unknown as Client & { calls: string[] };
  };
  const home = () => {
    const paths = getPaths(mkdtempSync(join(tmpdir(), "stop-")));
    mkdirSync(paths.home, { recursive: true });
    return paths;
  };

  test("asks the daemon to stop and waits until it stops answering", async () => {
    const c = fakeClient({ up: true, aliveChecks: 2 });
    expect(await stopDaemon(home(), c)).toBe("stopped");
    expect(c.calls).toEqual(["stop"]);
  });
  test("not running without a pidfile", async () => {
    expect(await stopDaemon(home(), fakeClient({ up: false }))).toBe("not-running");
  });
  test("removes a stale pidfile", async () => {
    const paths = home();
    writeFileSync(paths.pid, "999999");
    expect(await stopDaemon(paths, fakeClient({ up: false }))).toBe("not-running");
    expect(existsSync(paths.pid)).toBe(false);
  });
});

describe("pr grouping", () => {
  test("group heading and line", () => {
    expect(prGroup("github.com/acme/web#12")).toBe("acme/web");
    expect(prGroup("ghe.corp.io/acme/web#12")).toBe("ghe.corp.io/acme/web");
    expect(prLine({ id: "github.com/acme/web#12", title: "Fix login" })).toBe("#12 - Fix login");
  });
  test("groups sort alphabetically (case-insensitive), PRs by number", () => {
    const ids = ["github.com/zeta/web#9", "github.com/acme/api#120", "github.com/Acme/billing#3", "github.com/acme/api#7"];
    expect(sortByGroup(ids.map((id) => ({ id }))).map((p) => p.id)).toEqual([
      "github.com/acme/api#7",
      "github.com/acme/api#120",
      "github.com/Acme/billing#3",
      "github.com/zeta/web#9",
    ]);
  });
});

describe("gh listMyPrs", () => {
  test("searches authored (or involved) open PRs and parses the result", async () => {
    const calls: string[][] = [];
    const run: Exec = async (cmd) => {
      calls.push(cmd);
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify([
          {
            number: 5,
            title: "Fix",
            url: "https://GHE.corp.io/acme/web/pull/5",
            isDraft: true,
            updatedAt: "2026-01-01T00:00:00Z",
            repository: { name: "web", nameWithOwner: "acme/web" },
          },
        ]),
      };
    };
    const gh = new GhCli(run);
    const [pr] = await gh.listMyPrs({ onlyMine: true });
    expect(pr).toEqual({
      ref: { host: "ghe.corp.io", owner: "acme", repo: "web", number: 5 },
      title: "Fix",
      url: "https://GHE.corp.io/acme/web/pull/5",
      isDraft: true,
      updatedAt: "2026-01-01T00:00:00Z",
    });
    expect(calls[0]!.slice(0, 5)).toEqual(["gh", "search", "prs", "--author=@me", "--state=open"]);
    await gh.listMyPrs({ onlyMine: false });
    expect(calls[1]).toContain("--involves=@me");
  });
});

describe("gh reviewThreads", () => {
  test("pages through threads with the cursor and keeps REST comment ids", async () => {
    const calls: string[][] = [];
    const page = (nodes: unknown[], hasNextPage: boolean, endCursor: string | null) =>
      JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage, endCursor }, nodes } } } } });
    const run: Exec = async (cmd) => {
      calls.push(cmd);
      const stdout = cmd.includes("cursor=c1")
        ? page([{ isResolved: false, comments: { nodes: [{ databaseId: 30 }] } }], false, null)
        : page([{ isResolved: true, comments: { nodes: [{ databaseId: 10 }, { databaseId: null }, { databaseId: 11 }] } }], true, "c1");
      return { code: 0, stderr: "", stdout };
    };
    const threads = await new GhCli(run).reviewThreads({ host: "ghe.corp.io", owner: "acme", repo: "web", number: 5 });
    expect(threads).toEqual([
      { isResolved: true, commentIds: [10, 11] },
      { isResolved: false, commentIds: [30] },
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.slice(0, 5)).toEqual(["gh", "api", "graphql", "--hostname", "ghe.corp.io"]);
    expect(calls[0]).toContain("number=5");
    expect(calls[0]).not.toContain("cursor=c1");
  });

  test("a missing PR yields no threads", async () => {
    const run: Exec = async () => ({ code: 0, stderr: "", stdout: JSON.stringify({ data: { repository: null } }) });
    expect(await new GhCli(run).reviewThreads({ host: "github.com", owner: "a", repo: "b", number: 1 })).toEqual([]);
  });
});

describe("waitForShell", () => {
  const screens = (...frames: string[]) => {
    let i = 0;
    return { readScreen: async () => frames[Math.min(i++, frames.length - 1)]! } as unknown as Multiplexer;
  };
  const noSleep = { sleep: async () => {} };
  test("a banner alone must stay quiet; a prompt drawn after it needs two identical reads", async () => {
    const banner = "Last login: Tue";
    const prompt = `${banner}\n➜  repo`;
    let reads = 0;
    const mux = screens("", banner, banner, prompt, prompt);
    const counted = { readScreen: async (id: string) => (reads++, mux.readScreen(id)) } as unknown as Multiplexer;
    expect(await waitForShell(counted, "p", noSleep)).toBe(true);
    expect(reads).toBe(5);
  });
  test("a screen that only ever shows its first text is ready after the quiet period", async () => {
    let reads = 0;
    const m = { readScreen: async () => (reads++, "$ ") } as unknown as Multiplexer;
    expect(await waitForShell(m, "p", noSleep)).toBe(true);
    expect(reads).toBe(7);
  });
  test("gives up on a blank screen, and read errors count as blank", async () => {
    const m = { readScreen: async () => Promise.reject(new Error("gone")) } as unknown as Multiplexer;
    expect(await waitForShell(m, "p", { ...noSleep, maxReads: 5 })).toBe(false);
  });
});

describe("runInShell", () => {
  const noSleep = { sleep: async () => {} };
  const pane = (screen: (typed: string) => string) => {
    const log: string[] = [];
    let typed = "";
    const mux = {
      typeText: async (_: string, t: string) => void ((typed += t), log.push(`type ${t}`)),
      pressEnter: async () => void log.push("enter"),
      readScreen: async () => screen(typed),
    } as unknown as Multiplexer;
    return { mux, log };
  };
  const line = "cd '/repo' && 'claude' --resume 's1' -- \"$(cat '/p/s1.md')\"";

  test("presses Enter once the screen ends with the line, even when the terminal wrapped it", async () => {
    const { mux, log } = pane((typed) => `Last login: Thu\n➜  repo ${typed.slice(0, 20)}\n${typed.slice(20)}`);
    await runInShell(mux, "p", line, noSleep);
    expect(log).toEqual([`type ${line}`, "enter"]);
  });

  test("waits for the typed line to be drawn", async () => {
    let reads = 0;
    const { mux, log } = pane((typed) => (++reads < 3 ? "$ " : `$ ${typed}`));
    await runInShell(mux, "p", line, noSleep);
    expect(log.at(-1)).toBe("enter");
    expect(reads).toBe(3);
  });

  test("leaves the line unsubmitted when something else ate part of it", async () => {
    // mise's trust picker read the start of the line; only the rest reached the shell.
    const { mux, log } = pane((typed) => `${typed}\nmise … Trust them? All\n➜  repo ${typed.slice(25)}`);
    await expect(runInShell(mux, "p", line, noSleep)).rejects.toBeInstanceOf(ShellNotReadyError);
    expect(log).toEqual([`type ${line}`]);
  });
});

describe("store migrations", () => {
  test("a database from before new-session watches upgrades in place", () => {
    const file = join(mkdtempSync(join(tmpdir(), "db-")), "sentinel.db");
    const old = new Store(file);
    old.db.exec(`
      DROP TABLE tickets;
      DROP TABLE human_comments;
      DROP TABLE routines;
      DROP TABLE routine_runs;
      ALTER TABLE prs DROP COLUMN title;
      ALTER TABLE prs DROP COLUMN mergeable;
      ALTER TABLE prs DROP COLUMN base_ref;
      ALTER TABLE sessions DROP COLUMN model;
      ALTER TABLE sessions DROP COLUMN effort;
      ALTER TABLE sessions DROP COLUMN started;
      ALTER TABLE sessions DROP COLUMN awaiting_ack_since;
      ALTER TABLE sessions DROP COLUMN awaiting_ack;
      ALTER TABLE prs DROP COLUMN eval_cost_usd;
      ALTER TABLE prs DROP COLUMN eval_count;
      ALTER TABLE sessions DROP COLUMN eval_cost_usd;
      ALTER TABLE sessions DROP COLUMN eval_count;
      UPDATE meta SET value = '1' WHERE key = 'schema_version';
      INSERT INTO prs (id, url, agent, session_id, cwd, registered_at) VALUES ('github.com/a/b#1', 'u', 'claude', 's', '/r', 1);
      INSERT INTO sessions (session_id, agent, cwd) VALUES ('s', 'claude', '/r');
    `);
    old.close();
    const store = new Store(file);
    expect(store.getPr("github.com/a/b#1")!.title).toBeNull();
    expect(store.getPr("github.com/a/b#1")!.mergeable).toBeNull();
    expect(store.getPr("github.com/a/b#1")!.base_ref).toBeNull();
    const s = store.getSession("s")!;
    expect([s.model, s.effort, s.started, s.awaiting_ack_since, s.awaiting_ack]).toEqual([null, null, 1, null, null]);
    expect([s.eval_cost_usd, s.eval_count, store.getPr("github.com/a/b#1")!.eval_cost_usd]).toEqual([0, 0, 0]);
    expect(store.humanComments("github.com/a/b#1")).toEqual([]);
    expect(store.openHumanCounts().size).toBe(0);
    store.close();
  });
});

describe("settings booleans", () => {
  test("shown and cycled as on/off", () => {
    const field = FIELDS.find((f) => f.key === "newWatch.startNow")!;
    const cfg = defaultConfig();
    expect(field.get(cfg)).toBe("on");
    field.set(cfg, cycleEnum(field, cfg));
    expect(cfg.newWatch.startNow).toBe(false);
  });
});

describe("rex mux", () => {
  /** Minimal rex stand-in: sessions hold windows hold blocks; `rename` mimics an agent relabeling its session. */
  function fakeRex() {
    const sessions: { session_id: string; label: string; windows: { window_id: string; blocks: string[] }[] }[] = [];
    let n = 0;
    const calls: string[][] = [];
    const ok = (o: unknown) => ({ code: 0, stdout: JSON.stringify(o), stderr: "" });
    const exec: Exec = async (cmd) => {
      calls.push(cmd);
      const a = cmd.slice(1);
      const arg = (f: string) => a[a.indexOf(f) + 1]!;
      if (a[0] === "ls") return ok({ sessions: sessions.map(({ session_id, label }) => ({ session_id, label })) });
      if (a[0] === "new") {
        const s = { session_id: `session:${++n}`, label: a[1]!, windows: [{ window_id: `window:${++n}`, blocks: [`block:${++n}`] }] };
        sessions.push(s);
        return ok({ session_id: s.session_id, initial_windows: [{ window_id: s.windows[0]!.window_id, block_ids: s.windows[0]!.blocks }] });
      }
      const sess = () => sessions.find((s) => s.session_id === arg("-s"))!;
      if (a[0] === "block" && a[1] === "ls")
        return ok({ blocks: sess().windows.flatMap((w) => w.blocks.map((block_id) => ({ block_id, window_id: w.window_id }))) });
      if (a[0] === "split") {
        const w = sess().windows.find((w) => w.blocks.includes(arg("-b")))!;
        const id = `block:${++n}`;
        w.blocks.push(id);
        return ok({ block_ids: [id, arg("-b")] });
      }
      if (a[0] === "window" && a[1] === "new") {
        const w = { window_id: `window:${++n}`, blocks: [`block:${++n}`] };
        sess().windows.push(w);
        return ok({ window_id: w.window_id, block_ids: w.blocks });
      }
      return ok({});
    };
    return { sessions, calls, exec };
  }

  const opts = (o: Partial<CreatePaneOptions> = {}): CreatePaneOptions => ({
    homeName: "sentinel",
    layout: "sentinel-tab",
    maxPanesPerTab: 4,
    cwd: "/tmp",
    label: "claude:x",
    ...o,
  });

  test("keeps using the home session after an agent renames it", async () => {
    const rex = fakeRex();
    const mux = new RexMux(rex.exec);
    const first = await mux.createPane(opts());
    rex.sessions[0]!.label = "kubb5-msw3-pr";
    const second = await mux.createPane(opts({ homeId: first.homeId }));
    expect(rex.sessions).toHaveLength(1);
    expect(second.homeId).toBe(first.homeId);
    expect(second.tabId).toBe(first.tabId);
  });

  test("tab-per-session names each tab after its pane label; shared tabs stay numbered", async () => {
    const rex = fakeRex();
    const mux = new RexMux(rex.exec);
    const first = await mux.createPane(opts({ layout: "tab-per-session", label: "CP-1" }));
    await mux.createPane(opts({ layout: "tab-per-session", label: "repo#42", homeId: first.homeId }));
    const windowNames = rex.calls.flatMap((c) =>
      c[1] === "new" ? [c[c.indexOf("--window") + 1]] : c[1] === "window" && c[2] === "new" ? [c[5]] : [],
    );
    expect(windowNames).toEqual(["CP-1", "repo#42"]);

    const shared = fakeRex();
    await new RexMux(shared.exec).createPane(opts({ label: "CP-1" }));
    expect(shared.calls.find((c) => c[1] === "new")).toContain("sentinel-1");
    expect(shared.calls).toContainEqual(["rex", "block", "rename", "block:3", "CP-1"]);
  });

  test("ownTab opens a focused tab named after the pane even in the shared layout", async () => {
    const rex = fakeRex();
    const mux = new RexMux(rex.exec);
    const first = await mux.createPane(opts());
    const own = await mux.createPane(opts({ homeId: first.homeId, label: "CP-9", ownTab: true, focus: true }));
    expect(own.tabId).not.toBe(first.tabId);
    expect(rex.calls.some((c) => c[1] === "split")).toBe(false);
    const win = rex.calls.find((c) => c[1] === "window" && c[2] === "new")!;
    expect(win[5]).toBe("CP-9");
    expect(win).toContain("--focus=true");
    await mux.createPane(opts({ homeId: first.homeId, layout: "tab-per-session" }));
    expect(rex.calls.filter((c) => c[1] === "window" && c[2] === "new").at(-1)).toContain("--focus=false");
  });

  test("clips labels to Rex's 128-character limit for panes and tabs", async () => {
    const long = "x".repeat(200);
    const rex = fakeRex();
    const mux = new RexMux(rex.exec);
    const first = await mux.createPane(opts({ label: long }));
    await mux.createPane(opts({ homeId: first.homeId, label: long }));
    await mux.createPane(opts({ homeId: first.homeId, label: long, ownTab: true }));
    const rename = rex.calls.find((c) => c[1] === "block" && c[2] === "rename")!;
    const split = rex.calls.find((c) => c[1] === "split")!;
    const win = rex.calls.find((c) => c[1] === "window" && c[2] === "new")!;
    for (const label of [rename[4]!, split[split.indexOf("--label") + 1]!, win[5]!]) {
      expect(label).toHaveLength(128);
      expect(label.endsWith("...")).toBe(true);
    }
    expect(clipLabel("CP-1")).toBe("CP-1");
  });

  test("focusPane focuses the block and asks the app to show its session", async () => {
    const rex = fakeRex();
    const mux = new RexMux(rex.exec);
    expect(await mux.focusPane({ paneId: "block:7", tabId: "window:6", homeId: "session:5" })).toBeUndefined();
    expect(rex.calls).toEqual([
      ["rex", "focus", "-s", "session:5", "block:7"],
      ["rex", "do", "session.select", "session_id=session:5", "window_id=window:6"],
    ]);

    const refusing: Exec = async (cmd) =>
      cmd[2] === "session.select" ? { code: 1, stdout: "", stderr: "Remote Control is off" } : { code: 0, stdout: "{}", stderr: "" };
    const warning = await new RexMux(refusing).focusPane({ paneId: "block:7", tabId: "window:6", homeId: "session:5" });
    expect(warning).toContain("Remote Control is off");
  });

  test("falls back to the label when the stored session is gone", async () => {
    const rex = fakeRex();
    const mux = new RexMux(rex.exec);
    const first = await mux.createPane(opts());
    const again = await mux.createPane(opts({ homeId: "session:gone" }));
    expect(rex.sessions).toHaveLength(1);
    expect(again.homeId).toBe(first.homeId);
  });
});

describe("rex naming note", () => {
  test("neither layout lets the agent rename its tab", () => {
    expect(rexNamingNote("sentinel-tab")).toContain("shared with other agents");
    expect(rexNamingNote("tab-per-session")).toContain("named this tab after your ticket or PR");
    for (const l of ["sentinel-tab", "tab-per-session"] as const) expect(rexNamingNote(l)).toContain("no `rex window rename`");
  });
});

describe("worktrees", () => {
  test("parses git worktree list --porcelain", () => {
    const out = [
      "worktree /w/web",
      "HEAD aaaa",
      "branch refs/heads/main",
      "",
      "worktree /w/web/.claude/worktrees/CP-7-fix",
      "HEAD bbbb",
      "branch refs/heads/feat/CP-7-fix",
      "locked",
      "",
      "worktree /gone",
      "HEAD cccc",
      "detached",
      "prunable gitdir file points to non-existent location",
      "",
    ].join("\n");
    const list = parseWorktreeList(out);
    expect(list.map((w) => [w.path, w.branch, w.detached, w.locked, w.prunable])).toEqual([
      ["/w/web", "main", false, false, false],
      ["/w/web/.claude/worktrees/CP-7-fix", "feat/CP-7-fix", false, true, false],
      ["/gone", null, true, false, true],
    ]);
  });

  test("matches a ticket key as a whole token", () => {
    expect(namesTicket("CP-7-fix-login", "CP-7")).toBe(true);
    expect(namesTicket("feat/cp-7", "CP-7")).toBe(true);
    expect(namesTicket("CP-70-other", "CP-7")).toBe(false);
    expect(namesTicket("XCP-7", "CP-7")).toBe(false);
  });

  test("links PRs to the deepest worktree and tickets by PR, name, then cwd", () => {
    const wts = [
      { path: "/w/web", branch: "main" },
      { path: "/w/web/.claude/worktrees/a", branch: "CP-7-fix" },
      { path: "/w/web/.claude/worktrees/b", branch: "other" },
    ];
    const links = linkWorktrees(
      wts,
      [
        { id: "pr-main", cwd: "/w/web" },
        { id: "pr-b", cwd: "/w/web/.claude/worktrees/b/sub" },
        { id: "pr-elsewhere", cwd: "/x" },
      ],
      [
        { key: "CP-7", cwd: "/w", pr_id: null },
        { key: "CP-8", cwd: "/w", pr_id: "pr-b" },
        { key: "CP-9", cwd: "/w/web", pr_id: null },
        { key: "CP-10", cwd: "/w", pr_id: null },
      ],
    );
    expect(links.get("/w/web")).toEqual({ prs: ["pr-main"], tickets: ["CP-9"] });
    expect(links.get("/w/web/.claude/worktrees/a")).toEqual({ prs: [], tickets: ["CP-7"] });
    expect(links.get("/w/web/.claude/worktrees/b")).toEqual({ prs: ["pr-b"], tickets: ["CP-8"] });
  });

  test("lists main checkouts under the roots, not linked worktrees", async () => {
    const root = mkdtempSync(join(tmpdir(), "roots-"));
    mkdirSync(join(root, "web", ".git"), { recursive: true });
    mkdirSync(join(root, "web-wt"), { recursive: true });
    writeFileSync(join(root, "web-wt", ".git"), "gitdir: ../web/.git/worktrees/web-wt\n");
    const web = join(root, "web");
    const repos = await listRepos(
      fakeGit({ [web]: "git@github.com:acme/web.git" }, { [web]: `worktree ${web}\nbranch refs/heads/main\n\nworktree ${join(root, "web-wt")}\nbranch refs/heads/x\n` }),
      [root],
    );
    expect(repos.map((r) => [r.path, r.remote, r.worktrees.map((w) => w.branch)])).toEqual([[web, "github.com/acme/web", ["main", "x"]]]);
  });

  test("shortens paths under home", () => {
    expect(tilde("/home/me/work/web", "/home/me")).toBe("~/work/web");
    expect(tilde("/homeless", "/home")).toBe("/homeless");
  });
});

describe("repo filter", () => {
  const wt = (path: string, branch: string, extra: { prs?: string[]; tickets?: string[] } = {}) => ({
    path, branch, head: "abc", main: false, locked: false, prunable: false, prs: extra.prs ?? [], tickets: extra.tickets ?? [],
  });
  const repos = [
    { path: "/w/web", root: "/w", remote: "github.com/acme/web", worktrees: [wt("/w/web", "main"), wt("/w/wt/a", "CP-7-fix", { prs: ["p1"] })] },
    { path: "/w/api", root: "/w", remote: "github.com/acme/api", worktrees: [wt("/w/api", "main", { tickets: ["CP-9"] })] },
    { path: "/w/broken", root: "/w", remote: null, worktrees: [], error: "boom" },
  ];
  const links = { pr: (id: string) => (id === "p1" ? "#12 - Fix login redirect no_changes" : id), ticket: (k: string) => `${k} Rate limits` };
  const show = (q: string) => filterRepos(repos, q, links).map((r) => [r.path, r.worktrees.map((w) => w.branch)]);

  test("matches repo, branch, PR and ticket text, keeping only matching worktrees", () => {
    expect(show("")).toHaveLength(3);
    expect(show("web")).toEqual([["/w/web", ["main", "CP-7-fix"]]]);
    expect(show("cp-7")).toEqual([["/w/web", ["CP-7-fix"]]]);
    expect(show("login")).toEqual([["/w/web", ["CP-7-fix"]]]);
    expect(show("rate limits")).toEqual([["/w/api", ["main"]]]);
    expect(show("main api")).toEqual([["/w/api", ["main"]]]);
    expect(show("broken")).toEqual([["/w/broken", []]]);
    expect(show("nothing")).toEqual([]);
  });
});

describe("footer hints", () => {
  const hints = [
    { key: "↑↓", label: "move" },
    { key: "/", label: "filter" },
    { key: "q", label: "quit" },
  ];
  test("keeps whole hints that fit and marks the rest with …", () => {
    expect(fitHints(hints, 100)).toBe("↑↓ move · / filter · q quit");
    expect(fitHints(hints, "↑↓ move · / filter · q quit".length)).toBe("↑↓ move · / filter · q quit");
    expect(fitHints(hints, 24)).toBe("↑↓ move · / filter · …");
    expect(fitHints(hints, 12)).toBe("↑↓ move · …");
    expect(fitHints(hints, 5)).toBe("…");
    expect(fitHints(hints, 0)).toBe("");
  });

  test("filters by key or label, every word must match", () => {
    expect(filterHints(hints, "").map((h) => h.key)).toEqual(["↑↓", "/", "q"]);
    expect(filterHints(hints, "QUIT").map((h) => h.key)).toEqual(["q"]);
    expect(filterHints(hints, "/").map((h) => h.key)).toEqual(["/"]);
    expect(filterHints(hints, "move quit")).toEqual([]);
  });
});
