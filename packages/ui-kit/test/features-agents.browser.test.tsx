import { describe, expect, test, vi } from "vitest";
import type { AgentDiagnostic, MultiplexerInfo, TerminalSummary } from "../src/daemon/generated/protocol";
import { AgentsView } from "../src/features/agents/AgentsView";
import { terminal } from "./fixtures";
import { $, $$, button, mountAdmin, sent, tap, typeInto, useAdminTestEnv, waitFor } from "./helpers-admin";

useAdminTestEnv();

const DIAGNOSTICS: AgentDiagnostic[] = [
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
    acp_ready: true,
    adapter_installed: true,
    can_auto_install: false,
  },
];

const MUXES: MultiplexerInfo[] = [
  { name: "tmux", available: true, detail: "tmux 3.4", supports_embed_attach: true, sessions: [{ id: "main", label: "main: 3 windows" }] },
  { name: "rex", available: false, detail: "not installed", supports_embed_attach: true, sessions: [] },
];

function mountAgents(onTerminalCreated = vi.fn()) {
  const mounted = mountAdmin(() => <AgentsView />, {
    routes: {
      "GET /api/agents/diagnostics": DIAGNOSTICS,
      "GET /api/multiplexers": MUXES,
      "POST /api/agents/claude/install-adapter": { ok: true, command: "npm i -g claude-agent-acp", output: "added 1 package" },
      "PUT /api/agents/claude/config": { ok: true },
      "POST /api/multiplexers/tmux/attach": terminal("t-mux", { title: "tmux main" }),
    },
    slots: { onTerminalCreated },
  });
  return { ...mounted, onTerminalCreated };
}

const card = (agent: string) =>
  waitFor(() => {
    const el = $(`[data-agent="${agent}"]`);
    expect(el).not.toBeNull();
    return el!;
  });

describe("agents", () => {
  test("lists each agent's CLI and ACP state", async () => {
    mountAgents();
    const claude = await card("claude");
    expect(claude.textContent).toContain("CLI ready");
    expect(claude.textContent).toContain("ACP missing");
    expect(claude.textContent).toContain("/usr/local/bin/claude");
    expect((await card("codex")).textContent).toContain("CLI missing");
    expect($$("[data-mux]").map((el) => el.dataset.mux)).toEqual(["tmux", "rex"]);
  });

  test("installs a missing adapter and shows the output", async () => {
    const { requests } = mountAgents();
    const claude = await card("claude");
    tap(button("Install adapter", claude));
    await waitFor(() => expect(sent("POST", "/api/agents/claude/install-adapter", requests)).toHaveLength(1));
    await waitFor(() => expect($('[data-install-result="ok"]', claude)?.textContent).toContain("added 1 package"));
  });

  test("saves a command override", async () => {
    const { requests } = mountAgents();
    const claude = await card("claude");
    typeInto($('[name="claude-acp"]', claude) as HTMLInputElement, "my-acp --stdio");
    tap(button("Save", claude));
    await waitFor(() => expect(sent("PUT", "/api/agents/claude/config", requests)).toHaveLength(1));
    expect(sent("PUT", "/api/agents/claude/config", requests)[0]!.body).toEqual({
      command: "claude",
      acp_command: ["my-acp", "--stdio"],
    });
  });

  test("attaching a multiplexer session hands the terminal to the app", async () => {
    const { requests, onTerminalCreated } = mountAgents();
    const tmux = await waitFor(() => {
      const el = $('[data-mux="tmux"] [data-mux-session="main"]');
      expect(el).not.toBeNull();
      return button("Attach", el!);
    });
    tap(tmux);
    await waitFor(() => expect(onTerminalCreated).toHaveBeenCalledTimes(1));
    expect((onTerminalCreated.mock.calls[0]![0] as TerminalSummary).id).toBe("t-mux");
    expect(sent("POST", "/api/multiplexers/tmux/attach", requests)[0]!.body).toEqual({ target: "main" });
  });
});
