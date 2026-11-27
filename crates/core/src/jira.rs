use std::sync::{Arc, Mutex, OnceLock};

use anyhow::{Context, Result, bail};
use regex::Regex;
use serde::Deserialize;
use tokio::process::Command;

#[derive(Debug, Clone)]
pub struct JiraTicket {
    pub key: String,
    pub summary: String,
    pub status: String,
    pub description: String,
    pub url: String,
}

pub fn jql_string(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

pub fn ticket_jql(label: &str, statuses: &[String]) -> String {
    let st = statuses
        .iter()
        .map(|s| jql_string(s))
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "assignee = currentUser() AND labels = {} AND status IN ({st}) ORDER BY created ASC",
        jql_string(label)
    )
}

pub fn keys_jql(keys: &[String]) -> String {
    let ks = keys
        .iter()
        .map(|k| jql_string(k))
        .collect::<Vec<_>>()
        .join(", ");
    format!("key IN ({ks})")
}

pub fn description_text(val: &serde_json::Value) -> String {
    match val {
        serde_json::Value::Null => String::new(),
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Object(map) => {
            let node_type = map.get("type").and_then(|v| v.as_str()).unwrap_or("");
            match node_type {
                "text" => {
                    let text = map.get("text").and_then(|v| v.as_str()).unwrap_or("");
                    let href = map
                        .get("marks")
                        .and_then(|v| v.as_array())
                        .and_then(|marks| {
                            marks.iter().find_map(|m| {
                                if m.get("type").and_then(|t| t.as_str()) == Some("link") {
                                    m.get("attrs")
                                        .and_then(|a| a.get("href"))
                                        .and_then(|h| h.as_str())
                                } else {
                                    None
                                }
                            })
                        });
                    if let Some(h) = href
                        && h != text
                    {
                        format!("{text} ({h})")
                    } else {
                        text.to_string()
                    }
                }
                "hardBreak" => "\n".into(),
                "inlineCard" | "blockCard" | "embedCard" => map
                    .get("attrs")
                    .and_then(|a| a.get("url"))
                    .and_then(|u| u.as_str())
                    .unwrap_or("")
                    .to_string(),
                "mention" => map
                    .get("attrs")
                    .and_then(|a| a.get("text"))
                    .and_then(|t| t.as_str())
                    .unwrap_or("")
                    .to_string(),
                "emoji" => map
                    .get("attrs")
                    .and_then(|a| {
                        a.get("text")
                            .or_else(|| a.get("shortName"))
                            .and_then(|s| s.as_str())
                    })
                    .unwrap_or("")
                    .to_string(),
                "rule" => "---\n".into(),
                "listItem" => {
                    let inner = map
                        .get("content")
                        .and_then(|v| v.as_array())
                        .map(|arr| arr.iter().map(description_text).collect::<String>())
                        .unwrap_or_default();
                    format!("- {}\n", inner.trim_end())
                }
                _ => {
                    let inner = map
                        .get("content")
                        .and_then(|v| v.as_array())
                        .map(|arr| arr.iter().map(description_text).collect::<String>())
                        .unwrap_or_default();
                    if matches!(node_type, "paragraph" | "heading" | "codeBlock" | "blockquote") {
                        format!("{inner}\n")
                    } else {
                        inner
                    }
                }
            }
        }
        other => other.to_string(),
    }
}

pub fn browse_url(self_link: Option<&str>, key: &str, site: Option<&str>) -> String {
    if let Some(s) = site {
        let cleaned = s
            .trim_start_matches("https://")
            .trim_start_matches("http://")
            .trim_end_matches('/');
        return format!("https://{cleaned}/browse/{key}");
    }
    if let Some(link) = self_link
        && let Some(rest) = link
            .strip_prefix("https://")
            .or_else(|| link.strip_prefix("http://"))
        && let Some(host) = rest.split('/').next()
    {
        return format!("https://{host}/browse/{key}");
    }
    key.to_string()
}

pub fn parse_auth_site(stdout: &str) -> Option<String> {
    static SITE_RE: OnceLock<Regex> = OnceLock::new();
    let re = SITE_RE.get_or_init(|| Regex::new(r"(?m)^\s*Site:\s*(\S+)").unwrap());
    re.captures(stdout).map(|c| c[1].to_string())
}

