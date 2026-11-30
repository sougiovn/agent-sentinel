import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import {
  Dialog,
  DialogBackdrop,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/solid";
import type { SessionSummary, TerminalSummary } from "@sentinel/ui-kit/daemon";
import type { ActiveView } from "../ui-types";
import { Badge } from "./ui/primitives";

interface PaletteItem {
  id: string;
  group: "Actions" | "Views" | "Sessions" | "Terminals";
  title: string;
  subtitle?: string;
  badge?: string;
  badgeVariant?: "default" | "secondary" | "success" | "warning" | "destructive" | "info";
  keywords: string;
  run: () => void;
}

export function CommandPalette(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessions: SessionSummary[];
  terminals: TerminalSummary[];
  showTerminalDrawer: boolean;
  pendingApprovalsCount: number;
  onNavigate: (view: ActiveView) => void;
  onSelectSession: (id: string) => void;
  onSelectTerminal: (id: string) => void;
  onNewAcpSession: () => void;
  onNewShell: () => void;
  onRefreshAllPrs: () => void;
  onToggleTerminalDrawer: () => void;
  onOpenApprovalsInbox: () => void;
  onOpenRemotes: () => void;
  activeHostName: string;
}) {
  const [query, setQuery] = createSignal("");
  const [activeIndex, setActiveIndex] = createSignal(0);
  let inputEl: HTMLInputElement | undefined;

  createEffect(
    () => props.open,
    (isOpen) => {
      if (isOpen) {
        setQuery("");
        setActiveIndex(0);
        queueMicrotask(() => inputEl?.focus());
      }
    },
  );

  const allItems = createMemo<PaletteItem[]>(() => {
    const items: PaletteItem[] = [
      // Quick Actions
      {
        id: "action:new-session",
        group: "Actions",
        title: "New ACP Session",
        subtitle: "Start a structured ACP coding agent session",
        badge: "Action",
        keywords: "new acp session agent start create",
        run: () => props.onNewAcpSession(),
      },
      {
        id: "action:new-shell",
        group: "Actions",
        title: "New libghostty Shell",
        subtitle: "Open an embedded PTY shell in the terminal drawer",
        badge: "Action",
        keywords: "new shell terminal ghostty libghostty pty",
        run: () => props.onNewShell(),
      },
      {
        id: "action:refresh-prs",
        group: "Actions",
        title: "Refresh All PRs",
        subtitle: "Trigger an immediate daemon poll across watched PRs and tickets",
        badge: "Action",
        keywords: "refresh poll pull requests prs sync check",
        run: () => props.onRefreshAllPrs(),
      },
      {
        id: "action:toggle-terminal",
        group: "Actions",
        title: props.showTerminalDrawer ? "Hide Terminal Drawer" : "Show Terminal Drawer",
        subtitle: "Toggle the bottom libghostty-vt terminal panel",
        badge: `${props.terminals.length} open`,
        keywords: "toggle terminal drawer ghostty hide show",
        run: () => props.onToggleTerminalDrawer(),
      },
      {
        id: "action:approvals-inbox",
        group: "Actions",
        title: "Open Approvals Inbox",
        subtitle: "Review pending tool permission requests across all sessions",
        badge: props.pendingApprovalsCount > 0 ? `${props.pendingApprovalsCount} pending` : "0",
        badgeVariant: props.pendingApprovalsCount > 0 ? "warning" : "secondary",
        keywords: "approvals inbox permissions pending allow deny",
        run: () => props.onOpenApprovalsInbox(),
      },
      {
        id: "action:switch-host",
        group: "Actions",
        title: "Switch Host / Manage Remote Hosts",
        subtitle: `Currently connected to ${props.activeHostName}`,
        badge: props.activeHostName,
        badgeVariant: props.activeHostName === "Local" ? "secondary" : "warning",
        keywords: "remote host ssh tailscale vps switch connect",
        run: () => props.onOpenRemotes(),
      },
      // Views
      {
        id: "view:sessions",
        group: "Views",
        title: "Go to Sessions",
        subtitle: "Active agent timelines & inline approvals",
        keywords: "view sessions chat acp timeline",
        run: () => props.onNavigate("sessions"),
      },
      {
        id: "view:approvals",
        group: "Views",
        title: "Go to Approvals",
        subtitle: "Pending tool permission requests across all sessions",
        keywords: "view approvals permissions pending allow deny",
        run: () => props.onNavigate("approvals"),
      },
      {
        id: "view:prs",
        group: "Views",
        title: "Go to PRs",
        subtitle: "Watched pull requests, CI checks & human comment drafts",
        keywords: "view prs pull requests github review",
        run: () => props.onNavigate("prs"),
      },
      {
        id: "view:tickets",
        group: "Views",
        title: "Go to Tickets",
        subtitle: "Jira issue polling & linked agent sessions",
        keywords: "view tickets jira issues",
        run: () => props.onNavigate("tickets"),
      },
      {
        id: "view:routines",
        group: "Views",
        title: "Go to Routines",
        subtitle: "Scheduled agent jobs & manual runs",
        keywords: "view routines cron schedule jobs",
        run: () => props.onNavigate("routines"),
      },
      {
        id: "view:repos",
        group: "Views",
        title: "Go to Repos",
        subtitle: "Local git repositories & worktrees",
        keywords: "view repos repositories git worktrees",
        run: () => props.onNavigate("repos"),
      },
      {
        id: "view:agents",
        group: "Views",
        title: "Go to Agents & Mux",
        subtitle: "Agent CLI/ACP diagnostics, adapter install & multiplexer attach",
        keywords: "view agents mux multiplexers rex herdr hc tmux diagnostics adapters",
        run: () => props.onNavigate("agents"),
      },
      {
        id: "view:settings",
        group: "Views",
        title: "Go to Settings",
        subtitle: "Daemon configuration, evaluator & notification rules",
        keywords: "view settings config preferences",
        run: () => props.onNavigate("settings"),
      },
    ];

    for (const s of props.sessions) {
      items.push({
        id: `session:${s.id}`,
        group: "Sessions",
        title: s.title,
        subtitle: `${s.agent} · ${s.cwd}${s.worktree_branch ? ` · ⎇ ${s.worktree_branch}` : ""}`,
        badge: s.pending_approvals > 0 ? `${s.pending_approvals} approval` : s.status,
        badgeVariant: s.pending_approvals > 0 ? "warning" : "secondary",
        keywords: `${s.title} ${s.agent} ${s.cwd} ${s.status} ${s.worktree_branch ?? ""} ${s.id}`,
        run: () => props.onSelectSession(s.id),
      });
    }

    for (const t of props.terminals) {
      items.push({
        id: `terminal:${t.id}`,
        group: "Terminals",
        title: t.title,
        subtitle: t.cwd,
        badge: t.running ? "running" : "exited",
        badgeVariant: t.running ? "success" : "secondary",
        keywords: `${t.title} ${t.cwd} ${t.id} terminal shell`,
        run: () => props.onSelectTerminal(t.id),
      });
    }

    return items;
  });

  const filteredItems = createMemo(() => {
    const q = query().trim().toLowerCase();
    if (!q) return allItems();
    const terms = q.split(/\s+/).filter(Boolean);
    return allItems().filter((item) => {
      const hay = `${item.group} ${item.title} ${item.subtitle ?? ""} ${item.keywords}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  });

  createEffect(
    () => filteredItems().length,
    (len) => {
      if (activeIndex() >= len) {
        setActiveIndex(Math.max(0, len - 1));
      }
    },
  );

  function executeItem(item: PaletteItem) {
    props.onOpenChange(false);
    item.run();
  }

  function handleKeyDown(e: KeyboardEvent) {
    const items = filteredItems();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (items.length > 0) setActiveIndex((i) => (i + 1) % items.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (items.length > 0) setActiveIndex((i) => (i - 1 + items.length) % items.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = items[activeIndex()];
      if (target) executeItem(target);
    }
  }

  return (
    <Dialog open={props.open} onOpenChange={(o) => props.onOpenChange(o)}>
      <DialogBackdrop class="fixed inset-0 z-50 bg-black/70 backdrop-blur-xs" />
      <DialogContent class="fixed left-1/2 top-[16%] z-50 flex w-full max-w-xl -translate-x-1/2 flex-col overflow-hidden rounded-lg border border-border bg-card shadow-2xl">
        <DialogTitle class="sr-only">Command Palette</DialogTitle>
        <DialogDescription class="sr-only">
          Search views, sessions, terminals, and quick actions
        </DialogDescription>

        <div class="flex items-center gap-2 border-b border-border px-3 py-2.5">
          <span class="font-mono text-xs text-muted-foreground">⌘K</span>
          <input
            ref={inputEl}
            type="text"
            value={query()}
            onInput={(e) => {
              setQuery(e.currentTarget.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleKeyDown}
            placeholder="Search views, sessions, terminals, or actions…"
            class="w-full bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          <kbd class="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
            ESC
          </kbd>
        </div>

        <div class="max-h-96 overflow-y-auto p-1.5">
          <Show
            when={filteredItems().length > 0}
            fallback={
              <div class="px-3 py-8 text-center text-xs text-muted-foreground">
                No commands match "{query()}".
              </div>
            }
          >
            <For each={filteredItems()}>
              {(item, idx) => {
                const showGroupHeader = () => {
                  const i = idx();
                  if (i === 0) return true;
                  const prev = filteredItems()[i - 1];
                  return prev?.group !== item.group;
                };
                return (
                  <>
                    <Show when={showGroupHeader()}>
                      <div class="px-2.5 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                        {item.group}
                      </div>
                    </Show>
                    <button
                      type="button"
                      onMouseEnter={() => setActiveIndex(idx())}
                      onClick={() => executeItem(item)}
                      class={[
                        "flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors cursor-pointer",
                        activeIndex() === idx()
                          ? "bg-accent text-foreground"
                          : "text-muted-foreground hover:bg-muted/70 hover:text-foreground",
                      ]}
                    >
                      <div class="min-w-0 flex-1">
                        <div class="truncate font-medium text-foreground">{item.title}</div>
                        <Show when={item.subtitle}>
                          {(sub) => (
                            <div class="truncate font-mono text-[10px] text-muted-foreground">
                              {sub()}
                            </div>
                          )}
                        </Show>
                      </div>
                      <Show when={item.badge}>
                        {(b) => <Badge variant={item.badgeVariant ?? "secondary"}>{b()}</Badge>}
                      </Show>
                    </button>
                  </>
                );
              }}
            </For>
          </Show>
        </div>

        <div class="flex items-center justify-between border-t border-border bg-muted/30 px-3 py-1.5 text-[10px] text-muted-foreground">
          <span>↑↓ navigate · ↵ select</span>
          <span>{filteredItems().length} results</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
