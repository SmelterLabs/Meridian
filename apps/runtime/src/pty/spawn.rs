use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use portable_pty::{native_pty_system, CommandBuilder, PtySize};

use super::close::{kill_child_tree, lock_child};
use super::reader::{
    await_reader_drain, finish_after_child_exit, finish_generation, read_pty_output, ReaderContext,
};
use super::sessions::{generation_of, SessionReservation};
use super::types::*;
use super::PtySupervisor;

/// Request parameters for starting a PTY session.
pub struct SpawnSessionRequest {
    pub id: String,
    pub program: String,
    pub cwd: String,
    pub model: String,
    pub effort: String,
    pub permission_mode: String,
    pub resume: String,
    pub rows: u16,
    pub cols: u16,
    pub terminal_role: Option<String>,
    pub profile_id: Option<String>,
    pub account_id: Option<String>,
    pub terminal_kind: Option<String>,
    pub kickoff: String,
    pub fast: bool,
    /// Leave API keys and tokens in the child's environment. False removes them,
    /// which is what a caller that says nothing gets.
    pub pass_api_keys: bool,
    /// Answer "continue" for the person when a resumed Claude conversation asks
    /// about its cost. False leaves the question on screen.
    pub answer_cost_prompt: bool,
    pub env: std::collections::HashMap<String, String>,
}

/// Caller-supplied env (the Bridge's account pick: CLAUDE_CONFIG_DIR / CODEX_HOME)
/// is filtered and merged, the harness prepares the merged environment, and then,
/// unless the person chose to pass keys on (`pass_api_keys`), keys are removed:
/// - a request key the shared API-key catch-all matches is refused for every
///   program, so harnesses with no policy of their own (`cmd`, a literal exe)
///   never receive one; Claude keeps the sign-in of its account;
/// - the adapter then strips its own keys whether the Runtime inherited them or
///   the request supplied them.
///
/// With `pass_api_keys` nothing is refused or stripped: the child gets the keys
/// and tokens the Runtime was started with, as a tool started by hand would.
pub(super) fn apply_spawn_env(
    cmd: &mut CommandBuilder,
    adapter: &dyn crate::harness::HarnessAdapter,
    program: &str,
    env: &std::collections::HashMap<String, String>,
    pass_api_keys: bool,
) {
    // The one sign-in credential the Claude policy keeps.
    let keep: &[&str] = if program == "claude" { &["CLAUDE_CODE_OAUTH_TOKEN"] } else { &[] };
    for (key, value) in env {
        if !pass_api_keys && crate::harness::should_strip_env(key, keep) {
            eprintln!("[pty] caller env {key} refused: keys and tokens are removed unless the setting passes them");
            continue;
        }
        cmd.env(key, value);
    }
    adapter.prepare_env(cmd);
    if !pass_api_keys {
        adapter.strip_api_keys(cmd);
    }
}

/// Whether the Runtime answers "continue" when a resumed conversation asks about
/// its cost. The question is the person's: it is answered for them only when the
/// start request says so, and only a resumed Claude conversation asks it.
pub(super) fn answers_cost_prompt(answer_cost_prompt: bool, program: &str, resume: &str) -> bool {
    answer_cost_prompt && program == "claude" && !resume.is_empty()
}

pub(super) fn apply_terminal_capability_env(cmd: &mut CommandBuilder) {
    cmd.env_remove("NO_COLOR");
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
}




/// The per-launch choices that shape a harness argv.
#[derive(Clone, Copy)]
pub(super) struct LaunchArgs<'a> {
    pub(super) model: &'a str,
    pub(super) effort: &'a str,
    pub(super) permission_mode: &'a str,
    pub(super) resume: &'a str,
    pub(super) fast: bool,
}

pub(super) fn spawn_command(
    adapter: &dyn crate::harness::HarnessAdapter,
    program: &str,
    id: &str,
    launch: &LaunchArgs<'_>,
) -> (String, Vec<String>) {
    let LaunchArgs { model, effort, permission_mode, resume, fast } = *launch;
    let (exe, mut args) = adapter.resolve_program();
    // Directly after the base args, preserving the established Codex argv order.
    args.extend(adapter.fast_lane_args(fast));
    if program == "antigravity" {
        let resolved_model = crate::harness::antigravity::model_name_for_effort(model, effort);
        args.extend(adapter.model_args(&resolved_model));
    } else {
        args.extend(adapter.model_args(model));
    }
    args.extend(adapter.effort_args(effort));
    args.extend(adapter.permission_args(permission_mode));
    args.extend(adapter.resume_args(resume));
    args.extend(adapter.extra_spawn_args(id));
    (exe, args)
}

