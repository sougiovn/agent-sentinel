import { For, Show, createEffect, createMemo, createSignal, untrack } from "solid-js";
import { useNavigation } from "../../app/navigation";
import { useToasts } from "../../app/toasts";
import { AgentIcon } from "../../components/AgentIcon";
import { HostPicker } from "../../components/HostSection";
import { LeashLoader } from "../../components/LeashLoader";
import { ModelEffortPicker } from "../../components/ModelEffortPicker";
import { Overlay } from "../../components/Overlay";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import { normalizeHostId } from "../../daemon/hosts";
import type { AgentKind, MyPr, NewWatchConfig, WatchPrResult } from "../../daemon/generated/protocol";
import { AGENT_ORDER, agentDisplayName, errorMessage, folderName, sortAgents } from "../../lib/format";
import { filterMyPrs, watchRefs } from "./grouping";
import { prHash } from "../../app/route-selection";

const FALLBACK_AGENTS: AgentKind[] = [...AGENT_ORDER];
const NEW_SESSION = "";

type Field = "model" | "effort" | "mode" | "startNow" | "includeExisting";

const LABEL_CLS = "mb-1.5 block text-xs font-medium text-muted-foreground";
const CHECK_CLS = "flex cursor-pointer touch-manipulation items-center gap-2 text-xs text-foreground pointer-coarse:min-h-10";

/**
 * Picks PRs from the user's open ones (or pasted refs) and hands them to an agent session. Opens
 * the first watched PR (`#/prs/{id}`) when done.
 */
