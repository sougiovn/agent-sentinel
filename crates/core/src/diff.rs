use std::collections::BTreeMap;
use std::path::Path;
use std::sync::OnceLock;

use anyhow::{Context, Result, bail};
use regex::Regex;
use sentinel_protocol::{
    DiffFileSummary, DiffHunk, DiffLine, DiffScope, FileDiffDetail, SessionDiffSummary,
};
use tokio::process::Command;

const MAX_DIFF_LINES: usize = 4000;

async fn git_output(cwd: &str, args: &[&str]) -> Result<std::process::Output> {
    Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .output()
        .await
        .with_context(|| format!("failed to execute git {:?}", args))
}

async fn current_branch(cwd: &str) -> Option<String> {
    let out = git_output(cwd, &["rev-parse", "--abbrev-ref", "HEAD"]).await.ok()?;
    if !out.status.success() {
        return None;
    }
    let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if name.is_empty() { None } else { Some(name) }
}

async fn resolve_base_ref(cwd: &str, explicit_base: Option<&str>) -> Option<String> {
    if let Some(b) = explicit_base.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(b.to_string());
    }
    for candidate in ["origin/main", "main", "origin/master", "master"] {
        if let Ok(out) = git_output(cwd, &["rev-parse", "--verify", "--quiet", candidate]).await
            && out.status.success()
        {
            return Some(candidate.to_string());
        }
    }
    None
}

fn parse_numstat(raw: &str) -> BTreeMap<String, (u32, u32, bool)> {
    let mut map = BTreeMap::new();
    for line in raw.lines() {
        let mut parts = line.splitn(3, '\t');
        let Some(a) = parts.next() else { continue };
        let Some(d) = parts.next() else { continue };
        let Some(path) = parts.next() else { continue };
        let binary = a == "-" || d == "-";
        let adds = a.parse::<u32>().unwrap_or(0);
        let dels = d.parse::<u32>().unwrap_or(0);
        // Handle rename format like `dir/{old => new}` or `old => new`
        let normalized = if let Some((_, rhs)) = path.split_once(" => ") {
            rhs.trim_end_matches('}').to_string()
        } else {
            path.to_string()
        };
        map.insert(normalized, (adds, dels, binary));
    }
    map
}

fn status_from_xy(x: char, y: char, scope: DiffScope) -> (&'static str, bool, bool) {
    let staged = x != ' ' && x != '?';
    let unstaged = y != ' ' && y != '?';
    if x == '?' && y == '?' {
        return ("untracked", false, true);
    }
    let ch = match scope {
        DiffScope::Staged => x,
        DiffScope::Working => {
            if y != ' ' {
                y
            } else {
                x
            }
        }
        DiffScope::Branch => x,
    };
    let label = match ch {
        'A' => "added",
        'D' => "deleted",
        'R' => "renamed",
        'C' => "copied",
        'M' | 'T' => "modified",
        'U' => "conflicted",
        _ => "modified",
    };
    (label, staged, unstaged)
}

