import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { SentinelProviders, SentinelShell } from "../src/app/SentinelApp";
import type { SessionConfigOptionInfo, SessionSummary } from "../src/daemon/generated/protocol";
import type { FeatureSlots } from "../src/features/context";
import { SentinelFeatures } from "../src/features/SentinelFeatures";
import { sessionsShellView } from "../src/features/sessions/SessionsView";
import { nextMode } from "../src/lib/agent-modes";
import { FakeWebSocket, fakeConnection, fakePlatform, type FakeRequest } from "./fake-daemon";
import { session } from "./fixtures";

const wide = window.innerWidth >= 1024;

const slots: FeatureSlots = { renderDiff: () => null, renderTerminal: () => null };

const MODEL: SessionConfigOptionInfo = {
  id: "model",
  name: "Model",
  category: "model",
  current_value: "opus",
  options: [
    { value: "opus", name: "Opus" },
    { value: "sonnet", name: "Sonnet" },
  ],
};
const EFFORT: SessionConfigOptionInfo = {
  id: "effort",
  name: "Effort",
  category: "thought_level",
  current_value: "high",
  options: [
    { value: "low", name: "low" },
    { value: "high", name: "high" },
  ],
};

const MODE: SessionConfigOptionInfo = {
  id: "mode",
  name: "Mode",
  category: "mode",
  current_value: "default",
  options: [
    { value: "default", name: "Default" },
    { value: "acceptEdits", name: "Accept Edits" },
    { value: "plan", name: "Plan" },
    { value: "auto", name: "Auto" },
    { value: "bypassPermissions", name: "Bypass Permissions" },
  ],
};

let container: HTMLDivElement;
let dispose: (() => void) | undefined;
let requests: FakeRequest[];
let current: SessionSummary;

const $ = (selector: string, root: ParentNode = document) => root.querySelector<HTMLElement>(selector);
const sent = (method: string, path: string) => requests.filter((r) => r.method === method && r.path === path);

function mount(extra: Partial<SessionSummary> = {}) {
  requests = [];
  current = session("s1", {
    agent: "claude",
    config_options: [MODEL, EFFORT, MODE],
    usage: { context_used: 42_000, context_size: 100_000 },
    ...extra,
  } as Partial<SessionSummary>);
  history.replaceState(null, "", "#/session/s1");
  const platform = fakePlatform();
  const connection = fakeConnection(platform, {
    requests,
    sessions: [current],
    handle: (req) => {
      if (req.method === "POST" && req.path === "/api/sessions/s1/config") {
        const { config_id, value } = req.body as { config_id: string; value: string };
        // Like the daemon: the session keeps the option it was given, also for later refetches
        // (the fake serves this same object).
        current.config_options = (current.config_options ?? []).map((o) =>
          o.id === config_id ? { ...o, current_value: value } : o,
        );
        return current;
      }
      return undefined;
    },
  });
  dispose = render(
    () => (
      <SentinelProviders platform={platform} connection={connection}>
        <SentinelFeatures slots={slots}>
          <SentinelShell views={[sessionsShellView()]} />
        </SentinelFeatures>
      </SentinelProviders>
    ),
    container,
  );
}

async function promptBox(): Promise<HTMLTextAreaElement> {
  return vi.waitFor(() => {
    const el = $('[data-session-chat="s1"] [data-prompt-input]');
    expect(el).not.toBeNull();
    return el as HTMLTextAreaElement;
  });
}

const shiftTab = (el: HTMLElement) =>
  el.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  container = document.createElement("div");
  container.style.height = "100vh";
  document.body.appendChild(container);
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  container.remove();
  vi.unstubAllGlobals();
  history.replaceState(null, "", location.pathname + location.search);
});

const modeSets = () => sent("POST", "/api/sessions/s1/config").filter((r) => (r.body as { config_id: string }).config_id === "mode");

test("the agent's modes cycle in order and never into bypassPermissions", () => {
  expect(nextMode(MODE.options, "default")).toBe("acceptEdits");
  expect(nextMode(MODE.options, "plan")).toBe("auto");
  expect(nextMode(MODE.options, "auto")).toBe("default");
  // From the bypass mode (picked in the menu), the cycle starts over.
  expect(nextMode(MODE.options, "bypassPermissions")).toBe("default");
  expect(nextMode([], "default")).toBeNull();
});

