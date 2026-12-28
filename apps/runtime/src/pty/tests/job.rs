//! Closing a terminal through its Windows job, with real processes: who dies, who survives, and what
//! happens when there is no job. `close_bench` (ignored) times the same closes with and without it.

use super::*;
use crate::pty::job::{process_table, NoJobGuard};
use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_TIMEOUT};
use windows::Win32::System::Threading::{
    OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
};

fn shell_request(id: &str) -> SpawnSessionRequest {
    SpawnSessionRequest {
        id: id.to_string(),
        program: "cmd".into(),
        cwd: std::env::temp_dir().to_string_lossy().into_owned(),
        model: String::new(),
        effort: String::new(),
        permission_mode: String::new(),
        resume: String::new(),
        rows: 24,
        cols: 100,
        terminal_role: None,
        profile_id: None,
        account_id: None,
        terminal_kind: None,
        kickoff: String::new(),
        fast: false,
        pass_api_keys: false,
        env: [("PROMPT".into(), "MERIDIAN_READY$G".into())].into(),
        viewer_cursor: None,
    }
}

/// A supervisor with no viewer attached, so the Runtime itself answers the console's startup
/// query and the shell starts taking input.
fn supervisor() -> PtySupervisor {
    PtySupervisor::with_event_sink(Arc::new(FirstOutput::default()))
}

/// Start a `cmd.exe` terminal and return its process id.
fn start_shell(sup: &PtySupervisor, id: &str) -> u32 {
    sup.spawn_session(shell_request(id)).expect("spawn a disposable cmd.exe");
    let table = sup.sessions.lock().unwrap();
    let pid = lock_child(&table.get(id).expect("spawned").child).process_id();
    let pid = pid.expect("a real child has a process id");
    track(pid);
    pid
}

fn has_job(sup: &PtySupervisor, id: &str) -> bool {
    sup.sessions.lock().unwrap().get(id).expect("session").job.is_some()
}

/// Each nested cmd inherits PROMPT. Wait for its own prompt, even on a busy runner.
fn type_line(sup: &PtySupervisor, id: &str, line: &str) {
    type_at_prompt(sup, id, line, 1);
}

fn type_at_prompt(sup: &PtySupervisor, id: &str, line: &str, count: usize) {
    let buffer = sup.sessions.lock().unwrap().get(id).expect("session").buffer.clone();
    assert!(
        wait_for(Duration::from_secs(10), || {
            String::from_utf8_lossy(&buffer.lock().unwrap()).matches("MERIDIAN_READY>").count() >= count
        }),
        "cmd did not print prompt {count} in {id}"
    );
    sup.send_text(id, &format!("{line}\r")).expect("type into the terminal");
}

