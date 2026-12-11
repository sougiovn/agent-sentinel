use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use sentinel_protocol::{AgentCommandInfo, AgentCommandKind, AgentKind, SessionSummary};
use serde::Deserialize;

/// OpenCode scans skill sources this deep (directories below the source root).
const MAX_SKILL_DEPTH: usize = 6;

#[derive(Debug, Default, Deserialize)]
struct SkillFrontmatter {
    description: Option<String>,
    metadata: Option<serde_yml::Value>,
    #[serde(rename = "disable-model-invocation")]
    disable_model_invocation: Option<serde_yml::Value>,
}

/// Global skills and the names used to recognize skills an agent advertises as commands.
#[derive(Debug, Default)]
pub struct SkillCatalog {
    known_names: HashSet<String>,
    opencode_skills: Vec<AgentCommandInfo>,
}

impl SkillCatalog {
    /// Marks commands that are known global skills, so the composer knows they can be mentioned
    /// inline. ACP v1 has no skill type of its own.
    pub fn classify(&self, commands: &mut [AgentCommandInfo]) {
        for command in commands {
            if self.is_skill_name(&command.name) {
                command.kind = AgentCommandKind::Skill;
            }
        }
    }

    /// Applies classification and, for OpenCode, appends global skills its adapter doesn't list.
    pub fn apply(&self, summary: &mut SessionSummary) {
        self.classify(&mut summary.available_commands);
        let commands = std::mem::take(&mut summary.available_commands);
        summary.available_commands = if summary.agent == AgentKind::Opencode {
            merge_skill_commands(commands, self.opencode_skills.clone())
        } else {
            dedupe_commands(commands)
        };
    }

    pub fn opencode_skills(&self) -> &[AgentCommandInfo] {
        &self.opencode_skills
    }

    fn is_skill_name(&self, name: &str) -> bool {
        let name = name
            .strip_prefix('$')
            .or_else(|| name.strip_prefix("skill:"))
            .unwrap_or(name);
        self.known_names.contains(name)
    }
}

/// Applies skill classification and OpenCode's missing skills to a session summary.
pub fn apply_skill_metadata(summary: &mut SessionSummary) {
    global_skill_catalog().apply(summary);
}

/// Skills OpenCode loads globally, in its precedence order (later sources win).
///
/// OpenCode's ACP adapter does not list these as commands yet. They are ordinary commands to
/// OpenCode, so Sentinel adds them to the advertised list for OpenCode sessions only.
pub fn global_skill_catalog() -> SkillCatalog {
    let mut opencode_roots = Vec::new();
    let mut known_roots = Vec::new();
    let home = std::env::var_os("HOME").map(PathBuf::from);
    if let Some(home) = &home {
        // OpenCode's Claude Code and .agents compatibility sources.
        known_roots.push(home.join(".claude/skills"));
        known_roots.push(home.join(".agents/skills"));
        // Other agents' global skill roots, used only to recognize their advertised skills.
        known_roots.push(home.join(".codex/skills"));
        known_roots.push(home.join(".gemini/config/skill"));
        known_roots.push(home.join(".gemini/config/skills"));
        opencode_roots.push(home.join(".claude/skills"));
        opencode_roots.push(home.join(".agents/skills"));
    }
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| home.map(|home| home.join(".config")));
    if let Some(config) = config {
        let opencode = config.join("opencode");
        opencode_roots.push(opencode.join("skill"));
        opencode_roots.push(opencode.join("skills"));
        known_roots.push(opencode.join("skill"));
        known_roots.push(opencode.join("skills"));
    }

    let known_names = load_skill_commands(&known_roots)
        .into_iter()
        .map(|skill| skill.name)
        .collect();
    SkillCatalog {
        known_names,
        opencode_skills: load_skill_commands(&opencode_roots),
    }
}

/// Keeps the agent's order and the first entry for each command name. Adapters can advertise the
/// same skill twice (a built-in and a skill entry), so every list is deduplicated.
pub fn dedupe_commands(commands: Vec<AgentCommandInfo>) -> Vec<AgentCommandInfo> {
    let mut seen = HashSet::new();
    commands
        .into_iter()
        .filter(|command| seen.insert(command.name.clone()))
        .collect()
}

