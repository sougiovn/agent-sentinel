import { createContext, createSignal, useContext, type Accessor } from "solid-js";
import type { JSX } from "@solidjs/web";
import type { RuntimeKind, SessionSummary, TerminalSummary } from "../daemon/generated/protocol";
import type { SettingsTabId } from "./settings/fields";

/**
 * Pieces the features render through a seam rather than directly. `LeashFeatures` fills them
 * with the real diff viewer, terminal and rooms; tests swap in lighter stand-ins.
 */
export interface FeatureSlots {
  renderDiff(props: { session: SessionSummary; hostId?: string; prId: string | null; refreshTick: number }): JSX.Element;
  renderTerminal(props: { terminalId: string; hostId?: string }): JSX.Element;
  /** Without it rooms are neither listed nor offered in the new-session overlay. */
  rooms?: {
    renderDetail(props: {
      roomId: string;
      hostId?: string;
      onBack: () => void;
      setSwipeBack: (enabled: boolean) => void;
      embedded?: boolean;
      onHeaderActions?: (render: () => JSX.Element) => () => void;
      onDetachFromProject?: () => void;
      onOpenInSessions?: () => void;
    }): JSX.Element;
    openBotsManager(hostId?: string): void;
  };
  /** A PTY session (`runtime_kind: "pty_tui"`) starts a terminal rather than a session. */
  onTerminalCreated?(terminal: TerminalSummary, hostId?: string): void;
}

export interface NewSessionRequest {
  /** Target daemon host (defaults to local). */
  hostId?: string;
  cwd?: string;
  runtime?: RuntimeKind;
  /** Start in a specific mode (e.g. `+ New Room` from a project). */
  mode?: "acp" | "room" | "pty_tui";
  /** Associate the created session or room with this project. */
  projectId?: string;
  /** Ask the daemon to reopen a completed/canceled project when creating it. */
  reopenProject?: boolean;
  /** Called after creation instead of navigating to the new item (e.g. open it in a Project rail). */
  onCreated?: (created: { kind: "session" | "room"; id: string; hostId?: string }) => void;
}

export interface NewSessionController {
  request: Accessor<NewSessionRequest | null>;
  open(request?: NewSessionRequest): void;
  close(): void;
}

export function createNewSessionController(): NewSessionController {
  const [request, setRequest] = createSignal<NewSessionRequest | null>(null);
  return {
    request,
    open: (req = {}) => void setRequest({ ...req }),
    close: () => void setRequest(null),
  };
}

export interface SettingsController {
  isOpen: Accessor<boolean>;
  initialGroup: Accessor<SettingsTabId | null>;
  initialHostId: Accessor<string | null>;
  open(group?: SettingsTabId, hostId?: string): void;
  close(): void;
  toggle(group?: SettingsTabId): void;
}

export function createSettingsController(): SettingsController {
  const [isOpen, setIsOpen] = createSignal(false);
  const [initialGroup, setInitialGroup] = createSignal<SettingsTabId | null>(null);
  const [initialHostId, setInitialHostId] = createSignal<string | null>(null);
  return {
    isOpen,
    initialGroup,
    initialHostId,
    open(group, hostId) {
      if (group) setInitialGroup(group);
      if (hostId !== undefined) setInitialHostId(hostId);
      setIsOpen(true);
    },
    close() {
      setIsOpen(false);
    },
    toggle(group) {
      if (isOpen()) setIsOpen(false);
      else {
        if (group) setInitialGroup(group);
        setIsOpen(true);
      }
    },
  };
}

export interface FeatureContextValue {
  slots: FeatureSlots;
  newSession: NewSessionController;
  settings: SettingsController;
}

export const FeatureContext = createContext<FeatureContextValue>();

export function useFeatures(): FeatureContextValue {
  return useContext(FeatureContext);
}

/** Opens the new-session overlay, optionally for a folder or runtime. */
export function useNewSession(): NewSessionController {
  return useFeatures().newSession;
}

/** Opens or toggles the wide-screen settings overlay. */
export function useSettings(): SettingsController {
  return useFeatures().settings;
}