impl PtySupervisor {
    pub(super) fn reserve_session_id(&self, id: &str) -> Result<SessionReservation, String> {
        if id.is_empty() {
            return Err("session id is empty".to_string());
        }
        let mut table = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        // A registered close holds the id until it settles, even if the
        // closing generation was evicted from `live` meanwhile.
        if table.live.contains_key(id)
            || table.reserved.contains_key(id)
            || table.closing.contains_key(id)
        {
            return Err(format!("session id already in use: {id}"));
        }
        let generation = table.next_reservation;
        table.next_reservation = table.next_reservation.wrapping_add(1);
        if table.next_reservation == 0 {
            table.next_reservation = 1;
        }
        table.reserved.insert(id.to_string(), generation);
        Ok(SessionReservation {
            id: id.to_string(),
            generation,
            sessions: Arc::clone(&self.sessions),
            armed: true,
        })
    }

    pub fn spawn_session(&self, req: SpawnSessionRequest) -> Result<String, String> {
        let SpawnSessionRequest {
            id,
            program,
            cwd,
            model,
            effort,
            permission_mode,
            resume,
            rows,
            cols,
            terminal_role,
            profile_id,
            account_id,
            terminal_kind,
            kickoff,
            fast,
            pass_api_keys,
            answer_cost_prompt,
            env,
        } = req;
        // Reserve the session id before any PTY or process exists. Drop rolls
        // the reservation back if open or spawn fails, and a duplicate never
        // replaces the session already stored under this id.
        let reservation = self.reserve_session_id(&id)?;
        if !crate::harness::is_known_harness(&program) {
            return Err(format!("unknown harness: {program}"));
        }
        let adapter = crate::harness::adapter_for(&program);
        let (exe, mut args) = spawn_command(
            adapter.as_ref(),
            &program,
            &id,
            &LaunchArgs {
                model: &model,
                effort: &effort,
                permission_mode: &permission_mode,
                resume: &resume,
                fast,
            },
        );

        if program == "claude" && !kickoff.is_empty() {
            if kickoff.len() <= 25000 {
                args.push(kickoff);
            } else {
                eprintln!(
                    "[pty] Warning: kickoff for session {id} exceeds 25k chars (len={}) — NOT injected by the daemon; the caller owns post-spawn delivery.",
                    kickoff.len()
                );
            }
        }

        eprintln!(
            "[pty] start id={id} exe={exe} cwd={cwd} model={model} effort={effort} permission_mode={permission_mode} resume={resume} {cols}x{rows}"
        );

        let pty_system = native_pty_system();
        #[cfg(test)]
        if pty_factory_fault() == PTY_FAULT_OPENPTY {
            return Err("openpty: injected factory fault".to_string());
        }
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| format!("openpty: {e}"))?;
        // Acquire the fallible master handles BEFORE any child exists, so a
        // clone-reader or take-writer failure can never leave a spawned
        // process untracked: rollback happens with no child to orphan.
        #[cfg(test)]
        if pty_factory_fault() == PTY_FAULT_CLONE_READER {
            return Err("clone reader: injected factory fault".to_string());
        }
        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("clone reader: {e}"))?;
        #[cfg(test)]
        if pty_factory_fault() == PTY_FAULT_TAKE_WRITER {
            return Err("take writer: injected factory fault".to_string());
        }
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("take writer: {e}"))?;
        let master = Arc::new(Mutex::new(pair.master));
        let writer = Arc::new(Mutex::new(writer));

        let mut cmd = match crate::harness::cmd::shell_for(&program) {
            Some(shell) => CommandBuilder::new(shell.installed_program()?),
            None => CommandBuilder::new(&exe),
        };
        for a in &args {
            cmd.arg(a);
        }
        cmd.cwd(&cwd);

        adapter.before_spawn(&cwd);
        apply_spawn_env(&mut cmd, adapter.as_ref(), &program, &env, pass_api_keys);
        apply_terminal_capability_env(&mut cmd);

        #[cfg(test)]
        if pty_factory_fault() == PTY_FAULT_SPAWN {
            return Err(format!("spawn {exe}: injected factory fault"));
        }
        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("spawn {exe}: {e}"))?;
        drop(pair.slave);

        let (ack_tx, ack_rx): (SyncSender<()>, Receiver<()>) = sync_channel(1);

        let child_arc = Arc::new(Mutex::new(child));
        let buffer = Arc::new(Mutex::new(Vec::<u8>::new()));
        let output_bytes = Arc::new(AtomicU64::new(0));
        let last_output_ms = Arc::new(AtomicU64::new(now_ms()));
        let lifecycle = SessionLifecycle::new();
        let gate = Arc::clone(&lifecycle.gate);
        let drain_requested = Arc::clone(&lifecycle.drain_requested);
        let reader_finished = Arc::clone(&lifecycle.reader_finished);
        let reader_finished_w = Arc::clone(&lifecycle.reader_finished);
        let drain_requested_w = Arc::clone(&lifecycle.drain_requested);
        // Effective nonsecret launch options, stored once at creation.
        let launch = SafeWinningLaunch {
            harness: program.clone(),
            folder: cwd.clone(),
            model: model.clone(),
            effort: effort.clone(),
            permission_mode: permission_mode.clone(),
            resume: resume.clone(),
            fast,
            profile_id: profile_id.clone(),
            account_id: account_id.clone(),
            terminal_role: terminal_role.clone(),
        };
        let manifest_launch = launch.clone();
        let session = PtySession {
            master: Arc::clone(&master),
            writer: Arc::clone(&writer),
            child: Arc::clone(&child_arc),
            ack_tx,
            buffer: Arc::clone(&buffer),
            output_bytes: Arc::clone(&output_bytes),
            last_output_ms: Arc::clone(&last_output_ms),
            harness: program.clone(),
            folder: cwd.clone(),
            model: model.clone(),
            terminal_role: terminal_role.clone(),
            profile_id: profile_id.clone(),
            account_id: account_id.clone(),
            terminal_kind: terminal_kind.clone(),
            launch,
            lifecycle,
            ownership: Arc::new(Mutex::new(SessionOwnership::default())),
        };
        // The reader and the watcher finish this generation by identity. After
        // an explicit close and a same-id respawn they must not touch the new
        // session's gate, exit or manifest entry.
        let generation = generation_of(&session);
        let generation_r = generation.clone();
        let generation_w = generation;
        if let Err(rejected) = reservation.commit(session) {
            if let Err(e) = kill_child_tree(&rejected.child, Instant::now() + CLOSE_TEARDOWN_DEADLINE) {
                eprintln!("[pty] canceled spawn id={id} left its child running: {e}");
            }
            return Err(format!("session id already in use: {id}"));
        }
        self.upsert_manifest_if_current(
            ManifestEntry {
                id: id.clone(),
                harness: program.clone(),
                folder: cwd.clone(),
                model: model.clone(),
                terminal_role: terminal_role.clone(),
                profile_id: profile_id.clone(),
                account_id: account_id.clone(),
                terminal_kind,
                generation: Some(crate::termhost::format_generation(
                    generation_w.generation_id,
                )),
                launch: Some(manifest_launch),
            },
            &generation_w,
        );

        let id_t = id.clone();
        let buffer_t = Arc::clone(&buffer);
        let output_bytes_t = Arc::clone(&output_bytes);
        let last_out_t = Arc::clone(&last_output_ms);
        let sink_t = self.event_sink();
        let sessions_r = Arc::clone(&self.sessions);
        let writer_for_reader = Arc::clone(&writer);
        std::thread::spawn(move || {
            let mut reader = reader;
            let stop = read_pty_output(
                &mut *reader,
                &ReaderContext {
                    id: &id_t,
                    buffer: &buffer_t,
                    output_bytes: &output_bytes_t,
                    highest_acked: &generation_r.highest_acked_cursor,
                    last_output_ms: &last_out_t,
                    sink: sink_t.as_ref(),
                    ack_rx: &ack_rx,
                    ack_wait_max: ACK_WAIT_MAX,
                    gate: gate.as_ref(),
                    drain_requested: drain_requested.as_ref(),
                    generation_id: generation_r.generation_id,
                    writer: Some(writer_for_reader.as_ref()),
                },
            );
            reader_finished.store(true, Ordering::Release);
            // EOF is the reader's half of the one-time exit. Final chunks were
            // already emitted above. Sealed means close or the drain bound
            // already finished this generation. Ack disconnect is an explicit close.
            if stop == ReaderStop::Eof {
                finish_generation(&generation_r, &id_t, sessions_r.as_ref(), sink_t.as_ref());
            }
        });


        let id_x = id.clone();
        let child_x = Arc::clone(&child_arc);
        let sessions_x = Arc::clone(&self.sessions);
        let sink_x = self.event_sink();
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_millis(200));
            if reader_finished_w.load(Ordering::Acquire) {
                // The reader already published EOF, or the session was closed.
                break;
            }
            let exited = matches!(lock_child(&child_x).try_wait(), Ok(Some(_)));
            if exited {
                await_reader_drain(&drain_requested_w, &reader_finished_w, EXIT_DRAIN_GRACE);
                finish_after_child_exit(
                    &generation_w,
                    &id_x,
                    sessions_x.as_ref(),
                    sink_x.as_ref(),
                    reader_finished_w.as_ref(),
                );
                break;
            }
        });

        if answers_cost_prompt(answer_cost_prompt, &program, &resume) {
            let id_w = id.clone();
            let sup_w = self.clone();
            let child_w = Arc::clone(&child_arc);
            std::thread::spawn(move || {
                let start_time = std::time::Instant::now();
                let limit = std::time::Duration::from_secs(60);
                loop {
                    if matches!(lock_child(&child_w).try_wait(), Ok(Some(_))) {
                        break;
                    }
                    if start_time.elapsed() >= limit {
                        break;
                    }
                    let buffer_contents = {
                        let sessions = sup_w.sessions.lock().unwrap_or_else(|p| p.into_inner());
                        let Some(session) = sessions.get(&id_w) else {
                            break;
                        };
                        let buffer = session.buffer.lock().unwrap_or_else(|p| p.into_inner());
                        buffer.clone()
                    };
                    let text = String::from_utf8_lossy(&buffer_contents);
                    if is_cost_picker_prompt(&text) {
                        eprintln!(
                            "[pty] detected cost picker in session {id_w}, auto-answering '1'"
                        );
                        if let Err(e) = crate::fleet_bus::send_two_write(&sup_w, &id_w, "1", true) {
                            eprintln!("[pty] failed to send auto-answer to picker: {e}");
                        }
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(200));
                }
            });
        }

        Ok(id)
    }
}

