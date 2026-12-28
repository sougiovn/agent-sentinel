//! Keeps the TypeScript protocol in `packages/ui-kit/src/daemon/generated/protocol` identical to
//! the Rust types the daemon serves. Fails when they drift; regenerate with
//! `UPDATE_BINDINGS=1 cargo test -p leash-core --test bindings`.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use leash_core::config::*;
use leash_protocol::*;
use ts_rs::{Config, TS};

macro_rules! types {
    ($($t:ident),* $(,)?) => {
        fn export_all(cfg: &Config) {
            $( <$t as TS>::export_all(cfg).expect(concat!("export ", stringify!($t))); )*
        }
        const EXPORTED: &[&str] = &[$(stringify!($t)),*];
    };
}

types!(
    // crates/protocol
    AgentKind,
    RuntimeKind,
    SessionStatus,
    TitleSource,
    RenameSessionRequest,
    CreateSessionRequest,
    SetSessionConfigOptionRequest,
    SessionConfigChoice,
    SessionConfigOptionInfo,
    AgentCommandKind,
    AgentCommandInfo,
    SessionUsage,
    SessionSummary,
    PromptSource,
    QueuedPrompt,
    SendPromptResult,
    SessionDetail,
    TodoStatus,
    SessionTodo,
    SessionTodos,
    PromptImage,
    PromptFile,
    PromptRequest,
    PermissionOptionDto,
    PendingApproval,
    PendingElicitation,
    ElicitationAction,
    ResolveApprovalRequest,
    ResolveElicitationRequest,
    DeltaKind,
    TimelineItem,
    CreateTerminalRequest,
    TerminalSummary,
    ItemKind,
    ActivityItem,
    PrRow,
    PrListEntry,
    WatchPrRequest,
    WatchPrResult,
    MyPr,
    HumanCommentRow,
    DraftRequest,
    ResolveCommentRequest,
    PrEventRow,
    RoutineKind,
    RoutineEmitDef,
    RoutineItemRow,
    RoutineRunRow,
    RoutineListEntry,
    RunRoutineResult,
    WorktreeEntry,
    RepoEntry,
    RepoView,
    DirEntryInfo,
    DirListing,
    CreateDirectoryRequest,
    RefreshResult,
    AgentAvailability,
    AgentCatalogSource,
    AgentModelCatalog,
    RoutinesStatusInfo,
    DaemonStatus,
    DaemonEvent,
    AgentDiagnostic,
    UpdateAgentConfigRequest,
    InstallAdapterResult,
    MultiplexerSessionInfo,
    MultiplexerInfo,
    AttachMultiplexerRequest,
    RemoteTransport,
    RemoteHostConfig,
    RemoteHostStatus,
    DiffScope,
    DiffFileSummary,
    DiffLine,
    DiffHunk,
    FileDiffDetail,
    SessionDiffSummary,
    StageFileRequest,
    PushVapidInfo,
    PushSubscribeRequest,
    PushUnsubscribeRequest,
    PushTestResult,
    TerminalServerMsg,
    TerminalClientMsg,
    EventsClientMsg,
    RoomConcurrencyMode,
    RoomSenderKind,
    BotProfile,
    CreateBotRequest,
    UpdateBotRequest,
    SyncBotFilesRequest,
    SyncBotFilesResult,
    RoomMemberSummary,
    RoomMessage,
    RoomHandoffPause,
    RoomSummary,
    RoomDetail,
    CreateRoomRequest,
    UpdateRoomRequest,
    AddRoomMemberRequest,
    SendRoomMessageRequest,
    SendRoomMessageResult,
    PromoteSessionToRoomRequest,
    ProjectStatus,
    ProjectOrigin,
    PrLifecycle,
    PrScope,
    ProjectSummary,
    ProjectSessionNode,
    ProjectRoomNode,
    ProjectPrNode,
    ProjectRepoSummary,
    ProjectAttentionKind,
    ProjectAttentionItem,
    ProjectDetail,
    ProjectDetachPreview,
    CreateProjectRequest,
    UpdateProjectRequest,
    ProjectAttachRequest,
    ProjectDetachRequest,
    ResumePrRequest,
    ArtifactKind,
    ArtifactSummary,
    ArtifactListResponse,
    PublishArtifactResponse,
    PluginInstallSource,
    PluginInfo,
    PluginInstallResult,
    TailscaleState,
    TailscaleStatus,
    TailscaleConnectRequest,
    TailscaleDisconnectRequest,
    // crates/core/src/config.rs
    LeashConfig,
    SessionPreset,
    EvaluatorConfig,
    AgentCmdConfig,
    AgentsConfig,
    SpawnConfig,
    NewWatchConfig,
    RoutinesConfig,
    NotificationsConfig,
    ArtifactsConfig,
    PluginsConfig,
    TailscalePluginConfig,
);

