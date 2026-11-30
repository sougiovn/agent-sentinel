use std::path::PathBuf;
use std::process::Stdio;

use anyhow::{Context, Result, bail};
use async_trait::async_trait;
use sentinel_protocol::{ActivityItem, ItemKind};
use serde::Deserialize;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::github::is_bot;

const MAX_BODY: usize = 4000;

fn truncate(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        s.to_string()
    } else {
        let cut: String = s.chars().take(max_chars).collect();
        format!("{cut}\n…[truncated]")
    }
}

pub fn describe_item(item: &ActivityItem) -> String {
    let mut lines = Vec::new();
    match item.kind {
        ItemKind::Check => {
            lines.push(format!(
                "### [{}] Failed check: {} ({})",
                item.id,
                item.check_name.as_deref().unwrap_or("check"),
                item.conclusion.as_deref().unwrap_or("FAILED")
            ));
            if let Some(ref u) = item.url {
                lines.push(format!("Run: {u}"));
            }
            if let Some(ref tail) = item.log_tail
                && !tail.trim().is_empty()
            {
                lines.push("Failed log tail:".into());
                lines.push("```".into());
                lines.push(tail.trim_end().into());
                lines.push("```".into());
            }
        }
        ItemKind::MergeConflict => {
            let base = item
                .base_ref
                .as_deref()
                .map(|b| format!("`{b}`"))
                .unwrap_or_else(|| "the base branch".into());
            lines.push(format!("### [{}] Merge conflict with {base}", item.id));
            lines.push(format!(
                "GitHub reports this PR can't be merged because it conflicts with {base}."
            ));
            lines.push(format!(
                "Fetch the latest {base}, bring it into the PR branch (rebase or merge, whichever the branch already uses), resolve the conflicts, run the tests, and push."
            ));
        }
        _ => {
            let label = match item.kind {
                ItemKind::InlineComment => "Inline review comment",
                ItemKind::Review => "Review",
                _ => "PR comment",
            };
            lines.push(format!("### [{}] {label}", item.id));
            lines.push(format!(
                "Author: user.login={} user.type={} ({})",
                item.author.as_deref().unwrap_or("unknown"),
                item.author_type.as_deref().unwrap_or("unknown"),
                if is_bot(item) { "bot" } else { "human" }
            ));
            if let Some(ref path) = item.path {
                let loc = match item.line {
                    Some(l) => format!("{path}:{l}"),
                    None => path.clone(),
                };
                lines.push(format!("Location: {loc}"));
            }
            if let Some(ref u) = item.url {
                lines.push(format!("URL: {u}"));
            }
            lines.push(String::new());
            lines.push(truncate(item.body.as_deref().unwrap_or(""), MAX_BODY));
        }
    }
    lines.join("\n")
}

#[derive(Debug, Clone)]
pub struct EvalInput {
    pub pr_url: String,
    pub title: String,
    pub body: String,
    pub items: Vec<ActivityItem>,
}

#[derive(Debug, Clone)]
pub struct Verdict {
    pub should_fix: bool,
    pub reason: String,
    pub items: Vec<String>,
    pub cost_usd: Option<f64>,
}

pub const EVAL_SCHEMA_JSON: &str = r#"{"type":"object","properties":{"shouldFix":{"type":"boolean"},"reason":{"type":"string"},"items":{"type":"array","items":{"type":"string"}}},"required":["shouldFix","reason","items"],"additionalProperties":false}"#;

