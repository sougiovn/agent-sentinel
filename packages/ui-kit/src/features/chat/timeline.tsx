import { For, Match, Show, Switch, createEffect, createMemo, createSignal } from "solid-js";
import { Overlay } from "../../components/Overlay";
import { PromptFileChips } from "../../components/PromptFileChips";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { CopyIconButton } from "../../components/links";
import { useBreakpoint } from "../../hooks/useBreakpoint";
import { useHotkeys } from "../../hooks/useHotkeys";
import { Badge, UiButton } from "../../components/primitives";
import { LeashIcon } from "../../components/LeashIcon";
import type { PromptImage, TimelineItem } from "../../daemon/generated/protocol";
import { formatTimeShort, sessionStatusVariant, statusDotClass, stringifyCompact } from "../../lib/format";
import { elicitationAnswers, elicitationHeadline } from "../../lib/elicitations";
import { promptImageDataUrl } from "../../lib/image";
import { shouldCompleteSwipeDown } from "../../lib/swipe";
import {
  formatActivityGroupSummary,
  leashPromptLabel,
  timelineEntryCursor,
  type ActivityGroupEntry,
  type ActivityStepItem,
  type DisplayTimelineEntry,
  type ToolImageEntry,
} from "../../lib/timeline";
import { MarkdownText } from "./MarkdownText";
import { CommandMentions } from "./CommandMentions";

type Item<T extends TimelineItem["type"]> = Extract<TimelineItem, { type: T }>;

/** Bumping `epoch` opens or closes every step at once. */
export interface ExpandAll {
  expanded: boolean;
  epoch: number;
}

function useExpandAll(expandAll: () => ExpandAll | undefined, setOpen: (open: boolean) => void, enabled = () => true) {
  createEffect(
    () => expandAll()?.epoch,
    (epoch) => {
      const all = expandAll();
      if (epoch && all && enabled()) setOpen(all.expanded);
    },
  );
}

function ThoughtAccordion(props: { text: string; tsMs: number; expandAll?: ExpandAll }) {
  const [open, setOpen] = createSignal(false);
  useExpandAll(() => props.expandAll, setOpen);
  const preview = createMemo(() => {
    const cleaned = props.text.replace(/\s+/g, " ").trim();
    return cleaned.length > 90 ? `${cleaned.slice(0, 90)}…` : cleaned;
  });

  return (
    <div class="overflow-hidden rounded-xl border border-border/70 bg-background/80">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        class="flex w-full cursor-pointer items-start justify-between gap-2 px-3 py-2 text-left text-xs text-muted-foreground hover:bg-accent/40 active:bg-accent/50"
      >
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1.5 font-medium text-foreground/85">
            <PhosphorIcon name={open() ? "caret-down" : "caret-right"} class="h-3 w-3" />
            <span>Thought</span>
            <span class="font-mono text-[10px] text-muted-foreground opacity-80">({props.text.length} chars)</span>
          </div>
          <Show when={!open() && preview().length > 0}>
            <div class="mt-0.5 truncate text-[11px] text-muted-foreground/80">{preview()}</div>
          </Show>
        </div>
        <span class="shrink-0 text-[10px] opacity-70">{formatTimeShort(props.tsMs)}</span>
      </button>
      <Show when={open()}>
        <div class="whitespace-pre-wrap break-words border-t border-border/60 px-3 py-2 text-xs leading-relaxed text-foreground/85">
          {props.text}
        </div>
      </Show>
    </div>
  );
}

function ToolCallChip(props: { item: Item<"tool_call">; expandAll?: ExpandAll }) {
  const [open, setOpen] = createSignal(false);
  const inputStr = createMemo(() => stringifyCompact(props.item.raw_input));
  const outputStr = createMemo(() => stringifyCompact(props.item.raw_output));
  const hasDetails = createMemo(() => inputStr().length > 0 || outputStr().length > 0);
  useExpandAll(() => props.expandAll, setOpen, hasDetails);

  return (
    <div data-tool-call={props.item.tool_call_id} class="overflow-hidden rounded-xl border border-border/80 bg-background/80">
      <button
        type="button"
        onClick={() => hasDetails() && setOpen((v) => !v)}
        class="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left hover:bg-accent/40 active:bg-accent/50"
      >
        <div class="flex min-w-0 items-center gap-2">
          <PhosphorIcon name="wrench" class="h-3.5 w-3.5 shrink-0 text-status-running" />
          <span class="truncate font-mono text-xs font-medium text-foreground">
            {props.item.title || props.item.kind || "tool_call"}
          </span>
        </div>
        <div class="flex shrink-0 items-center gap-1.5">
          <span class="text-[10px] text-muted-foreground opacity-75">{formatTimeShort(props.item.ts_ms)}</span>
          <Badge variant={sessionStatusVariant(props.item.status)}>{props.item.status || "run"}</Badge>
          <Show when={hasDetails()}>
            <PhosphorIcon name={open() ? "caret-down" : "caret-right"} class="h-3.5 w-3.5 text-muted-foreground" />
          </Show>
        </div>
      </button>
      <Show when={open() && hasDetails()}>
        <div class="space-y-2 border-t border-border/60 bg-code-surface px-3 py-2.5 text-[11px]">
          <Show when={inputStr().length > 0}>
            <div>
              <div class="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Input</div>
              <pre class="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded border border-border/60 bg-background p-2 font-mono text-[11px] text-foreground">
                {inputStr()}
              </pre>
            </div>
          </Show>
          <Show when={outputStr().length > 0}>
            <div>
              <div class="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Output</div>
              <pre class="max-h-56 overflow-auto whitespace-pre-wrap break-all rounded border border-border/60 bg-background p-2 font-mono text-[11px] text-foreground">
                {outputStr()}
              </pre>
            </div>
          </Show>
        </div>
      </Show>
    </div>
  );
}

