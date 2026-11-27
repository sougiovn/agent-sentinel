use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use regex::Regex;
use sentinel_protocol::{RepoEntry, RepoView, WorktreeEntry};
use tokio::process::Command;

#[derive(Debug, Clone)]
pub struct Worktree {
    pub path: String,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub bare: bool,
    pub detached: bool,
    pub locked: bool,
    pub prunable: bool,
}

pub fn expand_home(p: &str) -> String {
    if let Some(rest) = p.strip_prefix("~/")
        && let Ok(home) = std::env::var("HOME")
    {
        return format!("{home}/{rest}");
    }
    if p == "~"
        && let Ok(home) = std::env::var("HOME")
    {
        return home;
    }
    p.to_string()
}

pub fn parse_worktree_list(out: &str) -> Vec<Worktree> {
    let mut list = Vec::new();
    let mut cur: Option<Worktree> = None;
    for line in out.lines() {
        if let Some(path) = line.strip_prefix("worktree ") {
            if let Some(prev) = cur.take() {
                list.push(prev);
            }
            cur = Some(Worktree {
                path: path.to_string(),
                head: None,
                branch: None,
                bare: false,
                detached: false,
                locked: false,
                prunable: false,
            });
        } else if let Some(ref mut w) = cur {
            if let Some(h) = line.strip_prefix("HEAD ") {
                w.head = Some(h.to_string());
            } else if let Some(b) = line.strip_prefix("branch ") {
                w.branch = Some(b.trim_start_matches("refs/heads/").to_string());
            } else if line == "bare" {
                w.bare = true;
            } else if line == "detached" {
                w.detached = true;
            } else if line == "locked" || line.starts_with("locked ") {
                w.locked = true;
            } else if line == "prunable" || line.starts_with("prunable ") {
                w.prunable = true;
            }
        }
    }
    if let Some(prev) = cur {
        list.push(prev);
    }
    list
}

/// Finds main git checkouts up to `max_depth` levels under `root` (skipping linked worktrees where `.git` is a file).
pub fn find_clones(root: &Path, max_depth: usize) -> Vec<PathBuf> {
    let mut out = Vec::new();
    walk_clones(root, 0, max_depth, &mut out);
    out
}

fn walk_clones(dir: &Path, depth: usize, max_depth: usize, out: &mut Vec<PathBuf>) {
    if !dir.is_dir() {
        return;
    }
    let git_entry = dir.join(".git");
    if git_entry.exists() {
        if git_entry.is_dir() {
            out.push(dir.to_path_buf());
        }
        return;
    }
    if depth >= max_depth {
        return;
    }
    if let Ok(rd) = fs::read_dir(dir) {
        for entry in rd.flatten() {
            let name = entry.file_name();
            if name.to_string_lossy().starts_with('.') {
                continue;
            }
            let p = entry.path();
            if p.is_dir() {
                walk_clones(&p, depth + 1, max_depth, out);
            }
        }
    }
}

pub async fn origin_of(dir: &Path) -> Option<String> {
    let out = Command::new("git")
        .args(["-C", &dir.display().to_string(), "remote", "get-url", "origin"])
        .output()
        .await
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
    parse_git_remote(&raw)
}

pub fn parse_git_remote(url: &str) -> Option<String> {
    let s = url.trim().trim_end_matches(".git");
    if let Some(rest) = s
        .strip_prefix("https://")
        .or_else(|| s.strip_prefix("http://"))
        .or_else(|| s.strip_prefix("ssh://"))
    {
        let rest = rest.split('@').next_back().unwrap_or(rest);
        let mut parts = rest.splitn(3, '/');
        let host = parts.next()?.to_ascii_lowercase();
        let owner = parts.next()?;
        let repo = parts.next()?;
        return Some(format!("{host}/{owner}/{repo}"));
    }
    if let Some((_, rhs)) = s.split_once('@')
        && let Some((host, path)) = rhs.split_once(':')
    {
        return Some(format!("{}/{}", host.to_ascii_lowercase(), path));
    }
    None
}

pub fn names_ticket(name: &str, key: &str) -> bool {
    let escaped = regex::escape(key);
    let pat = format!(r"(?i)(^|[^a-z0-9]){escaped}($|[^0-9])");
    Regex::new(&pat).is_ok_and(|re| re.is_match(name))
}

fn real_path(p: &str) -> PathBuf {
    fs::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p))
}

