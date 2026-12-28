use super::*;

#[test]
fn closing_only_live_session_preserves_other_manifest_entries() {
    with_temp_data_dir(|_dir| {
        let sup = PtySupervisor::default();
        sup.insert_test_session("a", &[]);
        write_sessions_manifest(vec![
            manifest_entry("a", "grok", "C:\\Projects\\Arbor-grok", "grok-4", None),
            manifest_entry("b", "codex", "C:\\Projects\\Meridian-w1", "", None),
            manifest_entry("c", "claude", "C:\\Projects\\Meridian-w2", "opus", None),
        ]);
        assert_eq!(sup.list_sessions().unwrap().len(), 1);

        sup.close_session("a").expect("close");
        let after_close = read_sessions_manifest();
        assert_eq!(
            after_close
                .iter()
                .map(|entry| entry.id.as_str())
                .collect::<Vec<_>>(),
            vec!["b", "c"]
        );
    });
}

#[test]
fn denied_kill_with_running_child_stays_tracked_and_a_retry_closes_it() {
    with_temp_data_dir(|_| {
        let sink = Arc::new(CaptureSink::default());
        let sup = PtySupervisor::with_event_sink(sink.clone());
        sup.set_close_deadline_for_test(Duration::from_millis(300));
        let script = scripted_session(&sup, "tile");
        script.deny_kills.store(1, Ordering::SeqCst);
        claim(&sup, "tile", "viewer-a").expect("viewer-a owns the tile");
        let generation = sup.session_generation("tile");
        write_sessions_manifest(vec![
            manifest_entry("tile", "codex", "C:\\Projects\\Meridian\\w2", "", None),
            manifest_entry("other", "grok", "C:\\Projects\\Meridian\\w3", "", None),
        ]);

        let err = sup
            .close_session("tile")
            .expect_err("a denied kill with the child still running is not a close");
        assert!(matches!(err, CloseError::StillRunning(_)), "{err:?}");
        assert_eq!((err.status(), err.code()), (500, "close_failed"));
        assert!(err.reason().contains("access is denied"), "{err}");
        assert_eq!(script.kills(), 1);

        assert_eq!(sup.session_generation("tile"), generation, "the same process stays tracked");
        assert_eq!(sup.stream_sealed("tile"), Some(false), "its output is not sealed");
        assert!(sup.tile_infos().iter().any(|tile| tile.id == "tile" && tile.alive));
        assert_eq!(sup.owner_of("tile").unwrap().owner.as_deref(), Some("viewer-a"));
        assert!(
            sup.reserve_session_id("tile").is_err(),
            "the id cannot be spawned again while the old process lives"
        );
        assert!(
            !lookup_generation(sup.sessions.as_ref(), "tile")
                .unwrap()
                .closing
                .load(Ordering::Acquire),
            "the failed attempt no longer suppresses the generation's own exit"
        );
        let ids = manifest_ids();
        assert!(ids.contains(&"tile".to_string()), "the resurrection record is restored: {ids:?}");
        assert!(ids.contains(&"other".to_string()));

        sup.close_session("tile").expect("the retry closes the same process");
        assert_eq!(script.kills(), 2);
        assert!(sup.session_generation("tile").is_none());
        assert_eq!(manifest_ids(), vec!["other".to_string()]);
        assert!(
            sink.events.lock().unwrap().iter().all(|event| event.0 != "exit"),
            "explicit close emits no exit"
        );
        sup.reserve_session_id("tile")
            .expect("the id is free once the close is confirmed");
    });
}

#[test]
fn natural_exit_after_a_failed_close_is_reported_normally() {
    with_temp_data_dir(|_| {
        let sink = Arc::new(CaptureSink::default());
        let sup = PtySupervisor::with_event_sink(sink.clone());
        sup.set_close_deadline_for_test(Duration::from_millis(200));
        let script = scripted_session(&sup, "tile");
        script.deny_kills.store(1, Ordering::SeqCst);
        write_sessions_manifest(vec![manifest_entry("tile", "codex", "C:\\w2", "", None)]);
        sup.close_session("tile").expect_err("kill denied");

        script.exited.store(true, Ordering::SeqCst);
        handle_session_exit("tile", sup.sessions.as_ref(), sink.as_ref());

        let events = sink.events.lock().unwrap().clone();
        assert_eq!(events, vec![("exit".to_string(), "tile".to_string(), String::new())]);
        assert!(manifest_ids().is_empty(), "the exited generation prunes its own record");
        assert_eq!(sup.stream_sealed("tile"), Some(true));
    });
}

