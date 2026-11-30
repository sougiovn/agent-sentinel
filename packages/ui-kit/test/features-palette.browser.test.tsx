import { describe, expect, test } from "vitest";
import { SentinelShell, type ShellView } from "../src/app/SentinelApp";
import { approvalsShellView } from "../src/features/approvals/Approvals";
import { CommandPaletteProvider, PaletteButton } from "../src/features/palette/CommandPalette";
import { filterCommands, usePaletteCommands, type PaletteCommand } from "../src/features/palette/commands";
import { RemotesHostSwitcher } from "../src/features/remotes/RemotesManager";
import { sessionsShellView } from "../src/features/sessions/SessionsView";
import { isApplePlatform } from "../src/lib/device";
import { session } from "./fixtures";
import { $, $$, mountAdmin, press, tap, typeInto, useAdminTestEnv, waitFor, wide } from "./helpers-admin";

useAdminTestEnv();

let ran: string[] = [];

function Contributor() {
  usePaletteCommands(() => [{ id: "test:hello", group: "Testing", title: "Say hello", run: () => void ran.push("hello") }]);
  return null;
}

function App() {
  const views: ShellView[] = [
    sessionsShellView(),
    approvalsShellView(),
    { id: "tickets", label: "Tickets", icon: "▤", render: () => <p data-testid="tickets-view">tickets</p> },
  ];
  return (
    <CommandPaletteProvider views={views}>
      <Contributor />
      <SentinelShell views={views} actions={<PaletteButton />} hostSwitcher={<RemotesHostSwitcher />} />
    </CommandPaletteProvider>
  );
}

function mountPalette() {
  ran = [];
  return mountAdmin(() => <App />, {
    sessions: [session("s1", { title: "Alpha", cwd: "/work/alpha", agent: "claude" }), session("s3", { title: "Beta", cwd: "/work/beta", agent: "codex" })],
  });
}

const palette = () => $("[data-command-palette]");
const commandIds = () => $$("[data-command]").map((el) => el.dataset.command);

async function ready() {
  await waitFor(() => expect($('[data-view="tickets"]') ?? $('[data-view="more"]')).not.toBeNull());
}

async function openPalette(): Promise<HTMLInputElement> {
  if (wide()) press({ key: "k", meta: isApplePlatform(), ctrl: !isApplePlatform() });
  else tap($("[data-palette-button]")!);
  return waitFor(() => {
    const input = $('[data-command-palette] input[name="palette-query"]') as HTMLInputElement | null;
    expect(input).not.toBeNull();
    return input!;
  });
}

describe("command palette", () => {
  test(wide() ? "Cmd/Ctrl+K opens it as a dialog" : "the header button opens it as a sheet", async () => {
    mountPalette();
    await ready();
    expect(palette()).toBeNull();
    await openPalette();
    expect(palette()!.closest(wide() ? '[data-overlay="palette"]' : '[data-overlay="sheet"]')).not.toBeNull();
    if (wide()) {
      await waitFor(() => expect(document.activeElement?.getAttribute("name")).toBe("palette-query"));
      // The hotkey toggles it closed again.
      press({ key: "k", meta: isApplePlatform(), ctrl: !isApplePlatform() });
      await waitFor(() => expect(palette()).toBeNull());
    }
  });

  test("lists views, sessions, hosts and contributed commands, grouped", async () => {
    mountPalette();
    await ready();
    await openPalette();
    await waitFor(() => expect(commandIds()).toContain("session:s3"));
    const ids = commandIds();
    expect(ids).toEqual(
      expect.arrayContaining(["action:new-session", "action:approvals", "view:sessions", "view:tickets", "session:s1", "hosts:manage", "test:hello"]),
    );
    expect(ids.indexOf("action:approvals")).toBeLessThan(ids.indexOf("view:tickets"));
    expect(ids.indexOf("view:tickets")).toBeLessThan(ids.indexOf("session:s1"));
    expect(ids.indexOf("hosts:manage")).toBeLessThan(ids.indexOf("test:hello"));
  });

  test("filters as you type and runs the highlighted command with Enter", async () => {
    mountPalette();
    await ready();
    const input = await openPalette();
    typeInto(input, "go tick");
    await waitFor(() => expect(commandIds()).toEqual(["view:tickets"]));
    press({ key: "Enter" }, input);
    await waitFor(() => expect($('[data-testid="tickets-view"]')).not.toBeNull());
    expect(location.hash).toBe("#/tickets");
    expect(palette()).toBeNull();
  });

  test("opening a session from the palette selects it", async () => {
    mountPalette();
    await ready();
    const input = await openPalette();
    typeInto(input, "beta");
    await waitFor(() => expect($('[data-command="session:s3"]')).not.toBeNull());
    tap($('[data-command="session:s3"]')!);
    await waitFor(() => expect(location.hash).toBe("#/session/s3"));
  });

  test("a contributed command runs", async () => {
    mountPalette();
    await ready();
    const input = await openPalette();
    typeInto(input, "hello");
    await waitFor(() => expect(commandIds()).toEqual(["test:hello"]));
    tap($('[data-command="test:hello"]')!);
    await waitFor(() => expect(ran).toEqual(["hello"]));
  });

  test("the hosts command opens the hosts manager", async () => {
    mountPalette();
    await ready();
    const input = await openPalette();
    typeInto(input, "remote host");
    await waitFor(() => expect($('[data-command="hosts:manage"]')).not.toBeNull());
    tap($('[data-command="hosts:manage"]')!);
    await waitFor(() => expect($("[data-remotes-panel]")).not.toBeNull());
  });
});

describe("filterCommands", () => {
  const cmd = (id: string, group: string, title: string, keywords?: string): PaletteCommand => ({ id, group, title, keywords, run: () => {} });

  test("matches every term and orders the known groups first", () => {
    const list = [
      cmd("x", "Custom", "Custom thing"),
      cmd("s", "Sessions", "Fix login", "claude"),
      cmd("v", "Views", "Go to PRs"),
      cmd("a", "Actions", "New session"),
    ];
    expect(filterCommands(list, "").map((c) => c.id)).toEqual(["a", "v", "s", "x"]);
    expect(filterCommands(list, "login claude").map((c) => c.id)).toEqual(["s"]);
    expect(filterCommands(list, "sessions").map((c) => c.id)).toEqual(["s"]);
    expect(filterCommands(list, "nothing")).toEqual([]);
  });
});
