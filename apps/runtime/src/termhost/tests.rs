use super::*;
use std::sync::Mutex;
use super::health::{health_body_with, is_pid_alive, locked_daemon_pid_in, parse_lock_pid};
#[cfg(windows)]
use super::health::{is_runtime_image, running_process_image};
use super::admission::{MAX_IN_FLIGHT_REQUESTS, InFlightGuard};
use super::http::{Route, ROUTE_MAX_BODY_BYTES};
use super::replay::{truncation_notice_frame, session_backlog_frame, join_neighbours, live_frames, live_step, resync_after_lag, LiveStep, LIVE_QUIET, STREAM_RESET};

static ENV_LOCK: Mutex<()> = Mutex::new(());

#[test]
fn self_log_decision_attaches_unless_stderr_is_redirected() {
    assert!(!should_attach_self_log(StderrHandleState::Redirected));
    assert!(should_attach_self_log(StderrHandleState::Console));
    assert!(should_attach_self_log(StderrHandleState::Missing));
    assert!(should_attach_self_log(StderrHandleState::Unknown));
}

#[test]
fn boot_banner_contains_pid_and_self_logged_flag() {
    let banner = format_boot_banner(4242, true, "test-version");

    assert!(banner.contains("pid=4242"));
    assert!(banner.contains("self_logged=true"));
    assert!(banner.contains("version=test-version"));
}

#[test]
fn token_data_dir_resolves_under_appdata() {
    let _guard = ENV_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let previous = std::env::var_os("APPDATA");
    let base = std::env::temp_dir().join("meridian-board-data-dir-test");
    std::env::set_var("APPDATA", &base);

    assert_eq!(token_data_dir(), base.join("com.smelterlabs.meridian"));

    if let Some(previous) = previous {
        std::env::set_var("APPDATA", previous);
    } else {
        std::env::remove_var("APPDATA");
    }
}

#[test]
fn health_body_identifies_meridian_termhost_and_version() {
    let body = health_body("test-version", "127.0.0.1:8850");
    assert_eq!(body["service"], "meridian-runtime");
    assert_eq!(body["version"], "test-version");
    assert_eq!(body["ws_addr"], "127.0.0.1:8850");
}

