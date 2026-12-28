import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
} from "solid-js";
import type { RouteSelection } from "../../app/route-selection";
import { AgentIcon } from "../../components/AgentIcon";
import { HostSection } from "../../components/HostSection";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, INPUT_CLS, UiButton } from "../../components/primitives";
import { SplitView } from "../../components/SplitView";
import { isNotFound } from "../../daemon/client";
import { useDaemon } from "../../daemon/context";
import type { ArtifactListResponse, ArtifactSummary } from "../../daemon/generated/protocol";
import { hostKey, normalizeHostId, type HostDescriptor } from "../../daemon/hosts";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { errorMessage, formatRelativeTime } from "../../lib/format";
import {
  DetailHeader,
  EmptyState,
  LIST_ROW_CLS,
  ListHeader,
  ListSkeleton,
  listRowState,
} from "../../components/panes";
import { ArtifactViewer } from "./ArtifactViewer";
import {
  artifactListQuery,
  buildArtifactContextLookups,
  isArtifactFilterActive,
  type ArtifactKindFilter,
} from "./filters";
import {
  ARTIFACT_KINDS,
  artifactKindIcon,
  artifactKindLabel,
  formatArtifactSize,
} from "./meta";

export { buildArtifactContextLookups, filterArtifacts } from "./filters";
export type { ArtifactContextLookups, ArtifactFilters, ArtifactKindFilter } from "./filters";

interface ContextGroupOption {
  label: string;
  items: Array<{ value: string; label: string }>;
}

function ArtifactListRow(props: { artifact: ArtifactSummary; selected: boolean; onSelect: () => void }) {
  const contextLabel = () => {
    const a = props.artifact;
    return a.session_title || a.room_title || a.original_filename || "";
  };
  return (
    <button
      type="button"
      data-artifact-id={props.artifact.id}
      data-artifact-kind={props.artifact.kind}
      aria-current={props.selected ? "true" : undefined}
      onClick={() => props.onSelect()}
      class={[LIST_ROW_CLS, "space-y-1.5", listRowState(props.selected)].join(" ")}
    >
      <div class="flex items-start justify-between gap-2">
        <div class="flex min-w-0 items-start gap-2">
          <span class="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border bg-background text-muted-foreground">
            <PhosphorIcon name={artifactKindIcon(props.artifact.kind)} class="h-3.5 w-3.5" />
          </span>
          <span class="min-w-0 break-words text-sm font-semibold text-foreground pointer-fine:text-xs">
            {props.artifact.title || props.artifact.id}
          </span>
        </div>
        <Badge variant="secondary" class="shrink-0">{artifactKindLabel(props.artifact.kind)}</Badge>
      </div>
      <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-muted-foreground">
        <span class="inline-flex items-center gap-1">
          <AgentIcon agent={props.artifact.agent} class="h-3 w-3" />
          {props.artifact.agent}
        </span>
        <span class="font-mono">{formatArtifactSize(props.artifact.size_bytes)}</span>
        <Show when={contextLabel()}>
          <span class="min-w-0 max-w-full truncate">{contextLabel()}</span>
        </Show>
        <span class="ml-auto shrink-0">{formatRelativeTime(props.artifact.created_at)}</span>
      </div>
    </button>
  );
}

interface FilteredArtifacts {
  key: string;
  response: ArtifactListResponse;
}

/** Debounce for search input; kind/context changes fetch immediately. */
const SEARCH_DEBOUNCE_MS = 180;

