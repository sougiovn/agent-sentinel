import { describe, expect, test, vi } from "vitest";
import type { AgentCmdConfig, SentinelConfig } from "../src/daemon/generated/protocol";
import { CONFIG_FIELDS, fieldForError, getConfigValue, groupOfField, setConfigValue } from "../src/features/settings/fields";
import { SettingsView } from "../src/features/settings/SettingsView";
import type { Platform } from "../src/platform";
import { agentCatalog } from "./fixtures";
import { $, $$, button, jsonError, mountAdmin, sent, tap, typeInto, useAdminTestEnv, waitFor, wide, type Routes } from "./helpers-admin";
import { choose } from "./helpers-work";

useAdminTestEnv();

const agent = (command: string): AgentCmdConfig => ({ command, args: [], acpCommand: null, model: "default", effort: "default" });

function config(): SentinelConfig {
  return {
    runtime: "embedded",
    multiplexer: "rex",
    pollIntervalSec: 60,
    evaluator: { model: "haiku", maxBudgetUsd: 0.5, failedLogLines: 150 },
    ignoredAuthors: ["dependabot[bot]"],
    failingConclusions: ["failure"],
    defaultAgent: "claude",
    agents: { claude: agent("claude"), codex: agent("codex"), agy: agent("agy"), opencode: agent("opencode") },
    spawn: { layout: "tiled", maxPanesPerTab: 4, maxConcurrent: 0, busyTimeoutMin: 60, startTimeoutSec: 300, sessionName: "sentinel" },
    fixPromptTemplate: "fix {{pr}}",
    introPromptTemplate: "hi",
    newWatch: { onlyMine: true, repoRoots: ["~/work"], model: "", effort: "", agentMode: "", startNow: false, includeExisting: false },
    jira: {
      enabled: false,
      command: "acli",
      pollIntervalSec: 120,
      label: "sentinel",
      statuses: ["To Do"],
      cwd: "",
      model: "",
      effort: "",
      agentMode: "",
      mode: "pr-watch",
      transitionTo: "",
      reviewStatus: "",
      mergedStatus: "",
      closedStatus: "",
      finalStatuses: [],
      promptTemplate: "",
    },
    routines: { enabled: true, tickSec: 30, session: "new", overlap: "skip", model: "", effort: "", agentMode: "", promptTemplate: "" },
    notifications: { enabled: true, method: "osascript", events: { approval: true, error: false } },
    remotes: [],
  };
}

function mountSettings(options: { routes?: Routes; platform?: Partial<Platform>; catalogs?: ReturnType<typeof agentCatalog>[] } = {}) {
  return mountAdmin(() => <SettingsView />, {
    routes: { "GET /api/config": config(), "PUT /api/config": { ok: true }, ...options.routes },
    platform: options.platform,
    catalogs: options.catalogs,
  });
}

const input = (path: string) => $(`[data-config-field="${path}"] input, [data-config-field="${path}"] select`) as HTMLInputElement;

async function loaded() {
  await waitFor(() => expect(input("pollIntervalSec")).not.toBeNull());
}

