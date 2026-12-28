import type { DaemonClient, HttpMethod, PathParams, RequestOptions, RoutePath } from "./client";
import type { DaemonRoute } from "./generated/routes";
import type {
  AddRoomMemberRequest,
  AgentDiagnostic,
  AgentKind,
  AgentModelCatalog,
  ArtifactKind,
  ArtifactListResponse,
  ArtifactSummary,
  AttachMultiplexerRequest,
  BotProfile,
  CreateBotRequest,
  CreateDirectoryRequest,
  CreateProjectRequest,
  CreateRoomRequest,
  CreateSessionRequest,
  CreateTerminalRequest,
  DaemonStatus,
  DiffScope,
  DirListing,
  DraftRequest,
  FileDiffDetail,
  HumanCommentRow,
  InstallAdapterResult,
  MultiplexerInfo,
  MyPr,
  PendingApproval,
  PendingElicitation,
  PluginInfo,
  PluginInstallResult,
  PrEventRow,
  PrListEntry,
  PrScope,
  ProjectAttachRequest,
  ProjectDetail,
  ProjectDetachPreview,
  ProjectDetachRequest,
  ProjectSummary,
  PromoteSessionToRoomRequest,
  PromptRequest,
  PushSubscribeRequest,
  PushTestResult,
  PushUnsubscribeRequest,
  PushVapidInfo,
  PublishArtifactResponse,
  RefreshResult,
  RemoteHostConfig,
  RemoteHostStatus,
  RepoView,
  RenameSessionRequest,
  ResolveApprovalRequest,
  ResolveCommentRequest,
  ResolveElicitationRequest,
  ResumePrRequest,
  RoomDetail,
  RoomSummary,
  RoutineListEntry,
  RunRoutineResult,
  SendPromptResult,
  SendRoomMessageRequest,
  SendRoomMessageResult,
  LeashConfig,
  SessionDetail,
  SessionDiffSummary,
  SessionSummary,
  SetSessionConfigOptionRequest,
  StageFileRequest,
  SyncBotFilesRequest,
  SyncBotFilesResult,
  TailscaleConnectRequest,
  TailscaleDisconnectRequest,
  TailscaleStatus,
  TerminalServerMsg,
  TerminalSummary,
  UpdateAgentConfigRequest,
  UpdateBotRequest,
  UpdateProjectRequest,
  UpdateRoomRequest,
  WatchPrRequest,
  WatchPrResult,
} from "./generated/protocol";

/** ts-rs emits `#[serde(default)]` fields as required; the daemon accepts them omitted. */
type WithDefaults<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;

export type CreateSessionBody = WithDefaults<
  CreateSessionRequest,
  "runtime_kind" | "mode" | "isolate_worktree"
>;
export type PromptBody = WithDefaults<PromptRequest, "text">;
export type CreateTerminalBody = WithDefaults<CreateTerminalRequest, "cols" | "rows">;
export type WatchPrBody = WithDefaults<WatchPrRequest, "include_existing" | "start_now" | "mode">;
export type RemoteHostBody = WithDefaults<RemoteHostConfig, "transport" | "remotePort">;
export type CreateBotBody = WithDefaults<
  CreateBotRequest,
  "avatar" | "color" | "mode" | "role" | "can_edit" | "instructions_md"
>;
export type SyncBotFilesBody = WithDefaults<SyncBotFilesRequest, "overwrite_existing">;
export type CreateRoomBody = WithDefaults<
  CreateRoomRequest,
  "bot_ids" | "concurrency_mode" | "max_bot_hops" | "isolate_worktree"
>;
export type SendRoomMessageBody = WithDefaults<SendRoomMessageRequest, "text" | "target_handles">;
export type PromoteSessionToRoomBody = WithDefaults<PromoteSessionToRoomRequest, "additional_bot_ids">;
export type CreateProjectBody = WithDefaults<CreateProjectRequest, "description" | "from_session_id" | "from_room_id">;
export type UpdateProjectBody = WithDefaults<UpdateProjectRequest, "title" | "description" | "status">;

