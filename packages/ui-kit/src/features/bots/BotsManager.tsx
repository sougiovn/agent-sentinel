import { AgentIcon } from "../../components/AgentIcon";
import { HostPicker } from "../../components/HostSection";
import { LeashLoader } from "../../components/LeashLoader";
import { ModelEffortPicker } from "../../components/ModelEffortPicker";
import { For, Show, createSignal } from "solid-js";
import type { JSX } from "@solidjs/web";
import { selectionHostId, useNavigation } from "../../app/navigation";
import { useToasts } from "../../app/toasts";
import { Overlay } from "../../components/Overlay";
import { PhosphorIcon } from "../../components/PhosphorIcon";
import { Badge, INPUT_CLS, TEXTAREA_CLS, UiButton } from "../../components/primitives";
import { useDaemon } from "../../daemon/context";
import type { AgentKind, BotProfile } from "../../daemon/generated/protocol";
import { LOCAL_HOST_ID, normalizeHostId } from "../../daemon/hosts";
import { AGENT_ORDER, agentShortName } from "../../lib/format";
import { botColorStyle } from "../../lib/mentions";
import { BotsManagerContext, createBotsManagerController, type BotsManagerController } from "./controller";

const AVATARS = ["🤖", "🏗️", "🦀", "🎨", "🔍", "⚡", "🛡️", "🧪", "📝", "🧠", "🚀", "🔧"];
const COLORS = ["emerald", "sky", "amber", "violet", "rose", "cyan"];
const AGENTS: AgentKind[] = [...AGENT_ORDER];

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A handle the daemon accepts: lowercase letters, digits, `-` and `_`, up to 24 characters. */
export function botSlug(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
}

interface BotDraft {
  name: string;
  slug: string;
  role: string;
  agent: AgentKind;
  model: string;
  effort: string;
  mode: string;
  avatar: string;
  color: string;
  canEdit: boolean;
  instructions: string;
}

function draftOf(bot: BotProfile | null): BotDraft {
  return {
    name: bot?.name ?? "",
    slug: bot?.slug ?? "",
    role: bot?.role ?? "",
    agent: bot?.agent ?? "claude",
    model: bot?.model ?? "",
    effort: bot?.effort ?? "",
    mode: bot?.mode ?? "",
    avatar: bot?.avatar ?? "🤖",
    color: bot?.color ?? "emerald",
    canEdit: bot?.can_edit ?? true,
    instructions: bot?.instructions_md ?? "",
  };
}

const choiceCls = (active: boolean) =>
  [
    "cursor-pointer touch-manipulation rounded-xl border text-xs font-semibold transition-colors",
    active ? "border-primary bg-accent text-foreground" : "border-border bg-background text-muted-foreground hover:bg-muted",
  ].join(" ");

function Field(props: { label: string; children: JSX.Element; class?: string }) {
  return (
    <label class={["block", props.class ?? ""].join(" ")}>
      <span class="mb-1 block text-xs font-medium text-muted-foreground">{props.label}</span>
      {props.children}
    </label>
  );
}

