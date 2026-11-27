use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use anyhow::{Result, bail};
use chrono::{Datelike, Duration, Local, NaiveDate, TimeZone, Timelike};
use regex::Regex;
use serde::Deserialize;

use crate::worktrees::expand_home;

pub const ROUTINE_FILE: &str = "ROUTINE.md";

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
    pub schedule: String,
    pub cron: Cron,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub cwd: String,
    pub enabled: bool,
    pub body: String,
}

#[derive(Debug, Clone)]
pub enum RoutineScan {
    Valid(RoutineDef),
    Invalid { id: String, dir: String, error: String },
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

fn default_true() -> bool {
    true
}

pub fn parse_routine(id: &str, dir: &Path, text: &str) -> Result<RoutineDef> {
    static FM_RE: OnceLock<Regex> = OnceLock::new();
    let re = FM_RE.get_or_init(|| {
        Regex::new(r"^\u{feff}?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)").unwrap()
    });
    let caps = re
        .captures(text)
        .ok_or_else(|| anyhow::anyhow!("{ROUTINE_FILE} must start with a \"---\" frontmatter block"))?;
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
    let cron = parse_cron(&schedule).map_err(|e| anyhow::anyhow!("schedule \"{schedule}\": {e}"))?;

    let cwd = match fm.cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        None => dir.display().to_string(),
        Some(raw) if raw.starts_with('~') || Path::new(raw).is_absolute() => expand_home(raw),
        Some(rel) => dir.join(rel).display().to_string(),
    };

    Ok(RoutineDef {
        id: id.to_string(),
        dir: dir.display().to_string(),
        name,
        description: fm.description.trim().to_string(),
        schedule,
        cron,
        model: fm.model.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        effort: fm.effort.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        cwd,
        enabled: fm.enabled,
        body,
    })
}

pub fn scan_routines(root: &Path) -> Vec<RoutineScan> {
    static ID_RE: OnceLock<Regex> = OnceLock::new();
    let id_re = ID_RE.get_or_init(|| Regex::new(r"^[a-z0-9]+(?:-[a-z0-9]+)*$").unwrap());

    if !root.exists() {
        return Vec::new();
    }
    let mut entries: Vec<(String, PathBuf)> = match fs::read_dir(root) {
        Ok(rd) => rd
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                if name.starts_with('.') {
                    return None;
                }
                let p = e.path();
                if p.is_dir() {
                    Some((name, p))
                } else {
                    None
                }
            })
            .collect(),
        Err(_) => return Vec::new(),
    };
    entries.sort_by(|a, b| a.0.cmp(&b.0));

    let mut out = Vec::new();
    for (name, dir) in entries {
        if !id_re.is_match(&name) {
            out.push(RoutineScan::Invalid {
                id: name.clone(),
                dir: dir.display().to_string(),
                error: format!(
                    "directory name \"{name}\" must be lower kebab-case (like \"morning-digest\")"
                ),
            });
            continue;
        }
        let file = dir.join(ROUTINE_FILE);
        if !file.exists() {
            out.push(RoutineScan::Invalid {
                id: name,
                dir: dir.display().to_string(),
                error: format!("no {ROUTINE_FILE} in {}", dir.display()),
            });
            continue;
        }
        match fs::read_to_string(&file).and_then(|text| {
            parse_routine(&name, &dir, &text)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string()))
        }) {
            Ok(def) => out.push(RoutineScan::Valid(def)),
            Err(e) => out.push(RoutineScan::Invalid {
                id: name,
                dir: dir.display().to_string(),
                error: e.to_string(),
            }),
        }
    }
    out
}

pub fn render_routine_prompt(template: &str, def: &RoutineDef, slot_label: &str) -> String {
    template
        .replace("{{id}}", &def.id)
        .replace("{{name}}", &def.name)
        .replace("{{description}}", &def.description)
        .replace("{{schedule}}", &def.schedule)
        .replace("{{slot}}", slot_label)
        .replace("{{dir}}", &def.dir)
        .replace("{{cwd}}", &def.cwd)
        .replace("{{instructions}}", &def.body)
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
        let def = parse_routine("morning-digest", Path::new("/tmp/routines/morning-digest"), md).unwrap();
        assert_eq!(def.name, "Morning digest");
        assert_eq!(def.body, "Check PRs.");
    }
}
