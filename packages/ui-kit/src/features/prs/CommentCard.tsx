import { Show, createSignal, onCleanup } from "solid-js";
import { useToasts } from "../../app/toasts";
import { CopyButton, ExternalLink } from "../../components/links";
import { LeashLoader } from "../../components/LeashLoader";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, INPUT_CLS, TEXTAREA_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { HumanCommentRow } from "../../daemon/generated/protocol";
import { errorMessage, formatRelativeTime } from "../../lib/format";
import { isCommentResolved } from "./grouping";
/**
 * A human review comment with its draft. Agents leave drafts via `leash draft`; the user edits
 * them here, copies the reply to post it on GitHub, and marks the comment resolved.
 */
export function CommentCard(props: { prId: string; hostId?: string; comment: HumanCommentRow; onUpdated: () => void }) {
  const daemon = useDaemon();
  const toasts = useToasts();
  // Derived signals: a reload with a newer draft resets the fields.
  const [summary, setSummary] = createSignal(() => props.comment.draft_summary ?? "");
  const [change, setChange] = createSignal(() => props.comment.draft_change ?? "");
  const [reply, setReply] = createSignal(() => props.comment.draft_reply ?? "");
  const [saving, setSaving] = createSignal(false);
  const [resolving, setResolving] = createSignal(false);
  const [saved, setSaved] = createSignal(false);
  let savedTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(savedTimer));

  const resolved = () => isCommentResolved(props.comment);
  const field = (suffix: string) => `pr-comment-${props.comment.item_id}-${suffix}`;

  async function saveDraft() {
    setSaving(true);
    try {
      await daemon.apiFor(props.hostId).savePrDraft({
        pr: props.prId,
        item: props.comment.item_id,
        summary: summary().trim() || null,
        change: change().trim() || null,
        reply: reply().trim() || null,
        by: "user",
      });
      setSaved(true);
      clearTimeout(savedTimer);
      savedTimer = setTimeout(() => setSaved(false), 1800);
      props.onUpdated();
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function toggleResolved() {
    setResolving(true);
    try {
      await daemon.apiFor(props.hostId).resolvePrComment(props.prId, { item: props.comment.item_id, resolved: !resolved() });
      props.onUpdated();
    } catch (err) {
      toasts.error(errorMessage(err));
    } finally {
      setResolving(false);
    }
  }

  return (
    <div
      data-pr-comment={props.comment.item_id}
      data-resolved={resolved() ? "true" : "false"}
      class={[
        "space-y-2.5 rounded-xl border p-3 text-xs",
        resolved() ? "border-border/60 bg-card/40 opacity-75" : "border-border bg-card",
      ].join(" ")}
    >
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div class="flex min-w-0 flex-wrap items-center gap-1.5">
          <span class="font-semibold text-foreground">@{props.comment.author ?? "reviewer"}</span>
          <Badge variant="secondary">{props.comment.kind}</Badge>
          <Badge variant={resolved() ? "success" : "warning"}>{resolved() ? "resolved" : "open"}</Badge>
          <Show when={props.comment.path}>
            {(p) => (
              <span class="truncate font-mono text-[11px] text-action">
                {p()}
                <Show when={props.comment.line != null}>:{props.comment.line}</Show>
              </span>
            )}
          </Show>
        </div>
        <div class="flex items-center gap-2">
          <span class="text-[10px] text-muted-foreground">{formatRelativeTime(props.comment.first_seen_at)}</span>
          <Show when={props.comment.url}>
            {(u) => (
              <ExternalLink href={u()} class="text-[11px] text-action hover:underline">
                GitHub <PhosphorIcon name="arrow-square-out" class="ml-1 inline h-3 w-3" />
              </ExternalLink>
            )}
          </Show>
        </div>
      </div>

      <div class="rounded-md border border-border/70 bg-background/70 px-3 py-2 break-words whitespace-pre-wrap text-foreground/90">
        {props.comment.body}
      </div>

      <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div>
          <label for={field("summary")} class="mb-1 block text-[11px] font-medium text-muted-foreground">
            Draft summary
          </label>
          <input
            id={field("summary")}
            data-draft-field="summary"
            type="text"
            value={summary()}
            onInput={(e) => setSummary(e.currentTarget.value)}
            placeholder="What the reviewer asked…"
            class={INPUT_CLS}
          />
        </div>
        <div>
          <label for={field("change")} class="mb-1 block text-[11px] font-medium text-muted-foreground">
            Change made
          </label>
          <input
            id={field("change")}
            data-draft-field="change"
            type="text"
            value={change()}
            onInput={(e) => setChange(e.currentTarget.value)}
            placeholder="Commit / fix, or why no change…"
            class={INPUT_CLS}
          />
        </div>
        <div class="sm:col-span-2">
          <label for={field("reply")} class="mb-1 block text-[11px] font-medium text-muted-foreground">
            Draft reply
          </label>
          <textarea
            id={field("reply")}
            data-draft-field="reply"
            rows={3}
            value={reply()}
            onInput={(e) => setReply(e.currentTarget.value)}
            placeholder="Reply to post on GitHub…"
            class={TEXTAREA_CLS}
          />
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="font-mono text-[10px] text-muted-foreground">
          <Show when={props.comment.draft_at} fallback="no draft yet">
            draft saved {formatRelativeTime(props.comment.draft_at)}
            <Show when={props.comment.draft_by}> by {props.comment.draft_by}</Show>
          </Show>
        </span>
        <div class="flex flex-wrap items-center gap-1.5">
          <UiButton size="sm" variant={resolved() ? "outline" : "secondary"} disabled={resolving()} onClick={toggleResolved}>
            {resolved() ? "Reopen" : "Mark resolved"}
          </UiButton>
          <Show when={reply().trim()}>
            {(text) => (
              <CopyButton
                text={text()}
                label="Copy reply"
                copiedLabel="Copied"
                variant="outline"
                onError={() => toasts.error("Clipboard copy failed")}
              />
            )}
          </Show>
          <UiButton size="sm" disabled={saving()} onClick={saveDraft}>
            {saving() ? (
              <>
                <LeashLoader class="h-4 w-4" />
                Saving…
              </>
            ) : saved() ? (
              <>
                <PhosphorIcon name="check" class="h-3.5 w-3.5" /> Saved
              </>
            ) : (
              "Save draft"
            )}
          </UiButton>
        </div>
      </div>
    </div>
  );
}