/// Adds discovered skills after the agent's own commands, keeping the agent's entry when a
/// skill has the same name. This prevents duplicates when OpenCode starts advertising skills.
pub fn merge_skill_commands(
    commands: Vec<AgentCommandInfo>,
    skills: Vec<AgentCommandInfo>,
) -> Vec<AgentCommandInfo> {
    let mut out = dedupe_commands(commands);
    let mut seen: HashSet<String> = out.iter().map(|command| command.name.clone()).collect();
    for skill in skills {
        if seen.insert(skill.name.clone()) {
            out.push(skill);
        }
    }
    out
}

/// Reads skills from explicit source roots. Split from [`global_skill_catalog`] so tests never
/// touch the real home directory.
pub fn load_skill_commands(roots: &[PathBuf]) -> Vec<AgentCommandInfo> {
    let mut by_name: BTreeMap<String, AgentCommandInfo> = BTreeMap::new();
    for root in roots {
        for skill in scan_root(root) {
            by_name.insert(skill.name.clone(), skill);
        }
    }
    by_name.into_values().collect()
}

fn scan_root(root: &Path) -> Vec<AgentCommandInfo> {
    let mut files = Vec::new();
    collect_skill_files(root, 0, &mut files);
    // OpenCode scans sorted paths, and a later file with the same id replaces an earlier one.
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let mut out = Vec::new();
    for (_, id, path) in files {
        if let Some(description) = read_skill(&path) {
            out.push(AgentCommandInfo {
                name: id,
                description,
                input_hint: None,
                kind: AgentCommandKind::Skill,
            });
        }
    }
    out
}

/// Collects `(path, id, file)` for every skill file under `dir`. A directory with `SKILL.md` is
/// one skill and is not searched further; at the source root, plain `.md` files are skills too.
fn collect_skill_files(dir: &Path, depth: usize, out: &mut Vec<(PathBuf, String, PathBuf)>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut children = Vec::new();
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if name.starts_with('.') || name == "node_modules" {
            continue;
        }
        let path = entry.path();
        // Follow symlinks, including the global skills directory itself.
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        children.push((name, path, meta.is_file()));
    }

    if let Some((_, path, _)) = children
        .iter()
        .find(|(name, _, is_file)| *is_file && name == "SKILL.md")
    {
        if let Some(id) = dir.file_name().and_then(|name| name.to_str()) {
            out.push((path.clone(), id.to_string(), path.clone()));
        }
        return;
    }

    if depth == 0 {
        for (name, path, is_file) in &children {
            if *is_file && let Some(id) = name.strip_suffix(".md") {
                out.push((path.clone(), id.to_string(), path.clone()));
            }
        }
    }

    if depth < MAX_SKILL_DEPTH {
        for (_, path, is_file) in &children {
            if !*is_file {
                collect_skill_files(path, depth + 1, out);
            }
        }
    }
}

fn read_skill(path: &Path) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    let normalized = raw.replace("\r\n", "\n");
    let frontmatter = parse_frontmatter(&normalized)?;
    if !advertised(&frontmatter) {
        return None;
    }
    let description = frontmatter.description?;
    let description = description.split_whitespace().collect::<Vec<_>>().join(" ");
    (!description.is_empty()).then_some(description)
}

fn parse_frontmatter(raw: &str) -> Option<SkillFrontmatter> {
    let rest = raw.strip_prefix("---\n")?;
    let end = rest.find("\n---\n")?;
    serde_yml::from_str(&rest[..end]).ok()
}

/// OpenCode omits skills with `disable-model-invocation` or `metadata.opencode/autoinvoke: false`
/// from the list the model can discover. Match that, so the composer shows the same set.
fn advertised(frontmatter: &SkillFrontmatter) -> bool {
    if frontmatter
        .disable_model_invocation
        .as_ref()
        .and_then(value_bool)
        == Some(true)
    {
        return false;
    }
    let Some(metadata) = frontmatter.metadata.as_ref() else {
        return true;
    };
    let direct = metadata.get("opencode/autoinvoke").and_then(value_bool);
    let nested = metadata
        .get("opencode")
        .and_then(|opencode| opencode.get("autoinvoke"))
        .and_then(value_bool);
    direct.or(nested) != Some(false)
}