function HostArtifactsSection(props: {
  host: HostDescriptor;
  selection: RouteSelection;
  query: string;
  kind: ArtifactKindFilter;
  context: string;
  filtering: boolean;
  filterKey: string;
  onShownCountChange?: (hostId: string, count: number) => void;
}) {
  const daemon = useDaemon();
  const hostState = () => daemon.stateFor(props.host.id);
  const artifacts = () => hostState().artifacts;
  const [filtered, setFiltered] = createSignal<FilteredArtifacts | null>(null);
  const [filterLoading, setFilterLoading] = createSignal(false);
  const [filterError, setFilterError] = createSignal<string | null>(null);
  let filterSeq = 0;

  const response = createMemo<ArtifactListResponse | null>(() => {
    if (!props.filtering) return null;
    const result = filtered();
    return result && result.key === props.filterKey ? result.response : null;
  });

  createEffect(
    () => ({
      key: props.filterKey,
      query: props.query,
      kind: props.kind,
      context: props.context,
      loaded: hostState().loaded,
      ready: daemon.hostStore(props.host.id) !== null,
      epoch: daemon.epoch(),
      artifacts: hostState().artifacts,
    }),
    ({ key, query, kind, context, loaded, ready }) => {
      const seq = ++filterSeq;
      if (!isArtifactFilterActive({ query, kind, context })) {
        setFiltered(null);
        setFilterLoading(false);
        setFilterError(null);
        return;
      }
      if (!ready || !loaded) {
        setFilterLoading(ready);
        setFilterError(null);
        return;
      }
      setFilterLoading(true);
      setFilterError(null);
      void daemon
        .apiFor(props.host.id)
        .listArtifacts(artifactListQuery({ query, kind, context }))
        .then((next) => {
          if (seq !== filterSeq) return;
          setFiltered({ key, response: next });
        })
        .catch((err) => {
          if (seq !== filterSeq) return;
          setFiltered(null);
          setFilterError(errorMessage(err));
        })
        .finally(() => {
          if (seq === filterSeq) setFilterLoading(false);
        });
    },
  );

  const visible = createMemo(() => {
    if (!props.filtering) return artifacts();
    if (filterLoading() || filterError()) return [];
    return response()?.artifacts ?? [];
  });

  createEffect(
    () => visible().length,
    (len) => {
      props.onShownCountChange?.(props.host.id, len);
    },
  );

  return (
    <HostSection
      view="artifacts"
      host={props.host}
      count={visible().length}
      bare={!daemon.hasRemotes()}
      bodyClass="space-y-2"
    >
      <For
        each={visible()}
        keyed={(a) => a.id}
        fallback={
          <Show
            when={hostState().loaded}
            fallback={
              <ListSkeleton
                label={daemon.hasRemotes() ? `Loading artifacts on ${props.host.name}` : "Loading artifacts"}
                rows={daemon.hasRemotes() ? 2 : 5}
              />
            }
          >
            <Show when={props.filtering && filterLoading()}>
              <ListSkeleton label="Filtering artifacts" rows={daemon.hasRemotes() ? 2 : 5} />
            </Show>
            <Show when={filterError()}>
              {(message) => (
                <EmptyState>
                  <span data-artifact-filter-error="">Could not load artifacts: {message()}</span>
                </EmptyState>
              )}
            </Show>
            <Show when={!(props.filtering && filterLoading()) && !filterError()}>
              <Show
                when={!daemon.hasRemotes()}
                fallback={
                  <div class="px-2 py-2 text-xs text-muted-foreground">
                    {artifacts().length > 0 ? "No artifacts match these filters." : "No artifacts yet."}
                  </div>
                }
              >
                <EmptyState>
                  <Show
                    when={artifacts().length > 0}
                    fallback={
                      <>
                        No artifacts yet. Publish one with <span class="font-mono">leash artifact publish</span>.
                      </>
                    }
                  >
                    No artifacts match these filters.
                  </Show>
                </EmptyState>
              </Show>
            </Show>
          </Show>
        }
      >
        {(a) => (
          <ArtifactListRow
            artifact={a()}
            selected={props.selection.selected() === a().id && props.selection.selectedHost() === props.host.id}
            onSelect={() =>
              props.selection.select(a().id, {
                hostId: props.host.id,
                replace: props.selection.selected() !== null,
              })
            }
          />
        )}
      </For>
    </HostSection>
  );
}

