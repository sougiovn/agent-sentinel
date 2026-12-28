import { describe, expect, test, vi } from "vitest";
import { flush } from "solid-js";
import type { AgentCmdConfig, DaemonStatus, LeashConfig } from "../src/daemon/generated/protocol";
import { PROTOCOL_VERSION } from "../src/daemon/generated/protocol";
import {
  CONFIG_FIELDS,
  fieldForError,
  getConfigValue,
  groupOfField,
  setConfigValue,
  validateConfig,
} from "../src/features/settings/fields";
import { SettingsView } from "../src/features/settings/SettingsView";
import type { Platform } from "../src/platform";
import { fakeStatus } from "./fake-daemon";
import { agentCatalog } from "./fixtures";
import { $, $$, button, jsonError, mountAdmin, sent, tap, typeInto, useAdminTestEnv, waitFor, wide, type Routes } from "./helpers-admin";
import { choose } from "./helpers-work";

useAdminTestEnv();

const agent = (command: string): AgentCmdConfig => ({ command, args: [], acpCommand: null, model: "default", effort: "default" });

function config(): LeashConfig {
  return {
    runtime: "embedded",
    multiplexer: "rex",
    pollIntervalSec: 60,
    evaluator: { agent: "claude", model: "haiku", effort: "default", maxBudgetUsd: 0.5, failedLogLines: 150 },
    ignoredAuthors: ["dependabot[bot]"],
    failingConclusions: ["failure"],
    defaultAgent: "claude",
    sessionPresets: [],
    agents: { claude: agent("claude"), codex: agent("codex"), agy: agent("agy"), opencode: agent("opencode") },
    spawn: { layout: "tiled", maxPanesPerTab: 4, maxConcurrent: 0, busyTimeoutMin: 60, startTimeoutSec: 300, sessionName: "leash" },
    fixPromptTemplate: "fix {{pr}}",
    introPromptTemplate: "hi",
    newWatch: { onlyMine: true, repoRoots: ["~/work"], model: "", effort: "", agentMode: "", startNow: false, includeExisting: false },
    routines: { enabled: true, tickSec: 30, session: "new", overlap: "skip", model: "", effort: "", agentMode: "", bunCommand: "bun", promptTemplate: "" },
    notifications: { enabled: true, method: "osascript", events: { prWatched: true, fixNeeded: false } },
    remotes: [],
    publicUrl: "",
    artifacts: {
      maxTextBytes: 10485760,
      maxImageBytes: 26214400,
      maxVideoBytes: 209715200,
      maxFileBytes: 52428800,
    },
    plugins: {
      tailscale: {
        enabled: false,
        hostname: "",
        allowedUsers: [],
      },
    },
  };
}

function mountSettings(
  options: {
    routes?: Routes;
    platform?: Partial<Platform>;
    catalogs?: ReturnType<typeof agentCatalog>[];
    status?: Partial<DaemonStatus>;
  } = {},
) {
  return mountAdmin(() => <SettingsView />, {
    routes: {
      "GET /api/config": config(),
      "PUT /api/config": { ok: true },
      "GET /api/remotes": [],
      ...(options.status ? { "GET /api/status": { ...fakeStatus(PROTOCOL_VERSION), ...options.status } } : {}),
      ...options.routes,
    },
    platform: options.platform,
    catalogs: options.catalogs,
  });
}

const input = (path: string) => $(`[data-config-field="${path}"] input, [data-config-field="${path}"] select`) as HTMLInputElement;

function blur(el: HTMLElement) {
  el.blur();
  flush();
}

function focusAndTypeAndBlur(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  el.focus();
  typeInto(el, value);
  blur(el);
}

async function loaded() {
  await waitFor(() => expect(input("pollIntervalSec")).not.toBeNull());
}

