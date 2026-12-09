use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, bail};
use serde_json::{Value, json};

use crate::routines::{RoutineDef, RoutineScan};

pub const RUNNER_TS: &str = include_str!("../runtime/runner.ts");
pub const SENTINEL_DTS: &str = include_str!("../runtime/sentinel.d.ts");

pub struct RuntimeFiles {
    pub runner_path: PathBuf,
    pub dts_path: PathBuf,
}

fn write_if_changed(path: &Path, content: &str) -> Result<()> {
    if let Ok(existing) = fs::read_to_string(path)
        && existing == content
    {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, content)?;
    Ok(())
}

/// Ensures `$SENTINEL_HOME/.runtime/` contains the current `runner.ts` and `sentinel.d.ts`.
pub fn ensure_runtime_files(sentinel_home: &Path) -> Result<RuntimeFiles> {
    let runtime_dir = sentinel_home.join(".runtime");
    let runner_path = runtime_dir.join("runner.ts");
    let dts_path = runtime_dir.join("sentinel.d.ts");
    write_if_changed(&runner_path, RUNNER_TS)?;
    write_if_changed(&dts_path, SENTINEL_DTS)?;
    Ok(RuntimeFiles {
        runner_path,
        dts_path,
    })
}

/// Runs `<bun_command> install` inside `dir` when `package.json` is present.
pub fn run_bun_install(dir: &Path, bun_command: &str) -> Result<String> {
    if !dir.join("package.json").is_file() {
        bail!("no package.json found in {}", dir.display());
    }
    let out = Command::new(bun_command)
        .arg("install")
        .current_dir(dir)
        .output()
        .with_context(|| {
            format!(
                "failed executing `{bun_command} install` in {}",
                dir.display()
            )
        })?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        bail!(
            "`{bun_command} install` failed in {}: {detail}",
            dir.display()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Automatically runs `<bun_command> install` if `dir` has a `package.json` without `node_modules`.
pub fn ensure_bun_dependencies(dir: &Path, bun_command: &str) -> Result<bool> {
    if dir.join("package.json").is_file() && !dir.join("node_modules").exists() {
        run_bun_install(dir, bun_command)?;
        return Ok(true);
    }
    Ok(false)
}

fn run_bun_check_sync(bun_command: &str, runner_path: &Path, init: Value) -> Result<Value> {
    let mut child = Command::new(bun_command)
        .arg("run")
        .arg(runner_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .with_context(|| format!("failed spawning Bun runtime `{bun_command}`"))?;

    {
        let stdin = child
            .stdin
            .as_mut()
            .ok_or_else(|| anyhow::anyhow!("failed opening stdin for Bun runner"))?;
        writeln!(stdin, "{}", serde_json::to_string(&init)?)?;
    }
    drop(child.stdin.take());

    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| anyhow::anyhow!("failed opening stdout for Bun runner"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| anyhow::anyhow!("failed opening stderr for Bun runner"))?;

    let stderr_handle = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = std::io::Read::read_to_string(&mut BufReader::new(stderr), &mut s);
        s
    });

    let mut done_msg: Option<Value> = None;
    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(trimmed)
            && val.get("type").and_then(|v| v.as_str()) == Some("done")
        {
            done_msg = Some(val);
            break;
        }
    }

    let status = child.wait()?;
    let stderr_text = stderr_handle.join().unwrap_or_default();

    if let Some(done) = done_msg {
        if done.get("ok").and_then(|v| v.as_bool()) == Some(true) {
            return Ok(done);
        }
        let err = done
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("check failed");
        bail!("{err}");
    }

    if !status.success() {
        let detail = stderr_text.trim();
        if !detail.is_empty() {
            bail!("{detail}");
        }
        bail!("Bun exited with status {status}");
    }
    bail!("Bun check exited without returning a result");
}

/// Validates a scanned scripted routine with Bun: installs missing `node_modules` if `package.json`
/// exists, imports the routine module, and verifies syntax and npm imports resolve.
pub fn check_routine_with_bun(
    sentinel_home: &Path,
    bun_command: &str,
    def: &RoutineDef,
) -> Result<Vec<String>> {
    let Some(entry) = &def.entry_file else {
        return Ok(Vec::new());
    };
    let rt = ensure_runtime_files(sentinel_home)?;
    if let Some(parent) = entry.parent() {
        ensure_bun_dependencies(parent, bun_command)?;
    }

    let init = json!({
        "type": "init",
        "mode": "check-routine",
        "entry": entry.display().to_string(),
        "timeout_sec": def.timeout_sec,
        "routine": {
            "id": def.id,
            "name": def.name,
            "dir": def.dir,
            "cwd": def.cwd,
            "trigger": "check",
        },
        "config": def.config,
    });
    let done = run_bun_check_sync(bun_command, &rt.runner_path, init)?;
    let hooks: Vec<String> = done
        .get("hooks")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    Ok(hooks)
}

/// Runs Bun validation over a full `scan_routines` result, turning runtime/syntax load failures on
/// scripted routines into `RoutineScan::Invalid`.
pub fn validate_routine_scans_with_bun(
    sentinel_home: &Path,
    bun_command: &str,
    scans: Vec<RoutineScan>,
) -> Vec<RoutineScan> {
    scans
        .into_iter()
        .map(|scan| match scan {
            RoutineScan::Valid(def) if def.entry_file.is_some() => {
                match check_routine_with_bun(sentinel_home, bun_command, &def) {
                    Ok(_) => RoutineScan::Valid(def),
                    Err(e) => RoutineScan::Invalid {
                        id: def.id,
                        dir: def.dir,
                        kind: def.kind,
                        error: e.to_string(),
                    },
                }
            }
            other => other,
        })
        .collect()
}
