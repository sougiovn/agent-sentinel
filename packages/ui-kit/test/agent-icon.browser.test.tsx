import { afterEach, describe, expect, test } from "vitest";
import { render } from "@solidjs/web";
import { AgentIcon, agentLogo } from "../src/components/AgentIcon";

let container: HTMLDivElement | undefined;
let dispose: (() => void) | undefined;

function mount(node: () => ReturnType<typeof AgentIcon>) {
  container = document.createElement("div");
  document.body.appendChild(container);
  dispose = render(node, container);
  return container;
}

afterEach(() => {
  dispose?.();
  dispose = undefined;
  container?.remove();
});

describe("<AgentIcon>", () => {
  test("every built-in agent has a logo that loads", async () => {
    for (const agent of ["claude", "codex", "agy", "opencode"]) {
      const src = agentLogo(agent);
      expect(src, agent).toBeTruthy();
      const img = new Image();
      img.src = src!;
      await img.decode();
      expect(img.naturalWidth, agent).toBeGreaterThan(0);
    }
  });

  test("is decorative by default and named when it stands alone", () => {
    const root = mount(() => (
      <>
        <AgentIcon agent="claude" />
        <AgentIcon agent="codex" labelled />
      </>
    ));
    const [plain, labelled] = [...root.querySelectorAll("img")];
    expect(plain!.alt).toBe("");
    expect(labelled!.alt).toBe("Codex");
    expect(labelled!.title).toBe("Codex");
  });

  test("an agent without a logo gets its first letter", () => {
    const root = mount(() => <AgentIcon agent="gemini" labelled />);
    const badge = root.querySelector<HTMLElement>('[data-agent-icon="gemini"]')!;
    expect(badge.tagName).toBe("SPAN");
    expect(badge.textContent).toBe("g");
    expect(badge.getAttribute("role")).toBe("img");
    expect(root.querySelector("img")).toBeNull();
  });
});
