use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use sentinel_protocol::{AgentKind, CreateBotRequest, agent_mode_from_legacy_permission_mode};
use serde::Deserialize;

const RESERVED_HANDLES: &[&str] = &["all", "everyone", "here", "human", "user", "system"];

/// Normalizes a bot slug/handle into lowercase `[a-z][a-z0-9_-]{0,23}` and rejects reserved names.
pub fn normalize_bot_handle(raw: &str) -> Result<String> {
    let trimmed = raw.trim().trim_start_matches('@').to_ascii_lowercase();
    if trimmed.is_empty() {
        bail!("bot handle cannot be empty");
    }
    let mut out = String::with_capacity(trimmed.len());
    for ch in trimmed.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch);
        } else if ch.is_ascii_whitespace() {
            out.push('-');
        }
    }
    let out = out.trim_matches(|c| c == '-' || c == '_').to_string();
    if out.is_empty() {
        bail!("bot handle '{raw}' contains no valid identifier characters");
    }
    if !out.chars().next().unwrap().is_ascii_alphabetic() {
        bail!("bot handle '{out}' must start with a letter a-z");
    }
    if out.len() > 24 {
        bail!("bot handle '{out}' exceeds 24 characters");
    }
    if RESERVED_HANDLES.contains(&out.as_str()) {
        bail!("bot handle '@{out}' is reserved");
    }
    Ok(out)
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
struct BotFileFrontmatter {
    slug: Option<String>,
    name: Option<String>,
    avatar: Option<String>,
    color: Option<String>,
    agent: Option<String>,
    model: Option<String>,
    effort: Option<String>,
    /// The agent's own permission mode (e.g. `acceptEdits`).
    mode: Option<String>,
    /// Before agents' own modes: `ask`, `auto_edit` or `auto_all`, mapped to a `mode`.
    permission_mode: Option<String>,
    role: Option<String>,
    can_edit: Option<bool>,
}

/// Parses a Markdown bot persona file (`~/.config/sentinel/bots/<slug>.md` or `<cwd>/.sentinel/bots/<slug>.md`).
///
/// Optional YAML frontmatter between `---` lines configures metadata; the remaining Markdown body
/// becomes `instructions_md`.
pub fn parse_bot_spec_file(path: &Path) -> Result<CreateBotRequest> {
    let raw = fs::read_to_string(path)
        .with_context(|| format!("failed reading bot spec {}", path.display()))?;
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("bot")
        .to_string();

    let (fm, body) = split_frontmatter(&raw)?;
    let slug = normalize_bot_handle(fm.slug.as_deref().unwrap_or(&stem))?;
    let name = fm
        .name
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| title_case_slug(&slug));
    let agent = fm
        .agent
        .as_deref()
        .and_then(AgentKind::from_str_loose)
        .unwrap_or(AgentKind::Agy);
    let mode = fm.mode.filter(|s| !s.trim().is_empty()).or_else(|| {
        fm.permission_mode
            .as_deref()
            .and_then(agent_mode_from_legacy_permission_mode)
            .map(str::to_string)
    });

    Ok(CreateBotRequest {
        slug,
        name,
        avatar: fm
            .avatar
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "🤖".to_string()),
        color: fm
            .color
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "emerald".to_string()),
        agent,
        model: fm.model.filter(|s| !s.trim().is_empty()),
        effort: fm.effort.filter(|s| !s.trim().is_empty()),
        mode,
        role: fm.role.unwrap_or_default().trim().to_string(),
        can_edit: fm.can_edit.unwrap_or(true),
        instructions_md: body.trim().to_string(),
        instructions_path: Some(path.display().to_string()),
    })
}

/// Discovers Markdown bot specs in `<sentinel_home>/bots/*.md` and optionally `<cwd>/.sentinel/bots/*.md`.
/// Repo-local specs with the same slug override global ones.
pub fn discover_bot_spec_files(
    sentinel_home: &Path,
    cwd: Option<&Path>,
) -> Vec<(PathBuf, Result<CreateBotRequest>)> {
    let mut dirs = vec![sentinel_home.join("bots")];
    if let Some(dir) = cwd {
        dirs.push(dir.join(".sentinel").join("bots"));
    }

    let mut out = Vec::new();
    for dir in dirs {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut files: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.is_file()
                    && p.extension()
                        .and_then(|e| e.to_str())
                        .is_some_and(|e| e.eq_ignore_ascii_case("md"))
            })
            .collect();
        files.sort();
        for file in files {
            let parsed = parse_bot_spec_file(&file);
            out.push((file, parsed));
        }
    }
    out
}

fn split_frontmatter(raw: &str) -> Result<(BotFileFrontmatter, String)> {
    let normalized = raw.replace("\r\n", "\n");
    if let Some(rest) = normalized.strip_prefix("---\n")
        && let Some(end) = rest.find("\n---\n")
    {
        let yaml = &rest[..end];
        let body = &rest[end + 5..];
        let fm: BotFileFrontmatter =
            serde_yml::from_str(yaml).context("invalid YAML frontmatter in bot spec")?;
        return Ok((fm, body.to_string()));
    }
    Ok((BotFileFrontmatter::default(), normalized))
}

fn title_case_slug(slug: &str) -> String {
    slug.split(['-', '_'])
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_and_validates_bot_handles() {
        assert_eq!(normalize_bot_handle("@Rust_Bot").unwrap(), "rust_bot");
        assert_eq!(normalize_bot_handle("  UI Helper ").unwrap(), "ui-helper");
        assert!(normalize_bot_handle("all").is_err());
        assert!(normalize_bot_handle("@human").is_err());
        assert!(normalize_bot_handle("123bot").is_err());
        assert!(normalize_bot_handle("").is_err());
    }

    #[test]
    fn parses_markdown_bot_spec_with_frontmatter() {
        let dir = std::env::temp_dir().join(format!("sentinel-bot-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("architect.md");
        fs::write(
            &path,
            "---\nname: System Architect\navatar: \"🏗️\"\ncolor: sky\nagent: opencode\nrole: Designs clean APIs and reviews tradeoffs\ncan_edit: false\n---\n\n# System Architect\n\nFocus on boundaries and simplicity.\n",
        )
        .unwrap();

        let parsed = parse_bot_spec_file(&path).unwrap();
        assert_eq!(parsed.slug, "architect");
        assert_eq!(parsed.name, "System Architect");
        assert_eq!(parsed.avatar, "🏗️");
        assert_eq!(parsed.color, "sky");
        assert_eq!(parsed.agent, AgentKind::Opencode);
        assert!(!parsed.can_edit);
        assert!(parsed.instructions_md.contains("Focus on boundaries"));

        let _ = fs::remove_dir_all(&dir);
    }
}
