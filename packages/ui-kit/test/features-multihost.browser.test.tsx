import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { createComponent, render } from "@solidjs/web";
import { LeashProviders, LeashShell } from "../src/app/LeashApp";
import { createDaemonConnection } from "../src/daemon/connection";
import type { LeashConfig, PrListEntry, RemoteHostStatus } from "../src/daemon/generated/protocol";
import { approvalsShellView } from "../src/features/approvals/Approvals";
import { artifactsShellView } from "../src/features/artifacts/view";
import { HeaderBreadcrumb } from "../src/features/HeaderBreadcrumb";
import { LeashFeatures } from "../src/features/LeashFeatures";
import { CommandPaletteProvider, PaletteButton } from "../src/features/palette/CommandPalette";
import { projectsShellView } from "../src/features/projects/view";
import { prsShellView } from "../src/features/prs/view";
import { RemotesHostSwitcher } from "../src/features/remotes/RemotesManager";
import { sessionsShellView } from "../src/features/sessions/SessionsView";
import { SettingsView } from "../src/features/settings/SettingsView";
import { FakeWebSocket, fakeDaemonFetch, fakePlatform, type FakeDaemonOptions, type FakeRequest } from "./fake-daemon";
import { approval, artifact, projectDetail, projectSummary, session } from "./fixtures";
import { $, $$, button, tap, typeInto, useAdminTestEnv, waitFor, wide } from "./helpers-admin";

useAdminTestEnv();

let activeDispose: (() => void) | undefined;
let activeContainer: HTMLDivElement | undefined;

beforeAll(async () => {
  await Promise.all([
    import("../src/features/projects/ProjectsView"),
    import("../src/features/prs/PrsView"),
    import("../src/features/artifacts/ArtifactsView"),
  ]);
});

afterEach(() => {
  activeDispose?.();
  activeDispose = undefined;
  activeContainer?.remove();
  activeContainer = undefined;
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith("leash:host-section-collapsed:")) localStorage.removeItem(key);
  }
});

const LOCAL_URL = "http://daemon.test";
const VPS_URL = "http://vps.test";
const LAB_URL = "http://lab.test";

function remoteStatus(id: string, name: string, extra: Partial<RemoteHostStatus> = {}): RemoteHostStatus {
  return {
    id,
    name,
    transport: "http",
    connected: true,
    auto_connect: true,
    effective_url: id === "vps" ? VPS_URL : LAB_URL,
    remote_port: 47821,
    has_token: false,
    sessions: 1,
    terminals: 0,
    prs: 0,
    ...extra,
  };
}

function fakeConfig(defaultAgent: "claude" | "codex"): LeashConfig {
  return {
    defaultAgent,
    agents: {},
    repos: [],
    remotes: [],
    sessionPresets: [],
    notifications: { enabled: true, events: {} },
  } as unknown as LeashConfig;
}

function fakePr(id: string, title: string, sessionId: string): PrListEntry {
  return {
    id,
    repo: "acme/app",
    number: 42,
    title,
    url: "https://github.com/acme/app/pull/42",
    branch: "feat/multi-host",
    base_branch: "main",
    session_id: sessionId,
    pr_lifecycle: "open",
    watch_paused: false,
    unresolved_count: 0,
    unaddressed_human_count: 0,
    draft_count: 0,
    ci_state: "success",
    updated_at_ms: 100,
  } as unknown as PrListEntry;
}