describe.runIf(wide)("composer status line (wide)", () => {
  test("shows mode, model, effort and context; the header no longer does", async () => {
    mount();
    await promptBox();
    const line = await vi.waitFor(() => {
      const el = $("[data-composer-status-line]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect($("[data-composer-mode]", line)?.textContent).toContain("Default");
    expect($('[data-status-line-item="model"]', line)?.textContent).toContain("Opus");
    expect($('[data-status-line-item="effort"]', line)?.textContent).toContain("effort: high");
    expect($('[data-status-line-item="context"]', line)?.textContent).toBe("42% ctx");
    expect($("[data-header-model]")).toBeNull();
    expect($('header [role="group"][aria-label="Permission mode"]')).toBeNull();
  });

  test("clicking the mode chip and Shift+Tab in the prompt box cycle the agent's modes", async () => {
    mount();
    const box = await promptBox();
    const chip = await vi.waitFor(() => $("[data-composer-mode]")!);
    chip.click();
    await vi.waitFor(() => expect($("[data-composer-mode]")?.dataset.composerMode).toBe("acceptEdits"));
    expect(modeSets().map((r) => r.body)).toEqual([{ config_id: "mode", value: "acceptEdits" }]);

    box.focus();
    const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
    box.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect($("[data-composer-mode]")?.dataset.composerMode).toBe("plan"));
    expect(modeSets().at(-1)?.body).toEqual({ config_id: "mode", value: "plan" });
  });

  test("the mode menu reaches every mode, bypassPermissions included", async () => {
    mount();
    await promptBox();
    (await vi.waitFor(() => $('[data-status-line-item="mode"]')!)).click();
    flush();
    const bypass = await vi.waitFor(() => {
      const el = $('[data-status-line-menu="mode"] [data-status-line-option="bypassPermissions"]');
      expect(el).not.toBeNull();
      return el!;
    });
    bypass.click();
    await vi.waitFor(() => expect($("[data-composer-mode]")?.dataset.composerMode).toBe("bypassPermissions"));
    expect(modeSets().map((r) => r.body)).toEqual([{ config_id: "mode", value: "bypassPermissions" }]);
  });

  test("an agent without modes gets no mode chip", async () => {
    mount({ config_options: [MODEL, EFFORT] } as Partial<SessionSummary>);
    await promptBox();
    await vi.waitFor(() => expect($('[data-status-line-item="model"]')).not.toBeNull());
    expect($("[data-composer-mode]")).toBeNull();
  });

  test("Shift+Tab outside the prompt box leaves the mode alone", async () => {
    mount();
    await promptBox();
    await vi.waitFor(() => $("[data-composer-mode]")!);
    shiftTab(document.body);
    await new Promise((r) => setTimeout(r, 50));
    expect(modeSets()).toHaveLength(0);
  });

  test("picking a model and an effort from their menus sets the config option", async () => {
    mount();
    await promptBox();
    const trigger = await vi.waitFor(() => $('[data-status-line-item="model"]')!);
    trigger.click();
    flush();
    const sonnet = await vi.waitFor(() => {
      const el = $('[data-status-line-menu="model"] [data-status-line-option="sonnet"]');
      expect(el).not.toBeNull();
      return el!;
    });
    sonnet.click();
    await vi.waitFor(() => expect(sent("POST", "/api/sessions/s1/config")).toHaveLength(1));
    expect(sent("POST", "/api/sessions/s1/config")[0]!.body).toEqual({ config_id: "model", value: "sonnet" });
    await vi.waitFor(() => expect($('[data-status-line-item="model"]')?.textContent).toContain("Sonnet"));

    $('[data-status-line-item="effort"]')!.click();
    flush();
    const low = await vi.waitFor(() => {
      const el = $('[data-status-line-menu="effort"] [data-status-line-option="low"]');
      expect(el).not.toBeNull();
      return el!;
    });
    low.click();
    await vi.waitFor(() => expect(sent("POST", "/api/sessions/s1/config")).toHaveLength(2));
    expect(sent("POST", "/api/sessions/s1/config")[1]!.body).toEqual({ config_id: "effort", value: "low" });
  });

  test("without choices the model is plain text and effort is left out", async () => {
    mount({ config_options: [], model: "gpt-5", effort: null } as Partial<SessionSummary>);
    await promptBox();
    const model = await vi.waitFor(() => $('[data-status-line-item="model"]')!);
    expect(model.tagName).toBe("SPAN");
    expect(model.textContent).toBe("gpt-5");
    expect($('[data-status-line-item="effort"]')).toBeNull();
  });
});

describe.runIf(!wide)("composer status line (narrow)", () => {
  test("is not shown; Shift+Tab in the prompt box does nothing", async () => {
    mount();
    const box = await promptBox();
    expect($("[data-composer-status-line]")).toBeNull();
    expect($("[data-header-model]")?.textContent).toContain("Opus");
    shiftTab(box);
    await new Promise((r) => setTimeout(r, 50));
    expect(modeSets()).toHaveLength(0);
  });
});