function PermissionRow(props: { item: Item<"permission_request">; class?: string }) {
  return (
    <div
      class={[
        "flex items-center justify-between gap-2 border border-border/70 px-3 text-xs",
        props.class ?? "rounded-lg bg-muted/50 py-1.5",
      ].join(" ")}
    >
      <span class="truncate text-muted-foreground">Permission: {props.item.title}</span>
      <Badge variant={props.item.resolved_option_id ? "success" : props.item.cancelled ? "destructive" : "warning"}>
        {props.item.resolved_option_id ? "allowed" : props.item.cancelled ? "denied" : "pending"}
      </Badge>
    </div>
  );
}

function ElicitationAnswers(props: { item: Item<"elicitation_request">; inline?: boolean }) {
  const answers = createMemo(() => elicitationAnswers(props.item));
  const pending = () => props.item.resolved_action === null;
  return (
    <div class={props.inline ? "divide-y divide-accent-gold/25" : "space-y-2"}>
      <For each={answers()}>
        {(pair) => (
          <div class={props.inline ? "px-3 py-2" : "rounded-lg border border-border/70 bg-background/60 p-3"}>
            <div class="text-xs font-semibold text-foreground">{pair.question}</div>
            <Show when={pair.description}>
              {(text) => <div class="mt-0.5 text-[11px] text-muted-foreground">{text()}</div>}
            </Show>
            <div class={["mt-1 break-words text-sm", pending() ? "text-muted-foreground" : "text-foreground"]}>
              {pending() ? "Waiting for an answer" : pair.answer}
            </div>
          </div>
        )}
      </For>
      <Show when={answers().length === 0}>
        <div class={props.inline ? "px-3 py-2 text-xs text-muted-foreground" : "text-xs text-muted-foreground"}>
          No questions were recorded.
        </div>
      </Show>
      <Show when={props.item.resolved_action === "decline" || props.item.resolved_action === "cancel"}>
        <div class={props.inline ? "px-3 py-2 text-xs text-muted-foreground" : "text-xs text-muted-foreground"}>
          {props.item.resolved_action === "decline" ? "Declined without an answer." : "Dismissed without an answer."}
        </div>
      </Show>
    </div>
  );
}

/** Wide screens expand the Q&A in place, like a tool call; narrow screens open it in a sheet. */
function ElicitationRow(props: { item: Item<"elicitation_request">; class?: string }) {
  const bp = useBreakpoint();
  const [open, setOpen] = createSignal(false);
  const inline = () => bp.isWide();
  const status = () => {
    switch (props.item.resolved_action) {
      case "accept":
        return { label: "answered", variant: "success" as const };
      case "decline":
        return { label: "declined", variant: "destructive" as const };
      case "cancel":
        return { label: "cancelled", variant: "destructive" as const };
      default:
        return { label: "waiting", variant: "warning" as const };
    }
  };
  const headline = createMemo(() => elicitationHeadline(props.item));
  const description = createMemo(() => {
    const message = props.item.message.trim();
    return message.length > 0 && !/^questions?$/i.test(message) ? message : undefined;
  });

  return (
    <>
      <div
        data-elicitation-card={props.item.request_id}
        class={["overflow-hidden rounded-lg border border-accent-gold/40 bg-accent-gold-soft/45", props.class ?? ""].join(" ")}
      >
        <button
          type="button"
          data-timeline="elicitation_request"
          data-elicitation-qa={props.item.request_id}
          aria-expanded={inline() ? (open() ? "true" : "false") : undefined}
          onClick={() => setOpen((v) => !v)}
          class="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-left text-xs transition-colors hover:bg-accent-gold-soft/75 active:bg-accent-gold-soft"
        >
          <span class="flex min-w-0 items-center gap-1.5 text-muted-foreground">
            <PhosphorIcon name="question" class="h-3.5 w-3.5 shrink-0 text-action" />
            <span class="truncate">{headline()}</span>
          </span>
          <span class="flex shrink-0 items-center gap-1.5">
            <Badge variant={status().variant}>{status().label}</Badge>
            <PhosphorIcon
              name={inline() ? (open() ? "caret-down" : "caret-right") : "caret-right"}
              class="h-3.5 w-3.5 text-muted-foreground/70"
            />
          </span>
        </button>

        <Show when={inline() && open()}>
          <div data-elicitation-qa-inline={props.item.request_id} class="border-t border-accent-gold/30">
            <Show when={description()}>
              {(text) => <div class="px-3 pt-2 text-xs text-muted-foreground">{text()}</div>}
            </Show>
            <ElicitationAnswers item={props.item} inline />
          </div>
        </Show>
      </div>

      <Overlay
        open={!inline() && open()}
        onOpenChange={setOpen}
        title="Question"
        description={description()}
        size="lg"
        tall
      >
        <ElicitationAnswers item={props.item} />
      </Overlay>
    </>
  );
}