describe("settings", () => {
  test(wide() ? "split tabs are a sidebar" : "split tabs are a chip strip", async () => {
    mountSettings();
    await loaded();
    const nav = $(wide() ? '[data-settings-nav="sidebar"]' : '[data-settings-nav="chips"]');
    expect(nav).not.toBeNull();
    expect($$("[data-settings-group]", nav!).map((b) => b.dataset.settingsGroup)).toEqual([
      "general",
      "sessions",
      "agents",
      "runtime",
      "prs",
      "routines",
      "notifications",
      "remotes",
      "device",
      "shortcuts",
      "json",
    ]);
  });

  test("autosaves valid field changes on blur", async () => {
    const { requests } = mountSettings();
    await loaded();
    const poll = input("pollIntervalSec");
    focusAndTypeAndBlur(poll, "45");
    await waitFor(() => expect(sent("PUT", "/api/config", requests)).toHaveLength(1));
    const first = sent("PUT", "/api/config", requests)[0]!.body as LeashConfig;
    expect(first.pollIntervalSec).toBe(45);
    await waitFor(() => expect($('[data-settings-status="saved"]')).not.toBeNull());

    tap($('[data-settings-group="prs"]')!);
    await waitFor(() => expect(input("ignoredAuthors")).not.toBeNull());
    const authors = input("ignoredAuthors");
    authors.focus();
    authors.dispatchEvent(new FocusEvent("focus", { bubbles: true }));
    typeInto(authors, "dependabot[bot], renovate[bot],");
    // Keeps trailing comma while focused, and doesn't save until blur.
    expect(authors.value).toBe("dependabot[bot], renovate[bot],");
    expect(sent("PUT", "/api/config", requests)).toHaveLength(1);

    blur(authors);
    await waitFor(() => expect(sent("PUT", "/api/config", requests)).toHaveLength(2));
    const second = sent("PUT", "/api/config", requests)[1]!.body as LeashConfig;
    expect(second.ignoredAuthors).toEqual(["dependabot[bot]", "renovate[bot]"]);
    expect(second.routines).toEqual(config().routines);
  });

  test("blocks saving on blur for invalid values and shows inline visual feedback", async () => {
    const { requests } = mountSettings();
    await loaded();
    const poll = input("pollIntervalSec");
    focusAndTypeAndBlur(poll, "10");

    await waitFor(() => expect($('[data-field-error="pollIntervalSec"]')?.textContent).toBe("pollIntervalSec must be >= 30"));
    expect(poll.getAttribute("aria-invalid")).toBe("true");
    // Keeps the invalid value in the input so the user can fix it.
    expect(poll.value).toBe("10");
    expect($('[data-tab-error="general"]')).not.toBeNull();
    expect($('[data-settings-status="error"]')).not.toBeNull();
    // Never sent PUT /api/config for the invalid value.
    expect(sent("PUT", "/api/config", requests)).toHaveLength(0);

    // Fixing the value clears the error immediately and autosaves on blur.
    focusAndTypeAndBlur(poll, "90");
    await waitFor(() => expect($('[data-field-error="pollIntervalSec"]')).toBeNull());
    await waitFor(() => expect(sent("PUT", "/api/config", requests)).toHaveLength(1));
    expect((sent("PUT", "/api/config", requests)[0]!.body as LeashConfig).pollIntervalSec).toBe(90);
  });

  test("General Evaluator picks agent, model and effort alphabetically and resets model/effort on agent switch", async () => {
    const cfg = config();
    cfg.evaluator = { agent: "claude", model: "sonnet", effort: "high", maxBudgetUsd: 0.5, failedLogLines: 150 };
    const { requests } = mountSettings({
      routes: { "GET /api/config": cfg },
      catalogs: [
        agentCatalog("claude", { sonnet: ["low", "high"], opus: ["high", "max"] }),
        agentCatalog("codex", { "gpt-5": ["low", "medium", "high"] }),
      ],
    });
    await loaded();

    const evalAgentButtons = $$('[data-config-field="evaluator.agent"] [data-agent-option]').map((el) => el.dataset.agentOption);
    expect(evalAgentButtons).toEqual(["agy", "claude", "codex", "opencode"]);

    // Switch evaluator agent from claude -> codex: model & effort reset to "default" in one PUT.
    tap($('[data-config-field="evaluator.agent"] [data-agent-option="codex"]')!);
    await waitFor(() => expect(sent("PUT", "/api/config", requests)).toHaveLength(1));
    const afterSwitch = sent("PUT", "/api/config", requests)[0]!.body as LeashConfig;
    expect(afterSwitch.evaluator.agent).toBe("codex");
    expect(afterSwitch.evaluator.model).toBe("default");
    expect(afterSwitch.evaluator.effort).toBe("default");

    // Pick a codex model & effort from codex's catalog.
    const modelSel = await waitFor(() => {
      const el = $('[data-config-field="evaluator.model"] select[data-model-picker="codex"]') as HTMLSelectElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    choose(modelSel, "gpt-5");
    await waitFor(() => expect(sent("PUT", "/api/config", requests)).toHaveLength(2));
    expect((sent("PUT", "/api/config", requests)[1]!.body as LeashConfig).evaluator.model).toBe("gpt-5");

    const effortSel = $("#cfg-evaluator-model-effort") as HTMLSelectElement;
    choose(effortSel, "low");
    await waitFor(() => expect(sent("PUT", "/api/config", requests)).toHaveLength(3));
    expect((sent("PUT", "/api/config", requests)[2]!.body as LeashConfig).evaluator.effort).toBe("low");
  });

  test("Sessions & Presets shows disabled agents with disabled state and alphabetical order", async () => {
    const cfg = config();
    cfg.sessionPresets = [{ id: "p1", name: "Old Codex", agent: "codex", model: "", effort: "", mode: "" }];
    const { requests } = mountSettings({
      routes: { "GET /api/config": cfg },
      status: {
        available_agents: [
          { agent: "opencode", command: "opencode acp", available: true, acp_supported: true },
          { agent: "claude", command: "claude", available: true, acp_supported: true },
          { agent: "codex", command: "codex", available: false, acp_supported: true },
          { agent: "agy", command: "agy acp", available: false, acp_supported: true },
        ],
      },
    });
    await loaded();
    tap($('[data-settings-group="sessions"]')!);
    await waitFor(() => expect($('[data-config-field="defaultAgent"]')).not.toBeNull());

    const opts = $$('[data-config-field="defaultAgent"] [data-agent-option]');
    expect(opts.map((el) => el.dataset.agentOption)).toEqual(["agy", "claude", "codex", "opencode"]);
    const agyBtn = $('[data-config-field="defaultAgent"] [data-agent-option="agy"]') as HTMLButtonElement;
    const codexBtn = $('[data-config-field="defaultAgent"] [data-agent-option="codex"]') as HTMLButtonElement;
    const claudeBtn = $('[data-config-field="defaultAgent"] [data-agent-option="claude"]') as HTMLButtonElement;
    expect(agyBtn.disabled).toBe(true);
    expect(agyBtn.dataset.agentDisabled).toBe("true");
    expect(codexBtn.disabled).toBe(true);
    expect(claudeBtn.disabled).toBe(false);

    // Clicking a disabled agent does not save.
    tap(codexBtn);
    expect(sent("PUT", "/api/config", requests)).toHaveLength(0);

    // Saved preset for unavailable agent shows unavailable badge.
    const presetRow = $('[data-preset-item="p1"]')!;
    expect(presetRow.dataset.agentDisabled).toBe("true");
    expect(presetRow.textContent).toContain("unavailable");

    // Preset form also disables unavailable agents and orders alphabetically.
    tap(button("Add preset"));
    await waitFor(() => expect($('[data-preset-form="new"]')).not.toBeNull());
    const presetAgents = $$('[data-preset-form="new"] [data-preset-agent]');
    expect(presetAgents.map((el) => el.dataset.presetAgent)).toEqual(["agy", "claude", "codex", "opencode"]);
    expect(($('[data-preset-form="new"] [data-preset-agent="codex"]') as HTMLButtonElement).disabled).toBe(true);
    expect(($('[data-preset-form="new"] [data-preset-agent="opencode"]') as HTMLButtonElement).disabled).toBe(false);
  });

  test("Sessions & Presets tab edits defaultAgent with AgentIcon and manages sessionPresets", async () => {
    const cfg = config();
    cfg.defaultAgent = "codex";
    const { requests } = mountSettings({
      routes: { "GET /api/config": cfg },
      catalogs: [agentCatalog("claude", { sonnet: ["low", "high"], opus: ["high", "max"] })],
    });
    await loaded();
    tap($('[data-settings-group="sessions"]')!);
    await waitFor(() => expect($('[data-agent-option="codex"]')).not.toBeNull());
    expect($('[data-agent-option="codex"]')?.getAttribute("aria-checked")).toBe("true");
    expect($('[data-agent-option="claude"] [data-agent-icon="claude"]')).not.toBeNull();

    tap($('[data-agent-option="agy"]')!);
    await waitFor(() => expect(sent("PUT", "/api/config", requests)).toHaveLength(1));
    expect((sent("PUT", "/api/config", requests)[0]!.body as LeashConfig).defaultAgent).toBe("agy");

    // Add a preset.
    tap(button("Add preset"));
    await waitFor(() => expect($('[data-preset-form="new"]')).not.toBeNull());
    typeInto($('input[name="preset-name"]') as HTMLInputElement, "Claude · Deep");
    tap($('[data-preset-agent="claude"]')!);
    choose($("#preset-picker-model") as HTMLSelectElement, "opus");
    tap(button("Save preset"));
    await waitFor(() => expect(sent("PUT", "/api/config", requests)).toHaveLength(2));
    const afterAdd = sent("PUT", "/api/config", requests)[1]!.body as LeashConfig;
    expect(afterAdd.sessionPresets).toHaveLength(1);
    expect(afterAdd.sessionPresets[0]).toMatchObject({ name: "Claude · Deep", agent: "claude", model: "opus" });

    // Edit the preset.
    const item = await waitFor(() => {
      const el = $("[data-preset-item]");
      expect(el).not.toBeNull();
      return el!;
    });
    tap(button("Edit", item));
    typeInto($('input[name="preset-name"]') as HTMLInputElement, "Claude · Max");
    tap(button("Update preset"));
    await waitFor(() => expect(sent("PUT", "/api/config", requests)).toHaveLength(3));
    expect((sent("PUT", "/api/config", requests)[2]!.body as LeashConfig).sessionPresets[0]?.name).toBe("Claude · Max");

    // Delete the preset.
    tap(button("Delete", $("[data-preset-item]")!));
    await waitFor(() => expect(sent("PUT", "/api/config", requests)).toHaveLength(4));
    expect((sent("PUT", "/api/config", requests)[3]!.body as LeashConfig).sessionPresets).toEqual([]);
  });

  test("Agents tab merges per-agent status into each agent section and truncates uninstalled agents", async () => {
    const cfg = config();
    cfg.agents.claude = { ...agent("claude"), model: "sonnet", effort: "high" };
    const { requests } = mountSettings({
      routes: {
        "GET /api/config": cfg,
        "GET /api/agents/diagnostics": [
          {
            agent: "claude",
            display_name: "Claude Code",
            cli_command: "claude",
            cli_found: true,
            cli_path: "/usr/local/bin/claude",
            cli_version: "2.0.0",
            acp_command: ["claude-agent-acp"],
            acp_ready: false,
            adapter_bin: "claude-agent-acp",
            adapter_installed: false,
            can_auto_install: true,
            install_hint: "npm i -g @zed-industries/claude-agent-acp",
          },
          {
            agent: "codex",
            display_name: "Codex",
            cli_command: "codex",
            cli_found: false,
            acp_command: ["codex-acp"],
            acp_ready: false,
            adapter_installed: false,
            can_auto_install: false,
            install_hint: "npm i -g @openai/codex",
          },
        ],
        "GET /api/multiplexers": [],
        "POST /api/agents/claude/install-adapter": { ok: true, command: "npm i -g claude-agent-acp", output: "installed ok" },
      },
      catalogs: [agentCatalog("claude", { sonnet: ["low", "high"], opus: ["high", "max"] })],
    });
    await loaded();
    tap($('[data-settings-group="agents"]')!);
    const claudeSection = await waitFor(() => {
      const el = $('[data-agent="claude"]');
      expect(el).not.toBeNull();
      expect(el!.textContent).toContain("CLI ready");
      return el!;
    });
    // No separate "Agent status" card below; status lives inside each agent section, sorted alphabetically.
    expect($('[data-settings-section="agent-status"]')).toBeNull();
    expect($$('[data-settings-panel="agents"] [data-agent]').map((el) => el.dataset.agent)).toEqual([
      "agy",
      "claude",
      "codex",
      "opencode",
    ]);
    expect(claudeSection.textContent).toContain("/usr/local/bin/claude");
    expect(claudeSection.textContent).toContain("ACP missing");

    const model = () => $('[data-config-field="agents.claude.model"] select') as HTMLSelectElement;
    expect(model().value).toBe("sonnet");
    expect(($("#cfg-agents-claude-model-effort") as HTMLSelectElement).value).toBe("high");

    // Uninstalled agent is truncated by default and can be expanded to configure custom paths.
    const codexSection = $('[data-agent="codex"]')!;
    expect(codexSection.dataset.agentTruncated).toBe("true");
    expect(codexSection.textContent).toContain("Not installed");
    expect($('[data-config-field="agents.codex.command"]')).toBeNull();
    tap(button("Configure", codexSection));
    await waitFor(() => expect($('[data-config-field="agents.codex.command"]')).not.toBeNull());
    expect(codexSection.dataset.agentTruncated).toBeUndefined();

    // Inline adapter install works inside the agent section.
    tap(button("Install adapter", claudeSection));
    await waitFor(() => expect(sent("POST", "/api/agents/claude/install-adapter", requests)).toHaveLength(1));
    await waitFor(() => expect($('[data-install-result="ok"]', claudeSection)?.textContent).toContain("installed ok"));

    choose(model(), "opus");
    await waitFor(() => expect(sent("PUT", "/api/config", requests)).toHaveLength(1));
    const body = sent("PUT", "/api/config", requests)[0]!.body as LeashConfig;
    expect(body.agents.claude.model).toBe("opus");
    expect(body.agents.claude.effort).toBe("high");

    tap($('[data-settings-group="runtime"]')!);
    await waitFor(() => expect(input("runtime")).not.toBeNull());
    expect(input("spawn.maxConcurrent")).not.toBeNull();
    await waitFor(() => expect($('[data-settings-section="mux-powerups"]')).not.toBeNull());
  });

  test("Notifications tab shows daemon-emitted events and lets you add custom events", async () => {
    const { requests } = mountSettings();
    await loaded();
    tap($('[data-settings-group="notifications"]')!);
    const approvalBox = await waitFor(() => {
      const el = $('input[name="notifications.events.approvalNeeded"]') as HTMLInputElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    // Missing from config.json defaults to enabled.
    expect(approvalBox.checked).toBe(true);
    tap(approvalBox);
    await waitFor(() => expect(sent("PUT", "/api/config", requests)).toHaveLength(1));
    expect((sent("PUT", "/api/config", requests)[0]!.body as LeashConfig).notifications.events.approvalNeeded).toBe(false);

    // Add a custom event key.
    typeInto($('input[name="custom-notification-event"]') as HTMLInputElement, "deploy.failed");
    tap(button("Add event"));
    await waitFor(() => expect(sent("PUT", "/api/config", requests)).toHaveLength(2));
    expect((sent("PUT", "/api/config", requests)[1]!.body as LeashConfig).notifications.events["deploy.failed"]).toBe(true);
    await waitFor(() => expect($('[data-custom-event="deploy.failed"]')).not.toBeNull());
  });

  test("Remote Hosts tab embeds the remotes manager", async () => {
    mountSettings({
      routes: {
        "GET /api/remotes": [
          {
            id: "box",
            name: "Dev box",
            transport: "http",
            remote_port: 47821,
            connected: true,
            has_token: true,
            sessions: 2,
            terminals: 1,
            prs: 0,
            effective_url: "https://box.ts.net",
          },
        ],
      },
    });
    await loaded();
    tap($('[data-settings-group="remotes"]')!);
    await waitFor(() => expect($('[data-remote="box"]')).not.toBeNull());
  });

  test("a daemon validation error shows on its field, in its group", async () => {
    mountSettings({ routes: { "PUT /api/config": () => jsonError(400, "routines.tickSec must be between 10 and 300") } });
    await loaded();
    tap($('[data-settings-group="routines"]')!);
    await waitFor(() => expect(input("routines.tickSec")).not.toBeNull());
    focusAndTypeAndBlur(input("routines.tickSec"), "45");
    await waitFor(() =>
      expect($('[data-field-error="routines.tickSec"]')?.textContent).toBe("routines.tickSec must be between 10 and 300"),
    );
    expect($('[data-settings-notice="error"]')?.textContent).toContain("routines.tickSec must be between 10 and 300");
    // Editing the field clears its error.
    focusAndTypeAndBlur(input("routines.tickSec"), "60");
    await waitFor(() => expect($('[data-field-error="routines.tickSec"]')?.textContent).toBe("routines.tickSec must be between 10 and 300"));
  });

  test("keeps the remote hosts that changed while the form was open", async () => {
    let calls = 0;
    const remote = { id: "box", name: "Box", transport: "http" as const, url: "http://box", remotePort: 47821 };
    const { requests } = mountSettings({
      routes: { "GET /api/config": () => (++calls === 1 ? config() : { ...config(), remotes: [remote] }) },
    });
    await loaded();
    focusAndTypeAndBlur(input("pollIntervalSec"), "90");
    await waitFor(() => expect(sent("PUT", "/api/config", requests)).toHaveLength(1));
    expect((sent("PUT", "/api/config", requests)[0]!.body as LeashConfig).remotes).toEqual([remote]);
  });

  test("JSON tab highlights syntax, fills available height, and validates/autosaves raw config.json on blur", async () => {
    const { requests } = mountSettings();
    await loaded();
    tap($('[data-settings-group="json"]')!);
    const editor = await waitFor(() => {
      const el = $("[data-raw-json-editor]") as HTMLTextAreaElement | null;
      expect(el).not.toBeNull();
      return el!;
    });

    // highlight.js tokenizes keys, strings and numbers in the backing layer.
    const highlight = $("[data-json-highlight]")!;
    expect(highlight.querySelector(".hljs-attr")?.textContent).toContain("runtime");
    expect(highlight.querySelector(".hljs-string")?.textContent).toContain("embedded");
    expect(highlight.querySelector(".hljs-number")).not.toBeNull();
    expect($("[data-json-editor-frame]")!.getBoundingClientRect().height).toBeGreaterThan(200);

    // Invalid JSON is rejected on blur and not saved.
    focusAndTypeAndBlur(editor, "{ broken json");
    await waitFor(() => expect($("[data-json-error]")?.textContent).toContain("Invalid JSON"));
    expect(sent("PUT", "/api/config", requests)).toHaveLength(0);

    // Valid JSON with invalid config value is also blocked.
    focusAndTypeAndBlur(editor, JSON.stringify({ ...config(), pollIntervalSec: 5 }, null, 2));
    await waitFor(() => expect($("[data-json-error]")?.textContent).toContain("pollIntervalSec must be >= 30"));
    expect(sent("PUT", "/api/config", requests)).toHaveLength(0);

    // Valid JSON saves on blur and syncs back to the form tabs.
    focusAndTypeAndBlur(editor, JSON.stringify({ ...config(), pollIntervalSec: 120 }, null, 2));
    await waitFor(() => expect(sent("PUT", "/api/config", requests)).toHaveLength(1));
    expect((sent("PUT", "/api/config", requests)[0]!.body as LeashConfig).pollIntervalSec).toBe(120);
    expect($("[data-json-error]")).toBeNull();

    tap($('[data-settings-group="general"]')!);
    await waitFor(() => expect(input("pollIntervalSec").value).toBe("120"));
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

  test("Daemon & Device tab always shows DaemonInfo even on desktop without push or token store", async () => {
    mountSettings({ platform: { kind: "desktop", setToken: undefined } });
    await loaded();
    tap($('[data-settings-group="device"]')!);
    await waitFor(() => expect($('[data-settings-card="daemon-info"]')).not.toBeNull());
    expect($('[data-settings-card="push"]')).toBeNull();
    expect($('[data-settings-card="token"]')).toBeNull();
  });

  test("Shortcuts tab lists every app shortcut group with keycaps", async () => {
    mountSettings();
    await loaded();
    tap($('[data-settings-group="shortcuts"]')!);
    const panel = await waitFor(() => {
      const el = $('[data-settings-panel="shortcuts"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect($$("[data-shortcuts-group]", panel).map((s) => s.dataset.shortcutsGroup)).toEqual([
      "navigation",
      "palette",
      "chat",
      "diff",
      "json",
    ]);
    for (const id of ["command-palette", "settings", "toggle-sidebar", "toggle-list-rail", "composer-send", "diff-jk", "json-indent"]) {
      const row = $(`[data-shortcut-item="${id}"]`, panel);
      expect(row).not.toBeNull();
      expect($$('[data-slot="kbd-group"]', row!).length).toBeGreaterThan(0);
      expect($$('kbd[data-slot="kbd"]', row!).length).toBeGreaterThan(0);
    }
  });
});

describe("config fields", () => {
  test("cover every LeashConfig key across form fields and dedicated editors", () => {
    const cfg = config();
    const leaves: string[] = [];
    const walk = (obj: Record<string, unknown>, prefix: string) => {
      for (const [k, v] of Object.entries(obj)) {
        const path = prefix ? `${prefix}.${k}` : k;
        // Dedicated editors inside Settings cover remotes, plugins, sessionPresets and notifications.events.
        if (path === "remotes" || path === "plugins" || path === "sessionPresets" || path === "notifications.events") continue;
        if (v && typeof v === "object" && !Array.isArray(v)) walk(v as Record<string, unknown>, path);
        else leaves.push(path);
      }
    };
    walk(cfg as unknown as Record<string, unknown>, "");
    // A model/effort pair is one field that edits both paths.
    const paths = new Set(CONFIG_FIELDS.flatMap((f) => [f.path, f.effortPath, f.modePath].filter((p): p is string => Boolean(p))));
    expect(leaves.filter((p) => !paths.has(p))).toEqual([]);
    expect(paths.has("notifications.events")).toBe(true);
    expect(groupOfField("sessionPresets")).toBe("sessions");
    expect(groupOfField("remotes")).toBe("remotes");
    expect(groupOfField("plugins.tailscale.hostname")).toBe("device");
  });

  test("read and write by dotted path", () => {
    const cfg = config();
    setConfigValue(cfg, "routines.tickSec", 60);
    expect(getConfigValue(cfg, "routines.tickSec")).toBe(60);
    expect(getConfigValue(cfg, "agents.codex.command")).toBe("codex");
  });

  test("validate config constraints and map daemon validation messages to fields", () => {
    expect(validateConfig(config())).toBeNull();
    expect(validateConfig({ ...config(), pollIntervalSec: 10 })?.path).toBe("pollIntervalSec");
    expect(validateConfig({ ...config(), routines: { ...config().routines, bunCommand: "  " } })?.path).toBe("routines.bunCommand");

    expect(fieldForError("pollIntervalSec must be >= 30")?.path).toBe("pollIntervalSec");
    expect(fieldForError("routines.tickSec must be between 10 and 300")?.path).toBe("routines.tickSec");
    expect(fieldForError("routines.bunCommand cannot be empty")?.path).toBe("routines.bunCommand");
    expect(fieldForError("invalid config JSON")).toBeNull();
    expect(groupOfField("routines.tickSec")).toBe("routines");
  });
});
