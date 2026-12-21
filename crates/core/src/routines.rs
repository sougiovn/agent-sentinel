use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use anyhow::{Context, Result, bail};
use chrono::{Datelike, Duration, Local, NaiveDate, TimeZone, Timelike};
use leash_protocol::{RoutineEmitDef, RoutineKind};
use regex::Regex;
use serde::Deserialize;

use crate::bun_runtime::run_bun_install;
use crate::config::{SESSION_ID_PLACEHOLDER, ensure_session_id_line};
use crate::worktrees::expand_home;

pub fn is_valid_id(id: &str) -> bool {
    static ID_RE: OnceLock<Regex> = OnceLock::new();
    let re = ID_RE.get_or_init(|| Regex::new(r"^[a-z0-9]+(?:-[a-z0-9]+)*$").unwrap());
    re.is_match(id)
}

pub const ROUTINE_FILE: &str = "ROUTINE.md";
pub const ROUTINE_MANIFEST_FILE: &str = "routine.toml";
pub const ROUTINE_SCRIPT_TS: &str = "routine.ts";
pub const ROUTINE_SCRIPT_JS: &str = "routine.js";
pub const DEFAULT_ROUTINE_TIMEOUT_SEC: u64 = 60;

#[derive(Debug, Clone)]
pub struct Cron {
    pub source: String,
    pub minutes: Vec<u32>,
    pub hours: Vec<u32>,
    pub days: HashSet<u32>,
    pub months: HashSet<u32>,
    pub weekdays: HashSet<u32>,
    pub any_day: bool,
    pub any_weekday: bool,
}

struct FieldSpec<'a> {
    name: &'a str,
    min: u32,
    max: u32,
    names: &'a [&'a str],
    name_base: u32,
}

const MONTHS: &[&str] = &[
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];
const WEEKDAYS: &[&str] = &["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const FIELDS: &[FieldSpec<'static>] = &[
    FieldSpec {
        name: "minute",
        min: 0,
        max: 59,
        names: &[],
        name_base: 0,
    },
    FieldSpec {
        name: "hour",
        min: 0,
        max: 23,
        names: &[],
        name_base: 0,
    },
    FieldSpec {
        name: "day of month",
        min: 1,
        max: 31,
        names: &[],
        name_base: 0,
    },
    FieldSpec {
        name: "month",
        min: 1,
        max: 12,
        names: MONTHS,
        name_base: 1,
    },
    FieldSpec {
        name: "day of week",
        min: 0,
        max: 7,
        names: WEEKDAYS,
        name_base: 0,
    },
];

fn parse_value(text: &str, spec: &FieldSpec<'_>) -> Result<u32> {
    let lower = text.to_ascii_lowercase();
    if let Some(pos) = spec.names.iter().position(|&n| n == lower) {
        return Ok(pos as u32 + spec.name_base);
    }
    let n: u32 = text
        .parse()
        .map_err(|_| anyhow::anyhow!("{}: \"{text}\" is not a number", spec.name))?;
    if n < spec.min || n > spec.max {
        bail!("{}: {n} is outside {}-{}", spec.name, spec.min, spec.max);
    }
    Ok(n)
}