function ActivityGroupPill(props: {
  group: ActivityGroupEntry;
  isLiveRunning: boolean;
  /** Set when the group expands in place; undefined when it opens a sheet. */
  expanded?: boolean;
  onOpen: () => void;
}) {
  const isRunning = createMemo(() => props.group.runningToolCount > 0 || props.isLiveRunning);
  const status = createMemo(() =>
    isRunning() ? "running" : props.group.failedToolCount > 0 ? "error" : "idle",
  );
  const statusLabel = createMemo(() =>
    status() === "running" ? "running" : status() === "error" ? "failed" : "completed",
  );
  return (
    <button
      type="button"
      data-activity-group={props.group.id}
      aria-expanded={props.expanded === undefined ? undefined : props.expanded ? "true" : "false"}
      onClick={() => props.onOpen()}
      class="flex w-full cursor-pointer touch-manipulation items-center justify-between gap-2 rounded-xl border border-border/70 bg-card/65 px-3 py-2 text-left transition-colors hover:bg-accent/50 active:bg-accent"
    >
      <div class="flex min-w-0 items-center gap-2">
        <span
          data-activity-status-dot=""
          data-activity-status={status()}
          role="img"
          aria-label={statusLabel()}
          title={statusLabel()}
          class={`h-2.5 w-2.5 shrink-0 rounded-full ${statusDotClass(status())}`}
        />
        <div class="min-w-0">
          <div class="flex min-w-0 items-center gap-1.5">
            <span class="truncate text-xs font-medium text-foreground/90">{formatActivityGroupSummary(props.group)}</span>
            <Show when={props.group.failedToolCount > 0}>
              <Badge variant="destructive">{props.group.failedToolCount} failed</Badge>
            </Show>
          </div>
          <Show when={isRunning() && props.group.latestActiveTitle}>
            {(title) => <div class="truncate font-mono text-[11px] text-action">{title()}</div>}
          </Show>
        </div>
      </div>
      <div class="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
        <span>{formatTimeShort(props.group.lastTsMs)}</span>
        <PhosphorIcon
          name={props.expanded === undefined ? "caret-right" : props.expanded ? "caret-down" : "caret-right"}
          class="h-3.5 w-3.5 opacity-75"
        />
      </div>
    </button>
  );
}

export function ImageAttachments(props: {
  images: PromptImage[];
  onOpenImage: (url: string) => void;
  class?: string;
  large?: boolean;
}) {
  return (
    <div class={["flex flex-wrap gap-1.5", props.class ?? ""].join(" ")}>
      <For each={props.images}>
        {(img) => (
          <button
            type="button"
            data-image-attachment=""
            onClick={() => props.onOpenImage(promptImageDataUrl(img))}
            class="cursor-pointer overflow-hidden rounded-lg border border-border-strong bg-background active:opacity-80"
            aria-label="View attached image"
          >
            <img
              src={promptImageDataUrl(img)}
              alt={img.name ?? "Attached screenshot"}
              class={
                props.large
                  ? "block max-h-80 max-w-[360px] object-contain"
                  : "block max-h-48 max-w-[220px] object-cover"
              }
            />
          </button>
        )}
      </For>
    </div>
  );
}

function PromptImages(props: { item: Item<"user_message">; onOpenImage: (url: string) => void }) {
  return (
    <Show when={(props.item.images?.length ?? 0) > 0}>
      <ImageAttachments images={props.item.images ?? []} onOpenImage={props.onOpenImage} />
    </Show>
  );
}

function PromptFiles(props: { item: Item<"user_message"> }) {
  return (
    <Show when={(props.item.files?.length ?? 0) > 0}>
      <PromptFileChips files={props.item.files ?? []} />
    </Show>
  );
}

