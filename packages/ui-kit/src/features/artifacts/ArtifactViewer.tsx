import { Show, createMemo, createSignal, onCleanup } from "solid-js";
import type { JSX } from "@solidjs/web";
import { useNavigation } from "../../app/navigation";
import { projectHash } from "../../app/route-selection";
import { useToasts } from "../../app/toasts";
import { AgentIcon } from "../../components/AgentIcon";
import { useOpenExternal } from "../../components/links";
import { Overlay } from "../../components/Overlay";
import { DetailHeader } from "../../components/panes";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import { artifactUrls } from "../../daemon/endpoints";
import type { ArtifactSummary } from "../../daemon/generated/protocol";
import { isLocalHost, normalizeHostId } from "../../daemon/hosts";
import { removeArtifact } from "../../daemon/state";
import { agentDisplayName, errorMessage, formatRelativeTime, formatTimestamp } from "../../lib/format";
import { usePlatform } from "../../platform";
import { artifactKindIcon, artifactKindLabel, artifactShareUrl, formatArtifactSize } from "./meta";

const HEADER_LINK_CLS =
  "inline-flex h-7 shrink-0 cursor-pointer touch-manipulation items-center justify-center gap-1.5 rounded-md border border-border bg-secondary px-2.5 text-xs font-medium text-secondary-foreground transition-colors hover:bg-accent active:bg-accent pointer-coarse:h-8";

const DOWNLOAD_FILE_CLS =
  "inline-flex h-9 shrink-0 cursor-pointer touch-manipulation items-center justify-center gap-2 rounded-md bg-action px-4 text-sm font-semibold text-action-foreground shadow-xs transition-colors hover:bg-action-hover active:bg-action-hover pointer-coarse:h-11";

const CONTEXT_CHIP_CLS =
  "inline-flex max-w-full min-h-6 cursor-pointer touch-manipulation items-center gap-1.5 truncate rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors pointer-coarse:min-h-8";

const CONTEXT_CHIP_TONES = {
  session: "border-border bg-secondary text-foreground hover:bg-accent active:bg-accent",
  room: "border-border bg-secondary text-foreground hover:bg-accent active:bg-accent",
  project: "border-accent-gold/40 bg-accent-gold-soft/70 text-action hover:bg-accent-gold-soft",
} as const;

/** Capability URLs for an artifact on its owning daemon (remote host, local loopback, or PWA base path). */
function useArtifactUrls(artifact: () => ArtifactSummary, hostId: () => string) {
  const daemon = useDaemon();
  const platform = usePlatform();
  return createMemo(() => {
    // Re-read after a reconnect: the local daemon's loopback address can change.
    daemon.epoch();
    const hid = hostId();
    const target = daemon.connection.hostTarget(hid);
    const baseUrl = target.baseUrl || (isLocalHost(hid) ? daemon.connection.activeHost().baseUrl : "") || "";
    const basePath = isLocalHost(hid) ? platform.basePath : "";
    return artifactUrls(baseUrl, basePath, artifact().id);
  });
}