// ad-hoc JSON in server.rs: the success body of most mutating handlers
export type OkResult = { ok: true };
// ad-hoc JSON in server.rs create_dir
export type CreateDirResult = { ok: true; path: string };
// ad-hoc JSON in server.rs health
export type HealthResult = { ok: true };
// ad-hoc JSON in server.rs reload_config
export type ReloadResult = { ok: boolean; error: string | null };
// ad-hoc JSON in server.rs stop_session, delete_room, push_unsubscribe
export type RemovedResult = { ok?: boolean; removed: boolean; archived?: boolean };
// ad-hoc JSON in server.rs delete_bot, delete_room
export type DeletedResult = { ok?: boolean; deleted: boolean; archived?: boolean };
export type UnwatchPrResult = { ok: true; paused: boolean; pr_id: string };
export type ResumePrResult = { ok: true; pr_id: string; session_id: string; pr: PrListEntry };
// ad-hoc JSON in server.rs handle_hook
export type HookResult = { known: boolean };
// ad-hoc JSON in server.rs cleanup_session_worktree
export type CleanupWorktreeResult = { ok: true; removed_path: string };
// ad-hoc JSON in server.rs remove_queued_prompt
export type RemoveQueuedPromptResult = { ok: true; removed: boolean };
// ad-hoc JSON in server.rs clear_prompt_queue
export type ClearPromptQueueResult = { ok: true; cleared: number };
// ad-hoc JSON in server.rs drain_prompt_queue
export type DrainPromptQueueResult = { ok: true; started: boolean };
// ad-hoc JSON in server.rs check_prs
export type CheckPrsResult = { checked: string[] };
// ad-hoc JSON in server.rs disconnect_remote
export type DisconnectRemoteResult = { disconnected: boolean };
// ad-hoc JSON in server.rs remote_token
export type RemoteTokenResult = { token: string | null };
// ad-hoc JSON in server.rs delete_artifact
export type DeleteArtifactResult = { ok: true; deleted: boolean; id: string };
// ad-hoc JSON in server.rs push_subscribe
export type PushSubscribeResult = { ok: true; subscription_count: number };

// Local Rust structs in server.rs without ts-rs bindings.
// (PR/project mutations have endpoints in `endpoints.ts`; this keeps reusable shapes close by.)
export type HookBody = { session_id: string; signal: "busy" | "exit" | (string & {}) };
export type PauseBody = { paused: boolean };
export type ResizeBody = { cols: number; rows: number };

export type ListSessionsQuery = { include_room_members?: boolean };
export type SessionTimelineQuery = {
  /** Page size; omitted means the full legacy timeline, `0` means timeline not requested. */
  limit?: number;
  /** Cursor to fetch items older than it. */
  before?: string;
  /** Cursor to fetch items newer than it. */
  after?: string;
  /** Cursor to fetch a window around it. */
  around?: string;
};
export type DiffQuery = { scope?: DiffScope; base?: string };
export type GitDiffQuery = DiffQuery & { cwd: string };
export type ListArtifactsQuery = {
  kind?: ArtifactKind;
  agent?: string;
  session_id?: string;
  room_id?: string;
  project_id?: string;
  q?: string;
  limit?: number;
  offset?: number;
};

export interface ArtifactUrls {
  direct: string;
  embed: string;
  download: string;
}

/**
 * Capability URLs for an artifact on the active daemon connection. `baseUrl` is the remote host or
 * local daemon origin when there is one; otherwise `basePath` prefixes the page's own origin (the
 * PWA's subpath). Empty both for a root PWA / Unix-socket-only setup, yielding relative paths.
 */
export function artifactUrls(baseUrl: string, basePath: string, id: string): ArtifactUrls {
  const base = (baseUrl.trim() || basePath.trim()).replace(/\/+$/, "");
  const encoded = encodeURIComponent(id);
  return {
    direct: `${base}/artifacts/${encoded}`,
    embed: `${base}/artifacts/${encoded}/embed`,
    download: `${base}/artifacts/${encoded}/download`,
  };
}

