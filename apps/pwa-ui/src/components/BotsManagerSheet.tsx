import { For, Show, createSignal } from "solid-js";
import { api } from "../lib/api";
import { agentShortName, permissionModeLabel } from "../lib/format";
import { botColorStyle } from "../lib/mentions";
import type { AgentKind, BotProfile, PermissionMode } from "../lib/types";
import { Badge, BottomSheet, INPUT_CLS, TEXTAREA_CLS, UiButton } from "./ui/primitives";

const AVATAR_CHOICES = ["🤖", "🏗️", "🦀", "🎨", "🔍", "⚡", "🛡️", "🧪", "📝", "🧠", "🚀", "🔧"];
const COLOR_CHOICES = ["emerald", "sky", "amber", "violet", "rose", "cyan"];
const AGENT_CHOICES: AgentKind[] = ["agy", "opencode", "codex", "claude"];
const PERMISSION_CHOICES: PermissionMode[] = ["ask", "auto_edit", "auto_all"];

function BotListCard(props: {
  bot: BotProfile;
  onEdit: (bot: BotProfile) => void;
  onDelete: (bot: BotProfile) => void;
  busy: boolean;
}) {
  const style = () => botColorStyle(props.bot.color);
  return (
    <div class="rounded-xl border border-border/80 bg-background p-3 space-y-2">
      <div class="flex items-start justify-between gap-2">
        <div class="flex items-center gap-2.5 min-w-0">
          <span
            class={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border text-base ${style().badge}`}
          >
            {props.bot.avatar}
          </span>
          <div class="min-w-0">
            <div class="flex items-center gap-1.5 min-w-0">
              <span class="truncate text-sm font-semibold text-foreground">{props.bot.name}</span>
              <span class={`font-mono text-xs font-semibold shrink-0 ${style().text}`}>
                @{props.bot.slug}
              </span>
            </div>
            <Show when={props.bot.role}>
              <div class="truncate text-xs text-muted-foreground">{props.bot.role}</div>
            </Show>
          </div>
        </div>
        <div class="flex items-center gap-1 shrink-0">
          <UiButton
            variant="secondary"
            size="sm"
            disabled={props.busy}
            onClick={() => props.onEdit(props.bot)}
          >
            Edit
          </UiButton>
          <button
            type="button"
            disabled={props.busy}
            onClick={() => props.onDelete(props.bot)}
            class="flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-secondary text-xs text-muted-foreground active:bg-red-950/70 active:text-red-300 disabled:opacity-45 cursor-pointer touch-manipulation"
            aria-label={`Delete bot ${props.bot.name}`}
            title="Delete bot"
          >
            ✕
          </button>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-1.5">
        <Badge variant="default" class="font-mono">
          {agentShortName(props.bot.agent)}
        </Badge>
        <Badge variant="secondary">{permissionModeLabel(props.bot.permission_mode)}</Badge>
        <Show when={props.bot.instructions_md.trim().length > 0}>
          <Badge variant="info">AGENT.md ({props.bot.instructions_md.trim().length} chars)</Badge>
        </Show>
        <Show when={props.bot.instructions_path}>
          <Badge variant="secondary" class="font-mono">
            synced file
          </Badge>
        </Show>
      </div>
    </div>
  );
}

export function BotsManagerSheet(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bots: BotProfile[];
  onBotsChanged: () => Promise<void> | void;
  onError: (msg: string) => void;
  cwdHint?: string;
}) {
  const [editingId, setEditingId] = createSignal<string | "new" | null>(null);
  const [slug, setSlug] = createSignal("");
  const [name, setName] = createSignal("");
  const [avatar, setAvatar] = createSignal("🤖");
  const [color, setColor] = createSignal("emerald");
  const [agent, setAgent] = createSignal<AgentKind>("agy");
  const [permissionMode, setPermissionMode] = createSignal<PermissionMode>("ask");
  const [role, setRole] = createSignal("");
  const [instructionsMd, setInstructionsMd] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [syncMsg, setSyncMsg] = createSignal<string | null>(null);

  function startCreate() {
    setEditingId("new");
    setSlug("");
    setName("");
    setAvatar("🤖");
    setColor("emerald");
    setAgent("agy");
    setPermissionMode("ask");
    setRole("");
    setInstructionsMd("");
    setSyncMsg(null);
  }

  function startEdit(bot: BotProfile) {
    setEditingId(bot.id);
    setSlug(bot.slug);
    setName(bot.name);
    setAvatar(bot.avatar);
    setColor(bot.color);
    setAgent(bot.agent);
    setPermissionMode(bot.permission_mode);
    setRole(bot.role);
    setInstructionsMd(bot.instructions_md);
    setSyncMsg(null);
  }

  async function handleSave() {
    const cleanName = name().trim();
    const cleanSlug = slug().trim() || cleanName;
    if (!cleanSlug) {
      props.onError("Bot handle (@slug) is required");
      return;
    }
    setBusy(true);
    try {
      const mode = editingId();
      if (mode === "new") {
        await api.createBot({
          slug: cleanSlug,
          name: cleanName || cleanSlug,
          avatar: avatar(),
          color: color(),
          agent: agent(),
          permission_mode: permissionMode(),
          role: role().trim(),
          instructions_md: instructionsMd(),
        });
      } else if (mode) {
        await api.updateBot(mode, {
          slug: cleanSlug,
          name: cleanName || cleanSlug,
          avatar: avatar(),
          color: color(),
          agent: agent(),
          permission_mode: permissionMode(),
          role: role().trim(),
          instructions_md: instructionsMd(),
        });
      }
      await props.onBotsChanged();
      setEditingId(null);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(bot: BotProfile) {
    setBusy(true);
    try {
      await api.deleteBot(bot.id);
      await props.onBotsChanged();
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncFiles() {
    setBusy(true);
    setSyncMsg(null);
    try {
      const res = await api.syncBotFiles({ cwd: props.cwdHint, overwrite_existing: false });
      await props.onBotsChanged();
      setSyncMsg(`Imported ${res.imported}, updated ${res.updated}, skipped ${res.skipped}`);
    } catch (err) {
      props.onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <BottomSheet
      open={props.open}
      onOpenChange={(open) => {
        if (!open) setEditingId(null);
        props.onOpenChange(open);
      }}
      title={editingId() === "new" ? "New Bot Persona" : editingId() ? "Edit Bot Persona" : "Bots & Personas"}
      description="Create reusable ACP bots with distinct roles and AGENT.md instructions."
      tall
    >
      <div class="space-y-4 pb-3" data-bots-manager-sheet="true">
        <Show
          when={editingId() !== null}
          fallback={
            <>
              <div class="flex items-center gap-2">
                <UiButton
                  size="md"
                  class="flex-1"
                  disabled={busy()}
                  onClick={startCreate}
                >
                  + New Bot
                </UiButton>
                <UiButton
                  variant="secondary"
                  size="md"
                  disabled={busy()}
                  onClick={() => void handleSyncFiles()}
                  title="Import Markdown specs from ~/.config/sentinel/bots/*.md"
                >
                  Import .md
                </UiButton>
              </div>

              <Show when={syncMsg()}>
                {(msg) => (
                  <div class="rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
                    {msg()}
                  </div>
                )}
              </Show>

              <Show
                when={props.bots.length > 0}
                fallback={
                  <div class="rounded-xl border border-border bg-background p-5 text-center space-y-2">
                    <div class="text-sm font-semibold text-foreground">No bots yet</div>
                    <div class="text-xs text-muted-foreground">
                      Create bots like <span class="font-mono text-sky-300">@architect</span>,{" "}
                      <span class="font-mono text-amber-300">@rust</span>, or{" "}
                      <span class="font-mono text-violet-300">@reviewer</span> — each with its own
                      ACP agent, personality, and goals.
                    </div>
                  </div>
                }
              >
                <div class="space-y-2">
                  <For each={props.bots} keyed={(b) => b.id}>
                    {(bot) => (
                      <BotListCard
                        bot={bot()}
                        busy={busy()}
                        onEdit={startEdit}
                        onDelete={(b) => void handleDelete(b)}
                      />
                    )}
                  </For>
                </div>
              </Show>
            </>
          }
        >
          {/* Bot Editor Form */}
          <div class="space-y-3.5" data-bot-editor-form="true">
            <div class="grid grid-cols-2 gap-2.5">
              <div>
                <label class="mb-1 block text-xs font-medium text-muted-foreground">
                  Display Name
                </label>
                <input
                  type="text"
                  value={name()}
                  onInput={(e) => {
                    const val = e.currentTarget.value;
                    setName(val);
                    if (editingId() === "new" && !slug()) {
                      setSlug(
                        val
                          .trim()
                          .toLowerCase()
                          .replace(/[^a-z0-9_-]+/g, "-")
                          .replace(/^-+|-+$/g, "")
                          .slice(0, 24),
                      );
                    }
                  }}
                  placeholder="Architect"
                  class={INPUT_CLS}
                />
              </div>
              <div>
                <label class="mb-1 block text-xs font-medium text-muted-foreground">
                  Handle (@tag)
                </label>
                <input
                  type="text"
                  value={slug()}
                  onInput={(e) => setSlug(e.currentTarget.value)}
                  placeholder="architect"
                  autocapitalize="off"
                  autocorrect="off"
                  spellcheck={false}
                  class={`${INPUT_CLS} font-mono`}
                />
              </div>
            </div>

            <div>
              <label class="mb-1 block text-xs font-medium text-muted-foreground">
                Short Role (shown to other bots in roster)
              </label>
              <input
                type="text"
                value={role()}
                onInput={(e) => setRole(e.currentTarget.value)}
                placeholder="e.g. Designs APIs, reviews architecture tradeoffs"
                class={INPUT_CLS}
              />
            </div>

            <div>
              <label class="mb-1.5 block text-xs font-medium text-muted-foreground">
                ACP Agent
              </label>
              <div class="grid grid-cols-4 gap-1.5">
                <For each={AGENT_CHOICES}>
                  {(a) => (
                    <button
                      type="button"
                      onClick={() => setAgent(a)}
                      class={[
                        "rounded-xl border py-2 font-mono text-xs font-semibold transition-colors cursor-pointer touch-manipulation",
                        agent() === a
                          ? "border-primary bg-accent text-foreground"
                          : "border-border bg-background text-muted-foreground",
                      ].join(" ")}
                    >
                      {a}
                    </button>
                  )}
                </For>
              </div>
            </div>

            <div>
              <label class="mb-1.5 block text-xs font-medium text-muted-foreground">
                Default Permission Mode
              </label>
              <div class="grid grid-cols-3 gap-1.5">
                <For each={PERMISSION_CHOICES}>
                  {(pm) => (
                    <button
                      type="button"
                      onClick={() => setPermissionMode(pm)}
                      class={[
                        "rounded-xl border py-2 text-xs font-semibold transition-colors cursor-pointer touch-manipulation",
                        permissionMode() === pm
                          ? "border-primary bg-accent text-foreground"
                          : "border-border bg-background text-muted-foreground",
                      ].join(" ")}
                    >
                      {permissionModeLabel(pm)}
                    </button>
                  )}
                </For>
              </div>
            </div>

            <div>
              <label class="mb-1.5 block text-xs font-medium text-muted-foreground">
                Avatar &amp; Accent Color
              </label>
              <div class="flex flex-wrap gap-1.5 mb-2">
                <For each={AVATAR_CHOICES}>
                  {(emo) => (
                    <button
                      type="button"
                      onClick={() => setAvatar(emo)}
                      class={[
                        "flex h-9 w-9 items-center justify-center rounded-lg border text-base cursor-pointer touch-manipulation",
                        avatar() === emo
                          ? "border-primary bg-accent"
                          : "border-border bg-background",
                      ].join(" ")}
                    >
                      {emo}
                    </button>
                  )}
                </For>
              </div>
              <div class="flex flex-wrap gap-1.5">
                <For each={COLOR_CHOICES}>
                  {(c) => (
                    <button
                      type="button"
                      onClick={() => setColor(c)}
                      class={[
                        "rounded-full border px-2.5 py-1 text-[11px] font-semibold capitalize cursor-pointer touch-manipulation",
                        botColorStyle(c).badge,
                        color() === c ? "ring-2 ring-primary/80" : "opacity-70",
                      ].join(" ")}
                    >
                      {c}
                    </button>
                  )}
                </For>
              </div>
            </div>

            <div>
              <label class="mb-1 block text-xs font-medium text-muted-foreground">
                Persona &amp; Goals (<code>AGENT.md</code> instructions)
              </label>
              <textarea
                rows={5}
                value={instructionsMd()}
                onInput={(e) => setInstructionsMd(e.currentTarget.value)}
                placeholder="Describe this bot's personality, domain expertise, goals, and rules…"
                class={`${TEXTAREA_CLS} font-mono text-[14px]`}
              />
            </div>

            <div class="flex gap-2 pt-1">
              <UiButton
                variant="secondary"
                size="lg"
                class="flex-1"
                disabled={busy()}
                onClick={() => setEditingId(null)}
              >
                Cancel
              </UiButton>
              <UiButton
                size="lg"
                class="flex-1"
                disabled={busy()}
                onClick={() => void handleSave()}
              >
                {busy() ? "Saving…" : "Save Bot"}
              </UiButton>
            </div>
          </div>
        </Show>
      </div>
    </BottomSheet>
  );
}
