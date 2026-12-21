//! Secure storage, validation and rendering helpers for agent-published artifacts.
//!
//! Artifacts live under `$LEASH_HOME/artifacts/` (`0750` on Unix) as `<id>.<ext>` (`0640`
//! on Unix) where `<id>` is a 128-bit cryptographically random lowercase hex identifier
//! (32 chars) that doubles as an unguessable capability URL. Caller metadata never
//! influences the on-disk path, writes are streamed to a temp file with a per-kind size
//! limit and incremental SHA-256, and reads reject symlinks, non-regular files and any
//! filename that does not match `<id>.<allowed-ext>`.

pub mod markdown;

use std::fmt::Write as _;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use chrono::{DateTime, SecondsFormat, Utc};
use leash_protocol::ArtifactKind;
use rand_core::{OsRng, RngCore};
use sha2::{Digest, Sha256};

use crate::config::ArtifactsConfig;

pub use markdown::{MarkdownMeta, render_markdown_document};

/// Content Security Policy for direct top-level HTML artifacts.
///
/// Deliberately omits `allow-same-origin`: the browser assigns the document an opaque
/// `null` origin so scripts/charts work while any request to the daemon's APIs or
/// storage access is blocked.
pub const HTML_DIRECT_CSP: &str = "sandbox allow-scripts allow-forms allow-popups \
     allow-popups-to-escape-sandbox; base-uri 'none'; frame-ancestors 'none'";

/// Same sandbox CSP for `/artifacts/{id}/embed`, frameable by the PWA, Desktop and
/// Remote Host UIs (`frame-ancestors *`). Still omits `allow-same-origin`.
pub const HTML_EMBED_CSP: &str = "sandbox allow-scripts allow-forms allow-popups \
     allow-popups-to-escape-sandbox; base-uri 'none'; frame-ancestors *";

/// Content Security Policy for server-rendered Markdown artifacts (script-free).
pub const MARKDOWN_DIRECT_CSP: &str = "sandbox allow-popups allow-popups-to-escape-sandbox; \
     default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; \
     base-uri 'none'; frame-ancestors 'none'";

/// Same script-free sandbox CSP for `/artifacts/{id}/embed`.
pub const MARKDOWN_EMBED_CSP: &str = "sandbox allow-popups allow-popups-to-escape-sandbox; \
     default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; \
     base-uri 'none'; frame-ancestors *";

/// Content Security Policy for direct image responses.
pub const IMAGE_DIRECT_CSP: &str =
    "default-src 'none'; img-src 'self'; sandbox; frame-ancestors 'none'";

/// Content Security Policy for direct video responses (Range-capable).
pub const VIDEO_DIRECT_CSP: &str =
    "default-src 'none'; media-src 'self'; sandbox; frame-ancestors 'none'";

/// Content Security Policy for download-only file responses.
pub const FILE_CSP: &str = "default-src 'none'; sandbox; frame-ancestors 'none'";

/// Picks the CSP header for a direct or embedded artifact response.
pub fn csp_for(kind: ArtifactKind, embed: bool) -> &'static str {
    match (kind, embed) {
        (ArtifactKind::Html, false) => HTML_DIRECT_CSP,
        (ArtifactKind::Html, true) => HTML_EMBED_CSP,
        (ArtifactKind::Markdown, false) => MARKDOWN_DIRECT_CSP,
        (ArtifactKind::Markdown, true) => MARKDOWN_EMBED_CSP,
        (ArtifactKind::Image, _) => IMAGE_DIRECT_CSP,
        (ArtifactKind::Video, _) => VIDEO_DIRECT_CSP,
        (ArtifactKind::File, _) => FILE_CSP,
    }
}

/// Length of the hex artifact identifier (128 bits).
pub const ARTIFACT_ID_LEN: usize = 32;
/// Extensions allowed for stored artifact files (`<id>.<ext>`).
pub const ALLOWED_EXTENSIONS: &[&str] = &[
    "html", "md", "png", "jpg", "webp", "gif", "mp4", "webm", "bin",
];

pub const MAX_TITLE_LEN: usize = 200;
pub const MAX_AGENT_LEN: usize = 64;
pub const MAX_SESSION_ID_LEN: usize = 128;
pub const MAX_SESSION_TITLE_LEN: usize = 200;
pub const MAX_ROOM_ID_LEN: usize = 128;
pub const MAX_ROOM_TITLE_LEN: usize = 200;
pub const MAX_EXTERNAL_SESSION_ID_LEN: usize = 128;
pub const MAX_ORIGINAL_FILENAME_LEN: usize = 200;

/// Head bytes retained by the spool for magic-byte sniffing at commit time.
const HEAD_SNIFF_BYTES: usize = 64;

/// Errors from artifact storage, validation and safe reads.
#[derive(Debug)]
pub enum ArtifactError {
    /// Caller supplied invalid metadata or content.
    Invalid(String),
    /// Content exceeded the limit configured for its kind.
    TooLarge { limit: u64 },
    /// No artifact exists (or the id/filename pair is not safe to read).
    NotFound,
    /// Filesystem failure.
    Io(std::io::Error),
}

impl std::fmt::Display for ArtifactError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(message) => write!(f, "{message}"),
            Self::TooLarge { limit } => {
                write!(f, "artifact exceeds maximum size of {limit} bytes")
            }
            Self::NotFound => write!(f, "artifact not found"),
            Self::Io(error) => write!(f, "artifact storage error: {error}"),
        }
    }
}

impl std::error::Error for ArtifactError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            _ => None,
        }
    }
}

impl From<std::io::Error> for ArtifactError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}

/// Per-kind upload limits derived from [`ArtifactsConfig`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArtifactLimits {
    pub max_text_bytes: u64,
    pub max_image_bytes: u64,
    pub max_video_bytes: u64,
    pub max_file_bytes: u64,
}

impl Default for ArtifactLimits {
    fn default() -> Self {
        Self::from(&ArtifactsConfig::default())
    }
}

impl From<&ArtifactsConfig> for ArtifactLimits {
    fn from(cfg: &ArtifactsConfig) -> Self {
        Self {
            max_text_bytes: cfg.max_text_bytes,
            max_image_bytes: cfg.max_image_bytes,
            max_video_bytes: cfg.max_video_bytes,
            max_file_bytes: cfg.max_file_bytes,
        }
    }
}

