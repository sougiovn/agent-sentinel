use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use regex::Regex;
use leash_protocol::{RepoEntry, RepoView, WorktreeEntry};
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
    items: &[(String, String, Option<String>)],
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
    let mut links_items: HashMap<String, Vec<String>> = HashMap::new();
    let mut pr_home: HashMap<String, String> = HashMap::new();

    for (pr_id, cwd) in prs {
        if let Some(w) = owner_of(cwd, &wt_paths) {
            pr_home.insert(pr_id.clone(), w.to_string());
            links_prs.entry(w.to_string()).or_default().push(pr_id.clone());
        }
    }

    for (key, cwd, pr_id) in items {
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
            && !cwd.is_empty()
            && let Some(w) = owner_of(cwd, &wt_paths)
        {
            homes.insert(w.to_string());
        }
        for h in homes {
            links_items.entry(h).or_default().push(key.clone());
        }
    }

    let mut per_repo_count: HashMap<usize, usize> = HashMap::new();
    for (repo_idx, w) in all_worktrees {
        let count = per_repo_count.entry(repo_idx).or_insert(0);
        let is_main = *count == 0;
        *count += 1;
        repos[repo_idx].worktrees.push(WorktreeEntry {
            prs: links_prs.remove(&w.path).unwrap_or_default(),
            items: links_items.remove(&w.path).unwrap_or_default(),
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

#[derive(Debug, Clone)]
pub struct CreatedWorktree {
    pub repo_root: String,
    pub worktree_path: String,
    pub branch: String,
}

fn sanitize_slug(input: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in input.chars() {
        let c = ch.to_ascii_lowercase();
        if c.is_ascii_alphanumeric() {
            out.push(c);
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    out.trim_matches('-').chars().take(40).collect()
}

/// Creates an isolated git worktree + branch in 1 click for parallel agent work.
pub async fn create_isolated_worktree(
    repo_cwd: &str,
    worktrees_root: &Path,
    branch_hint: Option<&str>,
) -> anyhow::Result<CreatedWorktree> {
    let top_out = Command::new("git")
        .args(["-C", repo_cwd, "rev-parse", "--show-toplevel"])
        .output()
        .await?;
    if !top_out.status.success() {
        anyhow::bail!(
            "`{repo_cwd}` is not inside a git repository: {}",
            String::from_utf8_lossy(&top_out.stderr).trim()
        );
    }
    let repo_root = String::from_utf8_lossy(&top_out.stdout).trim().to_string();
    let repo_name = Path::new(&repo_root)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("repo");

    let short_id = &uuid::Uuid::new_v4().to_string()[..8];
    let branch = match branch_hint.map(str::trim).filter(|s| !s.is_empty()) {
        Some(custom) => custom.to_string(),
        None => format!("leash/{short_id}"),
    };
    let slug = sanitize_slug(&branch);
    let dir_name = if slug.is_empty() {
        format!("{repo_name}-{short_id}")
    } else {
        format!("{repo_name}-{slug}-{short_id}")
    };

    fs::create_dir_all(worktrees_root)?;
    let wt_path = worktrees_root.join(dir_name);
    let wt_str = wt_path.display().to_string();

    // Check if branch already exists
    let exists = Command::new("git")
        .args([
            "-C",
            &repo_root,
            "show-ref",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ])
        .status()
        .await
        .is_ok_and(|s| s.success());

    let out = if exists {
        Command::new("git")
            .args(["-C", &repo_root, "worktree", "add", &wt_str, &branch])
            .output()
            .await?
    } else {
        Command::new("git")
            .args(["-C", &repo_root, "worktree", "add", "-b", &branch, &wt_str])
            .output()
            .await?
    };

    if !out.status.success() {
        anyhow::bail!(
            "git worktree add failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }

    Ok(CreatedWorktree {
        repo_root,
        worktree_path: wt_str,
        branch,
    })
}

/// Lists all non-bare git worktrees for the repository containing `dir`.
/// Returns an empty list if `dir` is not inside a git repository or git fails.
pub async fn list_worktrees(dir: &str) -> Vec<Worktree> {
    if dir.is_empty() || !Path::new(dir).exists() {
        return Vec::new();
    }
    let Ok(out) = Command::new("git")
        .args(["-C", dir, "worktree", "list", "--porcelain"])
        .output()
        .await
    else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    parse_worktree_list(&String::from_utf8_lossy(&out.stdout))
        .into_iter()
        .filter(|w| !w.bare)
        .collect()
}

/// Detects a newly created ad-hoc git worktree added between `before` and `after`.
///
/// Ignores bare worktrees, `cwd` itself, worktrees already present in `before`, and paths already
/// claimed by another session. When multiple new worktrees appear (e.g. concurrent activity),
/// prefers one referenced by path, directory name, or branch name in `turn_text`.
pub fn detect_added_worktree(
    before: &[Worktree],
    after: &[Worktree],
    cwd: &str,
    claimed_paths: &HashSet<PathBuf>,
    turn_text: &[String],
) -> Option<Worktree> {
    let cwd_real = real_path(cwd);
    let before_paths: HashSet<PathBuf> = before.iter().map(|w| real_path(&w.path)).collect();
    let claimed_real: HashSet<PathBuf> = claimed_paths
        .iter()
        .map(|p| fs::canonicalize(p).unwrap_or_else(|_| p.clone()))
        .collect();

    let candidates: Vec<&Worktree> = after
        .iter()
        .filter(|w| !w.bare)
        .filter(|w| {
            let rp = real_path(&w.path);
            rp != cwd_real && !before_paths.contains(&rp) && !claimed_real.contains(&rp)
        })
        .collect();

    if candidates.is_empty() {
        return None;
    }

    let mentions = |w: &Worktree| -> bool {
        let base = Path::new(&w.path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        turn_text.iter().any(|t| {
            t.contains(&w.path)
                || (!base.is_empty() && t.contains(base))
                || w.branch.as_deref().is_some_and(|b| !b.is_empty() && t.contains(b))
        })
    };

    if let Some(matched) = candidates.iter().copied().find(|w| mentions(w)) {
        return Some(matched.clone());
    }
    if candidates.len() == 1 {
        return Some(candidates[0].clone());
    }
    None
}

/// Cleanly removes an isolated git worktree created by Leash.
pub async fn remove_isolated_worktree(worktree_path: &str) -> anyhow::Result<()> {
    let wt = Path::new(worktree_path);
    if !wt.exists() {
        return Ok(());
    }
    let common = Command::new("git")
        .args(["-C", worktree_path, "rev-parse", "--git-common-dir"])
        .output()
        .await?;
    let repo_dir = if common.status.success() {
        let raw = String::from_utf8_lossy(&common.stdout).trim().to_string();
        let p = PathBuf::from(&raw);
        let abs = if p.is_absolute() { p } else { wt.join(p) };
        abs.parent()
            .map(|d| d.display().to_string())
            .unwrap_or_else(|| worktree_path.to_string())
    } else {
        worktree_path.to_string()
    };

    let out = Command::new("git")
        .args(["-C", &repo_dir, "worktree", "remove", "--force", worktree_path])
        .output()
        .await?;
    if !out.status.success() {
        anyhow::bail!(
            "git worktree remove failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    let _ = Command::new("git")
        .args(["-C", &repo_dir, "worktree", "prune"])
        .output()
        .await;
    Ok(())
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

    #[tokio::test]
    async fn creates_and_removes_isolated_worktree() {
        let tmp = std::env::temp_dir().join(format!("leash-wt-test-{}", uuid::Uuid::new_v4()));
        let repo = tmp.join("repo");
        let wts = tmp.join("worktrees");
        fs::create_dir_all(&repo).unwrap();

        let run_git = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .current_dir(&repo)
                .args(args)
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?} failed");
        };
        run_git(&["init"]);
        run_git(&["config", "user.email", "test@leash.dev"]);
        run_git(&["config", "user.name", "Leash Test"]);
        fs::write(repo.join("README.md"), "hello\n").unwrap();
        run_git(&["add", "README.md"]);
        run_git(&["commit", "-m", "init"]);

        let created = create_isolated_worktree(&repo.display().to_string(), &wts, Some("feat/isolation"))
            .await
            .unwrap();
        assert_eq!(created.branch, "feat/isolation");
        assert!(Path::new(&created.worktree_path).join("README.md").is_file());

        remove_isolated_worktree(&created.worktree_path).await.unwrap();
        assert!(!Path::new(&created.worktree_path).exists());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn detects_adhoc_worktree_created_during_session() {
        let tmp = std::env::temp_dir().join(format!("leash-adhoc-wt-test-{}", uuid::Uuid::new_v4()));
        let repo = tmp.join("repo");
        let adhoc = tmp.join("adhoc-feature");
        let other = tmp.join("other-session");
        fs::create_dir_all(&repo).unwrap();

        let run_git = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .current_dir(&repo)
                .args(args)
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?} failed");
        };
        run_git(&["init"]);
        run_git(&["config", "user.email", "test@leash.dev"]);
        run_git(&["config", "user.name", "Leash Test"]);
        fs::write(repo.join("README.md"), "hello\n").unwrap();
        run_git(&["add", "README.md"]);
        run_git(&["commit", "-m", "init"]);

        let repo_str = repo.display().to_string();
        let before = list_worktrees(&repo_str).await;
        assert_eq!(before.len(), 1);

        // Agent creates an ad-hoc worktree via git CLI
        run_git(&["worktree", "add", "-b", "feat/adhoc", &adhoc.display().to_string()]);
        let after = list_worktrees(&repo_str).await;
        assert_eq!(after.len(), 2);

        let detected = detect_added_worktree(&before, &after, &repo_str, &HashSet::new(), &[]);
        let wt = detected.expect("should detect ad-hoc worktree");
        assert_eq!(real_path(&wt.path), real_path(&adhoc.display().to_string()));
        assert_eq!(wt.branch.as_deref(), Some("feat/adhoc"));

        // Claimed by another session -> ignored
        let mut claimed = HashSet::new();
        claimed.insert(adhoc.clone());
        assert!(detect_added_worktree(&before, &after, &repo_str, &claimed, &[]).is_none());

        // Multiple new worktrees -> disambiguated via turn text
        run_git(&["worktree", "add", "-b", "feat/other", &other.display().to_string()]);
        let after_two = list_worktrees(&repo_str).await;
        assert!(detect_added_worktree(&before, &after_two, &repo_str, &HashSet::new(), &[]).is_none());
        let matched = detect_added_worktree(
            &before,
            &after_two,
            &repo_str,
            &HashSet::new(),
            &["git worktree add -b feat/other ../other-session".to_string()],
        )
        .expect("should disambiguate via turn text");
        assert_eq!(matched.branch.as_deref(), Some("feat/other"));

        remove_isolated_worktree(&wt.path).await.unwrap();
        remove_isolated_worktree(&matched.path).await.unwrap();
        let _ = fs::remove_dir_all(&tmp);
    }
}
