import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import "../../../apps/desktop-ui/src/index.css";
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

function typeDraft(box: HTMLTextAreaElement, value = "x") {
  box.value = value;
  box.dispatchEvent(new InputEvent("input", { bubbles: true }));
  flush();
}

async function openControls(): Promise<HTMLTextAreaElement> {
  const box = await promptBox();
  box.focus();
  typeDraft(box);
  return box;
}

const shiftTab = (el: HTMLElement) =>
  el.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));

const control = (kind: string) => $(`[data-composer-control="${kind}"]`);
const controlValue = (kind: string) => control(kind)?.getAttribute("data-composer-control-value");
const selectInput = (kind: string) => $(`[data-composer-select-input="${kind}"]`) as HTMLInputElement | null;

async function pick(kind: string, value: string, query?: string) {
  const input = selectInput(kind);
  if (input) {
    input.click();
    if (query !== undefined) {
      input.value = query;
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    }
  } else {
    const trigger = await vi.waitFor(() => {
      const el = $(`[data-composer-select-trigger="${kind}"]`);
      expect(el).not.toBeNull();
      return el!;
    });
    trigger.click();
    if (query !== undefined) {
      const search = await vi.waitFor(() => {
        const el = $(`[data-composer-select-search="${kind}"]`) as HTMLInputElement | null;
        expect(el).not.toBeNull();
        return el!;
      });
      search.value = query;
      search.dispatchEvent(new InputEvent("input", { bubbles: true }));
    }
  }
  flush();
  const option = await vi.waitFor(() => {
    const el = $(`[data-composer-option="${value}"]`);
    expect(el).not.toBeNull();
    return el!;
  });
  option.click();
  flush();
}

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