/** A screenshot or diagram a tool returned, as its own agent-side message in the chat. */
function ToolImageMessage(props: { entry: ToolImageEntry; onOpenImage: (url: string) => void }) {
  return (
    <div data-timeline="tool_image" data-tool-image={props.entry.toolCallId} class="flex justify-start">
      <div class="min-w-0 max-w-[88%] space-y-2 rounded-2xl rounded-bl-sm border border-border/80 bg-card px-3.5 py-3 pointer-fine:max-w-3xl">
        <div class="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <PhosphorIcon name="image" class="h-3.5 w-3.5 shrink-0" />
          <span class="truncate">Screenshot · {props.entry.title || "tool"}</span>
          <span class="ml-auto shrink-0">{formatTimeShort(props.entry.tsMs)}</span>
        </div>
        <ImageAttachments images={props.entry.images} onOpenImage={props.onOpenImage} large />
      </div>
    </div>
  );
}

function UserMessage(props: { item: Item<"user_message">; commands: string[]; onOpenImage: (url: string) => void }) {
  return (
    <div data-timeline="user_message" class="flex justify-end">
      <div class="max-w-[88%] space-y-2 rounded-2xl rounded-br-sm border border-border bg-accent px-3.5 py-2.5 text-[14px] leading-relaxed text-foreground pointer-fine:max-w-3xl pointer-fine:text-[13px]">
        <PromptImages item={props.item} onOpenImage={props.onOpenImage} />
        <PromptFiles item={props.item} />
        <Show when={props.item.text.trim().length > 0}>
          <div class="whitespace-pre-wrap break-words">
            <CommandMentions text={props.item.text} commands={props.commands} />
          </div>
        </Show>
      </div>
    </div>
  );
}

/**
 * A prompt Leash wrote itself (PR fix, ticket, routine, room). Centered in the timeline with
 * Leash's warm gold surface so it stands apart from user and agent bubbles, collapsed to two
 * lines until tapped.
 */
function LeashPrompt(props: {
  item: Item<"user_message">;
  label: string;
  commands: string[];
  onOpenImage: (url: string) => void;
}) {
  const [open, setOpen] = createSignal(false);
  return (
    <div data-timeline="leash_prompt" data-prompt-source={props.item.source} class="flex justify-center">
      <div class="min-w-0 w-full max-w-[92%] overflow-hidden rounded-2xl border border-accent-gold/40 bg-accent-gold-soft/55 pointer-fine:max-w-2xl">
        <button
          type="button"
          aria-expanded={open() ? "true" : "false"}
          aria-label={open() ? "Collapse Leash prompt" : "Expand Leash prompt"}
          onClick={() => setOpen((v) => !v)}
          class="flex w-full cursor-pointer touch-manipulation items-center gap-2 px-3 pt-2 pb-1 text-left text-xs hover:bg-accent-gold/10 active:bg-accent-gold/15"
        >
          <LeashIcon class="h-5 w-5" />
          <span class="font-semibold text-action">Leash</span>
          <span class="truncate text-muted-foreground">· {props.label}</span>
          <span class="ml-auto shrink-0 text-[10px] text-muted-foreground opacity-75">
            {formatTimeShort(props.item.ts_ms)}
          </span>
          <PhosphorIcon name={open() ? "caret-down" : "caret-right"} class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        </button>
        <div class="space-y-2 px-3 pb-2.5">
          <Show when={props.item.text.trim().length > 0}>
            {/* Collapsed, the text expands on tap; expanded, it stays selectable and the header collapses it. */}
            <div
              data-leash-prompt-text=""
              onClick={() => !open() && setOpen(true)}
              class={[
                "whitespace-pre-wrap break-words text-[13px] leading-relaxed text-foreground/85 pointer-fine:text-[12px]",
                open() ? "" : "cursor-pointer",
              ].join(" ")}
              style={
                open()
                  ? undefined
                  : { display: "-webkit-box", "-webkit-line-clamp": "2", "-webkit-box-orient": "vertical", overflow: "hidden" }
              }
            >
              <CommandMentions text={props.item.text} commands={props.commands} />
            </div>
          </Show>
          <Show when={open()}>
            <PromptImages item={props.item} onOpenImage={props.onOpenImage} />
            <PromptFiles item={props.item} />
          </Show>
        </div>
      </div>
    </div>
  );
}