const HEADER: &str = "// Generated from crates/protocol and crates/core/src/config.rs. Do not edit.\n// Regenerate: UPDATE_BINDINGS=1 cargo test -p leash-core --test bindings\n";

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn checked_in_dir() -> PathBuf {
    repo_root().join("packages/ui-kit/src/daemon/generated/protocol")
}

/// Relative path (with `/`) → contents, recursively; ts-rs puts `serde_json::Value` in a subfolder.
fn read_dir_files(dir: &Path) -> BTreeMap<String, String> {
    fn walk(base: &Path, dir: &Path, out: &mut BTreeMap<String, String>) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                walk(base, &p, out);
            } else {
                let rel = p
                    .strip_prefix(base)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                out.insert(rel, fs::read_to_string(&p).unwrap());
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(dir, dir, &mut out);
    out
}

fn generate() -> BTreeMap<String, String> {
    let tmp = std::env::temp_dir().join(format!("leash-bindings-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    let cfg = Config::new().with_large_int("number").with_out_dir(&tmp);
    export_all(&cfg);

    let mut files = read_dir_files(&tmp);
    let _ = fs::remove_dir_all(&tmp);
    for body in files.values_mut() {
        *body = format!("{HEADER}{body}");
    }

    let mut index = String::from(HEADER);
    for name in files.keys() {
        let stem = name.trim_end_matches(".ts");
        index.push_str(&format!("export type * from \"./{stem}\";\n"));
    }
    index.push_str(&format!(
        "\n/** The protocol version these types describe; compare with DaemonStatus.protocol_version. */\nexport const PROTOCOL_VERSION = {PROTOCOL_VERSION};\n"
    ));
    files.insert("index.ts".into(), index);
    files
}

#[test]
fn typescript_protocol_is_current() {
    let generated = generate();
    let dir = checked_in_dir();

    if std::env::var_os("UPDATE_BINDINGS").is_some() {
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        for (name, body) in &generated {
            let path = dir.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, body).unwrap();
        }
        return;
    }

    let current = read_dir_files(&dir);
    let stale: Vec<_> = generated
        .iter()
        .filter(|(n, b)| current.get(*n) != Some(*b))
        .map(|(n, _)| n.as_str())
        .chain(
            current
                .keys()
                .filter(|n| !generated.contains_key(*n))
                .map(String::as_str),
        )
        .collect();
    assert!(
        stale.is_empty(),
        "TypeScript protocol is out of date ({}). Run: UPDATE_BINDINGS=1 cargo test -p leash-core --test bindings",
        stale.join(", ")
    );
}

#[test]
fn every_public_type_is_exported() {
    let sources = [
        include_str!("../../protocol/src/lib.rs"),
        include_str!("../src/config.rs"),
    ];
    let declared: BTreeSet<&str> = sources
        .iter()
        .flat_map(|s| s.lines())
        .filter_map(|l| {
            l.strip_prefix("pub struct ")
                .or_else(|| l.strip_prefix("pub enum "))
                .map(|rest| {
                    rest.split(|c: char| !c.is_alphanumeric() && c != '_')
                        .next()
                        .unwrap()
                })
        })
        .collect();
    let exported: BTreeSet<&str> = EXPORTED.iter().copied().collect();
    let missing: Vec<_> = declared.difference(&exported).collect();
    assert!(
        missing.is_empty(),
        "add these types to the types! list in crates/core/tests/bindings.rs: {missing:?}"
    );
}