export type TerminalSnapshot = Extract<TerminalServerMsg, { type: "snapshot" }>;

/** `POST /api/sessions` with `runtime_kind: "pty_tui"` spawns a terminal instead of a session. */
export function isTerminalSummary(value: SessionSummary | TerminalSummary): value is TerminalSummary {
  return "cols" in value && "rows" in value;
}

export const ENDPOINTS = {
  // status/config
  health: ["GET", "/api/health"],
  status: ["GET", "/api/status"],
  getConfig: ["GET", "/api/config"],
  putConfig: ["PUT", "/api/config"],
  reloadConfig: ["POST", "/api/reload"],
  stopDaemon: ["POST", "/api/stop"],
  reportHookSignal: ["POST", "/api/hook"],

  // sessions
  listSessions: ["GET", "/api/sessions"],
  createSession: ["POST", "/api/sessions"],
  getSession: ["GET", "/api/sessions/{id}"],
  renameSession: ["PATCH", "/api/sessions/{id}"],
  stopSession: ["DELETE", "/api/sessions/{id}"],
  sendPrompt: ["POST", "/api/sessions/{id}/prompt"],
  clearPromptQueue: ["DELETE", "/api/sessions/{id}/queue"],
  drainPromptQueue: ["POST", "/api/sessions/{id}/queue/drain"],
  removeQueuedPrompt: ["DELETE", "/api/sessions/{id}/queue/{queue_id}"],
  cancelTurn: ["POST", "/api/sessions/{id}/cancel"],
  pauseSession: ["POST", "/api/sessions/{id}/pause"],
  setSessionConfigOption: ["POST", "/api/sessions/{id}/config"],
  refreshSessionCommands: ["POST", "/api/sessions/{id}/commands/refresh"],
  cleanupWorktree: ["POST", "/api/sessions/{id}/cleanup-worktree"],

  // approvals
  listApprovals: ["GET", "/api/approvals"],
  resolveApproval: ["POST", "/api/sessions/{id}/approvals/{request_id}"],
  listElicitations: ["GET", "/api/elicitations"],
  resolveElicitation: ["POST", "/api/sessions/{id}/elicitations/{request_id}"],

  // terminals
  listTerminals: ["GET", "/api/terminals"],
  createTerminal: ["POST", "/api/terminals"],
  getTerminal: ["GET", "/api/terminals/{id}"],
  killTerminal: ["DELETE", "/api/terminals/{id}"],
  terminalSnapshot: ["GET", "/api/terminals/{id}/snapshot"],
  resizeTerminal: ["POST", "/api/terminals/{id}/resize"],

  // PRs
  listPrs: ["GET", "/api/prs"],
  watchPrs: ["POST", "/api/prs/watch"],
  resumePr: ["POST", "/api/prs/resume"],
  unwatchPr: ["DELETE", "/api/prs"],
  listMyPrs: ["GET", "/api/prs/my"],
  checkPrs: ["POST", "/api/prs/check"],
  refreshPrs: ["POST", "/api/prs/refresh"],
  prHistory: ["GET", "/api/pr-history"],

  // comments
  prComments: ["GET", "/api/pr-comments"],
  savePrDraft: ["POST", "/api/pr-draft"],
  resolvePrComment: ["POST", "/api/pr-resolve-comment"],

  // routines
  listRoutines: ["GET", "/api/routines"],
  runRoutine: ["POST", "/api/routines/{id}/run"],
  dismissRoutineItem: ["POST", "/api/routines/{id}/items/{key}/dismiss"],

  // projects
  listProjects: ["GET", "/api/projects"],
  createProject: ["POST", "/api/projects"],
  getProject: ["GET", "/api/projects/{id}"],
  updateProject: ["PATCH", "/api/projects/{id}"],
  attachProject: ["POST", "/api/projects/{id}/attach"],
  projectDetachPreview: ["GET", "/api/projects/{id}/detach-preview"],
  detachProject: ["POST", "/api/projects/{id}/detach"],

  // repos/worktrees
  listRepos: ["GET", "/api/repos"],

  // filesystem (New Session folder picker)
  listDirs: ["GET", "/api/fs/dirs"],
  createDir: ["POST", "/api/fs/dirs"],

  // agents
  agentDiagnostics: ["GET", "/api/agents/diagnostics"],
  agentCatalogs: ["GET", "/api/agents/catalog"],
  updateAgentConfig: ["PUT", "/api/agents/{agent}/config"],
  installAgentAdapter: ["POST", "/api/agents/{agent}/install-adapter"],

  // mux
  listMultiplexers: ["GET", "/api/multiplexers"],
  attachMultiplexer: ["POST", "/api/multiplexers/{name}/attach"],

  // remotes
  listRemotes: ["GET", "/api/remotes"],
  upsertRemote: ["POST", "/api/remotes"],
  deleteRemote: ["DELETE", "/api/remotes/{id}"],
  connectRemote: ["POST", "/api/remotes/{id}/connect"],
  disconnectRemote: ["POST", "/api/remotes/{id}/disconnect"],
  remoteToken: ["GET", "/api/remotes/{id}/token"],

  // plugins & tailscale
  listPlugins: ["GET", "/api/plugins"],
  installPlugin: ["POST", "/api/plugins/{id}/install"],
  uninstallPlugin: ["DELETE", "/api/plugins/{id}"],
  tailscaleStatus: ["GET", "/api/tailscale"],
  tailscaleConnect: ["POST", "/api/tailscale/connect"],
  tailscaleDisconnect: ["POST", "/api/tailscale/disconnect"],

  // diff
  sessionDiff: ["GET", "/api/sessions/{id}/diff"],
  sessionFileDiff: ["GET", "/api/sessions/{id}/diff/file"],
  gitDiff: ["GET", "/api/git/diff"],
  gitFileDiff: ["GET", "/api/git/diff/file"],
  stageFile: ["POST", "/api/git/stage"],
  unstageFile: ["POST", "/api/git/unstage"],

  // push
  pushVapidKey: ["GET", "/api/push/vapid-key"],
  pushSubscribe: ["POST", "/api/push/subscribe"],
  pushUnsubscribe: ["POST", "/api/push/unsubscribe"],
  pushTest: ["POST", "/api/push/test"],

  // rooms
  listRooms: ["GET", "/api/rooms"],
  createRoom: ["POST", "/api/rooms"],
  getRoom: ["GET", "/api/rooms/{id}"],
  updateRoom: ["PATCH", "/api/rooms/{id}"],
  deleteRoom: ["DELETE", "/api/rooms/{id}"],
  addRoomMember: ["POST", "/api/rooms/{id}/members"],
  removeRoomMember: ["DELETE", "/api/rooms/{id}/members/{handle}"],
  sendRoomMessage: ["POST", "/api/rooms/{id}/messages"],
  stopRoom: ["POST", "/api/rooms/{id}/stop"],
  continueRoomHandoff: ["POST", "/api/rooms/{id}/continue"],
  promoteSessionToRoom: ["POST", "/api/sessions/{id}/promote-room"],

  // bots
  listBots: ["GET", "/api/bots"],
  createBot: ["POST", "/api/bots"],
  getBot: ["GET", "/api/bots/{id}"],
  updateBot: ["PATCH", "/api/bots/{id}"],
  deleteBot: ["DELETE", "/api/bots/{id}"],
  syncBotFiles: ["POST", "/api/bots/sync-files"],

  // artifacts (authenticated management API; capability routes are in NON_JSON_ROUTES)
  listArtifacts: ["GET", "/api/artifacts"],
  getArtifact: ["GET", "/api/artifacts/{id}"],
  deleteArtifact: ["DELETE", "/api/artifacts/{id}"],
} as const satisfies Record<string, DaemonRoute>;