function TimelineEntry(props: {
  entry: DisplayTimelineEntry;
  isLast: boolean;
  running: boolean;
  commands: string[];
  onOpenGroup: (id: string) => void;
  onOpenImage: (url: string) => void;
}) {
  const item = () => (props.entry.type === "item" ? props.entry.item : null);
  const of = <T extends TimelineItem["type"]>(type: T) => {
    const i = item();
    return i?.type === type ? (i as Item<T>) : null;
  };
  return (
    <Switch>
      <Match when={props.entry.type === "tool_images" ? (props.entry as ToolImageEntry) : null}>
        {(entry) => <ToolImageMessage entry={entry()} onOpenImage={props.onOpenImage} />}
      </Match>
      <Match when={props.entry.type === "activity_group" ? (props.entry as ActivityGroupEntry) : null}>
        {(group) => (
          <ActivityGroup
            group={group()}
            isLiveRunning={props.isLast && props.running}
            onOpen={() => props.onOpenGroup(group().id)}
          />
        )}
      </Match>
      <Match when={of("user_message")}>
        {(msg) => (
          <Show
            when={leashPromptLabel(msg().source)}
            fallback={<UserMessage item={msg()} commands={props.commands} onOpenImage={props.onOpenImage} />}
          >
            {(label) => (
              <LeashPrompt
                item={msg()}
                label={label()}
                commands={props.commands}
                onOpenImage={props.onOpenImage}
              />
            )}
          </Show>
        )}
      </Match>
      <Match when={of("agent_message")}>
        {(msg) => (
          <div data-timeline="agent_message" class="flex flex-col items-start">
            <div class="min-w-0 max-w-[88%] rounded-2xl rounded-bl-sm border border-border/80 bg-card px-3.5 py-3 pointer-fine:max-w-3xl">
              <MarkdownText text={msg().text} commands={props.commands} />
            </div>
            <Show when={msg().text.trim().length > 0}>
              <CopyIconButton text={msg().text} label="Copy message" class="mt-0.5 ml-1" />
            </Show>
          </div>
        )}
      </Match>
      <Match when={of("permission_request")}>{(perm) => <PermissionRow item={perm()} />}</Match>
      <Match when={of("elicitation_request")}>{(ask) => <ElicitationRow item={ask()} />}</Match>
      <Match when={of("turn_finished")}>
        {(done) => (
          <div class="flex items-center justify-center gap-2 py-1 text-[11px] text-muted-foreground">
            <span class="h-px flex-1 bg-border/60" />
            <span>
              Turn done ({done().stop_reason}) · {formatTimeShort(done().ts_ms)}
            </span>
            <span class="h-px flex-1 bg-border/60" />
          </div>
        )}
      </Match>
      <Match when={of("error")}>
        {(err) => (
          <div class="whitespace-pre-wrap break-words rounded-xl border border-status-error/35 bg-status-error/10 px-3 py-2 text-xs text-status-error">
            {err().message}
          </div>
        )}
      </Match>
    </Switch>
  );
}

export function TimelineEntries(props: {
  entries: DisplayTimelineEntry[];
  running: boolean;
  commands: string[];
  onOpenGroup: (id: string) => void;
  onOpenImage: (url: string) => void;
}) {
  return (
    <For each={props.entries} keyed={(entry) => entry.id}>
      {(entry, idx) => (
        <div data-timeline-entry-cursor={timelineEntryCursor(entry())} data-timeline-entry-id={entry().id}>
          <TimelineEntry
            entry={entry()}
            isLast={idx() === props.entries.length - 1}
            running={props.running}
            commands={props.commands}
            onOpenGroup={props.onOpenGroup}
            onOpenImage={props.onOpenImage}
          />
        </div>
      )}
    </For>
  );
}

function stepKey(step: ActivityStepItem): string {
  if (step.type === "tool_call") return `tool:${step.tool_call_id}`;
  if (step.type === "agent_thought") return `thought:${step.id}`;
  return `perm:${step.request_id}`;
}

function StepsHeader(props: { group: ActivityGroupEntry; onToggleAll: (expanded: boolean) => void }) {
  return (
    <div class="flex items-center justify-between gap-2 pb-1">
      <span class="text-xs text-muted-foreground">
        {props.group.items.length} {props.group.items.length === 1 ? "step" : "steps"}
      </span>
      <div class="flex items-center gap-1.5">
        <UiButton variant="secondary" size="sm" onClick={() => props.onToggleAll(true)}>
          Expand all
        </UiButton>
        <UiButton variant="secondary" size="sm" onClick={() => props.onToggleAll(false)}>
          Collapse all
        </UiButton>
      </div>
    </div>
  );
}

function StepsList(props: { group: ActivityGroupEntry; expandAll: ExpandAll }) {
  const step = <T extends ActivityStepItem["type"]>(s: ActivityStepItem, type: T) =>
    s.type === type ? (s as Extract<ActivityStepItem, { type: T }>) : null;
  return (
    <For each={props.group.items} keyed={stepKey}>
      {(s) => (
        <Switch>
          <Match when={step(s(), "agent_thought")}>
            {(t) => <ThoughtAccordion text={t().text} tsMs={t().ts_ms} expandAll={props.expandAll} />}
          </Match>
          <Match when={step(s(), "tool_call")}>
            {(tc) => <ToolCallChip item={tc()} expandAll={props.expandAll} />}
          </Match>
          <Match when={step(s(), "permission_request")}>
            {(perm) => <PermissionRow item={perm()} class="rounded-xl bg-background/80 py-2" />}
          </Match>
        </Switch>
      )}
    </For>
  );
}

