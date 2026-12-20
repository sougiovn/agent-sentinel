import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import "../../../apps/desktop-ui/src/index.css";
import { LeashProviders, LeashShell } from "../src/app/LeashApp";
import type { SessionConfigOptionInfo, SessionSummary } from "../src/daemon/generated/protocol";
import type { FeatureSlots } from "../src/features/context";
import { LeashFeatures } from "../src/features/LeashFeatures";
import { sessionsShellView } from "../src/features/sessions/SessionsView";
import { nextMode } from "../src/lib/agent-modes";
import { COMPOSER_DRAFTS_STORAGE_KEY, clearAllInMemoryDraftAttachments } from "../src/lib/composer-drafts";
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
      <LeashProviders platform={platform} connection={connection}>
        <LeashFeatures slots={slots}>
          <LeashShell views={[sessionsShellView()]} />
        </LeashFeatures>
      </LeashProviders>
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
  localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
  clearAllInMemoryDraftAttachments();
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
  localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
  clearAllInMemoryDraftAttachments();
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
  test("the composer shows mode, model and effort without context info; desktop shows them even when empty", async () => {
    mount();
    if (wide) {
      await promptBox();
    } else {
      await openControls();
    }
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
    expect($("[data-composer-context]")).toBeNull();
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

  test("on narrow screens the empty composer is one row; on desktop it stays expanded", async () => {
    mount();
    const box = await promptBox();
    box.focus();
    flush();
    if (wide) {
      expect($("[data-composer-controls]")).not.toBeNull();
      const surface = $("[data-composer-surface]")!;
      const plus = $('[aria-label="Attach image or text file"]')!;
      const action = $('[aria-label="Queue prompt"], [aria-label="Send prompt"], [aria-label="Stop current turn"]')!;
      expect(getComputedStyle(surface).borderTopLeftRadius).toBe("10px");
      expect(parseFloat(getComputedStyle(plus).borderTopLeftRadius)).toBeGreaterThan(100);
      expect(parseFloat(getComputedStyle(action).borderTopLeftRadius)).toBeGreaterThan(100);
      box.blur();
      flush();
      expect($("[data-composer-controls]")).not.toBeNull();
      return;
    }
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

    const headerHeight = await vi.waitFor(() => {
      const h = parseFloat(getComputedStyle(content).getPropertyValue("--chat-header-height"));
      expect(h).toBeGreaterThan(0);
      return h;
    });

    const chatRect = chat.getBoundingClientRect();
    const headerRect = header.getBoundingClientRect();
    const scrollRect = scroll.getBoundingClientRect();

    // No solid bar: a transparent overlay with round, floating controls.
    expect(getComputedStyle(header).position).toBe("absolute");
    expect(getComputedStyle(header).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(getComputedStyle(header).borderBottomWidth).toBe("0px");
    expect(Math.abs(headerRect.height - headerHeight)).toBeLessThan(1);

    expect(scrollRect.top).toBeCloseTo(chatRect.top, 0);
    expect(parseFloat(getComputedStyle(scroll).paddingTop)).toBeGreaterThan(headerHeight);

    // The fade covers the header height and sits behind the floating bar.
    const fadeRect = fade.getBoundingClientRect();
    expect(fadeRect.height).toBeCloseTo(headerHeight, 0);
    expect(fadeRect.top).toBeCloseTo(chatRect.top, 0);
    expect(getComputedStyle(fade).zIndex).toBe("10");
    expect(getComputedStyle(header).zIndex).toBe("20");
    expect(getComputedStyle($("[data-header-fade]", content)!).pointerEvents).toBe("none");

    if (wide) {
      // Desktop removes both the floating center title pill and the floating Chat/Diff/Term pill.
      expect($("[data-session-title-trigger]", chat)).toBeNull();
      expect($("[data-segment-tab]", chat)).toBeNull();
      // The actions button lives in the topbar, with context usage shown beside it.
      expect($('[data-session-drawer-trigger="true"]', chat)).toBeNull();
      const trigger = $("[data-chat-actions-trigger]")!;
      expect(trigger.closest("[data-shell-header-actions]")).not.toBeNull();
      expect($("[data-chat-context]")?.textContent?.trim()).toBe("42%");
      // Opening the inline right rail exposes both Workspace navigation and session metadata.
      trigger.click();
      flush();
      const panel = await vi.waitFor(() => {
        const el = $("[data-chat-actions-panel]", chat);
        expect(el).not.toBeNull();
        return el!;
      });
      expect($('[role="dialog"]')).toBeNull();
      expect($('[data-drawer-action="diff"]', panel)).not.toBeNull();
      expect($("[data-session-metadata-sheet='true']", panel)).not.toBeNull();
    } else {
      // Narrow screens keep the floating round actions trigger, tappable and square.
      const drawer = $("[data-session-drawer-trigger='true']", chat)!;
      const d = drawer.getBoundingClientRect();
      expect(Math.abs(d.width - d.height)).toBeLessThan(1);
      expect(drawer.contains(document.elementFromPoint((d.left + d.right) / 2, (d.top + d.bottom) / 2))).toBe(true);
      const pill = $("[data-session-title-trigger]", chat)!;
      const pillRect = pill.getBoundingClientRect();
      expect(parseFloat(getComputedStyle(pill).borderTopLeftRadius)).toBeGreaterThan(pillRect.height / 2 - 1);
      expect(Math.abs((pillRect.left + pillRect.right) / 2 - (chatRect.left + chatRect.right) / 2)).toBeLessThan(2);
      expect(Math.abs(d.height - pillRect.height)).toBeLessThan(1);
      const back = $('[aria-label="Back to sessions"]', chat);
      if (back) {
        const b = back.getBoundingClientRect();
        expect(Math.abs(b.height - pillRect.height)).toBeLessThan(1);
        expect(Math.abs(b.width - b.height)).toBeLessThan(1);
      }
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

  test("on narrow screens the controls appear only once there is a draft", async () => {
    if (wide) return;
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

  test("deleting the whole draft restores the centered one-line composer", async () => {
    if (wide) return;
    mount();
    const box = await promptBox();
    box.focus();
    flush();
    const initial = box.getBoundingClientRect();
    typeDraft(box, "Line one\nLine two\nLine three");
    expect($("[data-composer-controls]")).not.toBeNull();
    typeDraft(box, "");
    await vi.waitFor(() => expect($("[data-composer-controls]")).toBeNull());
    await vi.waitFor(() => expect(box.style.height).toBe(""));
    const restored = box.getBoundingClientRect();
    expect(Math.abs(restored.height - initial.height)).toBeLessThan(1);
    const plus = $('[aria-label="Attach image or text file"]')!.getBoundingClientRect();
    expect(Math.abs((plus.top + plus.bottom) / 2 - (restored.top + restored.bottom) / 2)).toBeLessThan(2);
    const style = getComputedStyle(box);
    expect(style.paddingTop).toBe(style.paddingBottom);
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

  test("desktop uses compact buttons, slim-bordered controls, and pointer cursor across the whole control", async () => {
    mount({ status: "running" });
    await openControls();

    const attachBtn = $('button[aria-label="Attach image or text file"]')!;
    const sendBtn = $('button[aria-label="Queue prompt"]')!;
    const modeEl = control("mode")!;
    const modelEl = control("model")!;

    if (wide) {
      expect(attachBtn.getBoundingClientRect().height).toBeLessThanOrEqual(29);
      expect(sendBtn.getBoundingClientRect().height).toBeLessThanOrEqual(29);
      expect(modeEl.getBoundingClientRect().height).toBeLessThanOrEqual(29);
      expect(modelEl.getBoundingClientRect().height).toBeLessThanOrEqual(29);

      const input = selectInput("model")!;
      const trigger = $('button[aria-label="Open model choices"]', modelEl)!;
      expect(getComputedStyle(modelEl).cursor).toBe("pointer");
      expect(getComputedStyle(input).cursor).toBe("pointer");
      expect(getComputedStyle(trigger).cursor).toBe("pointer");
    } else {
      expect(attachBtn.getBoundingClientRect().height).toBeGreaterThanOrEqual(36);
      expect(sendBtn.getBoundingClientRect().height).toBeGreaterThanOrEqual(36);
    }

    expect(getComputedStyle(modeEl).borderTopWidth).toBe("1px");
    expect(getComputedStyle(modelEl).borderTopWidth).toBe("1px");
  });

  test("groups model options by explicit ACP group and filters by provider", async () => {
    const groupedModel: SessionConfigOptionInfo = {
      id: "model",
      name: "Model",
      category: "model",
      current_value: "gemini-neon",
      options: [
        { value: "gemini-neon", name: "Gemini Neon", group: "Gemini" },
        { value: "gemini-carbon", name: "Gemini Carbon", group: "Gemini" },
        { value: "claude-opus", name: "Claude Opus 5.5", group: "Anthropic" },
        { value: "gpt-5", name: "GPT-5", group: "OpenAI" },
      ],
    };
    mount({ agent: "agy", config_options: [groupedModel, EFFORT, MODE] } as Partial<SessionSummary>);
    await openControls();

    // Open model menu without filtering and verify all three provider groups render.
    const input = selectInput("model");
    if (input) {
      input.click();
    } else {
      $(`[data-composer-select-trigger="model"]`)!.click();
    }
    flush();

    await vi.waitFor(() => {
      const groups = [...document.querySelectorAll<HTMLElement>("[data-composer-option-group]")].map(
        (el) => el.dataset.composerOptionGroup,
      );
      expect(groups).toEqual(["Gemini", "Anthropic", "OpenAI"]);
    });

    // Filtering by provider name narrows choices and lets the user pick a model in that group.
    await pick("model", "claude-opus", "Anthropic");
    await vi.waitFor(() =>
      expect(sent("POST", "/api/sessions/s1/config").map((r) => r.body)).toContainEqual({
        config_id: "model",
        value: "claude-opus",
      }),
    );
  });

  test("groups ungrouped provider/model IDs by provider prefix", async () => {
    const slashModels: SessionConfigOptionInfo = {
      id: "model",
      name: "Model",
      category: "model",
      current_value: "opencode-go/deepseek-v4.1-flash",
      options: [
        { value: "opencode/big-pickle", name: "opencode/big-pickle" },
        { value: "opencode-go/deepseek-v4.1-flash", name: "opencode-go/deepseek-v4.1-flash" },
        { value: "opencode/gpt-5-nano", name: "opencode/gpt-5-nano" },
      ],
    };
    mount({ agent: "opencode", config_options: [slashModels, EFFORT, MODE] } as Partial<SessionSummary>);
    await openControls();

    const input = selectInput("model");
    if (input) {
      input.click();
    } else {
      $(`[data-composer-select-trigger="model"]`)!.click();
    }
    flush();

    await vi.waitFor(() => {
      const groups = [...document.querySelectorAll<HTMLElement>("[data-composer-option-group]")].map(
        (el) => el.dataset.composerOptionGroup,
      );
      expect(groups).toEqual(["opencode", "opencode-go"]);
    });
  });
});