fn parse_field(text: &str, spec: &FieldSpec<'_>) -> Result<Vec<u32>> {
    let mut out = HashSet::new();
    for part in text.split(',') {
        if part.is_empty() {
            bail!("{}: empty list item in \"{text}\"", spec.name);
        }
        let mut slash = part.split('/');
        let range = slash.next().unwrap();
        let step_text = slash.next();
        if slash.next().is_some() {
            bail!("{}: \"{part}\" has more than one \"/\"", spec.name);
        }
        let step: u32 = match step_text {
            Some(s) => {
                let n: u32 = s.parse().map_err(|_| {
                    anyhow::anyhow!("{}: step \"{s}\" must be a positive number", spec.name)
                })?;
                if n == 0 {
                    bail!("{}: step \"{s}\" must be a positive number", spec.name);
                }
                n
            }
            None => 1,
        };
        let (lo, hi) = if range == "*" {
            (spec.min, spec.max)
        } else if let Some((a, b)) = range.split_once('-') {
            if b.contains('-') || a.is_empty() || b.is_empty() {
                bail!("{}: bad range \"{range}\"", spec.name);
            }
            let lo = parse_value(a, spec)?;
            let hi = parse_value(b, spec)?;
            if lo > hi {
                bail!("{}: range \"{range}\" goes backwards", spec.name);
            }
            (lo, hi)
        } else {
            let lo = parse_value(range, spec)?;
            let hi = if step_text.is_some() { spec.max } else { lo };
            (lo, hi)
        };
        let mut v = lo;
        while v <= hi {
            out.insert(v);
            v += step;
        }
    }
    let mut list: Vec<u32> = out.into_iter().collect();
    list.sort_unstable();
    Ok(list)
}

pub fn parse_cron(expr: &str) -> Result<Cron> {
    let source = expr.trim().to_string();
    let expanded = match source.to_ascii_lowercase().as_str() {
        "@hourly" => "0 * * * *",
        "@daily" | "@midnight" => "0 0 * * *",
        "@weekly" => "0 0 * * 0",
        "@monthly" => "0 0 1 * *",
        "@yearly" | "@annually" => "0 0 1 1 *",
        _ => source.as_str(),
    };
    if expanded.starts_with('@') {
        bail!("unknown macro \"{source}\"");
    }
    let parts: Vec<&str> = expanded.split_whitespace().collect();
    if parts.len() != 5 {
        bail!(
            "expected 5 fields (minute hour day-of-month month day-of-week), got {}",
            parts.len()
        );
    }
    let minutes = parse_field(parts[0], &FIELDS[0])?;
    let hours = parse_field(parts[1], &FIELDS[1])?;
    let days = parse_field(parts[2], &FIELDS[2])?.into_iter().collect();
    let months = parse_field(parts[3], &FIELDS[3])?.into_iter().collect();
    let weekdays = parse_field(parts[4], &FIELDS[4])?
        .into_iter()
        .map(|d| d % 7)
        .collect();
    let any_day = parts[2].starts_with('*');
    let any_weekday = parts[4].starts_with('*');
    Ok(Cron {
        source,
        minutes,
        hours,
        days,
        months,
        weekdays,
        any_day,
        any_weekday,
    })
}

fn matches_day(c: &Cron, date: NaiveDate) -> bool {
    if !c.months.contains(&date.month()) {
        return false;
    }
    let dom = c.days.contains(&date.day());
    let dow = c.weekdays.contains(&date.weekday().num_days_from_sunday());
    if c.any_day && c.any_weekday {
        true
    } else if c.any_day {
        dow
    } else if c.any_weekday {
        dom
    } else {
        dom || dow
    }
}

pub fn last_fire_today_ms(c: &Cron, now_ms: i64) -> Option<i64> {
    let dt = Local.timestamp_millis_opt(now_ms).single()?;
    let date = dt.date_naive();
    if !matches_day(c, date) {
        return None;
    }
    for &hour in c.hours.iter().rev() {
        if hour > dt.hour() {
            continue;
        }
        for &minute in c.minutes.iter().rev() {
            let naive = date.and_hms_opt(hour, minute, 0)?;
            if let Some(candidate) = Local.from_local_datetime(&naive).earliest() {
                let ts = candidate.timestamp_millis();
                if ts <= now_ms {
                    return Some(ts);
                }
            }
        }
    }
    None
}

pub fn next_fire_ms(c: &Cron, now_ms: i64) -> Option<i64> {
    let dt = Local.timestamp_millis_opt(now_ms).single()?;
    let start_date = dt.date_naive();
    for offset in 0..(366 * 8) {
        let day = start_date + Duration::days(offset);
        if !matches_day(c, day) {
            continue;
        }
        for &hour in &c.hours {
            for &minute in &c.minutes {
                let Some(naive) = day.and_hms_opt(hour, minute, 0) else {
                    continue;
                };
                if let Some(candidate) = Local.from_local_datetime(&naive).earliest() {
                    let ts = candidate.timestamp_millis();
                    if ts > now_ms {
                        return Some(ts);
                    }
                }
            }
        }
    }
    None
}

