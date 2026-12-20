use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};

use anyhow::{Context, Result, bail};
use regex::Regex;
use leash_protocol::{ActivityItem, ItemKind, MyPr};
use serde::Deserialize;
use tokio::process::Command;

use crate::pr_ref::PrRef;

#[derive(Debug, Clone, Deserialize)]
pub struct GhUser {
    pub login: String,
    #[serde(rename = "type", default)]
    pub user_type: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GhComment {
    pub id: i64,
    pub user: Option<GhUser>,
    pub body: Option<String>,
    pub html_url: Option<String>,
    pub created_at: Option<String>,
    pub submitted_at: Option<String>,
    pub path: Option<String>,
    pub line: Option<i64>,
    pub original_line: Option<i64>,
    pub state: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GhCheck {
    #[serde(rename = "__typename", default)]
    pub typename: String,
    pub name: Option<String>,
    pub context: Option<String>,
    pub conclusion: Option<String>,
    pub state: Option<String>,
    pub status: Option<String>,
    pub details_url: Option<String>,
    pub target_url: Option<String>,
    pub workflow_name: Option<String>,
    pub completed_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GhPrView {
    pub state: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub head_ref_oid: String,
    pub mergeable: Option<String>,
    pub base_ref_name: Option<String>,
    pub status_check_rollup: Option<Vec<GhCheck>>,
}

#[derive(Debug, Clone)]
pub struct GhReviewThread {
    pub is_resolved: bool,
    pub comment_ids: Vec<i64>,
}

#[derive(Debug, Clone)]
pub struct PrActivity {
    pub view: GhPrView,
    pub inline_comments: Vec<GhComment>,
    pub conversation_comments: Vec<GhComment>,
    pub reviews: Vec<GhComment>,
    pub review_threads: Vec<GhReviewThread>,
}

const REVIEW_THREADS_QUERY: &str = r#"query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved comments(first: 100) { nodes { databaseId } } }
      }
    }
  }
}"#;

#[derive(Clone)]
pub struct GhCli {
    logins: Arc<Mutex<HashMap<String, String>>>,
    bin: String,
}

impl Default for GhCli {
    fn default() -> Self {
        Self {
            logins: Arc::new(Mutex::new(HashMap::new())),
            bin: std::env::var("LEASH_GH_BIN").unwrap_or_else(|_| "gh".to_string()),
        }
    }
}

impl GhCli {
    pub fn new() -> Self {
        Self::default()
    }

    /// Uses a specific `gh` executable (tests point this at a fake script).
    pub fn with_bin(bin: impl Into<String>) -> Self {
        Self {
            logins: Arc::new(Mutex::new(HashMap::new())),
            bin: bin.into(),
        }
    }

    async fn run_ok(&self, args: &[String]) -> Result<String> {
        let out = Command::new(&self.bin)
            .args(args)
            .output()
            .await
            .context("failed to execute `gh`")?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr);
            let stdout = String::from_utf8_lossy(&out.stdout);
            bail!(
                "gh {} failed: {}",
                args.first().map(String::as_str).unwrap_or(""),
                if !stderr.trim().is_empty() {
                    stderr.trim()
                } else {
                    stdout.trim()
                }
            );
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    async fn api_paginated<T: for<'de> Deserialize<'de>>(
        &self,
        pr: &PrRef,
        path: &str,
    ) -> Result<Vec<T>> {
        let args = vec![
            "api".into(),
            "--hostname".into(),
            pr.host.clone(),
            "--paginate".into(),
            "--slurp".into(),
            format!("repos/{}/{}/{path}?per_page=100", pr.owner, pr.repo),
        ];
        let out = self.run_ok(&args).await?;
        let pages: Vec<Vec<T>> = serde_json::from_str(&out)?;
        Ok(pages.into_iter().flatten().collect())
    }

    pub async fn pr_view(&self, pr: &PrRef, fields: &str) -> Result<GhPrView> {
        let args = vec![
            "pr".into(),
            "view".into(),
            pr.number.to_string(),
            "-R".into(),
            pr.repo_arg(),
            "--json".into(),
            fields.into(),
        ];
        let out = self.run_ok(&args).await?;
        Ok(serde_json::from_str(&out)?)
    }

    pub async fn pr_state(&self, pr: &PrRef) -> Result<String> {
        Ok(self.pr_view(pr, "state").await?.state)
    }

