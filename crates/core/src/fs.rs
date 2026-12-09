use std::fs;
use std::path::PathBuf;

use anyhow::{Context, Result, bail};
use sentinel_protocol::{DirEntryInfo, DirListing};

use crate::worktrees::expand_home;

/// Keep a pathological directory from producing a huge HTTP response.
pub const MAX_DIR_ENTRIES: usize = 1000;

fn requested_path(raw: &str) -> Result<PathBuf> {
    let requested = raw.trim();
    if requested.is_empty() {
        bail!("path is required");
    }
    let expanded = expand_home(requested);
    if !expanded.starts_with('/') {
        bail!("path must be absolute or start with ~");
    }
    Ok(PathBuf::from(expanded))
}

pub fn home_dir() -> String {
    std::env::var("HOME")
        .ok()
        .filter(|home| !home.is_empty())
        .unwrap_or_else(|| "/".into())
}

/// The subdirectories of `raw` (or home when blank), with hidden and git flags. Only directories
/// are listed; symlinks are followed, so a linked checkout is browsable.
pub fn list_directories(raw: &str) -> Result<DirListing> {
    let requested = if raw.trim().is_empty() {
        PathBuf::from(home_dir())
    } else {
        requested_path(raw)?
    };
    let path = fs::canonicalize(&requested)
        .with_context(|| format!("cannot open {}", requested.display()))?;
    if !path.is_dir() {
        bail!("not a directory: {}", path.display());
    }

    let mut entries = Vec::new();
    for entry in fs::read_dir(&path).with_context(|| format!("cannot read {}", path.display()))? {
        let entry = entry.with_context(|| format!("cannot read {}", path.display()))?;
        let entry_path = entry.path();
        if !entry_path.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        entries.push(DirEntryInfo {
            hidden: name.starts_with('.'),
            git: entry_path.join(".git").exists(),
            path: entry_path.display().to_string(),
            name,
        });
    }
    entries.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.name.cmp(&b.name))
    });
    let truncated = entries.len() > MAX_DIR_ENTRIES;
    entries.truncate(MAX_DIR_ENTRIES);

    Ok(DirListing {
        path: path.display().to_string(),
        parent: path.parent().map(|p| p.display().to_string()),
        home: home_dir(),
        entries,
        truncated,
    })
}

/// Creates exactly one directory under an existing parent and returns the created path.
pub fn create_directory(raw: &str) -> Result<String> {
    let requested = requested_path(raw)?;
    let name = requested
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty() && *n != "." && *n != "..")
        .ok_or_else(|| anyhow::anyhow!("invalid folder name"))?;
    let parent = requested
        .parent()
        .ok_or_else(|| anyhow::anyhow!("invalid path"))?;
    let parent =
        fs::canonicalize(parent).with_context(|| format!("cannot open {}", parent.display()))?;
    if !parent.is_dir() {
        bail!("not a directory: {}", parent.display());
    }
    let target = parent.join(name);
    fs::create_dir(&target).with_context(|| format!("cannot create {}", target.display()))?;
    Ok(target.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use std::path::Path;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("sentinel-fs-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn lists_only_directories_sorted_and_flagged() {
        let dir = temp_dir();
        fs::create_dir(dir.join("bravo")).unwrap();
        fs::create_dir(dir.join("Alpha")).unwrap();
        fs::create_dir(dir.join(".hidden")).unwrap();
        fs::create_dir_all(dir.join("repo").join(".git")).unwrap();
        fs::write(dir.join("file.txt"), "x").unwrap();
        symlink(dir.join("Alpha"), dir.join("linked")).unwrap();

        let listing = list_directories(&dir.display().to_string()).unwrap();
        let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec![".hidden", "Alpha", "bravo", "linked", "repo"]);
        assert_eq!(
            listing.path,
            fs::canonicalize(&dir).unwrap().display().to_string()
        );
        let parent = fs::canonicalize(dir.parent().unwrap())
            .unwrap()
            .display()
            .to_string();
        assert_eq!(listing.parent.as_deref(), Some(parent.as_str()));
        assert!(listing.home.starts_with('/'));
        assert!(!listing.truncated);
        assert!(
            listing
                .entries
                .iter()
                .find(|e| e.name == ".hidden")
                .unwrap()
                .hidden
        );
        assert!(
            listing
                .entries
                .iter()
                .find(|e| e.name == "repo")
                .unwrap()
                .git
        );
        assert!(
            !listing
                .entries
                .iter()
                .find(|e| e.name == "Alpha")
                .unwrap()
                .git
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn blank_path_lists_home_and_rejects_relative_or_missing_paths() {
        let listing = list_directories("").unwrap();
        assert_eq!(
            listing.path,
            fs::canonicalize(home_dir()).unwrap().display().to_string()
        );

        let dir = temp_dir();
        fs::write(dir.join("file.txt"), "x").unwrap();
        assert!(list_directories("relative").is_err());
        assert!(list_directories(&dir.join("missing").display().to_string()).is_err());
        assert!(list_directories(&dir.join("file.txt").display().to_string()).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn creates_one_directory_under_an_existing_parent() {
        let dir = temp_dir();
        let target = dir.join("new-folder").display().to_string();
        let created = create_directory(&target).unwrap();
        assert!(Path::new(&created).is_dir());
        assert_eq!(
            created,
            fs::canonicalize(&dir)
                .unwrap()
                .join("new-folder")
                .display()
                .to_string()
        );

        assert!(create_directory(&target).is_err());
        assert!(create_directory("").is_err());
        assert!(create_directory("relative/new").is_err());
        assert!(
            create_directory(&dir.join("missing").join("child").display().to_string()).is_err()
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