#[derive(Debug, Clone)]
pub struct RoutineDef {
    pub id: String,
    pub dir: String,
    pub name: String,
    pub description: String,
    pub kind: RoutineKind,
    pub schedule: Option<String>,
    pub cron: Option<Cron>,
    pub interval_sec: Option<u64>,
    /// Execution timeout in seconds for scripted routines (default 60).
    pub timeout_sec: u64,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub cwd: String,
    pub enabled: bool,
    /// Markdown instructions (for `RoutineKind::Markdown`).
    pub body: String,
    /// Script source (for `RoutineKind::Script`).
    pub script: Option<String>,
    /// Entrypoint path (`routine.ts` or `routine.js`) for `RoutineKind::Script`.
    pub entry_file: Option<PathBuf>,
    /// Leash or routine events this routine subscribes to.
    pub events: Vec<String>,
    /// Events declared in this routine's `[emits]` table.
    pub emits: Vec<RoutineEmitDef>,
    /// Arbitrary `[config]` table from `routine.toml`, exposed as `ctx.config`.
    pub config: serde_json::Value,
}

#[derive(Debug, Clone)]
#[allow(clippy::large_enum_variant)]
pub enum RoutineScan {
    Valid(RoutineDef),
    Invalid {
        id: String,
        dir: String,
        kind: RoutineKind,
        error: String,
    },
}

impl RoutineScan {
    pub fn id(&self) -> &str {
        match self {
            Self::Valid(d) => &d.id,
            Self::Invalid { id, .. } => id,
        }
    }
}

#[derive(Debug, Deserialize)]
struct Frontmatter {
    name: String,
    #[serde(default)]
    description: String,
    schedule: String,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default = "default_true")]
    enabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum EmitSpec {
    Description(String),
    Table {
        #[serde(default)]
        description: String,
    },
}

#[derive(Debug, Deserialize)]
struct RoutineManifest {
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default)]
    schedule: Option<String>,
    #[serde(default)]
    interval_sec: Option<u64>,
    #[serde(default = "default_routine_timeout_sec")]
    timeout_sec: u64,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    events: Vec<String>,
    #[serde(default)]
    emits: BTreeMap<String, EmitSpec>,
    #[serde(default)]
    config: Option<toml::Value>,
}

fn default_true() -> bool {
    true
}

fn default_routine_timeout_sec() -> u64 {
    DEFAULT_ROUTINE_TIMEOUT_SEC
}

pub fn find_routine_entry(dir: &Path) -> Option<PathBuf> {
    let ts = dir.join(ROUTINE_SCRIPT_TS);
    if ts.is_file() {
        return Some(ts);
    }
    let js = dir.join(ROUTINE_SCRIPT_JS);
    if js.is_file() {
        return Some(js);
    }
    None
}

fn resolve_cwd(raw: Option<&str>, dir: &Path, fallback_home: bool) -> String {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        None => {
            if fallback_home {
                expand_home("~")
            } else {
                dir.display().to_string()
            }
        }
        Some(r) if r.starts_with('~') || Path::new(r).is_absolute() => expand_home(r),
        Some(rel) => dir.join(rel).display().to_string(),
    }
}

