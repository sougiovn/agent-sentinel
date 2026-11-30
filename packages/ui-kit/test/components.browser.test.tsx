import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { Overlay } from "../src/components/Overlay";
import { SplitView } from "../src/components/SplitView";

const wide = window.innerWidth >= 1024;

let container: HTMLDivElement;
let dispose: (() => void) | undefined;

beforeEach(() => {
  container = document.createElement("div");
  container.style.height = "600px";
  document.body.appendChild(container);
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  container.remove();
});

describe("<Overlay>", () => {
  test(wide ? "is a dialog on wide screens" : "is a bottom sheet on narrow screens", async () => {
    dispose = render(
      () => (
        <Overlay open onOpenChange={() => {}} title="Remotes">
          <p data-testid="overlay-body">body</p>
        </Overlay>
      ),
      container,
    );
    // Dialog content may portal out of the container.
    const content = await vi.waitFor(() => {
      const el = document.querySelector("[data-overlay]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(content.getAttribute("data-overlay")).toBe(wide ? "dialog" : "sheet");
    expect(content.textContent).toContain("Remotes");
    expect(document.querySelector('[data-testid="overlay-body"]')).not.toBeNull();
  });

  test("renders nothing while closed", async () => {
    dispose = render(() => <Overlay open={false} onOpenChange={() => {}} title="Hidden" />, container);
    await new Promise((r) => setTimeout(r, 20));
    expect(document.querySelector("[data-overlay]")).toBeNull();
  });
});

describe("<SplitView>", () => {
  test(wide ? "puts list and detail side by side" : "pushes the detail over the list", async () => {
    dispose = render(
      () => (
        <SplitView
          list={<p data-testid="list">list</p>}
          detail={<p data-testid="detail">detail</p>}
          hasDetail
          onBack={() => {}}
        />
      ),
      container,
    );
    await vi.waitFor(() => expect(container.querySelector('[data-testid="detail"]')).not.toBeNull());
    expect(container.querySelector("[data-split]")?.getAttribute("data-split")).toBe(wide ? "side-by-side" : "stacked");
    expect(container.querySelector('[data-testid="list"]')).not.toBeNull();
  });
});