function ContextChips(props: { artifact: ArtifactSummary; hostId: string }) {
  const daemon = useDaemon();
  const nav = useNavigation();
  const hostState = () => daemon.stateFor(props.hostId);
  const sessionTitle = () => {
    const a = props.artifact;
    if (!a.session_id) return "";
    return a.session_title || hostState().sessions.find((s) => s.id === a.session_id)?.title || a.session_id;
  };
  const roomTitle = () => {
    const a = props.artifact;
    if (!a.room_id) return "";
    return a.room_title || hostState().rooms.find((r) => r.id === a.room_id)?.title || a.room_id;
  };
  const projectTitle = () => {
    const a = props.artifact;
    if (!a.project_id) return "";
    return hostState().projects.find((p) => p.id === a.project_id)?.title || a.project_id;
  };
  return (
    <div data-artifact-contexts="" class="flex flex-wrap items-center gap-1.5">
      <Show when={props.artifact.session_id}>
        {(sid) => (
          <button
            type="button"
            data-artifact-context="session"
            data-artifact-session={sid()}
            title={`Open session ${sid()}`}
            onClick={() => nav.select({ kind: "session", id: sid(), hostId: props.hostId })}
            class={`${CONTEXT_CHIP_CLS} ${CONTEXT_CHIP_TONES.session}`}
          >
            <PhosphorIcon name="chats-circle" class="h-3 w-3 shrink-0" />
            <span class="truncate">Session · {sessionTitle()}</span>
            <PhosphorIcon name="arrow-right" class="h-3 w-3 shrink-0" />
          </button>
        )}
      </Show>
      <Show when={props.artifact.room_id}>
        {(rid) => (
          <button
            type="button"
            data-artifact-context="room"
            data-artifact-room={rid()}
            title={`Open room ${rid()}`}
            onClick={() => nav.select({ kind: "room", id: rid(), hostId: props.hostId })}
            class={`${CONTEXT_CHIP_CLS} ${CONTEXT_CHIP_TONES.room}`}
          >
            <PhosphorIcon name="folders" class="h-3 w-3 shrink-0" />
            <span class="truncate">Room · {roomTitle()}</span>
            <PhosphorIcon name="arrow-right" class="h-3 w-3 shrink-0" />
          </button>
        )}
      </Show>
      <Show when={props.artifact.project_id}>
        {(pid) => (
          <button
            type="button"
            data-artifact-context="project"
            data-artifact-project={pid()}
            title={`Open project ${pid()}`}
            onClick={() => nav.open(projectHash(pid(), props.hostId))}
            class={`${CONTEXT_CHIP_CLS} ${CONTEXT_CHIP_TONES.project}`}
          >
            <PhosphorIcon name="kanban" class="h-3 w-3 shrink-0" />
            <span class="truncate">Project · {projectTitle()}</span>
            <PhosphorIcon name="arrow-right" class="h-3 w-3 shrink-0" />
          </button>
        )}
      </Show>
      <Show when={!props.artifact.session_id && props.artifact.external_session_id}>
        {(ext) => (
          <span
            data-artifact-context="external-session"
            title={`External session ${ext()}`}
            class="inline-flex max-w-full min-h-6 items-center gap-1.5 truncate rounded-md border border-border bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
          >
            <PhosphorIcon name="chats-circle" class="h-3 w-3 shrink-0" />
            <span class="truncate">External session · {ext()}</span>
          </span>
        )}
      </Show>
    </div>
  );
}

function FileArtifactCard(props: { artifact: ArtifactSummary; downloadUrl: string }) {
  const a = () => props.artifact;
  return (
    <div
      data-artifact-file={a().id}
      class="mx-auto w-full max-w-xl space-y-4 rounded-xl border border-border bg-card p-4 text-xs"
    >
      <div class="flex items-start gap-3">
        <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-muted-foreground">
          <PhosphorIcon name="file" class="h-5 w-5" />
        </span>
        <div class="min-w-0 flex-1">
          <div class="break-words text-sm font-semibold text-foreground">{a().title}</div>
          <div class="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
            {a().original_filename || a().id}
          </div>
        </div>
        <Badge variant="secondary">{artifactKindLabel(a().kind)}</Badge>
      </div>
      <dl class="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1.5 rounded-lg border border-border/70 bg-background/60 p-3">
        <dt class="text-muted-foreground">Size</dt>
        <dd class="font-mono">{formatArtifactSize(a().size_bytes)}</dd>
        <dt class="text-muted-foreground">MIME type</dt>
        <dd class="font-mono break-all">{a().mime_type}</dd>
        <Show when={a().original_filename}>
          {(name) => (
            <>
              <dt class="text-muted-foreground">Filename</dt>
              <dd class="font-mono break-all">{name()}</dd>
            </>
          )}
        </Show>
        <dt class="text-muted-foreground">Agent</dt>
        <dd class="flex items-center gap-1.5">
          <AgentIcon agent={a().agent} class="h-3.5 w-3.5" />
          <span>{agentDisplayName(a().agent)}</span>
        </dd>
        <dt class="text-muted-foreground">Created</dt>
        <dd title={formatTimestamp(a().created_at)}>
          {formatRelativeTime(a().created_at)} <span class="text-muted-foreground">({formatTimestamp(a().created_at)})</span>
        </dd>
        <dt class="text-muted-foreground">SHA-256</dt>
        <dd class="font-mono text-[10px] break-all text-muted-foreground">{a().sha256}</dd>
        <dt class="text-muted-foreground">ID</dt>
        <dd class="font-mono text-[10px] break-all text-muted-foreground">{a().id}</dd>
      </dl>
      <a
        href={props.downloadUrl}
        download={a().original_filename ?? ""}
        data-artifact-action="download-file"
        class={`${DOWNLOAD_FILE_CLS} w-full pointer-coarse:w-full sm:w-auto`}
      >
        <PhosphorIcon name="arrow-down" class="h-4 w-4" />
        Download file
      </a>
    </div>
  );
}