pub fn build_eval_prompt(input: &EvalInput) -> String {
    let body = if input.body.trim().is_empty() {
        "(empty)".to_string()
    } else {
        truncate(&input.body, MAX_BODY)
    };
    let described: Vec<String> = input.items.iter().map(describe_item).collect();
    format!(
        r#"You triage new activity on a GitHub pull request for an AI coding agent that owns the PR.
Decide which of the new items below require the agent to take action (change code, fix a failing check, or answer a bot's question).

Items that need action: change requests, bug reports, failing tests/builds/lints, requested changes in reviews, questions from bots that the agent must address.
Items that do NOT need action: approvals, praise, "LGTM", acknowledgements, purely informational bot summaries with no requested change, comments that only talk to other humans, flaky/infra failures that clearly aren't caused by the PR's code.

Set shouldFix=true if at least one item needs action, and list exactly those item ids (the bracketed ids) in "items". Give a one or two sentence "reason".

PR: {}
Title: {}

Description:
{}

## New items
{}
"#,
        input.pr_url,
        input.title,
        body,
        described.join("\n\n")
    )
}

pub struct FixGroup {
    pub pr_url: String,
    pub reason: String,
    pub items: Vec<ActivityItem>,
}

pub fn render_fix_prompt(template: &str, groups: &[FixGroup]) -> String {
    groups
        .iter()
        .map(|g| {
            let items_str = g
                .items
                .iter()
                .map(describe_item)
                .collect::<Vec<_>>()
                .join("\n\n");
            template
                .replace("{{prUrl}}", &g.pr_url)
                .replace("{{reason}}", &g.reason)
                .replace("{{items}}", &items_str)
        })
        .collect::<Vec<_>>()
        .join("\n\n---\n\n")
}

#[allow(clippy::too_many_arguments)]
pub fn render_ticket_prompt(
    template: &str,
    key: &str,
    url: &str,
    summary: &str,
    description: &str,
    cwd: &str,
    mode: &str,
    session_id: &str,
) -> String {
    // The agent's own session id (e.g. $CLAUDE_CODE_SESSION_ID) differs from Sentinel's id for
    // an ACP session, so `watch` must name Sentinel's id or the PR lands on a new session and
    // the ticket never moves to review.
    let mode_instructions = match mode {
        "pr" => "- Implement the ticket on a new branch, commit, push, and open a pull request that links the ticket.\n- Then stop and tell the user the PR is ready.".to_string(),
        "plan" => "- Explore the code and write an implementation plan for the ticket.\n- Then stop and wait for the user to approve the plan. Don't change code before they do.".to_string(),
        _ => format!("- Implement the ticket on a new branch, commit, push, and open a pull request that links the ticket.\n- Then hand the PR to Sentinel from this session: `sentinel watch <pr-url> --session {session_id}`. Sentinel moves the ticket to review and will resume this session with review comments and failing checks. Don't change the ticket's status yourself."),
    };
    let desc = if description.trim().is_empty() {
        "(empty)".into()
    } else {
        truncate(description.trim(), MAX_BODY * 2)
    };
    template
        .replace("{{key}}", key)
        .replace("{{url}}", url)
        .replace("{{summary}}", summary)
        .replace("{{description}}", &desc)
        .replace("{{cwd}}", cwd)
        .replace("{{modeInstructions}}", &mode_instructions)
        .replace("{{sessionId}}", session_id)
}

#[async_trait]
pub trait EvaluatorProvider: Send + Sync {
    async fn evaluate(&self, input: &EvalInput) -> Result<Verdict>;
}

#[derive(Debug, Clone)]
pub struct ClaudeEvaluator {
    pub command: String,
    pub model: String,
    pub max_budget_usd: f64,
    pub eval_cwd: PathBuf,
}

#[derive(Debug, Deserialize)]
struct CliEvalResult {
    is_error: Option<bool>,
    subtype: Option<String>,
    result: Option<serde_json::Value>,
    structured_output: Option<RawVerdict>,
    total_cost_usd: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawVerdict {
    should_fix: bool,
    #[serde(default)]
    reason: String,
    #[serde(default)]
    items: Vec<String>,
}

pub fn parse_claude_eval_json(stdout: &str) -> Result<Verdict> {
    let val: serde_json::Value = serde_json::from_str(stdout).context("evaluator returned non-JSON")?;
    let entry: CliEvalResult = if let Some(arr) = val.as_array() {
        let last = arr
            .iter()
            .rev()
            .find(|v| v.get("type").and_then(|t| t.as_str()) == Some("result"))
            .cloned()
            .unwrap_or(serde_json::Value::Object(Default::default()));
        serde_json::from_value(last)?
    } else {
        serde_json::from_value(val)?
    };
    if entry.is_error == Some(true) || entry.structured_output.is_none() {
        bail!(
            "evaluator failed ({}): {:?}",
            entry.subtype.as_deref().unwrap_or("error"),
            entry.result
        );
    }
    let raw = entry.structured_output.unwrap();
    Ok(Verdict {
        should_fix: raw.should_fix,
        reason: raw.reason,
        items: raw.items,
        cost_usd: entry.total_cost_usd,
    })
}

#[async_trait]
impl EvaluatorProvider for ClaudeEvaluator {
    async fn evaluate(&self, input: &EvalInput) -> Result<Verdict> {
        std::fs::create_dir_all(&self.eval_cwd)?;
        let mut cmd = Command::new(&self.command);
        cmd.args([
            "-p",
            "--model",
            &self.model,
            "--output-format",
            "json",
            "--json-schema",
            EVAL_SCHEMA_JSON,
            "--tools",
            "",
            "--no-session-persistence",
            "--strict-mcp-config",
            "--disable-slash-commands",
        ]);
        if self.max_budget_usd > 0.0 {
            cmd.args(["--max-budget-usd", &self.max_budget_usd.to_string()]);
        }
        cmd.current_dir(&self.eval_cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        for key in [
            "CLAUDECODE",
            "CLAUDE_CODE_SESSION_ID",
            "CLAUDE_CODE_ENTRYPOINT",
            "CLAUDE_CODE_CHILD_SESSION",
            "CLAUDE_PID",
            "CODEX_THREAD_ID",
            "CODEX_TOOL_CALL_ID",
        ] {
            cmd.env_remove(key);
        }

        let mut child = cmd
            .spawn()
            .with_context(|| format!("failed to spawn evaluator `{}`", self.command))?;
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(build_eval_prompt(input).as_bytes()).await?;
        }
        let out = child.wait_with_output().await?;
        let stdout = String::from_utf8_lossy(&out.stdout);
        parse_claude_eval_json(&stdout).with_context(|| {
            format!(
                "evaluator exit {:?}: {}",
                out.status.code(),
                String::from_utf8_lossy(&out.stderr).trim()
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_message_array_and_object_verdicts() {
        let arr = r#"[{"type":"assistant"},{"type":"result","total_cost_usd":0.012,"structured_output":{"shouldFix":true,"reason":"Fix lint","items":["inline:1"]}}]"#;
        let v = parse_claude_eval_json(arr).unwrap();
        assert!(v.should_fix);
        assert_eq!(v.items, vec!["inline:1"]);
        assert_eq!(v.cost_usd, Some(0.012));
    }

    #[test]
    fn pr_watch_ticket_prompt_names_sentinel_session() {
        let p = render_ticket_prompt(
            "{{key}} {{modeInstructions}}",
            "CP-1",
            "https://jira/CP-1",
            "s",
            "d",
            "/w",
            "pr-watch",
            "sid-123",
        );
        assert!(p.contains("`sentinel watch <pr-url> --session sid-123`"));
        let plan = render_ticket_prompt("{{modeInstructions}}", "CP-1", "u", "s", "d", "/w", "plan", "sid-123");
        assert!(!plan.contains("sentinel watch"));
    }
}