function createExpandAll() {
  const [expandAll, setExpandAll] = createSignal<ExpandAll>({ expanded: false, epoch: 0 });
  const toggleAll = (expanded: boolean) => setExpandAll((prev) => ({ expanded, epoch: prev.epoch + 1 }));
  return { expandAll, toggleAll };
}

/**
 * Wide screens expand a group's steps in place, under its pill, capped at ten lines and
 * scrollable, so reading them doesn't cover the conversation. Narrow screens open the steps sheet.
 */
function ActivityGroup(props: { group: ActivityGroupEntry; isLiveRunning: boolean; onOpen: () => void }) {
  const bp = useBreakpoint();
  const [expanded, setExpanded] = createSignal(false);
  const { expandAll, toggleAll } = createExpandAll();
  return (
    <div data-activity-group-wrap={props.group.id}>
      <ActivityGroupPill
        group={props.group}
        isLiveRunning={props.isLiveRunning}
        expanded={bp.isWide() ? expanded() : undefined}
        onOpen={() => (bp.isWide() ? setExpanded((v) => !v) : props.onOpen())}
      />
      <Show when={bp.isWide() && expanded()}>
        <div
          data-activity-steps={props.group.id}
          class="mt-1.5 space-y-2 overscroll-contain rounded-xl border border-border/60 bg-background/40 p-2 text-xs leading-relaxed"
          style={{ "max-height": "10lh", "overflow-y": "auto" }}
        >
          <StepsHeader group={props.group} onToggleAll={toggleAll} />
          <StepsList group={props.group} expandAll={expandAll()} />
        </div>
      </Show>
    </div>
  );
}

/** The thoughts and tool calls an activity pill stands for. */
export function StepsOverlay(props: { group: ActivityGroupEntry | null; onClose: () => void }) {
  const { expandAll, toggleAll } = createExpandAll();

  return (
    <Overlay
      open={props.group !== null}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title="Agent steps"
      description={
        props.group ? `${formatActivityGroupSummary(props.group)} · ${formatTimeShort(props.group.lastTsMs)}` : undefined
      }
      size="lg"
      tall
    >
      <Show when={props.group}>
        {(group) => (
          <div class="space-y-2.5 pb-3">
            <StepsHeader group={group()} onToggleAll={toggleAll} />
            <StepsList group={group()} expandAll={expandAll()} />
          </div>
        )}
      </Show>
    </Overlay>
  );
}

export function ChatTimelineSkeleton() {
  return (
    <div role="status" aria-label="Loading session messages" class="animate-pulse space-y-3 py-1">
      <span class="sr-only">Loading session messages…</span>
      <div class="flex justify-end">
        <div class="w-[72%] max-w-xs space-y-2 rounded-2xl rounded-br-sm border border-border/60 bg-muted/80 px-3.5 py-3">
          <div class="h-3 w-11/12 rounded bg-border/80" />
          <div class="h-3 w-3/5 rounded bg-border/60" />
        </div>
      </div>
      <div class="flex items-center justify-between gap-2 rounded-xl border border-border/60 bg-card/60 px-3 py-2.5">
        <div class="flex items-center gap-2">
          <div class="h-4 w-4 rounded-full bg-muted" />
          <div class="h-3 w-36 rounded bg-muted" />
        </div>
        <div class="h-2.5 w-12 rounded bg-muted/80" />
      </div>
      <div class="space-y-2.5 rounded-2xl rounded-bl-sm border border-border/70 bg-card/85 px-3.5 py-3.5">
        <div class="h-3 w-10/12 rounded bg-muted" />
        <div class="h-3 w-full rounded bg-muted/90" />
        <div class="h-3 w-4/5 rounded bg-muted/80" />
        <div class="h-3 w-2/5 rounded bg-muted/70" />
      </div>
    </div>
  );
}

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const DOUBLE_TAP_ZOOM = 2.5;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** The attachment image viewer: pinch/wheel zoom, drag pan and double-tap to toggle. */
export function ImageLightbox(props: { url: string | null; onClose: () => void }) {
  return (
    <Show when={props.url} keyed>
      {(url) => <ImageLightboxViewer url={url} onClose={props.onClose} />}
    </Show>
  );
}

