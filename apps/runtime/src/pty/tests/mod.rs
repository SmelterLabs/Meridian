use super::*;
use base64::Engine;
use std::sync::atomic::{AtomicBool, AtomicUsize};
use std::sync::Mutex as StdMutex;
mod reader;
mod close;
mod spawn;
mod input;
mod sessions;
mod integration;

struct ChunkReader {
    chunks: std::collections::VecDeque<Vec<u8>>,
}

impl Read for ChunkReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let Some(chunk) = self.chunks.pop_front() else {
            return Ok(0);
        };
        buf[..chunk.len()].copy_from_slice(&chunk);
        Ok(chunk.len())
    }
}

#[derive(Default)]
struct AlwaysAckSink {
    chunks_emitted: AtomicUsize,
}

impl EventSink for AlwaysAckSink {
    fn emit_data(&self, _id: &str, _b64: &str) {
        self.chunks_emitted.fetch_add(1, Ordering::Relaxed);
    }

    fn emit_exit(&self, _id: &str) {}

    fn should_wait_for_ack(&self, _id: &str) -> bool {
        true
    }
}

/// Serialize tests that mutate LOCALAPPDATA (manifest path).
static MANIFEST_ENV_LOCK: StdMutex<()> = StdMutex::new(());

#[derive(Debug)]
struct CapturingWriter(Arc<StdMutex<Vec<u8>>>);

impl Write for CapturingWriter {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn use_capturing_writer(sup: &PtySupervisor, id: &str) -> Arc<StdMutex<Vec<u8>>> {
    let captured = Arc::new(StdMutex::new(Vec::new()));
    let mut sessions = sup.sessions.lock().unwrap_or_else(|p| p.into_inner());
    let session = sessions.get_mut(id).expect("test session");
    let writer: Box<dyn Write + Send> = Box::new(CapturingWriter(Arc::clone(&captured)));
    session.writer = Arc::new(Mutex::new(writer));
    captured
}

fn with_temp_data_dir<F: FnOnce(std::path::PathBuf)>(f: F) {
    let _guard = MANIFEST_ENV_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let previous = std::env::var_os("LOCALAPPDATA");
    let base = std::env::temp_dir().join(format!(
        "meridian-manifest-test-{}-{}",
        std::process::id(),
        now_ms()
    ));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).unwrap();
    std::env::set_var("LOCALAPPDATA", &base);
    f(base.join("com.smelterlabs.meridian"));
    if let Some(previous) = previous {
        std::env::set_var("LOCALAPPDATA", previous);
    } else {
        std::env::remove_var("LOCALAPPDATA");
    }
    let _ = std::fs::remove_dir_all(&base);
}

fn insert_meta_session(
    sup: &PtySupervisor,
    id: &str,
    harness: &str,
    folder: &str,
    model: &str,
    seat_role: Option<String>,
) {
    let pair = portable_pty::native_pty_system()
        .openpty(portable_pty::PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })
        .unwrap();
    let writer = pair.master.take_writer().unwrap();
    let (ack_tx, _ack_rx) = sync_channel(1);
    let folder_key = crate::projects::comparable_folder_key(folder);
    let launch = SafeWinningLaunch {
        harness: harness.to_string(),
        folder: folder.to_string(),
        model: model.to_string(),
        effort: String::new(),
        permission_mode: String::new(),
        resume: String::new(),
        fast: false,
        profile_id: None,
        account_id: None,
        seat_role: seat_role.clone(),
    };
    sup.sessions
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(
            id.to_string(),
            PtySession {
                master: Arc::new(Mutex::new(pair.master)),
                writer: Arc::new(Mutex::new(writer)),
                child: Arc::new(Mutex::new(Box::new(TestChild {
                    wait_calls: Arc::new(AtomicUsize::new(0)),
                    killed: Arc::new(AtomicBool::new(false)),
                }))),
                ack_tx,
                buffer: Arc::new(Mutex::new(Vec::new())),
                output_bytes: Arc::new(AtomicU64::new(0)),
                last_output_ms: Arc::new(AtomicU64::new(0)),
                harness: harness.to_string(),
                folder: folder.to_string(),
                model: model.to_string(),
                seat_role,
                profile_id: None,
                account_id: None,
                folder_key,
                identity: SessionIdentity::Legacy,
                launch,
                lifecycle: SessionLifecycle::new(),
                ownership: Arc::new(Mutex::new(SessionOwnership::default())),
            },
        );
}