pub fn parse_routine(id: &str, dir: &Path, text: &str) -> Result<RoutineDef> {
    static FM_RE: OnceLock<Regex> = OnceLock::new();
    let re = FM_RE.get_or_init(|| {
        Regex::new(r"^\u{feff}?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)").unwrap()
    });
    let caps = re.captures(text).ok_or_else(|| {
        anyhow::anyhow!("{ROUTINE_FILE} must start with a \"---\" frontmatter block")
    })?;
    let yaml_str = &caps[1];
    let body = text[caps[0].len()..].trim().to_string();
    if body.is_empty() {
        bail!("{ROUTINE_FILE} has no instructions after its frontmatter");
    }
    let fm: Frontmatter = serde_yml::from_str(yaml_str)
        .map_err(|e| anyhow::anyhow!("invalid frontmatter YAML: {e}"))?;
    let name = fm.name.trim().to_string();
    if name.is_empty() {
        bail!("name must not be empty");
    }
    let schedule = fm.schedule.trim().to_string();
    let cron =
        parse_cron(&schedule).map_err(|e| anyhow::anyhow!("schedule \"{schedule}\": {e}"))?;
    let cwd = resolve_cwd(fm.cwd.as_deref(), dir, false);

    Ok(RoutineDef {
        id: id.to_string(),
        dir: dir.display().to_string(),
        name,
        description: fm.description.trim().to_string(),
        kind: RoutineKind::Markdown,
        schedule: Some(schedule),
        cron: Some(cron),
        interval_sec: None,
        timeout_sec: DEFAULT_ROUTINE_TIMEOUT_SEC,
        model: fm
            .model
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        effort: fm
            .effort
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        cwd,
        enabled: fm.enabled,
        body,
        script: None,
        entry_file: None,
        events: Vec::new(),
        emits: Vec::new(),
        config: serde_json::json!({}),
    })
}

pub fn parse_script_routine(
    id: &str,
    dir_str: &str,
    dir_path: Option<&Path>,
    entry_file: Option<PathBuf>,
    manifest_text: &str,
    script_text: &str,
) -> Result<RoutineDef> {
    let manifest: RoutineManifest = toml::from_str(manifest_text)
        .with_context(|| format!("invalid {ROUTINE_MANIFEST_FILE}"))?;
    let name = manifest.name.trim().to_string();
    if name.is_empty() {
        bail!("name must not be empty in {ROUTINE_MANIFEST_FILE}");
    }
    if script_text.trim().is_empty() {
        bail!("routine script must not be empty");
    }
    if manifest.timeout_sec < 1 {
        bail!(
            "timeout_sec must be >= 1 in {ROUTINE_MANIFEST_FILE} (got {})",
            manifest.timeout_sec
        );
    }

    let (schedule, cron) = match manifest
        .schedule
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(sc) => {
            let parsed = parse_cron(sc).map_err(|e| anyhow::anyhow!("schedule \"{sc}\": {e}"))?;
            (Some(sc.to_string()), Some(parsed))
        }
        None => (None, None),
    };
    if let Some(sec) = manifest.interval_sec
        && sec < 10
    {
        bail!("interval_sec must be >= 10 (got {sec})");
    }

    let mut events = Vec::new();
    let mut seen_events = BTreeSet::new();
    for ev in manifest.events {
        let ev = ev.trim().to_string();
        if !ev.is_empty() && seen_events.insert(ev.clone()) {
            events.push(ev);
        }
    }

    let mut emits = Vec::new();
    for (ev_name, spec) in manifest.emits {
        let trimmed = ev_name.trim().to_string();
        if trimmed.is_empty() {
            bail!("empty event name in [emits]");
        }
        let description = match spec {
            EmitSpec::Description(s) => s.trim().to_string(),
            EmitSpec::Table { description } => description.trim().to_string(),
        };
        emits.push(RoutineEmitDef {
            name: trimmed,
            description,
        });
    }

    let cwd = match dir_path {
        Some(p) => resolve_cwd(manifest.cwd.as_deref(), p, false),
        None => resolve_cwd(manifest.cwd.as_deref(), Path::new("."), true),
    };

    let config = match manifest.config {
        Some(v) => serde_json::to_value(v).context("failed converting routine [config] to JSON")?,
        None => serde_json::json!({}),
    };

    Ok(RoutineDef {
        id: id.to_string(),
        dir: dir_str.to_string(),
        name,
        description: manifest.description.trim().to_string(),
        kind: RoutineKind::Script,
        schedule,
        cron,
        interval_sec: manifest.interval_sec,
        timeout_sec: manifest.timeout_sec,
        model: manifest
            .model
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        effort: manifest
            .effort
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        cwd,
        enabled: manifest.enabled,
        body: String::new(),
        script: Some(script_text.to_string()),
        entry_file,
        events,
        emits,
        config,
    })
}