#[test]
fn closing_an_absent_or_already_exited_session_is_idempotent() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        sup.set_close_deadline_for_test(Duration::from_millis(200));
        sup.close_session("never-spawned").expect("absent id is closed");

        let script = scripted_session(&sup, "done");
        script.exited.store(true, Ordering::SeqCst);
        sup.close_session("done").expect("an exited child is closed");
        assert_eq!(script.kills(), 0, "an exited child is not killed: its pid may be reused");
        assert!(sup.session_generation("done").is_none());
        sup.close_session("done").expect("a second close is a no-op");
    });
}

#[test]
fn close_during_reservation_revokes_it_without_a_teardown() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        let reservation = sup.reserve_session_id("tile").expect("reserve");
        sup.close_session("tile").expect("closing a reservation is a close");
        let killed = Arc::new(AtomicBool::new(false));
        let session = sup.detached_test_session(b"late", Arc::clone(&killed));
        assert!(reservation.commit(session).is_err(), "the revoked spawn cannot commit");
        assert!(sup.session_generation("tile").is_none());
        sup.reserve_session_id("tile").expect("the id is free");
    });
}

#[test]
fn slow_kill_runs_outside_the_sessions_lock_and_concurrent_closes_kill_once() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        let script = scripted_session(&sup, "closing");
        sup.insert_test_session("other", b"OTHER");
        write_sessions_manifest(vec![
            manifest_entry("closing", "dummy", "dummy", "dummy", None),
            manifest_entry("not-live-yet", "codex", "C:\\Projects\\Meridian-w1", "", None),
        ]);
        script.hold_kills();

        let first = {
            let sup = sup.clone();
            std::thread::spawn(move || sup.close_session("closing"))
        };
        script.wait_for_kills(1);
        let second = {
            let sup = sup.clone();
            std::thread::spawn(move || sup.close_session("closing"))
        };

        let ids = manifest_ids();
        assert!(
            ids.contains(&"closing".to_string()),
            "the record stays until the child is observed dead: {ids:?}"
        );
        assert!(ids.contains(&"not-live-yet".to_string()));

        let probe = sup.clone();
        let (other, same_id, fresh) = finishes_within(Duration::from_secs(2), move || {
            let other = probe.replay_snapshot("other").map(|snapshot| snapshot.bytes);
            probe.send_text("other", "x").expect("other session accepts input");
            let tiles = probe.tile_infos();
            assert!(tiles.iter().any(|tile| tile.id == "closing" && tile.alive));
            probe.list_sessions().expect("listing");
            let same_id = probe.reserve_session_id("closing").is_err();
            let fresh = probe.reserve_session_id("fresh").is_ok();
            (other, same_id, fresh)
        });
        assert_eq!(other.as_deref(), Some(b"OTHER".as_slice()));
        assert!(same_id, "same-id admission is refused promptly while the old child lives");
        assert!(fresh);

        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(script.kills(), 1, "the concurrent close joined instead of killing again");
        script.release_kills();
        first.join().unwrap().expect("first close confirmed");
        second.join().unwrap().expect("joined close confirmed");
        assert_eq!(script.kills(), 1);
        assert!(sup.session_generation("closing").is_none());
        assert_eq!(manifest_ids(), vec!["not-live-yet".to_string()]);
    });
}