impl ArtifactLimits {
    pub fn max_for(&self, kind: ArtifactKind) -> u64 {
        match kind {
            ArtifactKind::Html | ArtifactKind::Markdown => self.max_text_bytes,
            ArtifactKind::Image => self.max_image_bytes,
            ArtifactKind::Video => self.max_video_bytes,
            ArtifactKind::File => self.max_file_bytes,
        }
    }

    pub fn max_any(&self) -> u64 {
        self.max_text_bytes
            .max(self.max_image_bytes)
            .max(self.max_video_bytes)
            .max(self.max_file_bytes)
    }
}

/// Directory where a Leash home stores artifact files.
pub fn artifacts_dir(leash_home: &Path) -> PathBuf {
    leash_home.join("artifacts")
}

/// Relative capability URL path for an artifact.
pub fn artifact_url_path(id: &str) -> String {
    format!("/artifacts/{id}")
}

/// Generates a random 128-bit artifact identifier as 32 lowercase hex characters.
pub fn generate_artifact_id() -> String {
    let mut bytes = [0u8; 16];
    OsRng.fill_bytes(&mut bytes);
    hex_lower(&bytes)
}

/// Returns whether `id` is a valid 32-character lowercase hex artifact identifier.
pub fn is_valid_artifact_id(id: &str) -> bool {
    id.len() == ARTIFACT_ID_LEN
        && id
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

/// Formats an epoch-millisecond timestamp as RFC 3339 UTC seconds.
pub fn format_created_at(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Secs, true))
        .unwrap_or_else(|| ms.to_string())
}

fn truncate_clean(value: &str, max_len: usize) -> String {
    value
        .chars()
        .filter(|ch| !ch.is_control())
        .take(max_len)
        .collect::<String>()
        .trim()
        .to_owned()
}

/// Normalizes a required metadata field (non-empty, no control characters, length capped).
pub fn normalize_required(field: &str, raw: &str, max_len: usize) -> Result<String, ArtifactError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ArtifactError::Invalid(format!("{field} must not be empty")));
    }
    if trimmed.chars().any(|ch| ch.is_control()) {
        return Err(ArtifactError::Invalid(format!(
            "{field} must not contain control characters"
        )));
    }
    if trimmed.chars().count() > max_len {
        return Err(ArtifactError::Invalid(format!(
            "{field} must be at most {max_len} characters"
        )));
    }
    Ok(trimmed.to_owned())
}

/// Normalizes an optional metadata field (`None` when blank).
pub fn normalize_optional(
    field: &str,
    raw: Option<&str>,
    max_len: usize,
) -> Result<Option<String>, ArtifactError> {
    let Some(trimmed) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if trimmed.chars().any(|ch| ch.is_control()) {
        return Err(ArtifactError::Invalid(format!(
            "{field} must not contain control characters"
        )));
    }
    if trimmed.chars().count() > max_len {
        return Err(ArtifactError::Invalid(format!(
            "{field} must be at most {max_len} characters"
        )));
    }
    Ok(Some(trimmed.to_owned()))
}

/// Strips path separators, control characters and quotes from an original filename,
/// keeping only the basename (if any).
pub fn normalize_original_filename(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let basename = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed).trim();
    if basename.is_empty() || basename == "." || basename == ".." {
        return None;
    }
    let cleaned: String = basename
        .chars()
        .filter(|ch| !ch.is_control() && *ch != '"')
        .collect();
    let cleaned = cleaned.trim();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        return None;
    }
    let limited: String = cleaned.chars().take(MAX_ORIGINAL_FILENAME_LEN).collect();
    let limited = limited.trim();
    (!limited.is_empty()).then(|| limited.to_owned())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageFormat {
    Png,
    Jpeg,
    Webp,
    Gif,
}

impl ImageFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpg",
            Self::Webp => "webp",
            Self::Gif => "gif",
        }
    }

    pub fn mime_type(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Webp => "image/webp",
            Self::Gif => "image/gif",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VideoFormat {
    Mp4,
    Webm,
}

impl VideoFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Mp4 => "mp4",
            Self::Webm => "webm",
        }
    }

    pub fn mime_type(self) -> &'static str {
        match self {
            Self::Mp4 => "video/mp4",
            Self::Webm => "video/webm",
        }
    }
}

/// Detects PNG, JPEG, WebP or GIF from magic bytes. SVG is deliberately not an image.
pub fn detect_image_format(bytes: &[u8]) -> Option<ImageFormat> {
    const PNG: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    const JPEG: &[u8] = &[0xFF, 0xD8, 0xFF];
    if bytes.starts_with(PNG) {
        return Some(ImageFormat::Png);
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some(ImageFormat::Gif);
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(ImageFormat::Webp);
    }
    if bytes.starts_with(JPEG) {
        return Some(ImageFormat::Jpeg);
    }
    None
}

/// Detects MP4 (`ftyp` box) or WebM (EBML header) from magic bytes.
pub fn detect_video_format(bytes: &[u8]) -> Option<VideoFormat> {
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        return Some(VideoFormat::Mp4);
    }
    if bytes.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        return Some(VideoFormat::Webm);
    }
    None
}

/// Infers a kind from a filename extension when the caller omitted one.
///
/// `.svg` (and any other non-media extension) is `File`, never `Image`, so SVG is only
/// ever served as an `application/octet-stream` attachment.
pub fn infer_kind_from_filename(filename: &str) -> Option<ArtifactKind> {
    let ext = Path::new(filename)
        .extension()
        .and_then(|value| value.to_str())?
        .to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" => Some(ArtifactKind::Html),
        "md" | "markdown" => Some(ArtifactKind::Markdown),
        "png" | "jpg" | "jpeg" | "webp" | "gif" => Some(ArtifactKind::Image),
        "mp4" | "webm" => Some(ArtifactKind::Video),
        // Everything else, including `svg`, `pdf`, `zip`, `csv`, `txt`, is a download-only file.
        _ => Some(ArtifactKind::File),
    }
}

