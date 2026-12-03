//! Images a tool returned as local files, for the timeline.
//!
//! ACP tool calls carry arbitrary JSON in `raw_input`/`raw_output`; agents and MCP servers often
//! reference screenshots and diagrams by path. The daemon reads those files only from the
//! session's directory, its temporary directory and the user's cache, so a tool result cannot
//! pull unrelated files from the machine into a UI.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use sentinel_protocol::PromptImage;

const MAX_IMAGE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_IMAGES: usize = 4;
const MAX_PATH_CHARS: usize = 4096;
const MAX_DEPTH: usize = 24;

const IMAGE_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif"];

/// Reads the image files referenced by a tool call's input and output.
pub fn from_tool_call(
    input: Option<&serde_json::Value>,
    output: Option<&serde_json::Value>,
    cwd: &str,
    worktree_path: Option<&str>,
) -> Vec<PromptImage> {
    let roots = allowed_roots(cwd, worktree_path);
    let cwd = Path::new(cwd);
    let mut seen = HashSet::new();
    let mut images = Vec::new();
    if let Some(value) = input {
        collect(value, None, cwd, &roots, &mut seen, &mut images, 0);
    }
    if let Some(value) = output {
        collect(value, None, cwd, &roots, &mut seen, &mut images, 0);
    }
    images
}

fn collect(
    value: &serde_json::Value,
    key: Option<&str>,
    cwd: &Path,
    roots: &[PathBuf],
    seen: &mut HashSet<PathBuf>,
    images: &mut Vec<PromptImage>,
    depth: usize,
) {
    if images.len() >= MAX_IMAGES || depth > MAX_DEPTH {
        return;
    }
    match value {
        serde_json::Value::String(raw) => {
            if key.is_some_and(is_image_key)
                && let Some(image) = read_image(raw, cwd, roots, seen)
            {
                images.push(image);
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                collect(item, key, cwd, roots, seen, images, depth + 1);
            }
        }
        serde_json::Value::Object(map) => {
            for (key, item) in map {
                collect(item, Some(key), cwd, roots, seen, images, depth + 1);
            }
        }
        _ => {}
    }
}

fn is_image_key(key: &str) -> bool {
    matches!(
        key.to_ascii_lowercase().as_str(),
        "filename" | "file" | "files" | "path" | "paths" | "image" | "images" | "screenshot"
            | "screenshots" | "artifact" | "artifacts" | "src"
    )
}

fn read_image(
    raw: &str,
    cwd: &Path,
    roots: &[PathBuf],
    seen: &mut HashSet<PathBuf>,
) -> Option<PromptImage> {
    let raw = raw.trim();
    if raw.is_empty() || raw.len() > MAX_PATH_CHARS || raw.contains(['\n', '\r']) {
        return None;
    }
    let raw = raw.strip_prefix("file://").unwrap_or(raw);
    if !looks_like_image(raw) {
        return None;
    }
    let path = expand_home(raw);
    let path = if path.is_absolute() { path } else { cwd.join(path) };
    let path = path.canonicalize().ok()?;
    if !roots.iter().any(|root| path.starts_with(root)) || !seen.insert(path.clone()) {
        return None;
    }
    let metadata = std::fs::metadata(&path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_IMAGE_BYTES {
        return None;
    }
    let bytes = std::fs::read(&path).ok()?;
    let mime = image_mime(&bytes)?;
    Some(PromptImage {
        data_b64: STANDARD.encode(bytes),
        mime_type: mime.to_string(),
        name: path.file_name().and_then(|name| name.to_str()).map(str::to_string),
    })
}

fn looks_like_image(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    let ext = lower.rsplit_once('.').map(|(_, ext)| ext).unwrap_or("");
    IMAGE_EXTENSIONS.contains(&ext)
}

fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

fn expand_home(raw: &str) -> PathBuf {
    if let Some(rest) = raw.strip_prefix("~/")
        && let Some(home) = home_dir()
    {
        return home.join(rest);
    }
    PathBuf::from(raw)
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

fn allowed_roots(cwd: &str, worktree_path: Option<&str>) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for path in std::iter::once(cwd).chain(worktree_path) {
        if let Ok(path) = Path::new(path).canonicalize() {
            roots.push(path);
        }
    }
    if let Ok(path) = std::env::temp_dir().canonicalize() {
        roots.push(path);
    }
    if let Some(home) = home_dir() {
        for sub in [".cache", "Library/Caches"] {
            if let Ok(path) = home.join(sub).canonicalize() {
                roots.push(path);
            }
        }
    }
    if let Some(dir) = std::env::var_os("SENTINEL_HOME")
        && let Ok(path) = Path::new(&dir).canonicalize()
    {
        roots.push(path);
    }
    roots.sort();
    roots.dedup();
    roots
}

#[cfg(test)]
mod tests {
    use super::from_tool_call;
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use serde_json::json;

    const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

    #[test]
    fn reads_an_image_referenced_by_a_tool_call() {
        let dir = std::env::temp_dir().join(format!("sentinel-tool-image-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("shot.png");
        std::fs::write(&path, STANDARD.decode(PNG).unwrap()).unwrap();

        let output = json!({ "metadata": { "toolCalls": [{ "input": { "filename": path } }] } });
        let images = from_tool_call(None, Some(&output), dir.to_str().unwrap(), None);
        assert_eq!(images.len(), 1);
        assert_eq!(images[0].mime_type, "image/png");
        assert_eq!(images[0].name.as_deref(), Some("shot.png"));
        assert_eq!(STANDARD.decode(&images[0].data_b64).unwrap(), STANDARD.decode(PNG).unwrap());

        // The same path in input and output is only attached once.
        let images = from_tool_call(Some(&output), Some(&output), dir.to_str().unwrap(), None);
        assert_eq!(images.len(), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ignores_non_images_and_relative_paths_outside_the_session() {
        let dir = std::env::temp_dir().join(format!("sentinel-tool-image-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let text = dir.join("notes.txt");
        std::fs::write(&text, b"not an image").unwrap();

        let output = json!({ "file": text });
        assert!(from_tool_call(None, Some(&output), "/tmp", None).is_empty());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