#[test]
fn stalled_teardown_times_out_tracked_and_later_closes_join_it() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        sup.set_close_deadline_for_test(Duration::from_millis(150));
        let script = scripted_session(&sup, "tile");
        write_sessions_manifest(vec![manifest_entry("tile", "codex", "C:\\w2", "", None)]);
        script.hold_kills();

        let err = sup.close_session("tile").expect_err("a stalled kill is not a close");
        assert!(matches!(err, CloseError::TimedOut(_)), "{err:?}");
        assert_eq!((err.status(), err.code()), (503, "close_in_progress"));
        assert!(sup.session_generation("tile").is_some(), "still tracked");
        assert!(sup.reserve_session_id("tile").is_err());

        let again = sup.close_session("tile").expect_err("still stalled");
        assert!(matches!(again, CloseError::TimedOut(_)));
        assert_eq!(script.kills(), 1, "the retry joined the stalled attempt");

        script.release_kills();
        let deadline = Instant::now() + Duration::from_secs(5);
        while sup.session_generation("tile").is_some() {
            assert!(Instant::now() < deadline, "the background teardown never settled");
            std::thread::sleep(Duration::from_millis(10));
        }
        sup.close_session("tile").expect("closed once the teardown settled");
        assert_eq!(script.kills(), 1);
        assert!(manifest_ids().is_empty());
    });
}

#[test]
fn finisher_during_close_is_silent_and_stale_finishers_spare_the_new_generation() {
    with_temp_data_dir(|_| {
        let sink = Arc::new(CaptureSink::default());
        let sup = PtySupervisor::with_event_sink(sink.clone());
        let script = scripted_session(&sup, "tile");
        let old = lookup_generation(sup.sessions.as_ref(), "tile").expect("old");
        script.hold_kills();
        let closer = {
            let sup = sup.clone();
            std::thread::spawn(move || sup.close_session("tile"))
        };
        script.wait_for_kills(1);

        // The child dies under the kill and its reader reaches EOF first.
        finish_generation(&old, "tile", sup.sessions.as_ref(), sink.as_ref());
        assert!(sink.events.lock().unwrap().is_empty(), "no exit while close owns the end");
        script.release_kills();
        closer.join().unwrap().expect("close confirmed");

        sup.insert_test_session("tile", b"NEW");
        update_sessions_manifest(|entries| {
            entries.push(manifest_entry("tile", "codex", "C:\\Projects\\Meridian\\w2", "", None))
        });
        finish_generation(&old, "tile", sup.sessions.as_ref(), sink.as_ref());
        finish_after_child_exit(&old, "tile", sup.sessions.as_ref(), sink.as_ref(), &AtomicBool::new(false));

        assert!(sink.events.lock().unwrap().is_empty(), "{:?}", sink.events.lock().unwrap());
        let snapshot = sup.replay_snapshot("tile").expect("new generation");
        assert_eq!(snapshot.bytes, b"NEW");
        assert!(!snapshot.sealed && !snapshot.truncated);
        assert_eq!(manifest_ids(), vec!["tile".to_string()]);
    });
}

#[test]
fn failed_teardown_whose_child_died_while_settling_is_a_completed_close() {
    with_temp_data_dir(|_| {
        let sink = Arc::new(CaptureSink::default());
        let sup = PtySupervisor::with_event_sink(sink.clone());
        let script = scripted_session(&sup, "tile");
        let entry = manifest_entry("tile", "codex", "C:\\w2", "", None);
        let teardown = registered_teardown(&sup, "tile", Duration::from_millis(100));

        // Teardown gave up, then the child exited and its finisher ran.
        script.exited.store(true, Ordering::SeqCst);
        finish_generation(&teardown.generation, "tile", sup.sessions.as_ref(), sink.as_ref());
        update_sessions_manifest(|entries| entries.push(entry));
        let settled = teardown.settle(Err("kill: access is denied".to_string()));
        assert_eq!(settled, Ok(()));

        assert!(sup.session_generation("tile").is_none(), "the dead generation is released");
        assert!(manifest_ids().is_empty(), "a completed close does not restore resurrection");
        assert!(sink.events.lock().unwrap().is_empty());
        sup.reserve_session_id("tile").expect("admission released");
    });
}