#[test]
fn single_instance_refuses_when_existing_health_is_termhost() {
    let decision =
        single_instance_decision(Some(r#"{"service":"meridian-runtime","version":"0.1.0"}"#));
    assert_eq!(decision, SingleInstanceDecision::RefuseHealthyExisting);
}

#[test]
fn single_instance_starts_when_nothing_or_something_else_answers() {
    assert_eq!(single_instance_decision(None), SingleInstanceDecision::Start);
    assert_eq!(single_instance_decision(Some("not json")), SingleInstanceDecision::Start);
    assert_eq!(
        single_instance_decision(Some(r#"{"service":"something-else"}"#)),
        SingleInstanceDecision::Start
    );
}

#[test]
fn parse_lock_pid_accepts_trimmed_positive_pid() {
    assert_eq!(parse_lock_pid(" 1234\r\n"), Some(1234));
    assert_eq!(parse_lock_pid("0"), None);
    assert_eq!(parse_lock_pid("not-a-pid"), None);
}

/// A lock file in a folder of its own, read the way a starting Runtime reads it.
fn locked_pid_for(name: &str, lock: Option<&str>) -> Option<u32> {
    let dir = std::env::temp_dir().join(format!("meridian-lock-test-{}-{name}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("lock test folder");
    if let Some(lock) = lock {
        std::fs::write(dir.join(LOCK_FILE), lock).expect("lock file written");
    }
    let pid = locked_daemon_pid_in(&dir);
    let _ = std::fs::remove_dir_all(&dir);
    pid
}

/// A process that has exited. The handle is still held, which keeps the ID from being reused.
fn exited_child() -> std::process::Child {
    #[cfg(windows)]
    let mut command = {
        let mut command = std::process::Command::new("cmd");
        command.args(["/C", "exit"]);
        command
    };
    #[cfg(not(windows))]
    let mut command = std::process::Command::new("true");
    let mut child = command.spawn().expect("child starts");
    child.wait().expect("child exits");
    child
}

#[test]
fn missing_or_corrupt_lock_file_names_no_runtime() {
    assert_eq!(locked_pid_for("missing", None), None);
    assert_eq!(locked_pid_for("empty", Some("")), None);
    assert_eq!(locked_pid_for("corrupt", Some("not-a-pid\0")), None);
    assert_eq!(locked_pid_for("zero", Some("0")), None);
}

#[test]
fn lock_file_naming_an_exited_process_names_no_runtime() {
    let mut child = exited_child();
    assert!(!is_pid_alive(child.id()));
    assert_eq!(locked_pid_for("exited", Some(&child.id().to_string())), None);
    let _ = child.wait();
}

#[cfg(windows)]
#[test]
fn running_process_is_found_with_its_program_file() {
    let image = running_process_image(std::process::id()).expect("this process is running");
    let own = std::env::current_exe().expect("own program file");
    assert_eq!(
        Path::new(&image).file_name().map(|name| name.to_ascii_lowercase()),
        own.file_name().map(|name| name.to_ascii_lowercase())
    );
}

#[cfg(windows)]
#[test]
fn exited_process_is_not_running_even_while_its_handle_is_held() {
    let mut child = exited_child();
    assert_eq!(running_process_image(child.id()), None);
    let _ = child.wait();
}

/// A recycled process ID: the lock names a live process, but it is another program.
#[cfg(windows)]
#[test]
fn lock_file_naming_a_live_process_that_is_another_program_names_no_runtime() {
    let own = std::process::id();
    assert!(running_process_image(own).is_some());
    assert!(!is_pid_alive(own));
    assert_eq!(locked_pid_for("recycled", Some(&own.to_string())), None);
}

#[cfg(windows)]
#[test]
fn only_the_runtime_program_file_counts_as_a_runtime() {
    assert!(is_runtime_image(r"C:\Program Files\Meridian\meridian-runtime.exe"));
    assert!(is_runtime_image(r"D:\apps\MERIDIAN-RUNTIME.EXE"));
    assert!(!is_runtime_image(r"C:\Windows\System32\notepad.exe"));
    assert!(!is_runtime_image(r"C:\tools\not-meridian-runtime.exe"));
    assert!(!is_runtime_image(r"C:\tools\meridian-runtime.exe.bak"));
    assert!(!is_runtime_image(""));
}

#[test]
fn term_frame_event_round_trips() {
    let frame = TermFrame::event("kanban:route", r#"{"a":1}"#);
    let raw = serde_json::to_string(&frame).expect("event frame serializes");
    let parsed: TermFrame = serde_json::from_str(&raw).expect("event frame deserializes");

    assert_eq!(parsed, frame);
    assert_eq!(parsed.kind, "event");
    assert_eq!(parsed.event.as_deref(), Some("kanban:route"));
    assert_eq!(parsed.payload.as_deref(), Some(r#"{"a":1}"#));
}

#[test]
fn data_and_exit_frames_omit_event_keys() {
    let data = serde_json::to_string(&TermFrame::data("t1", "abc")).unwrap();
    let exit = serde_json::to_string(&TermFrame::exit("t1")).unwrap();

    assert!(!data.contains("\"event\""));
    assert!(!data.contains("\"payload\""));
    assert!(!exit.contains("\"event\""));
    assert!(!exit.contains("\"payload\""));
}

#[test]
fn broadcast_event_reaches_subscriber() {
    let sink = WebSocketSink::new(DrainStateMachine::default());
    let mut rx = sink.subscribe();

    sink.broadcast_event("kanban:run", r#"{"cardId":"c1"}"#.to_string());

    let frame = rx.try_recv().expect("event frame should broadcast");
    assert_eq!(frame.kind, "event");
    assert_eq!(frame.event.as_deref(), Some("kanban:run"));
    assert_eq!(frame.payload.as_deref(), Some(r#"{"cardId":"c1"}"#));
}

#[test]
fn drain_state_detaches_without_waiting_and_replays_on_attach() {
    use base64::Engine;
    let drain = DrainStateMachine::default();
    let ws_sink = Arc::new(WebSocketSink::new(drain.clone()));
    let sup = PtySupervisor::with_event_sink(ws_sink);

    let first = drain.record_output("tile-1", "one");
    assert!(first.wait_for_ack);
    assert_eq!(first.frames, vec![TermFrame::data("tile-1", "one")]);

    sup.insert_test_session("tile-1", b"one");

    drain.detach_all();
    let second = drain.record_output("tile-1", "two");
    assert!(!second.wait_for_ack);
    assert!(second.frames.is_empty());

    sup.append_to_buffer_for_test("tile-1", b"two");

    let replay = drain.attach(&sup);
    let expected_b64 = base64::engine::general_purpose::STANDARD.encode(b"onetwo");
    assert_eq!(replay, vec![TermFrame::data_at("tile-1", expected_b64, 6).into_replay()]);

    let third = drain.record_output("tile-1", "three");
    assert!(third.wait_for_ack);
    assert_eq!(third.frames, vec![TermFrame::data("tile-1", "three")]);
}

#[test]
fn daemon_drain_can_start_detached_before_any_viewer_exists() {
    use base64::Engine;
    let drain = DrainStateMachine::detached();
    let ws_sink = Arc::new(WebSocketSink::new(drain.clone()));
    let sup = PtySupervisor::with_event_sink(ws_sink);

    let first = drain.record_output("tile-1", "headless");

    assert!(!first.wait_for_ack);
    assert!(first.frames.is_empty());

    sup.insert_test_session("tile-1", b"headless");
    let expected_b64 = base64::engine::general_purpose::STANDARD.encode(b"headless");
    assert_eq!(
        drain.attach(&sup),
        vec![TermFrame::data_at("tile-1", expected_b64, 8).into_replay()]
    );
}

#[test]
fn multi_consumer_drain_keeps_survivor_attached_on_single_disconnect() {
    let drain = DrainStateMachine::detached();
    let ws_sink = Arc::new(WebSocketSink::new(drain.clone()));
    let sup = PtySupervisor::with_event_sink(ws_sink);

    assert_eq!(drain.active_consumers(), 0);
    assert!(!drain.is_attached());

    // First consumer connects (e.g. desktop cockpit)
    let _ = drain.attach(&sup);
    assert_eq!(drain.active_consumers(), 1);
    assert!(drain.is_attached());

    // Second consumer connects (e.g. browser front door)
    let _ = drain.attach(&sup);
    assert_eq!(drain.active_consumers(), 2);
    assert!(drain.is_attached());

    // Second consumer disconnects (browser tab closed/refreshed)
    drain.detach();
    assert_eq!(drain.active_consumers(), 1);
    assert!(
        drain.is_attached(),
        "surviving consumer must remain attached"
    );

    let decision = drain.record_output("tile-1", "data");
    assert!(decision.wait_for_ack);
    assert_eq!(decision.frames.len(), 1);

    // Last consumer disconnects
    drain.detach();
    assert_eq!(drain.active_consumers(), 0);
    assert!(
        !drain.is_attached(),
        "last consumer disconnect restores tail-file mode"
    );

    let decision_after = drain.record_output("tile-1", "data2");
    assert!(!decision_after.wait_for_ack);
    assert!(decision_after.frames.is_empty());
}

#[test]
fn in_flight_guard_caps_at_max() {
    let mut guards = Vec::new();
    for _ in 0..MAX_IN_FLIGHT_REQUESTS {
        let guard = InFlightGuard::try_acquire();
        assert!(guard.is_some(), "should acquire under cap");
        guards.push(guard);
    }

    // At max cap, next acquire must return None
    assert!(InFlightGuard::try_acquire().is_none());

    // Drop one guard
    guards.pop();

    // Now acquire should succeed again
    let one_more = InFlightGuard::try_acquire();
    assert!(one_more.is_some());
}

// --- ClientSubscription / parse_client_ws_text (per-connection WS filter) ---

#[test]
fn client_sub_legacy_until_first_sub() {
    let sub = ClientSubscription::new();
    assert!(sub.is_legacy());
    assert!(sub.should_forward(&TermFrame::data("a", "x")));
    assert!(sub.should_forward(&TermFrame::exit("a")));
    assert!(sub.should_forward(&TermFrame::event("e", "{}")));
}

#[test]
fn client_sub_filters_data_after_sub() {
    let mut sub = ClientSubscription::new();
    let need = sub.apply_sub(["a".into(), "b".into()]);
    assert!(!sub.is_legacy());
    assert_eq!(need, vec!["a".to_string(), "b".to_string()]);
    assert!(sub.should_forward(&TermFrame::data("a", "x")));
    assert!(sub.should_forward(&TermFrame::data("b", "x")));
    assert!(!sub.should_forward(&TermFrame::data("c", "x")));
}

#[test]
fn client_sub_non_data_frames_always_pass_after_sub() {
    let mut sub = ClientSubscription::new();
    let _ = sub.apply_sub(["a".into()]);
    assert!(sub.should_forward(&TermFrame::exit("c")));
    assert!(sub.should_forward(&TermFrame::event("kanban:run", r#"{"x":1}"#)));
}

#[test]
fn client_sub_empty_set_filters_all_data() {
    let mut sub = ClientSubscription::new();
    let need = sub.apply_sub(Vec::<String>::new());
    assert!(need.is_empty());
    assert!(!sub.is_legacy());
    assert!(!sub.should_forward(&TermFrame::data("a", "x")));
    assert!(sub.should_forward(&TermFrame::exit("a")));
}

#[test]
fn snapshot_boundary_trims_output_queued_during_snapshot() {
    use base64::Engine;
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"AB");
    let snapshot = session_backlog_frame(&sup, "tile").unwrap();
    assert_eq!(snapshot.end, Some(2));
    let mut sub = ClientSubscription::new();
    sub.apply_sub(["tile".to_string()]);
    sub.mark_replayed(&snapshot);
    let queued = TermFrame::data_at("tile", base64::engine::general_purpose::STANDARD.encode(b"BC"), 3);
    let rest = sub.ordered_frame(&queued).unwrap();
    assert_eq!(base64::engine::general_purpose::STANDARD.decode(rest.b64).unwrap(), b"C");
    assert!(sub.ordered_frame(&queued).is_none());
}

#[test]
fn skipped_byte_range_does_not_advance_the_replay_cursor() {
    use base64::Engine;
    let encode = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
    let decode = |b64: &str| base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
    let mut sub = ClientSubscription::new();
    sub.apply_sub(["tile".to_string()]);
    // Replay has delivered absolute byte 0 only. The next frame is absolute byte 3.
    sub.mark_replayed(&TermFrame::data_at("tile", encode(b"A"), 1));
    let gapped = TermFrame::data_at("tile", encode(&[67]), 4);
    let delivered = sub.ordered_frame(&gapped);
    let delivered_bytes = delivered
        .as_ref()
        .map(|frame| decode(&frame.b64))
        .unwrap_or_default();
    assert_ne!(
        delivered_bytes, b"C",
        "a frame that starts after the cursor must not be applied as the next bytes"
    );
    // The skipped byte is still the next contiguous byte. If the cursor jumped to 4,
    // this frame is treated as already consumed.
    let missing = sub.ordered_frame(&TermFrame::data_at("tile", encode(b"X"), 2));
    let missing_bytes = missing
        .as_ref()
        .map(|frame| decode(&frame.b64))
        .unwrap_or_default();
    assert_eq!(
        missing_bytes, b"X",
        "replay cursor advanced across bytes that were never delivered"
    );
}

#[test]
fn gap_recovery_fills_skipped_bytes_from_the_retained_snapshot() {
    use base64::Engine;
    let encode = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
    let decode = |b64: &str| base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"AXYC");
    let mut sub = ClientSubscription::new();
    sub.apply_sub(["tile".to_string()]);
    sub.mark_replayed(&TermFrame::data_at("tile", encode(b"A"), 1));
    let gapped = TermFrame::data_at("tile", encode(&[67]), 4);
    assert!(matches!(
        sub.order_frame(&gapped),
        FrameOrder::Gap { seen: 1, start: 3, .. }
    ));
    assert_eq!(sub.replay_cursor("tile"), 1);
    let frames = recover_skipped_output(&sup, &mut sub, "tile");
    assert_eq!(frames.len(), 1);
    assert_eq!(decode(&frames[0].b64), b"XYC");
    assert_eq!(frames[0].end, Some(4));
    assert_eq!(sub.replay_cursor("tile"), 4);
    assert!(sub.ordered_frame(&gapped).is_none());
}

#[test]
fn lag_resnapshot_does_not_silently_skip_and_ignores_other_sessions() {
    use base64::Engine;
    let encode = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
    let decode = |b64: &str| base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"AXYC");
    sup.insert_test_session("other", b"SECRET");
    let mut sub = ClientSubscription::new();
    sub.apply_sub(["tile".to_string()]);
    sub.mark_drained(["tile".to_string()]);
    sub.mark_replayed(&TermFrame::data_at("tile", encode(b"A"), 1));
    let frames = resync_after_lag(&sup, &mut sub);
    assert!(frames.iter().all(|frame| frame.id != "other"));
    assert_eq!(frames.len(), 1);
    assert_eq!(decode(&frames[0].b64), b"XYC");
    assert_eq!(sub.replay_cursor("tile"), 4);
    assert_eq!(sub.replay_cursor("other"), 0);
}

/// Baseline UI transport (1a5b074): unknown kinds are ignored; a data frame
/// with no `end` is written and leaves the cursor; a data frame with `end`
/// is appended from `max(0, seen - start)` and the cursor becomes `end`.
fn baseline_client_write(seen: &mut u64, frame: &TermFrame) -> Option<Vec<u8>> {
    use base64::Engine;
    if frame.kind != "data" {
        return None;
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&frame.b64)
        .unwrap_or_default();
    let Some(end) = frame.end else {
        return Some(bytes);
    };
    if end <= *seen {
        return None;
    }
    let start = end.saturating_sub(bytes.len() as u64);
    let offset = if start > *seen {
        0
    } else {
        (*seen - start) as usize
    };
    *seen = end;
    Some(bytes.get(offset..).unwrap_or_default().to_vec())
}

#[test]
fn rolled_off_history_is_an_explicit_resync_not_a_contiguous_append() {
    use base64::Engine;
    let encode = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
    let decode = |b64: &str| base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"WXYZ");
    sup.set_output_end_for_test("tile", 100);
    let mut sub = ClientSubscription::new();
    sub.apply_sub(["tile".to_string()]);
    sub.mark_replayed(&TermFrame::data_at("tile", encode(b"A"), 1));
    let frames = recover_skipped_output(&sup, &mut sub, "tile");
    assert_eq!(frames[0].kind, "resync");
    assert_eq!(frames[0].end, Some(100));
    assert!(frames[1].end.is_none(), "RIS must not move an old client's cursor");
    assert_eq!(decode(&frames[1].b64), b"\x1bc");
    assert_eq!(frames[2].replay, Some(true));
    assert_eq!(decode(&frames[2].b64), b"WXYZ");
    assert_eq!(frames[2].end, Some(100));
    assert_eq!(sub.replay_cursor("tile"), 100);
    // Baseline client: ignore unknown kinds, write a data frame with no end
    // without moving the cursor, and append a later frame even when its
    // start is past the cursor.
    let mut seen = 1u64;
    let mut written = Vec::new();
    for frame in &frames {
        if let Some(chunk) = baseline_client_write(&mut seen, frame) {
            written.extend(chunk);
        }
    }
    assert!(
        written.starts_with(b"\x1bc"),
        "an old client must reset before the retained tail, wrote {written:?}"
    );
    assert!(written.ends_with(b"WXYZ"));
    assert_eq!(seen, 100);
}

#[test]
fn parse_resync_requests_one_session() {
    assert_eq!(
        parse_client_ws_text(r#"{"kind":"resync","id":"tile"}"#),
        ParsedClientMessage::Resync { id: "tile".into() }
    );
    assert_eq!(
        parse_client_ws_text(r#"{"kind":"resync"}"#),
        ParsedClientMessage::Ignore
    );
}

#[test]
fn late_scoped_subscriber_receives_exit_after_retained_history() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"finished");
    sup.seal_stream_for_test("tile");
    let frames = scoped_replay_frames(&sup, "tile");
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[0].kind, "data");
    assert_eq!(frames[1], TermFrame::exit("tile"));
}

#[test]
fn child_exit_while_the_stream_is_draining_is_not_an_ordinary_exit() {
    use base64::Engine;
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"PARTIAL");
    sup.mark_child_exited_for_test("tile");
    let alive = sup
        .tile_infos()
        .into_iter()
        .find(|tile| tile.id == "tile")
        .map(|tile| tile.alive);
    assert_eq!(alive, Some(false));
    assert_eq!(sup.stream_sealed("tile"), Some(false));

    let replay = scoped_replay_frames(&sup, "tile");
    assert!(replay.iter().all(|frame| frame.kind != "exit"));
    assert!(replay.iter().any(|frame| frame.kind == "data"));

    let mut sub = ClientSubscription::new();
    sub.apply_sub(["tile".to_string()]);
    let recovered = recover_skipped_output(&sup, &mut sub, "tile");
    assert!(recovered.iter().all(|frame| frame.kind != "exit"));
    assert!(recovered.iter().any(|frame| frame.kind == "data"));

    let drain = DrainStateMachine::detached();
    let attached = drain.attach(&sup);
    assert!(attached.iter().all(|frame| frame.kind != "exit"));
    assert!(attached.iter().any(|frame| frame.kind == "data"));

    sup.seal_stream_for_test("tile");
    let sealed = scoped_replay_frames(&sup, "tile");
    assert_eq!(sealed.iter().filter(|frame| frame.kind == "exit").count(), 1);
    assert_eq!(sealed.first().map(|frame| frame.kind.as_str()), Some("data"));
    assert_eq!(sealed.last().map(|frame| frame.kind.as_str()), Some("exit"));
    let decode = |b64: &str| base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
    assert_eq!(decode(&sealed[0].b64), b"PARTIAL");

    let mut finished = ClientSubscription::new();
    finished.apply_sub(["tile".to_string()]);
    let recovered_after = recover_skipped_output(&sup, &mut finished, "tile");
    assert_eq!(
        recovered_after.iter().filter(|frame| frame.kind == "exit").count(),
        1
    );
    let attached_after = drain.attach(&sup);
    assert_eq!(
        attached_after.iter().filter(|frame| frame.kind == "exit").count(),
        1
    );
}

#[test]
fn drain_truncation_is_replayed_to_a_late_viewer() {
    use base64::Engine;
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"HEAD");
    // Nobody attached when the drain bound sealed the generation, so the
    // live notice was dropped by record_output. Replay must repeat it.
    sup.seal_truncated_for_test("tile");

    let decode = |b64: &str| base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
    let expect_truncated = |frames: &[TermFrame], label: &str| {
        assert_eq!(frames.len(), 3, "{label}: {frames:?}");
        assert_eq!(frames[0].kind, "data");
        assert_eq!(decode(&frames[0].b64), b"HEAD");
        assert_eq!(frames[0].end, Some(4));
        assert_eq!(frames[1].kind, "data");
        assert_eq!(decode(&frames[1].b64), crate::pty::TRUNCATED_STREAM);
        assert_eq!(frames[1].end, None, "{label}: notice must not move the cursor");
        assert_eq!(frames[2], TermFrame::exit("tile"));
    };
    expect_truncated(&scoped_replay_frames(&sup, "tile"), "scoped replay");
    expect_truncated(&DrainStateMachine::detached().attach(&sup), "legacy attach");

    // An ordinary seal (EOF or close) carries no notice.
    let clean = PtySupervisor::default();
    clean.insert_test_session("tile", b"DONE");
    clean.seal_stream_for_test("tile");
    let frames = scoped_replay_frames(&clean, "tile");
    assert_eq!(frames.len(), 2);
    assert_eq!(frames[1], TermFrame::exit("tile"));
}

#[test]
fn publish_and_attach_do_not_wait_behind_each_other() {
    // The deadlock was drain → sessions (attach) vs sessions → gate →
    // drain (close vs reader publish). Prove both halves of the cycle are
    // broken: publish never needs the sessions mutex, and attach never
    // holds the drain mutex while it asks the supervisor.
    let drain = DrainStateMachine::detached();
    let ws_sink = Arc::new(WebSocketSink::new(drain.clone()));
    let sup = PtySupervisor::with_event_sink(ws_sink.clone());
    sup.insert_test_session("tile", b"one");

    // Half one: publish while the sessions mutex is held elsewhere.
    let sink_for_publish: Arc<dyn EventSink> = ws_sink.clone();
    sup.while_sessions_locked_for_test(|| {
        let done = std::thread::scope(|scope| {
            let handle = scope.spawn(|| {
                sink_for_publish.emit_data_at("tile", "dHdv", 6);
                true
            });
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            while !handle.is_finished() && std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(5));
            }
            handle.is_finished()
        });
        assert!(done, "publish must not wait on the sessions mutex");
    });

    // Half two, deterministic contention. The sessions mutex is taken
    // FIRST (as close_session holds it), then attach starts and must block
    // inside its supervisor query. The handshake observes the consumer
    // count through try_lock: a regression that held the drain mutex
    // across the query would make try_lock fail for the whole window and
    // the handshake assert, never hang. The publish is then given a
    // bounded wait on its own thread; a blocked publish fails the test
    // instead of deadlocking it. Both threads are joined after the lock is
    // released, which is when a blocked attach can finish.
    let sup_for_attach = sup.clone();
    let drain_for_attach = drain.clone();
    let publish_sink: Arc<dyn EventSink> = ws_sink.clone();
    let inner = Arc::clone(&drain.inner);
    let mut attach_handle = None;
    let mut publish_handle = None;
    sup.while_sessions_locked_for_test(|| {
        let handle = std::thread::spawn(move || drain_for_attach.attach(&sup_for_attach));
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        loop {
            let counted = match inner.try_lock() {
                Ok(guard) => guard.active_consumers() == 1,
                Err(std::sync::TryLockError::WouldBlock) => false,
                Err(std::sync::TryLockError::Poisoned(p)) => p.into_inner().active_consumers() == 1,
            };
            if counted {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "attach never released the drain mutex while blocked on the sessions mutex"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(!handle.is_finished(), "attach must be blocked on the sessions mutex here");
        let publish = std::thread::spawn(move || publish_sink.emit_data_at("tile", "dHdv", 6));
        let deadline = std::time::Instant::now() + Duration::from_millis(500);
        while !publish.is_finished() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(
            publish.is_finished(),
            "publish waited behind a blocked attach: the drain mutex was held across the query"
        );
        attach_handle = Some(handle);
        publish_handle = Some(publish);
    });
    publish_handle.take().unwrap().join().unwrap();
    let frames = attach_handle.take().unwrap().join().unwrap();
    assert_eq!(frames.len(), 1);
    assert_eq!(drain.active_consumers(), 1);
}

#[test]
fn replay_that_carried_the_notice_makes_the_queued_live_copy_a_duplicate() {
    // Attach counts the consumer before it snapshots, so a live notice can
    // be queued on the broadcast channel while the replay already carries
    // it. Every direct replay send goes through remember_sent_exit, which
    // records the notice; the later order_frame drops the live copy.
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"HEAD");
    sup.seal_truncated_for_test("tile");

    for (label, frames) in [
        ("scoped", scoped_replay_frames(&sup, "tile")),
        ("legacy attach", DrainStateMachine::detached().attach(&sup)),
    ] {
        let mut sub = ClientSubscription::new();
        if label == "scoped" {
            sub.apply_sub(["tile".to_string()]);
        }
        let mut sent = Vec::new();
        for frame in frames {
            if frame.kind == "data" {
                sub.mark_replayed(&frame);
            }
            if remember_sent_exit(&mut sub, &frame) {
                sent.push(frame);
            }
        }
        assert_eq!(sent.len(), 3, "{label}: {sent:?}");
        assert!(ClientSubscription::is_truncation_notice(&sent[1]), "{label}");
        // The queued live notice and live exit are now duplicates.
        assert!(sub.ordered_frame(&truncation_notice_frame("tile")).is_none(), "{label}");
        assert!(sub.ordered_frame(&TermFrame::exit("tile")).is_none(), "{label}");
        // A second replay of the same frames sends neither finality frame.
        let again: Vec<_> = [truncation_notice_frame("tile"), TermFrame::exit("tile")]
            .into_iter()
            .filter(|frame| remember_sent_exit(&mut sub, frame))
            .collect();
        assert!(again.is_empty(), "{label}: {again:?}");
    }
}

#[test]
fn live_truncation_notice_then_resync_prints_the_notice_once() {
    use base64::Engine;
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"HEAD");
    let mut sub = ClientSubscription::new();
    sub.apply_sub(["tile".to_string()]);
    sub.mark_replayed(&TermFrame::data_at("tile", "SEVBRA==", 4));
    sup.seal_truncated_for_test("tile");

    // The live notice reaches this connection first.
    let live_notice = truncation_notice_frame("tile");
    assert!(sub.ordered_frame(&live_notice).is_some(), "first live notice is forwarded");

    // A resync arrives before the queued live exit is consumed: recovery
    // must add the exit but not a second notice.
    let recovered = recover_skipped_output(&sup, &mut sub, "tile");
    assert_eq!(recovered, vec![TermFrame::exit("tile")], "{recovered:?}");

    // The queued live exit and any late duplicate notice are then dropped.
    assert!(sub.ordered_frame(&TermFrame::exit("tile")).is_none());
    assert!(sub.ordered_frame(&live_notice).is_none());

    // Reverse order: recovery carried the notice, then the live notice
    // arrives late and is dropped, while an ordinary cursorless data frame
    // (a RIS reset, for example) still passes.
    let late = PtySupervisor::default();
    late.insert_test_session("tile", b"HEAD");
    let mut late_sub = ClientSubscription::new();
    late_sub.apply_sub(["tile".to_string()]);
    late_sub.mark_replayed(&TermFrame::data_at("tile", "SEVBRA==", 4));
    late.seal_truncated_for_test("tile");
    let first = recover_skipped_output(&late, &mut late_sub, "tile");
    let decode = |b64: &str| base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
    assert_eq!(first.len(), 2);
    assert_eq!(decode(&first[0].b64), crate::pty::TRUNCATED_STREAM);
    assert!(late_sub.ordered_frame(&truncation_notice_frame("tile")).is_none());
    let reset = TermFrame::data(
        "tile",
        base64::engine::general_purpose::STANDARD.encode(STREAM_RESET),
    );
    assert!(late_sub.ordered_frame(&reset).is_some());
}

#[test]
fn resync_after_a_missed_truncation_carries_the_notice_once() {
    use base64::Engine;
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"HEAD");
    let mut sub = ClientSubscription::new();
    sub.apply_sub(["tile".to_string()]);
    // The client already has every byte, then the drain bound seals the
    // generation while the live notice is lost (detached or lagging).
    sub.mark_replayed(&TermFrame::data_at("tile", "SEVBRA==", 4));
    sup.seal_truncated_for_test("tile");

    let first = recover_skipped_output(&sup, &mut sub, "tile");
    let decode = |b64: &str| base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
    assert_eq!(first.len(), 2, "{first:?}");
    assert_eq!(first[0].kind, "data");
    assert_eq!(decode(&first[0].b64), crate::pty::TRUNCATED_STREAM);
    assert_eq!(first[0].end, None);
    assert_eq!(first[1], TermFrame::exit("tile"));

    let again = recover_skipped_output(&sup, &mut sub, "tile");
    assert!(again.is_empty(), "a repeated resync must not reprint finality: {again:?}");

    // A clean seal never carries the notice, and an open stream has no exit.
    let clean = PtySupervisor::default();
    clean.insert_test_session("tile", b"DONE");
    let mut clean_sub = ClientSubscription::new();
    clean_sub.apply_sub(["tile".to_string()]);
    clean_sub.mark_replayed(&TermFrame::data_at("tile", "RE9ORQ==", 4));
    assert!(recover_skipped_output(&clean, &mut clean_sub, "tile").is_empty());
    clean.seal_stream_for_test("tile");
    assert_eq!(
        recover_skipped_output(&clean, &mut clean_sub, "tile"),
        vec![TermFrame::exit("tile")]
    );
}

#[test]
fn sub_before_spawn_has_no_exit_and_can_receive_live_output() {
    let sup = PtySupervisor::default();
    let boundary = scoped_replay_frames(&sup, "opening");
    assert_eq!(boundary, vec![TermFrame::data_at("opening", "", 0).into_replay()]);
    let mut sub = ClientSubscription::new();
    sub.apply_sub(["opening".to_string()]);
    assert!(sub.ordered_frame(&TermFrame::data_at("opening", "YQ==", 1)).is_some());
}

#[test]
fn explicit_unsub_rearms_same_socket_replay() {
    let mut sub = ClientSubscription::new();
    sub.apply_sub(["tile".to_string()]);
    sub.mark_drained(["tile".to_string()]);
    sub.mark_replayed(&TermFrame::data_at("tile", "YQ==", 1));
    assert_eq!(parse_client_ws_text(r#"{"kind":"unsub","id":"tile"}"#),
        ParsedClientMessage::Unsub { id: "tile".into() });
    sub.forget("tile");
    assert_eq!(sub.apply_sub(["tile".to_string()]), vec!["tile"]);
    assert!(sub.ordered_frame(&TermFrame::data_at("tile", "YQ==", 1)).is_some());
}

#[test]
fn first_explicit_sub_replays_after_unconsumed_legacy_history() {
    let mut sub = ClientSubscription::new();
    sub.mark_drained(["tile".to_string()]);
    sub.mark_replayed(&TermFrame::data_at("tile", "YQ==", 1));
    assert!(sub.apply_sub(Vec::<String>::new()).is_empty());
    assert_eq!(sub.apply_sub(["tile".to_string()]), vec!["tile"]);
    assert!(sub.ordered_frame(&TermFrame::data_at("tile", "YQ==", 1)).is_some());
}

#[test]
fn client_sub_backlog_once_per_connection_id() {
    let mut sub = ClientSubscription::new();
    let need1 = sub.apply_sub(["a".into(), "b".into()]);
    assert_eq!(need1, vec!["a".to_string(), "b".to_string()]);
    sub.mark_drained(need1);

    // Same set again — no re-drain.
    let need2 = sub.apply_sub(["a".into(), "b".into()]);
    assert!(need2.is_empty());

    // New id only.
    let need3 = sub.apply_sub(["a".into(), "b".into(), "c".into()]);
    assert_eq!(need3, vec!["c".to_string()]);
    sub.mark_drained(need3);

    let need4 = sub.apply_sub(["c".into()]);
    assert!(need4.is_empty());
}

#[test]
fn client_sub_replace_not_delta_shrinks_set() {
    let mut sub = ClientSubscription::new();
    let initial = sub.apply_sub(["a".into(), "b".into()]);
    sub.mark_drained(initial);
    // Drop b — the next mount must receive a new backlog.
    let need = sub.apply_sub(["a".into()]);
    assert!(need.is_empty());
    assert!(sub.should_forward(&TermFrame::data("a", "x")));
    assert!(!sub.should_forward(&TermFrame::data("b", "x")));
    // Re-add b — replay is rearmed.
    let need2 = sub.apply_sub(["a".into(), "b".into()]);
    assert_eq!(need2, vec!["b"]);
    assert!(sub.should_forward(&TermFrame::data("b", "x")));
}

#[test]
fn parse_client_ws_sub_and_ack_and_unknown() {
    assert_eq!(
        parse_client_ws_text(r#"{"kind":"sub","ids":["t1","t2"]}"#),
        ParsedClientMessage::Sub {
            ids: vec!["t1".into(), "t2".into()],
            flow_version: None,
        }
    );
    assert_eq!(
        parse_client_ws_text(r#"{"kind":"sub","ids":["t1"],"flowVersion":1}"#),
        ParsedClientMessage::Sub {
            ids: vec!["t1".into()],
            flow_version: Some(1),
        }
    );
    assert_eq!(
        parse_client_ws_text(r#"{"kind":"sub","ids":[]}"#),
        ParsedClientMessage::Sub {
            ids: vec![],
            flow_version: None,
        }
    );
    assert_eq!(
        parse_client_ws_text(r#"{"kind":"ack","id":"tile-1"}"#),
        ParsedClientMessage::Ack {
            id: "tile-1".into(),
            end: None,
            flow_version: None,
            generation: None,
            subscription: None,
        }
    );
    assert_eq!(
        parse_client_ws_text(
            r#"{"kind":"ack","id":"tile-1","end":42,"flowVersion":1,"generation":"gen-1","subscription":"sub-1"}"#
        ),
        ParsedClientMessage::Ack {
            id: "tile-1".into(),
            end: Some(42),
            flow_version: Some(1),
            generation: Some("gen-1".into()),
            subscription: Some("sub-1".into()),
        }
    );
    // Unknown kinds ignored (socket stays open).
    assert_eq!(
        parse_client_ws_text(r#"{"kind":"ping"}"#),
        ParsedClientMessage::Ignore
    );
    assert_eq!(
        parse_client_ws_text("not-json"),
        ParsedClientMessage::Ignore
    );
    assert_eq!(
        parse_client_ws_text(r#"{"kind":"ack"}"#),
        ParsedClientMessage::Ignore
    );
}

#[test]
fn health_body_reports_unstamped_builds_without_inventing_identity() {
    let body = health_body_with("0.1.0", "127.0.0.1:8850", &BuildStamp::default());
    assert_eq!(body["service"], "meridian-runtime");
    assert_eq!(body["version"], "0.1.0");
    assert_eq!(body["ws_addr"], "127.0.0.1:8850");
    assert_eq!(body["buildSha"], "unstamped");
    assert!(body["buildDate"].is_null());
    assert!(body["dirty"].is_null());
    assert!(body.get("release_id").is_some());
    assert!(body.get("source_sha").is_some());
}

#[test]
fn health_body_reports_the_build_stamp() {
    let stamp = BuildStamp {
        sha: Some("9d33e6c0123456789abcdef0123456789abcdef0"),
        date: Some("2026-10-03T18:00:00Z"),
        dirty: Some("false"),
    };
    let body = health_body_with("0.1.0", "127.0.0.1:8850", &stamp);
    assert_eq!(body["buildSha"], "9d33e6c0123456789abcdef0123456789abcdef0");
    assert_eq!(body["buildDate"], "2026-10-03T18:00:00Z");
    assert_eq!(body["dirty"], false);
    let dirty = BuildStamp { dirty: Some("true"), ..stamp };
    assert_eq!(health_body_with("0.1.0", "x", &dirty)["dirty"], true);
    // An unreadable dirty flag is unknown, not a guess.
    let garbled = BuildStamp { dirty: Some("maybe"), ..stamp };
    assert!(health_body_with("0.1.0", "x", &garbled)["dirty"].is_null());
    // An empty stamp variable is no stamp.
    let empty = BuildStamp { sha: Some(" "), date: Some(""), dirty: Some("") };
    let body = health_body_with("0.1.0", "x", &empty);
    assert_eq!(body["buildSha"], "unstamped");
    assert!(body["buildDate"].is_null() && body["dirty"].is_null());
}

// ── HTTP: bounded bodies, and clients that must not be able to stop the Runtime ──

/// The Runtime's own HTTP server on a port of its own, with the token `fixture`.
fn spawn_http(route: Box<Route>) -> u16 {
    let (port_tx, port_rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        tokio::runtime::Runtime::new().unwrap().block_on(async move {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            port_tx.send(port).unwrap();
            super::http::serve(listener, Arc::new(HttpService {
                port,
                token: "fixture".to_string(),
                health: Box::new(|| r#"{"ok":true}"#.to_string()),
                route,
                on_shutdown: Box::new(|| {}),
            }))
            .await;
        });
    });
    port_rx.recv().unwrap()
}

/// Answers `<path> <body length>`.
fn spawn_echo() -> u16 {
    spawn_http(Box::new(|_, url, body| Answer { status: 200, body: format!("{url} {}", body.len()), shutdown: false }))
}

/// Read one HTTP response (status, body); None when the connection closed first.
fn read_http_response(stream: &mut TcpStream) -> Option<(u16, String)> {
    let (head, body) = read_http_message(stream)?;
    Some((head.split(' ').nth(1)?.parse().ok()?, body))
}

fn read_http_message(stream: &mut TcpStream) -> Option<(String, String)> {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        match stream.read(&mut byte) {
            Ok(1) => head.push(byte[0]),
            _ => return None,
        }
    }
    let head = String::from_utf8_lossy(&head).to_string();
    let length = head
        .lines()
        .find_map(|l| {
            let (name, value) = l.split_once(':')?;
            name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse::<usize>().ok())?
        })
        .unwrap_or(0);
    let mut body = vec![0u8; length];
    stream.read_exact(&mut body).ok()?;
    Some((head, String::from_utf8_lossy(&body).to_string()))
}

fn connect(port: u16) -> TcpStream {
    // Windows picks the local port, and after many short connections it can pick one it is still closing.
    // Nothing reached the server then, so asking again tests the same thing.
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let stream = loop {
        match TcpStream::connect(("127.0.0.1", port)) {
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(50));
            }
            answer => break answer.unwrap(),
        }
    };
    stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    stream
}

const ALLOWED: &str = "Host: 127.0.0.1\r\nAuthorization: Bearer fixture\r\nX-Meridian-Client: cockpit\r\n";

fn ask(port: u16, request: &str) -> Option<(u16, String)> {
    let mut stream = connect(port);
    stream.write_all(request.as_bytes()).unwrap();
    read_http_response(&mut stream)
}

fn healthy(port: u16) -> bool {
    ask(port, "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n") == Some((200, r#"{"ok":true}"#.to_string()))
}

fn send_follow_up(stream: &mut TcpStream) -> Option<(u16, String)> {
    stream.write_all(format!("GET /after HTTP/1.1\r\n{ALLOWED}\r\n").as_bytes()).ok()?;
    read_http_response(stream)
}

fn post_with_length(stream: &mut TcpStream, len: usize) {
    stream.write_all(format!("POST /bounded HTTP/1.1\r\n{ALLOWED}Content-Length: {len}\r\n\r\n").as_bytes()).unwrap();
    stream.write_all(&vec![b'a'; len]).unwrap();
}

fn post_chunked(stream: &mut TcpStream, total: usize) {
    stream.write_all(format!("POST /chunked HTTP/1.1\r\n{ALLOWED}Transfer-Encoding: chunked\r\n\r\n").as_bytes()).unwrap();
    let mut sent = 0;
    while sent < total {
        let n = (total - sent).min(16 * 1024);
        stream.write_all(format!("{n:x}\r\n").as_bytes()).unwrap();
        stream.write_all(&vec![b'c'; n]).unwrap();
        stream.write_all(b"\r\n").unwrap();
        sent += n;
    }
    stream.write_all(b"0\r\n\r\n").unwrap();
}

#[test]
fn a_body_at_the_limit_is_read_whole_and_one_byte_more_is_413() {
    let port = spawn_echo();
    let mut stream = connect(port);
    post_with_length(&mut stream, ROUTE_MAX_BODY_BYTES);
    assert_eq!(read_http_response(&mut stream), Some((200, format!("/bounded {ROUTE_MAX_BODY_BYTES}"))));
    assert_eq!(send_follow_up(&mut stream), Some((200, "/after 0".to_string())));

    let mut stream = connect(port);
    post_with_length(&mut stream, ROUTE_MAX_BODY_BYTES + 1);
    let (status, body) = read_http_response(&mut stream).expect("a response");
    assert_eq!(status, 413, "{body}");
    let parsed: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert!(parsed["error"].as_str().unwrap().contains(&ROUTE_MAX_BODY_BYTES.to_string()));
    // All of the refused body was read past: one byte short or over and this would be misread.
    assert_eq!(send_follow_up(&mut stream), Some((200, "/after 0".to_string())));
}

#[test]
fn chunked_bodies_are_bounded_too() {
    let port = spawn_echo();
    let mut stream = connect(port);
    post_chunked(&mut stream, 40_000);
    assert_eq!(read_http_response(&mut stream), Some((200, "/chunked 40000".to_string())));
    assert_eq!(send_follow_up(&mut stream), Some((200, "/after 0".to_string())));

    let mut stream = connect(port);
    post_chunked(&mut stream, ROUTE_MAX_BODY_BYTES + 4096);
    let (status, body) = read_http_response(&mut stream).expect("a response");
    assert_eq!(status, 413, "{body}");
    assert_eq!(send_follow_up(&mut stream), Some((200, "/after 0".to_string())));
}

#[test]
fn a_request_is_admitted_by_its_method_host_client_header_and_token() {
    let port = spawn_echo();
    let error = |text: &str| json!({ "error": text }).to_string();
    for (request, want) in [
        ("GET /x HTTP/1.1\r\nHost: evil.example\r\nAuthorization: Bearer fixture\r\n\r\n", (403, error("forbidden host"))),
        ("POST /x HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer fixture\r\n\r\n", (403, error("missing X-Meridian-Client"))),
        ("POST /x HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Meridian-Client: cockpit\r\n\r\n", (401, String::new())),
        ("GET /x HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer wrong\r\n\r\n", (401, String::new())),
        ("GET /x?a=1&b=%2F HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer fixture\r\n\r\n", (200, "/x?a=1&b=%2F 0".to_string())),
        ("OPTIONS /x HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n", (204, String::new())),
    ] {
        assert_eq!(ask(port, request), Some(want), "{request}");
    }
    // The cockpit's own origin may read an answer, a refusal included. No other may.
    for (origin, allowed) in [("http://127.0.0.1:8740", true), ("https://evil.example", false)] {
        let mut stream = connect(port);
        write!(stream, "GET /x HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: {origin}\r\n\r\n").unwrap();
        let (head, _) = read_http_message(&mut stream).unwrap();
        assert_eq!(head.to_ascii_lowercase().contains(&format!("access-control-allow-origin: {origin}")), allowed, "{head}");
    }
}

#[test]
fn the_real_routes_answer_through_the_server() {
    let sink = Arc::new(WebSocketSink::new(DrainStateMachine::detached()));
    let service = http_service(0, "fixture".into(), "127.0.0.1:8850".into(), PtySupervisor::default(), sink);
    let port = spawn_http(service.route);
    assert_eq!(ask(port, &format!("GET /pty/list_sessions HTTP/1.1\r\n{ALLOWED}\r\n")).unwrap().0, 200);
    assert_eq!(ask(port, "GET /host/processes HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").unwrap().0, 401);
    #[cfg(windows)]
    assert_eq!(ask(port, &format!("GET /host/processes HTTP/1.1\r\n{ALLOWED}\r\n")).unwrap().0, 200);
    assert_eq!(ask(port, &format!("GET /nothing-here HTTP/1.1\r\n{ALLOWED}\r\n")).unwrap().0, 400);
    // Refused for its body before any program is started.
    let mut stream = connect(port);
    stream.write_all(format!("POST /opencode/models HTTP/1.1\r\n{ALLOWED}Content-Length: 1\r\n\r\n").as_bytes()).unwrap();
    stream.write_all(&[0xff]).unwrap();
    assert_eq!(read_http_response(&mut stream), Some((400, json!({ "error": "request body must be UTF-8" }).to_string())));
}

#[test]
fn a_huge_declared_length_neither_allocates_nor_ends_the_runtime() {
    let port = spawn_echo();
    for head in ["GET /pty/list_sessions HTTP/1.1\r\nHost: 127.0.0.1\r\n".to_string(), format!("POST /x HTTP/1.1\r\n{ALLOWED}"), "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n".into()] {
        for length in ["1000000000000000", "4611686018427387904", "99999999999999999999999999"] {
            let mut stream = connect(port);
            write!(stream, "{head}Content-Length: {length}\r\n\r\n").unwrap();
        }
    }
    assert!(healthy(port));
}

#[test]
fn clients_that_never_finish_do_not_hold_up_anybody_else() {
    let port = spawn_echo();
    let mut held = Vec::new();
    for _ in 0..(MAX_IN_FLIGHT_REQUESTS + 16) {
        for start in [
            "POST / HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 5000\r\n\r\n".to_string(),
            format!("POST /x HTTP/1.1\r\n{ALLOWED}Content-Length: 5000\r\n\r\nsome"),
            "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n1111111111".to_string(),
            "GET /unfinished".to_string(),
            "GET / HTTP/2.0\r\n\r\n".to_string(),
        ] {
            let mut stream = connect(port);
            stream.write_all(start.as_bytes()).unwrap();
            held.push(stream);
        }
    }
    let asked = std::time::Instant::now();
    assert!(healthy(port));
    assert_eq!(ask(port, &format!("GET /still HTTP/1.1\r\n{ALLOWED}\r\n")), Some((200, "/still 0".to_string())));
    assert!(asked.elapsed() < Duration::from_secs(5), "{:?}", asked.elapsed());
}

#[test]
fn endless_headers_are_refused() {
    let port = spawn_echo();
    let mut stream = connect(port);
    stream.write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Long: ").unwrap();
    // The server stops reading and closes; a write into that fails.
    let line = vec![b'a'; 64 * 1024];
    assert!((0..1024).any(|_| stream.write_all(&line).is_err()), "64 MiB of one header were taken");
    assert!(healthy(port));
}

#[test]
fn a_full_house_is_503_and_a_failing_route_is_500() {
    let (release, wait) = std::sync::mpsc::channel::<()>();
    let wait = Mutex::new(wait);
    let port = spawn_http(Box::new(move |_, url, _| {
        if url == "/wait" {
            let _ = wait.lock().map(|wait| wait.recv());
        }
        assert!(url != "/fail", "a route that fails");
        Answer { status: 200, body: url.to_string(), shutdown: false }
    }));
    assert_eq!(ask(port, &format!("GET /fail HTTP/1.1\r\n{ALLOWED}\r\n")).unwrap().0, 500);
    let mut waiting: Vec<_> = (0..MAX_IN_FLIGHT_REQUESTS).map(|_| {
        let mut stream = connect(port);
        stream.write_all(format!("GET /wait HTTP/1.1\r\n{ALLOWED}\r\n").as_bytes()).unwrap();
        stream
    }).collect();
    let started = std::time::Instant::now();
    while ask(port, &format!("GET /more HTTP/1.1\r\n{ALLOWED}\r\n")).unwrap().0 != 503 {
        assert!(started.elapsed() < Duration::from_secs(10), "the slots never filled");
    }
    // Liveness is answered all the same.
    assert!(healthy(port));
    drop(release);
    assert_eq!(read_http_response(&mut waiting[0]).unwrap().0, 200);
}

#[test]
fn a_shutdown_is_answered_before_the_runtime_ends() {
    let (ended_tx, ended_rx) = std::sync::mpsc::channel();
    let (port_tx, port_rx) = std::sync::mpsc::channel();
    let ended_tx = Mutex::new(ended_tx);
    std::thread::spawn(move || {
        tokio::runtime::Runtime::new().unwrap().block_on(async move {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            port_tx.send(listener.local_addr().unwrap().port()).unwrap();
            super::http::serve(listener, Arc::new(HttpService {
                port: 0,
                token: "fixture".to_string(),
                health: Box::new(String::new),
                route: Box::new(|_, _, _| Answer { status: 200, body: "bye".to_string(), shutdown: true }),
                on_shutdown: Box::new(move || ended_tx.lock().unwrap().send(()).unwrap()),
            }))
            .await;
        });
    });
    let mut stream = connect(port_rx.recv().unwrap());
    stream.write_all(format!("POST /daemon/shutdown HTTP/1.1\r\n{ALLOWED}\r\n").as_bytes()).unwrap();
    assert_eq!(read_http_response(&mut stream), Some((200, "bye".to_string())));
    ended_rx.recv_timeout(Duration::from_secs(5)).expect("the Runtime was told to end");
}

#[test]
fn regression_unsubscribed_session_b_never_waits_when_only_a_is_subscribed() {
    let drain = DrainStateMachine::detached();
    let sink = Arc::new(WebSocketSink::new(drain));

    // No connections: detached, neither waits
    assert!(!sink.should_wait_for_ack("A"));
    assert!(!sink.should_wait_for_ack("B"));

    // Connection 1 connects and subscribes only to A
    let c1 = sink.register_connection();
    assert!(!sink.should_wait_for_ack("A")); // during grace, not yet scoped
    assert!(!sink.should_wait_for_ack("B"));

    sink.set_connection_scoped(c1, &[String::from("A")], Some(1));
    assert!(sink.should_wait_for_ack("A"));
    assert!(!sink.should_wait_for_ack("B"), "B must never wait for an A-only subscriber");

    // Event-only / empty set connection connects
    let c2 = sink.register_connection();
    sink.set_connection_scoped(c2, &[], Some(1));
    assert!(sink.should_wait_for_ack("A")); // still true because c1 is subscribed
    assert!(!sink.should_wait_for_ack("B"), "empty scoped connection must not cause B to wait");

    // Unsubscribing c1 from A drops A's wait
    sink.remove_connection_sub(c1, "A");
    assert!(!sink.should_wait_for_ack("A"));
    assert!(!sink.should_wait_for_ack("B"));

    sink.unregister_connection(c1);
    sink.unregister_connection(c2);
}

#[test]
fn regression_ack_validation_rejects_duplicate_backward_future_wrong_gen_and_stale_epoch() {
    let mut sub = ClientSubscription::new_with_conn_id(42);
    sub.set_flow_version(Some(1));
    let need = sub.apply_sub(vec![String::from("A")]);
    assert_eq!(need, vec![String::from("A")]);

    let epoch = sub.session_subscription_epoch("A").expect("epoch").to_string();

    // Deliver initial frame up to cursor 100 with gen-1
    let b64_100 = base64::engine::general_purpose::STANDARD.encode([b'A'; 100]);
    let frame = TermFrame::data_at("A", b64_100, 100);
    let mut frame_with_gen = frame;
    frame_with_gen.generation = Some(String::from("gen-1"));
    let ordered = sub.ordered_frame(&frame_with_gen).expect("ordered frame");
    assert_eq!(ordered.flow_version, Some(1));
    assert_eq!(ordered.subscription.as_deref(), Some(epoch.as_str()));
    assert_eq!(ordered.generation.as_deref(), Some("gen-1"));

    // 1. Valid advance to 50
    assert!(sub.validate_and_advance_ack("A", Some(50), Some(1), Some("gen-1"), Some(&epoch)));
    assert_eq!(sub.last_acknowledged("A"), 50);

    // 2. Duplicate ACK at 50 rejected
    assert!(!sub.validate_and_advance_ack("A", Some(50), Some(1), Some("gen-1"), Some(&epoch)));

    // 3. Backward ACK at 40 rejected
    assert!(!sub.validate_and_advance_ack("A", Some(40), Some(1), Some("gen-1"), Some(&epoch)));

    // 4. Future ACK at 150 (beyond delivered 100) rejected
    assert!(!sub.validate_and_advance_ack("A", Some(150), Some(1), Some("gen-1"), Some(&epoch)));

    // 5. Wrong session B rejected
    assert!(!sub.validate_and_advance_ack("B", Some(60), Some(1), Some("gen-1"), Some(&epoch)));

    // 6. Wrong generation gen-2 rejected
    assert!(!sub.validate_and_advance_ack("A", Some(60), Some(1), Some("gen-2"), Some(&epoch)));

    // 7. Stale epoch rejected
    assert!(!sub.validate_and_advance_ack("A", Some(60), Some(1), Some("gen-1"), Some("stale-epoch")));

    // 8. Kick-ACK without flow_version or end rejected
    assert!(!sub.validate_and_advance_ack("A", None, None, None, None));

    // 9. Advance to highest delivered (100) accepted
    assert!(sub.validate_and_advance_ack("A", Some(100), Some(1), Some("gen-1"), Some(&epoch)));
    assert_eq!(sub.last_acknowledged("A"), 100);
}

#[test]
fn regression_same_id_reopen_cannot_acknowledge_new_generation() {
    let mut sub = ClientSubscription::new_with_conn_id(1);
    sub.set_flow_version(Some(1));
    sub.apply_sub(vec![String::from("tile-1")]);
    let epoch = sub.session_subscription_epoch("tile-1").unwrap().to_string();

    // Old generation delivers 80 bytes
    let b64_80 = base64::engine::general_purpose::STANDARD.encode([b'A'; 80]);
    let mut frame_g1 = TermFrame::data_at("tile-1", b64_80, 80);
    frame_g1.generation = Some(String::from("gen-1"));
    let _ = sub.ordered_frame(&frame_g1).expect("g1 ordered");
    assert!(sub.validate_and_advance_ack("tile-1", Some(80), Some(1), Some("gen-1"), Some(&epoch)));

    // Process respawn: generation increments to gen-2, cursor resets to 30
    let b64_30 = base64::engine::general_purpose::STANDARD.encode([b'B'; 30]);
    let mut frame_g2 = TermFrame::data_at("tile-1", b64_30, 30);
    frame_g2.generation = Some(String::from("gen-2"));
    let ordered_g2 = sub.ordered_frame(&frame_g2).expect("new generation frame ordered");
    assert_eq!(ordered_g2.generation.as_deref(), Some("gen-2"));

    // Stale ACK from old callback (gen-1) must be rejected
    assert!(!sub.validate_and_advance_ack("tile-1", Some(80), Some(1), Some("gen-1"), Some(&epoch)));
    assert!(!sub.validate_and_advance_ack("tile-1", Some(20), Some(1), Some("gen-1"), Some(&epoch)));

    // Fresh ACK for new generation (gen-2) advances cleanly
    assert!(sub.validate_and_advance_ack("tile-1", Some(30), Some(1), Some("gen-2"), Some(&epoch)));
    assert_eq!(sub.last_acknowledged("tile-1"), 30);
}

#[test]
fn regression_disconnect_and_unsub_preserves_survivor_bookkeeping() {
    let drain = DrainStateMachine::detached();
    let c1 = drain.register_connection();
    let c2 = drain.register_connection();

    drain.set_connection_scoped(c1, &[String::from("A")], Some(1));
    drain.set_connection_scoped(c2, &[String::from("A"), String::from("B")], Some(1));

    assert!(drain.has_subscribers_for("A"));
    assert!(drain.has_subscribers_for("B"));

    // Unsub B from c2
    drain.remove_connection_sub(c2, "B");
    assert!(drain.has_subscribers_for("A"));
    assert!(!drain.has_subscribers_for("B"), "B has no subscribers after c2 unsubs");

    // Disconnect c2: c1 survives
    drain.unregister_connection(c2);
    assert!(drain.has_subscribers_for("A"), "c1 still subscribed to A");
    assert!(!drain.has_subscribers_for("B"));

    // Disconnect c1
    drain.unregister_connection(c1);
    assert!(!drain.has_subscribers_for("A"));
    assert!(!drain.has_subscribers_for("B"));
}

#[test]
fn scoped_upgrade_waits_past_legacy_grace_for_the_first_subscription() {
    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let sink = Arc::new(WebSocketSink::new(DrainStateMachine::detached()));
        let sup = PtySupervisor::with_event_sink(sink.clone());
        sup.insert_test_session("tile", b"history");
        let server = tokio::spawn(serve_ws(listener, sink, sup, "test".into()));
        // Connect only to the test listener. The handshake URI supplies the
        // Host header and request target, never the TCP destination.
        assert!(address.ip().is_loopback());
        let connect = async |target: &'static str| {
            let stream = tokio::net::TcpStream::connect(address).await.unwrap();
            assert_eq!(stream.peer_addr().unwrap(), address);
            let uri = tokio_tungstenite::tungstenite::http::Uri::builder()
                .scheme("ws")
                .authority(address.to_string())
                .path_and_query(target)
                .build()
                .unwrap();
            tokio_tungstenite::client_async(uri, stream).await.unwrap().0
        };
        let mut scoped = connect("/termhost-ws?token=test&scoped=1").await;
        let mut legacy = connect("/termhost-ws?token=test").await;

        // A legacy peer still receives its automatic replay. Delay the modern
        // subscription beyond grace, as on a link with a 300 ms round trip.
        tokio::time::sleep(WS_SUB_GRACE * 3).await;
        let next = async |ws: &mut tokio_tungstenite::WebSocketStream<_>| {
            let message = tokio::time::timeout(Duration::from_secs(5), ws.next())
                .await.unwrap().unwrap().unwrap();
            serde_json::from_str::<serde_json::Value>(message.to_text().unwrap()).unwrap()
        };
        let old = next(&mut legacy).await;
        assert_eq!(old["replay"], true);
        assert!(old.get("flowVersion").is_none());
        scoped.send(Message::Text(r#"{"kind":"sub","ids":["tile"],"flowVersion":1}"#.into())).await.unwrap();
        let first = next(&mut scoped).await;
        assert_eq!(first["replay"], true);
        assert_eq!(first["flowVersion"], 1);
        assert!(first["generation"].is_string());
        assert_eq!(first["end"], 7);
        server.abort();
    });
}

#[test]
fn regression_scoped_replay_only_snapshots_requested_sessions() {
    let ws_sink = Arc::new(WebSocketSink::new(DrainStateMachine::detached()));
    let sup = PtySupervisor::with_event_sink(ws_sink);
    sup.insert_test_session("A", b"session A data");
    sup.insert_test_session("B", b"session B data");
    sup.insert_test_session("C", b"session C data");

    // Scoped replay for A fetches only A
    let frames_a = scoped_replay_frames(&sup, "A");
    assert_eq!(frames_a.len(), 1);
    assert_eq!(frames_a[0].id, "A");

    // Legacy full snapshot fetches all sessions
    let full_frames = build_full_legacy_snapshot(&sup);
    let ids: HashSet<String> = full_frames.into_iter().map(|f| f.id).collect();
    assert!(ids.contains("A"));
    assert!(ids.contains("B"));
    assert!(ids.contains("C"));
}

#[test]
fn regression_gap_recovery_stamps_modern_frames_and_handles_synthetic_reset() {
    let ws_sink = Arc::new(WebSocketSink::new(DrainStateMachine::detached()));
    let sup = PtySupervisor::with_event_sink(ws_sink);
    sup.insert_test_session("tile-gap", b"WXYZ");
    sup.set_output_end_for_test("tile-gap", 100);

    let mut sub = ClientSubscription::new_with_conn_id(10);
    sub.set_flow_version(Some(1));
    sub.apply_sub(vec![String::from("tile-gap")]);
    let epoch = sub.session_subscription_epoch("tile-gap").unwrap().to_string();

    // Mark that client already saw bytes up to 1
    let encode = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
    sub.mark_replayed(&TermFrame::data_at("tile-gap", encode(b"A"), 1));

    // Gap recovery: supervisor has new snapshot at cursor 100 (gap from 1 to 100)
    let recovered = recover_skipped_output(&sup, &mut sub, "tile-gap");
    // Must contain resync, synthetic RIS reset, and backlog
    assert!(recovered.iter().any(|f| f.kind == "resync"));
    assert!(recovered.iter().any(|f| f.kind == "data" && f.end.is_none())); // RIS reset has no end
    let backlog = recovered
        .iter()
        .find(|f| f.kind == "data" && f.replay == Some(true))
        .expect("backlog frame");
    assert_eq!(backlog.flow_version, Some(1));
    assert_eq!(backlog.subscription.as_deref(), Some(epoch.as_str()));
}

#[test]
fn regression_boot_identity_uniqueness_across_two_boots() {
    let boot_id = process_boot_id();
    assert_eq!(boot_id.len(), 32, "boot id must have 128-bit UUID entropy");
    assert!(boot_id.chars().all(|c| c.is_ascii_hexdigit()));

    let mut sub1 = ClientSubscription::new_with_conn_and_boot(1, "boot-alpha");
    let mut sub2 = ClientSubscription::new_with_conn_and_boot(1, "boot-beta");
    sub1.set_flow_version(Some(1));
    sub2.set_flow_version(Some(1));

    sub1.apply_sub(vec![String::from("tile-boot")]);
    sub2.apply_sub(vec![String::from("tile-boot")]);

    let epoch1 = sub1.session_subscription_epoch("tile-boot").unwrap().to_string();
    let epoch2 = sub2.session_subscription_epoch("tile-boot").unwrap().to_string();
    assert_ne!(epoch1, epoch2);
    assert!(epoch1.contains("boot-alpha"));
    assert!(epoch2.contains("boot-beta"));

    // Delivering a frame to sub2 sets up state with epoch2
    let b64 = base64::engine::general_purpose::STANDARD.encode([b'X'; 10]);
    let mut frame = TermFrame::data_at("tile-boot", b64, 10);
    frame.generation = Some(String::from("gen-1"));
    let _ = sub2.ordered_frame(&frame);

    // Stale receipt matching epoch1 from earlier boot must be rejected by sub2
    assert!(!sub2.validate_and_advance_ack("tile-boot", Some(10), Some(1), Some("gen-1"), Some(&epoch1)));
    // Fresh receipt matching epoch2 is accepted
    assert!(sub2.validate_and_advance_ack("tile-boot", Some(10), Some(1), Some("gen-1"), Some(&epoch2)));
}

#[test]
fn regression_watchdog_timeout_delayed_ack_does_not_release_subsequent_read() {
    let ws_sink = Arc::new(WebSocketSink::new(DrainStateMachine::detached()));
    let sup = PtySupervisor::with_event_sink(ws_sink);
    sup.insert_test_session("tile-wd", b"");
    let rx = sup.replace_ack_tx_for_test("tile-wd");
    let gen_str = sup.session_generation_wire("tile-wd").unwrap();

    // Read 0..3 timed out; next read 3..6 is now waiting, so output_bytes has advanced to 6.
    sup.set_output_end_for_test("tile-wd", 6);

    // Delayed ACK 3 arrives (prior high-water was 0, but 3 < emitted 6).
    let released = sup.ack_modern("tile-wd", Some(&gen_str), 3);
    assert!(!released, "delayed ACK for timed-out read does not cover the current read");
    // It still moved the cursor, so the reader is woken to check it against its window.
    // The reader goes on only if the cursor reached its target (see the reader tests).
    assert!(rx.try_recv().is_ok(), "an ack that advances the cursor wakes the reader");

    // Delayed ACK 2 arrives (backward relative to highest_acked = 3)
    let backward = sup.ack_modern("tile-wd", Some(&gen_str), 2);
    assert!(!backward);
    assert!(rx.try_recv().is_err());

    // Timely ACK 6 arrives (matches current emitted boundary)
    let released6 = sup.ack_modern("tile-wd", Some(&gen_str), 6);
    assert!(released6, "ACK matching current emitted boundary must release waiting read");
    assert!(rx.try_recv().is_ok(), "ack_tx must be signaled for current read");
}

#[test]
fn regression_multi_viewer_credit_fast_and_slow_race() {
    let ws_sink = Arc::new(WebSocketSink::new(DrainStateMachine::detached()));
    let sup = PtySupervisor::with_event_sink(ws_sink);
    sup.insert_test_session("tile-mv", b"");
    let rx = sup.replace_ack_tx_for_test("tile-mv");
    let gen_str = sup.session_generation_wire("tile-mv").unwrap();

    // Emitted read 0..3
    sup.set_output_end_for_test("tile-mv", 3);

    // Fast viewer sends ACK 3
    let fast_ack = sup.ack_modern("tile-mv", Some(&gen_str), 3);
    assert!(fast_ack, "fast viewer ACK releases read 0..3");
    assert!(rx.try_recv().is_ok());

    // PTY reader wakes, produces read 3..6 (current emitted = 6)
    sup.set_output_end_for_test("tile-mv", 6);

    // Slow viewer finally finishes rendering frame 0..3 and emits delayed ACK 3
    let slow_ack = sup.ack_modern("tile-mv", Some(&gen_str), 3);
    assert!(!slow_ack, "slow viewer delayed ACK 3 must not release read 3..6");
    assert!(rx.try_recv().is_err(), "ack channel must remain empty");

    // Fast viewer finishes frame 3..6 and sends ACK 6
    let fast_ack2 = sup.ack_modern("tile-mv", Some(&gen_str), 6);
    assert!(fast_ack2, "fast viewer ACK 6 releases read 3..6");
    assert!(rx.try_recv().is_ok());
}

#[test]
fn regression_old_generation_ack_before_first_new_frame_rejected() {
    let ws_sink = Arc::new(WebSocketSink::new(DrainStateMachine::detached()));
    let sup = PtySupervisor::with_event_sink(ws_sink);
    sup.insert_test_session("tile-regen", b"hello");
    let old_gen = "gen-oldboot-1";

    // Current session is generation 1 under current boot
    assert!(!sup.is_current_generation("tile-regen", Some(old_gen)));
    assert!(!sup.ack_modern("tile-regen", Some(old_gen), 5));

    let current_gen = sup.session_generation_wire("tile-regen").unwrap();
    assert!(sup.is_current_generation("tile-regen", Some(&current_gen)));
}

#[test]
fn regression_scoped_legacy_ack_releases_legacy_wait() {
    let drain = DrainStateMachine::detached();
    let sink = Arc::new(WebSocketSink::new(drain));
    let sup = PtySupervisor::with_event_sink(sink.clone());
    sup.insert_test_session("tile-leg", b"");
    sup.insert_test_session("tile-other", b"");
    let rx_leg = sup.replace_ack_tx_for_test("tile-leg");
    let rx_other = sup.replace_ack_tx_for_test("tile-other");

    // Scoped legacy subscriber: filter = ["tile-leg"], flow_version = None
    let mut client_sub = ClientSubscription::new_with_conn_id(1);
    client_sub.apply_sub(vec![String::from("tile-leg")]);
    assert_eq!(client_sub.flow_version(), None);
    assert!(client_sub.includes_session("tile-leg"));
    assert!(!client_sub.includes_session("tile-other"));

    // No modern subscribers registered for tile-leg
    assert!(!sink.has_modern_subscribers_for("tile-leg"));

    // Legacy dispatch condition from serve_ws:
    let should_ack_leg = client_sub.flow_version() != Some(1)
        && client_sub.includes_session("tile-leg")
        && !sink.has_modern_subscribers_for("tile-leg");
    assert!(should_ack_leg);
    if should_ack_leg {
        sup.ack("tile-leg");
    }
    assert!(rx_leg.try_recv().is_ok(), "legacy ack unblocks subscribed session");

    let should_ack_other = client_sub.flow_version() != Some(1)
        && client_sub.includes_session("tile-other")
        && !sink.has_modern_subscribers_for("tile-other");
    assert!(!should_ack_other, "unsubscribed session must not be acked");
    assert!(rx_other.try_recv().is_err());

    // Now modern subscriber connects to tile-leg
    let c_mod = sink.register_connection();
    sink.set_connection_scoped(c_mod, &[String::from("tile-leg")], Some(1));
    assert!(sink.has_modern_subscribers_for("tile-leg"));

    // Legacy ACK is now blocked from hijacking the modern session
    let should_ack_leg_now = client_sub.flow_version() != Some(1)
        && client_sub.includes_session("tile-leg")
        && !sink.has_modern_subscribers_for("tile-leg");
    assert!(!should_ack_leg_now, "modern subscriber blocks legacy ack");
}

/// RT-10: a socket that never sends `sub` (a script, websocat) becomes legacy after the
/// grace window. It still receives every frame, but it cannot ack per id, so it must not
/// make every PTY reader wait up to ACK_WAIT_MAX after each chunk.
#[test]
fn rt10_silent_legacy_connection_does_not_gate_ack_waits() {
    let drain = DrainStateMachine::detached();
    let sink = WebSocketSink::new(drain.clone());
    let silent = sink.register_connection();
    sink.set_connection_legacy(silent);

    assert!(drain.is_attached(), "the legacy socket is still a consumer");
    assert!(!sink.should_wait_for_ack("tile-a"), "a silent socket gates no reader");
    let decision = drain.record_output("tile-a", "ZGF0YQ==");
    assert!(!decision.wait_for_ack);
    assert_eq!(decision.frames.len(), 1, "the legacy socket still gets the output");

    // A browser-style subscriber still gates exactly its own tiles.
    let modern = sink.register_connection();
    sink.set_connection_scoped(modern, &[String::from("tile-a")], Some(1));
    assert!(sink.should_wait_for_ack("tile-a"));
    assert!(!sink.should_wait_for_ack("tile-b"));
    sink.unregister_connection(modern);
    assert!(!sink.should_wait_for_ack("tile-a"));
}

#[test]
fn regression_unrelated_disconnect_preserves_survivor_wait() {
    let drain = DrainStateMachine::detached();
    let sink = Arc::new(WebSocketSink::new(drain.clone()));
    let sup = PtySupervisor::with_event_sink(sink.clone());
    sup.insert_test_session("survivor", b"");
    let rx = sup.replace_ack_tx_for_test("survivor");

    // Conn 1 subscribes to survivor with modern flow control
    let c1 = sink.register_connection();
    sink.set_connection_scoped(c1, &[String::from("survivor")], Some(1));
    assert!(drain.has_subscribers_for("survivor"));

    // Conn 2 connects to something else
    let c2 = sink.register_connection();
    sink.set_connection_scoped(c2, &[String::from("other")], Some(1));

    // Conn 2 disconnects: triggers unregister + release_all_acks
    sink.unregister_connection(c2);
    sup.release_all_acks();

    // survivor must STILL wait for c1, so rx must NOT receive an unblocking pulse
    assert!(drain.has_subscribers_for("survivor"));
    assert!(rx.try_recv().is_err(), "survivor must not be released on unrelated disconnect");

    // Conn 1 disconnects: now survivor has no subscribers
    sink.unregister_connection(c1);
    assert!(!drain.has_subscribers_for("survivor"));
    sup.release_all_acks();
    assert!(rx.try_recv().is_ok(), "survivor released after its last subscriber disconnects");
}

#[test]
fn regression_lag_during_grace_does_not_snapshot_unselected_fleet() {
    let ws_sink = Arc::new(WebSocketSink::new(DrainStateMachine::detached()));
    let sup = PtySupervisor::with_event_sink(ws_sink);
    sup.insert_test_session("s1", b"s1 data");
    sup.insert_test_session("s2", b"s2 data");

    // Legacy unselected client (filter is None): resync_after_lag returns empty Vec
    let mut legacy_sub = ClientSubscription::new_with_conn_id(1);
    assert!(legacy_sub.is_legacy());
    let resynced_legacy = resync_after_lag(&sup, &mut legacy_sub);
    assert!(resynced_legacy.is_empty(), "legacy sub lag must not snapshot entire fleet");

    // Scoped sub only resyncs its subscribed session
    let mut scoped_sub = ClientSubscription::new_with_conn_id(2);
    scoped_sub.set_flow_version(Some(1));
    scoped_sub.apply_sub(vec![String::from("s1")]);
    let resynced_scoped = resync_after_lag(&sup, &mut scoped_sub);
    assert!(!resynced_scoped.is_empty());
    assert!(resynced_scoped.iter().all(|f| f.id == "s1"));
}

#[test]
fn regression_metadata_bounds_and_flow_version_overflow() {
    // 1. Oversized session ID in sub array rejected
    let long_id = "A".repeat(MAX_SESSION_ID_LEN + 1);
    let sub_json = format!(r#"{{"kind":"sub","ids":["{}"]}}"#, long_id);
    assert_eq!(parse_client_ws_text(&sub_json), ParsedClientMessage::Ignore);

    // 2. Oversized array length (> 256) rejected
    let many_ids: Vec<String> = (0..=MAX_SUB_IDS).map(|i| format!(r#""s{}""#, i)).collect();
    let many_json = format!(r#"{{"kind":"sub","ids":[{}]}}"#, many_ids.join(","));
    assert_eq!(parse_client_ws_text(&many_json), ParsedClientMessage::Ignore);

    // 3. Oversized control metadata (> 128 chars) rejected
    let long_meta = "B".repeat(MAX_CONTROL_METADATA_LEN + 1);
    let ack_json = format!(
        r#"{{"kind":"ack","id":"tile-1","end":10,"flowVersion":1,"generation":"{}"}}"#,
        long_meta
    );
    assert_eq!(parse_client_ws_text(&ack_json), ParsedClientMessage::Ignore);

    // 4. flowVersion overflow: 4294967297 = (1 << 32) + 1
    // If parsed as u32 it would wrap to 1. As u64 it is 4294967297.
    let overflow_json = r#"{"kind":"sub","ids":["tile-1"],"flowVersion":4294967297}"#;
    match parse_client_ws_text(overflow_json) {
        ParsedClientMessage::Sub { flow_version, .. } => {
            assert_eq!(flow_version, Some(4294967297));
            let mut sub = ClientSubscription::new_with_conn_id(1);
            sub.set_flow_version(flow_version);
            // Must NOT enable flowVersion 1!
            assert_ne!(sub.flow_version(), Some(1));
            assert_eq!(sub.flow_version(), None);
        }
        other => panic!("expected Sub message, got {:?}", other),
    }
}

#[test]
fn regression_explicit_resync_replacement_lower_cursor_delivers_new_generation() {
    let sup = PtySupervisor::with_event_sink(Arc::new(WebSocketSink::new(DrainStateMachine::detached())));
    sup.insert_test_session("tile", b"OLDOLDOLD");
    let mut sub = ClientSubscription::new_with_conn_id(8);
    sub.set_flow_version(Some(1));
    sub.apply_sub(vec!["tile".into()]);
    sub.mark_replayed(&scoped_replay_frames(&sup, "tile")[0]);
    sup.insert_test_session("tile", b"NEW");
    let current = sup.session_generation_wire("tile").unwrap();
    let frames = recover_skipped_output(&sup, &mut sub, "tile");
    assert!(
        frames.iter().any(|f| f.kind == "data" && f.end == Some(3) && f.generation.as_deref() == Some(&current)),
        "explicit resync dropped lower-cursor replacement: {frames:?}"
    );
}

#[test]
fn regression_selected_legacy_lag_recovers_tail_without_future_output() {
    let sup = PtySupervisor::with_event_sink(Arc::new(WebSocketSink::new(DrainStateMachine::detached())));
    sup.insert_test_session("tile", b"OLD");
    let mut sub = ClientSubscription::new_with_conn_id(9);
    for frame in build_full_legacy_snapshot(&sup) {
        sub.mark_replayed(&frame);
    }
    sup.insert_test_session("later", b"final output that broadcast lag discarded");
    let frames = resync_after_lag(&sup, &mut sub);
    assert!(
        frames.iter().any(|f| f.id == "later" && f.kind == "data"),
        "selected legacy lag recovery returned no final tail: {frames:?}"
    );
}

fn live_frame(id: &str, generation: &str, bytes: &[u8], end: u64) -> TermFrame {
    let mut frame = TermFrame::data_at(id, base64::engine::general_purpose::STANDARD.encode(bytes), end);
    frame.generation = Some(generation.to_string());
    frame
}

fn frame_bytes(frame: &TermFrame) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD.decode(&frame.b64).unwrap()
}

#[test]
fn neighbouring_small_frames_are_joined_in_order() {
    let mut sub = ClientSubscription::new();
    sub.apply_sub(["tile".to_string()]);
    // A multi-byte character split across two reads must come out whole.
    let euro = "€".as_bytes();
    let joined = join_neighbours(
        vec![
            live_frame("tile", "g1", b"ab", 2),
            live_frame("tile", "g1", &euro[..1], 3),
            live_frame("tile", "g1", &euro[1..], 5),
            live_frame("tile", "g1", b"z", 6),
        ],
        &sub,
    );
    assert_eq!(joined.len(), 1);
    assert_eq!(joined[0].end, Some(6));
    assert_eq!(joined[0].generation.as_deref(), Some("g1"));
    assert_eq!(frame_bytes(&joined[0]), "ab€z".as_bytes());
}

#[test]
fn joining_never_crosses_a_generation_an_exit_a_notice_or_a_replay() {
    let mut sub = ClientSubscription::new();
    sub.apply_sub(["tile".to_string(), "other".to_string()]);
    let notice = truncation_notice_frame("tile");
    let replay = live_frame("tile", "g2", b"R", 2).into_replay();
    let batch = vec![
        live_frame("tile", "g1", b"a", 1),
        live_frame("tile", "g1", b"b", 2),
        // Another terminal's output in between does not end this terminal's run.
        live_frame("other", "g9", b"x", 1),
        live_frame("tile", "g1", b"c", 3),
        notice.clone(),
        live_frame("tile", "g1", b"d", 4),
        TermFrame::exit("tile"),
        live_frame("tile", "g2", b"e", 1),
        replay.clone(),
        live_frame("tile", "g2", b"f", 3),
        // Not contiguous with the frame before it: a hole is left for `order_frame` to find.
        live_frame("tile", "g2", b"h", 9),
        // A new generation with no exit seen in between.
        live_frame("tile", "g3", b"i", 10),
    ];
    let out = join_neighbours(batch, &sub);
    let shape: Vec<(String, String, Vec<u8>, Option<u64>)> =
        out.iter().map(|f| (f.kind.clone(), f.id.clone(), frame_bytes(f), f.end)).collect();
    let row = |kind: &str, id: &str, bytes: &[u8], end: Option<u64>| (kind.to_string(), id.to_string(), bytes.to_vec(), end);
    assert_eq!(
        shape,
        vec![
            row("data", "tile", b"abc", Some(3)),
            row("data", "other", b"x", Some(1)),
            row("data", "tile", &frame_bytes(&notice), None),
            row("data", "tile", b"d", Some(4)),
            row("exit", "tile", b"", None),
            row("data", "tile", b"e", Some(1)),
            row("data", "tile", b"R", Some(2)),
            row("data", "tile", b"f", Some(3)),
            row("data", "tile", b"h", Some(9)),
            row("data", "tile", b"i", Some(10)),
        ]
    );
    assert_eq!(out[6], replay, "a replay frame is passed through untouched");
    assert_eq!(out[9].generation.as_deref(), Some("g3"));
}

#[test]
fn two_terminals_printing_at_once_are_each_joined() {
    let mut sub = ClientSubscription::new();
    sub.apply_sub(["a".to_string(), "b".to_string()]);
    let batch = (1..=6u64)
        .flat_map(|n| [live_frame("a", "g1", b"A", n), live_frame("b", "g2", b"B", n)])
        .collect();
    let out = join_neighbours(batch, &sub);
    assert_eq!(out.len(), 2);
    assert_eq!((out[0].id.as_str(), frame_bytes(&out[0]), out[0].end), ("a", b"AAAAAA".to_vec(), Some(6)));
    assert_eq!((out[1].id.as_str(), frame_bytes(&out[1]), out[1].end), ("b", b"BBBBBB".to_vec(), Some(6)));
}

#[test]
fn only_a_little_live_output_is_held_back() {
    use super::replay::holdable;
    let small = live_frame("tile", "g1", b"line\r\n", 6);
    assert!(holdable(std::slice::from_ref(&small)));
    assert!(!holdable(&[small.clone(), TermFrame::exit("tile")]), "an exit is sent at once");
    assert!(!holdable(&[small.clone(), truncation_notice_frame("tile")]), "a notice is sent at once");
    assert!(!holdable(&[small.clone().into_replay()]), "a replay is sent at once");
    assert!(!holdable(&[live_frame("tile", "g1", &vec![b'x'; 16 * 1024], 16 * 1024)]), "a large chunk is sent at once");
}

#[test]
fn joining_skips_terminals_the_connection_did_not_subscribe_to() {
    let mut sub = ClientSubscription::new();
    sub.apply_sub(["tile".to_string()]);
    let out = join_neighbours(
        vec![
            live_frame("tile", "g1", b"a", 1),
            live_frame("elsewhere", "g7", b"zzz", 3),
            live_frame("tile", "g1", b"b", 2),
        ],
        &sub,
    );
    assert_eq!(out.len(), 1);
    assert_eq!(frame_bytes(&out[0]), b"ab");
}

#[test]
fn a_joined_frame_is_no_larger_than_one_read() {
    let mut sub = ClientSubscription::new();
    sub.apply_sub(["tile".to_string()]);
    let chunk = vec![b'x'; 40_000];
    let out = join_neighbours(
        vec![
            live_frame("tile", "g1", &chunk, 40_000),
            live_frame("tile", "g1", &chunk, 80_000),
            live_frame("tile", "g1", b"tail", 80_004),
        ],
        &sub,
    );
    assert_eq!(out.iter().map(|f| frame_bytes(f).len()).collect::<Vec<_>>(), vec![40_000, 40_004]);
    assert_eq!(out[1].end, Some(80_004));
}

#[test]
fn joined_frames_pass_ordering_and_can_be_acked() {
    let mut sub = ClientSubscription::new();
    sub.set_flow_version(Some(1));
    sub.apply_sub(["tile".to_string()]);
    let epoch = sub.session_subscription_epoch("tile").unwrap().to_string();
    let joined = join_neighbours(
        vec![live_frame("tile", "g1", b"abc", 3), live_frame("tile", "g1", b"def", 6)],
        &sub,
    );
    let sent = sub.ordered_frame(&joined[0]).expect("the joined frame continues the stream");
    assert_eq!(frame_bytes(&sent), b"abcdef");
    assert_eq!(sent.end, Some(6));
    assert!(sub.validate_and_advance_ack("tile", Some(6), Some(1), Some("g1"), Some(&epoch)));
}

#[test]
fn output_the_connection_does_not_take_neither_sends_nor_holds() {
    let small = live_frame("tile", "g1", b"k", 1);
    let quiet = LIVE_QUIET;
    let busy = Duration::from_millis(1);
    // Another terminal's output left nothing held: no send, no hold timer, and the quiet clock is untouched.
    assert_eq!(live_step(&[], false, busy), LiveStep::Skip);
    assert_eq!(live_step(&[], false, quiet), LiveStep::Skip);
    // A key echo after a quiet moment goes at once; the same frame in a busy stream waits to be joined.
    assert_eq!(live_step(std::slice::from_ref(&small), false, quiet), LiveStep::Send);
    assert_eq!(live_step(std::slice::from_ref(&small), false, busy), LiveStep::Hold);
    assert_eq!(live_step(&[small, TermFrame::exit("tile")], false, busy), LiveStep::Send);
    // A lagged queue is recovered at once, held frames or not.
    assert_eq!(live_step(&[], true, busy), LiveStep::Send);
}

/// A connection at byte 3 of generation g1, holding the next g1 frame.
fn sub_holding_an_old_generation() -> (ClientSubscription, String, TermFrame) {
    let mut sub = ClientSubscription::new();
    sub.set_flow_version(Some(1));
    sub.apply_sub(["tile".to_string()]);
    let epoch = sub.session_subscription_epoch("tile").unwrap().to_string();
    assert!(sub.ordered_frame(&live_frame("tile", "g1", b"abc", 3)).is_some());
    (sub, epoch, live_frame("tile", "g1", b"d", 4))
}

/// What a replay of the respawned session does to the subscription (see `recover_skipped_output`).
fn replay_new_generation(sub: &mut ClientSubscription) {
    sub.reset_session_dedup("tile", Some("g2"));
    sub.mark_replayed(&live_frame("tile", "g2", b"xy", 2).into_replay());
}

#[test]
fn held_output_of_an_older_generation_is_sent_before_the_newer_one_is_replayed() {
    let sup = PtySupervisor::default();
    let (mut sub, epoch, held) = sub_holding_an_old_generation();
    // The connection loop sends what it holds before a lag recovery, a resync or a new subscription replays.
    let sent = live_frames(&sup, &mut sub, vec![held], false);
    assert_eq!(sent.len(), 1);
    assert_eq!((frame_bytes(&sent[0]), sent[0].generation.as_deref()), (b"d".to_vec(), Some("g1")));
    replay_new_generation(&mut sub);
    assert_eq!(sub.session_generation("tile"), Some("g2"));
    assert_eq!(sub.replay_cursor("tile"), 2);
    assert!(sub.validate_and_advance_ack("tile", Some(2), Some(1), Some("g2"), Some(&epoch)));
}

#[test]
fn an_old_generation_frame_after_the_replay_would_undo_it() {
    // Why the order above matters: the same frame fed after the replay is taken for a new
    // generation, which moves the session back to g1 and refuses the viewer's g2 acks.
    let sup = PtySupervisor::default();
    let (mut sub, epoch, held) = sub_holding_an_old_generation();
    replay_new_generation(&mut sub);
    let _ = live_frames(&sup, &mut sub, vec![held], false);
    assert_eq!(sub.session_generation("tile"), Some("g1"));
    assert!(!sub.validate_and_advance_ack("tile", Some(2), Some(1), Some("g2"), Some(&epoch)));
}