describe("composer controls", () => {
  test("the expanded composer shows mode, model and effort; the header no longer does", async () => {
    mount();
    await openControls();
    await vi.waitFor(() => expect(control("mode")).not.toBeNull());
    expect(controlValue("mode")).toBe("default");
    expect(controlValue("model")).toBe("opus");
    expect(controlValue("effort")).toBe("high");
    if (wide) {
      expect((selectInput("mode") as HTMLInputElement).value).toBe("Default");
      expect((selectInput("model") as HTMLInputElement).value).toBe("Opus");
      expect((selectInput("effort") as HTMLInputElement).value).toBe("high");
    } else {
      expect(control("mode")?.textContent).toContain("Default");
      expect(control("model")?.textContent).toContain("Opus");
      expect(control("effort")?.textContent).toContain("high");
      const row = $("[data-composer-controls]")!.getBoundingClientRect();
      const effort = control("effort")!.getBoundingClientRect();
      expect(effort.left).toBeGreaterThanOrEqual(row.left);
      expect(effort.right).toBeLessThanOrEqual(row.right + 1);
    }
    expect($("[data-header-model]")).toBeNull();
    expect($('header [role="group"][aria-label="Permission mode"]')).toBeNull();
    if (wide) {
      expect($("[data-composer-context]")?.textContent).toBe("42% ctx");
    } else {
      expect($("[data-composer-context]")).toBeNull();
    }
  });

  test("clicking the mode chip and Shift+Tab in the prompt box cycle the agent's modes", async () => {
    mount();
    const box = await openControls();
    await pick("mode", "acceptEdits");
    await vi.waitFor(() => expect(controlValue("mode")).toBe("acceptEdits"));
    expect(modeSets().map((r) => r.body)).toEqual([{ config_id: "mode", value: "acceptEdits" }]);

    if (wide) {
      shiftTab(box);
      await vi.waitFor(() => expect(controlValue("mode")).toBe("plan"));
      expect(modeSets().at(-1)?.body).toEqual({ config_id: "mode", value: "plan" });
    }
  });

  test("the mode select reaches every mode, bypassPermissions included", async () => {
    mount();
    await openControls();
    await pick("mode", "bypassPermissions");
    await vi.waitFor(() => expect(controlValue("mode")).toBe("bypassPermissions"));
    expect(modeSets().map((r) => r.body)).toEqual([{ config_id: "mode", value: "bypassPermissions" }]);
  });

  test("an agent without modes gets no mode chip", async () => {
    mount({ config_options: [MODEL, EFFORT] } as Partial<SessionSummary>);
    await openControls();
    await vi.waitFor(() => expect(control("model")).not.toBeNull());
    expect(control("mode")).toBeNull();
  });

  test("Shift+Tab outside the prompt box leaves the mode alone", async () => {
    mount();
    await openControls();
    await vi.waitFor(() => expect(control("mode")).not.toBeNull());
    shiftTab(document.body);
    await new Promise((r) => setTimeout(r, 50));
    expect(modeSets()).toHaveLength(0);
  });

  test("model and effort selects filter by typing and set the config option", async () => {
    mount();
    await openControls();

    await pick("model", "sonnet", "son");
    await vi.waitFor(() => expect(sent("POST", "/api/sessions/s1/config")).toHaveLength(1));
    expect(sent("POST", "/api/sessions/s1/config")[0]!.body).toEqual({ config_id: "model", value: "sonnet" });
    await vi.waitFor(() => expect(controlValue("model")).toBe("sonnet"));
    if (wide) {
      await vi.waitFor(() => expect((selectInput("model") as HTMLInputElement).value).toBe("Sonnet"));
    } else {
      await vi.waitFor(() => expect(control("model")?.textContent).toContain("Sonnet"));
    }

    await pick("effort", "low", "lo");
    await vi.waitFor(() => expect(sent("POST", "/api/sessions/s1/config")).toHaveLength(2));
    expect(sent("POST", "/api/sessions/s1/config")[1]!.body).toEqual({ config_id: "effort", value: "low" });
    await vi.waitFor(() => expect(controlValue("effort")).toBe("low"));
    if (wide) {
      await vi.waitFor(() => expect((selectInput("effort") as HTMLInputElement).value).toBe("low"));
    } else {
      await vi.waitFor(() => expect(control("effort")?.textContent).toContain("low"));
    }
  });

  test("the empty composer is one row with the attach button beside the placeholder", async () => {
    mount();
    const box = await promptBox();
    box.focus();
    flush();
    expect($("[data-composer-controls]")).toBeNull();
    const surface = $("[data-composer-surface]")!;
    const plus = $('[aria-label="Attach image or text file"]')!;
    const action = $('[aria-label="Queue prompt"], [aria-label="Send prompt"], [aria-label="Stop current turn"]')!;
    const p = plus.getBoundingClientRect();
    const i = box.getBoundingClientRect();
    const a = action.getBoundingClientRect();
    expect(p.right).toBeLessThanOrEqual(i.left + 1);
    expect(a.left).toBeGreaterThanOrEqual(i.right - 1);
    expect(Math.abs((p.top + p.bottom) / 2 - (i.top + i.bottom) / 2)).toBeLessThan(3);
    expect(Math.abs((a.top + a.bottom) / 2 - (i.top + i.bottom) / 2)).toBeLessThan(3);
    expect(surface.getBoundingClientRect().height).toBeLessThan(70);
    box.blur();
    flush();
    expect($("[data-composer-controls]")).toBeNull();
  });

  test("the chat scrolls behind the floating composer with a fading edge", async () => {
    mount();
    const box = await promptBox();
    const chat = box.closest("[data-session-chat]") as HTMLElement;
    const panel = $("[data-composer-surface]", chat)!.closest('[data-segment-panel="chat"]') as HTMLElement;
    const dock = $("[data-composer-dock]", panel)!;
    const fade = $("[data-composer-fade]", panel)!;
    const scroll = panel.querySelector(".scroll-touch") as HTMLElement;

    const dockHeight = await vi.waitFor(() => {
      const h = parseFloat(getComputedStyle(panel).getPropertyValue("--chat-dock-height"));
      expect(h).toBeGreaterThan(0);
      return h;
    });

    const panelRect = panel.getBoundingClientRect();
    const scrollRect = scroll.getBoundingClientRect();
    const dockRect = dock.getBoundingClientRect();
    const fadeRect = fade.getBoundingClientRect();

    // The timeline keeps the full height of the panel and runs under the dock.
    expect(Math.abs(scrollRect.bottom - panelRect.bottom)).toBeLessThan(1);
    expect(scrollRect.top).toBeLessThanOrEqual(panelRect.top + 1);
    expect(scrollRect.bottom - dockRect.top).toBeCloseTo(dockHeight, 0);

    // The dock floats: nothing paints an opaque footer below the timeline.
    expect(getComputedStyle(dock).position).toBe("absolute");
    expect(getComputedStyle(dock).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(Math.abs(dockRect.bottom - panelRect.bottom)).toBeLessThan(1);

    // The fade covers exactly the underlap, and the scroll can clear it.
    expect(fadeRect.height).toBeCloseTo(dockHeight, 0);
    expect(Math.abs(fadeRect.bottom - panelRect.bottom)).toBeLessThan(1);
    expect(parseFloat(getComputedStyle(scroll).paddingBottom)).toBeGreaterThan(dockHeight);
  });

  test("the header floats over the chat with its own fade", async () => {
    mount();
    const box = await promptBox();
    const chat = box.closest("[data-session-chat]") as HTMLElement;
    const header = $("[data-session-header]", chat)!;
    const content = header.nextElementSibling as HTMLElement;
    const panel = $('[data-segment-panel="chat"]', content)!;
    const scroll = panel.querySelector(".scroll-touch") as HTMLElement;
    const fade = $("[data-header-fade]", content)!;
    const pill = $("[data-session-title-trigger]", chat)!;

    const headerHeight = await vi.waitFor(() => {
      const h = parseFloat(getComputedStyle(content).getPropertyValue("--chat-header-height"));
      expect(h).toBeGreaterThan(0);
      return h;
    });

    const chatRect = chat.getBoundingClientRect();
    const headerRect = header.getBoundingClientRect();
    const pillRect = pill.getBoundingClientRect();
    const scrollRect = scroll.getBoundingClientRect();

    // No solid bar: a transparent overlay with round, floating controls.
    expect(getComputedStyle(header).position).toBe("absolute");
    expect(getComputedStyle(header).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(getComputedStyle(header).borderBottomWidth).toBe("0px");
    expect(Math.abs(headerRect.height - headerHeight)).toBeLessThan(1);
    expect(parseFloat(getComputedStyle(pill).borderTopLeftRadius)).toBeGreaterThan(pillRect.height / 2 - 1);

    // The title pill is centred, and the timeline starts below it while filling the panel.
    expect(Math.abs((pillRect.left + pillRect.right) / 2 - (chatRect.left + chatRect.right) / 2)).toBeLessThan(2);
    expect(scrollRect.top).toBeCloseTo(chatRect.top, 0);
    expect(parseFloat(getComputedStyle(scroll).paddingTop)).toBeGreaterThan(headerHeight);

    // The fade covers the header height and sits behind the floating bar.
    const fadeRect = fade.getBoundingClientRect();
    expect(fadeRect.height).toBeCloseTo(headerHeight, 0);
    expect(fadeRect.top).toBeCloseTo(chatRect.top, 0);
    expect(getComputedStyle(fade).zIndex).toBe("10");
    expect(getComputedStyle(header).zIndex).toBe("20");
    expect(getComputedStyle($("[data-header-fade]", content)!).pointerEvents).toBe("none");

    // The floating controls stay tappable even though the header passes scrolls through,
    // and the side buttons take the pill's height.
    const drawer = $("[data-session-drawer-trigger='true']", chat)!;
    const d = drawer.getBoundingClientRect();
    expect(Math.abs(d.height - pillRect.height)).toBeLessThan(1);
    expect(Math.abs(d.width - d.height)).toBeLessThan(1);
    expect(drawer.contains(document.elementFromPoint((d.left + d.right) / 2, (d.top + d.bottom) / 2))).toBe(true);
    const back = $('[aria-label="Back to sessions"]', chat);
    if (back) {
      const b = back.getBoundingClientRect();
      expect(Math.abs(b.height - pillRect.height)).toBeLessThan(1);
      expect(Math.abs(b.width - b.height)).toBeLessThan(1);
    }
  });

  test("on phones the title pill shows the active segment and the round back returns to chat", async () => {
    if (wide) return;
    mount();
    await promptBox();
    const chat = $('[data-session-chat="s1"]')!;
    $('[data-session-drawer-trigger="true"]', chat)!.click();
    flush();
    const diff = await vi.waitFor(() => {
      const el = $('[data-drawer-action="diff"]');
      expect(el).not.toBeNull();
      return el!;
    });
    diff.click();
    flush();

    await vi.waitFor(() => expect($("[data-session-title-trigger]", chat)?.textContent).toContain("Diff"));
    expect($("[data-subview-banner]", chat)).toBeNull();
    expect($('[data-segment-panel="diff"]', chat)?.getAttribute("aria-hidden")).toBeNull();

    $('[aria-label="Back to chat"]', chat)!.click();
    flush();
    await vi.waitFor(() => expect($('[data-segment-panel="chat"]', chat)?.getAttribute("aria-hidden")).toBeNull());
    expect($("[data-session-title-trigger]", chat)?.textContent).not.toContain("Diff");
  });

  test("on phones the effort chip stays visible beside a long model name", async () => {
    if (wide) return;
    const longModel: SessionConfigOptionInfo = {
      ...MODEL,
      current_value: "opencode-go/deepseek-v4.1-flash",
      options: [
        { value: "opencode-go/deepseek-v4.1-flash", name: "opencode-go/DeepSeek V4.1 Flash 1017" },
        { value: "sonnet", name: "Sonnet" },
      ],
    };
    mount({ config_options: [longModel, EFFORT, MODE] } as Partial<SessionSummary>);
    await openControls();
    const row = (await vi.waitFor(() => $("[data-composer-controls]")))!.getBoundingClientRect();
    const effort = control("effort")!.getBoundingClientRect();
    expect(effort.left).toBeGreaterThanOrEqual(row.left);
    expect(effort.right).toBeLessThanOrEqual(row.right + 1);
    expect(control("effort")?.textContent).toContain("high");
  });

  test("without choices the model is plain text and effort is left out", async () => {
    mount({ config_options: [], model: "gpt-5", effort: null } as Partial<SessionSummary>);
    await openControls();
    const model = await vi.waitFor(() => {
      const el = control("model");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(model.tagName).toBe("SPAN");
    expect(model.textContent).toBe("gpt-5");
    expect(control("effort")).toBeNull();
  });

  test("the controls appear only once there is a draft", async () => {
    mount();
    const box = await promptBox();
    box.focus();
    flush();
    expect($("[data-composer-controls]")).toBeNull();
    typeDraft(box);
    await vi.waitFor(() => expect($("[data-composer-controls]")).not.toBeNull());
    box.value = "";
    box.dispatchEvent(new InputEvent("input", { bubbles: true }));
    flush();
    await vi.waitFor(() => expect($("[data-composer-controls]")).toBeNull());
  });

  test("narrow keeps Shift+Tab out of the mode", async () => {
    if (wide) return;
    mount();
    const box = await openControls();
    await vi.waitFor(() => expect(control("mode")).not.toBeNull());
    shiftTab(box);
    await new Promise((r) => setTimeout(r, 50));
    expect(modeSets()).toHaveLength(0);
  });
});