fn owner_of<'a>(dir: &str, worktrees: &'a [String]) -> Option<&'a str> {
    let d = real_path(dir);
    let mut best: Option<(&str, usize)> = None;
    for w in worktrees {
        let r = real_path(w);
        if d == r || d.starts_with(&r) {
            let len = r.as_os_str().len();
            if best.is_none_or(|(_, blen)| len > blen) {
                best = Some((w.as_str(), len));
            }
        }
    }
    best.map(|(w, _)| w)
}

pub async fn build_repo_view(
    roots: &[String],
    prs: &[(String, String)],
    tickets: &[(String, String, Option<String>)],
) -> RepoView {
    let mut seen = HashSet::new();
    let mut repos = Vec::new();
    let mut all_worktrees: Vec<(usize, Worktree)> = Vec::new();

    for root in roots {
        let expanded = PathBuf::from(expand_home(root));
        for dir in find_clones(&expanded, 2) {
            let dir_str = dir.display().to_string();
            if !seen.insert(dir_str.clone()) {
                continue;
            }
            let remote = origin_of(&dir).await;
            let wt_out = Command::new("git")
                .args(["-C", &dir_str, "worktree", "list", "--porcelain"])
                .output()
                .await;
            let (worktrees, error) = match wt_out {
                Ok(o) if o.status.success() => (
                    parse_worktree_list(&String::from_utf8_lossy(&o.stdout))
                        .into_iter()
                        .filter(|w| !w.bare)
                        .collect(),
                    None,
                ),
                Ok(o) => {
                    let err = String::from_utf8_lossy(&o.stderr).trim().to_string();
                    (
                        Vec::new(),
                        Some(if err.is_empty() {
                            "git worktree list failed".into()
                        } else {
                            err
                        }),
                    )
                }
                Err(e) => (Vec::new(), Some(e.to_string())),
            };

            let repo_idx = repos.len();
            for w in &worktrees {
                all_worktrees.push((repo_idx, w.clone()));
            }
            repos.push(RepoEntry {
                path: dir_str,
                root: root.clone(),
                remote,
                worktrees: Vec::new(),
                error,
            });
        }
    }

    let wt_paths: Vec<String> = all_worktrees.iter().map(|(_, w)| w.path.clone()).collect();
    let mut links_prs: HashMap<String, Vec<String>> = HashMap::new();
    let mut links_tickets: HashMap<String, Vec<String>> = HashMap::new();
    let mut pr_home: HashMap<String, String> = HashMap::new();

    for (pr_id, cwd) in prs {
        if let Some(w) = owner_of(cwd, &wt_paths) {
            pr_home.insert(pr_id.clone(), w.to_string());
            links_prs.entry(w.to_string()).or_default().push(pr_id.clone());
        }
    }

    for (key, cwd, pr_id) in tickets {
        let mut homes = HashSet::new();
        if let Some(pid) = pr_id
            && let Some(h) = pr_home.get(pid)
        {
            homes.insert(h.clone());
        }
        for (_, w) in &all_worktrees {
            let base = Path::new(&w.path)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("");
            if w.branch.as_deref().is_some_and(|b| names_ticket(b, key)) || names_ticket(base, key)
            {
                homes.insert(w.path.clone());
            }
        }
        if homes.is_empty()
            && let Some(w) = owner_of(cwd, &wt_paths)
        {
            homes.insert(w.to_string());
        }
        for h in homes {
            links_tickets.entry(h).or_default().push(key.clone());
        }
    }

    let mut per_repo_count: HashMap<usize, usize> = HashMap::new();
    for (repo_idx, w) in all_worktrees {
        let count = per_repo_count.entry(repo_idx).or_insert(0);
        let is_main = *count == 0;
        *count += 1;
        repos[repo_idx].worktrees.push(WorktreeEntry {
            prs: links_prs.remove(&w.path).unwrap_or_default(),
            tickets: links_tickets.remove(&w.path).unwrap_or_default(),
            path: w.path,
            branch: w.branch,
            head: w.head,
            main: is_main,
            locked: w.locked,
            prunable: w.prunable,
        });
    }

    repos.sort_by(|a, b| a.path.cmp(&b.path));
    RepoView {
        roots: roots.to_vec(),
        repos,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_worktree_porcelain_and_ticket_tokens() {
        let raw = "worktree /tmp/repo\nHEAD abc123\nbranch refs/heads/main\n\nworktree /tmp/repo-wt\nHEAD def456\nbranch refs/heads/feat/CP-123\nlocked\n";
        let list = parse_worktree_list(raw);
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].branch.as_deref(), Some("main"));
        assert!(list[1].locked);
        assert!(names_ticket("feat/CP-123", "CP-123"));
        assert!(!names_ticket("feat/CP-1234", "CP-123"));
    }
}