function ImageLightboxViewer(props: { url: string; onClose: () => void }) {
  const [scale, setScale] = createSignal(1);
  const [tx, setTx] = createSignal(0);
  const [ty, setTy] = createSignal(0);
  const [animate, setAnimate] = createSignal(false);
  const [dragging, setDragging] = createSignal(false);
  let stageEl: HTMLDivElement | undefined;
  let imgEl: HTMLImageElement | undefined;

  const pointers = new Map<number, { x: number; y: number }>();
  let panStart: { x: number; y: number; tx: number; ty: number } | null = null;
  let pinchStart: {
    dist: number;
    scale: number;
    tx: number;
    ty: number;
    midX: number;
    midY: number;
    baseX: number;
    baseY: number;
  } | null = null;
  let down: { at: number; x: number; y: number; moved: boolean } | null = null;
  let lastTap: { at: number; x: number; y: number } | null = null;
  let swipeDown: {
    startX: number;
    startY: number;
    lastY: number;
    lastTime: number;
    velocity: number;
  } | null = null;

  useHotkeys([
    {
      combo: "escape",
      allowInEditable: true,
      when: (e) => !e.defaultPrevented,
      handler: () => props.onClose(),
    },
  ]);

  /** The image's untransformed centre, independent of the current scale and translation. */
  function baseCentre(): { x: number; y: number } | null {
    if (!imgEl) return null;
    const rect = imgEl.getBoundingClientRect();
    return { x: rect.left + rect.width / 2 - tx(), y: rect.top + rect.height / 2 - ty() };
  }

  function panLimits(s: number): { x: number; y: number } {
    if (!imgEl || !stageEl) return { x: 0, y: 0 };
    const style = getComputedStyle(stageEl);
    const availableW =
      stageEl.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const availableH =
      stageEl.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    return {
      x: Math.max(0, (imgEl.offsetWidth * s - availableW) / 2),
      y: Math.max(0, (imgEl.offsetHeight * s - availableH) / 2),
    };
  }

  function clampPan(x: number, y: number, s: number): [number, number] {
    const limit = panLimits(s);
    return [clamp(x, -limit.x, limit.x), clamp(y, -limit.y, limit.y)];
  }

  function zoomTo(next: number, clientX: number, clientY: number, animated: boolean) {
    const centre = baseCentre();
    if (!centre) return;
    const current = scale();
    if (Math.abs(next - current) < 0.001) return;
    const ox = clientX - centre.x;
    const oy = clientY - centre.y;
    const k = next / current;
    const [nx, ny] = clampPan(ox - (ox - tx()) * k, oy - (oy - ty()) * k, next);
    setAnimate(animated);
    setScale(next);
    setTx(nx);
    setTy(ny);
  }

  function collapse(animated: boolean) {
    setAnimate(animated);
    setScale(1);
    setTx(0);
    setTy(0);
  }

  function onPointerDown(e: PointerEvent) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      imgEl?.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointers (tests) have no active pointer to capture.
    }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    setAnimate(false);
    if (pointers.size === 1) {
      panStart = { x: e.clientX, y: e.clientY, tx: tx(), ty: ty() };
      down = { at: performance.now(), x: e.clientX, y: e.clientY, moved: false };
      pinchStart = null;
      swipeDown =
        e.pointerType !== "mouse" && scale() <= 1.001
          ? {
              startX: e.clientX,
              startY: e.clientY,
              lastY: e.clientY,
              lastTime: performance.now(),
              velocity: 0,
            }
          : null;
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const centre = baseCentre();
      if (!centre) return;
      pinchStart = {
        dist: Math.hypot(a.x - b.x, a.y - b.y),
        scale: scale(),
        tx: tx(),
        ty: ty(),
        midX: (a.x + b.x) / 2,
        midY: (a.y + b.y) / 2,
        baseX: centre.x,
        baseY: centre.y,
      };
      panStart = null;
      down = null;
      lastTap = null;
      swipeDown = null;
      setDragging(true);
    }
  }

  function onPointerMove(e: PointerEvent) {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (down && !down.moved && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) {
      down.moved = true;
      lastTap = null;
    }

    if (pointers.size >= 2) {
      if (!pinchStart || pinchStart.dist < 1) return;
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const nextScale = clamp(pinchStart.scale * (dist / pinchStart.dist), MIN_ZOOM, MAX_ZOOM);
      const midX = (a.x + b.x) / 2;
      const midY = (a.y + b.y) / 2;
      const k = nextScale / pinchStart.scale;
      const ox = pinchStart.midX - pinchStart.baseX;
      const oy = pinchStart.midY - pinchStart.baseY;
      const nextTx = ox - (ox - pinchStart.tx) * k + (midX - pinchStart.midX);
      const nextTy = oy - (oy - pinchStart.ty) * k + (midY - pinchStart.midY);
      const [nx, ny] = clampPan(nextTx, nextTy, nextScale);
      setScale(nextScale);
      setTx(nx);
      setTy(ny);
      e.preventDefault();
      return;
    }

    if (pointers.size === 1 && swipeDown && scale() <= 1.001) {
      const now = performance.now();
      const dt = now - swipeDown.lastTime;
      if (dt > 0) {
        const instantV = (e.clientY - swipeDown.lastY) / dt;
        swipeDown.velocity = swipeDown.velocity * 0.35 + instantV * 0.65;
        swipeDown.lastY = e.clientY;
        swipeDown.lastTime = now;
      }
      const dx = e.clientX - swipeDown.startX;
      const dy = e.clientY - swipeDown.startY;
      if (dy > 0 && dy > Math.abs(dx)) {
        setAnimate(false);
        setTy(dy);
        e.preventDefault();
      } else if (ty() !== 0) {
        setAnimate(false);
        setTy(0);
      }
      return;
    }

    if (pointers.size === 1 && panStart && scale() > 1.001) {
      const dx = e.clientX - panStart.x;
      const dy = e.clientY - panStart.y;
      const [nx, ny] = clampPan(panStart.tx + dx, panStart.ty + dy, scale());
      setTx(nx);
      setTy(ny);
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) setDragging(true);
      e.preventDefault();
    }
  }

  function endPointer(e: PointerEvent, cancelled: boolean) {
    if (!pointers.delete(e.pointerId)) return;
    try {
      imgEl?.releasePointerCapture(e.pointerId);
    } catch {
      // The pointer may already be gone.
    }

    if (pointers.size === 1) {
      const remaining = [...pointers.values()][0]!;
      panStart = { x: remaining.x, y: remaining.y, tx: tx(), ty: ty() };
      pinchStart = null;
      down = null;
      return;
    }
    if (pointers.size > 0) return;

    const tap = !cancelled && down !== null && !down.moved && performance.now() - down.at < 300;
    const swipe = swipeDown;
    swipeDown = null;
    const dx = swipe ? e.clientX - swipe.startX : 0;
    const dy = swipe ? e.clientY - swipe.startY : 0;
    const swipeClosed =
      !cancelled &&
      swipe !== null &&
      dy > 0 &&
      dy > Math.abs(dx) &&
      shouldCompleteSwipeDown({
        offsetY: dy,
        viewportHeight: stageEl?.clientHeight ?? window.innerHeight,
        velocityPxPerMs: swipe.velocity,
        cancelled,
      });
    const s = scale();
    if (s < 1.02) collapse(true);
    else {
      const [nx, ny] = clampPan(tx(), ty(), s);
      setAnimate(true);
      setTx(nx);
      setTy(ny);
    }
    setDragging(false);
    panStart = null;
    pinchStart = null;
    if (swipeClosed) {
      down = null;
      lastTap = null;
      props.onClose();
      return;
    }

    if (tap && down) {
      const now = performance.now();
      const x = e.clientX;
      const y = e.clientY;
      if (lastTap && now - lastTap.at < 320 && Math.hypot(x - lastTap.x, y - lastTap.y) < 40) {
        lastTap = null;
        if (scale() > 1.01) collapse(true);
        else zoomTo(DOUBLE_TAP_ZOOM, x, y, true);
      } else {
        lastTap = { at: now, x, y };
      }
    }
    down = null;
  }

  function onWheel(e: WheelEvent) {
    e.preventDefault();
    e.stopPropagation();
    const next = clamp(scale() * Math.exp(-e.deltaY * 0.0015), MIN_ZOOM, MAX_ZOOM);
    zoomTo(next, e.clientX, e.clientY, false);
  }

  return (
    <div
      ref={(el) => (stageEl = el)}
      data-image-lightbox=""
      data-swipe-block="true"
      role="dialog"
      aria-modal="true"
      aria-label="Image preview"
      onClick={() => props.onClose()}
      class="safe-top safe-bottom fixed inset-0 z-50 flex touch-none items-center justify-center overflow-hidden overscroll-contain bg-black/90 p-4 select-none"
    >
      <button
        type="button"
        onClick={() => props.onClose()}
        class="safe-top absolute right-4 top-4 z-10 flex h-10 w-10 cursor-pointer items-center justify-center rounded-full border border-white/20 bg-black/75 text-base text-white active:bg-black/90"
        aria-label="Close image preview"
      >
        <PhosphorIcon name="x" class="h-4 w-4" />
      </button>
      <img
        ref={(el) => (imgEl = el)}
        src={props.url}
        alt="Full size attachment"
        draggable={false}
        onClick={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => endPointer(e, false)}
        onPointerCancel={(e) => endPointer(e, true)}
        onWheel={onWheel}
        style={{
          transform: `translate3d(${tx()}px, ${ty()}px, 0) scale(${scale()})`,
          transition: animate() ? "transform 180ms ease-out" : "none",
          "-webkit-touch-callout": "none",
        }}
        class={[
          "max-h-full max-w-full touch-none rounded-xl object-contain select-none will-change-transform",
          scale() > 1.01 ? (dragging() ? "cursor-grabbing" : "cursor-grab") : "cursor-zoom-in",
        ].join(" ")}
      />
    </div>
  );
}