fn value_bool(value: &serde_yml::Value) -> Option<bool> {
    match value {
        serde_yml::Value::Bool(value) => Some(*value),
        serde_yml::Value::String(value) => match value.trim().to_ascii_lowercase().as_str() {
            "true" => Some(true),
            "false" => Some(false),
            _ => None,
        },
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "sentinel-agent-skills-{name}-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_skill(dir: &Path, relative: &str, frontmatter: &str) {
        let path = dir.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, format!("---\n{frontmatter}\n---\n\n# Skill\n")).unwrap();
    }

    fn names(skills: &[AgentCommandInfo]) -> Vec<&str> {
        skills.iter().map(|skill| skill.name.as_str()).collect()
    }

    fn command(name: &str) -> AgentCommandInfo {
        AgentCommandInfo {
            name: name.into(),
            description: name.into(),
            input_hint: None,
            kind: AgentCommandKind::Command,
        }
    }

    #[test]
    fn scans_nested_skill_directories_flat_files_and_symlinked_roots() {
        let root = temp_dir("scan");
        write_skill(&root, "review/SKILL.md", "description: Review changes");
        write_skill(&root, "team/release/SKILL.md", "description: Cut a release");
        write_skill(&root, ".hidden/SKILL.md", "description: Hidden");
        fs::write(
            root.join("standalone.md"),
            "---\ndescription: Standalone\n---\n",
        )
        .unwrap();

        let link = root.with_extension("link");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&root, &link).unwrap();

        let skills = load_skill_commands(&[link]);
        assert_eq!(names(&skills), ["release", "review", "standalone"]);
        assert_eq!(skills[1].description, "Review changes");
        assert_eq!(skills[1].kind, AgentCommandKind::Skill);
    }

    #[test]
    fn skips_hidden_and_unadvertised_skills() {
        let root = temp_dir("hidden");
        write_skill(&root, "visible/SKILL.md", "description: Visible");
        write_skill(
            &root,
            "disabled/SKILL.md",
            "description: Disabled\ndisable-model-invocation: true",
        );
        write_skill(
            &root,
            "metadata-disabled/SKILL.md",
            "description: Disabled\nmetadata:\n  opencode/autoinvoke: false",
        );
        write_skill(&root, "no-description/SKILL.md", "name: No description");
        write_skill(&root, "empty-description/SKILL.md", "description: \"  \"");

        let skills = load_skill_commands(&[root]);
        assert_eq!(names(&skills), ["visible"]);
    }

    #[test]
    fn later_sources_replace_earlier_ones_with_the_same_id() {
        let older = temp_dir("older");
        let newer = temp_dir("newer");
        write_skill(&older, "shared/SKILL.md", "description: Older");
        write_skill(&newer, "shared/SKILL.md", "description: Newer");

        let skills = load_skill_commands(&[older, newer]);
        assert_eq!(names(&skills), ["shared"]);
        assert_eq!(skills[0].description, "Newer");
    }

    #[test]
    fn classifies_prefixed_and_plain_skill_names() {
        let catalog = SkillCatalog {
            known_names: ["pdf", "grill-me"].into_iter().map(String::from).collect(),
            opencode_skills: Vec::new(),
        };
        let mut commands = vec![command("pdf"), command("$grill-me"), command("skill:pdf"), command("review")];
        catalog.classify(&mut commands);
        assert_eq!(commands[0].kind, AgentCommandKind::Skill);
        assert_eq!(commands[1].kind, AgentCommandKind::Skill);
        assert_eq!(commands[2].kind, AgentCommandKind::Skill);
        assert_eq!(commands[3].kind, AgentCommandKind::Command);
    }

    #[test]
    fn dedupe_keeps_the_first_entry() {
        let commands = vec![
            command("review"),
            AgentCommandInfo {
                kind: AgentCommandKind::Skill,
                ..command("review")
            },
            command("init"),
        ];
        let deduped = dedupe_commands(commands);
        assert_eq!(names(&deduped), ["review", "init"]);
        assert_eq!(deduped[0].kind, AgentCommandKind::Command);
    }

    #[test]
    fn merges_without_duplicating_agent_commands() {
        let commands = vec![
            command("init"),
            AgentCommandInfo {
                description: "Agent's review".into(),
                ..command("review")
            },
            command("review"),
        ];
        let skills = vec![
            AgentCommandInfo {
                kind: AgentCommandKind::Skill,
                description: "Skill review".into(),
                ..command("review")
            },
            AgentCommandInfo {
                kind: AgentCommandKind::Skill,
                ..command("grill-me")
            },
        ];

        let merged = merge_skill_commands(commands, skills);
        assert_eq!(names(&merged), ["init", "review", "grill-me"]);
        assert_eq!(merged[1].description, "Agent's review");
        assert_eq!(merged[2].kind, AgentCommandKind::Skill);
    }
}