    pub async fn fetch_activity(&self, pr: &PrRef) -> Result<PrActivity> {
        let inline_path = format!("pulls/{}/comments", pr.number);
        let issue_path = format!("issues/{}/comments", pr.number);
        let reviews_path = format!("pulls/{}/reviews", pr.number);
        let (view, inline_comments, conversation_comments, reviews, review_threads) = tokio::try_join!(
            self.pr_view(
                pr,
                "state,title,body,headRefOid,mergeable,baseRefName,statusCheckRollup"
            ),
            self.api_paginated::<GhComment>(pr, &inline_path),
            self.api_paginated::<GhComment>(pr, &issue_path),
            self.api_paginated::<GhComment>(pr, &reviews_path),
            self.review_threads(pr),
        )?;
        Ok(PrActivity {
            view,
            inline_comments,
            conversation_comments,
            reviews,
            review_threads,
        })
    }

    pub async fn review_threads(&self, pr: &PrRef) -> Result<Vec<GhReviewThread>> {
        #[derive(Deserialize)]
        struct Page {
            data: Data,
        }
        #[derive(Deserialize)]
        struct Data {
            repository: Option<Repo>,
        }
        #[derive(Deserialize)]
        struct Repo {
            #[serde(rename = "pullRequest")]
            pull_request: Option<PullReq>,
        }
        #[derive(Deserialize)]
        struct PullReq {
            #[serde(rename = "reviewThreads")]
            review_threads: Threads,
        }
        #[derive(Deserialize)]
        struct Threads {
            #[serde(rename = "pageInfo")]
            page_info: PageInfo,
            nodes: Vec<ThreadNode>,
        }
        #[derive(Deserialize)]
        struct PageInfo {
            #[serde(rename = "hasNextPage")]
            has_next_page: bool,
            #[serde(rename = "endCursor")]
            end_cursor: Option<String>,
        }
        #[derive(Deserialize)]
        struct ThreadNode {
            #[serde(rename = "isResolved")]
            is_resolved: bool,
            comments: CommentsConn,
        }
        #[derive(Deserialize)]
        struct CommentsConn {
            nodes: Vec<CommentNode>,
        }
        #[derive(Deserialize)]
        struct CommentNode {
            #[serde(rename = "databaseId")]
            database_id: Option<i64>,
        }

        let mut threads = Vec::new();
        let mut cursor: Option<String> = None;
        loop {
            let mut args = vec![
                "api".into(),
                "graphql".into(),
                "--hostname".into(),
                pr.host.clone(),
                "-F".into(),
                format!("owner={}", pr.owner),
                "-F".into(),
                format!("repo={}", pr.repo),
                "-F".into(),
                format!("number={}", pr.number),
                "-f".into(),
                format!("query={REVIEW_THREADS_QUERY}"),
            ];
            if let Some(ref c) = cursor {
                args.push("-f".into());
                args.push(format!("cursor={c}"));
            }
            let out = self.run_ok(&args).await?;
            let page: Page = serde_json::from_str(&out)?;
            let Some(conn) = page
                .data
                .repository
                .and_then(|r| r.pull_request)
                .map(|p| p.review_threads)
            else {
                break;
            };
            for n in conn.nodes {
                threads.push(GhReviewThread {
                    is_resolved: n.is_resolved,
                    comment_ids: n
                        .comments
                        .nodes
                        .into_iter()
                        .filter_map(|c| c.database_id)
                        .collect(),
                });
            }
            if conn.page_info.has_next_page {
                cursor = conn.page_info.end_cursor;
            } else {
                break;
            }
        }
        Ok(threads)
    }

