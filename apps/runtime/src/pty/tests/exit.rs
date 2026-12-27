//! A program that ends by itself, in real `cmd` sessions: the exit is reported
//! from the real end of the output, nothing printed before it is lost, and a
//! console another program still uses is left open.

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

fn wait_for_prompt(events: &Events, id: &str) {
    assert!(wait_until(Duration::from_secs(20), || printed(events, id).contains('>')), "cmd never showed a prompt");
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
    let sink = Arc::new(CaptureSink::default());
    let events = Arc::clone(&sink.events);
    let sup = PtySupervisor::with_event_sink(sink);
    start_cmd(&sup, "exit-signal");
    wait_for_prompt(&events, "exit-signal");
    let child = Arc::clone(&sup.sessions.lock().unwrap().get("exit-signal").expect("session").child);
    let signal = ExitSignal::of(&child);

    assert!(!signal.console_in_use(), "an idle shell has no running child");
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