#[test]
fn settle_reads_child_status_outside_the_sessions_lock() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        let script = scripted_session(&sup, "settling");
        sup.insert_test_session("other", b"OTHER");
        write_sessions_manifest(vec![manifest_entry("other", "grok", "C:\\w3", "", None)]);
        let teardown = registered_teardown(&sup, "settling", Duration::from_secs(5));
        // A reader EOF/drain finisher sealed while close owned the end.
        teardown.generation.gate.lock().unwrap().sealed = true;
        script.hold_status();

        update_sessions_manifest(|entries| {
            entries.push(manifest_entry("settling", "codex", "C:\\w2", "", None))
        });
        let worker = std::thread::spawn(move || teardown.settle(Err("kill failed".to_string())));
        script.wait_for_status_wait();
        let probe = sup.clone();
        let (other, same_id) = finishes_within(Duration::from_secs(1), move || {
            (
                probe.get_buffer_bytes("other"),
                probe.reserve_session_id("settling").is_err(),
            )
        });
        assert_eq!(other.as_deref(), Some(b"OTHER".as_slice()), "unrelated output stays readable");
        assert!(same_id, "the blocked settlement still owns the id");
        script.release_status();
        let settled = worker.join().unwrap();
        assert!(matches!(settled, Err(CloseError::StillRunning(_))), "{settled:?}");
        assert!(sup.session_generation("settling").is_some(), "the running child stays tracked");
        let ids = manifest_ids();
        assert!(ids.contains(&"settling".to_string()) && ids.contains(&"other".to_string()), "{ids:?}");
    });
}

#[test]
fn held_manifest_lock_neither_stalls_other_sessions_nor_extends_the_close_deadline() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        let budget = Duration::from_millis(150);
        sup.set_close_deadline_for_test(budget);
        let script = scripted_session(&sup, "tile");
        sup.insert_test_session("other", b"OTHER");
        write_sessions_manifest(vec![manifest_entry("tile", "codex", "C:\\w2", "", None)]);

        let held = SESSIONS_MANIFEST_LOCK.lock().unwrap();
        let started = Instant::now();
        let closer = {
            let sup = sup.clone();
            std::thread::spawn(move || sup.close_session("tile"))
        };
        while !sup.sessions.lock().unwrap().closing.contains_key("tile") {
            assert!(started.elapsed() < Duration::from_secs(1), "close never registered");
            std::thread::sleep(Duration::from_millis(1));
        }
        let probe = sup.clone();
        let (other, same_id) = finishes_within(Duration::from_millis(500), move || {
            (probe.session_generation("other"), probe.reserve_session_id("tile").is_err())
        });
        assert!(other.is_some(), "unrelated sessions do not wait behind the manifest");
        assert!(same_id, "same-id admission is answered and refused");
        let outcome = closer.join().unwrap();
        let elapsed = started.elapsed();
        drop(held);

        assert!(
            elapsed < budget + CLOSE_RESULT_GRACE + Duration::from_millis(250),
            "close took {elapsed:?} against a {budget:?} deadline"
        );
        let err = outcome.expect_err("an unpruned resurrection record is not a completed close");
        assert!(matches!(err, CloseError::TimedOut(_)), "{err:?}");
        assert_eq!(script.kills(), 1, "the child was still torn down inside the deadline");
        assert!(sup.session_generation("tile").is_some(), "kept tracked until the record is pruned");
        assert_eq!(manifest_ids(), vec!["tile".to_string()], "nothing was written while busy");

        sup.close_session("tile").expect("retry prunes once the manifest is free");
        assert!(manifest_ids().is_empty());
        assert!(sup.session_generation("tile").is_none());
    });
}