    pub async fn list_my_prs(&self, only_mine: bool, watched_ids: &HashSet<String>) -> Result<Vec<MyPr>> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Row {
            number: u64,
            title: String,
            url: String,
            is_draft: bool,
            updated_at: String,
            repository: RepoName,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct RepoName {
            name_with_owner: String,
        }

        let args = vec![
            "search".into(),
            "prs".into(),
            if only_mine {
                "--author=@me".into()
            } else {
                "--involves=@me".into()
            },
            "--state=open".into(),
            "--limit=200".into(),
            "--json".into(),
            "number,title,url,isDraft,updatedAt,repository".into(),
        ];
        let out = self.run_ok(&args).await?;
        let rows: Vec<Row> = serde_json::from_str(&out)?;
        let mut res = Vec::with_capacity(rows.len());
        for r in rows {
            let host = r
                .url
                .strip_prefix("https://")
                .or_else(|| r.url.strip_prefix("http://"))
                .and_then(|s| s.split('/').next())
                .unwrap_or("github.com")
                .to_ascii_lowercase();
            let mut parts = r.repository.name_with_owner.splitn(2, '/');
            let owner = parts.next().unwrap_or("").to_string();
            let repo = parts.next().unwrap_or("").to_string();
            let id = format!("{host}/{owner}/{repo}#{}", r.number);
            let watched = watched_ids.contains(&id);
            res.push(MyPr {
                id,
                host,
                owner,
                repo,
                number: r.number,
                title: r.title,
                url: r.url,
                is_draft: r.is_draft,
                updated_at: r.updated_at,
                watched,
            });
        }
        Ok(res)
    }

    pub async fn viewer_login(&self, host: &str) -> Result<String> {
        if let Some(cached) = self.logins.lock().unwrap().get(host).cloned() {
            return Ok(cached);
        }
        let args = vec![
            "api".into(),
            "--hostname".into(),
            host.into(),
            "user".into(),
            "--jq".into(),
            ".login".into(),
        ];
        let login = self.run_ok(&args).await?.trim().to_string();
        self.logins
            .lock()
            .unwrap()
            .insert(host.to_string(), login.clone());
        Ok(login)
    }

    pub async fn failed_log(&self, pr: &PrRef, run_id: &str, max_lines: usize) -> String {
        if max_lines == 0 {
            return String::new();
        }
        let out = Command::new(&self.bin)
            .args([
                "run",
                "view",
                run_id,
                "-R",
                &pr.repo_arg(),
                "--log-failed",
            ])
            .output()
            .await;
        match out {
            Ok(o) if o.status.success() => {
                let text = String::from_utf8_lossy(&o.stdout);
                let lines: Vec<&str> = text.lines().collect();
                let start = lines.len().saturating_sub(max_lines);
                lines[start..].join("\n")
            }
            _ => String::new(),
        }
    }
}

// ============================================================
// Snapshot & filtering logic (exact port of src/github/snapshot.ts)
// ============================================================

fn comment_item(kind: ItemKind, prefix: &str, c: &GhComment) -> ActivityItem {
    ActivityItem {
        id: format!("{prefix}:{}", c.id),
        kind,
        author: c.user.as_ref().map(|u| u.login.clone()),
        author_type: c.user.as_ref().map(|u| u.user_type.clone()),
        body: Some(c.body.clone().unwrap_or_default()),
        path: c.path.clone(),
        line: c.line.or(c.original_line),
        url: c.html_url.clone(),
        created_at: c.created_at.clone().or_else(|| c.submitted_at.clone()),
        check_name: None,
        conclusion: None,
        run_id: None,
        log_tail: None,
        base_ref: None,
    }
}

fn check_item(c: &GhCheck, head_sha: &str) -> Option<ActivityItem> {
    static RUN_ID_RE: OnceLock<Regex> = OnceLock::new();
    let run_re = RUN_ID_RE.get_or_init(|| Regex::new(r"/actions/runs/(\d+)").unwrap());

    if c.typename == "CheckRun" {
        if let Some(ref st) = c.status
            && st != "COMPLETED"
        {
            return None;
        }
        let name = match (&c.workflow_name, &c.name) {
            (Some(wf), Some(n)) if !wf.is_empty() => format!("{wf} / {n}"),
            (_, Some(n)) => n.clone(),
            _ => "check".into(),
        };
        let key = c
            .details_url
            .as_deref()
            .or(c.completed_at.as_deref())
            .unwrap_or(head_sha);
        let run_id = c
            .details_url
            .as_deref()
            .and_then(|u| run_re.captures(u))
            .map(|caps| caps[1].to_string());
        return Some(ActivityItem {
            id: format!("check:{name}:{key}"),
            kind: ItemKind::Check,
            author: None,
            author_type: None,
            body: None,
            path: None,
            line: None,
            url: c.details_url.clone(),
            created_at: None,
            check_name: Some(name),
            conclusion: c.conclusion.clone(),
            run_id,
            log_tail: None,
            base_ref: None,
        });
    }

    let name = c.context.clone().unwrap_or_else(|| "status".into());
    Some(ActivityItem {
        id: format!("status:{name}:{head_sha}"),
        kind: ItemKind::Check,
        author: None,
        author_type: None,
        body: None,
        path: None,
        line: None,
        url: c.target_url.clone(),
        created_at: None,
        check_name: Some(name),
        conclusion: c.state.clone(),
        run_id: None,
        log_tail: None,
        base_ref: None,
    })
}