/// Computes file-level diff summary for a directory (`working`, `staged`, or `branch`).
pub async fn diff_summary(
    cwd: &str,
    scope: DiffScope,
    explicit_base: Option<&str>,
) -> Result<SessionDiffSummary> {
    let top = git_output(cwd, &["rev-parse", "--show-toplevel"]).await?;
    if !top.status.success() {
        bail!(
            "`{cwd}` is not a git repository: {}",
            String::from_utf8_lossy(&top.stderr).trim()
        );
    }

    let branch = current_branch(cwd).await;
    let base_ref = resolve_base_ref(cwd, explicit_base).await;

    let mut files: Vec<DiffFileSummary> = Vec::new();

    match scope {
        DiffScope::Branch => {
            let Some(ref base) = base_ref else {
                return Ok(SessionDiffSummary {
                    cwd: cwd.to_string(),
                    scope,
                    branch,
                    base_ref: None,
                    files: Vec::new(),
                    total_additions: 0,
                    total_deletions: 0,
                });
            };
            let range = format!("{base}...HEAD");
            let name_status = git_output(cwd, &["diff", "--name-status", &range]).await?;
            let numstat = git_output(cwd, &["diff", "--numstat", &range]).await?;
            let stats = parse_numstat(&String::from_utf8_lossy(&numstat.stdout));

            for line in String::from_utf8_lossy(&name_status.stdout).lines() {
                let cols: Vec<&str> = line.split('\t').collect();
                if cols.len() < 2 {
                    continue;
                }
                let code = cols[0].chars().next().unwrap_or('M');
                let (old_path, path) = if (code == 'R' || code == 'C') && cols.len() >= 3 {
                    (Some(cols[1].to_string()), cols[2].to_string())
                } else {
                    (None, cols[1].to_string())
                };
                let (additions, deletions, binary) = stats.get(&path).copied().unwrap_or((0, 0, false));
                let status = match code {
                    'A' => "added",
                    'D' => "deleted",
                    'R' => "renamed",
                    'C' => "copied",
                    _ => "modified",
                };
                files.push(DiffFileSummary {
                    path,
                    old_path,
                    status: status.into(),
                    staged: false,
                    unstaged: false,
                    additions,
                    deletions,
                    binary,
                });
            }
        }
        DiffScope::Working | DiffScope::Staged => {
            let porcelain = git_output(cwd, &["status", "--porcelain=v1", "-uall"]).await?;
            let numstat_args: &[&str] = match scope {
                DiffScope::Staged => &["diff", "--cached", "--numstat"],
                DiffScope::Working => &["diff", "--numstat"],
                DiffScope::Branch => unreachable!(),
            };
            let numstat = git_output(cwd, numstat_args).await?;
            let stats = parse_numstat(&String::from_utf8_lossy(&numstat.stdout));

            for line in String::from_utf8_lossy(&porcelain.stdout).lines() {
                if line.len() < 4 {
                    continue;
                }
                let bytes = line.as_bytes();
                let x = bytes[0] as char;
                let y = bytes[1] as char;
                let rest = &line[3..];
                let (old_path, path) = if let Some((a, b)) = rest.split_once(" -> ") {
                    (Some(a.trim_matches('"').to_string()), b.trim_matches('"').to_string())
                } else {
                    (None, rest.trim_matches('"').to_string())
                };

                let (status, staged, unstaged) = status_from_xy(x, y, scope);
                if scope == DiffScope::Staged && !staged {
                    continue;
                }
                if scope == DiffScope::Working && !unstaged && status != "untracked" {
                    continue;
                }

                let (mut additions, deletions, binary) =
                    stats.get(&path).copied().unwrap_or((0, 0, false));
                if status == "untracked" && additions == 0 {
                    if let Ok(content) = std::fs::read(Path::new(cwd).join(&path))
                        && !content.contains(&0)
                    {
                        additions = String::from_utf8_lossy(&content).lines().count() as u32;
                    }
                }

                files.push(DiffFileSummary {
                    path,
                    old_path,
                    status: status.into(),
                    staged,
                    unstaged,
                    additions,
                    deletions,
                    binary,
                });
            }
        }
    }

    files.sort_by(|a, b| a.path.cmp(&b.path));
    let total_additions = files.iter().map(|f| f.additions).sum();
    let total_deletions = files.iter().map(|f| f.deletions).sum();

    Ok(SessionDiffSummary {
        cwd: cwd.to_string(),
        scope,
        branch,
        base_ref,
        files,
        total_additions,
        total_deletions,
    })
}