pub fn scan_routines(root: &Path) -> Vec<RoutineScan> {
    let mut by_id: BTreeMap<String, RoutineScan> = BTreeMap::new();

    if root.exists()
        && let Ok(rd) = fs::read_dir(root)
    {
        let mut entries: Vec<(String, PathBuf)> = rd
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                if name.starts_with('.') {
                    return None;
                }
                let p = e.path();
                if p.is_dir() { Some((name, p)) } else { None }
            })
            .collect();
        entries.sort_by(|a, b| a.0.cmp(&b.0));

        for (name, dir) in entries {
            let dir_str = dir.display().to_string();
            if !is_valid_id(&name) {
                by_id.insert(
                    name.clone(),
                    RoutineScan::Invalid {
                        id: name.clone(),
                        dir: dir_str,
                        kind: RoutineKind::Markdown,
                        error: format!(
                            "directory name \"{name}\" must be lower kebab-case (like \"morning-digest\")"
                        ),
                    },
                );
                continue;
            }

            let manifest_file = dir.join(ROUTINE_MANIFEST_FILE);
            let script_entry = find_routine_entry(&dir);
            let md_file = dir.join(ROUTINE_FILE);

            if manifest_file.exists() || script_entry.is_some() {
                let scan = match (
                    fs::read_to_string(&manifest_file),
                    script_entry.as_ref().map(fs::read_to_string),
                ) {
                    (Err(_), _) => RoutineScan::Invalid {
                        id: name.clone(),
                        dir: dir_str,
                        kind: RoutineKind::Script,
                        error: format!("missing {ROUTINE_MANIFEST_FILE} in {}", dir.display()),
                    },
                    (_, None) => RoutineScan::Invalid {
                        id: name.clone(),
                        dir: dir_str,
                        kind: RoutineKind::Script,
                        error: format!(
                            "missing {ROUTINE_SCRIPT_TS} or {ROUTINE_SCRIPT_JS} in {}",
                            dir.display()
                        ),
                    },
                    (_, Some(Err(e))) => RoutineScan::Invalid {
                        id: name.clone(),
                        dir: dir_str,
                        kind: RoutineKind::Script,
                        error: format!("failed reading routine script: {e}"),
                    },
                    (Ok(manifest_text), Some(Ok(script_text))) => match parse_script_routine(
                        &name,
                        &dir_str,
                        Some(&dir),
                        script_entry,
                        &manifest_text,
                        &script_text,
                    ) {
                        Ok(def) => RoutineScan::Valid(def),
                        Err(e) => RoutineScan::Invalid {
                            id: name.clone(),
                            dir: dir_str,
                            kind: RoutineKind::Script,
                            error: e.to_string(),
                        },
                    },
                };
                by_id.insert(name, scan);
            } else if md_file.exists() {
                let scan = match fs::read_to_string(&md_file).and_then(|text| {
                    parse_routine(&name, &dir, &text).map_err(|e| {
                        std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string())
                    })
                }) {
                    Ok(def) => RoutineScan::Valid(def),
                    Err(e) => RoutineScan::Invalid {
                        id: name.clone(),
                        dir: dir_str,
                        kind: RoutineKind::Markdown,
                        error: e.to_string(),
                    },
                };
                by_id.insert(name, scan);
            } else {
                by_id.insert(
                    name.clone(),
                    RoutineScan::Invalid {
                        id: name,
                        dir: dir_str,
                        kind: RoutineKind::Markdown,
                        error: format!(
                            "expected {ROUTINE_FILE} or {ROUTINE_MANIFEST_FILE} + {ROUTINE_SCRIPT_TS}/{ROUTINE_SCRIPT_JS} in {}",
                            dir.display()
                        ),
                    },
                );
            }
        }
    }

    by_id.into_values().collect()
}