export type EndpointName = keyof typeof ENDPOINTS;

/** Routes the daemon serves that are not JSON endpoints, so `createDaemonApi` has no method for them. */
export const NON_JSON_ROUTES = [
  // websockets: events.ts and the terminal socket
  ["GET", "/ws"],
  ["GET", "/ws/terminals/{id}"],
  // the PWA's static shell, served only when the daemon has a static dir
  ["GET", "/"],
  ["GET", "/index.html"],
  ["GET", "/sw.js"],
  // artifact upload is a raw streaming body, and its rendered-content route returns HTML
  ["POST", "/api/artifacts"],
  ["GET", "/api/artifacts/{id}/content"],
  // artifact capability URLs: served without the daemon token for iframes, media and downloads
  ["GET", "/artifacts/{id}"],
  ["GET", "/artifacts/{id}/embed"],
  ["GET", "/artifacts/{id}/download"],
] as const satisfies readonly DaemonRoute[];

type CallArgs<R extends DaemonRoute> = keyof PathParams<R[1]> extends never
  ? [opts?: Omit<RequestOptions, "params">]
  : [opts: Omit<RequestOptions, "params"> & { params: PathParams<R[1]> }];

export function createDaemonApi(client: DaemonClient) {
  // T is inferred from each method's return annotation; without one it is unknown.
  const call = <T, R extends DaemonRoute>(route: R, ...[opts]: CallArgs<R>): Promise<T> =>
    client.request<T, HttpMethod, RoutePath<HttpMethod>>(route[0], route[1], opts);
  const E = ENDPOINTS;

  const api = {
    // status/config
    health: (): Promise<HealthResult> => call(E.health),
    status: (): Promise<DaemonStatus> => call(E.status),
    getConfig: (): Promise<LeashConfig> => call(E.getConfig),
    putConfig: (config: LeashConfig): Promise<OkResult> => call(E.putConfig, { body: config }),
    reloadConfig: (): Promise<ReloadResult> => call(E.reloadConfig),
    stopDaemon: (): Promise<OkResult> => call(E.stopDaemon),
    reportHookSignal: (body: HookBody): Promise<HookResult> => call(E.reportHookSignal, { body }),

    // sessions
    listSessions: (query: ListSessionsQuery = {}): Promise<SessionSummary[]> => call(E.listSessions, { query }),
    createSession: (body: CreateSessionBody): Promise<SessionSummary | TerminalSummary> =>
      call(E.createSession, { body }),
    getSession: (id: string, query?: SessionTimelineQuery): Promise<SessionDetail> =>
      call(E.getSession, { params: { id }, query }),
    stopSession: (id: string): Promise<RemovedResult> => call(E.stopSession, { params: { id } }),
    sendPrompt: (id: string, body: PromptBody): Promise<SendPromptResult> =>
      call(E.sendPrompt, { params: { id }, body }),
    clearPromptQueue: (id: string): Promise<ClearPromptQueueResult> => call(E.clearPromptQueue, { params: { id } }),
    drainPromptQueue: (id: string): Promise<DrainPromptQueueResult> => call(E.drainPromptQueue, { params: { id } }),
    removeQueuedPrompt: (id: string, queueId: string): Promise<RemoveQueuedPromptResult> =>
      call(E.removeQueuedPrompt, { params: { id, queue_id: queueId } }),
    cancelTurn: (id: string): Promise<OkResult> => call(E.cancelTurn, { params: { id } }),
    renameSession: (id: string, title: string): Promise<SessionSummary> =>
      call(E.renameSession, { params: { id }, body: { title } satisfies RenameSessionRequest }),
    pauseSession: (id: string, paused: boolean): Promise<OkResult> =>
      call(E.pauseSession, { params: { id }, body: { paused } satisfies PauseBody }),
    setSessionConfigOption: (id: string, body: SetSessionConfigOptionRequest): Promise<SessionSummary> =>
      call(E.setSessionConfigOption, { params: { id }, body }),
    refreshSessionCommands: (id: string): Promise<SessionSummary> =>
      call(E.refreshSessionCommands, { params: { id } }),
    cleanupWorktree: (id: string): Promise<CleanupWorktreeResult> => call(E.cleanupWorktree, { params: { id } }),

    // approvals
    listApprovals: (): Promise<PendingApproval[]> => call(E.listApprovals),
    resolveApproval: (sessionId: string, requestId: string, body: ResolveApprovalRequest): Promise<OkResult> =>
      call(E.resolveApproval, { params: { id: sessionId, request_id: requestId }, body }),
    listElicitations: (): Promise<PendingElicitation[]> => call(E.listElicitations),
    resolveElicitation: (sessionId: string, requestId: string, body: ResolveElicitationRequest): Promise<OkResult> =>
      call(E.resolveElicitation, { params: { id: sessionId, request_id: requestId }, body }),

    // terminals
    listTerminals: (): Promise<TerminalSummary[]> => call(E.listTerminals),
    createTerminal: (body: CreateTerminalBody): Promise<TerminalSummary> => call(E.createTerminal, { body }),
    getTerminal: (id: string): Promise<TerminalSummary> => call(E.getTerminal, { params: { id } }),
    killTerminal: (id: string): Promise<RemovedResult> => call(E.killTerminal, { params: { id } }),
    terminalSnapshot: (id: string): Promise<TerminalSnapshot> => call(E.terminalSnapshot, { params: { id } }),
    resizeTerminal: (id: string, body: ResizeBody): Promise<OkResult> =>
      call(E.resizeTerminal, { params: { id }, body }),

    // PRs
    listPrs: (scope?: PrScope): Promise<PrListEntry[]> =>
      call(E.listPrs, { query: scope ? { scope } : undefined }),
    watchPrs: (body: WatchPrBody): Promise<WatchPrResult[]> => call(E.watchPrs, { body }),
    resumePr: (body: ResumePrRequest): Promise<ResumePrResult> => call(E.resumePr, { body }),
    unwatchPr: (pr: string): Promise<UnwatchPrResult> => call(E.unwatchPr, { query: { pr } }),
    listMyPrs: (): Promise<MyPr[]> => call(E.listMyPrs),
    /** Without `pr`, checks every watched PR. */
    checkPrs: (pr?: string): Promise<CheckPrsResult> => call(E.checkPrs, { query: { pr } }),
    refreshPrs: (): Promise<RefreshResult> => call(E.refreshPrs),
    prHistory: (pr: string): Promise<PrEventRow[]> => call(E.prHistory, { query: { pr } }),

    // comments
    prComments: (pr: string): Promise<HumanCommentRow[]> => call(E.prComments, { query: { pr } }),
    savePrDraft: (body: DraftRequest): Promise<OkResult> => call(E.savePrDraft, { body }),
    resolvePrComment: (pr: string, body: ResolveCommentRequest): Promise<OkResult> =>
      call(E.resolvePrComment, { query: { pr }, body }),

    // routines
    listRoutines: (): Promise<RoutineListEntry[]> => call(E.listRoutines),
    runRoutine: (id: string): Promise<RunRoutineResult> => call(E.runRoutine, { params: { id } }),
    dismissRoutineItem: (id: string, key: string): Promise<RemovedResult> =>
      call(E.dismissRoutineItem, { params: { id, key } }),

    // projects
    listProjects: (status?: "open" | "completed" | "canceled"): Promise<ProjectSummary[]> =>
      call(E.listProjects, { query: status ? { status } : undefined }),
    createProject: (body: CreateProjectBody): Promise<ProjectDetail> =>
      call(E.createProject, { body }),
    getProject: (id: string): Promise<ProjectDetail> => call(E.getProject, { params: { id } }),
    updateProject: (id: string, body: UpdateProjectBody): Promise<ProjectDetail> =>
      call(E.updateProject, { params: { id }, body }),
    attachProject: (id: string, body: ProjectAttachRequest): Promise<ProjectDetail> =>
      call(E.attachProject, { params: { id }, body }),
    attachToProject: (id: string, body: ProjectAttachRequest): Promise<ProjectDetail> =>
      call(E.attachProject, { params: { id }, body }),
    projectDetachPreview: (
      id: string,
      query: { session_id?: string; room_id?: string },
    ): Promise<ProjectDetachPreview> =>
      call(E.projectDetachPreview, { params: { id }, query }),
    detachPreview: (
      id: string,
      query: { session_id?: string; room_id?: string },
    ): Promise<ProjectDetachPreview> =>
      call(E.projectDetachPreview, { params: { id }, query }),
    detachProject: (id: string, body: ProjectDetachRequest): Promise<ProjectDetail> =>
      call(E.detachProject, { params: { id }, body }),
    detachFromProject: (id: string, body: ProjectDetachRequest): Promise<ProjectDetail> =>
      call(E.detachProject, { params: { id }, body }),

    // repos/worktrees
    listRepos: (): Promise<RepoView> => call(E.listRepos),

    // filesystem (New Session folder picker)
    listDirs: (path?: string): Promise<DirListing> => call(E.listDirs, { query: { path } }),
    createDir: (path: string): Promise<CreateDirResult> =>
      call(E.createDir, { body: { path } satisfies CreateDirectoryRequest }),

    // agents
    agentDiagnostics: (): Promise<AgentDiagnostic[]> => call(E.agentDiagnostics),
    /** Each agent's models and thinking levels; the daemon probes stale ones in the background. */
    agentCatalogs: (): Promise<AgentModelCatalog[]> => call(E.agentCatalogs),
    updateAgentConfig: (agent: AgentKind, body: UpdateAgentConfigRequest): Promise<OkResult> =>
      call(E.updateAgentConfig, { params: { agent }, body }),
    installAgentAdapter: (agent: AgentKind): Promise<InstallAdapterResult> =>
      call(E.installAgentAdapter, { params: { agent } }),

    // mux
    listMultiplexers: (): Promise<MultiplexerInfo[]> => call(E.listMultiplexers),
    attachMultiplexer: (name: string, body: AttachMultiplexerRequest = {}): Promise<TerminalSummary> =>
      call(E.attachMultiplexer, { params: { name }, body }),

    // remotes
    listRemotes: (): Promise<RemoteHostStatus[]> => call(E.listRemotes),
    /** Saves the host to config and connects to it. */
    upsertRemote: (host: RemoteHostBody): Promise<RemoteHostStatus> => call(E.upsertRemote, { body: host }),
    deleteRemote: (id: string): Promise<RemovedResult> => call(E.deleteRemote, { params: { id } }),
    connectRemote: (id: string): Promise<RemoteHostStatus> => call(E.connectRemote, { params: { id } }),
    disconnectRemote: (id: string): Promise<DisconnectRemoteResult> => call(E.disconnectRemote, { params: { id } }),
    remoteToken: (id: string): Promise<RemoteTokenResult> => call(E.remoteToken, { params: { id } }),

    // plugins & tailscale
    listPlugins: (): Promise<PluginInfo[]> => call(E.listPlugins),
    installPlugin: (id: string): Promise<PluginInstallResult> => call(E.installPlugin, { params: { id } }),
    uninstallPlugin: (id: string): Promise<RemovedResult> => call(E.uninstallPlugin, { params: { id } }),
    tailscaleStatus: (): Promise<TailscaleStatus> => call(E.tailscaleStatus),
    tailscaleConnect: (body: TailscaleConnectRequest = {}): Promise<TailscaleStatus> =>
      call(E.tailscaleConnect, { body }),
    tailscaleDisconnect: (body: TailscaleDisconnectRequest = {}): Promise<TailscaleStatus> =>
      call(E.tailscaleDisconnect, { body }),

    // diff
    sessionDiff: (id: string, query: DiffQuery = {}): Promise<SessionDiffSummary> =>
      call(E.sessionDiff, { params: { id }, query }),
    sessionFileDiff: (id: string, path: string, query: DiffQuery = {}): Promise<FileDiffDetail> =>
      call(E.sessionFileDiff, { params: { id }, query: { ...query, path } }),
    gitDiff: (query: GitDiffQuery): Promise<SessionDiffSummary> => call(E.gitDiff, { query }),
    gitFileDiff: (path: string, query: GitDiffQuery): Promise<FileDiffDetail> =>
      call(E.gitFileDiff, { query: { ...query, path } }),
    stageFile: (body: StageFileRequest): Promise<OkResult> => call(E.stageFile, { body }),
    unstageFile: (body: StageFileRequest): Promise<OkResult> => call(E.unstageFile, { body }),

    // push
    pushVapidKey: (): Promise<PushVapidInfo> => call(E.pushVapidKey),
    pushSubscribe: (body: PushSubscribeRequest): Promise<PushSubscribeResult> => call(E.pushSubscribe, { body }),
    pushUnsubscribe: (body: PushUnsubscribeRequest): Promise<RemovedResult> => call(E.pushUnsubscribe, { body }),
    pushTest: (): Promise<PushTestResult> => call(E.pushTest),

    // rooms
    listRooms: (): Promise<RoomSummary[]> => call(E.listRooms),
    createRoom: (body: CreateRoomBody): Promise<RoomSummary> => call(E.createRoom, { body }),
    getRoom: (id: string): Promise<RoomDetail> => call(E.getRoom, { params: { id } }),
    updateRoom: (id: string, body: UpdateRoomRequest): Promise<RoomSummary> =>
      call(E.updateRoom, { params: { id }, body }),
    deleteRoom: (id: string): Promise<DeletedResult> => call(E.deleteRoom, { params: { id } }),
    addRoomMember: (id: string, body: AddRoomMemberRequest): Promise<RoomSummary> =>
      call(E.addRoomMember, { params: { id }, body }),
    removeRoomMember: (id: string, handle: string): Promise<RoomSummary> =>
      call(E.removeRoomMember, { params: { id, handle } }),
    sendRoomMessage: (id: string, body: SendRoomMessageBody): Promise<SendRoomMessageResult> =>
      call(E.sendRoomMessage, { params: { id }, body }),
    stopRoom: (id: string): Promise<RoomSummary> => call(E.stopRoom, { params: { id } }),
    continueRoomHandoff: (id: string): Promise<RoomSummary> => call(E.continueRoomHandoff, { params: { id } }),
    promoteSessionToRoom: (sessionId: string, body: PromoteSessionToRoomBody): Promise<RoomSummary> =>
      call(E.promoteSessionToRoom, { params: { id: sessionId }, body }),

    // bots
    listBots: (): Promise<BotProfile[]> => call(E.listBots),
    createBot: (body: CreateBotBody): Promise<BotProfile> => call(E.createBot, { body }),
    getBot: (id: string): Promise<BotProfile> => call(E.getBot, { params: { id } }),
    updateBot: (id: string, body: UpdateBotRequest): Promise<BotProfile> =>
      call(E.updateBot, { params: { id }, body }),
    deleteBot: (id: string): Promise<DeletedResult> => call(E.deleteBot, { params: { id } }),
    syncBotFiles: (body: SyncBotFilesBody = {}): Promise<SyncBotFilesResult> => call(E.syncBotFiles, { body }),

    // artifacts
    listArtifacts: (params: ListArtifactsQuery = {}): Promise<ArtifactListResponse> =>
      call(E.listArtifacts, { query: params }),
    getArtifact: (id: string): Promise<PublishArtifactResponse> => call(E.getArtifact, { params: { id } }),
    deleteArtifact: (id: string): Promise<DeleteArtifactResult> => call(E.deleteArtifact, { params: { id } }),
  };
  // Compile-time guarantee: every JSON route has at least one method.
  const covered: Record<EndpointName, (...args: never[]) => Promise<unknown>> = api;
  void covered;
  return api;
}

export type DaemonApi = ReturnType<typeof createDaemonApi>;
