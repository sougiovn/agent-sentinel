import { For, Show } from "solid-js";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge } from "../../components/primitives";
import type { ArtifactSummary } from "../../daemon/generated/protocol";
import { isLocalHost } from "../../daemon/hosts";
import {
  artifactKindIcon,
  artifactKindLabel,
  artifactKindVariant,
  artifactTitle,
  formatArtifactSize,
} from "../artifacts/meta";

export {
  artifactKindIcon,
  artifactKindLabel,
  artifactKindVariant,
  artifactTitle,
  formatArtifactSize,
};

function artifactOrigin(artifact: ArtifactSummary): "Session" | "Room" | "Project" | null {
  if (artifact.room_id) return "Room";
  if (artifact.session_id) return "Session";
  if (artifact.project_id) return "Project";
  return null;
}

function scopeAttrs(scope: "session" | "room" | "project"): Record<string, string> {
  switch (scope) {
    case "session":
      return { "data-session-artifacts": "" };
    case "room":
      return { "data-room-artifacts": "" };
    case "project":
      return { "data-project-artifacts": "" };
  }
}

/** One artifact row: kind icon, title, kind badge, optional origin chip and formatted size. */
export function ArtifactRow(props: {
  artifact: ArtifactSummary;
  showOrigin?: boolean;
  onOpen: (artifact: ArtifactSummary) => void;
}) {
  const a = () => props.artifact;
  const origin = () => (props.showOrigin ? artifactOrigin(a()) : null);
  const label = () => artifactTitle(a());
  return (
    <button
      type="button"
      data-artifact-row={a().id}
      data-artifact-kind={a().kind}
      data-artifact-origin={origin() ?? undefined}
      aria-label={`Open artifact ${label()}`}
      onClick={() => props.onOpen(a())}
      class="flex w-full min-w-0 cursor-pointer touch-manipulation items-center gap-2.5 rounded-xl border border-border/80 bg-background px-2.5 py-2 text-left transition-colors hover:bg-accent active:bg-accent"
    >
      <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-secondary text-action">
        <PhosphorIcon name={artifactKindIcon(a().kind)} class="h-4 w-4" />
      </span>
      <span class="min-w-0 flex-1">
        <span class="block truncate text-xs font-semibold text-foreground">{label()}</span>
        <span class="mt-1 flex flex-wrap items-center gap-1.5">
          <Badge variant={artifactKindVariant(a().kind)}>{artifactKindLabel(a().kind)}</Badge>
          <Show when={origin()}>
            {(originLabel) => (
              <Badge variant="secondary" class="text-[10px]">
                {originLabel()}
              </Badge>
            )}
          </Show>
          <span data-artifact-size={a().size_bytes} class="font-mono text-[10px] text-muted-foreground">
            {formatArtifactSize(a().size_bytes)}
          </span>
        </span>
      </span>
      <PhosphorIcon name="arrow-square-out" class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
    </button>
  );
}

/**
 * Artifacts section shared by the Session/Room Actions rail and the Project detail.
 * There is deliberately no inline artifact card in chat timelines (Q6).
 */
export function ArtifactSection(props: {
  scope: "session" | "room" | "project";
  artifacts: ArtifactSummary[];
  onOpen: (artifact: ArtifactSummary) => void;
  showOrigin?: boolean;
  emptyText?: string;
}) {
  const count = () => props.artifacts.length;
  return (
    <section {...scopeAttrs(props.scope)} class="space-y-2">
      <div class="flex items-center justify-between gap-2">
        <h2 class="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Artifacts</h2>
        <span data-artifacts-count={count()}>
          <Badge variant={count() > 0 ? "info" : "secondary"}>{count()}</Badge>
        </span>
      </div>
      <Show
        when={count() > 0}
        fallback={
          <div
            data-artifacts-empty=""
            class="rounded-xl border border-dashed border-border bg-background px-3 py-2 text-[11px] text-muted-foreground"
          >
            {props.emptyText ?? "No artifacts yet."}
          </div>
        }
      >
        <div class="space-y-1.5">
          <For each={props.artifacts}>
            {(artifact) => (
              <ArtifactRow artifact={artifact} showOrigin={props.showOrigin} onOpen={props.onOpen} />
            )}
          </For>
        </div>
      </Show>
    </section>
  );
}

/** Unions artifact lists (e.g. detail payload + watched list), newest first, deduped by id. */
export function mergeArtifacts(...lists: ArtifactSummary[][]): ArtifactSummary[] {
  const byId = new Map<string, ArtifactSummary>();
  for (const list of lists) for (const artifact of list) byId.set(artifact.id, artifact);
  return [...byId.values()].sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0));
}

/** The artifact's route link (`#/artifacts/{id}` or `#/host/{hostId}/artifacts/{id}`). */
export function artifactDeepLink(artifact: Pick<ArtifactSummary, "id">, hostId?: string | null) {
  return hostId && !isLocalHost(hostId)
    ? { kind: "view" as const, view: "artifacts", rest: [artifact.id], hostId }
    : { kind: "view" as const, view: "artifacts", rest: [artifact.id] };
}