fn manifest_entry(
    id: &str,
    harness: &str,
    folder: &str,
    model: &str,
    seat_role: Option<String>,
) -> ManifestEntry {
    ManifestEntry {
        id: id.to_string(),
        harness: harness.to_string(),
        folder: folder.to_string(),
        model: model.to_string(),
        seat_role,
        profile_id: None,
        account_id: None,
        registered_seat: None,
        terminal_kind: None,
        generation: None,
        launch: None,
    }
}

#[derive(Debug)]
struct TestKiller {
    killed: Arc<AtomicBool>,
}

impl portable_pty::ChildKiller for TestKiller {
    fn kill(&mut self) -> std::io::Result<()> {
        self.killed.store(true, Ordering::Relaxed);
        Ok(())
    }

    fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
        Box::new(Self {
            killed: Arc::clone(&self.killed),
        })
    }
}

#[derive(Debug)]
struct TestChild {
    wait_calls: Arc<AtomicUsize>,
    killed: Arc<AtomicBool>,
}

impl portable_pty::ChildKiller for TestChild {
    fn kill(&mut self) -> std::io::Result<()> {
        self.killed.store(true, Ordering::Relaxed);
        Ok(())
    }

    fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
        Box::new(TestKiller {
            killed: Arc::clone(&self.killed),
        })
    }
}

impl Child for TestChild {
    fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
        self.wait_calls.fetch_add(1, Ordering::Relaxed);
        Ok(self
            .killed
            .load(Ordering::Relaxed)
            .then(|| portable_pty::ExitStatus::with_exit_code(1)))
    }

    fn wait(&mut self) -> std::io::Result<portable_pty::ExitStatus> {
        Ok(portable_pty::ExitStatus::with_exit_code(0))
    }

    // No pid: a made-up pid would reach a real taskkill.
    fn process_id(&self) -> Option<u32> {
        None
    }

    #[cfg(windows)]
    fn as_raw_handle(&self) -> Option<std::os::windows::io::RawHandle> {
        None
    }
}

/// Scripted child for close tests. The next `deny_kills` kills fail with
/// PermissionDenied and leave the child running; a kill that succeeds marks
/// it exited. While `hold` is set, kill waits inside the child lock.
#[derive(Clone, Debug, Default)]
struct CloseScript {
    exited: Arc<AtomicBool>,
    kills: Arc<AtomicUsize>,
    deny_kills: Arc<AtomicUsize>,
    hold: Arc<(StdMutex<bool>, std::sync::Condvar)>,
    /// While set, `try_wait` waits; `status_waits` counts calls that did.
    hold_status: Arc<(StdMutex<bool>, std::sync::Condvar)>,
    status_waits: Arc<AtomicUsize>,
}

impl CloseScript {
    fn hold_kills(&self) {
        *self.hold.0.lock().unwrap() = true;
    }

    fn release_kills(&self) {
        *self.hold.0.lock().unwrap() = false;
        self.hold.1.notify_all();
    }

    fn kills(&self) -> usize {
        self.kills.load(Ordering::SeqCst)
    }

    fn hold_status(&self) {
        *self.hold_status.0.lock().unwrap() = true;
    }

    fn release_status(&self) {
        *self.hold_status.0.lock().unwrap() = false;
        self.hold_status.1.notify_all();
    }

    fn wait_for_status_wait(&self) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while self.status_waits.load(Ordering::SeqCst) == 0 {
            assert!(Instant::now() < deadline, "try_wait was never entered");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn wait_for_kills(&self, count: usize) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while self.kills() < count {
            assert!(Instant::now() < deadline, "kill was never attempted");
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

#[derive(Debug)]
struct ScriptedChild(CloseScript);

impl portable_pty::ChildKiller for ScriptedChild {
    fn kill(&mut self) -> std::io::Result<()> {
        self.0.kills.fetch_add(1, Ordering::SeqCst);
        let (held, release) = &*self.0.hold;
        let mut held = held.lock().unwrap();
        while *held {
            held = release.wait(held).unwrap();
        }
        drop(held);
        let denied = self
            .0
            .deny_kills
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |left| left.checked_sub(1))
            .is_ok();
        if denied {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "access is denied",
            ));
        }
        self.0.exited.store(true, Ordering::SeqCst);
        Ok(())
    }

    fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
        Box::new(ScriptedChild(self.0.clone()))
    }
}

impl Child for ScriptedChild {
    fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
        let (held, release) = &*self.0.hold_status;
        let mut held = held.lock().unwrap();
        if *held {
            self.0.status_waits.fetch_add(1, Ordering::SeqCst);
        }
        while *held {
            held = release.wait(held).unwrap();
        }
        drop(held);
        Ok(self
            .0
            .exited
            .load(Ordering::SeqCst)
            .then(|| portable_pty::ExitStatus::with_exit_code(1)))
    }

    fn wait(&mut self) -> std::io::Result<portable_pty::ExitStatus> {
        Ok(portable_pty::ExitStatus::with_exit_code(1))
    }

    fn process_id(&self) -> Option<u32> {
        None
    }

    #[cfg(windows)]
    fn as_raw_handle(&self) -> Option<std::os::windows::io::RawHandle> {
        None
    }
}