#[test]
fn stale_settle_after_a_replacement_touches_nothing() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        scripted_session(&sup, "reused");
        let (old, old_child) = {
            let table = sup.sessions.lock().unwrap();
            let session = table.get("reused").unwrap();
            (generation_of(session), Arc::clone(&session.child))
        };
        sup.close_session("reused").expect("real retirement");
        sup.insert_test_session("reused", b"NEW");
        write_sessions_manifest(vec![manifest_entry("reused", "codex", "C:\\w2", "", None)]);
        let new = sup.session_generation("reused");
        let stale = CloseTeardown {
            sessions: Arc::clone(&sup.sessions),
            id: "reused".to_string(),
            generation: old,
            child: old_child,
            job: None,
            attempt: Arc::new(CloseAttempt::new()),
            deadline: Instant::now() + Duration::from_millis(100),
        };
        assert_eq!(stale.settle(Ok(())), Ok(()));
        assert!(stale.settle(Err("late".into())).is_err());
        assert_eq!(sup.session_generation("reused"), new);
        assert_eq!(sup.stream_sealed("reused"), Some(false));
        assert_eq!(manifest_ids(), vec!["reused".to_string()]);
    });
}

#[test]
fn teardown_that_cannot_start_hands_the_id_back_retryable() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        let script = scripted_session(&sup, "tile");
        write_sessions_manifest(vec![manifest_entry("tile", "codex", "C:\\w2", "", None)]);
        let teardown = registered_teardown(&sup, "tile", Duration::from_millis(100));
        let attempt = Arc::clone(&teardown.attempt);
        let generation = teardown.generation.clone();

        let gate = generation.gate.clone();
        let held = gate.lock().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let fallback = std::thread::spawn(move || {
            teardown.abandon("could not start the teardown worker: test".to_string());
            let _ = tx.send(());
        });
        let returned = rx.recv_timeout(Duration::from_millis(700)).is_ok();
        drop(held);
        fallback.join().unwrap();
        assert!(returned, "inline fallback must not wait for the stream gate");
        let err = attempt
            .wait_until(Instant::now())
            .expect_err("an unstarted teardown is not a close");
        assert_eq!((err.status(), err.code()), (503, "close_unavailable"));
        assert_eq!(script.kills(), 0);
        assert!(!generation.closing.load(Ordering::Acquire));
        assert!(sup.sessions.lock().unwrap().closing.is_empty(), "admission hold released");
        assert!(sup.session_generation("tile").is_some());
        assert_eq!(manifest_ids(), vec!["tile".to_string()], "the record is untouched");

        sup.close_session("tile").expect("a later close works");
        assert!(manifest_ids().is_empty());
    });
}

#[cfg(windows)]
#[test]
fn bounded_helper_reports_stderr_and_kills_an_overrunning_helper() {
    // Disposable helpers only: a shell that fails loudly, and a sleeper.
    let mut failing = std::process::Command::new("cmd.exe");
    failing.args(["/d", "/c", "echo helper-said-no 1>&2 & exit 3"]);
    let err = run_bounded_helper(failing, "probe", Instant::now() + Duration::from_secs(5))
        .expect_err("nonzero exit is a failure");
    assert!(err.contains("helper-said-no") && err.contains('3'), "{err}");

    let mut sleeper = std::process::Command::new("ping.exe");
    sleeper.args(["-n", "30", "127.0.0.1"]);
    let started = Instant::now();
    let deadline = started + Duration::from_millis(400);
    let err = run_bounded_helper(sleeper, "probe", deadline).expect_err("overrun");
    assert!(err.contains("did not finish"), "{err}");
    assert!(!err.contains("not reaped"), "the helper was killed and reaped: {err}");
    assert!(started.elapsed() < Duration::from_millis(400) + Duration::from_millis(150));
}