pub fn parse_search(stdout: &str, site: Option<&str>) -> Result<Vec<JiraTicket>> {
    #[derive(Deserialize)]
    struct RawIssue {
        key: Option<String>,
        #[serde(rename = "self")]
        self_link: Option<String>,
        fields: Option<RawFields>,
    }
    #[derive(Deserialize)]
    struct RawFields {
        summary: Option<String>,
        status: Option<serde_json::Value>,
        description: Option<serde_json::Value>,
    }

    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let val: serde_json::Value = serde_json::from_str(trimmed)?;
    let issues_val = if val.is_array() {
        val
    } else {
        val.get("issues")
            .cloned()
            .unwrap_or(serde_json::Value::Array(Vec::new()))
    };
    let issues: Vec<RawIssue> = serde_json::from_value(issues_val)?;
    let mut out = Vec::new();
    for i in issues {
        let Some(key) = i.key else { continue };
        let (summary, status, description) = if let Some(f) = i.fields {
            let st = match f.status {
                Some(serde_json::Value::String(s)) => s,
                Some(serde_json::Value::Object(m)) => m
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                _ => String::new(),
            };
            let desc = f
                .description
                .as_ref()
                .map(description_text)
                .unwrap_or_default()
                .trim()
                .to_string();
            (f.summary.unwrap_or_default(), st, desc)
        } else {
            (String::new(), String::new(), String::new())
        };
        let url = browse_url(i.self_link.as_deref(), &key, site);
        out.push(JiraTicket {
            key,
            summary,
            status,
            description,
            url,
        });
    }
    Ok(out)
}

#[derive(Clone)]
pub struct AcliJira {
    command: String,
    site: Arc<Mutex<Option<String>>>,
}

impl AcliJira {
    pub fn new(command: String) -> Self {
        Self {
            command,
            site: Arc::new(Mutex::new(None)),
        }
    }

    async fn site_name(&self) -> Option<String> {
        if let Some(s) = self.site.lock().unwrap().clone() {
            return Some(s);
        }
        let out = Command::new(&self.command)
            .args(["jira", "auth", "status"])
            .output()
            .await
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let parsed = parse_auth_site(&String::from_utf8_lossy(&out.stdout));
        *self.site.lock().unwrap() = parsed.clone();
        parsed
    }

    pub async fn search(&self, jql: &str) -> Result<Vec<JiraTicket>> {
        let out = Command::new(&self.command)
            .args([
                "jira",
                "workitem",
                "search",
                "--jql",
                jql,
                "--fields",
                "key,summary,status,description",
                "--paginate",
                "--json",
            ])
            .output()
            .await
            .with_context(|| format!("failed to run `{}`", self.command))?;
        if !out.status.success() {
            bail!(
                "acli search failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        let site = self.site_name().await;
        parse_search(&String::from_utf8_lossy(&out.stdout), site.as_deref())
    }

    pub async fn transition(&self, key: &str, status: &str) -> Result<()> {
        let out = Command::new(&self.command)
            .args([
                "jira",
                "workitem",
                "transition",
                "--key",
                key,
                "--status",
                status,
                "--yes",
            ])
            .output()
            .await
            .with_context(|| format!("failed to run `{}`", self.command))?;
        if !out.status.success() {
            bail!(
                "acli transition failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            );
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_jql_and_walks_adf() {
        let jql = ticket_jql("sentinel", &["To Do".into(), "In Progress".into()]);
        assert!(jql.contains(r#"labels = "sentinel""#));
        assert!(jql.contains(r#"status IN ("To Do", "In Progress")"#));

        let adf = serde_json::json!({
            "type": "doc",
            "content": [{
                "type": "paragraph",
                "content": [
                    {"type": "text", "text": "Fix "},
                    {"type": "text", "text": "docs", "marks": [{"type": "link", "attrs": {"href": "https://example.com"}}]}
                ]
            }]
        });
        assert_eq!(description_text(&adf).trim(), "Fix docs (https://example.com)");
    }
}