fn looks_like_html(head: &[u8]) -> bool {
    let text = String::from_utf8_lossy(head);
    let trimmed = text.trim_start_matches('\u{feff}').trim_start();
    let lower = trimmed.to_ascii_lowercase();
    lower.starts_with("<!doctype html") || lower.starts_with("<html")
}

/// Sniffs a kind from the leading content bytes when neither kind nor filename was given.
pub fn sniff_content_kind(head: &[u8]) -> Option<ArtifactKind> {
    if detect_image_format(head).is_some() {
        return Some(ArtifactKind::Image);
    }
    if detect_video_format(head).is_some() {
        return Some(ArtifactKind::Video);
    }
    if looks_like_html(head) {
        return Some(ArtifactKind::Html);
    }
    None
}

fn extract_markdown_title(markdown: &str) -> Option<String> {
    markdown.lines().find_map(|line| {
        let trimmed = line.trim();
        let heading = trimmed.strip_prefix("# ")?.trim();
        if heading.is_empty() {
            return None;
        }
        let cleaned = truncate_clean(heading, MAX_TITLE_LEN);
        (!cleaned.is_empty()).then_some(cleaned)
    })
}

fn extract_html_title(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let start = lower.find("<title")?;
    let after_tag = lower[start..].find('>')? + start + 1;
    let end = lower[after_tag..].find("</title>")? + after_tag;
    let raw = html.get(after_tag..end)?;
    let collapsed: String = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let cleaned = truncate_clean(&collapsed, MAX_TITLE_LEN);
    (!cleaned.is_empty()).then_some(cleaned)
}

/// Resolves the artifact title: explicit title → Markdown `# ` heading / HTML `<title>`
/// → original filename stem → `"Untitled artifact"`.
pub fn resolve_title(
    explicit: Option<&str>,
    kind: ArtifactKind,
    content: Option<&str>,
    original_filename: Option<&str>,
) -> String {
    if let Some(title) = explicit {
        let cleaned = truncate_clean(title.trim(), MAX_TITLE_LEN);
        if !cleaned.is_empty() {
            return cleaned;
        }
    }
    let from_content = match (kind, content) {
        (ArtifactKind::Markdown, Some(text)) => extract_markdown_title(text),
        (ArtifactKind::Html, Some(text)) => extract_html_title(text),
        _ => None,
    };
    if let Some(title) = from_content {
        return title;
    }
    if let Some(name) = original_filename
        && let Some(stem) = Path::new(name).file_stem().and_then(|value| value.to_str())
    {
        let cleaned = truncate_clean(stem.trim(), MAX_TITLE_LEN);
        if !cleaned.is_empty() {
            return cleaned;
        }
    }
    "Untitled artifact".to_owned()
}

/// Metadata of an artifact whose file has been atomically placed in the artifacts directory.
#[derive(Debug, Clone)]
pub struct StagedArtifact {
    pub id: String,
    pub title: String,
    pub kind: ArtifactKind,
    pub mime_type: String,
    /// Server-generated filename `<id>.<ext>`.
    pub filename: String,
    pub original_filename: Option<String>,
    pub size_bytes: i64,
    pub sha256: String,
    /// Final on-disk path inside the artifacts directory.
    pub path: PathBuf,
}

impl StagedArtifact {
    /// Best-effort removal of the stored file (for rolling back a failed DB insert).
    pub fn remove_file(&self) {
        match fs::remove_file(&self.path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                tracing::warn!(
                    %error,
                    artifact_id = %self.id,
                    path = %self.path.display(),
                    "could not remove artifact file"
                );
            }
        }
    }
}

/// Streaming writer that validates and stores one artifact atomically.
///
/// Chunks are written to a temp file `.tmp-<rand>` inside the artifacts directory while
/// counting bytes against the limit of the artifact's kind and hashing with SHA-256.
/// Dropping an uncommitted spool removes the temp file.
pub struct ArtifactSpool {
    dir: PathBuf,
    tmp_path: PathBuf,
    file: Option<File>,
    hasher: Sha256,
    bytes: u64,
    limits: ArtifactLimits,
    provisional_kind: Option<ArtifactKind>,
    limit: u64,
    head: Vec<u8>,
    original_filename: Option<String>,
    finished: bool,
    failed: bool,
}

impl ArtifactSpool {
    /// Creates a temp spool in `dir`.
    ///
    /// `kind` wins when provided; otherwise the provisional kind comes from the filename
    /// extension, or content sniffing happens at commit time while enforcing the largest
    /// configured limit.
    pub fn new(
        dir: &Path,
        kind: Option<ArtifactKind>,
        filename: Option<&str>,
        limits: &ArtifactLimits,
    ) -> Result<Self, ArtifactError> {
        let original_filename = normalize_original_filename(filename);
        let provisional_kind = kind.or_else(|| {
            original_filename
                .as_deref()
                .and_then(infer_kind_from_filename)
        });
        let limit = match provisional_kind {
            Some(kind) => limits.max_for(kind),
            None => limits.max_any(),
        };
        ensure_dir(dir)?;
        let tmp_path = dir.join(format!(".tmp-{}", generate_artifact_id()));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(&tmp_path)?;
        Ok(Self {
            dir: dir.to_path_buf(),
            tmp_path,
            file: Some(file),
            hasher: Sha256::new(),
            bytes: 0,
            limits: limits.clone(),
            provisional_kind,
            limit,
            head: Vec::new(),
            original_filename,
            finished: false,
            failed: false,
        })
    }

    /// Current number of bytes written to the spool.
    pub fn bytes_written(&self) -> u64 {
        self.bytes
    }

    /// The provisional kind (explicit or filename-derived), if known before commit.
    pub fn provisional_kind(&self) -> Option<ArtifactKind> {
        self.provisional_kind
    }

