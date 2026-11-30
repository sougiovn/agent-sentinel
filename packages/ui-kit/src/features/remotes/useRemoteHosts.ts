import { createSignal } from "solid-js";
import { useNavigation } from "../../app/navigation";
import { LOCAL_HOST, type HostTarget } from "../../daemon/connection";
import { useDaemon } from "../../daemon/context";
import type { RemoteHostBody } from "../../daemon/endpoints";
import type { RemoteHostConfig, RemoteHostStatus } from "../../daemon/generated/protocol";

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Remote-host management. The local daemon owns the remote hosts (config, SSH tunnels, tokens),
 * so every call goes to `localApi`, whichever host is active.
 */
export function useRemoteHosts() {
  const daemon = useDaemon();
  const nav = useNavigation();
  const api = daemon.localApi;
  const [busyId, setBusyId] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(false);

  const activeId = () => daemon.activeHost().id;

  function switchTo(host: HostTarget) {
    if (daemon.activeHost().id === host.id && daemon.activeHost().baseUrl === host.baseUrl) return;
    daemon.setActiveHost(host);
    nav.select(null, { replace: true });
  }

  async function refresh(): Promise<RemoteHostStatus[] | null> {
    setLoading(true);
    try {
      const list = await api.listRemotes();
      daemon.setRemotes(list);
      return list;
    } catch (err) {
      setError(message(err));
      return null;
    } finally {
      setLoading(false);
    }
  }

  /** Runs `fn` for one host, keeping its error for the UI; resolves to whether it worked. */
  async function act(id: string, fn: () => Promise<unknown>): Promise<boolean> {
    setBusyId(id);
    setError(null);
    try {
      await fn();
      return true;
    } catch (err) {
      setError(message(err));
      return false;
    } finally {
      setBusyId(null);
    }
  }

  return {
    remotes: daemon.remotes,
    activeId,
    busyId,
    error,
    clearError: () => void setError(null),
    loading,
    refresh,
    /** The saved config (with url, token, tokenEnv), which the status list leaves out. */
    async configFor(id: string): Promise<RemoteHostConfig | null> {
      const cfg = await api.getConfig();
      return cfg.remotes.find((r) => r.id === id) ?? null;
    },
    save: (host: RemoteHostBody) =>
      act(host.id, async () => {
        await api.upsertRemote(host);
        await refresh();
      }),
    remove: (id: string) =>
      act(id, async () => {
        await api.deleteRemote(id);
        if (activeId() === id) switchTo(LOCAL_HOST);
        await refresh();
      }),
    connect: (id: string) =>
      act(id, async () => {
        await api.connectRemote(id);
        await refresh();
      }),
    disconnect: (id: string) =>
      act(id, async () => {
        await api.disconnectRemote(id);
        if (activeId() === id) switchTo(LOCAL_HOST);
        await refresh();
      }),
    /** Connects when needed and makes the host the active one. */
    use: (remote: RemoteHostStatus) =>
      act(remote.id, async () => {
        let current = remote;
        if (!current.connected || !current.effective_url) current = await api.connectRemote(remote.id);
        if (!current.effective_url) throw new Error(current.error ?? `Remote host "${remote.name}" has no endpoint URL`);
        const { token } = await api.remoteToken(remote.id).catch(() => ({ token: null }));
        await refresh();
        switchTo({ id: current.id, name: current.name, baseUrl: current.effective_url, token });
      }),
    useLocal: () => switchTo(LOCAL_HOST),
  };
}

export type RemoteHosts = ReturnType<typeof useRemoteHosts>;

export type RemoteAuthMode = "none" | "env" | "token";

export interface RemoteHostDraft {
  id: string;
  name: string;
  transport: "http" | "ssh_tunnel";
  url: string;
  sshTarget: string;
  remotePort: string;
  auth: RemoteAuthMode;
  tokenEnv: string;
  /** Blank while editing keeps the saved token. */
  token: string;
}

export function emptyRemoteDraft(): RemoteHostDraft {
  return { id: "", name: "", transport: "ssh_tunnel", url: "", sshTarget: "", remotePort: "47821", auth: "none", tokenEnv: "", token: "" };
}

export function draftFromConfig(cfg: RemoteHostConfig): RemoteHostDraft {
  return {
    id: cfg.id,
    name: cfg.name,
    transport: cfg.transport,
    url: cfg.url ?? "",
    sshTarget: cfg.sshTarget ?? "",
    remotePort: String(cfg.remotePort ?? 47821),
    auth: cfg.tokenEnv ? "env" : cfg.token ? "token" : "none",
    tokenEnv: cfg.tokenEnv ?? "",
    token: "",
  };
}

/** The request body for a draft, or the first problem with it. */
export function remoteBodyFromDraft(
  d: RemoteHostDraft,
  existing: RemoteHostConfig | null,
): { body: RemoteHostBody } | { error: string } {
  const id = d.id.trim();
  const name = d.name.trim();
  const port = Number.parseInt(d.remotePort.trim() || "47821", 10);
  if (!id) return { error: "Host ID is required, e.g. my-server." };
  if (!/^[a-zA-Z0-9._-]+$/.test(id)) return { error: "Host ID may only contain letters, digits, dots, underscores and hyphens." };
  if (id.toLowerCase() === "local") return { error: '"local" is reserved for the local daemon.' };
  if (!name) return { error: "Display name is required." };
  if (d.transport === "ssh_tunnel") {
    if (!d.sshTarget.trim()) return { error: "SSH target is required for an SSH tunnel (e.g. me@my-server)." };
    if (!Number.isFinite(port) || port < 1 || port > 65535) return { error: "Remote port must be between 1 and 65535." };
  } else if (!d.url.trim()) {
    return { error: "Daemon URL is required for an HTTP host." };
  }
  if (d.auth === "env" && !d.tokenEnv.trim()) return { error: "Name the environment variable that holds the token." };
  if (d.auth === "token" && !d.token.trim() && !existing?.token) return { error: "Paste the bearer token." };
  return {
    body: {
      id,
      name,
      transport: d.transport,
      url: d.transport === "http" ? d.url.trim() : null,
      sshTarget: d.transport === "ssh_tunnel" ? d.sshTarget.trim() : null,
      remotePort: Number.isFinite(port) ? port : 47821,
      tokenEnv: d.auth === "env" ? d.tokenEnv.trim() : null,
      token: d.auth === "token" ? d.token.trim() || existing?.token || null : null,
    },
  };
}