/// Parses standard unified diff output into structured hunks with dual line numbers.
pub fn parse_unified_diff(raw: &str) -> (Vec<DiffHunk>, bool) {
    static HUNK_RE: OnceLock<Regex> = OnceLock::new();
    let re = HUNK_RE.get_or_init(|| {
        Regex::new(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$").unwrap()
    });

    let mut hunks: Vec<DiffHunk> = Vec::new();
    let mut current: Option<DiffHunk> = None;
    let mut old_ln: u32 = 0;
    let mut new_ln: u32 = 0;
    let mut total_lines: usize = 0;
    let mut truncated = false;

    for line in raw.lines() {
        if let Some(caps) = re.captures(line) {
            if let Some(h) = current.take() {
                hunks.push(h);
            }
            let old_start: u32 = caps[1].parse().unwrap_or(1);
            let old_lines: u32 = caps.get(2).and_then(|m| m.as_str().parse().ok()).unwrap_or(1);
            let new_start: u32 = caps[3].parse().unwrap_or(1);
            let new_lines: u32 = caps.get(4).and_then(|m| m.as_str().parse().ok()).unwrap_or(1);
            old_ln = old_start;
            new_ln = new_start;
            current = Some(DiffHunk {
                header: line.to_string(),
                old_start,
                old_lines,
                new_start,
                new_lines,
                lines: Vec::new(),
            });
            continue;
        }

        let Some(ref mut hunk) = current else {
            continue;
        };

        if total_lines >= MAX_DIFF_LINES {
            truncated = true;
            break;
        }
        total_lines += 1;

        if let Some(content) = line.strip_prefix('+') {
            hunk.lines.push(DiffLine {
                kind: "add".into(),
                old_line: None,
                new_line: Some(new_ln),
                content: content.to_string(),
            });
            new_ln += 1;
        } else if let Some(content) = line.strip_prefix('-') {
            hunk.lines.push(DiffLine {
                kind: "delete".into(),
                old_line: Some(old_ln),
                new_line: None,
                content: content.to_string(),
            });
            old_ln += 1;
        } else if let Some(content) = line.strip_prefix(' ') {
            hunk.lines.push(DiffLine {
                kind: "context".into(),
                old_line: Some(old_ln),
                new_line: Some(new_ln),
                content: content.to_string(),
            });
            old_ln += 1;
            new_ln += 1;
        } else if line.starts_with('\\') {
            hunk.lines.push(DiffLine {
                kind: "header".into(),
                old_line: None,
                new_line: None,
                content: line.to_string(),
            });
        }
    }

    if let Some(h) = current {
        hunks.push(h);
    }
    (hunks, truncated)
}

/// Computes full hunk-by-hunk diff detail for a single file.
pub async fn file_diff_detail(
    cwd: &str,
    rel_path: &str,
    scope: DiffScope,
    explicit_base: Option<&str>,
) -> Result<FileDiffDetail> {
    let summary = diff_summary(cwd, scope, explicit_base).await?;
    let file = summary
        .files
        .into_iter()
        .find(|f| f.path == rel_path)
        .unwrap_or(DiffFileSummary {
            path: rel_path.to_string(),
            old_path: None,
            status: "modified".into(),
            staged: scope == DiffScope::Staged,
            unstaged: scope == DiffScope::Working,
            additions: 0,
            deletions: 0,
            binary: false,
        });

    if file.binary {
        return Ok(FileDiffDetail {
            file,
            hunks: Vec::new(),
            truncated: false,
        });
    }

    if file.status == "untracked" {
        let full = Path::new(cwd).join(rel_path);
        let bytes = std::fs::read(&full)
            .with_context(|| format!("failed reading untracked file {}", full.display()))?;
        if bytes.contains(&0) {
            let mut bin_file = file;
            bin_file.binary = true;
            return Ok(FileDiffDetail {
                file: bin_file,
                hunks: Vec::new(),
                truncated: false,
            });
        }
        let text = String::from_utf8_lossy(&bytes);
        let mut lines = Vec::new();
        let mut truncated = false;
        for (idx, l) in text.lines().enumerate() {
            if idx >= MAX_DIFF_LINES {
                truncated = true;
                break;
            }
            lines.push(DiffLine {
                kind: "add".into(),
                old_line: None,
                new_line: Some((idx + 1) as u32),
                content: l.to_string(),
            });
        }
        let count = lines.len() as u32;
        let hunk = DiffHunk {
            header: format!("@@ -0,0 +1,{count} @@ (new untracked file)"),
            old_start: 0,
            old_lines: 0,
            new_start: 1,
            new_lines: count,
            lines,
        };
        return Ok(FileDiffDetail {
            file,
            hunks: vec![hunk],
            truncated,
        });
    }

    let out = match scope {
        DiffScope::Working => {
            git_output(cwd, &["diff", "--no-color", "--unified=3", "--", rel_path]).await?
        }
        DiffScope::Staged => {
            git_output(
                cwd,
                &["diff", "--cached", "--no-color", "--unified=3", "--", rel_path],
            )
            .await?
        }
        DiffScope::Branch => {
            let base = summary
                .base_ref
                .as_deref()
                .ok_or_else(|| anyhow::anyhow!("could not determine base branch for diff"))?;
            let range = format!("{base}...HEAD");
            git_output(
                cwd,
                &["diff", "--no-color", "--unified=3", &range, "--", rel_path],
            )
            .await?
        }
    };

    let raw = String::from_utf8_lossy(&out.stdout);
    let (hunks, truncated) = parse_unified_diff(&raw);
    Ok(FileDiffDetail {
        file,
        hunks,
        truncated,
    })
}

pub async fn stage_file(cwd: &str, rel_path: &str) -> Result<()> {
    let out = git_output(cwd, &["add", "--", rel_path]).await?;
    if !out.status.success() {
        bail!(
            "git add failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(())
}

pub async fn unstage_file(cwd: &str, rel_path: &str) -> Result<()> {
    let out = git_output(cwd, &["restore", "--staged", "--", rel_path]).await?;
    if !out.status.success() {
        // Fallback for repos with no commits yet
        let out2 = git_output(cwd, &["rm", "--cached", "--", rel_path]).await?;
        if !out2.status.success() {
            bail!(
                "git unstage failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn computes_working_staged_and_untracked_diffs() {
        let tmp = std::env::temp_dir().join(format!("sentinel-diff-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        let cwd = tmp.display().to_string();

        let git = |args: &[&str]| {
            let st = std::process::Command::new("git")
                .current_dir(&tmp)
                .args(args)
                .status()
                .unwrap();
            assert!(st.success(), "git {args:?} failed");
        };
        git(&["init"]);
        git(&["config", "user.email", "test@sentinel.dev"]);
        git(&["config", "user.name", "Sentinel Test"]);
        std::fs::write(tmp.join("a.txt"), "line1\nline2\nline3\n").unwrap();
        git(&["add", "a.txt"]);
        git(&["commit", "-m", "init"]);

        // Modify a.txt + create untracked b.txt
        std::fs::write(tmp.join("a.txt"), "line1\nline2-edited\nline3\nline4\n").unwrap();
        std::fs::write(tmp.join("b.txt"), "brand new\nfile\n").unwrap();

        let summary = diff_summary(&cwd, DiffScope::Working, None).await.unwrap();
        assert_eq!(summary.files.len(), 2);
        assert_eq!(summary.total_additions, 4);
        assert_eq!(summary.total_deletions, 1);

        let a_detail = file_diff_detail(&cwd, "a.txt", DiffScope::Working, None)
            .await
            .unwrap();
        assert_eq!(a_detail.hunks.len(), 1);
        assert!(a_detail.hunks[0].lines.iter().any(|l| l.kind == "add" && l.content == "line2-edited"));
        assert!(a_detail.hunks[0].lines.iter().any(|l| l.kind == "delete" && l.content == "line2"));

        let b_detail = file_diff_detail(&cwd, "b.txt", DiffScope::Working, None)
            .await
            .unwrap();
        assert_eq!(b_detail.file.status, "untracked");
        assert_eq!(b_detail.hunks[0].lines.len(), 2);

        // Stage a.txt and verify Staged scope
        stage_file(&cwd, "a.txt").await.unwrap();
        let staged = diff_summary(&cwd, DiffScope::Staged, None).await.unwrap();
        assert_eq!(staged.files.len(), 1);
        assert_eq!(staged.files[0].path, "a.txt");

        unstage_file(&cwd, "a.txt").await.unwrap();
        let staged_after = diff_summary(&cwd, DiffScope::Staged, None).await.unwrap();
        assert!(staged_after.files.is_empty());

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