#[test]
fn late_denied_kill_past_the_deadline_with_a_busy_manifest_keeps_the_record() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        let budget = Duration::from_millis(80);
        sup.set_close_deadline_for_test(budget);
        let script = scripted_session(&sup, "tile");
        script.deny_kills.store(1, Ordering::SeqCst);
        write_sessions_manifest(vec![
            manifest_entry("tile", "codex", "C:\\w2", "", None),
            manifest_entry("other", "grok", "C:\\w3", "", None),
        ]);
        let generation = sup.session_generation("tile");
        script.hold_kills();
        let closer = {
            let sup = sup.clone();
            std::thread::spawn(move || sup.close_session("tile"))
        };
        script.wait_for_kills(1);
        assert!(manifest_ids().contains(&"tile".to_string()), "kept while the child may live");

        // The whole budget passes with the manifest busy, then the kill is denied.
        let held = SESSIONS_MANIFEST_LOCK.lock().unwrap();
        std::thread::sleep(budget + Duration::from_millis(20));
        script.release_kills();
        let outcome = closer.join().unwrap();
        drop(held);

        let err = outcome.expect_err("a denied kill is not a close");
        assert!(matches!(err, CloseError::StillRunning(_)), "{err:?}");
        assert!(!script.exited.load(Ordering::SeqCst));
        assert_eq!(sup.session_generation("tile"), generation, "the survivor stays tracked");
        let ids = manifest_ids();
        assert!(
            ids.contains(&"tile".to_string()) && ids.contains(&"other".to_string()),
            "the survivor keeps its resurrection record: {ids:?}"
        );

        sup.close_session("tile").expect("the retry closes it");
        assert_eq!(manifest_ids(), vec!["other".to_string()]);
    });
}

#[test]
fn confirmed_close_waiting_on_the_stream_gate_does_not_hold_the_sessions_lock() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        let budget = Duration::from_millis(80);
        sup.set_close_deadline_for_test(budget);
        let script = scripted_session(&sup, "tile");
        sup.insert_test_session("other", b"OTHER");
        write_sessions_manifest(vec![manifest_entry("tile", "codex", "C:\\w2", "", None)]);
        let gate = {
            let table = sup.sessions.lock().unwrap();
            Arc::clone(&table.get("tile").unwrap().lifecycle.gate)
        };
        let held_gate = gate.lock().unwrap();
        let started = Instant::now();
        let closer = {
            let sup = sup.clone();
            std::thread::spawn(move || sup.close_session("tile"))
        };
        script.wait_for_kills(1);
        while !script.exited.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(1));
        }
        // Give settlement time to reach the held gate.
        std::thread::sleep(Duration::from_millis(30));
        let probe = sup.clone();
        let (other, same_id) = finishes_within(Duration::from_millis(500), move || {
            (probe.get_buffer_bytes("other"), probe.reserve_session_id("tile").is_err())
        });
        assert_eq!(other.as_deref(), Some(b"OTHER".as_slice()), "unrelated lookup is not blocked");
        assert!(same_id, "the id is still held while the seal is pending");
        let outcome = closer.join().unwrap();
        let elapsed = started.elapsed();
        assert!(
            elapsed < budget + CLOSE_RESULT_GRACE + Duration::from_millis(250),
            "close took {elapsed:?}"
        );
        assert!(matches!(outcome, Err(CloseError::TimedOut(_))), "{outcome:?}");
        drop(held_gate);

        let deadline = Instant::now() + Duration::from_secs(5);
        while sup.session_generation("tile").is_some() {
            assert!(Instant::now() < deadline, "the pending settlement never finished");
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(sup.stream_sealed("tile"), None);
        assert!(manifest_ids().is_empty());
        sup.close_session("tile").expect("closed");
        assert!(sup.session_generation("other").is_some(), "the other session is untouched");
    });
}

#[test]
fn close_error_reason_is_bounded() {
    let long = CloseError::StillRunning("é".repeat(CLOSE_REASON_MAX));
    let reason = long.reason();
    assert!(reason.len() <= CLOSE_REASON_MAX + 3, "{}", reason.len());
    assert!(reason.ends_with("..."));
    assert_eq!(CloseError::TimedOut("short".into()).reason(), "short");
}