/// Runs `<bun_command> install` in one routine directory (when `id` is `Some`) or every routine
/// directory under `routines_dir` that contains a `package.json`.
pub fn install_routine_dependencies(
    routines_dir: &Path,
    id: Option<&str>,
    bun_command: &str,
) -> Result<Vec<(String, PathBuf)>> {
    let mut installed = Vec::new();
    if let Some(routine_id) = id {
        if !is_valid_id(routine_id) {
            bail!("invalid routine id \"{routine_id}\"");
        }
        let dir = routines_dir.join(routine_id);
        if !dir.is_dir() {
            bail!("routine directory does not exist: {}", dir.display());
        }
        run_bun_install(&dir, bun_command)?;
        installed.push((routine_id.to_string(), dir));
        return Ok(installed);
    }

    if !routines_dir.exists() {
        return Ok(installed);
    }
    let mut dirs: Vec<(String, PathBuf)> = fs::read_dir(routines_dir)?
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                return None;
            }
            let p = e.path();
            if p.is_dir() && p.join("package.json").is_file() {
                Some((name, p))
            } else {
                None
            }
        })
        .collect();
    dirs.sort_by(|a, b| a.0.cmp(&b.0));

    for (name, dir) in dirs {
        run_bun_install(&dir, bun_command)?;
        installed.push((name, dir));
    }
    Ok(installed)
}