fn scripted_session(sup: &PtySupervisor, id: &str) -> CloseScript {
    sup.insert_test_session(id, b"");
    let script = CloseScript::default();
    sup.replace_child_for_test(id, Box::new(ScriptedChild(script.clone())));
    script
}

fn manifest_ids() -> Vec<String> {
    read_sessions_manifest().into_iter().map(|entry| entry.id).collect()
}

/// Run `f` on its own thread and fail if it does not return within `limit`.
fn finishes_within<T: Send + 'static>(limit: Duration, f: impl FnOnce() -> T + Send + 'static) -> T {
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = done_tx.send(f());
    });
    done_rx
        .recv_timeout(limit)
        .expect("call stalled behind a close in progress")
}

/// Register a close attempt for `id` by hand, as `close_session` does,
/// without starting its teardown thread.
fn registered_teardown(sup: &PtySupervisor, id: &str, budget: Duration) -> CloseTeardown {
    let mut table = sup.sessions.lock().unwrap();
    let session = table.get(id).expect("session");
    let generation = generation_of(session);
    let child = Arc::clone(&session.child);
    generation.closing.store(true, Ordering::Release);
    let attempt = Arc::new(CloseAttempt::new());
    table.closing.insert(id.to_string(), Arc::clone(&attempt));
    CloseTeardown {
        sessions: Arc::clone(&sup.sessions),
        id: id.to_string(),
        generation,
        child,
        attempt,
        deadline: Instant::now() + budget,
    }
}

/// Poison `sup`'s sessions mutex the way a panicking HTTP thread would.
fn poison_sessions_for_test(sup: &PtySupervisor) {
    let sessions = Arc::clone(&sup.sessions);
    let _ = std::thread::spawn(move || {
        let _guard = sessions.lock().unwrap_or_else(|p| p.into_inner());
        panic!("test: poison the sessions mutex");
    })
    .join();
    assert!(sup.sessions.is_poisoned());
}

fn antigravity_launch_args(model: &str, effort: &str) -> Vec<String> {
    let adapter = crate::harness::adapter_for("antigravity");
    spawn_command(
        adapter.as_ref(),
        "antigravity",
        "test-tile",
        &LaunchArgs { model, effort, permission_mode: "", resume: "", fast: false },
    ).1
}

#[derive(Default)]
struct CaptureSink {
    events: Arc<Mutex<Vec<(String, String, String)>>>,
}

impl EventSink for CaptureSink {
    fn emit_data(&self, id: &str, b64: &str) {
        self.events
            .lock()
            .unwrap()
            .push(("data".to_string(), id.to_string(), b64.to_string()));
    }

    fn emit_exit(&self, id: &str) {
        self.events
            .lock()
            .unwrap()
            .push(("exit".to_string(), id.to_string(), String::new()));
    }

    fn should_wait_for_ack(&self, _id: &str) -> bool {
        false
    }
}

struct RecordingSink {
    events: Arc<Mutex<Vec<(String, String)>>>,
}

impl EventSink for RecordingSink {
    fn emit_data(&self, _id: &str, b64: &str) {
        self.events
            .lock()
            .unwrap()
            .push(("data".to_string(), b64.to_string()));
    }

    fn emit_exit(&self, _id: &str) {
        self.events
            .lock()
            .unwrap()
            .push(("exit".to_string(), String::new()));
    }

    fn should_wait_for_ack(&self, _id: &str) -> bool {
        true
    }
}

/// Close, then respawn under the same id, as the cockpit does when a tile
/// is restarted. Returns the old generation so a test can drive its stale
/// reader/watcher against the new session.
fn close_and_reuse_id(sup: &PtySupervisor, id: &str, new_buffer: &[u8]) -> Generation {
    let old = lookup_generation(sup.sessions.as_ref(), id).expect("old generation");
    sup.close_session(id).expect("close");
    sup.insert_test_session(id, new_buffer);
    update_sessions_manifest(|entries| {
        entries.push(manifest_entry(id, "codex", "C:\\Projects\\Meridian\\w2", "", None))
    });
    old
}

// ── Env policy has the last word over caller-supplied env ──

fn spawn_env_for(
    program: &str,
    caller: &[(&str, &str)],
) -> CommandBuilder {
    spawn_env_from(CommandBuilder::new("probe"), program, caller)
}