/// Disposable real process: a plain cmd.exe in a temp folder, closed
/// through the production path (its job on Windows).
#[cfg(windows)]
#[test]
fn closing_a_real_disposable_shell_confirms_it_exited() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        let id = format!("close-acceptance-{}", std::process::id());
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        sup.spawn_session(SpawnSessionRequest {
            id: id.clone(),
            program: "cmd".into(),
            cwd,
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
        .expect("spawn a disposable cmd.exe");
        let child = {
            let table = sup.sessions.lock().unwrap();
            Arc::clone(&table.get(&id).expect("spawned").child)
        };
        assert!(matches!(lock_child(&child).try_wait(), Ok(None)), "the shell is running");
        assert!(manifest_ids().contains(&id));

        sup.close_session(&id).expect("a real close confirms the exit");
        assert!(matches!(lock_child(&child).try_wait(), Ok(Some(_))), "the shell exited");
        assert!(sup.session_generation(&id).is_none());
        assert!(!manifest_ids().contains(&id));
        sup.close_session(&id).expect("closing again is idempotent");
        sup.reserve_session_id(&id).expect("the id is free");
    });
}

#[test]
fn close_all_sessions_then_exit_watchers_do_not_clear_manifest() {
    with_temp_data_dir(|_dir| {
        let sup = PtySupervisor::default();
        insert_meta_session(
            &sup,
            "keep-me",
            "claude",
            "C:\\Projects\\Meridian-claude",
            "opus",
            None,
        );
        insert_meta_session(
            &sup,
            "keep-me-too",
            "grok",
            "C:\\Projects\\Meridian-grok",
            "",
            Some("coder".into()),
        );
        write_sessions_manifest(vec![
            manifest_entry(
                "keep-me",
                "claude",
                "C:\\Projects\\Meridian-claude",
                "opus",
                None,
            ),
            manifest_entry(
                "keep-me-too",
                "grok",
                "C:\\Projects\\Meridian-grok",
                "",
                Some("coder".into()),
            ),
        ]);
        let before = read_sessions_manifest();
        assert_eq!(before.len(), 2);

        sup.close_all_sessions();
        assert!(sup.list_sessions().unwrap().is_empty());
        handle_session_exit("keep-me", sup.sessions.as_ref(), &NoopEventSink);
        handle_session_exit("keep-me-too", sup.sessions.as_ref(), &NoopEventSink);

        // Manifest still describes what was alive at death.
        // Only this test's own two entries are counted: tests elsewhere in the process spawn real
        // sessions without holding the manifest lock, and while LOCALAPPDATA points at this
        // directory their entries land in the same file.
        let after: Vec<_> = read_sessions_manifest()
            .into_iter()
            .filter(|e| e.id == "keep-me" || e.id == "keep-me-too")
            .collect();
        assert_eq!(after.len(), 2);
        assert!(after.iter().any(|e| e.id == "keep-me"));
        assert!(after.iter().any(|e| e.id == "keep-me-too"));
        assert_eq!(
            after
                .iter()
                .find(|e| e.id == "keep-me-too")
                .unwrap()
                .terminal_role
                .as_deref(),
            Some("coder")
        );
    });
}

#[test]
fn child_lock_recovers_from_poisoned_mutex() {
    let wait_calls = Arc::new(AtomicUsize::new(0));
    let killed = Arc::new(AtomicBool::new(false));
    let child: Mutex<Box<dyn Child + Send + Sync>> = Mutex::new(Box::new(TestChild {
        wait_calls: Arc::clone(&wait_calls),
        killed: Arc::clone(&killed),
    }));

    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = child.lock().unwrap_or_else(|p| p.into_inner());
        panic!("poison child mutex");
    }));

    assert!(child.lock().is_err(), "test setup should poison the mutex");
    assert!(matches!(lock_child(&child).try_wait(), Ok(None)));
    assert_eq!(wait_calls.load(Ordering::Relaxed), 1);
    let _ = lock_child(&child).kill();
    assert!(killed.load(Ordering::Relaxed));
}

