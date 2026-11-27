use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow};
use async_trait::async_trait;
use ghostty_vt::fmt::{Format, Formatter, FormatterOptions};
use ghostty_vt::terminal::{Event as VtEvent, Options as VtOptions, Terminal as VtTerminal};
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use sentinel_protocol::{CreateTerminalRequest, DaemonEvent, TerminalSummary};
use tokio::sync::{RwLock, broadcast, mpsc, oneshot};
use tracing::{debug, warn};
use uuid::Uuid;

use crate::traits::{TerminalBackend, TerminalSnapshot, TerminalStreamEvent};

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

enum ActorCommand {
    PtyOutput(Vec<u8>),
    PtyEof(Option<i32>),
    WriteInput(Vec<u8>),
    Resize { cols: u16, rows: u16 },
    Snapshot(oneshot::Sender<Result<TerminalSnapshot>>),
    Kill(oneshot::Sender<()>),
}

struct ManagedTerminal {
    summary: Arc<StdMutex<TerminalSummary>>,
    cmd_tx: mpsc::UnboundedSender<ActorCommand>,
    stream_tx: broadcast::Sender<TerminalStreamEvent>,
}

/// Embedded terminal backend powered by `portable-pty` + `libghostty-vt` headless.
///
/// Each terminal runs in a dedicated `std::thread` actor because `ghostty_vt::Terminal`
/// handles are `!Send + !Sync`. The headless emulator keeps exact screen + scrollback
/// state in RAM even when no UI client is attached, allowing instant VT snapshot hydration
/// on attach/reconnect.
pub struct EmbeddedGhosttyBackend {
    terminals: Arc<RwLock<HashMap<String, ManagedTerminal>>>,
    daemon_events: broadcast::Sender<DaemonEvent>,
}

impl EmbeddedGhosttyBackend {
    pub fn new(daemon_events: broadcast::Sender<DaemonEvent>) -> Self {
        Self {
            terminals: Arc::new(RwLock::new(HashMap::new())),
            daemon_events,
        }
    }
}

#[async_trait]
impl TerminalBackend for EmbeddedGhosttyBackend {
    async fn spawn(&self, req: CreateTerminalRequest) -> Result<TerminalSummary> {
        let id = Uuid::new_v4().to_string();
        let cols = req.cols.max(20);
        let rows = req.rows.max(5);

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .context("failed to open PTY")?;

        let (program, args) = match req.command.as_ref().filter(|c| !c.is_empty()) {
            Some(cmd) => (cmd[0].clone(), cmd[1..].to_vec()),
            None => {
                let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string());
                (shell, Vec::new())
            }
        };

        let mut cmd = CommandBuilder::new(&program);
        for arg in &args {
            cmd.arg(arg);
        }
        cmd.cwd(&req.cwd);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("SENTINEL_TERMINAL_ID", &id);
        if let Some(ref sid) = req.session_id {
            cmd.env("SENTINEL_SESSION_ID", sid);
        }

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .with_context(|| format!("failed to spawn terminal command `{program}`"))?;
        let mut killer = child.clone_killer();
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .context("failed to clone PTY reader")?;
        let writer = pair
            .master
            .take_writer()
            .context("failed to take PTY writer")?;
        let master: Box<dyn MasterPty + Send> = pair.master;

        let default_title = req.title.unwrap_or_else(|| {
            if args.is_empty() {
                std::path::Path::new(&program)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("shell")
                    .to_string()
            } else {
                format!("{program} {}", args.join(" "))
            }
        });

        let summary = TerminalSummary {
            id: id.clone(),
            session_id: req.session_id,
            cwd: req.cwd,
            title: default_title,
            cols,
            rows,
            running: true,
            exit_code: None,
            created_at_ms: now_ms(),
        };

        let summary_arc = Arc::new(StdMutex::new(summary.clone()));
        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<ActorCommand>();
        let (stream_tx, _) = broadcast::channel::<TerminalStreamEvent>(512);

