import { describe, expect, test } from "vitest";
import type { BotProfile } from "../src/daemon/generated/protocol";
import { BotsManagerProvider, botSlug } from "../src/features/bots/BotsManager";
import { useOpenBotsManager } from "../src/features/bots/controller";
import { $, $$, button, mountAdmin, sent, tap, typeInto, useAdminTestEnv, waitFor, wide } from "./helpers-admin";

useAdminTestEnv();

const ARCHITECT = {
  id: "b1",
  slug: "architect",
  name: "Architect",
  avatar: "🏗️",
  color: "sky",
  agent: "claude",
  permission_mode: "ask",
  role: "Designs APIs",
  can_edit: true,
  instructions_md: "Think first.",
  model: null,
  effort: null,
} as BotProfile;

function Opener() {
  const open = useOpenBotsManager();
  return (
    <button type="button" data-open-bots="" onClick={() => open()}>
      Bots
    </button>
  );
}

function mountBots(bots: BotProfile[] = [ARCHITECT]) {
  let list = bots;
  return mountAdmin(
    () => (
      <BotsManagerProvider>
        <Opener />
      </BotsManagerProvider>
    ),
    {
      routes: {
        "GET /api/bots": () => list,
        "POST /api/bots": (req) => {
          const bot = { ...ARCHITECT, ...(req.body as object), id: "b2" } as BotProfile;
          list = [...list, bot];
          return bot;
        },
        "PATCH /api/bots/b1": (req) => {
          list = list.map((b) => (b.id === "b1" ? ({ ...b, ...(req.body as object) } as BotProfile) : b));
          return list[0];
        },
        "DELETE /api/bots/b1": () => {
          list = list.filter((b) => b.id !== "b1");
          return { deleted: true };
        },
        "POST /api/bots/sync-files": { imported: 2, updated: 1, skipped: 0, bots: [] },
      },
    },
  );
}

async function openManager(): Promise<HTMLElement> {
  const opener = await waitFor(() => {
    const el = $("[data-open-bots]");
    expect(el).not.toBeNull();
    return el!;
  });
  tap(opener);
  return waitFor(() => {
    const el = $("[data-bots-manager]");
    expect(el).not.toBeNull();
    return el!;
  });
}

const field = (name: string) => $(`[data-bot-editor] [name="${name}"]`) as HTMLInputElement;

describe("bots manager", () => {
  test("opens as a dialog on wide screens and a sheet on narrow ones, listing the bots", async () => {
    mountBots();
    const manager = await openManager();
    await waitFor(() => expect($$("[data-bot-id]", manager).map((el) => el.dataset.botId)).toEqual(["b1"]));
    expect(manager.closest(wide() ? '[data-overlay="dialog"]' : '[data-overlay="sheet"]')).not.toBeNull();
  });

  test("creates a bot whose handle follows its name", async () => {
    const { requests } = mountBots();
    const manager = await openManager();
    tap(button("+ New bot", manager));
    await waitFor(() => expect($("[data-bot-editor]")).not.toBeNull());
    typeInto(field("bot-name"), "Rust Expert");
    await waitFor(() => expect(field("bot-slug").value).toBe("rust-expert"));
    typeInto(field("bot-role"), "Fixes lifetimes");
    expect($('[data-bot-agent="codex"] img[data-agent-icon="codex"]')).not.toBeNull();
    tap($('[data-bot-agent="codex"]')!);
    tap(button("Save bot"));
    await waitFor(() => expect(sent("POST", "/api/bots", requests)).toHaveLength(1));
    expect(sent("POST", "/api/bots", requests)[0]!.body).toMatchObject({
      slug: "rust-expert",
      name: "Rust Expert",
      role: "Fixes lifetimes",
      agent: "codex",
      permission_mode: "ask",
    });
    await waitFor(() => expect($$("[data-bot-id]").length).toBe(2));
  });

  test("edits a bot with PATCH", async () => {
    const { requests } = mountBots();
    const manager = await openManager();
    const card = await waitFor(() => {
      const el = $('[data-bot-id="b1"]', manager);
      expect(el).not.toBeNull();
      return el!;
    });
    tap(button("Edit", card));
    await waitFor(() => expect(field("bot-name").value).toBe("Architect"));
    typeInto(field("bot-role"), "Reviews architecture");
    tap(button("Save bot"));
    await waitFor(() => expect(sent("PATCH", "/api/bots/b1", requests)).toHaveLength(1));
    expect(sent("PATCH", "/api/bots/b1", requests)[0]!.body).toMatchObject({ slug: "architect", role: "Reviews architecture" });
  });

  test("deletes a bot after confirming", async () => {
    const { requests } = mountBots();
    const manager = await openManager();
    const card = await waitFor(() => {
      const el = $('[data-bot-id="b1"]', manager);
      expect(el).not.toBeNull();
      return el!;
    });
    tap(button("Delete", card));
    expect(sent("DELETE", "/api/bots/b1", requests)).toHaveLength(0);
    tap(button("Confirm delete", card));
    await waitFor(() => expect(sent("DELETE", "/api/bots/b1", requests)).toHaveLength(1));
    await waitFor(() => expect($('[data-bot-id="b1"]')).toBeNull());
  });

  test("imports bot files and reports the counts", async () => {
    const { requests } = mountBots();
    const manager = await openManager();
    tap(button("Import .md", manager));
    await waitFor(() => expect($("[data-bots-sync-notice]")?.textContent).toBe("Imported 2, updated 1, skipped 0"));
    expect(sent("POST", "/api/bots/sync-files", requests)[0]!.body).toEqual({ cwd: null, overwrite_existing: false });
  });
});

describe("botSlug", () => {
  test("lowercases, dashes and trims to 24 characters", () => {
    expect(botSlug("  Rust Expert! ")).toBe("rust-expert");
    expect(botSlug("a".repeat(30))).toHaveLength(24);
    expect(botSlug("--x--")).toBe("x");
  });
});