function ArtifactsList(props: { selection: RouteSelection }) {
  const daemon = useDaemon();
  const [queryInput, setQueryInput] = createSignal("");
  const [query, setQuery] = createSignal("");
  const [kind, setKind] = createSignal<ArtifactKindFilter>("all");
  const [context, setContext] = createSignal("");
  const [refreshing, setRefreshing] = createSignal(false);
  const [shownByHost, setShownByHost] = createSignal<Record<string, number>>({});
  let queryTimer: ReturnType<typeof setTimeout> | undefined;

  onCleanup(() => {
    if (queryTimer !== undefined) clearTimeout(queryTimer);
  });

  const allArtifacts = daemon.allArtifacts;
  const totalBytes = daemon.allArtifactsTotalBytes;
  const filterKey = createMemo(() => JSON.stringify([query(), kind(), context()]));
  const filtering = createMemo(() => isArtifactFilterActive({ query: query(), kind: kind(), context: context() }));
  const totalShown = createMemo(() =>
    daemon.hosts().reduce((sum, h) => sum + (shownByHost()[h.id] ?? 0), 0),
  );

  const contextGroups = createMemo<ContextGroupOption[]>(() => {
    const projects = new Map<string, string>();
    const rooms = new Map<string, string>();
    const sessions = new Map<string, string>();
    for (const host of daemon.hosts()) {
      const st = daemon.stateFor(host.id);
      const lookups = buildArtifactContextLookups({ sessions: st.sessions, rooms: st.rooms });
      const suffix = daemon.hasRemotes() && !host.isLocal ? ` (${host.name})` : "";
      const projectTitle = (id: string) => `${st.projects.find((p) => p.id === id)?.title || id}${suffix}`;
      const roomTitle = (id: string, fallback?: string | null) =>
        `${fallback || st.rooms.find((r) => r.id === id)?.title || id}${suffix}`;
      const sessionTitle = (id: string, fallback?: string | null) =>
        `${fallback || st.sessions.find((s) => s.id === id)?.title || id}${suffix}`;
      for (const p of st.projects) projects.set(p.id, `${p.title || p.id}${suffix}`);
      for (const a of st.artifacts) {
        if (a.project_id) projects.set(a.project_id, projectTitle(a.project_id));
        if (a.room_id) {
          rooms.set(a.room_id, roomTitle(a.room_id, a.room_title));
          const p = lookups.roomProject?.get(a.room_id);
          if (p) projects.set(p, projectTitle(p));
        }
        if (a.session_id) {
          sessions.set(a.session_id, sessionTitle(a.session_id, a.session_title));
          const p =
            lookups.sessionProject?.get(a.session_id) ??
            lookups.memberSessionProject?.get(a.session_id);
          if (p) projects.set(p, projectTitle(p));
        }
      }
    }
    const list = (map: Map<string, string>, type: string) =>
      [...map.entries()]
        .sort((a, b) => a[1].localeCompare(b[1]))
        .map(([id, label]) => ({ value: `${type}:${id}`, label }));
    const groups: ContextGroupOption[] = [];
    const projectItems = list(projects, "project");
    if (projectItems.length > 0) groups.push({ label: "Projects", items: projectItems });
    const roomItems = list(rooms, "room");
    if (roomItems.length > 0) groups.push({ label: "Rooms", items: roomItems });
    const sessionItems = list(sessions, "session");
    if (sessionItems.length > 0) groups.push({ label: "Sessions", items: sessionItems });
    return groups;
  });

  function onSearchInput(value: string) {
    setQueryInput(value);
    if (queryTimer !== undefined) clearTimeout(queryTimer);
    if (!value.trim()) {
      queryTimer = undefined;
      setQuery("");
      return;
    }
    queryTimer = setTimeout(() => {
      queryTimer = undefined;
      setQuery(value);
    }, SEARCH_DEBOUNCE_MS);
  }

  async function refresh() {
    setRefreshing(true);
    try {
      await daemon.refreshArtifacts();
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <div data-artifact-list="" class="flex min-h-0 min-w-0 flex-1 flex-col">
      <ListHeader
        title="Artifacts"
        count={allArtifacts().length}
        badges={
          <>
            <span data-artifact-total-bytes={String(totalBytes())}>
              <Badge variant="secondary" title="Total artifact disk usage">
                <PhosphorIcon name="hard-drives" class="h-3 w-3" />
                {formatArtifactSize(totalBytes())}
              </Badge>
            </span>
            <Show when={filtering() && daemon.state.loaded}>
              <Badge variant="info">{totalShown()} shown</Badge>
            </Show>
          </>
        }
        actions={
          <UiButton variant="secondary" size="sm" disabled={refreshing()} onClick={() => void refresh()} title="Reload artifacts">
            <PhosphorIcon name="arrows-clockwise" class="h-3.5 w-3.5" /> {refreshing() ? "Refreshing…" : "Refresh"}
          </UiButton>
        }
      >
        <div class="mt-2 space-y-2">
          <input
            type="search"
            data-artifact-search=""
            aria-label="Search artifacts"
            value={queryInput()}
            onInput={(e) => onSearchInput(e.currentTarget.value)}
            placeholder="Search artifacts by title, agent, filename or id…"
            autocapitalize="off"
            autocorrect="off"
            spellcheck={false}
            class={INPUT_CLS}
          />
          <div class="no-scrollbar -mx-1 flex gap-1.5 overflow-x-auto px-1 pb-0.5" role="group" aria-label="Filter artifacts by kind">
            <button
              type="button"
              data-artifact-kind-filter="all"
              aria-pressed={kind() === "all" ? "true" : "false"}
              onClick={() => setKind("all")}
              class={[
                "min-h-8 shrink-0 cursor-pointer touch-manipulation rounded-full border px-3 text-xs font-medium transition-colors",
                kind() === "all"
                  ? "border-primary bg-accent text-foreground"
                  : "border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground",
              ].join(" ")}
            >
              All
            </button>
            <For each={ARTIFACT_KINDS}>
              {(k) => (
                <button
                  type="button"
                  data-artifact-kind-filter={k}
                  aria-pressed={kind() === k ? "true" : "false"}
                  onClick={() => setKind(k)}
                  class={[
                    "min-h-8 shrink-0 cursor-pointer touch-manipulation rounded-full border px-3 text-xs font-medium transition-colors",
                    kind() === k
                      ? "border-primary bg-accent text-foreground"
                      : "border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground",
                  ].join(" ")}
                >
                  {artifactKindLabel(k)}
                </button>
              )}
            </For>
          </div>
          <select
            data-artifact-context-filter=""
            aria-label="Filter artifacts by context"
            value={context()}
            onChange={(e) => setContext(e.currentTarget.value)}
            class={INPUT_CLS}
          >
            <option value="">All contexts</option>
            <For each={contextGroups()}>
              {(group) => (
                <optgroup label={group.label}>
                  <For each={group.items}>
                    {(item) => <option value={item.value}>{item.label}</option>}
                  </For>
                </optgroup>
              )}
            </For>
          </select>
        </div>
      </ListHeader>
      <div class="scroll-touch min-h-0 flex-1 space-y-3 overflow-x-hidden overflow-y-auto px-3 py-3">
        <For each={daemon.hosts()} keyed={(h) => h.id}>
          {(host) => (
            <HostArtifactsSection
              host={host()}
              selection={props.selection}
              query={query()}
              kind={kind()}
              context={context()}
              filtering={filtering()}
              filterKey={filterKey()}
              onShownCountChange={(hid, count) =>
                setShownByHost((prev) => (prev[hid] === count ? prev : { ...prev, [hid]: count }))
              }
            />
          )}
        </For>
      </div>
    </div>
  );
}

function ArtifactDetail(props: {
  artifactId: string;
  hostId?: string;
  onBack?: () => void;
  onDeleted: (id: string) => void;
}) {
  const daemon = useDaemon();
  const hostId = () => normalizeHostId(props.hostId);
  const hostState = () => daemon.stateFor(hostId());
  const listed = createMemo(
    () => hostState().artifacts.find((a) => a.id === props.artifactId) ?? null,
  );
  const [fetched, setFetched] = createSignal<ArtifactSummary | null>(null);
  const [status, setStatus] = createSignal<"loading" | "ready" | "missing" | "error">("loading");
  const [error, setError] = createSignal<string | null>(null);
  let seq = 0;
  let disposed = false;

  onCleanup(() => {
    disposed = true;
    seq++;
  });

  // Deep links (and rows opened from a filtered page) can reference artifacts outside the
  // loaded list page; resolve them through GET /api/artifacts/{id} without touching the store.
  createEffect(
    () => ({
      id: props.artifactId,
      host: hostId(),
      epoch: daemon.epoch(),
      ready: daemon.hostStore(hostId()) !== null,
      loaded: hostState().loaded,
      listedId: listed()?.id ?? null,
    }),
    ({ id, host, ready, loaded, listedId }) => {
      const mine = ++seq;
      if (listedId === id) {
        setStatus("ready");
        setError(null);
        return;
      }
      setFetched(null);
      setError(null);
      if (!ready || !loaded) {
        setStatus("loading");
        return;
      }
      setStatus("loading");
      void daemon
        .apiFor(host)
        .getArtifact(id)
        .then((res) => {
          if (disposed || mine !== seq) return;
          setFetched(res.artifact);
          setStatus("ready");
        })
        .catch((err) => {
          if (disposed || mine !== seq) return;
          if (isNotFound(err)) {
            setStatus("missing");
            return;
          }
          setError(errorMessage(err));
          setStatus("error");
        });
    },
  );

  const artifact = createMemo(() => {
    const fromList = listed();
    if (fromList) return fromList;
    const remote = fetched();
    return remote && remote.id === props.artifactId ? remote : null;
  });

  return (
    <Show
      when={artifact()}
      fallback={
        <div data-artifact-detail-missing={props.artifactId} class="flex min-h-0 flex-1 flex-col">
          <DetailHeader onBack={props.onBack} eyebrow={props.artifactId} title="Artifact" />
          <div class="p-4">
            <Show
              when={status() === "loading" || !hostState().loaded}
              fallback={
                <Show
                  when={status() === "error"}
                  fallback={<EmptyState>This artifact no longer exists.</EmptyState>}
                >
                  <EmptyState>Could not load this artifact: {error()}</EmptyState>
                </Show>
              }
            >
              <ListSkeleton label="Loading the artifact" rows={2} />
            </Show>
          </div>
        </div>
      }
    >
      {(a) => (
        <ArtifactViewer
          artifact={a()}
          hostId={hostId()}
          onBack={props.onBack}
          onDeleted={props.onDeleted}
        />
      )}
    </Show>
  );
}

/** `#/artifacts` and `#/artifacts/{id}`: agent-published artifacts across all hosts. */
export function ArtifactsView(props: { selection: RouteSelection }) {
  const bp = useBreakpoint();
  const sel = props.selection;
  onSettled(() => sel.syncHash());
  const selected = () => sel.selected();
  const selectedComposite = () => {
    const id = selected();
    return id ? hostKey(sel.selectedHost(), id) : null;
  };
  const handleDeleted = () => {
    if (bp.isWide()) sel.select(null, { replace: true });
    else sel.back();
  };
  return (
    <div data-view-root="artifacts" class="flex h-full min-h-0 flex-col">
      <SplitView
        railId="artifacts"
        list={<ArtifactsList selection={sel} />}
        hasDetail={selected() !== null}
        onBack={() => sel.back()}
        listWidth="w-80 xl:w-96"
        empty={
          <div class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <h2 class="text-base font-semibold">Artifacts</h2>
            <p class="max-w-md text-xs text-muted-foreground">
              Agent-published HTML reports, Markdown documents, images, videos and files. Pick an artifact to
              preview it, copy its link or download it.
            </p>
          </div>
        }
        detail={
          <Show when={selectedComposite()} keyed>
            {(composite: string) => {
              const at = composite.indexOf("\0");
              const hid = at < 0 ? "local" : composite.slice(0, at);
              const id = at < 0 ? composite : composite.slice(at + 1);
              return (
                <ArtifactDetail
                  artifactId={id}
                  hostId={hid}
                  onBack={bp.isWide() ? undefined : () => sel.back()}
                  onDeleted={handleDeleted}
                />
              );
            }}
          </Show>
        }
      />
    </div>
  );
}