#[test]
fn close_removes_only_its_own_manifest_entry_under_the_sessions_lock() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        sup.insert_test_session("tile", b"OLD");
        update_sessions_manifest(|entries| {
            entries.push(manifest_entry("tile", "grok", "C:\\Projects\\Meridian\\w8", "", None));
            entries.push(manifest_entry("other", "muse", "C:\\Projects\\Meridian\\w3", "", None));
        });
        sup.close_session("tile").expect("close");
        let after_close = read_sessions_manifest();
        assert!(after_close.iter().all(|entry| entry.id != "tile"));
        assert!(after_close.iter().any(|entry| entry.id == "other"));

        // A respawn under the same id writes its own record; a stale
        // generation-keyed finisher for the old session must not remove it.
        let old = lookup_generation(sup.sessions.as_ref(), "tile");
        assert!(old.is_none(), "close dropped the old generation");
        sup.insert_test_session("tile", b"NEW");
        update_sessions_manifest(|entries| {
            entries.push(manifest_entry("tile", "codex", "C:\\Projects\\Meridian\\w2", "", None))
        });
        let stale = Generation {
            generation_id: 0,
            gate: Arc::new(Mutex::new(StreamGate { sealed: false, truncated: false })),
            highest_acked_cursor: Arc::new(AtomicU64::new(0)),
            exit_emitted: Arc::new(AtomicBool::new(false)),
            exited_order: Arc::new(AtomicU64::new(0)),
            closing: Arc::new(AtomicBool::new(false)),
        };
        remove_manifest_if_current(sup.sessions.as_ref(), "tile", &stale);
        assert!(read_sessions_manifest().iter().any(|entry| entry.id == "tile"));

        let current = lookup_generation(sup.sessions.as_ref(), "tile").expect("new generation");
        remove_manifest_if_current(sup.sessions.as_ref(), "tile", &current);
        assert!(read_sessions_manifest().iter().all(|entry| entry.id != "tile"));
    });
}

/// A PC shutdown kills the harness processes before it kills the Runtime. The
/// record of a process that ended on its own must outlive it, or the tile does
/// not come back after the restart.
#[test]
fn a_process_that_ended_on_its_own_keeps_its_record_for_the_grace() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        sup.insert_test_session("tile", b"OUT");
        let generation = lookup_generation(sup.sessions.as_ref(), "tile").expect("generation");
        let mut entry = manifest_entry("tile", "codex", "C:\\w2", "", None);
        entry.generation = Some(crate::termhost::format_generation(generation.generation_id));
        write_sessions_manifest(vec![entry]);

        remove_manifest_if_current_after(Duration::from_millis(300), sup.sessions.as_ref(), "tile", &generation);
        assert_eq!(manifest_ids(), vec!["tile".to_string()], "a Runtime killed now leaves the record");

        let deadline = Instant::now() + Duration::from_secs(5);
        while !manifest_ids().is_empty() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(manifest_ids().is_empty(), "a Runtime still running removes it after the grace");
    });
}

#[test]
fn the_grace_removal_leaves_a_newer_process_under_the_same_id() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        sup.insert_test_session("tile", b"OUT");
        let generation = lookup_generation(sup.sessions.as_ref(), "tile").expect("generation");
        remove_manifest_if_current_after(Duration::from_millis(100), sup.sessions.as_ref(), "tile", &generation);

        // Closed and started again inside the grace: the record is the new process's.
        let mut newer = manifest_entry("tile", "codex", "C:\\w2", "", None);
        newer.generation = Some(crate::termhost::format_generation(generation.generation_id + 1));
        write_sessions_manifest(vec![newer]);

        std::thread::sleep(Duration::from_millis(400));
        assert_eq!(manifest_ids(), vec!["tile".to_string()]);
    });
}

/// The cockpit closes a tile by itself once its process has ended. That close
/// must not erase the record the grace is keeping.
#[test]
fn closing_a_process_that_ended_on_its_own_leaves_its_record() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        sup.set_close_deadline_for_test(Duration::from_millis(200));
        let script = scripted_session(&sup, "tile");
        script.exited.store(true, Ordering::SeqCst);
        handle_session_exit("tile", sup.sessions.as_ref(), &NoopEventSink);
        // Stand in for the grace: the record is still on disk when the close arrives.
        write_sessions_manifest(vec![manifest_entry("tile", "codex", "C:\\w2", "", None)]);

        sup.close_session("tile").expect("an exited child is closed");
        assert!(sup.session_generation("tile").is_none(), "the id is released");
        assert_eq!(manifest_ids(), vec!["tile".to_string()]);
    });
}