        // Reader thread: reads raw bytes from PTY and waits for child exit.
        let reader_tx = cmd_tx.clone();
        let reader_id = id.clone();
        std::thread::Builder::new()
            .name(format!("pty-read-{}", &id[..8]))
            .spawn(move || {
                let mut buf = [0u8; 8192];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            if reader_tx
                                .send(ActorCommand::PtyOutput(buf[..n].to_vec()))
                                .is_err()
                            {
                                break;
                            }
                        }
                        Err(err) => {
                            debug!(terminal = %reader_id, %err, "PTY reader ended");
                            break;
                        }
                    }
                }
                let exit_code = child.wait().ok().map(|status| status.exit_code() as i32);
                let _ = reader_tx.send(ActorCommand::PtyEof(exit_code));
            })
            .context("failed to spawn PTY reader thread")?;

        // Actor thread: owns `!Send` `ghostty_vt::Terminal` + PTY writer + master resize handle.
        let actor_summary = Arc::clone(&summary_arc);
        let actor_stream = stream_tx.clone();
        let actor_daemon_events = self.daemon_events.clone();
        let actor_id = id.clone();
        std::thread::Builder::new()
            .name(format!("ghostty-vt-{}", &id[..8]))
            .spawn(move || {
                let mut vt = match VtTerminal::new(VtOptions {
                    cols,
                    rows,
                    max_scrollback: 10 * 1024 * 1024, // 10 MiB scrollback budget per terminal
                }) {
                    Ok(t) => t,
                    Err(err) => {
                        warn!(terminal = %actor_id, %err, "failed to create libghostty-vt terminal");
                        return;
                    }
                };

                let mut writer: Box<dyn Write + Send> = writer;

                while let Some(cmd) = cmd_rx.blocking_recv() {
                    match cmd {
                        ActorCommand::PtyOutput(bytes) => {
                            vt.vt_write(&bytes);
                            let events: Vec<VtEvent> = vt.events().collect();
                            for ev in events {
                                match ev {
                                    VtEvent::PtyWrite(reply) => {
                                        let _ = writer.write_all(&reply);
                                        let _ = writer.flush();
                                    }
                                    VtEvent::TitleChanged(new_title) if !new_title.is_empty() => {
                                        let updated = {
                                            let mut s = actor_summary.lock().unwrap();
                                            s.title = new_title.clone();
                                            s.clone()
                                        };
                                        let _ = actor_stream
                                            .send(TerminalStreamEvent::Title(new_title));
                                        let _ = actor_daemon_events.send(
                                            DaemonEvent::TerminalUpdated { terminal: updated },
                                        );
                                    }
                                    _ => {}
                                }
                            }
                            let _ = actor_stream.send(TerminalStreamEvent::Output(bytes));
                        }
                        ActorCommand::PtyEof(exit_code) => {
                            let updated = {
                                let mut s = actor_summary.lock().unwrap();
                                s.running = false;
                                s.exit_code = exit_code;
                                s.clone()
                            };
                            let _ = actor_stream.send(TerminalStreamEvent::Exited(exit_code));
                            let _ = actor_daemon_events
                                .send(DaemonEvent::TerminalUpdated { terminal: updated });
                        }
                        ActorCommand::WriteInput(data) => {
                            if let Err(err) = writer.write_all(&data) {
                                debug!(terminal = %actor_id, %err, "PTY write failed");
                            } else {
                                let _ = writer.flush();
                            }
                        }
                        ActorCommand::Resize { cols, rows } => {
                            let cols = cols.max(20);
                            let rows = rows.max(5);
                            if let Err(err) = master.resize(PtySize {
                                rows,
                                cols,
                                pixel_width: 0,
                                pixel_height: 0,
                            }) {
                                debug!(terminal = %actor_id, %err, "PTY master resize failed");
                            }
                            if let Err(err) = vt.resize(cols, rows, 0, 0) {
                                debug!(terminal = %actor_id, %err, "ghostty-vt resize failed");
                            }
                            let updated = {
                                let mut s = actor_summary.lock().unwrap();
                                s.cols = cols;
                                s.rows = rows;
                                s.clone()
                            };
                            let _ = actor_daemon_events
                                .send(DaemonEvent::TerminalUpdated { terminal: updated });
                        }
                        ActorCommand::Snapshot(reply) => {
                            let res = build_snapshot(&vt, &actor_summary);
                            let _ = reply.send(res);
                        }
                        ActorCommand::Kill(done) => {
                            let _ = killer.kill();
                            let _ = done.send(());
                            break;
                        }
                    }
                }
            })
            .context("failed to spawn ghostty-vt actor thread")?;

        {
            let mut map = self.terminals.write().await;
            map.insert(
                id.clone(),
                ManagedTerminal {
                    summary: summary_arc,
                    cmd_tx,
                    stream_tx,
                },
            );
        }

        let _ = self.daemon_events.send(DaemonEvent::TerminalUpdated {
            terminal: summary.clone(),
        });

        Ok(summary)
    }

    async fn list(&self) -> Vec<TerminalSummary> {
        let map = self.terminals.read().await;
        let mut items: Vec<TerminalSummary> = map
            .values()
            .map(|t| t.summary.lock().unwrap().clone())
            .collect();
        items.sort_by_key(|t| t.created_at_ms);
        items
    }

    async fn get(&self, id: &str) -> Option<TerminalSummary> {
        let map = self.terminals.read().await;
        map.get(id).map(|t| t.summary.lock().unwrap().clone())
    }

    async fn snapshot(&self, id: &str) -> Result<TerminalSnapshot> {
        let tx = {
            let map = self.terminals.read().await;
            map.get(id)
                .map(|t| t.cmd_tx.clone())
                .ok_or_else(|| anyhow!("terminal not found: {id}"))?
        };
        let (reply_tx, reply_rx) = oneshot::channel();
        tx.send(ActorCommand::Snapshot(reply_tx))
            .map_err(|_| anyhow!("terminal actor stopped"))?;
        reply_rx.await.context("terminal snapshot cancelled")?
    }

    async fn subscribe(&self, id: &str) -> Result<broadcast::Receiver<TerminalStreamEvent>> {
        let map = self.terminals.read().await;
        map.get(id)
            .map(|t| t.stream_tx.subscribe())
            .ok_or_else(|| anyhow!("terminal not found: {id}"))
    }

    async fn write_input(&self, id: &str, data: Vec<u8>) -> Result<()> {
        let map = self.terminals.read().await;
        let term = map
            .get(id)
            .ok_or_else(|| anyhow!("terminal not found: {id}"))?;
        term.cmd_tx
            .send(ActorCommand::WriteInput(data))
            .map_err(|_| anyhow!("terminal actor stopped"))
    }

    async fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<()> {
        let map = self.terminals.read().await;
        let term = map
            .get(id)
            .ok_or_else(|| anyhow!("terminal not found: {id}"))?;
        term.cmd_tx
            .send(ActorCommand::Resize { cols, rows })
            .map_err(|_| anyhow!("terminal actor stopped"))
    }

    async fn kill(&self, id: &str) -> Result<bool> {
        let removed = {
            let mut map = self.terminals.write().await;
            map.remove(id)
        };
        if let Some(term) = removed {
            let (done_tx, done_rx) = oneshot::channel();
            let _ = term.cmd_tx.send(ActorCommand::Kill(done_tx));
            let _ = tokio::time::timeout(std::time::Duration::from_secs(2), done_rx).await;
            let _ = self.daemon_events.send(DaemonEvent::TerminalRemoved {
                terminal_id: id.to_string(),
            });
            Ok(true)
        } else {
            Ok(false)
        }
    }
}