function BotCard(props: { bot: BotProfile; busy: boolean; onEdit: () => void; onDelete: () => Promise<void> }) {
  const [confirming, setConfirming] = createSignal(false);
  const style = () => botColorStyle(props.bot.color);
  return (
    <div data-bot-id={props.bot.id} class="space-y-2 rounded-xl border border-border/80 bg-background p-3">
      <div class="flex items-start justify-between gap-2">
        <div class="flex min-w-0 items-center gap-2.5">
          <span class={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border text-base ${style().badge}`}>
            {props.bot.avatar}
          </span>
          <div class="min-w-0">
            <div class="flex min-w-0 items-center gap-1.5">
              <span class="truncate text-sm font-semibold text-foreground">{props.bot.name}</span>
              <span class={`shrink-0 font-mono text-xs font-semibold ${style().text}`}>@{props.bot.slug}</span>
            </div>
            <Show when={props.bot.role}>
              <div class="truncate text-xs text-muted-foreground">{props.bot.role}</div>
            </Show>
          </div>
        </div>
        <div class="flex shrink-0 items-center gap-1">
          <Show
            when={confirming()}
            fallback={
              <>
                <UiButton variant="secondary" size="sm" disabled={props.busy} onClick={() => props.onEdit()}>
                  Edit
                </UiButton>
                <UiButton variant="ghost" size="sm" disabled={props.busy} title="Delete bot" onClick={() => setConfirming(true)}>
                  Delete
                </UiButton>
              </>
            }
          >
            <UiButton variant="ghost" size="sm" disabled={props.busy} onClick={() => setConfirming(false)}>
              Keep
            </UiButton>
            <UiButton
              variant="destructive"
              size="sm"
              disabled={props.busy}
              onClick={async () => {
                await props.onDelete();
                setConfirming(false);
              }}
            >
              Confirm delete
            </UiButton>
          </Show>
        </div>
      </div>
      <div class="flex flex-wrap items-center gap-1.5">
        <Badge variant="default" class="font-mono">
          {agentShortName(props.bot.agent)}
        </Badge>
        <Show when={props.bot.mode}>{(m) => <Badge variant="secondary">{m()}</Badge>}</Show>
        <Show when={props.bot.model}>{(m) => <Badge variant="secondary" class="font-mono">{m()}</Badge>}</Show>
        <Show when={props.bot.instructions_md.trim().length > 0}>
          <Badge variant="info">AGENT.md ({props.bot.instructions_md.trim().length} chars)</Badge>
        </Show>
        <Show when={props.bot.instructions_path}>
          {(path) => (
            <Badge variant="secondary" class="font-mono" title={path()}>
              synced file
            </Badge>
          )}
        </Show>
      </div>
    </div>
  );
}

/**
 * Bot personas: list, create, edit, delete, and import `~/.config/leash/bots/*.md` (plus the
 * open session's or room's folder). A dialog on wide screens, a sheet on narrow ones.
 */
export function BotsManagerOverlay(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  cwd?: string;
  hostId?: string;
  onHostChange?: (hostId: string) => void;
}) {
  const daemon = useDaemon();
  const toasts = useToasts();
  const nav = useNavigation();
  const [localHostId, setLocalHostId] = createSignal<string>(LOCAL_HOST_ID);
  const hostId = () => normalizeHostId(props.hostId ?? localHostId());
  const setHostId = (next: string) => {
    const hid = normalizeHostId(next);
    setLocalHostId(hid);
    props.onHostChange?.(hid);
    setEditing(null);
    setSyncNotice(null);
  };
  const s = () => daemon.stateFor(hostId());
  const [editing, setEditing] = createSignal<BotProfile | "new" | null>(null);
  const [draft, setDraft] = createSignal<BotDraft>(draftOf(null));
  const [busy, setBusy] = createSignal(false);
  const [syncNotice, setSyncNotice] = createSignal<string | null>(null);

  const agents = () => {
    const available = (s().status?.available_agents ?? []).map((a) => a.agent);
    return available.length > 0 ? available : AGENTS;
  };
  const cwdHint = () => {
    if (props.cwd) return props.cwd;
    const sel = nav.selection();
    if (!sel || selectionHostId(sel) !== hostId()) return undefined;
    if (sel.kind === "room") return s().rooms.find((r) => r.id === sel.id)?.cwd;
    if (sel.kind === "session") return s().sessions.find((x) => x.id === sel.id)?.cwd;
    return undefined;
  };
  const patch = (fields: Partial<BotDraft>) => setDraft((d) => ({ ...d, ...fields }));

  function edit(bot: BotProfile | "new") {
    setDraft(draftOf(bot === "new" ? null : bot));
    setSyncNotice(null);
    setEditing(bot);
  }

  async function save() {
    const d = draft();
    const slug = botSlug(d.slug || d.name);
    if (!slug) {
      toasts.error("A bot needs a handle (@slug)");
      return;
    }
    const fields = {
      slug,
      name: d.name.trim() || slug,
      avatar: d.avatar,
      color: d.color,
      agent: d.agent,
      model: d.model.trim() || null,
      effort: d.effort.trim() || null,
      mode: d.mode.trim() || null,
      role: d.role.trim(),
      can_edit: d.canEdit,
      instructions_md: d.instructions,
    };
    const hid = hostId();
    setBusy(true);
    try {
      const target = editing();
      if (target === "new") await daemon.apiFor(hid).createBot(fields);
      else if (target) await daemon.apiFor(hid).updateBot(target.id, fields);
      await daemon.refreshBots(hid);
      setEditing(null);
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove(bot: BotProfile) {
    const hid = hostId();
    setBusy(true);
    try {
      await daemon.apiFor(hid).deleteBot(bot.id);
      await daemon.refreshBots(hid);
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function syncFiles() {
    const hid = hostId();
    setBusy(true);
    setSyncNotice(null);
    try {
      const res = await daemon.apiFor(hid).syncBotFiles({ cwd: cwdHint() ?? null, overwrite_existing: false });
      await daemon.refreshBots(hid);
      setSyncNotice(`Imported ${res.imported}, updated ${res.updated}, skipped ${res.skipped}`);
    } catch (err) {
      toasts.error(message(err));
    } finally {
      setBusy(false);
    }
  }

  const title = () => (editing() === "new" ? "New bot" : editing() ? "Edit bot" : "Bots & personas");

  return (
    <Overlay
      open={props.open}
      onOpenChange={(open) => {
        if (!open) setEditing(null);
        props.onOpenChange(open);
      }}
      title={title()}
      description="Reusable ACP bots with their own agent, role and AGENT.md instructions."
      size="lg"
      tall
      footer={
        <Show when={editing() !== null}>
          <div class="flex w-full gap-2 lg:w-auto">
            <UiButton variant="secondary" size="lg" class="flex-1 lg:flex-none" disabled={busy()} onClick={() => setEditing(null)}>
              Cancel
            </UiButton>
            <UiButton size="lg" class="flex-1 lg:flex-none" disabled={busy()} onClick={() => void save()}>
              {busy() ? (
                <>
                  <LeashLoader class="h-5 w-5" />
                  Saving…
                </>
              ) : (
                "Save bot"
              )}
            </UiButton>
          </div>
        </Show>
      }
    >
      <div data-bots-manager="" class="space-y-4 pb-3">
        <Show
          when={editing() !== null}
          fallback={
            <>
              <HostPicker value={hostId()} onChange={setHostId} />
              <div class="flex items-center gap-2">
                <UiButton size="md" class="flex-1" disabled={busy()} onClick={() => edit("new")}>
                  <PhosphorIcon name="plus" class="h-3.5 w-3.5" /> New bot
                </UiButton>
                <UiButton
                  variant="secondary"
                  size="md"
                  disabled={busy()}
                  onClick={() => void syncFiles()}
                  title="Import Markdown bot specs from ~/.config/leash/bots/*.md and the open folder"
                >
                  Import .md
                </UiButton>
              </div>
              <Show when={syncNotice()}>
                {(msg) => (
                  <div data-bots-sync-notice="" class="rounded-lg border border-status-running/35 bg-status-running/10 px-3 py-2 text-xs text-status-running">
                    {msg()}
                  </div>
                )}
              </Show>
              <Show
                when={s().bots.length > 0}
                fallback={
                  <div class="space-y-2 rounded-xl border border-border bg-background p-5 text-center">
                    <div class="text-sm font-semibold text-foreground">No bots yet</div>
                    <div class="text-xs text-muted-foreground">
                      Create bots like <span class="font-mono text-sky-700 dark:text-sky-300">@architect</span>,{" "}
                      <span class="font-mono text-amber-700 dark:text-amber-300">@rust</span> or <span class="font-mono text-violet-700 dark:text-violet-300">@reviewer</span>,
                      each with its own agent, role and goals.
                    </div>
                  </div>
                }
              >
                <div class="grid gap-2 lg:grid-cols-2">
                  <For each={s().bots} keyed={(b) => b.id}>
                    {(bot) => <BotCard bot={bot()} busy={busy()} onEdit={() => edit(bot())} onDelete={() => remove(bot())} />}
                  </For>
                </div>
              </Show>
            </>
          }
        >
          <div data-bot-editor="" class="space-y-3.5">
            <div class="grid grid-cols-2 gap-2.5">
              <Field label="Display name">
                <input
                  type="text"
                  name="bot-name"
                  value={draft().name}
                  onInput={(e) => {
                    const name = e.currentTarget.value;
                    // A new bot's handle follows its name until the handle is edited.
                    if (editing() === "new" && draft().slug === botSlug(draft().name)) patch({ name, slug: botSlug(name) });
                    else patch({ name });
                  }}
                  placeholder="Architect"
                  class={INPUT_CLS}
                />
              </Field>
              <Field label="Handle (@tag)">
                <input
                  type="text"
                  name="bot-slug"
                  value={draft().slug}
                  onInput={(e) => patch({ slug: e.currentTarget.value })}
                  placeholder="architect"
                  autocapitalize="off"
                  autocorrect="off"
                  spellcheck={false}
                  class={`${INPUT_CLS} font-mono`}
                />
              </Field>
            </div>
            <Field label="Short role (shown to the other bots in the roster)">
              <input
                type="text"
                name="bot-role"
                value={draft().role}
                onInput={(e) => patch({ role: e.currentTarget.value })}
                placeholder="e.g. Designs APIs, reviews architecture trade-offs"
                class={INPUT_CLS}
              />
            </Field>
            <div>
              <span class="mb-1.5 block text-xs font-medium text-muted-foreground">Agent</span>
              <div class="grid grid-cols-4 gap-1.5">
                <For each={agents()}>
                  {(a) => (
                    <button
                      type="button"
                      data-bot-agent={a}
                      aria-pressed={draft().agent === a ? "true" : "false"}
                      onClick={() => draft().agent !== a && patch({ agent: a, model: "", effort: "", mode: "" })}
                      class={["flex min-w-0 items-center justify-center gap-1.5 py-2 font-mono", choiceCls(draft().agent === a)].join(" ")}
                    >
                      <AgentIcon agent={a} />
                      <span class="truncate">{a}</span>
                    </button>
                  )}
                </For>
              </div>
            </div>
            <div class="grid grid-cols-2 gap-2.5">
              <ModelEffortPicker
                id="bot"
                hostId={hostId()}
                bare
                agent={draft().agent}
                model={draft().model}
                effort={draft().effort}
                onModel={(model) => patch({ model })}
                onEffort={(effort) => patch({ effort })}
                mode={draft().mode}
                onMode={(mode) => patch({ mode })}
              />
            </div>
            <label class="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-border bg-background px-3 py-2">
              <div class="text-xs">
                <div class="font-medium text-foreground">Can edit files</div>
                <div class="text-[11px] text-muted-foreground">Stored with the bot; rooms don't enforce it yet</div>
              </div>
              <input
                type="checkbox"
                checked={draft().canEdit}
                onChange={(e) => patch({ canEdit: e.currentTarget.checked })}
                class="h-5 w-5 shrink-0 accent-action"
              />
            </label>
            <div>
              <span class="mb-1.5 block text-xs font-medium text-muted-foreground">Avatar & accent color</span>
              <div class="mb-2 flex flex-wrap gap-1.5">
                <For each={AVATARS}>
                  {(emoji) => (
                    <button
                      type="button"
                      aria-pressed={draft().avatar === emoji ? "true" : "false"}
                      onClick={() => patch({ avatar: emoji })}
                      class={[
                        "flex h-9 w-9 cursor-pointer touch-manipulation items-center justify-center rounded-lg border text-base",
                        draft().avatar === emoji ? "border-primary bg-accent" : "border-border bg-background",
                      ].join(" ")}
                    >
                      {emoji}
                    </button>
                  )}
                </For>
              </div>
              <div class="flex flex-wrap gap-1.5">
                <For each={COLORS}>
                  {(c) => (
                    <button
                      type="button"
                      aria-pressed={draft().color === c ? "true" : "false"}
                      onClick={() => patch({ color: c })}
                      class={[
                        "cursor-pointer touch-manipulation rounded-full border px-2.5 py-1 text-[11px] font-semibold capitalize",
                        botColorStyle(c).badge,
                        draft().color === c ? "ring-2 ring-primary/80" : "opacity-70",
                      ].join(" ")}
                    >
                      {c}
                    </button>
                  )}
                </For>
              </div>
            </div>
            <Field label="Persona & goals (AGENT.md instructions)">
              <textarea
                rows={6}
                name="bot-instructions"
                value={draft().instructions}
                onInput={(e) => patch({ instructions: e.currentTarget.value })}
                placeholder="Describe this bot's personality, expertise, goals and rules…"
                class={`${TEXTAREA_CLS} font-mono`}
              />
            </Field>
            <Show when={editing() !== "new" ? (editing() as BotProfile | null)?.instructions_path : null}>
              {(path) => (
                <p class="break-all text-[11px] text-muted-foreground">
                  Synced from <span class="font-mono">{path()}</span>; importing again with overwrite replaces these edits.
                </p>
              )}
            </Show>
          </div>
        </Show>
      </div>
    </Overlay>
  );
}

/** Provides `useOpenBotsManager()` and renders the manager once for the app. */
export function BotsManagerProvider(props: { controller?: BotsManagerController; children?: JSX.Element }) {
  const controller = props.controller ?? createBotsManagerController();
  return (
    <BotsManagerContext value={controller}>
      {props.children}
      <BotsManagerOverlay
        open={controller.isOpen()}
        onOpenChange={controller.setOpen}
        hostId={controller.hostId()}
        onHostChange={controller.setHostId}
      />
    </BotsManagerContext>
  );
}