pub fn conflict_item(activity: &PrActivity) -> Option<ActivityItem> {
    if activity.view.mergeable.as_deref() != Some("CONFLICTING") {
        return None;
    }
    let base_suffix = activity
        .view
        .base_ref_name
        .as_deref()
        .map(|b| format!(" `{b}`"))
        .unwrap_or_default();
    Some(ActivityItem {
        id: format!("conflict:{}", activity.view.head_ref_oid),
        kind: ItemKind::MergeConflict,
        author: None,
        author_type: None,
        body: Some(format!(
            "This PR has merge conflicts with its base branch{base_suffix}."
        )),
        path: None,
        line: None,
        url: None,
        created_at: None,
        check_name: None,
        conclusion: None,
        run_id: None,
        log_tail: None,
        base_ref: activity.view.base_ref_name.clone(),
    })
}

pub fn normalize_activity(activity: &PrActivity) -> Vec<ActivityItem> {
    let mut items = Vec::new();
    for c in &activity.inline_comments {
        items.push(comment_item(ItemKind::InlineComment, "inline", c));
    }
    for c in &activity.conversation_comments {
        items.push(comment_item(ItemKind::ConversationComment, "issue", c));
    }
    for r in &activity.reviews {
        if r.state.as_deref() == Some("PENDING") {
            continue;
        }
        let body = r.body.as_deref().unwrap_or("").trim();
        if body.is_empty() {
            continue;
        }
        let mut item = comment_item(ItemKind::Review, "review", r);
        item.body = Some(format!(
            "[{}] {}",
            r.state.as_deref().unwrap_or("COMMENTED"),
            r.body.as_deref().unwrap_or("")
        ));
        items.push(item);
    }
    if let Some(ref checks) = activity.view.status_check_rollup {
        for c in checks {
            if let Some(it) = check_item(c, &activity.view.head_ref_oid) {
                items.push(it);
            }
        }
    }
    if let Some(conflict) = conflict_item(activity) {
        items.push(conflict);
    }
    items
}

pub struct FilterOptions {
    pub ignored_authors: HashSet<String>,
    pub failing_conclusions: HashSet<String>,
}

pub fn is_bot(item: &ActivityItem) -> bool {
    item.author_type.as_deref() == Some("Bot")
        || item
            .author
            .as_deref()
            .is_some_and(|a| a.ends_with("[bot]"))
}

pub fn is_relevant(item: &ActivityItem, opts: &FilterOptions) -> bool {
    if item.kind == ItemKind::Check {
        return item
            .conclusion
            .as_deref()
            .is_some_and(|c| opts.failing_conclusions.contains(&c.to_ascii_uppercase()));
    }
    if let Some(ref author) = item.author
        && opts.ignored_authors.contains(&author.to_ascii_lowercase())
    {
        return false;
    }
    true
}

pub fn new_items(
    all: &[ActivityItem],
    seen: &HashSet<String>,
    opts: &FilterOptions,
) -> Vec<ActivityItem> {
    all.iter()
        .filter(|i| !seen.contains(&i.id) && is_relevant(i, opts))
        .cloned()
        .collect()
}

pub fn human_items(all: &[ActivityItem], opts: &FilterOptions) -> Vec<ActivityItem> {
    all.iter()
        .filter(|i| {
            i.kind != ItemKind::Check
                && i.kind != ItemKind::MergeConflict
                && !is_bot(i)
                && is_relevant(i, opts)
        })
        .cloned()
        .collect()
}

pub fn resolved_inline_ids(activity: &PrActivity) -> HashSet<String> {
    let mut ids = HashSet::new();
    for t in &activity.review_threads {
        if t.is_resolved {
            for cid in &t.comment_ids {
                ids.insert(format!("inline:{cid}"));
            }
        }
    }
    ids
}