fn wait_for(limit: Duration, mut ready: impl FnMut() -> bool) -> bool {
    let until = Instant::now() + limit;
    loop {
        if ready() {
            return true;
        }
        if Instant::now() >= until {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Every process whose chain of parents leads to `root`, as taskkill /T sees them.
fn descendants(root: u32) -> Vec<u32> {
    let table = process_table().expect("process table");
    let mut found = vec![root];
    let mut next = 0;
    while next < found.len() {
        let parent = found[next];
        next += 1;
        for (pid, of) in &table {
            if *of == parent && !found.contains(pid) {
                found.push(*pid);
            }
        }
    }
    found.remove(0);
    found.iter().for_each(|pid| track(*pid));
    found
}

thread_local! {
    /// A handle per process a test has seen. Windows does not hand a process id to a new process
    /// while a handle to the old one is open, so `runs` can never mistake a newcomer for it.
    static TRACKED: std::cell::RefCell<std::collections::HashMap<u32, isize>> = Default::default();
}

fn track(pid: u32) {
    TRACKED.with(|tracked| {
        if let std::collections::hash_map::Entry::Vacant(slot) = tracked.borrow_mut().entry(pid) {
            if let Ok(handle) = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) } {
                slot.insert(handle.0 as isize);
            }
        }
    });
}

/// Whether a tracked process is still running. One that could not be opened had already exited.
fn runs(pid: u32) -> bool {
    track(pid);
    TRACKED.with(|tracked| {
        tracked
            .borrow()
            .get(&pid)
            .is_some_and(|handle| unsafe { WaitForSingleObject(HANDLE(*handle as _), 0) } == WAIT_TIMEOUT)
    })
}

fn end_process(pid: u32) {
    if let Ok(handle) = unsafe { OpenProcess(PROCESS_TERMINATE, false, pid) } {
        let _ = unsafe { TerminateProcess(handle, 1) };
        let _ = unsafe { CloseHandle(handle) };
    }
}

fn all_gone(pids: &[u32]) -> bool {
    wait_for(Duration::from_secs(3), || pids.iter().all(|pid| !runs(*pid)))
}

/// A shell inside a shell inside the terminal's shell: three levels, as a CLI started through a
/// `.cmd` shim is. Returns the two descendants.
fn grow_three_deep(sup: &PtySupervisor, id: &str, root: u32) -> Vec<u32> {
    type_line(sup, id, "cmd /k");
    assert!(wait_for(Duration::from_secs(10), || descendants(root).len() == 1), "second level started");
    type_at_prompt(sup, id, "cmd /k", 2);
    assert!(wait_for(Duration::from_secs(10), || descendants(root).len() == 2), "third level started");
    descendants(root)
}

fn unique(name: &str) -> String {
    format!("{name}-{}-{}", std::process::id(), now_ms())
}

#[test]
fn a_close_through_the_job_ends_a_three_deep_tree() {
    with_temp_data_dir(|_| {
        let sup = supervisor();
        let id = unique("job-tree");
        let root = start_shell(&sup, &id);
        assert!(has_job(&sup, &id), "the terminal got a job");
        let tree = grow_three_deep(&sup, &id, root);
        sup.close_session(&id).expect("closed");
        assert!(!runs(root), "the close confirmed the root's exit");
        assert!(all_gone(&tree), "every level ended: {tree:?}");
        assert!(sup.session_generation(&id).is_none());
        assert!(!manifest_ids().contains(&id));
    });
}

#[test]
fn refused_middle_process_leaves_the_whole_tree_for_taskkill() {
    use crate::pty::job::REFUSE_OPEN;
    with_temp_data_dir(|_| {
        let sup = supervisor();
        let id = unique("job-refused");
        let root = start_shell(&sup, &id);
        let tree = grow_three_deep(&sup, &id, root);
        let job = sup.sessions.lock().unwrap().get(&id).unwrap().job.clone().expect("job");
        // Only native OpenProcess is refused. The real taskkill can still walk all three levels.
        REFUSE_OPEN.set(tree[0]);
        let deadline = Instant::now() + Duration::from_secs(10);
        let result = job.end_tree(root);
        let intact = runs(root) && tree.iter().all(|pid| runs(*pid));
        // Run the teardown on this thread so it sees the same injected refusal.
        let child = sup.sessions.lock().unwrap().get(&id).unwrap().child.clone();
        let close = kill_child_tree(&child, Some(&job), deadline);
        REFUSE_OPEN.set(0);
        sup.close_session(&id).expect("remove the session");
        assert!(result.unwrap_err().contains(&format!("open {}", tree[0])));
        assert!(intact, "native discovery must leave the chain intact");
        close.expect("fallback closed the terminal");
        assert!(!runs(root) && all_gone(&tree));
    });
}

#[test]
fn a_close_through_the_job_ends_a_running_child_that_ignores_requests_to_stop() {
    with_temp_data_dir(|_| {
        let sup = supervisor();
        let id = unique("job-child");
        let root = start_shell(&sup, &id);
        // Ctrl+C is input to this child, not a signal: only ending the process stops it.
        type_line(
            &sup,
            &id,
            "powershell -NoProfile -Command \"[Console]::TreatControlCAsInput=$true; Write-Host ('CTRL'+'READY'); Start-Sleep 600\"",
        );
        let buffer = sup.sessions.lock().unwrap().get(&id).unwrap().buffer.clone();
        assert!(
            wait_for(Duration::from_secs(30), || String::from_utf8_lossy(&buffer.lock().unwrap()).contains("CTRLREADY")),
            "the child enabled Ctrl+C handling"
        );
        let tree = descendants(root);
        sup.send_text(&id, "\u{3}\u{3}").expect("ctrl+c");
        std::thread::sleep(Duration::from_millis(200));
        assert!(tree.iter().all(|pid| runs(*pid)), "the child ignored Ctrl+C");
        sup.close_session(&id).expect("closed");
        assert!(!runs(root));
        assert!(all_gone(&tree), "the child ended: {tree:?}");
    });
}

/// The rule the job must not widen. A program that was started hidden, in its own console, by a
/// launcher that then exited is in the terminal's job, but no chain of parents leads from it to the
/// shell. `taskkill /T` leaves it running, and so does a close through the job; with no job the
/// same program survives too, which pins the two paths to one rule.
#[test]
fn a_detached_program_whose_launcher_exited_survives_the_close_with_and_without_a_job() {
    for with_job in [true, false] {
        with_temp_data_dir(|dir| {
            let _no_job = (!with_job).then(NoJobGuard::arm);
            let sup = supervisor();
            let id = unique("job-detached");
            let root = start_shell(&sup, &id);
            assert_eq!(has_job(&sup, &id), with_job);
            std::fs::create_dir_all(&dir).unwrap();
            let note = dir.join("detached.pid");
            type_line(
                &sup,
                &id,
                &format!(
                    "powershell -NoProfile -Command \"(Start-Process ping -ArgumentList '-n 120 127.0.0.1' \
                     -WindowStyle Hidden -PassThru).Id | Set-Content -Encoding ascii '{}'\"",
                    note.display()
                ),
            );
            let mut detached = 0u32;
            assert!(
                wait_for(Duration::from_secs(60), || {
                    detached = std::fs::read_to_string(&note).ok().and_then(|text| text.trim().parse().ok()).unwrap_or(0);
                    detached != 0
                }),
                "the launcher wrote the detached program's id"
            );
            // The launcher has exited once the shell has no descendants left.
            assert!(wait_for(Duration::from_secs(30), || descendants(root).is_empty()), "launcher exited");
            assert!(runs(detached), "the detached program is running");
            if with_job {
                let table = sup.sessions.lock().unwrap();
                let job = table.get(&id).unwrap().job.clone().unwrap();
                assert!(job.contains(detached), "it is in the terminal's job, so only the rule spares it");
            }
            sup.close_session(&id).expect("closed");
            assert!(!runs(root));
            std::thread::sleep(Duration::from_millis(300));
            let survived = runs(detached);
            end_process(detached);
            assert!(survived, "the detached program survived the close (job: {with_job})");
        });
    }
}

const BREAKAWAY_NOTE: &str = "MERIDIAN_TEST_BREAKAWAY_NOTE";

/// Not a check of its own: the program the next test runs inside its terminal. It starts a child
/// outside the terminal's job, writes the child's id to the note, and stays alive.
#[test]
#[ignore = "run by a_descendant_outside_the_job_is_still_ended"]
fn starts_a_child_outside_the_job_and_waits() {
    use std::os::windows::process::CommandExt;
    const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let Some(note) = std::env::var_os(BREAKAWAY_NOTE) else {
        return;
    };
    let mut child = std::process::Command::new("ping")
        .args(["-n", "120", "127.0.0.1"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW)
        .spawn()
        .expect("start a child outside the job");
    std::fs::write(note, child.id().to_string()).unwrap();
    let _ = child.wait();
}

/// The job is only the fast list. A process that left the job (or was started before the job was
/// attached) but whose chain of parents still leads to the shell is one taskkill ends, so the
/// close ends it too, from the process table.
#[test]
fn a_descendant_outside_the_job_is_still_ended() {
    with_temp_data_dir(|dir| {
        std::fs::create_dir_all(&dir).unwrap();
        let note = dir.join("breakaway.pid");
        let sup = supervisor();
        let id = unique("job-breakaway");
        let mut request = shell_request(&id);
        request.env.insert(BREAKAWAY_NOTE.to_string(), note.to_string_lossy().into_owned());
        sup.spawn_session(request).expect("spawn");
        let root = lock_child(&sup.sessions.lock().unwrap().get(&id).unwrap().child).process_id().unwrap();
        track(root);
        type_line(
            &sup,
            &id,
            &format!(
                "\"{}\" --exact pty::tests::job::starts_a_child_outside_the_job_and_waits --ignored",
                std::env::current_exe().unwrap().display()
            ),
        );
        let mut outside = 0u32;
        assert!(
            wait_for(Duration::from_secs(30), || {
                outside = std::fs::read_to_string(&note).ok().and_then(|text| text.trim().parse().ok()).unwrap_or(0);
                outside != 0
            }),
            "the helper wrote its child's id"
        );
        let tree = descendants(root);
        assert!(tree.contains(&outside), "its chain of parents leads to the shell: {tree:?}");
        let job = sup.sessions.lock().unwrap().get(&id).unwrap().job.clone().expect("job");
        assert!(!job.contains(outside), "it is not in the terminal's job");
        sup.close_session(&id).expect("closed");
        let gone = all_gone(&tree);
        end_process(outside);
        assert!(gone && !runs(root), "the whole chain ended, the process outside the job too: {tree:?}");
    });
}

#[test]
fn a_terminal_without_a_job_still_closes_through_taskkill() {
    with_temp_data_dir(|_| {
        let sup = supervisor();
        let id = unique("job-fallback");
        let root = {
            let _no_job = NoJobGuard::arm();
            start_shell(&sup, &id)
        };
        assert!(!has_job(&sup, &id), "the job was refused");
        let tree = grow_three_deep(&sup, &id, root);
        sup.close_session(&id).expect("closed by taskkill");
        assert!(!runs(root));
        assert!(all_gone(&tree), "every level ended: {tree:?}");
        assert!(sup.session_generation(&id).is_none());
    });
}

#[test]
fn a_restart_reuses_the_id_and_gets_a_new_job() {
    with_temp_data_dir(|_| {
        let sup = supervisor();
        let id = unique("job-restart");
        let first = start_shell(&sup, &id);
        let tree = grow_three_deep(&sup, &id, first);
        sup.close_session(&id).expect("closed");
        let second = start_shell(&sup, &id);
        assert!(has_job(&sup, &id));
        assert!(all_gone(&tree) && !runs(first), "the first terminal's tree is gone");
        assert!(runs(second), "the restarted shell is untouched by the first close");
        assert!(manifest_ids().contains(&id));
        sup.close_session(&id).expect("closed again");
        assert!(!runs(second));
    });
}

#[test]
fn a_terminal_whose_shell_already_exited_closes_cleanly() {
    with_temp_data_dir(|_| {
        let sup = supervisor();
        let id = unique("job-exited");
        let root = start_shell(&sup, &id);
        type_line(&sup, &id, "exit");
        assert!(wait_for(Duration::from_secs(10), || !runs(root)), "the shell exited");
        sup.close_session(&id).expect("closed");
        sup.close_session(&id).expect("closing again is idempotent");
        sup.reserve_session_id(&id).expect("the id is free");
    });
}

#[test]
fn closing_during_a_flood_of_output_ends_the_tree() {
    with_temp_data_dir(|_| {
        let sup = supervisor();
        let id = unique("job-flood");
        let root = start_shell(&sup, &id);
        type_line(&sup, &id, "cmd /c \"for /L %i in (1,1,100000000) do @echo flood of output line %i\"");
        assert!(wait_for(Duration::from_secs(10), || !descendants(root).is_empty()), "flood started");
        let tree = descendants(root);
        std::thread::sleep(Duration::from_millis(300));
        sup.close_session(&id).expect("closed");
        assert!(!runs(root));
        assert!(all_gone(&tree));
    });
}

#[test]
fn ten_closes_at_once_end_every_tree() {
    with_temp_data_dir(|_| {
        let sup = supervisor();
        let ids: Vec<String> = (0..10).map(|at| unique(&format!("job-ten-{at}"))).collect();
        let roots: Vec<u32> = ids.iter().map(|id| start_shell(&sup, id)).collect();
        for id in &ids {
            type_line(&sup, id, "cmd /k");
        }
        assert!(
            wait_for(Duration::from_secs(20), || roots.iter().all(|root| descendants(*root).len() == 1)),
            "every shell has its child"
        );
        let children: Vec<u32> = roots.iter().flat_map(|root| descendants(*root)).collect();
        let closers: Vec<_> = ids
            .iter()
            .map(|id| {
                let (sup, id) = (sup.clone(), id.clone());
                std::thread::spawn(move || sup.close_session(&id))
            })
            .collect();
        for closer in closers {
            closer.join().unwrap().expect("closed");
        }
        assert!(roots.iter().all(|root| !runs(*root)));
        assert!(all_gone(&children));
        assert!(sup.list_sessions().unwrap().is_empty());
    });
}

#[test]
fn a_runtime_shutdown_ends_every_terminal_tree() {
    with_temp_data_dir(|_| {
        let sup = supervisor();
        let (with_job, without_job) = (unique("job-shutdown"), unique("nojob-shutdown"));
        let first = start_shell(&sup, &with_job);
        let second = {
            let _no_job = NoJobGuard::arm();
            start_shell(&sup, &without_job)
        };
        let mut tree = grow_three_deep(&sup, &with_job, first);
        tree.extend(grow_three_deep(&sup, &without_job, second));
        sup.close_all_sessions();
        assert!(!runs(first) && !runs(second));
        assert!(all_gone(&tree), "every level of both trees ended: {tree:?}");
    });
}

const NESTED_ENV: &str = "MERIDIAN_TEST_INSIDE_A_JOB";

/// Windows nests jobs: a Runtime that was itself started inside one (by a service manager, a CI
/// runner, another terminal) can still give each terminal its own. This starts the test binary again
/// inside a job and runs `inside_a_job_a_terminal_still_gets_its_own_job` there.
#[test]
fn a_runtime_that_is_itself_in_a_job_closes_terminals_through_nested_jobs() {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, TerminateJobObject};
    let outer = unsafe { CreateJobObjectW(None, None) }.expect("outer job");
    let inner = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "pty::tests::job::inside_a_job_a_terminal_still_gets_its_own_job",
            "--ignored",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(NESTED_ENV, "1")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("start the test binary again");
    unsafe { AssignProcessToJobObject(outer, HANDLE(AsRawHandle::as_raw_handle(&inner) as _)) }.expect("put it in the outer job");
    let output = inner.wait_with_output().expect("inner run");
    let _ = unsafe { TerminateJobObject(outer, 1) };
    let _ = unsafe { CloseHandle(outer) };
    let said = format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
    assert!(output.status.success() && said.contains("1 passed"), "inner run failed:\n{said}");
}

#[test]
#[ignore = "run by a_runtime_that_is_itself_in_a_job_closes_terminals_through_nested_jobs"]
fn inside_a_job_a_terminal_still_gets_its_own_job() {
    use windows::Win32::System::JobObjects::IsProcessInJob;
    use windows::Win32::System::Threading::GetCurrentProcess;
    if std::env::var_os(NESTED_ENV).is_none() {
        return;
    }
    // The parent assigns this process to its job just after starting it.
    let in_a_job = || {
        let mut inside = windows_core::BOOL(0);
        unsafe { IsProcessInJob(GetCurrentProcess(), None, &mut inside) }.is_ok() && inside.as_bool()
    };
    assert!(wait_for(Duration::from_secs(10), in_a_job), "this process is inside the outer job");
    with_temp_data_dir(|_| {
        let sup = supervisor();
        let id = unique("job-nested");
        let root = start_shell(&sup, &id);
        assert!(has_job(&sup, &id), "a nested job was attached");
        let tree = grow_three_deep(&sup, &id, root);
        sup.close_session(&id).expect("closed");
        assert!(!runs(root));
        assert!(all_gone(&tree), "every level ended: {tree:?}");
    });
}

/// Records when the first output of a terminal arrives, for the restart timing.
#[derive(Default)]
struct FirstOutput {
    armed: AtomicBool,
    at: StdMutex<Option<Instant>>,
}

impl EventSink for FirstOutput {
    fn emit_data(&self, _id: &str, _b64: &str) {
        if self.armed.load(Ordering::Acquire) {
            self.at.lock().unwrap().get_or_insert_with(Instant::now);
        }
    }

    fn emit_exit(&self, _id: &str) {}

    fn should_wait_for_ack(&self, _id: &str) -> bool {
        false
    }
}

/// Times closing a terminal with the job against the taskkill path it replaces, in one process and
/// in alternating order, and counts the processes left behind.
///
/// `cargo test --release close_bench -- --ignored --nocapture --test-threads=1`
/// `MERIDIAN_CLOSE_BENCH_ROUNDS` sets the rounds (default 5).
#[test]
#[ignore = "a benchmark, not a check"]
fn close_bench() {
    #[derive(Default)]
    struct Times {
        idle: Vec<f64>,
        tree: Vec<f64>,
        flood: Vec<f64>,
        ten: Vec<f64>,
        fifty: Vec<f64>,
        restart: Vec<f64>,
        survivors: usize,
    }
    fn ms(since: Instant) -> f64 {
        since.elapsed().as_secs_f64() * 1000.0
    }
    fn median(times: &[f64]) -> f64 {
        let mut sorted = times.to_vec();
        sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
        sorted.get(sorted.len() / 2).copied().unwrap_or(f64::NAN)
    }
    fn close_together(sup: &PtySupervisor, ids: &[String], errors: &mut Vec<String>) -> Option<f64> {
        let before = errors.len();
        let started = Instant::now();
        let closers: Vec<_> = ids
            .iter()
            .map(|id| {
                let (sup, id) = (sup.clone(), id.clone());
                std::thread::spawn(move || sup.close_session(&id).map_err(|err| format!("{id}: {err:?}")))
            })
            .collect();
        // A timeout in the baseline must not hide the other mode's measurements.
        // Exclude failed samples and fail the benchmark after printing both rows.
        for closer in closers {
            if let Err(error) = closer.join().unwrap() {
                errors.push(error);
            }
        }
        (errors.len() == before).then(|| ms(started))
    }

    let rounds: usize =
        std::env::var("MERIDIAN_CLOSE_BENCH_ROUNDS").ok().and_then(|text| text.parse().ok()).unwrap_or(5);
    let mut errors = Vec::new();
    let mut results = [("taskkill", Times::default()), ("job", Times::default())];
    with_temp_data_dir(|_| {
        for round in 0..rounds {
            let order: [usize; 2] = if round % 2 == 0 { [0, 1] } else { [1, 0] };
            for which in order {
                let (mode, times) = &mut results[which];
                let _no_job = (*mode == "taskkill").then(NoJobGuard::arm);
                let sink = Arc::new(FirstOutput::default());
                let sup = PtySupervisor::with_event_sink(sink.clone());
                let name = |what: &str| unique(&format!("bench-{mode}-{what}-{round}"));

                for at in 0..3 {
                    let id = name(&format!("idle{at}"));
                    start_shell(&sup, &id);
                    std::thread::sleep(Duration::from_millis(400));
                    let started = Instant::now();
                    sup.close_session(&id).expect("closed");
                    times.idle.push(ms(started));
                }
                {
                    let id = name("tree");
                    let root = start_shell(&sup, &id);
                    let tree = grow_three_deep(&sup, &id, root);
                    let started = Instant::now();
                    sup.close_session(&id).expect("closed");
                    times.tree.push(ms(started));
                    std::thread::sleep(Duration::from_millis(300));
                    times.survivors += tree.iter().filter(|pid| runs(**pid)).count();
                }
                {
                    let id = name("flood");
                    let root = start_shell(&sup, &id);
                    type_line(&sup, &id, "cmd /c \"for /L %i in (1,1,100000000) do @echo flood of output line %i\"");
                    assert!(wait_for(Duration::from_secs(10), || !descendants(root).is_empty()));
                    let tree = descendants(root);
                    std::thread::sleep(Duration::from_millis(300));
                    let started = Instant::now();
                    sup.close_session(&id).expect("closed");
                    times.flood.push(ms(started));
                    std::thread::sleep(Duration::from_millis(300));
                    times.survivors += tree.iter().filter(|pid| runs(**pid)).count();
                }
                {
                    let id = name("restart");
                    start_shell(&sup, &id);
                    std::thread::sleep(Duration::from_millis(500));
                    let started = Instant::now();
                    sup.close_session(&id).expect("closed");
                    // Include close time, but never count output from the old shell.
                    sink.armed.store(true, Ordering::Release);
                    sup.spawn_session(shell_request(&id)).expect("restarted");
                    assert!(wait_for(Duration::from_secs(10), || sink.at.lock().unwrap().is_some()));
                    times.restart.push(sink.at.lock().unwrap().unwrap().duration_since(started).as_secs_f64() * 1000.0);
                    sup.close_session(&id).expect("closed");
                }
                for (count, into) in [(10usize, &mut times.ten), (50, &mut times.fifty)] {
                    let ids: Vec<String> = (0..count).map(|at| name(&format!("many{count}-{at}"))).collect();
                    let roots: Vec<u32> = ids.iter().map(|id| start_shell(&sup, id)).collect();
                    std::thread::sleep(Duration::from_millis(1000));
                    into.extend(close_together(&sup, &ids, &mut errors));
                    std::thread::sleep(Duration::from_millis(300));
                    times.survivors += roots.iter().filter(|pid| runs(**pid)).count();
                }
            }
        }
    });
    println!("processes on this computer: {}", process_table().map(|table| table.len()).unwrap_or(0));
    println!("rounds: {rounds}; medians in ms");
    println!("mode      idle   3-deep  flood  10-at-once  50-at-once  restart-to-first-output  survivors");
    for (mode, times) in &results {
        println!(
            "{mode:<9} {:<6.1} {:<7.1} {:<6.1} {:<11.1} {:<11.1} {:<24.1} {}",
            median(&times.idle),
            median(&times.tree),
            median(&times.flood),
            median(&times.ten),
            median(&times.fifty),
            median(&times.restart),
            times.survivors
        );
        println!("          idle samples: {:?}", times.idle.iter().map(|t| t.round()).collect::<Vec<_>>());
    }
    assert!(errors.is_empty(), "failed concurrent closes: {errors:?}");
}