/** Full artifact viewer: sandboxed embed for HTML/Markdown, media previews, file card, actions. */
export function ArtifactViewer(props: {
  artifact: ArtifactSummary;
  hostId?: string;
  onBack?: () => void;
  /** Called after the artifact was deleted (so the parent can clear the route selection). */
  onDeleted?: (id: string) => void;
}) {
  const daemon = useDaemon();
  const platform = usePlatform();
  const toasts = useToasts();
  const openExternal = useOpenExternal();
  const hostId = () => normalizeHostId(props.hostId);
  const urls = useArtifactUrls(() => props.artifact, hostId);
  const shareUrl = () => artifactShareUrl(props.artifact, urls().direct);
  const [copied, setCopied] = createSignal(false);
  const [lightboxOpen, setLightboxOpen] = createSignal(false);
  const [deleteOpen, setDeleteOpen] = createSignal(false);
  const [deleting, setDeleting] = createSignal(false);
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => {
    if (copiedTimer !== undefined) clearTimeout(copiedTimer);
  });

  async function copyLink() {
    try {
      await platform.copyText(shareUrl());
      setCopied(true);
      if (copiedTimer !== undefined) clearTimeout(copiedTimer);
      copiedTimer = setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      toasts.error(errorMessage(err));
    }
  }

  async function confirmDelete() {
    const target = props.artifact;
    if (deleting()) return;
    setDeleting(true);
    try {
      const res = await daemon.apiFor(hostId()).deleteArtifact(target.id);
      daemon.update((d) => removeArtifact(d, target.id), hostId());
      if (!res.deleted) void daemon.refreshArtifacts(hostId());
      setDeleteOpen(false);
      props.onDeleted?.(target.id);
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div data-artifact-viewer={props.artifact.id} class="flex min-h-0 flex-1 flex-col">
      <DetailHeader
        onBack={props.onBack}
        eyebrow={`${artifactKindLabel(props.artifact.kind)} · ${formatArtifactSize(props.artifact.size_bytes)}`}
        title={props.artifact.title}
        actions={
          <>
            <UiButton variant="secondary" size="sm" title="Open in full screen" onClick={() => openExternal(shareUrl())}>
              <PhosphorIcon name="arrow-square-out" class="h-3.5 w-3.5" />
              Open in full screen
            </UiButton>
            <UiButton variant="secondary" size="sm" title="Copy link" onClick={() => void copyLink()}>
              <PhosphorIcon name={copied() ? "check" : "copy"} class={copied() ? "h-3.5 w-3.5 text-status-running" : "h-3.5 w-3.5"} />
              {copied() ? "Copied" : "Copy link"}
            </UiButton>
            <a
              href={urls().download}
              download={props.artifact.original_filename ?? ""}
              data-artifact-action="download"
              class={HEADER_LINK_CLS}
            >
              <PhosphorIcon name="arrow-down" class="h-3.5 w-3.5" />
              Download
            </a>
            <UiButton
              variant="ghost"
              size="sm"
              class="text-status-error"
              title="Delete artifact"
              onClick={() => setDeleteOpen(true)}
            >
              <PhosphorIcon name="trash" class="h-3.5 w-3.5" />
              Delete
            </UiButton>
          </>
        }
      >
        <div class="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary">
            <PhosphorIcon name={artifactKindIcon(props.artifact.kind)} class="h-3 w-3" />
            {artifactKindLabel(props.artifact.kind)}
          </Badge>
          <span class="inline-flex items-center gap-1 rounded-md border border-border bg-background/60 px-1.5 py-0.5 text-[11px] text-muted-foreground">
            <AgentIcon agent={props.artifact.agent} class="h-3 w-3" />
            {agentDisplayName(props.artifact.agent)}
          </span>
          <span class="text-[11px] text-muted-foreground" title={formatTimestamp(props.artifact.created_at)}>
            {formatRelativeTime(props.artifact.created_at)}
          </span>
        </div>
        <ContextChips artifact={props.artifact} hostId={hostId()} />
      </DetailHeader>

      <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
        <Show when={props.artifact.kind === "html" || props.artifact.kind === "markdown"}>
          <iframe
            data-artifact-iframe={props.artifact.id}
            title={props.artifact.title}
            sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox"
            src={urls().embed}
            referrerpolicy="no-referrer"
            class="h-full min-h-[320px] w-full flex-1 border-0 bg-white"
          />
        </Show>

        <Show when={props.artifact.kind === "image"}>
          <div class="scroll-touch flex min-h-0 flex-1 items-center justify-center overflow-auto p-3">
            <button
              type="button"
              data-artifact-image={props.artifact.id}
              aria-label={`Open ${props.artifact.title} in full screen`}
              title="Click to open in full screen"
              onClick={() => setLightboxOpen(true)}
              class="flex max-h-full max-w-full cursor-zoom-in touch-manipulation items-center justify-center rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              <img
                src={urls().direct}
                alt={props.artifact.title}
                class="max-h-[70vh] max-w-full rounded-lg object-contain"
              />
            </button>
          </div>
          <Overlay
            open={lightboxOpen()}
            onOpenChange={setLightboxOpen}
            title={props.artifact.title}
            description={props.artifact.original_filename ?? undefined}
            size="xl"
            cover
          >
            <div
              data-artifact-image-fullscreen={props.artifact.id}
              class="flex min-h-0 items-center justify-center"
            >
              <img
                src={urls().direct}
                alt={props.artifact.title}
                class="max-h-[75vh] max-w-full object-contain pointer-coarse:max-h-[70vh]"
              />
            </div>
          </Overlay>
        </Show>

        <Show when={props.artifact.kind === "video"}>
          <div class="flex min-h-0 flex-1 items-center justify-center bg-black/90 p-3">
            <video
              data-artifact-video={props.artifact.id}
              controls
              playsinline
              preload="metadata"
              src={urls().direct}
              class="max-h-full max-w-full rounded-lg"
            />
          </div>
        </Show>

        <Show when={props.artifact.kind === "file"}>
          <div class="scroll-touch min-h-0 flex-1 overflow-y-auto p-3.5">
            <FileArtifactCard artifact={props.artifact} downloadUrl={urls().download} />
          </div>
        </Show>
      </div>

      <Overlay
        open={deleteOpen()}
        onOpenChange={(open) => {
          if (!open && !deleting()) setDeleteOpen(false);
        }}
        title="Delete artifact"
        description={`${artifactKindLabel(props.artifact.kind)} · ${formatArtifactSize(props.artifact.size_bytes)}`}
        size="sm"
      >
        <Show when={deleteOpen()}>
          <div data-delete-artifact={props.artifact.id} class="space-y-4 pb-2">
            <div class="space-y-1 rounded-xl border border-border bg-background p-3">
              <div class="break-words text-sm font-semibold text-foreground">{props.artifact.title}</div>
              <div class="truncate font-mono text-[11px] text-muted-foreground">
                {props.artifact.original_filename || props.artifact.id}
              </div>
            </div>
            <p class="text-xs leading-relaxed text-muted-foreground">
              This permanently removes the artifact and its file from disk. Existing capability links will stop working.
            </p>
            <div class="flex gap-2">
              <UiButton
                variant="secondary"
                size="lg"
                class="flex-1"
                disabled={deleting()}
                onClick={() => setDeleteOpen(false)}
              >
                Cancel
              </UiButton>
              <UiButton
                variant="destructive"
                size="lg"
                class="flex-1"
                disabled={deleting()}
                onClick={() => void confirmDelete()}
              >
                {deleting() ? "Deleting…" : "Delete artifact"}
              </UiButton>
            </div>
          </div>
        </Show>
      </Overlay>
    </div>
  );
}

/** Small shared action link for file cards or other views embedding an artifact. */
export function ArtifactDownloadLink(props: {
  href: string;
  filename?: string | null;
  class?: string;
  children?: JSX.Element;
}) {
  return (
    <a
      href={props.href}
      download={props.filename ?? ""}
      data-artifact-download-link=""
      class={props.class ?? HEADER_LINK_CLS}
    >
      {props.children ?? (
        <>
          <PhosphorIcon name="arrow-down" class="h-3.5 w-3.5" /> Download
        </>
      )}
    </a>
  );
}
