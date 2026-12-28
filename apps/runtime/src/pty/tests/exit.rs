//! A program that ends by itself, in real `cmd` sessions: the exit is reported
//! from the real end of the output, nothing printed before it is lost, and a
//! console another program still uses is left open.

#![cfg(windows)]

use super::*;

/// A viewer that is attached and never acknowledges anything.
#[derive(Default)]
struct SilentViewerSink(CaptureSink);

impl EventSink for SilentViewerSink {
    fn emit_data(&self, id: &str, b64: &str) {
        self.0.emit_data(id, b64);
    }
    fn emit_exit(&self, id: &str) {
        self.0.emit_exit(id);
    }
    fn should_wait_for_ack(&self, _id: &str) -> bool {
        true
    }
}

/// The tests here that start real shells take turns, also when the rest of the
/// suite runs at once. Several of them leave a program starting with its
/// creator gone, which is exactly what makes another session's console count
/// as in use for a moment, and would turn that session's clean exit into the
/// drain-bound exit these tests tell apart.
static ONE_SHELL_TEST_AT_A_TIME: Mutex<()> = Mutex::new(());

fn my_turn() -> std::sync::MutexGuard<'static, ()> {
    ONE_SHELL_TEST_AT_A_TIME.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

type Events = Arc<Mutex<Vec<(String, String, String)>>>;

fn start_cmd(sup: &PtySupervisor, id: &str) {
    sup.spawn_session(SpawnSessionRequest {
        id: id.into(),
        program: "cmd".into(),
        cwd: std::env::temp_dir().to_string_lossy().into_owned(),
        model: String::new(),
        effort: String::new(),
        permission_mode: String::new(),
        resume: String::new(),
        rows: 24,
        cols: 80,
        terminal_role: None,
        profile_id: None,
        account_id: None,
        terminal_kind: None,
        kickoff: String::new(),
        fast: false,
        pass_api_keys: false,
        env: std::collections::HashMap::new(),
        viewer_cursor: None,
    })
    .expect("start cmd");
}

