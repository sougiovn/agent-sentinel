import { Show } from "solid-js";
import { PhosphorIcon } from "../components/PhosphorIcon";
import { Badge } from "../components/primitives";
import { useDaemon } from "../daemon/context";
import { folderName, repoGroupFromPrId, sessionStatusLabel, sessionStatusVariant, statusDotClass } from "../lib/format";
import { useNavigation } from "./navigation";
import { prHash, routineHash } from "./route-selection";

const CHIP_CLS =
  "inline-flex max-w-full min-h-6 cursor-pointer touch-manipulation items-center gap-1.5 truncate rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors pointer-coarse:min-h-8";

/** Opens a session's chat (`#/session/{id}`), with its title and status when the session is known. */
export function SessionChip(props: { sessionId: string; hostId?: string; label?: string }) {
  const daemon = useDaemon();
  const nav = useNavigation();
  const session = () => daemon.stateFor(props.hostId).sessions.find((s) => s.id === props.sessionId) ?? null;
  return (
    <button
      type="button"
      data-session-link={props.sessionId}
      onClick={() => nav.select({ kind: "session", id: props.sessionId, hostId: props.hostId })}
      class={`${CHIP_CLS} border-border bg-secondary text-foreground hover:bg-accent active:bg-accent`}
      title={`Open session ${props.sessionId}`}
    >
      <span class={`h-2 w-2 shrink-0 rounded-full ${statusDotClass(session()?.status)}`} />
      <span class="truncate">
        {props.label ?? (session()?.title || (session() ? folderName(session()!.cwd) : props.sessionId.slice(0, 12)))}
      </span>
      <Show when={session()}>
        {(s) => <Badge variant={sessionStatusVariant(s().status)}>{sessionStatusLabel(s().status)}</Badge>}
      </Show>
      <PhosphorIcon name="arrow-right" class="h-3 w-3" />
    </button>
  );
}

export function PrChip(props: { prId: string; hostId?: string }) {
  const nav = useNavigation();
  return (
    <button
      type="button"
      data-pr-link={props.prId}
      onClick={() => nav.open(prHash(props.prId, props.hostId))}
      class={`${CHIP_CLS} border-accent-gold/40 bg-accent-gold-soft/70 font-mono text-action hover:bg-accent-gold-soft`}
      title={props.prId}
    >
      PR {repoGroupFromPrId(props.prId).number || props.prId}
    </button>
  );
}

export function RoutineItemChip(props: { routineId: string; itemKey: string; hostId?: string }) {
  const nav = useNavigation();
  return (
    <button
      type="button"
      data-routine-item-link={props.itemKey}
      onClick={() => nav.open(routineHash(props.routineId, props.hostId))}
      class={`${CHIP_CLS} border-border bg-secondary font-mono text-foreground hover:bg-accent`}
    >
      {props.itemKey}
    </button>
  );
}