/// A spawn whose inherited environment is exactly `inherited`, not the test
/// process's: the command starts as the real one does (a copy of the parent
/// environment), which is then replaced. No process-global env is touched,
/// so this is safe under parallel tests.
fn spawn_env_with_inherited(
    program: &str,
    inherited: &[(&str, &str)],
    caller: &[(&str, &str)],
) -> CommandBuilder {
    let mut cmd = CommandBuilder::new("probe");
    cmd.env_clear();
    for (key, value) in inherited {
        cmd.env(key, value);
    }
    spawn_env_from(cmd, program, caller)
}

fn spawn_env_from(mut cmd: CommandBuilder, program: &str, caller: &[(&str, &str)]) -> CommandBuilder {
    let adapter = crate::harness::adapter_for(program);
    let env: std::collections::HashMap<String, String> = caller
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    apply_spawn_env(&mut cmd, adapter.as_ref(), program, &env);
    cmd
}

// --- F-E viewer ownership: one resize/input owner per PTY (RED) ---

fn claim(sup: &PtySupervisor, id: &str, viewer: &str) -> Result<OwnerState, OwnerReject> {
    sup.claim_owner(id, viewer, Some(VIEWER_PROTOCOL_VERSION), false)
}

struct PausedWrite {
    entered: std::sync::mpsc::Sender<()>,
    resume: std::sync::mpsc::Receiver<()>,
    events: Arc<StdMutex<Vec<&'static str>>>,
}

impl Write for PausedWrite {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.events.lock().unwrap().push("write_started");
        self.entered.send(()).unwrap();
        self.resume.recv().unwrap();
        self.events.lock().unwrap().push("bytes_landed");
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

type PausedWriterHandles = (
    std::sync::mpsc::Receiver<()>,
    std::sync::mpsc::Sender<()>,
    Arc<StdMutex<Vec<&'static str>>>,
);

fn install_paused_writer(
    sup: &PtySupervisor,
    id: &str,
) -> PausedWriterHandles {
    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let (resume_tx, resume_rx) = std::sync::mpsc::channel();
    let events = Arc::new(StdMutex::new(Vec::new()));
    let writer: Box<dyn Write + Send> = Box::new(PausedWrite {
        entered: entered_tx,
        resume: resume_rx,
        events: Arc::clone(&events),
    });
    let mut sessions = sup.sessions.lock().unwrap_or_else(|p| p.into_inner());
    sessions.get_mut(id).expect("test session").writer = Arc::new(Mutex::new(writer));
    (entered_rx, resume_tx, events)
}

// ---- I-SEAT registered-seat admission ----

fn temp_seat_root(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "meridian-seat-{}-{name}-{}",
        std::process::id(),
        now_ms()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn seat_admission(project: &str, seat: &str, worker_folder: &str) -> RegisteredSeatAdmission {
    RegisteredSeatAdmission {
        project_folder: project.to_string(),
        seat_id: seat.to_string(),
        project_folder_key: crate::projects::comparable_folder_key(project),
        worker_folder_key: crate::projects::comparable_folder_key(worker_folder),
    }
}

fn spawn_registered(
    sup: &PtySupervisor,
    id: &str,
    cwd: &str,
    model: &str,
    admission: &RegisteredSeatAdmission,
) -> Result<StartOutcome, StartError> {
    sup.spawn_session(SpawnSessionRequest {
        id: id.to_string(),
        program: "cmd".to_string(),
        cwd: cwd.to_string(),
        model: model.to_string(),
        effort: "high".to_string(),
        permission_mode: "default".to_string(),
        resume: String::new(),
        rows: 24,
        cols: 80,
        seat_role: None,
        profile_id: None,
        account_id: None,
        kickoff: String::new(),
        fast: false,
        env: std::collections::HashMap::new(),
        intent: SpawnIntent::Registered(admission.clone()),
    })
}

fn live_session_count(sup: &PtySupervisor) -> usize {
    // Exited generations stay in the table for replay; only unexited
    // sessions count as live.
    sup.sessions
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .live
        .values()
        .filter(|session| session.lifecycle.exited_order.load(Ordering::Acquire) == 0)
        .count()
}

fn real_child_of(sup: &PtySupervisor, id: &str) -> SharedChild {
    Arc::clone(
        &sup.sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(id)
            .expect("session")
            .child,
    )
}

fn registered(outcome: Result<StartOutcome, StartError>) -> RegisteredStartResult {
    match outcome.expect("registered start succeeds") {
        StartOutcome::Registered(result) => *result,
        StartOutcome::Plain(id) => panic!("registered start answered with a plain id: {id}"),
    }
}