fn wait_until(limit: Duration, mut done: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + limit;
    while Instant::now() < deadline {
        if done() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    done()
}

/// Everything the session printed so far, as text.
fn printed(events: &Events, id: &str) -> String {
    let events = events.lock().unwrap();
    let mut bytes = Vec::new();
    for (kind, event_id, b64) in events.iter() {
        if kind == "data" && event_id == id {
            bytes.extend(base64::engine::general_purpose::STANDARD.decode(b64).unwrap());
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

fn exits(events: &Events, id: &str) -> usize {
    events.lock().unwrap().iter().filter(|(kind, event_id, _)| kind == "exit" && event_id == id).count()
}

fn truncation_notices(events: &Events) -> usize {
    let notice = base64::engine::general_purpose::STANDARD.encode(TRUNCATED_STREAM);
    events.lock().unwrap().iter().filter(|(kind, _, b64)| kind == "data" && *b64 == notice).count()
}

/// Wait for the session's exit, or fail showing the last thing it printed.
fn wait_for_exit(events: &Events, id: &str, limit: Duration) {
    if !wait_until(limit, || exits(events, id) == 1) {
        let text = printed(events, id);
        let tail: String = text.chars().rev().take(300).collect::<Vec<_>>().into_iter().rev().collect();
        panic!("no exit from {id} within {limit:?}; it last printed {tail:?}");
    }
}

/// Wait for `cmd`'s prompt (the folder it was started in, then `>`), and then a
/// moment more, as a person would before typing. The console sends other text
/// with a `>` in it before the shell has connected, and a line typed then, or
/// in the same millisecond as the prompt, is run at once: the shell is gone
/// within milliseconds of connecting, possibly before the exit watcher has
/// seen it attached. That exit is "unknown", not the one these tests are about.
fn wait_for_prompt(events: &Events, id: &str) {
    let folder = std::env::temp_dir().to_string_lossy().trim_end_matches('\\').to_lowercase();
    let prompt = format!("{folder}>");
    assert!(
        wait_until(Duration::from_secs(30), || printed(events, id).to_lowercase().contains(&prompt)),
        "cmd never showed its prompt {prompt:?}; it printed {:?}",
        printed(events, id)
    );
    std::thread::sleep(Duration::from_millis(250));
}

/// `text` without the window-title sequences (`ESC ] … BEL`) the console
/// sends while a command runs. One can land in the middle of a printed line.
fn without_title_sequences(text: &str) -> String {
    let mut kept = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("\x1b]") {
        kept.push_str(&rest[..start]);
        rest = rest[start..].find('\x07').map_or("", |end| &rest[start + end + 1..]);
    }
    kept + rest
}

/// The numbers `n` of every `LINE_<n>_END` the session printed.
fn numbered_lines(text: &str) -> std::collections::HashSet<u32> {
    let text = without_title_sequences(text);
    text.split("LINE_")
        .skip(1)
        .filter_map(|rest| rest.split_once("_END").and_then(|(number, _)| number.parse().ok()))
        .collect()
}

/// A file of `count` numbered lines, and the `cmd` line that prints it and
/// exits. Printing a file does not depend on how fast the shell can loop.
fn burst_then_exit(name: &str, count: u32) -> (std::path::PathBuf, String) {
    let path = std::env::temp_dir().join(format!("meridian-exit-test-{}-{name}.txt", std::process::id()));
    let body: String = (1..=count).map(|n| format!("LINE_{n}_END padding to a fuller row\r\n")).collect();
    std::fs::write(&path, body).expect("write the burst file");
    let line = format!("type \"{}\" & exit\r", path.display());
    (path, line)
}

/// Every line from 1 to `count` arrived, or fail showing the output around the first one missing.
fn assert_every_line(text: &str, count: u32) {
    let lines = numbered_lines(text);
    let Some(missing) = (1..=count).find(|n| !lines.contains(n)) else {
        return;
    };
    let near = text.find(&format!("LINE_{}_END", missing.saturating_sub(1).max(1))).unwrap_or(0);
    let around: String = text[near..].chars().take(400).collect();
    panic!("line {missing} of {count} is missing ({} arrived); output near it: {around:?}", lines.len());
}

fn console_open(sup: &PtySupervisor, id: &str) -> bool {
    let sessions = sup.sessions.lock().unwrap();
    let console = sessions.get(id).expect("session").master.lock().unwrap();
    console.is_open()
}

#[test]
fn a_shell_that_exits_ends_on_the_real_end_of_its_output() {
    let _turn = my_turn();
    let sink = Arc::new(CaptureSink::default());
    let events = Arc::clone(&sink.events);
    let sup = PtySupervisor::with_event_sink(sink);
    start_cmd(&sup, "exit-clean");
    wait_for_prompt(&events, "exit-clean");

    sup.send_text("exit-clean", "echo TAIL_^MARK& exit\r").expect("type exit");
    wait_for_exit(&events, "exit-clean", Duration::from_secs(20));
    // Nothing follows the exit, and nothing is reported as cut.
    std::thread::sleep(Duration::from_millis(600));
    assert_eq!(exits(&events, "exit-clean"), 1);
    assert_eq!(events.lock().unwrap().last().map(|event| event.0.clone()).as_deref(), Some("exit"));
    assert_eq!(truncation_notices(&events), 0, "a normal exit lost nothing and must not say it did");
    assert!(printed(&events, "exit-clean").contains("TAIL_MARK"));

    // Reattaching to the exited session replays the same clean end.
    let snapshot = sup.replay_snapshot("exit-clean").expect("exited session stays queryable");
    assert!(snapshot.sealed);
    assert!(!snapshot.truncated);
    assert!(String::from_utf8_lossy(&snapshot.bytes).contains("TAIL_MARK"));

    // The console is closed, and the session still answers size and resize.
    assert!(!console_open(&sup, "exit-clean"));
    assert_eq!(sup.size("exit-clean"), Ok((80, 24)));
    sup.resize("exit-clean", 30, 100).expect("resizing an ended session is not an error");
    assert_eq!(sup.size("exit-clean"), Ok((100, 30)));

    // Restart: close the ended session, then start again under the same id.
    sup.close_session("exit-clean").expect("close the ended session");
    start_cmd(&sup, "exit-clean");
    assert!(console_open(&sup, "exit-clean"));
    sup.close_session("exit-clean").expect("close the restarted session");
}

#[test]
fn a_large_last_burst_arrives_whole_before_the_exit() {
    let _turn = my_turn();
    let sink = Arc::new(CaptureSink::default());
    let events = Arc::clone(&sink.events);
    let sup = PtySupervisor::with_event_sink(sink);
    start_cmd(&sup, "exit-burst");
    wait_for_prompt(&events, "exit-burst");

    let (file, line) = burst_then_exit("burst", 4000);
    sup.send_text("exit-burst", &line).expect("type the burst");
    wait_for_exit(&events, "exit-burst", Duration::from_secs(60));
    assert_eq!(events.lock().unwrap().last().map(|event| event.0.clone()).as_deref(), Some("exit"));
    assert_eq!(truncation_notices(&events), 0);
    assert_every_line(&printed(&events, "exit-burst"), 4000);
    sup.close_session("exit-burst").expect("close");
    let _ = std::fs::remove_file(file);
}

#[test]
fn a_viewer_that_never_acknowledges_still_gets_everything_at_exit() {
    let _turn = my_turn();
    let sink = Arc::new(SilentViewerSink::default());
    let events = Arc::clone(&sink.0.events);
    let sup = PtySupervisor::with_event_sink(sink);
    start_cmd(&sup, "exit-slow");
    // An attached viewer answers the console's cursor query itself.
    wait_until(Duration::from_secs(5), || printed(&events, "exit-slow").contains("\x1b[6n"));
    sup.send_text("exit-slow", "\x1b[1;1R").expect("answer the cursor query");
    wait_for_prompt(&events, "exit-slow");

    // More than one flow-control window of output, none of it acknowledged.
    let (file, line) = burst_then_exit("slow", 5000);
    sup.send_text("exit-slow", &line).expect("type the burst");
    wait_for_exit(&events, "exit-slow", Duration::from_secs(120));
    assert_eq!(events.lock().unwrap().last().map(|event| event.0.clone()).as_deref(), Some("exit"));
    assert_eq!(truncation_notices(&events), 0);
    assert_every_line(&printed(&events, "exit-slow"), 5000);
    sup.close_session("exit-slow").expect("close");
    let _ = std::fs::remove_file(file);
}

#[test]
fn a_program_that_outlives_the_shell_keeps_the_console_for_the_drain_bound() {
    let _turn = my_turn();
    let sink = Arc::new(CaptureSink::default());
    let events = Arc::clone(&sink.events);
    let sup = PtySupervisor::with_event_sink(sink);
    start_cmd(&sup, "exit-outlive");
    wait_for_prompt(&events, "exit-outlive");

    // `ping` keeps running on the shell's console for about three seconds.
    sup.send_text("exit-outlive", "start /b ping -n 4 127.0.0.1 & exit\r").expect("type exit");
    let typed = Instant::now();
    wait_for_exit(&events, "exit-outlive", Duration::from_secs(20));
    // The console was not closed under the program still using it, so the
    // reader saw no end of output: the bound ran out and the exit says so.
    assert!(typed.elapsed() >= EXIT_DRAIN_GRACE, "the exit came before the drain bound");
    assert!(console_open(&sup, "exit-outlive"));
    assert_eq!(truncation_notices(&events), 1);
    assert!(sup.replay_snapshot("exit-outlive").expect("snapshot").truncated);
    sup.close_session("exit-outlive").expect("close");
}

#[test]
fn the_exit_signal_ends_with_the_child_and_sees_its_running_children() {
    let _turn = my_turn();
    let sink = Arc::new(CaptureSink::default());
    let events = Arc::clone(&sink.events);
    let sup = PtySupervisor::with_event_sink(sink);
    start_cmd(&sup, "exit-signal");
    wait_for_prompt(&events, "exit-signal");
    let child = Arc::clone(&sup.sessions.lock().unwrap().get("exit-signal").expect("session").child);
    let signal = ExitSignal::of(&child);

    // Another program that is just starting somewhere, with its creator gone, counts for a moment.
    assert!(wait_until(Duration::from_secs(10), || !signal.console_in_use()), "an idle shell has no running child");
    let waited = Instant::now();
    signal.wait(Duration::from_millis(50));
    assert!(waited.elapsed() >= Duration::from_millis(40), "a running child holds the wait for its whole length");

    sup.send_text("exit-signal", "ping -n 3 127.0.0.1 >nul\r").expect("start a child");
    assert!(wait_until(Duration::from_secs(5), || signal.console_in_use()), "a running child counts");
    assert!(wait_until(Duration::from_secs(20), || !signal.console_in_use()), "an ended child stops counting");

    sup.send_text("exit-signal", "exit\r").expect("type exit");
    let waited = Instant::now();
    signal.wait(Duration::from_secs(30));
    assert!(waited.elapsed() < Duration::from_secs(20), "the wait ends when the child does");
    assert!(wait_until(Duration::from_secs(20), || exits(&events, "exit-signal") == 1));
    sup.close_session("exit-signal").expect("close");
}

#[test]
fn a_child_that_cannot_be_waited_on_keeps_the_polling_path() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("no-handle", b"");
    let (child, console) = {
        let sessions = sup.sessions.lock().unwrap();
        let session = sessions.get("no-handle").expect("session");
        (Arc::clone(&session.child), Arc::clone(&session.master))
    };
    let signal = ExitSignal::of(&child);

    // No process to wait on: the wait is the poll's sleep, and the console is never closed early.
    let waited = Instant::now();
    signal.wait(Duration::from_millis(50));
    assert!(waited.elapsed() >= Duration::from_millis(40));
    assert!(signal.console_in_use());

    let drain_requested = AtomicBool::new(false);
    let reader_finished = AtomicBool::new(false);
    let waited = Instant::now();
    assert!(!close_console_when_unused(&signal, &console, &drain_requested, &reader_finished, Duration::from_millis(80)));
    assert!(waited.elapsed() >= Duration::from_millis(80), "the whole bound is waited");
    assert!(drain_requested.load(Ordering::Acquire), "the reader is told to stop waiting for acks");
    assert!(console.lock().unwrap().is_open());

    // A reader that already finished ends the wait at once, console untouched.
    reader_finished.store(true, Ordering::Release);
    assert!(close_console_when_unused(&signal, &console, &drain_requested, &reader_finished, Duration::from_secs(30)));
    assert!(console.lock().unwrap().is_open());

    close_console(&console);
    assert!(!console.lock().unwrap().is_open());
    assert_eq!(sup.size("no-handle"), Ok((80, 24)));
    sup.resize("no-handle", 10, 20).expect("resize after the console closed");
    assert_eq!(sup.size("no-handle"), Ok((20, 10)));
}

#[test]
fn a_program_started_through_a_wrapper_that_exited_still_keeps_the_console() {
    let _turn = my_turn();
    let sink = Arc::new(CaptureSink::default());
    let events = Arc::clone(&sink.events);
    let sup = PtySupervisor::with_event_sink(sink);
    start_cmd(&sup, "exit-wrapper");
    wait_for_prompt(&events, "exit-wrapper");

    // The inner `cmd /c` starts `ping` and ends at once, so nothing links
    // `ping` to the shell any more; it is still attached to the shell's console.
    sup.send_text("exit-wrapper", "start /b cmd /c start /b ping -n 4 127.0.0.1 & exit\r").expect("type exit");
    let typed = Instant::now();
    wait_for_exit(&events, "exit-wrapper", Duration::from_secs(20));
    assert!(typed.elapsed() >= EXIT_DRAIN_GRACE, "the exit came before the drain bound");
    assert!(console_open(&sup, "exit-wrapper"), "the console was closed under a program still attached to it");
    assert_eq!(truncation_notices(&events), 1);
    // The program goes on printing to the console it was left with.
    assert!(printed(&events, "exit-wrapper").contains("127.0.0.1"));
    sup.close_session("exit-wrapper").expect("close");
}

/// A pseudoconsole whose close does not return until it is released.
struct StuckConsole {
    release: std::sync::mpsc::Receiver<()>,
    closed: Arc<AtomicBool>,
}

impl portable_pty::MasterPty for StuckConsole {
    fn resize(&self, _size: PtySize) -> Result<(), anyhow::Error> {
        Ok(())
    }
    fn get_size(&self) -> Result<PtySize, anyhow::Error> {
        Ok(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 })
    }
    fn try_clone_reader(&self) -> Result<Box<dyn Read + Send>, anyhow::Error> {
        Ok(Box::new(std::io::empty()))
    }
    fn take_writer(&self) -> Result<Box<dyn Write + Send>, anyhow::Error> {
        Ok(Box::new(std::io::sink()))
    }
}

impl Drop for StuckConsole {
    fn drop(&mut self) {
        let _ = self.release.recv();
        self.closed.store(true, Ordering::Release);
    }
}

#[test]
fn a_console_whose_close_does_not_return_cannot_hold_up_the_exit() {
    let (release, held) = std::sync::mpsc::channel();
    let closed = Arc::new(AtomicBool::new(false));
    let console = Mutex::new(Console::new(Box::new(StuckConsole { release: held, closed: Arc::clone(&closed) })));

    let started = Instant::now();
    close_console(&console);
    assert!(started.elapsed() < Duration::from_secs(2), "the close ran on the caller's thread");
    // The console lock is free and the session answers, while the close is still stuck.
    assert!(!console.lock().unwrap().is_open());
    assert!(!closed.load(Ordering::Acquire));

    release.send(()).expect("let the close finish");
    assert!(wait_until(Duration::from_secs(5), || closed.load(Ordering::Acquire)));
}

// ---- The question "does another program still use this console" -------------------------------

fn row(id: u32, creator: u32, answer: Option<HostAnswer>) -> ProcessRow {
    ProcessRow { id, creator, console_host_program: false, answer, running: true, just_started: false }
}

/// This process is 10, the child 20, its console host 30, and 40 an unrelated program with a window.
fn table(more: Vec<ProcessRow>) -> Vec<ProcessRow> {
    let mut rows = vec![
        row(10, 1, Some(HostAnswer::Unattached)),
        ProcessRow { console_host_program: true, ..row(30, 10, Some(HostAnswer::Unattached)) },
        row(40, 1, Some(HostAnswer::Unattached)),
        row(1, 0, None),
    ];
    rows.extend(more);
    rows
}

#[test]
fn only_the_shapes_of_answer_that_were_seen_are_given_a_meaning() {
    // Attached to a console host; a console program with no console; not connected (yet); no console.
    assert_eq!(decode_host_answer(0, 0x44D8 | 1), HostAnswer::Attached(0x44D8));
    assert_eq!(decode_host_answer(0, 1), HostAnswer::Unattached);
    assert_eq!(decode_host_answer(0, 0x2128), HostAnswer::NotConnected(0x2128));
    assert_eq!(decode_host_answer(0, 0), HostAnswer::Unattached);
    assert_eq!(decode_host_answer(0, 0x0C94 | 2), HostAnswer::Unattached);
    // The call failing, whatever it left in the value.
    assert_eq!(decode_host_answer(0xC000_0003_u32 as i32, 0x44D8 | 1), HostAnswer::Failed);
    assert_eq!(decode_host_answer(-1, 0), HostAnswer::Failed);
    // Shapes never seen: both flags, and an id too large to be one.
    assert_eq!(decode_host_answer(0, 0x44D8 | 3), HostAnswer::Unexpected);
    assert_eq!(decode_host_answer(0, 3), HostAnswer::Unexpected);
    assert_eq!(decode_host_answer(0, (1usize << 40) | 1), HostAnswer::Unexpected);
}

#[test]
fn a_childs_console_host_is_believed_only_while_every_answer_agrees() {
    let me = 10;
    let seen = HostSeen::NotYet;
    // Not connected yet, then connected: that is a child starting.
    // In its first moments a child names the process that created it.
    let seen = seen.note(HostAnswer::NotConnected(me), me);
    assert_eq!(seen, HostSeen::NotYet);
    let seen = seen.note(HostAnswer::Attached(30), me);
    assert_eq!(seen, HostSeen::Is(30));
    assert_eq!(seen.note(HostAnswer::Attached(30), me), HostSeen::Is(30));
    assert_eq!(seen.note(HostAnswer::Unattached, me), HostSeen::Is(30));
    assert_eq!(seen.note(HostAnswer::NotConnected(me), me), HostSeen::Is(30));
    // Anything else spoils it, and it stays spoiled.
    for bad in [HostAnswer::Failed, HostAnswer::Unexpected, HostAnswer::Attached(34), HostAnswer::Attached(me)] {
        let spoiled = seen.note(bad, me);
        assert_eq!(spoiled, HostSeen::Unusable, "{bad:?}");
        assert_eq!(spoiled.note(HostAnswer::Attached(30), me), HostSeen::Unusable);
    }
    assert_eq!(HostSeen::NotYet.note(HostAnswer::Failed, me), HostSeen::Unusable);
}

#[test]
fn the_console_is_free_only_when_every_process_answered_and_none_is_attached() {
    let (me, child, host) = (10, 20, 30);
    assert_eq!(occupancy_by_host(&table(vec![]), me, child, host), Occupancy::Free);

    // Attached to this console, whoever created it; and attached to another console is not this one.
    let attached = table(vec![row(50, 999, Some(HostAnswer::Attached(30)))]);
    assert_eq!(occupancy_by_host(&attached, me, child, host), Occupancy::InUse);
    let elsewhere = table(vec![ProcessRow { just_started: true, ..row(50, 20, Some(HostAnswer::Attached(31))) }]);
    assert_eq!(occupancy_by_host(&elsewhere, me, child, host), Occupancy::Free);
    let ended = table(vec![ProcessRow { running: false, ..row(50, 20, Some(HostAnswer::Attached(30))) }]);
    assert_eq!(occupancy_by_host(&ended, me, child, host), Occupancy::Free);

    // Still starting: created by the child, or by something that is gone.
    let starting = |creator| table(vec![ProcessRow { just_started: true, ..row(50, creator, Some(HostAnswer::NotConnected(creator))) }]);
    assert_eq!(occupancy_by_host(&starting(20), me, child, host), Occupancy::InUse);
    assert_eq!(occupancy_by_host(&starting(999), me, child, host), Occupancy::InUse);
    assert_eq!(occupancy_by_host(&starting(40), me, child, host), Occupancy::Free, "its creator is running and is not the child");
    // A creator that has ended but is still listed is gone; one that cannot be opened may be running.
    let with_creator = |creator: ProcessRow| table(vec![creator, ProcessRow { just_started: true, ..row(50, 60, Some(HostAnswer::NotConnected(60))) }]);
    let ended_creator = ProcessRow { running: false, ..row(60, 20, Some(HostAnswer::Unattached)) };
    assert_eq!(occupancy_by_host(&with_creator(ended_creator), me, child, host), Occupancy::InUse);
    assert_eq!(occupancy_by_host(&with_creator(row(60, 1, None)), me, child, host), Occupancy::Free);

    // Not starting: it has been running a while, or it has no console and will have none.
    let settled = table(vec![row(50, 20, Some(HostAnswer::NotConnected(20)))]);
    assert_eq!(occupancy_by_host(&settled, me, child, host), Occupancy::Free, "a program with a window, started long ago");
    let no_console = table(vec![ProcessRow { just_started: true, ..row(50, 20, Some(HostAnswer::Unattached)) }]);
    assert_eq!(occupancy_by_host(&no_console, me, child, host), Occupancy::Free);

    // Cannot be opened: counts when the child created it.
    assert_eq!(occupancy_by_host(&table(vec![row(50, 20, None)]), me, child, host), Occupancy::InUse);
    assert_eq!(occupancy_by_host(&table(vec![row(50, 40, None)]), me, child, host), Occupancy::Free);

    // The call not behaving as it was seen to: no answer is trusted, even with nothing attached.
    for bad in [HostAnswer::Failed, HostAnswer::Unexpected] {
        assert_eq!(occupancy_by_host(&table(vec![row(50, 1, Some(bad))]), me, child, host), Occupancy::Unknown, "{bad:?}");
    }
    // The host the child named is not a console host this process started.
    assert_eq!(occupancy_by_host(&table(vec![]), me, child, 40), Occupancy::Unknown, "not a console host");
    assert_eq!(occupancy_by_host(&table(vec![]), me, child, 77), Occupancy::Unknown, "not running");
    let someone_elses = vec![ProcessRow { console_host_program: true, ..row(30, 40, Some(HostAnswer::Unattached)) }];
    assert_eq!(occupancy_by_host(&someone_elses, me, child, host), Occupancy::Unknown, "started by another process");
}

#[test]
fn a_job_is_free_only_when_it_is_empty_and_the_child_left_nothing_running() {
    let child = 20;
    assert_eq!(occupancy_by_job(Some(0), Some(&table(vec![])), child), Occupancy::Free);
    assert_eq!(occupancy_by_job(Some(1), Some(&table(vec![])), child), Occupancy::InUse);
    assert_eq!(occupancy_by_job(Some(1), None, child), Occupancy::InUse);
    // Outside the job, created by the child before the job was attached.
    let before_the_job = table(vec![row(50, 20, Some(HostAnswer::Unattached))]);
    assert_eq!(occupancy_by_job(Some(0), Some(&before_the_job), child), Occupancy::InUse);
    assert_eq!(occupancy_by_job(Some(0), Some(&table(vec![row(50, 20, None)])), child), Occupancy::InUse);
    let ended = table(vec![ProcessRow { running: false, ..row(50, 20, Some(HostAnswer::Unattached)) }]);
    assert_eq!(occupancy_by_job(Some(0), Some(&ended), child), Occupancy::Free);
    // The job or the process table could not be read.
    assert_eq!(occupancy_by_job(None, Some(&table(vec![])), child), Occupancy::Unknown);
    assert_eq!(occupancy_by_job(Some(0), None, child), Occupancy::Unknown);
}

// ---- When the console-host call cannot be trusted, the exit is the one from before -----------

/// A clean shell exit with `query` in place of the real call. Nothing else uses
/// the console, so with a call that could be trusted the console would be
/// closed and the exit clean. It must instead be the exit from before: the
/// console left open, the whole drain bound waited, the truncated notice sent.
fn exit_is_the_one_from_before(id: &str, query: HostQuery) {
    let sink = Arc::new(CaptureSink::default());
    let events = Arc::clone(&sink.events);
    let sup = PtySupervisor::with_event_sink(sink);
    {
        let _query = HostQueryGuard::arm(query);
        start_cmd(&sup, id);
    }
    wait_for_prompt(&events, id);
    // Long enough for the watcher to have asked the running shell on a poll tick.
    std::thread::sleep(EXIT_POLL + Duration::from_millis(100));

    sup.send_text(id, "echo TAIL_^MARK& exit\r").expect("type exit");
    let typed = Instant::now();
    wait_for_exit(&events, id, Duration::from_secs(20));
    assert!(typed.elapsed() >= EXIT_DRAIN_GRACE, "{id}: the exit came before the drain bound");
    assert!(console_open(&sup, id), "{id}: the console was closed");
    assert_eq!(truncation_notices(&events), 1, "{id}");
    assert!(sup.replay_snapshot(id).expect("snapshot").truncated, "{id}");
    assert!(printed(&events, id).contains("TAIL_MARK"), "{id}");
    sup.close_session(id).expect("close");
}

fn the_call_fails(_process: *mut std::ffi::c_void) -> HostAnswer {
    HostAnswer::Failed
}

/// The real call, asked for an information class this Windows does not have.
fn the_call_is_missing(process: *mut std::ffi::c_void) -> HostAnswer {
    ask_with_class(process, 0x7FFF)
}

fn the_answer_has_no_known_shape(_process: *mut std::ffi::c_void) -> HostAnswer {
    HostAnswer::Unexpected
}

fn nothing_is_ever_attached(_process: *mut std::ffi::c_void) -> HostAnswer {
    HostAnswer::Unattached
}

fn the_host_is_this_process(_process: *mut std::ffi::c_void) -> HostAnswer {
    HostAnswer::Attached(std::process::id())
}

/// Every process names itself: for the shell, a process this one started that is not a console host.
fn the_host_is_not_a_console_host(process: *mut std::ffi::c_void) -> HostAnswer {
    HostAnswer::Attached(process_id_of(process))
}

/// The System process: running, and not started by this process.
fn the_host_was_started_by_someone_else(_process: *mut std::ffi::c_void) -> HostAnswer {
    HostAnswer::Attached(4)
}

/// Right for every process attached to a console, the shell included; fails for the rest.
fn the_call_fails_for_other_processes(process: *mut std::ffi::c_void) -> HostAnswer {
    match ask_console_host(process) {
        attached @ HostAnswer::Attached(_) => attached,
        _ => HostAnswer::Failed,
    }
}

static ANSWERS_GIVEN: AtomicUsize = AtomicUsize::new(0);

/// Right the first time, another host after that.
fn the_host_changes(process: *mut std::ffi::c_void) -> HostAnswer {
    match ask_console_host(process) {
        HostAnswer::Attached(host) if ANSWERS_GIVEN.fetch_add(1, Ordering::AcqRel) > 0 => HostAnswer::Attached(host + 4),
        answer => answer,
    }
}

#[test]
fn a_call_that_fails_or_is_missing_leaves_the_exit_as_it_was() {
    let _turn = my_turn();
    let this_process = unsafe { windows::Win32::System::Threading::GetCurrentProcess() }.0;
    assert_eq!(the_call_is_missing(this_process), HostAnswer::Failed, "this Windows answers a class it should not have");
    exit_is_the_one_from_before("exit-call-fails", the_call_fails);
    exit_is_the_one_from_before("exit-call-missing", the_call_is_missing);
    exit_is_the_one_from_before("exit-call-fails-for-others", the_call_fails_for_other_processes);
}

#[test]
fn an_answer_that_is_not_the_expected_one_leaves_the_exit_as_it_was() {
    let _turn = my_turn();
    exit_is_the_one_from_before("exit-answer-shape", the_answer_has_no_known_shape);
    exit_is_the_one_from_before("exit-answer-never", nothing_is_ever_attached);
    exit_is_the_one_from_before("exit-answer-self", the_host_is_this_process);
    exit_is_the_one_from_before("exit-answer-not-host", the_host_is_not_a_console_host);
    exit_is_the_one_from_before("exit-answer-foreign", the_host_was_started_by_someone_else);
    exit_is_the_one_from_before("exit-answer-changes", the_host_changes);
}

// ---- A session that has a job is answered from the job --------------------------------------

fn new_job() -> std::os::windows::io::OwnedHandle {
    use std::os::windows::io::FromRawHandle;
    let job = unsafe { windows::Win32::System::JobObjects::CreateJobObjectW(None, windows::core::PCWSTR::null()) }
        .expect("create a job");
    unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(job.0) }
}

fn put_in_job(job: &std::os::windows::io::OwnedHandle, child: &SharedChild) {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    let process = lock_child(child).as_raw_handle().expect("the shell's process");
    unsafe { windows::Win32::System::JobObjects::AssignProcessToJobObject(HANDLE(job.as_raw_handle()), HANDLE(process)) }
        .expect("put the shell in the job");
}

fn session_parts(sup: &PtySupervisor, id: &str) -> (SharedChild, Arc<Mutex<Console>>) {
    let sessions = sup.sessions.lock().unwrap();
    let session = sessions.get(id).expect("session");
    (Arc::clone(&session.child), Arc::clone(&session.master))
}

static ASKED_FOR_A_CONSOLE_HOST: AtomicBool = AtomicBool::new(false);

fn nobody_may_be_asked(_process: *mut std::ffi::c_void) -> HostAnswer {
    ASKED_FOR_A_CONSOLE_HOST.store(true, Ordering::Release);
    HostAnswer::Failed
}

#[test]
fn a_session_with_a_job_is_answered_from_the_job_and_asks_no_process_for_its_console_host() {
    let _turn = my_turn();
    use std::os::windows::io::AsHandle;
    let sink = Arc::new(CaptureSink::default());
    let events = Arc::clone(&sink.events);
    let sup = PtySupervisor::with_event_sink(sink);
    start_cmd(&sup, "exit-job");
    wait_for_prompt(&events, "exit-job");
    let (child, console) = session_parts(&sup, "exit-job");
    let job = new_job();
    put_in_job(&job, &child);
    let signal = {
        let _query = HostQueryGuard::arm(nobody_may_be_asked);
        ExitSignal::of(&child).with_job(job.as_handle())
    };
    signal.wait(Duration::from_millis(20));
    assert_eq!(signal.occupancy(), Occupancy::InUse, "the shell itself is running in the job");

    // A program started through a wrapper that ends at once: nothing links it to the shell, and it is in the job.
    sup.send_text("exit-job", "start /b cmd /c start /b ping -n 4 127.0.0.1 >nul & exit\r").expect("type exit");
    wait_for_exit(&events, "exit-job", Duration::from_secs(20));
    assert_eq!(signal.occupancy(), Occupancy::InUse, "the program is still running in the job");
    assert!(console_open(&sup, "exit-job"));

    // When the program ends the job is empty, and the same signal lets the console be closed.
    assert!(wait_until(Duration::from_secs(20), || signal.occupancy() == Occupancy::Free));
    let (drain_requested, reader_finished) = (AtomicBool::new(false), AtomicBool::new(false));
    assert!(close_console_when_unused(&signal, &console, &drain_requested, &reader_finished, Duration::from_secs(5)));
    assert!(!console_open(&sup, "exit-job"));
    assert!(!ASKED_FOR_A_CONSOLE_HOST.load(Ordering::Acquire));
    sup.close_session("exit-job").expect("close");
}

#[test]
fn a_program_started_before_the_job_was_attached_still_holds_the_console() {
    let _turn = my_turn();
    use std::os::windows::io::AsHandle;
    let sink = Arc::new(CaptureSink::default());
    let events = Arc::clone(&sink.events);
    let sup = PtySupervisor::with_event_sink(sink);
    start_cmd(&sup, "exit-job-late");
    wait_for_prompt(&events, "exit-job-late");
    let (child, _console) = session_parts(&sup, "exit-job-late");

    sup.send_text("exit-job-late", "start /b ping -n 5 127.0.0.1 >nul\r").expect("start a program");
    std::thread::sleep(Duration::from_millis(800));
    let job = new_job();
    put_in_job(&job, &child); // the program above is already running, outside the job
    let signal = ExitSignal::of(&child).with_job(job.as_handle());

    sup.send_text("exit-job-late", "exit\r").expect("type exit");
    wait_for_exit(&events, "exit-job-late", Duration::from_secs(20));
    assert_eq!(signal.occupancy(), Occupancy::InUse, "the job is empty, and the shell left a program running");
    assert!(wait_until(Duration::from_secs(20), || signal.occupancy() == Occupancy::Free));
    sup.close_session("exit-job-late").expect("close");
}

#[test]
fn a_job_that_cannot_be_asked_leaves_the_console_alone() {
    let _turn = my_turn();
    use std::os::windows::io::{AsHandle, BorrowedHandle};
    let sink = Arc::new(CaptureSink::default());
    let events = Arc::clone(&sink.events);
    let sup = PtySupervisor::with_event_sink(sink);
    start_cmd(&sup, "exit-job-broken");
    wait_for_prompt(&events, "exit-job-broken");
    let (child, console) = session_parts(&sup, "exit-job-broken");
    // A handle that is not a job: the shell's own process.
    let not_a_job = lock_child(&child).as_raw_handle().expect("the shell's process");
    let signal = ExitSignal::of(&child).with_job(unsafe { BorrowedHandle::borrow_raw(not_a_job) });
    // And a real job that this signal can use, for contrast.
    let job = new_job();
    put_in_job(&job, &child);
    let working = ExitSignal::of(&child).with_job(job.as_handle());

    sup.send_text("exit-job-broken", "exit\r").expect("type exit");
    wait_for_exit(&events, "exit-job-broken", Duration::from_secs(20));
    assert!(wait_until(Duration::from_secs(5), || working.occupancy() == Occupancy::Free));
    assert_eq!(signal.occupancy(), Occupancy::Unknown);
    assert!(signal.console_in_use());
    // The console is already closed by the session's own exit; a console of the test's own shows the refusal.
    let (drain_requested, reader_finished) = (AtomicBool::new(false), AtomicBool::new(false));
    let untouched = Mutex::new(Console::new(native_pty_system().openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 }).expect("openpty").master));
    assert!(!close_console_when_unused(&signal, &untouched, &drain_requested, &reader_finished, Duration::from_millis(100)));
    assert!(untouched.lock().unwrap().is_open());
    drop(console);
    sup.close_session("exit-job-broken").expect("close");
}