pub fn render_routine_prompt(
    template: &str,
    def: &RoutineDef,
    slot_label: &str,
    session_id: &str,
) -> String {
    let rendered = template
        .replace("{{id}}", &def.id)
        .replace("{{name}}", &def.name)
        .replace("{{description}}", &def.description)
        .replace("{{schedule}}", def.schedule.as_deref().unwrap_or(""))
        .replace("{{slot}}", slot_label)
        .replace("{{dir}}", &def.dir)
        .replace("{{cwd}}", &def.cwd)
        .replace("{{instructions}}", &def.body)
        .replace(SESSION_ID_PLACEHOLDER, session_id.trim());
    ensure_session_id_line(rendered, session_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cron_and_routine_frontmatter() {
        let c = parse_cron("0 8 * * 1-5").unwrap();
        assert_eq!(c.hours, vec![8]);
        assert_eq!(c.minutes, vec![0]);
        assert!(c.weekdays.contains(&1));
        assert!(!c.weekdays.contains(&0));

        let md = "---\nname: Morning digest\nschedule: \"@daily\"\n---\nCheck PRs.\n";
        let def = parse_routine(
            "morning-digest",
            Path::new("/tmp/routines/morning-digest"),
            md,
        )
        .unwrap();
        assert_eq!(def.name, "Morning digest");
        assert_eq!(def.kind, RoutineKind::Markdown);
        assert_eq!(def.body, "Check PRs.");
    }

    #[test]
    fn empty_routines_dir_has_no_builtin_routines() {
        let tmp =
            std::env::temp_dir().join(format!("leash-routines-empty-{}", uuid::Uuid::new_v4()));
        let scans = scan_routines(&tmp.join("routines"));
        assert!(scans.is_empty());
    }

    #[test]
    fn local_ts_routine_scans_with_timeout_and_emits() {
        let tmp =
            std::env::temp_dir().join(format!("leash-routines-test-{}", uuid::Uuid::new_v4()));
        let routine_dir = tmp.join("routines").join("jira-tickets");
        fs::create_dir_all(&routine_dir).unwrap();
        fs::write(
            routine_dir.join(ROUTINE_MANIFEST_FILE),
            r#"
name = "Jira Tickets"
enabled = true
interval_sec = 600
timeout_sec = 90
events = ["pr.watched", "pr.merged", "pr.closed"]

[emits]
"ticket.picked" = { description = "Picked a Jira ticket" }
"ticket.done" = { description = "Ticket reached final status" }
"#,
        )
        .unwrap();
        fs::write(
            routine_dir.join(ROUTINE_SCRIPT_TS),
            r#"
export async function onRun(ctx: any) {
  return ctx.config;
}
"#,
        )
        .unwrap();

        let scans = scan_routines(&tmp.join("routines"));
        let jira = scans
            .iter()
            .find(|s| s.id() == "jira-tickets")
            .expect("local jira-tickets present");
        match jira {
            RoutineScan::Valid(def) => {
                assert_eq!(def.kind, RoutineKind::Script);
                assert!(def.enabled);
                assert_eq!(def.interval_sec, Some(600));
                assert_eq!(def.timeout_sec, 90);
                assert!(
                    def.entry_file
                        .as_ref()
                        .is_some_and(|p| p.ends_with("routine.ts"))
                );
                assert!(def.events.contains(&"pr.watched".to_string()));
                assert!(def.emits.iter().any(|e| e.name == "ticket.picked"));
                assert!(def.emits.iter().any(|e| e.name == "ticket.done"));
            }
            RoutineScan::Invalid { error, .. } => panic!("jira-tickets invalid: {error}"),
        }
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn parses_script_routine_with_emits_and_validates_timeout() {
        let manifest = r#"
name = "On-call watcher"
interval_sec = 60
events = ["ticket.picked"]

[emits]
"incident.detected" = { description = "New incident" }
"incident.resolved" = "Incident resolved"
"#;
        let def = parse_script_routine(
            "oncall",
            "/tmp/routines/oncall",
            Some(Path::new("/tmp/routines/oncall")),
            Some(PathBuf::from("/tmp/routines/oncall/routine.ts")),
            manifest,
            "export async function onRun(ctx) { return { ok: true }; }",
        )
        .unwrap();
        assert_eq!(def.interval_sec, Some(60));
        assert_eq!(def.timeout_sec, DEFAULT_ROUTINE_TIMEOUT_SEC);
        assert_eq!(def.emits.len(), 2);

        let bad_timeout = parse_script_routine(
            "bad-timeout",
            "/tmp/routines/bad-timeout",
            None,
            None,
            "name = \"Bad\"\ntimeout_sec = 0\n",
            "export async function onRun() {}",
        );
        assert!(bad_timeout.is_err());
    }

    #[test]
    fn render_routine_prompt_injects_session_id_for_default_and_custom_templates() {
        use crate::config::DEFAULT_ROUTINE_TEMPLATE;

        let md = "---\nname: Morning digest\nschedule: \"@daily\"\n---\nCheck PRs.\n";
        let def = parse_routine(
            "morning-digest",
            Path::new("/tmp/routines/morning-digest"),
            md,
        )
        .unwrap();

        let rendered = render_routine_prompt(
            DEFAULT_ROUTINE_TEMPLATE,
            &def,
            "2026-01-01 08:00",
            "sess-routine",
        );
        assert!(rendered.contains("Morning digest"));
        assert!(rendered.contains("Leash Session ID: sess-routine"));
        assert!(!rendered.contains("{{sessionId}}"));

        let custom = render_routine_prompt(
            "Run {{name}} ({{id}}) for {{slot}}.",
            &def,
            "now",
            "sess-routine",
        );
        assert_eq!(
            custom,
            "Run Morning digest (morning-digest) for now.\n\nLeash Session ID: sess-routine"
        );

        let custom_with_placeholder = render_routine_prompt(
            "Run {{name}}\nLeash Session ID: {{sessionId}}",
            &def,
            "now",
            "sess-routine",
        );
        assert_eq!(
            custom_with_placeholder.matches("Leash Session ID:").count(),
            1
        );
        assert!(custom_with_placeholder.ends_with("Leash Session ID: sess-routine"));
    }
}