describe("settings", () => {
  test(wide() ? "groups are a sidebar" : "groups are a chip strip", async () => {
    mountSettings();
    await loaded();
    const nav = $(wide() ? '[data-settings-nav="sidebar"]' : '[data-settings-nav="chips"]');
    expect(nav).not.toBeNull();
    expect($$("[data-settings-group]", nav!).map((b) => b.dataset.settingsGroup)).toEqual([
      "general",
      "agents",
      "prs",
      "tickets",
      "routines",
      "notifications",
      "device",
    ]);
  });

  test("saving sends the changed field with PUT /api/config", async () => {
    const { requests } = mountSettings();
    await loaded();
    const save = button("Save");
    expect(save.disabled).toBe(true);
    typeInto(input("pollIntervalSec"), "45");
    await waitFor(() => expect(button("Save").disabled).toBe(false));
    tap($('[data-settings-group="prs"]')!);
    await waitFor(() => expect(input("ignoredAuthors")).not.toBeNull());
    typeInto(input("ignoredAuthors"), "dependabot[bot], renovate[bot],");
    // The list box keeps the trailing comma while it is being typed.
    expect(input("ignoredAuthors").value).toBe("dependabot[bot], renovate[bot],");
    tap(button("Save"));
    await waitFor(() => expect(sent("PUT", "/api/config", requests)).toHaveLength(1));
    const body = sent("PUT", "/api/config", requests)[0]!.body as SentinelConfig;
    expect(body.pollIntervalSec).toBe(45);
    expect(body.ignoredAuthors).toEqual(["dependabot[bot]", "renovate[bot]"]);
    expect(body.jira).toEqual(config().jira);
    await waitFor(() => expect($('[data-settings-notice="success"]')).not.toBeNull());
  });

  test("the Agents & Mux tab holds per-agent session defaults and the mux settings", async () => {
    const cfg = config();
    cfg.defaultAgent = "codex";
    cfg.agents.claude = { ...agent("claude"), model: "sonnet", effort: "high" };
    const { requests } = mountSettings({
      routes: { "GET /api/config": cfg, "GET /api/agents/diagnostics": [], "GET /api/multiplexers": [] },
      catalogs: [agentCatalog("claude", { sonnet: ["low", "high"], opus: ["high", "max"] })],
    });
    await loaded();
    tap($('[data-settings-group="agents"]')!);
    const defaultAgent = () => $('[data-config-field="defaultAgent"] select') as HTMLSelectElement;
    const model = () => $('[data-config-field="agents.claude.model"] select') as HTMLSelectElement;
    await waitFor(() => expect(model()).not.toBeNull());
    expect(defaultAgent().value).toBe("codex");
    expect(model().value).toBe("sonnet");
    expect(($("#cfg-agents-claude-model-effort") as HTMLSelectElement).value).toBe("high");
    // Runtime and spawn moved here from General.
    expect(input("runtime")).not.toBeNull();
    expect(input("spawn.maxConcurrent")).not.toBeNull();
    // The non-config diagnostics and multiplexer cards round out the tab.
    await waitFor(() => expect($('[data-settings-section="agent-status"]')).not.toBeNull());

    choose(defaultAgent(), "agy");
    choose(model(), "opus");
    expect(model().value).toBe("opus");
    tap(button("Save"));
    await waitFor(() => expect(sent("PUT", "/api/config", requests)).toHaveLength(1));
    const body = sent("PUT", "/api/config", requests)[0]!.body as SentinelConfig;
    expect(body.defaultAgent).toBe("agy");
    expect(body.agents.claude.model).toBe("opus");
    expect(body.agents.claude.effort).toBe("high");
  });

  test("a daemon validation error shows on its field, in its group", async () => {
    mountSettings({ routes: { "PUT /api/config": () => jsonError(400, "jira.statuses must not be empty") } });
    await loaded();
    tap($('[data-settings-group="tickets"]')!);
    await waitFor(() => expect(input("jira.statuses")).not.toBeNull());
    typeInto(input("jira.statuses"), "");
    tap($('[data-settings-group="general"]')!);
    tap(button("Save"));
    await waitFor(() => expect($('[data-field-error="jira.statuses"]')?.textContent).toBe("jira.statuses must not be empty"));
    expect($('[data-settings-group="tickets"]')?.getAttribute("aria-current")).toBe("page");
    expect($('[data-settings-notice="error"]')?.textContent).toContain("jira.statuses must not be empty");
    // Editing the field clears its error.
    typeInto(input("jira.statuses"), "To Do");
    await waitFor(() => expect($("[data-field-error]")).toBeNull());
  });

  test("keeps the remote hosts that changed while the form was open", async () => {
    let calls = 0;
    const remote = { id: "box", name: "Box", transport: "http" as const, url: "http://box", remotePort: 47821 };
    const { requests } = mountSettings({
      routes: { "GET /api/config": () => (++calls === 1 ? config() : { ...config(), remotes: [remote] }) },
    });
    await loaded();
    typeInto(input("pollIntervalSec"), "90");
    tap(button("Save"));
    await waitFor(() => expect(sent("PUT", "/api/config", requests)).toHaveLength(1));
    expect((sent("PUT", "/api/config", requests)[0]!.body as SentinelConfig).remotes).toEqual([remote]);
  });

  test("Web Push subscribes the browser and registers it with the local daemon", async () => {
    const body = { endpoint: "https://push.test/1", p256dh: "p", auth: "a", label: "test" };
    let on = false;
    const push = {
      supported: () => true,
      subscribed: vi.fn(async () => on),
      subscribe: vi.fn(async () => {
        on = true;
        return body;
      }),
      unsubscribe: vi.fn(async () => {
        on = false;
        return body.endpoint;
      }),
    };
    const { requests } = mountSettings({
      platform: { push },
      routes: {
        "GET /api/push/vapid-key": { enabled: true, public_key: "k", subscription_count: 0 },
        "POST /api/push/subscribe": { subscription_count: 1 },
        "POST /api/push/unsubscribe": { removed: true },
      },
    });
    await loaded();
    tap($('[data-settings-group="device"]')!);
    const card = await waitFor(() => {
      const el = $('[data-settings-card="push"]');
      expect(el).not.toBeNull();
      return el!;
    });
    await waitFor(() => expect(button("Enable push notifications", card).disabled).toBe(false));
    tap(button("Enable push notifications", card));
    await waitFor(() => expect(push.subscribe).toHaveBeenCalledWith("k"));
    await waitFor(() => expect(sent("POST", "/api/push/subscribe", requests)[0]?.body).toEqual(body));
    await waitFor(() => expect(button("Send test push", card)).toBeDefined());
    expect($('[data-settings-card="token"]')).not.toBeNull();

    tap(button("Unsubscribe", card));
    await waitFor(() => expect(sent("POST", "/api/push/unsubscribe", requests)[0]?.body).toEqual({ endpoint: body.endpoint }));
    await waitFor(() => expect(button("Enable push notifications", card)).toBeDefined());
  });

  test("without push the device group has no push section", async () => {
    mountSettings();
    await loaded();
    tap($('[data-settings-group="device"]')!);
    await waitFor(() => expect($('[data-settings-card="daemon-info"]')).not.toBeNull());
    expect($('[data-settings-card="push"]')).toBeNull();
  });

  test("a desktop platform without push or a token store has no device group", async () => {
    mountSettings({ platform: { kind: "desktop", setToken: undefined } });
    await loaded();
    expect($('[data-settings-group="device"]')).toBeNull();
  });
});