    /// Writes a chunk, enforcing the size limit as bytes stream in.
    pub fn write_chunk(&mut self, chunk: &[u8]) -> Result<(), ArtifactError> {
        if self.finished {
            return Err(ArtifactError::Invalid(
                "artifact spool already finished".into(),
            ));
        }
        if chunk.is_empty() {
            return Ok(());
        }
        let new_total = self.bytes.saturating_add(chunk.len() as u64);
        if new_total > self.limit {
            self.failed = true;
            return Err(ArtifactError::TooLarge { limit: self.limit });
        }
        let Some(file) = self.file.as_mut() else {
            self.failed = true;
            return Err(ArtifactError::Invalid(
                "artifact spool already finished".into(),
            ));
        };
        if let Err(error) = file.write_all(chunk) {
            self.failed = true;
            return Err(ArtifactError::Io(error));
        }
        self.hasher.update(chunk);
        if self.head.len() < HEAD_SNIFF_BYTES {
            let take = (HEAD_SNIFF_BYTES - self.head.len()).min(chunk.len());
            self.head.extend_from_slice(&chunk[..take]);
        }
        self.bytes = new_total;
        Ok(())
    }

    /// Validates the streamed content, renames the temp file to `<id>.<ext>` (`0640`) and
    /// returns the artifact metadata. Any error removes the temp file.
    pub fn commit(mut self, explicit_title: Option<&str>) -> Result<StagedArtifact, ArtifactError> {
        if self.failed {
            return Err(ArtifactError::Invalid("artifact upload failed".into()));
        }
        if self.bytes == 0 {
            return Err(ArtifactError::Invalid(
                "artifact content must not be empty".into(),
            ));
        }
        if let Some(mut file) = self.file.take() {
            file.flush()?;
            file.sync_all()?;
        }
        let kind = match self.provisional_kind {
            Some(kind) => kind,
            None => sniff_content_kind(&self.head).unwrap_or(ArtifactKind::File),
        };
        let limit = self.limits.max_for(kind);
        if self.bytes > limit {
            return Err(ArtifactError::TooLarge { limit });
        }

        let mut text_content: Option<String> = None;
        let (extension, mime_type): (&'static str, &'static str) = match kind {
            ArtifactKind::Html | ArtifactKind::Markdown => {
                let bytes = fs::read(&self.tmp_path)?;
                let text = String::from_utf8(bytes).map_err(|_| {
                    ArtifactError::Invalid("artifact content must be valid UTF-8".into())
                })?;
                if text.trim().is_empty() {
                    return Err(ArtifactError::Invalid(
                        "artifact content must not be blank".into(),
                    ));
                }
                text_content = Some(text);
                match kind {
                    ArtifactKind::Html => ("html", "text/html; charset=utf-8"),
                    ArtifactKind::Markdown => ("md", "text/html; charset=utf-8"),
                    _ => unreachable!(),
                }
            }
            ArtifactKind::Image => {
                let format = detect_image_format(&self.head).ok_or_else(|| {
                    ArtifactError::Invalid("image artifact must be PNG, JPEG, WebP or GIF".into())
                })?;
                (format.extension(), format.mime_type())
            }
            ArtifactKind::Video => {
                let format = detect_video_format(&self.head).ok_or_else(|| {
                    ArtifactError::Invalid("video artifact must be MP4 or WebM".into())
                })?;
                (format.extension(), format.mime_type())
            }
            ArtifactKind::File => ("bin", "application/octet-stream"),
        };

        let title = resolve_title(
            explicit_title,
            kind,
            text_content.as_deref(),
            self.original_filename.as_deref(),
        );
        let id = generate_artifact_id();
        let filename = format!("{id}.{extension}");
        let final_path = self.dir.join(&filename);
        set_mode(&self.tmp_path, 0o640)?;
        fs::rename(&self.tmp_path, &final_path)?;
        self.finished = true;

        let hasher = std::mem::replace(&mut self.hasher, Sha256::new());
        let sha256 = hex_lower(&hasher.finalize());
        let size_bytes = i64::try_from(self.bytes).map_err(|_| ArtifactError::TooLarge {
            limit: self.limits.max_any(),
        })?;
        Ok(StagedArtifact {
            id,
            title,
            kind,
            mime_type: mime_type.to_owned(),
            filename,
            original_filename: self.original_filename.clone(),
            size_bytes,
            sha256,
            path: final_path,
        })
    }

    /// Removes the temp file without storing anything.
    pub fn abort(mut self) {
        self.finished = true;
        let _ = fs::remove_file(&self.tmp_path);
    }
}

impl Drop for ArtifactSpool {
    fn drop(&mut self) {
        if !self.finished {
            let _ = fs::remove_file(&self.tmp_path);
        }
    }
}

/// Convenience wrapper: spools `bytes` in one call and commits them.
pub fn store_artifact_bytes(
    dir: &Path,
    bytes: &[u8],
    kind: Option<ArtifactKind>,
    title: Option<&str>,
    filename: Option<&str>,
    limits: &ArtifactLimits,
) -> Result<StagedArtifact, ArtifactError> {
    let mut spool = ArtifactSpool::new(dir, kind, filename, limits)?;
    if let Err(error) = spool.write_chunk(bytes) {
        spool.abort();
        return Err(error);
    }
    spool.commit(title)
}

fn ensure_dir(dir: &Path) -> Result<(), ArtifactError> {
    fs::create_dir_all(dir)?;
    set_mode(dir, 0o750)?;
    Ok(())
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) -> Result<(), ArtifactError> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))?;
    Ok(())
}

#[cfg(not(unix))]
fn set_mode(_path: &Path, _mode: u32) -> Result<(), ArtifactError> {
    Ok(())
}

/// Returns whether `filename` is exactly `<id>.<allowed-ext>` for a valid `id`.
pub fn artifact_filename_matches_id(id: &str, filename: &str) -> bool {
    if !is_valid_artifact_id(id) {
        return false;
    }
    let Some((stem, ext)) = filename.split_once('.') else {
        return false;
    };
    stem == id
        && ALLOWED_EXTENSIONS.contains(&ext)
        && !filename.contains('/')
        && !filename.contains('\\')
}

/// Resolves and validates the on-disk path for an artifact row.
///
/// Rejects invalid ids, filenames that do not match `<id>.<allowed-ext>`, missing files,
/// symlinks and non-regular files.
pub fn artifact_file_path(
    dir: &Path,
    id: &str,
    expected_filename: &str,
) -> Result<PathBuf, ArtifactError> {
    if !artifact_filename_matches_id(id, expected_filename) {
        return Err(ArtifactError::NotFound);
    }
    let path = dir.join(expected_filename);
    let metadata = match fs::symlink_metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(ArtifactError::NotFound);
        }
        Err(error) => return Err(ArtifactError::Io(error)),
    };
    // `symlink_metadata` does not follow links, so a symlink is not a regular file here.
    if !metadata.file_type().is_file() {
        return Err(ArtifactError::NotFound);
    }
    Ok(path)
}