function mountMultiHost(opts: {
  local?: FakeDaemonOptions;
  vps?: FakeDaemonOptions;
  lab?: FakeDaemonOptions;
  remotes?: RemoteHostStatus[];
  ui?: () => ReturnType<typeof createComponent>;
} = {}) {
  const calls: string[] = [];
  const localRequests: FakeRequest[] = [];
  const vpsRequests: FakeRequest[] = [];
  const labRequests: FakeRequest[] = [];
  let remotes = opts.remotes ?? [
    remoteStatus("vps", "Dev VPS", { connected: true, auto_connect: true, effective_url: VPS_URL }),
    remoteStatus("lab", "Lab Box", { connected: false, auto_connect: false, effective_url: null }),
  ];

  const localCfg = fakeConfig("claude");
  const vpsCfg = fakeConfig("codex");

  const localFetch = fakeDaemonFetch({
    ...opts.local,
    requests: localRequests,
    handle: (req) => {
      const custom = opts.local?.handle?.(req);
      if (custom !== undefined) return custom;
      if (req.method === "GET" && req.path === "/api/remotes") return remotes;
      if (req.method === "POST" && req.path === "/api/remotes/lab/connect") {
        const next = remoteStatus("lab", "Lab Box", { connected: true, auto_connect: false, effective_url: LAB_URL });
        remotes = remotes.map((r) => (r.id === "lab" ? next : r));
        return next;
      }
      if (req.method === "GET" && /^\/api\/remotes\/[^/]+\/token$/.test(req.path)) return { token: null };
      if (req.method === "GET" && req.path === "/api/config") return localCfg;
      if (req.method === "PUT" && req.path === "/api/config") {
        Object.assign(localCfg, req.body);
        return { ok: true };
      }
      return undefined;
    },
  });

  const vpsFetch = fakeDaemonFetch({
    ...opts.vps,
    requests: vpsRequests,
    handle: (req) => {
      const custom = opts.vps?.handle?.(req);
      if (custom !== undefined) return custom;
      if (req.method === "GET" && req.path === "/api/config") return vpsCfg;
      if (req.method === "PUT" && req.path === "/api/config") {
        Object.assign(vpsCfg, req.body);
        return { ok: true };
      }
      if (req.method === "POST" && /^\/api\/sessions\/[^/]+\/prompt$/.test(req.path)) return { ok: true };
      if (req.method === "POST" && /^\/api\/sessions\/[^/]+\/approvals\/[^/]+$/.test(req.path)) return { ok: true };
      if (req.method === "POST" && req.path === "/api/sessions") {
        const body = req.body as { agent?: string; cwd?: string };
        return session("vps-new", {
          title: "VPS New",
          agent: (body.agent as "claude" | "codex") ?? "codex",
          cwd: body.cwd ?? "/srv/app",
        });
      }
      if (req.method === "PATCH" && /^\/api\/sessions\/[^/]+$/.test(req.path)) {
        const id = req.path.split("/").pop()!;
        const body = req.body as { title?: string };
        return session(id, { title: body.title ?? id, cwd: "/work/app" });
      }
      return undefined;
    },
  });

  const labFetch = fakeDaemonFetch({
    ...opts.lab,
    requests: labRequests,
  });

  const multiFetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), LOCAL_URL);
    calls.push(`${init?.method ?? "GET"} ${url.origin}${url.pathname}`);
    if (url.origin === VPS_URL) return vpsFetch(input, init);
    if (url.origin === LAB_URL) return labFetch(input, init);
    return localFetch(input, init);
  }) as typeof globalThis.fetch;

  const platform = fakePlatform();
  const connection = createDaemonConnection({ ...platform, fetch: multiFetch });

  const container = document.createElement("div");
  container.style.height = "100vh";
  document.body.appendChild(container);
  activeContainer = container;

  activeDispose = render(
    () =>
      createComponent(LeashProviders, {
        platform,
        connection,
        get children() {
          return createComponent(LeashFeatures, {
            get children() {
              if (opts.ui) return opts.ui();
              const views = [
                sessionsShellView(),
                projectsShellView(),
                approvalsShellView(),
                prsShellView(),
                artifactsShellView(),
              ];
              return createComponent(CommandPaletteProvider, {
                views,
                get children() {
                  return createComponent(LeashShell, {
                    views,
                    headerLeft: createComponent(HeaderBreadcrumb, { views }),
                    actions: createComponent(PaletteButton, {}),
                    hostSwitcher: createComponent(RemotesHostSwitcher, {}),
                  });
                },
              });
            },
          });
        },
      }),
    container,
  );

  return { calls, localRequests, vpsRequests, labRequests, localCfg, vpsCfg };
}

async function openSocket(prefix: string): Promise<FakeWebSocket> {
  const ws = await waitFor(() => {
    const found = FakeWebSocket.instances.find((s) => s.url.startsWith(prefix));
    expect(found).toBeDefined();
    return found!;
  });
  ws.open();
  return ws;
}