fn build_snapshot(
    vt: &VtTerminal,
    summary_arc: &Arc<StdMutex<TerminalSummary>>,
) -> Result<TerminalSnapshot> {
    let mut vt_bytes = Vec::new();
    let vt_opts = FormatterOptions::new()
        .with_format(Format::Vt)
        .with_palette(true)
        .with_modes(true)
        .with_scrolling_region(true)
        .with_pwd(true)
        .with_keyboard(true)
        .with_cursor(true)
        .with_style(true)
        .with_hyperlink(true)
        .with_kitty_keyboard(true);
    let mut vt_fmt = Formatter::new(vt, vt_opts).context("failed to create VT formatter")?;
    vt_fmt
        .format_to(&mut vt_bytes)
        .context("failed to format VT snapshot")?;

    let mut plain_bytes = Vec::new();
    let plain_opts = FormatterOptions::new()
        .with_format(Format::Plain)
        .with_trim(true);
    let mut plain_fmt =
        Formatter::new(vt, plain_opts).context("failed to create plain formatter")?;
    plain_fmt
        .format_to(&mut plain_bytes)
        .context("failed to format plain snapshot")?;

    let summary = summary_arc.lock().unwrap();
    Ok(TerminalSnapshot {
        vt_bytes,
        plain_preview: String::from_utf8_lossy(&plain_bytes).into_owned(),
        cols: summary.cols,
        rows: summary.rows,
        title: summary.title.clone(),
    })
}