describe("config fields", () => {
  test("cover every SentinelConfig key except remotes", () => {
    const cfg = config();
    const leaves: string[] = [];
    const walk = (obj: Record<string, unknown>, prefix: string) => {
      for (const [k, v] of Object.entries(obj)) {
        const path = prefix ? `${prefix}.${k}` : k;
        if (path === "remotes" || path === "notifications.events") continue;
        if (v && typeof v === "object" && !Array.isArray(v)) walk(v as Record<string, unknown>, path);
        else leaves.push(path);
      }
    };
    walk(cfg as unknown as Record<string, unknown>, "");
    // A model/effort pair is one field that edits both paths.
    const paths = new Set(CONFIG_FIELDS.flatMap((f) => [f.path, f.effortPath, f.modePath].filter((p): p is string => Boolean(p))));
    expect(leaves.filter((p) => !paths.has(p))).toEqual([]);
    expect(paths.has("notifications.events")).toBe(true);
  });

  test("read and write by dotted path", () => {
    const cfg = config();
    setConfigValue(cfg, "jira.pollIntervalSec", 300);
    expect(getConfigValue(cfg, "jira.pollIntervalSec")).toBe(300);
    expect(getConfigValue(cfg, "agents.codex.command")).toBe("codex");
  });

  test("map the daemon's validation messages to fields", () => {
    expect(fieldForError("pollIntervalSec must be >= 30")?.path).toBe("pollIntervalSec");
    expect(fieldForError("routines.tickSec must be between 10 and 300")?.path).toBe("routines.tickSec");
    expect(fieldForError("invalid config JSON")).toBeNull();
    expect(groupOfField("routines.tickSec")).toBe("routines");
  });
});
