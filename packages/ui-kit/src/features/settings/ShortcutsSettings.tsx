import { For, Show } from "solid-js";
import { isApplePlatform } from "../../lib/device";

export interface ShortcutChord {
  /** Keys pressed together (e.g. `["mod", "k"]`). */
  keys: string[];
}

export interface ShortcutItem {
  id: string;
  action: string;
  where: string;
  /** Alternative chords for the same action (e.g. `↑` / `↓`, `Enter` / `Tab`). */
  chords: ShortcutChord[];
}

export interface ShortcutGroup {
  id: string;
  title: string;
  description: string;
  items: ShortcutItem[];
}

export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    id: "navigation",
    title: "Navigation & layout",
    description: "Global shortcuts for palettes, settings, and collapsible rails.",
    items: [
      {
        id: "command-palette",
        action: "Open or close the command palette",
        where: "Anywhere, including text fields",
        chords: [{ keys: ["mod", "K"] }],
      },
      {
        id: "settings",
        action: "Open or close Settings",
        where: "Anywhere, including text fields",
        chords: [{ keys: ["mod", ","] }],
      },
      {
        id: "toggle-sidebar",
        action: "Collapse or expand the left sidebar",
        where: "Wide screens, including text fields",
        chords: [{ keys: ["mod", "/"] }],
      },
      {
        id: "toggle-list-rail",
        action: "Collapse or expand the list panel",
        where: "Wide screens, including text fields",
        chords: [{ keys: ["mod", "shift", "/"] }],
      },
      {
        id: "escape",
        action: "Close open dialog, overlay or palette",
        where: "Anywhere",
        chords: [{ keys: ["Esc"] }],
      },
    ],
  },
  {
    id: "palette",
    title: "Command palette",
    description: "Move through search results and run commands.",
    items: [
      {
        id: "palette-move",
        action: "Move selection (wraps at ends)",
        where: "Command palette",
        chords: [{ keys: ["↑"] }, { keys: ["↓"] }],
      },
      {
        id: "palette-run",
        action: "Run the highlighted command",
        where: "Command palette",
        chords: [{ keys: ["enter"] }],
      },
    ],
  },
  {
    id: "chat",
    title: "Chat & rooms",
    description: "Compose prompts, switch permission modes and mention bots.",
    items: [
      {
        id: "composer-send",
        action: "Send or queue the message",
        where: "Session or room composer",
        chords: [{ keys: ["mod", "enter"] }],
      },
      {
        id: "composer-mode",
        action: "Cycle permission mode",
        where: "Session composer, wide screens",
        chords: [{ keys: ["shift", "Tab"] }],
      },
      {
        id: "room-mention-move",
        action: "Move through bots in the @ mention menu",
        where: "Room composer",
        chords: [{ keys: ["↑"] }, { keys: ["↓"] }],
      },
      {
        id: "room-mention-pick",
        action: "Insert the highlighted @handle",
        where: "Room composer",
        chords: [{ keys: ["enter"] }, { keys: ["Tab"] }],
      },
    ],
  },
  {
    id: "diff",
    title: "Diff viewer",
    description: "Step through changed files without leaving the keyboard.",
    items: [
      {
        id: "diff-jk",
        action: "Next or previous changed file",
        where: "Wide screens, outside text fields",
        chords: [{ keys: ["j"] }, { keys: ["k"] }],
      },
      {
        id: "diff-arrows",
        action: "Next or previous changed file",
        where: "File list, wide screens",
        chords: [{ keys: ["↓"] }, { keys: ["↑"] }],
      },
    ],
  },
  {
    id: "json",
    title: "JSON editor",
    description: "Editing helpers inside Settings › JSON.",
    items: [
      {
        id: "json-indent",
        action: "Insert two spaces",
        where: "Raw JSON editor",
        chords: [{ keys: ["Tab"] }],
      },
    ],
  },
];

function formatKeyToken(token: string, apple: boolean): string {
  switch (token) {
    case "mod":
      return apple ? "⌘" : "Ctrl";
    case "shift":
      return apple ? "⇧" : "Shift";
    case "enter":
      return apple ? "↵" : "Enter";
    default:
      return token;
  }
}

function KeyCap(props: { label: string }) {
  return (
    <kbd class="inline-flex min-w-5.5 items-center justify-center rounded border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] font-medium leading-none text-foreground shadow-[0_1px_0_0_var(--color-border)]">
      {props.label}
    </kbd>
  );
}

/** Reference list of every keyboard shortcut in Agent Sentinel, styled with the flat Settings sections. */
export function ShortcutsSettings() {
  const apple = isApplePlatform();

  return (
    <div data-settings-panel="shortcuts" class="divide-y divide-border/80">
      <For each={SHORTCUT_GROUPS}>
        {(group) => (
          <section data-shortcuts-group={group.id} class="space-y-3 py-6 first:pt-0 last:pb-0">
            <div>
              <h3 class="text-sm font-semibold tracking-tight text-foreground">{group.title}</h3>
              <p class="mt-0.5 text-xs text-muted-foreground">{group.description}</p>
            </div>
            <div class="divide-y divide-border/50">
              <For each={group.items}>
                {(item) => (
                  <div
                    data-shortcut-item={item.id}
                    class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 py-2.5 first:pt-1 last:pb-0"
                  >
                    <div class="min-w-0">
                      <div class="text-xs font-medium text-foreground">{item.action}</div>
                      <div class="text-[11px] text-muted-foreground">{item.where}</div>
                    </div>
                    <div class="flex shrink-0 items-center gap-1.5">
                      <For each={item.chords}>
                        {(chord, chordIdx) => (
                          <>
                            <Show when={chordIdx() > 0}>
                              <span class="text-[11px] text-muted-foreground/70">/</span>
                            </Show>
                            <span class="inline-flex items-center gap-1">
                              <For each={chord.keys}>
                                {(key, keyIdx) => (
                                  <>
                                    <Show when={keyIdx() > 0 && !apple}>
                                      <span class="text-[10px] text-muted-foreground/70">+</span>
                                    </Show>
                                    <KeyCap label={formatKeyToken(key, apple)} />
                                  </>
                                )}
                              </For>
                            </span>
                          </>
                        )}
                      </For>
                    </div>
                  </div>
                )}
              </For>
            </div>
          </section>
        )}
      </For>
    </div>
  );
}