/// Test-only factory fault steps, exercised at the exact production
/// boundaries in `spawn_session`. Production builds carry no hook, and the
/// state is thread-local so a fault armed for one spawn caller is never
/// observed by starts on other threads.
#[cfg(test)]
pub(super) const PTY_FAULT_OPENPTY: u32 = 1;
#[cfg(test)]
pub(super) const PTY_FAULT_CLONE_READER: u32 = 2;
#[cfg(test)]
pub(super) const PTY_FAULT_TAKE_WRITER: u32 = 3;
#[cfg(test)]
pub(super) const PTY_FAULT_SPAWN: u32 = 4;
#[cfg(test)]
thread_local! {
    static PTY_FACTORY_FAULT: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

/// The armed fault step for the current thread (0 = none). Test-only.
#[cfg(test)]
pub(super) fn pty_factory_fault() -> u32 {
    PTY_FACTORY_FAULT.with(|fault| fault.get())
}

/// Scoped test-only fault armament. Drop — including during an unwinding
/// assertion — restores the previous step; the thread-local state keeps
/// unrelated starts on other threads unaffected.
#[cfg(test)]
pub(super) struct PtyFactoryFaultGuard {
    previous: u32,
}

#[cfg(test)]
impl PtyFactoryFaultGuard {
    pub(super) fn arm(step: u32) -> Self {
        Self {
            previous: PTY_FACTORY_FAULT.with(|fault| fault.replace(step)),
        }
    }
}

#[cfg(test)]
impl Drop for PtyFactoryFaultGuard {
    fn drop(&mut self) {
        PTY_FACTORY_FAULT.with(|fault| fault.set(self.previous));
    }
}