export function WatchPrOverlay(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hostId?: string;
  /** Preselects an existing session to resume for review feedback. */
  sessionId?: string | null;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const nav = useNavigation();
  const [hostId, setHostId] = createSignal<string>(untrack(() => normalizeHostId(props.hostId)));
  const s = () => daemon.stateFor(hostId());
  const api = () => daemon.apiFor(hostId());

  const [myPrs, setMyPrs] = createSignal<MyPr[]>([]);
  const [loadingMyPrs, setLoadingMyPrs] = createSignal(false);
  const [myPrsError, setMyPrsError] = createSignal<string | null>(null);
  const [filter, setFilter] = createSignal("");
  const [picked, setPicked] = createSignal<string[]>([]);
  const [pasted, setPasted] = createSignal("");
  const [agent, setAgent] = createSignal<AgentKind>("claude");
  const [sessionId, setSessionId] = createSignal(NEW_SESSION);
  const [cwd, setCwd] = createSignal("~");
  const [model, setModel] = createSignal("");
  const [effort, setEffort] = createSignal("");
  const [agentMode, setAgentMode] = createSignal("");
  const [includeExisting, setIncludeExisting] = createSignal(true);
  const [startNow, setStartNow] = createSignal(true);
  const [submitting, setSubmitting] = createSignal(false);
  const [results, setResults] = createSignal<WatchPrResult[]>([]);
  // The config defaults arrive after the overlay opens; they don't overwrite what the user changed.
  const touched = new Set<Field>();

  const agents = createMemo<AgentKind[]>(() => {
    const list = (s().status?.available_agents ?? []).filter((a) => a.acp_supported).map((a) => a.agent);
    return list.length > 0 ? sortAgents(list, (a) => a) : FALLBACK_AGENTS;
  });
  const sessions = createMemo(() =>
    s().sessions.filter((x) => x.runtime_kind !== "pty_tui" && x.status !== "exited"),
  );
  const repoPaths = createMemo(() => {
    const seen = new Set<string>();
    for (const repo of s().repoView?.repos ?? []) for (const wt of repo.worktrees) seen.add(wt.path);
    return [...seen];
  });
  const visibleMyPrs = createMemo(() => filterMyPrs(myPrs(), filter()));

  async function loadMyPrs(targetHost = hostId()) {
    setLoadingMyPrs(true);
    setMyPrsError(null);
    try {
      setMyPrs(await daemon.apiFor(targetHost).listMyPrs());
    } catch (err) {
      setMyPrsError(errorMessage(err));
    } finally {
      setLoadingMyPrs(false);
    }
  }

  async function loadDefaults(targetHost = hostId()) {
    try {
      const nw = (await daemon.apiFor(targetHost).getConfig())?.newWatch;
      if (!nw) return;
      if (!touched.has("model")) setModel(nw.model ?? "");
      if (!touched.has("effort")) setEffort(nw.effort ?? "");
      if (!touched.has("mode")) setAgentMode(nw.agentMode ?? "");
      if (!touched.has("startNow")) setStartNow(nw.startNow);
      if (!touched.has("includeExisting")) setIncludeExisting(nw.includeExisting);
    } catch {
      // Defaults are a convenience; the form works without them.
    }
  }

  function pickSession(id: string) {
    setSessionId(id);
    const session = s().sessions.find((x) => x.id === id);
    if (!session) return;
    setAgent(session.agent);
    setCwd(session.cwd);
  }

  createEffect(
    () => ({ open: props.open, hostId: props.hostId }),
    ({ open, hostId: requested }) => {
      if (!open) return;
      const hid = normalizeHostId(requested);
      setHostId(hid);
      setResults([]);
      touched.clear();
      if (props.sessionId) pickSession(props.sessionId);
      void loadMyPrs(hid);
      void loadDefaults(hid);
    },
  );

  const changeHost = (nextHostId: string) => {
    if (nextHostId === hostId()) return;
    setHostId(nextHostId);
    setSessionId(NEW_SESSION);
    setResults([]);
    touched.clear();
    void loadMyPrs(nextHostId);
    void loadDefaults(nextHostId);
  };

  const togglePicked = (url: string) =>
    setPicked((prev) => (prev.includes(url) ? prev.filter((u) => u !== url) : [...prev, url]));

  async function submit() {
    const prs = watchRefs(picked(), pasted());
    if (prs.length === 0) {
      toasts.error("Pick at least one PR or paste a PR URL");
      return;
    }
    setSubmitting(true);
    const targetHost = hostId();
    try {
      const res = await api().watchPrs({
        prs,
        agent: agent(),
        cwd: cwd().trim() || "~",
        session_id: sessionId() || null,
        model: model().trim() || null,
        effort: effort().trim() || null,
        mode: agentMode().trim() && agentMode() !== "default" ? agentMode().trim() : null,
        include_existing: includeExisting(),
        start_now: startNow(),
      });
      setResults(res);
      void daemon.refreshPrs(targetHost);
      const first = res.find((r) => r.ok && r.pr_id);
      if (res.every((r) => r.ok)) {
        setPicked([]);
        setPasted("");
        props.onOpenChange(false);
      }
      if (first?.pr_id) nav.open(prHash(first.pr_id, targetHost));
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Overlay
      open={props.open}
      onOpenChange={props.onOpenChange}
      title="Watch pull requests"
      description="Leash resumes the agent session when reviewers comment or checks fail."
      size="lg"
      tall
      footer={
        <div class="flex w-full items-center justify-between gap-2">
          <span class="text-[11px] text-muted-foreground">{picked().length} picked</span>
          <div class="flex gap-2">
            <UiButton variant="secondary" onClick={() => props.onOpenChange(false)}>
              Cancel
            </UiButton>
            <UiButton disabled={submitting()} onClick={submit}>
              {submitting() ? (
                <>
                  <LeashLoader class="h-4 w-4" />
                  Watching…
                </>
              ) : (
                "Watch"
              )}
            </UiButton>
          </div>
        </div>
      }
    >
      <div data-watch-pr="" class="space-y-4 text-xs">
        <HostPicker value={hostId()} onChange={changeHost} />
        <div class="space-y-2">
          <div class="flex items-center gap-2">
            <input
              type="search"
              aria-label="Filter your open PRs"
              value={filter()}
              onInput={(e) => setFilter(e.currentTarget.value)}
              placeholder="Filter by repo, #number or title…"
              class={INPUT_CLS}
            />
            <UiButton size="sm" variant="outline" disabled={loadingMyPrs()} onClick={() => void loadMyPrs()}>
              {loadingMyPrs() ? (
                <>
                  <LeashLoader class="h-4 w-4" />
                  Loading…
                </>
              ) : (
                "Reload"
              )}
            </UiButton>
          </div>
          <Show when={myPrsError()}>
            {(err) => (
              <div class="rounded-md border border-status-error/35 bg-status-error/10 px-3 py-2 text-status-error">
                Couldn't load your open PRs: {err()}
              </div>
            )}
          </Show>
          <div class="max-h-56 divide-y divide-border/60 overflow-y-auto rounded-md border border-border bg-background/60">
            <Show
              when={!loadingMyPrs()}
              fallback={
                <div role="status" class="flex items-center justify-center gap-2 p-3 text-muted-foreground">
                  <LeashLoader class="h-6 w-6" />
                  <span>Fetching your open PRs…</span>
                </div>
              }
            >
              <For each={visibleMyPrs()} keyed={(p) => p.id} fallback={<div class="p-3 text-muted-foreground">No open PRs match.</div>}>
                {(item) => (
                  <label
                    data-my-pr={item().id}
                    class={[
                      "flex cursor-pointer touch-manipulation items-center gap-2.5 px-3 py-2 hover:bg-muted/60 pointer-coarse:py-3",
                      item().watched ? "opacity-50" : "",
                    ].join(" ")}
                  >
                    <input
                      type="checkbox"
                      disabled={item().watched}
                      checked={item().watched || picked().includes(item().url)}
                      onChange={() => togglePicked(item().url)}
                    />
                    <div class="min-w-0 flex-1">
                      <div class="flex flex-wrap items-center gap-1.5">
                        <span class="font-mono text-[11px] text-action">
                          {item().owner}/{item().repo}#{item().number}
                        </span>
                        <Show when={item().is_draft}>
                          <Badge variant="secondary">draft</Badge>
                        </Show>
                        <Show when={item().watched}>
                          <Badge variant="success">watched</Badge>
                        </Show>
                      </div>
                      <div class="truncate text-foreground">{item().title}</div>
                    </div>
                  </label>
                )}
              </For>
            </Show>
          </div>
        </div>

        <div>
          <label for="watch-pr-refs" class={LABEL_CLS}>
            Or paste PR URLs / refs (comma or newline separated)
          </label>
          <input
            id="watch-pr-refs"
            type="text"
            value={pasted()}
            onInput={(e) => setPasted(e.currentTarget.value)}
            placeholder="https://github.com/owner/repo/pull/123"
            autocapitalize="off"
            autocorrect="off"
            spellcheck={false}
            class={`${INPUT_CLS} font-mono`}
          />
        </div>

        <div class="grid gap-3 sm:grid-cols-2">
          <div>
            <label for="watch-pr-session" class={LABEL_CLS}>
              Session
            </label>
            <select id="watch-pr-session" value={sessionId()} onChange={(e) => pickSession(e.currentTarget.value)} class={INPUT_CLS}>
              <option value={NEW_SESSION}>New session</option>
              <For each={sessions()} keyed={(x) => x.id}>
                {(x) => <option value={x().id}>{x().title || folderName(x().cwd)} · {x().agent}</option>}
              </For>
            </select>
          </div>
          <div role="group" aria-labelledby="watch-pr-agent-label" class="sm:col-span-2">
            <span id="watch-pr-agent-label" class={LABEL_CLS}>
              Agent
            </span>
            <div class="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
              <For each={agents()}>
                {(a) => (
                  <button
                    type="button"
                    data-watch-agent={a}
                    aria-pressed={agent() === a ? "true" : "false"}
                    disabled={sessionId() !== NEW_SESSION}
                    onClick={() => {
                      if (agent() === a) return;
                      setAgent(a);
                      // Models and levels differ per agent.
                      touched.add("model");
                      touched.add("effort");
                      touched.add("mode");
                      setModel("");
                      setEffort("");
                      setAgentMode("");
                    }}
                    class={[
                      "flex min-w-0 cursor-pointer touch-manipulation items-center gap-2 rounded-xl border px-2.5 py-2 text-left text-xs font-semibold transition-colors disabled:cursor-default disabled:opacity-50",
                      agent() === a
                        ? "border-primary bg-accent text-foreground"
                        : "border-border bg-background text-muted-foreground hover:bg-muted",
                    ].join(" ")}
                  >
                    <AgentIcon agent={a} />
                    <span class="truncate">{agentDisplayName(a)}</span>
                  </button>
                )}
              </For>
            </div>
          </div>
          <div class="sm:col-span-2">
            <label for="watch-pr-cwd" class={LABEL_CLS}>
              Working directory
            </label>
            <input
              id="watch-pr-cwd"
              type="text"
              list="watch-pr-cwds"
              value={cwd()}
              disabled={sessionId() !== NEW_SESSION}
              onInput={(e) => setCwd(e.currentTarget.value)}
              autocapitalize="off"
              autocorrect="off"
              spellcheck={false}
              class={`${INPUT_CLS} font-mono`}
            />
            <datalist id="watch-pr-cwds">
              <For each={repoPaths()}>{(p) => <option value={p} />}</For>
            </datalist>
          </div>
          <ModelEffortPicker
            id="watch-pr"
            bare
            hostId={hostId()}
            agent={agent()}
            model={model()}
            effort={effort()}
            disabled={sessionId() !== NEW_SESSION}
            onModel={(v) => {
              touched.add("model");
              setModel(v);
            }}
            onEffort={(v) => {
              touched.add("effort");
              setEffort(v);
            }}
            mode={agentMode()}
            onMode={(v) => {
              touched.add("mode");
              setAgentMode(v);
            }}
          />
        </div>

        <div class="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:gap-4">
          <label class={CHECK_CLS}>
            <input
              id="watch-pr-include-existing"
              type="checkbox"
              checked={includeExisting()}
              onChange={(e) => {
                touched.add("includeExisting");
                setIncludeExisting(e.currentTarget.checked);
              }}
            />
            Include existing comments and checks
          </label>
          <label class={CHECK_CLS}>
            <input
              id="watch-pr-start-now"
              type="checkbox"
              checked={startNow()}
              onChange={(e) => {
                touched.add("startNow");
                setStartNow(e.currentTarget.checked);
              }}
            />
            Start the agent now
          </label>
        </div>

        <Show when={results().length > 0}>
          <div data-watch-results="" class="space-y-1 rounded-md border border-border bg-background/70 p-2.5">
            <For each={results()}>
              {(res) => (
                <div class="flex items-center justify-between gap-2">
                  <span class="truncate font-mono">{res.pr_id ?? res.input}</span>
                  <Badge variant={res.ok ? "success" : "destructive"}>{res.ok ? "watched" : (res.error ?? "failed")}</Badge>
                </div>
              )}
            </For>
          </div>
        </Show>
      </div>
    </Overlay>
  );
}