describe("multi-host unified experience", () => {
  test("auto-connects enabled remotes, groups sessions by host without ID collision, and routes remote prompts", async () => {
    const { calls } = mountMultiHost({
      local: {
        sessions: [session("shared", { title: "Local work", cwd: "/work/app", agent: "claude", status: "idle" })],
      },
      vps: {
        sessions: [session("shared", { title: "VPS work", cwd: "/work/app", agent: "codex", status: "idle" })],
      },
      lab: {
        sessions: [session("lab-1", { title: "Lab experiment", cwd: "/work/lab", agent: "claude", status: "idle" })],
      },
    });

    await openSocket("ws://daemon.test/");
    await openSocket("ws://vps.test/");

    // Local and auto-connected Dev VPS appear together under collapsible Host sections.
    await waitFor(() => {
      expect($('[data-host-section="local"]')).not.toBeNull();
      expect($('[data-host-section="vps"]')).not.toBeNull();
      expect($('[data-host-section="lab"]')).not.toBeNull();
    });
    await waitFor(() => {
      expect($('[data-host-section="local"]')?.textContent).toContain("Local work");
      expect($('[data-host-section="vps"]')?.textContent).toContain("VPS work");
    });

    // auto_connect: false host does NOT auto-connect until clicked.
    expect(FakeWebSocket.instances.some((s) => s.url.startsWith("ws://lab.test/"))).toBe(false);
    expect($('[data-host-connect="lab"]')).not.toBeNull();

    // Clicking the remote session with the identical ID opens host-qualified route & routes prompt to VPS.
    const vpsSessionBtn = await waitFor(() => {
      const btn = $('[data-host-section="vps"] [data-session-id="shared"]');
      expect(btn).not.toBeNull();
      return btn!;
    });
    tap(vpsSessionBtn);
    await waitFor(() => expect(location.hash).toBe("#/host/vps/session/shared"));
    await waitFor(() => expect(calls.some((c) => c === `GET ${VPS_URL}/api/sessions/shared`)).toBe(true));

    // Send a prompt — it goes to VPS, not Local.
    const box = await waitFor(() => {
      const el = $("[data-composer-surface] textarea") as HTMLTextAreaElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    typeInto(box, "run remote tests");
    tap($('[aria-label="Send prompt"]')!);
    await waitFor(() => expect(calls).toContain(`POST ${VPS_URL}/api/sessions/shared/prompt`));
    expect(calls).not.toContain(`POST ${LOCAL_URL}/api/sessions/shared/prompt`);

    // Back to list on phone so we can test collapsing & manual Connect on Lab.
    if (!wide()) {
      const back = $('[aria-label="Back"]');
      if (back) tap(back);
    }

    // Collapsing a host section hides its rows and persists.
    const vpsToggle = await waitFor(() => {
      const el = $('[data-host-toggle="vps"]');
      expect(el).not.toBeNull();
      return el!;
    });
    tap(vpsToggle);
    await waitFor(() => expect($('[data-host-section="vps"] [data-session-id="shared"]')).toBeNull());
    expect(localStorage.getItem("leash:host-section-collapsed:sessions:vps")).toBe("1");

    // Clicking Connect on Lab connects it on demand and loads its session.
    tap($('[data-host-connect="lab"]')!);
    await openSocket("ws://lab.test/");
    await waitFor(() => expect($('[data-host-section="lab"]')?.textContent).toContain("Lab experiment"));
  });

  test("remote WebSocket notifications show host-tagged toast and navigate directly to the remote session", async () => {
    mountMultiHost({
      local: { sessions: [session("s-local", { title: "Local chat", cwd: "/work/a" })] },
      vps: { sessions: [session("s-remote", { title: "VPS deploy", cwd: "/work/b" })] },
      remotes: [remoteStatus("vps", "Dev VPS")],
    });

    await openSocket("ws://daemon.test/");
    const vpsWs = await openSocket("ws://vps.test/");
    await waitFor(() => expect($('[data-host-section="vps"]')).not.toBeNull());

    vpsWs.emit({
      type: "notification",
      event: "turn_completed",
      title: "Deploy finished",
      body: "All pods healthy",
      session_id: "s-remote",
      link: "session/s-remote",
      url: null,
    });

    const toast = await waitFor(() => {
      const el = $("[data-toast]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect(toast.textContent).toContain("[Dev VPS] Deploy finished");
    tap(button("Open Session", toast));
    await waitFor(() => expect(location.hash).toBe("#/host/vps/session/s-remote"));
  });

  test("unifies Projects, Approvals, and duplicate PRs across hosts", async () => {
    const localProj = projectSummary("p-1", { title: "Local Launch" });
    const vpsProj = projectSummary("p-1", { title: "VPS Migration" });
    const { calls } = mountMultiHost({
      local: {
        sessions: [session("s1", { title: "Local PR agent", cwd: "/work/a" })],
        projects: [localProj],
        projectDetails: { "p-1": projectDetail(localProj) },
        approvals: [approval("s1", "req-local", 10)],
        prs: [fakePr("acme/app#42", "Shared PR", "s1")],
      },
      vps: {
        sessions: [session("s1", { title: "VPS PR agent", cwd: "/work/a" })],
        projects: [vpsProj],
        projectDetails: { "p-1": projectDetail(vpsProj) },
        approvals: [approval("s1", "req-vps", 20)],
        prs: [fakePr("acme/app#42", "Shared PR", "s1")],
      },
      remotes: [remoteStatus("vps", "Dev VPS")],
    });

    await openSocket("ws://daemon.test/");
    await openSocket("ws://vps.test/");

    // Projects view lists both projects under their respective hosts and routes remote detail to VPS.
    tap($('[data-view="projects"]')!);
    await waitFor(() => {
      expect($('[data-host-section="local"]')?.textContent).toContain("Local Launch");
      expect($('[data-host-section="vps"]')?.textContent).toContain("VPS Migration");
    });
    tap($('[data-host-section="vps"] [data-project-id="p-1"]')!);
    await waitFor(() => expect(location.hash).toBe("#/host/vps/projects/p-1"));
    await waitFor(() => expect(calls).toContain(`GET ${VPS_URL}/api/projects/p-1`));

    // Approvals view shows both hosts' approvals under their sections.
    const approvalsTab = $('[data-view="approvals"]');
    if (approvalsTab) tap(approvalsTab);
    else {
      location.hash = "#/approvals";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    }
    await waitFor(() => {
      expect($('[data-host-section="local"]')?.textContent).toContain("req-local");
      expect($('[data-host-section="vps"]')?.textContent).toContain("req-vps");
    });

    // PRs view shows the same PR watched on both daemons under each host section.
    const prsTab = $('[data-view="prs"]');
    if (prsTab) tap(prsTab);
    else {
      location.hash = "#/prs";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    }
    await waitFor(() => {
      expect($$('[data-pr-id="acme/app#42"]').length).toBe(2);
      expect($('[data-host-section="local"] [data-pr-id="acme/app#42"]')).not.toBeNull();
      expect($('[data-host-section="vps"] [data-pr-id="acme/app#42"]')).not.toBeNull();
    });
  });

  test("Settings host picker edits local and remote daemon configs independently", async () => {
    const { calls } = mountMultiHost({
      remotes: [remoteStatus("vps", "Dev VPS")],
      ui: () => createComponent(SettingsView, { initialGroup: "sessions" }),
    });

    await openSocket("ws://daemon.test/");
    await openSocket("ws://vps.test/");

    // Host selector bar appears when remote hosts are configured.
    const vpsChoice = await waitFor(() => {
      const el = $('[data-settings-host-bar] [data-host-choice="vps"]');
      expect(el).not.toBeNull();
      return el!;
    });
    await waitFor(() => expect(calls).toContain(`GET ${LOCAL_URL}/api/config`));

    // Switching to Dev VPS loads its config from http://vps.test.
    tap(vpsChoice);
    await waitFor(() => expect(calls).toContain(`GET ${VPS_URL}/api/config`));
    await waitFor(() =>
      expect($('[data-config-field="defaultAgent"] [data-agent-option="codex"]')?.getAttribute("aria-checked")).toBe(
        "true",
      ),
    );
  });

  test("NewSessionOverlay host picker creates sessions on the chosen remote host", async () => {
    const { calls } = mountMultiHost({
      local: { sessions: [session("s-local", { title: "Local chat", cwd: "/local/repo" })] },
      vps: { sessions: [session("s-vps", { title: "VPS chat", cwd: "/srv/repo" })] },
      remotes: [remoteStatus("vps", "Dev VPS")],
    });

    await openSocket("ws://daemon.test/");
    await openSocket("ws://vps.test/");
    await waitFor(() => expect($('[data-host-section="vps"]')).not.toBeNull());

    // Open New Session dialog via the per-host "+" button on Dev VPS (or header "+ New" + host picker).
    tap($('[aria-label="New session on Dev VPS"]')!);
    const dialog = await waitFor(() => {
      const el = $("[data-new-session]");
      expect(el).not.toBeNull();
      return el!;
    });
    expect($('[data-host-choice="vps"]', dialog)?.getAttribute("aria-checked")).toBe("true");
    await waitFor(() => expect(calls).toContain(`GET ${VPS_URL}/api/config`));

    typeInto($("#new-session-cwd", dialog) as HTMLInputElement, "/srv/new-app");
    tap(button("Start ACP session"));
    await waitFor(() => expect(calls).toContain(`POST ${VPS_URL}/api/sessions`));
    expect(calls).not.toContain(`POST ${LOCAL_URL}/api/sessions`);
    await waitFor(() => expect(location.hash).toBe("#/host/vps/session/vps-new"));
  });

  test("CommandPalette lists remote sessions and host actions; HeaderBreadcrumb badges remote sessions", async () => {
    mountMultiHost({
      local: { sessions: [session("s-local", { title: "Local Alpha", cwd: "/work/a" })] },
      vps: { sessions: [session("s-vps", { title: "Remote Beta", cwd: "/srv/b" })] },
      remotes: [
        remoteStatus("vps", "Dev VPS"),
        remoteStatus("lab", "Lab Box", { connected: false, auto_connect: false, effective_url: null }),
      ],
    });

    await openSocket("ws://daemon.test/");
    await openSocket("ws://vps.test/");
    await waitFor(() => expect($('[data-host-section="vps"]')?.textContent).toContain("Remote Beta"));

    tap($("[data-palette-button]")!);
    await waitFor(() => expect($("[data-command-palette]")).not.toBeNull());
    // Remote session and Connect/Disconnect host actions are present.
    await waitFor(() => {
      expect($('[data-command="session:vps:s-vps"]')?.textContent).toContain("[Dev VPS]");
      expect($('[data-command="hosts:disconnect:vps"]')).not.toBeNull();
      expect($('[data-command="hosts:connect:lab"]')).not.toBeNull();
    });

    tap($('[data-command="session:vps:s-vps"]')!);
    await waitFor(() => expect(location.hash).toBe("#/host/vps/session/s-vps"));
    if (wide()) {
      await waitFor(() => expect($('[data-header-breadcrumb="session"] [data-host-badge="vps"]')).not.toBeNull());
    }
  });

  test("resolves remote approvals and unifies Artifacts across hosts", async () => {
    const remoteApproval = approval("s-vps", "req-vps", 20);
    remoteApproval.options = [{ option_id: "allow-once", name: "Allow once", kind: "allow_once" }];
    const { calls } = mountMultiHost({
      local: {
        sessions: [session("s-local", { title: "Local work" })],
        artifacts: [artifact("a1111111111111111111111111111111", { title: "Local Report" })],
      },
      vps: {
        sessions: [session("s-vps", { title: "VPS work" })],
        approvals: [remoteApproval],
        artifacts: [artifact("b2222222222222222222222222222222", { title: "VPS Report" })],
      },
      remotes: [remoteStatus("vps", "Dev VPS")],
    });

    await openSocket("ws://daemon.test/");
    await openSocket("ws://vps.test/");

    // Resolve remote approval and verify it hits the VPS daemon, not local.
    const approvalsTab = $('[data-view="approvals"]');
    if (approvalsTab) tap(approvalsTab);
    else {
      location.hash = "#/approvals";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    }
    const allowBtn = await waitFor(() => {
      const section = $('[data-host-section="vps"]');
      expect(section).not.toBeNull();
      return button("Allow once", section!);
    });
    tap(allowBtn);
    await waitFor(() => expect(calls).toContain(`POST ${VPS_URL}/api/sessions/s-vps/approvals/req-vps`));
    expect(calls).not.toContain(`POST ${LOCAL_URL}/api/sessions/s-vps/approvals/req-vps`);

    // Artifacts view groups local and remote artifacts under host sections and uses host-qualified route.
    location.hash = "#/artifacts";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await waitFor(() => {
      expect($('[data-host-section="local"]')?.textContent).toContain("Local Report");
      expect($('[data-host-section="vps"]')?.textContent).toContain("VPS Report");
    });
    tap($('[data-host-section="vps"] [data-artifact-id="b2222222222222222222222222222222"]')!);
    await waitFor(() =>
      expect(location.hash).toBe("#/host/vps/artifacts/b2222222222222222222222222222222"),
    );
  });

  test("single-host mode renders without extra host section chrome", async () => {
    mountMultiHost({
      local: {
        sessions: [session("s-only", { title: "Solo session", cwd: "/work/solo" })],
      },
      remotes: [],
    });

    await openSocket("ws://daemon.test/");
    await waitFor(() => expect($('[data-session-id="s-only"]')).not.toBeNull());
    expect($("[data-host-section]")).toBeNull();
    expect($('[data-host="local"]')).not.toBeNull();
  });
});