/// Opens an artifact file safely, returning the handle and its byte length.
pub fn open_artifact_file(
    dir: &Path,
    id: &str,
    expected_filename: &str,
) -> Result<(File, u64), ArtifactError> {
    let path = artifact_file_path(dir, id, expected_filename)?;
    let file = File::open(&path)?;
    let metadata = file.metadata()?;
    if !metadata.file_type().is_file() {
        return Err(ArtifactError::NotFound);
    }
    Ok((file, metadata.len()))
}

/// Reads the full artifact bytes after validating the id/filename pair and file type.
pub fn read_artifact_bytes(
    dir: &Path,
    id: &str,
    expected_filename: &str,
) -> Result<Vec<u8>, ArtifactError> {
    let (mut file, _) = open_artifact_file(dir, id, expected_filename)?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf)?;
    Ok(buf)
}

/// Reads a stored UTF-8 text artifact (HTML or Markdown).
pub fn read_text_artifact(
    dir: &Path,
    id: &str,
    expected_filename: &str,
) -> Result<String, ArtifactError> {
    let bytes = read_artifact_bytes(dir, id, expected_filename)?;
    String::from_utf8(bytes)
        .map_err(|_| ArtifactError::Invalid("stored artifact is not valid UTF-8".into()))
}

fn rfc5987_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let is_attr_char = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'!' | b'#' | b'$' | b'&' | b'+' | b'-' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~'
            );
        if is_attr_char {
            out.push(byte as char);
        } else {
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

fn sanitize_disposition_name(raw: &str) -> String {
    let basename = raw.rsplit(['/', '\\']).next().unwrap_or(raw);
    let cleaned: String = basename
        .chars()
        .filter(|ch| !ch.is_control() && *ch != '"' && *ch != '\\' && *ch != '/' && *ch != ';')
        .collect();
    let limited: String = cleaned
        .trim()
        .chars()
        .take(MAX_ORIGINAL_FILENAME_LEN)
        .collect();
    let limited = limited.trim().trim_matches('.').trim();
    limited.to_owned()
}

/// Builds a safe `Content-Disposition: attachment` header value with an ASCII fallback
/// `filename="..."` plus RFC 5987 `filename*=UTF-8''...`.
///
/// CR/LF, control characters, quotes and path separators are stripped from the name.
pub fn build_content_disposition(original_filename: Option<&str>, fallback: &str) -> String {
    let name = original_filename
        .map(sanitize_disposition_name)
        .filter(|name| !name.is_empty())
        .or_else(|| {
            let sanitized = sanitize_disposition_name(fallback);
            (!sanitized.is_empty()).then_some(sanitized)
        })
        .unwrap_or_else(|| "artifact".to_owned());
    let ascii: String = name
        .chars()
        .map(|ch| {
            if ch.is_ascii() && !ch.is_ascii_control() && ch != '"' && ch != '\\' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let ascii = if ascii.trim().is_empty() {
        "artifact".to_owned()
    } else {
        ascii
    };
    format!(
        "attachment; filename=\"{ascii}\"; filename*=UTF-8''{}",
        rfc5987_encode(&name)
    )
}

/// Escapes text for safe HTML text/attribute inclusion.
pub fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static NEXT_TMP: AtomicUsize = AtomicUsize::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "leash-artifacts-test-{}-{}",
                std::process::id(),
                NEXT_TMP.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    const PNG_BYTES: &[u8] = &[
        0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D',
        b'R',
    ];
    const JPEG_BYTES: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F'];
    const GIF_BYTES: &[u8] = b"GIF89a\x01\x00\x01\x00";
    const WEBP_BYTES: &[u8] = b"RIFF\x24\x00\x00\x00WEBPVP8 ";
    const MP4_BYTES: &[u8] = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00";
    const WEBM_BYTES: &[u8] = &[0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81];

    #[test]
    fn generates_and_validates_128_bit_ids() {
        let a = generate_artifact_id();
        let b = generate_artifact_id();
        assert_eq!(a.len(), 32);
        assert_ne!(a, b);
        assert!(is_valid_artifact_id(&a));
        assert!(is_valid_artifact_id(&b));
        assert!(!is_valid_artifact_id(&a.to_uppercase()));
        assert!(!is_valid_artifact_id(&a[..31]));
        assert!(!is_valid_artifact_id(&format!("{a}0")));
        assert!(!is_valid_artifact_id("g0000000000000000000000000000000"));
        assert!(!is_valid_artifact_id("../artifacts"));
        assert!(!is_valid_artifact_id(""));
    }

    #[test]
    fn stores_html_with_inferred_title_hash_permissions_and_atomic_filename() {
        let tmp = TempDir::new();
        let dir = artifacts_dir(&tmp.0);
        let limits = ArtifactLimits::default();
        let html = "<!doctype html><html><head><title>  Migration\n Report </title></head><body>Hi</body></html>";
        let staged = store_artifact_bytes(
            &dir,
            html.as_bytes(),
            Some(ArtifactKind::Html),
            None,
            Some("/tmp/whatever/report.html"),
            &limits,
        )
        .unwrap();

        assert!(is_valid_artifact_id(&staged.id));
        assert_eq!(staged.title, "Migration Report");
        assert_eq!(staged.kind, ArtifactKind::Html);
        assert_eq!(staged.mime_type, "text/html; charset=utf-8");
        assert_eq!(staged.filename, format!("{}.html", staged.id));
        assert_eq!(staged.original_filename.as_deref(), Some("report.html"));
        assert_eq!(staged.size_bytes, html.len() as i64);

        let expected_sha = hex_lower(&Sha256::digest(html.as_bytes()));
        assert_eq!(staged.sha256, expected_sha);

        let metadata = fs::metadata(&staged.path).unwrap();
        assert!(metadata.is_file());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(metadata.permissions().mode() & 0o777, 0o640);
            let dir_meta = fs::metadata(&dir).unwrap();
            assert_eq!(dir_meta.permissions().mode() & 0o777, 0o750);
        }

        // Exactly one real file and no leftover temp files.
        let names: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names, vec![staged.filename.clone()]);

        let read = read_text_artifact(&dir, &staged.id, &staged.filename).unwrap();
        assert_eq!(read, html);
    }

    #[test]
    fn infers_titles_from_markdown_heading_filename_stem_and_fallback() {
        let tmp = TempDir::new();
        let dir = artifacts_dir(&tmp.0);
        let limits = ArtifactLimits::default();

        let md = store_artifact_bytes(
            &dir,
            b"intro\n\n# Quick Notes\n\nBody",
            Some(ArtifactKind::Markdown),
            None,
            Some("notes.md"),
            &limits,
        )
        .unwrap();
        assert_eq!(md.title, "Quick Notes");
        assert_eq!(md.filename, format!("{}.md", md.id));
        assert_eq!(md.kind, ArtifactKind::Markdown);
        assert_eq!(md.mime_type, "text/html; charset=utf-8");

        // Explicit title wins over content.
        let explicit = store_artifact_bytes(
            &dir,
            b"# Ignored\n\nBody",
            Some(ArtifactKind::Markdown),
            Some("Chosen Title"),
            Some("notes.md"),
            &limits,
        )
        .unwrap();
        assert_eq!(explicit.title, "Chosen Title");

        // Filename stem when no heading.
        let from_name = store_artifact_bytes(
            &dir,
            b"no heading here",
            Some(ArtifactKind::Markdown),
            None,
            Some("/some/dir/deep-dive.md"),
            &limits,
        )
        .unwrap();
        assert_eq!(from_name.title, "deep-dive");

        // Untitled fallback when neither title, heading nor filename exists.
        let untitled = store_artifact_bytes(
            &dir,
            b"plain text without heading",
            Some(ArtifactKind::Markdown),
            None,
            None,
            &limits,
        )
        .unwrap();
        assert_eq!(untitled.title, "Untitled artifact");

        // Filename stem fallback for images and files too.
        let img = store_artifact_bytes(
            &dir,
            PNG_BYTES,
            Some(ArtifactKind::Image),
            None,
            Some("chart.png"),
            &limits,
        )
        .unwrap();
        assert_eq!(img.title, "chart");
        assert_eq!(img.mime_type, "image/png");
        assert_eq!(img.filename, format!("{}.png", img.id));
    }

    #[test]
    fn validates_image_and_video_magic_bytes() {
        let tmp = TempDir::new();
        let dir = artifacts_dir(&tmp.0);
        let limits = ArtifactLimits::default();

        for (bytes, ext, mime) in [
            (PNG_BYTES, "png", "image/png"),
            (JPEG_BYTES, "jpg", "image/jpeg"),
            (GIF_BYTES, "gif", "image/gif"),
            (WEBP_BYTES, "webp", "image/webp"),
        ] {
            let staged = store_artifact_bytes(
                &dir,
                bytes,
                Some(ArtifactKind::Image),
                Some("img"),
                None,
                &limits,
            )
            .unwrap();
            assert_eq!(staged.filename, format!("{}.{ext}", staged.id));
            assert_eq!(staged.mime_type, mime);
        }

        for (bytes, ext, mime) in [
            (MP4_BYTES, "mp4", "video/mp4"),
            (WEBM_BYTES, "webm", "video/webm"),
        ] {
            let staged = store_artifact_bytes(
                &dir,
                bytes,
                Some(ArtifactKind::Video),
                Some("clip"),
                None,
                &limits,
            )
            .unwrap();
            assert_eq!(staged.filename, format!("{}.{ext}", staged.id));
            assert_eq!(staged.mime_type, mime);
        }

        // Garbage rejected for image and video kinds.
        assert!(matches!(
            store_artifact_bytes(
                &dir,
                b"not an image",
                Some(ArtifactKind::Image),
                None,
                None,
                &limits
            ),
            Err(ArtifactError::Invalid(_))
        ));
        assert!(matches!(
            store_artifact_bytes(
                &dir,
                b"not a video",
                Some(ArtifactKind::Video),
                None,
                None,
                &limits
            ),
            Err(ArtifactError::Invalid(_))
        ));
    }

    #[test]
    fn svg_is_forced_to_file_and_never_an_inline_image() {
        let tmp = TempDir::new();
        let dir = artifacts_dir(&tmp.0);
        let limits = ArtifactLimits::default();
        let svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>";

        // `.svg` filename without explicit kind → File.
        let by_name =
            store_artifact_bytes(&dir, svg, None, None, Some("diagram.svg"), &limits).unwrap();
        assert_eq!(by_name.kind, ArtifactKind::File);
        assert_eq!(by_name.mime_type, "application/octet-stream");
        assert_eq!(by_name.filename, format!("{}.bin", by_name.id));
        assert_eq!(by_name.title, "diagram");

        // Explicit Image kind with SVG bytes is rejected.
        assert!(matches!(
            store_artifact_bytes(
                &dir,
                svg,
                Some(ArtifactKind::Image),
                None,
                Some("x.svg"),
                &limits
            ),
            Err(ArtifactError::Invalid(_))
        ));

        // Unknown filename/kind SVG content sniffs as File (never Html or Image).
        let sniffed = store_artifact_bytes(&dir, svg, None, None, None, &limits).unwrap();
        assert_eq!(sniffed.kind, ArtifactKind::File);
        assert_eq!(sniffed.mime_type, "application/octet-stream");

        // `.SVG` uppercase is still File.
        let upper = store_artifact_bytes(&dir, svg, None, None, Some("LOGO.SVG"), &limits).unwrap();
        assert_eq!(upper.kind, ArtifactKind::File);
    }

    #[test]
    fn rejects_empty_blank_and_invalid_utf8_text() {
        let tmp = TempDir::new();
        let dir = artifacts_dir(&tmp.0);
        let limits = ArtifactLimits::default();

        assert!(matches!(
            store_artifact_bytes(&dir, b"", Some(ArtifactKind::Html), None, None, &limits),
            Err(ArtifactError::Invalid(_))
        ));
        assert!(matches!(
            store_artifact_bytes(
                &dir,
                b"  \n\t ",
                Some(ArtifactKind::Markdown),
                None,
                None,
                &limits
            ),
            Err(ArtifactError::Invalid(_))
        ));
        assert!(matches!(
            store_artifact_bytes(
                &dir,
                &[0xff, 0xfe, 0xfd],
                Some(ArtifactKind::Html),
                None,
                None,
                &limits
            ),
            Err(ArtifactError::Invalid(_))
        ));
        // File accepts arbitrary bytes.
        let file = store_artifact_bytes(
            &dir,
            &[0xff, 0xfe, 0xfd],
            Some(ArtifactKind::File),
            None,
            None,
            &limits,
        )
        .unwrap();
        assert_eq!(file.kind, ArtifactKind::File);
        assert_eq!(file.mime_type, "application/octet-stream");
        // No leftover temp files after failed commits.
        for entry in fs::read_dir(&dir).unwrap() {
            let name = entry.unwrap().file_name().to_string_lossy().to_string();
            assert!(!name.starts_with(".tmp-"), "leaked temp file {name}");
        }
    }

    #[test]
    fn infers_kind_from_content_when_kind_and_filename_are_missing() {
        let tmp = TempDir::new();
        let dir = artifacts_dir(&tmp.0);
        let limits = ArtifactLimits::default();

        let img = store_artifact_bytes(&dir, PNG_BYTES, None, None, None, &limits).unwrap();
        assert_eq!(img.kind, ArtifactKind::Image);
        assert_eq!(img.mime_type, "image/png");
        assert!(img.filename.ends_with(".png"));

        let webm = store_artifact_bytes(&dir, WEBM_BYTES, None, None, None, &limits).unwrap();
        assert_eq!(webm.kind, ArtifactKind::Video);
        assert_eq!(webm.mime_type, "video/webm");

        let html = store_artifact_bytes(
            &dir,
            b"  <!DOCTYPE html><html><title>Sniffed</title></html>",
            None,
            None,
            None,
            &limits,
        )
        .unwrap();
        assert_eq!(html.kind, ArtifactKind::Html);
        assert_eq!(html.title, "Sniffed");

        let opaque =
            store_artifact_bytes(&dir, b"\x00\x01\x02opaque", None, None, None, &limits).unwrap();
        assert_eq!(opaque.kind, ArtifactKind::File);
        assert_eq!(opaque.mime_type, "application/octet-stream");
        assert!(opaque.filename.ends_with(".bin"));

        let md_by_name =
            store_artifact_bytes(&dir, b"# Hi", None, None, Some("notes.md"), &limits).unwrap();
        assert_eq!(md_by_name.kind, ArtifactKind::Markdown);
        assert_eq!(md_by_name.title, "Hi");
    }

    #[test]
    fn enforces_limits_during_stream_and_at_commit_for_sniffed_kinds() {
        let tmp = TempDir::new();
        let dir = artifacts_dir(&tmp.0);
        let limits = ArtifactLimits {
            max_text_bytes: 4,
            max_image_bytes: 10,
            max_video_bytes: 12,
            max_file_bytes: 100,
        };

        // Streaming error for an explicitly known kind.
        let mut spool = ArtifactSpool::new(&dir, Some(ArtifactKind::Html), None, &limits).unwrap();
        spool.write_chunk(b"abc").unwrap();
        let err = spool.write_chunk(b"de").unwrap_err();
        match err {
            ArtifactError::TooLarge { limit } => assert_eq!(limit, 4),
            other => panic!("expected TooLarge, got {other:?}"),
        }
        drop(spool);
        // Temp file cleaned up on drop after a failed stream.
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);

        // Unknown kind streams against the largest limit, then fails at commit against the
        // resolved kind's limit (PNG header is 16 bytes > max_image_bytes 10, < max_file 100).
        let mut spool = ArtifactSpool::new(&dir, None, None, &limits).unwrap();
        spool.write_chunk(PNG_BYTES).unwrap();
        match spool.commit(None) {
            Err(ArtifactError::TooLarge { limit }) => assert_eq!(limit, 10),
            other => panic!("expected TooLarge at commit, got {other:?}"),
        }
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
    }

    #[test]
    fn abort_and_drop_clean_temp_files() {
        let tmp = TempDir::new();
        let dir = artifacts_dir(&tmp.0);
        let limits = ArtifactLimits::default();

        let mut spool = ArtifactSpool::new(&dir, Some(ArtifactKind::Html), None, &limits).unwrap();
        spool.write_chunk(b"<html></html>").unwrap();
        assert_eq!(spool.bytes_written(), 13);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        spool.abort();
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);

        {
            let mut spool =
                ArtifactSpool::new(&dir, Some(ArtifactKind::Markdown), None, &limits).unwrap();
            spool.write_chunk(b"# dropped").unwrap();
        }
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
    }

    #[test]
    fn safe_read_helpers_reject_traversal_symlinks_and_non_regular_files() {
        let tmp = TempDir::new();
        let dir = artifacts_dir(&tmp.0);
        let limits = ArtifactLimits::default();
        let staged = store_artifact_bytes(
            &dir,
            b"<p>ok</p>",
            Some(ArtifactKind::Html),
            Some("ok"),
            None,
            &limits,
        )
        .unwrap();

        // Valid read.
        assert_eq!(
            read_text_artifact(&dir, &staged.id, &staged.filename).unwrap(),
            "<p>ok</p>"
        );

        // Invalid ids / mismatched filenames are rejected.
        assert!(matches!(
            read_artifact_bytes(&dir, "../secret", "secret.html"),
            Err(ArtifactError::NotFound)
        ));
        let other_id = generate_artifact_id();
        assert!(matches!(
            read_artifact_bytes(&dir, &staged.id, &format!("{other_id}.html")),
            Err(ArtifactError::NotFound)
        ));
        assert!(read_artifact_bytes(&dir, &staged.id, &format!("{}.html", staged.id)).is_ok());
        assert!(matches!(
            read_artifact_bytes(&dir, &staged.id, &format!("{}.exe", staged.id)),
            Err(ArtifactError::NotFound)
        ));
        assert!(matches!(
            artifact_file_path(&dir, &staged.id, &format!("../{}.html", staged.id)),
            Err(ArtifactError::NotFound)
        ));

        // Symlink pointing at a real file outside the artifacts dir is rejected.
        let outside = tmp.0.join("outside.html");
        fs::write(&outside, b"<p>secret</p>").unwrap();
        let symlink_id = generate_artifact_id();
        let symlink_name = format!("{symlink_id}.html");
        std::os::unix::fs::symlink(&outside, dir.join(&symlink_name)).unwrap();
        assert!(matches!(
            read_artifact_bytes(&dir, &symlink_id, &symlink_name),
            Err(ArtifactError::NotFound)
        ));

        // Directory masquerading as an artifact file is rejected.
        let dir_id = generate_artifact_id();
        let dir_name = format!("{dir_id}.html");
        fs::create_dir(dir.join(&dir_name)).unwrap();
        assert!(matches!(
            read_artifact_bytes(&dir, &dir_id, &dir_name),
            Err(ArtifactError::NotFound)
        ));

        // Missing file is NotFound.
        let missing_id = generate_artifact_id();
        assert!(matches!(
            read_artifact_bytes(&dir, &missing_id, &format!("{missing_id}.md")),
            Err(ArtifactError::NotFound)
        ));
    }

    #[test]
    fn content_disposition_sanitizes_headers_and_encodes_utf8() {
        let basic = build_content_disposition(Some("report.html"), "abc123.html");
        assert_eq!(
            basic,
            "attachment; filename=\"report.html\"; filename*=UTF-8''report.html"
        );

        // CRLF injection, quotes and path separators are stripped.
        let evil = build_content_disposition(
            Some("evil\r\nX-Injected: yes\"; filename=\"pwn/../../etc/passwd"),
            "fallback.bin",
        );
        assert!(!evil.contains('\r'));
        assert!(!evil.contains('\n'));
        assert!(!evil.contains("X-Injected: yes\""));
        assert!(evil.starts_with("attachment; filename=\""));
        assert!(evil.contains("filename*=UTF-8''"));
        assert!(evil.contains("passwd\"") || evil.contains("filename=\"passwd"));
        assert_eq!(evil.matches('"').count(), 2);

        // Embedded quotes/semicolons/path separators are stripped from the plain filename.
        let quoted = build_content_disposition(Some("a\"b;c.txt"), "fb.bin");
        assert!(!quoted.contains("a\"b"));
        assert!(quoted.contains("filename=\"abc.txt\""));
        let windows_path = build_content_disposition(Some("C:\\Users\\me\\file.zip"), "fb.bin");
        assert!(windows_path.contains("filename=\"file.zip\""));

        // Non-ASCII uses filename*=UTF-8'' with percent-encoding, ASCII fallback stays safe.
        let utf8 = build_content_disposition(Some("relatório final.pdf"), "fb.bin");
        assert!(utf8.contains("filename=\"relat_rio final.pdf\""));
        assert!(utf8.contains("filename*=UTF-8''relat%C3%B3rio%20final.pdf"));

        // Fallback when original is empty/absent.
        let fallback = build_content_disposition(None, "abc.html");
        assert!(fallback.contains("filename=\"abc.html\""));
        let empty_fallback = build_content_disposition(Some("   "), "fb.bin");
        assert!(empty_fallback.contains("filename=\"fb.bin\""));
    }

    #[test]
    fn metadata_helpers_validate_fields() {
        assert_eq!(
            normalize_required("agent", "  claude  ", MAX_AGENT_LEN).unwrap(),
            "claude"
        );
        assert!(normalize_required("agent", "  ", MAX_AGENT_LEN).is_err());
        assert!(normalize_required("agent", "a\nb", MAX_AGENT_LEN).is_err());
        assert!(
            normalize_optional("session_id", Some("  "), MAX_SESSION_ID_LEN)
                .unwrap()
                .is_none()
        );
        assert_eq!(
            normalize_optional("session_id", Some(" s1 "), MAX_SESSION_ID_LEN).unwrap(),
            Some("s1".into())
        );
        assert_eq!(
            normalize_original_filename(Some("/tmp/dir/my \"report\".html")),
            Some("my report.html".into())
        );
        assert_eq!(normalize_original_filename(Some("..")), None);
        assert_eq!(normalize_original_filename(None), None);
    }

    #[test]
    fn csp_constants_never_allow_same_origin_and_embed_allows_framing() {
        for csp in [
            HTML_DIRECT_CSP,
            HTML_EMBED_CSP,
            MARKDOWN_DIRECT_CSP,
            MARKDOWN_EMBED_CSP,
            IMAGE_DIRECT_CSP,
            VIDEO_DIRECT_CSP,
            FILE_CSP,
        ] {
            assert!(!csp.contains("allow-same-origin"));
        }
        assert!(HTML_DIRECT_CSP.contains("allow-scripts"));
        assert!(HTML_DIRECT_CSP.contains("frame-ancestors 'none'"));
        assert!(HTML_EMBED_CSP.contains("frame-ancestors *"));
        assert!(!MARKDOWN_DIRECT_CSP.contains("allow-scripts"));
        assert!(!MARKDOWN_EMBED_CSP.contains("allow-scripts"));
        assert!(MARKDOWN_DIRECT_CSP.contains("default-src 'none'"));
        assert!(MARKDOWN_DIRECT_CSP.contains("frame-ancestors 'none'"));
        assert!(MARKDOWN_EMBED_CSP.contains("frame-ancestors *"));
        assert_eq!(csp_for(ArtifactKind::Html, false), HTML_DIRECT_CSP);
        assert_eq!(csp_for(ArtifactKind::Html, true), HTML_EMBED_CSP);
        assert_eq!(csp_for(ArtifactKind::Markdown, false), MARKDOWN_DIRECT_CSP);
        assert_eq!(csp_for(ArtifactKind::Markdown, true), MARKDOWN_EMBED_CSP);
        assert_eq!(csp_for(ArtifactKind::Video, true), VIDEO_DIRECT_CSP);
    }
}
