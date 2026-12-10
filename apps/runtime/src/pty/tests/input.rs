use super::*;

#[test]
fn send_text_writes_to_existing_session_and_errors_for_unknown_id() {
    use std::io::{Read, Write};

    let pair = native_pty_system()
        .openpty(PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })
        .expect("openpty");
    let mut cmd = CommandBuilder::new("cmd.exe");
    cmd.arg("/q");
    let child = pair.slave.spawn_command(cmd).expect("spawn");
    drop(pair.slave);

    let mut reader = pair.master.try_clone_reader().expect("reader");
    let writer = Arc::new(Mutex::new(pair.master.take_writer().expect("writer")));
    let writer_t = Arc::clone(&writer);
    let buffer = Arc::new(Mutex::new(Vec::<u8>::new()));
    let buffer_t = Arc::clone(&buffer);
    let handle = std::thread::spawn(move || {
        let mut tmp = [0u8; 4096];
        loop {
            match reader.read(&mut tmp) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let chunk = &tmp[..n];
                    buffer_t
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .extend_from_slice(chunk);
                    let has = |needle: &[u8]| chunk.windows(needle.len()).any(|w| w == needle);
                    if has(b"\x1b[6n") {
                        if let Ok(mut writer) = writer_t.lock() {
                            let _ = writer.write_all(b"\x1b[24;80R");
                            let _ = writer.flush();
                        }
                    }
                    if has(b"\x1b[c") || has(b"\x1b[0c") {
                        if let Ok(mut writer) = writer_t.lock() {
                            let _ = writer.write_all(b"\x1b[?1;2c");
                            let _ = writer.flush();
                        }
                    }
                }
            }
        }
    });

    let sup = PtySupervisor::default();
    let (ack_tx, _ack_rx) = sync_channel(1);
    sup.sessions
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(
            "tile-1".to_string(),
            PtySession {
                master: Arc::new(Mutex::new(pair.master)),
                writer,
                child: Arc::new(Mutex::new(child)),
                ack_tx,
                buffer,
                output_bytes: Arc::new(AtomicU64::new(0)),
                last_output_ms: Arc::new(AtomicU64::new(now_ms())),
                harness: "cmd".to_string(),
                folder: "C:\\Projects\\Meridian-codex".to_string(),
                model: String::new(),
                seat_role: None,
                profile_id: None,
                account_id: None,
                folder_key: crate::projects::comparable_folder_key(
                    "C:\\Projects\\Meridian-codex",
                ),
                identity: SessionIdentity::Legacy,
                launch: SafeWinningLaunch {
                    harness: "cmd".to_string(),
                    folder: "C:\\Projects\\Meridian-codex".to_string(),
                    model: String::new(),
                    effort: String::new(),
                    permission_mode: String::new(),
                    resume: String::new(),
                    fast: false,
                    profile_id: None,
                    account_id: None,
                    seat_role: None,
                },
                lifecycle: SessionLifecycle::new(),
                ownership: Arc::new(Mutex::new(SessionOwnership::default())),
            },
        );

    assert_eq!(sup.send_text("tile-1", "echo fleet-bus-ok\r\n"), Ok(()));
    assert_eq!(
        sup.send_text("missing", "hi"),
        Err("no such tile".to_string())
    );

    let taken = sup
        .sessions
        .lock()
        .unwrap()
        .remove("tile-1")
        .expect("session");
    let _ = lock_child(&taken.child).kill();
    drop(taken);
    drop(handle);
}

#[test]
fn pty_size_returns_resized_dimensions() {
    let pair = native_pty_system()
        .openpty(PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })
        .expect("openpty");
    let mut cmd = CommandBuilder::new("cmd.exe");
    cmd.arg("/q");
    let child = pair.slave.spawn_command(cmd).expect("spawn");
    drop(pair.slave);

    let writer = Arc::new(Mutex::new(pair.master.take_writer().expect("writer")));
    let (ack_tx, _ack_rx) = sync_channel(1);
    let sup = PtySupervisor::default();
    sup.sessions
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(
            "tile-size".to_string(),
            PtySession {
                master: Arc::new(Mutex::new(pair.master)),
                writer,
                child: Arc::new(Mutex::new(child)),
                ack_tx,
                buffer: Arc::new(Mutex::new(Vec::<u8>::new())),
                output_bytes: Arc::new(AtomicU64::new(0)),
                last_output_ms: Arc::new(AtomicU64::new(now_ms())),
                harness: "cmd".to_string(),
                folder: "C:\\Projects\\Meridian-codex".to_string(),
                model: String::new(),
                seat_role: None,
                profile_id: None,
                account_id: None,
                folder_key: crate::projects::comparable_folder_key(
                    "C:\\Projects\\Meridian-codex",
                ),
                identity: SessionIdentity::Legacy,
                launch: SafeWinningLaunch {
                    harness: "cmd".to_string(),
                    folder: "C:\\Projects\\Meridian-codex".to_string(),
                    model: String::new(),
                    effort: String::new(),
                    permission_mode: String::new(),
                    resume: String::new(),
                    fast: false,
                    profile_id: None,
                    account_id: None,
                    seat_role: None,
                },
                lifecycle: SessionLifecycle::new(),
                ownership: Arc::new(Mutex::new(SessionOwnership::default())),
            },
        );

    sup.resize("tile-size", 33, 111).expect("resize");
    assert_eq!(sup.size("tile-size").expect("size"), (111, 33));

    let taken = sup
        .sessions
        .lock()
        .unwrap()
        .remove("tile-size")
        .expect("session");
    let _ = lock_child(&taken.child).kill();
}

#[test]
fn simultaneous_viewer_claims_elect_exactly_one_owner() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let barrier = Arc::new(std::sync::Barrier::new(8));
    std::thread::scope(|scope| {
        let mut handles = vec![];
        for n in 0..8 {
            let sup = sup.clone();
            let barrier = Arc::clone(&barrier);
            handles.push(scope.spawn(move || {
                barrier.wait();
                claim(&sup, "tile", &format!("viewer-{n}"))
            }));
        }
        let results: Vec<_> = handles
            .into_iter()
            .map(|h| h.join().expect("claim thread"))
            .collect();
        let winners: Vec<_> = results.iter().filter_map(|r| r.as_ref().ok()).collect();
        assert_eq!(winners.len(), 1, "exactly one claim wins: {results:?}");
        let elected = winners[0].owner.clone().expect("winner is owner");
        for result in &results {
            match result {
                Ok(state) => assert_eq!(state.owner.as_deref(), Some(elected.as_str())),
                Err(reject) => {
                    assert_eq!(reject.code, "owner_conflict");
                    assert_eq!(
                        reject.current.as_ref().and_then(|s| s.owner.as_deref()),
                        Some(elected.as_str())
                    );
                }
            }
        }
        assert_eq!(sup.owner_of("tile").and_then(|s| s.owner), Some(elected));
    });
}

#[test]
fn claim_is_idempotent_for_same_viewer_and_conflicts_for_others() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let first = claim(&sup, "tile", "viewer-a").expect("first claim wins");
    assert_eq!(first.owner.as_deref(), Some("viewer-a"));
    let again = claim(&sup, "tile", "viewer-a").expect("same viewer re-claims");
    assert_eq!(again, first, "idempotent re-claim keeps the epoch");
    let conflict = claim(&sup, "tile", "viewer-b").expect_err("other viewer conflicts");
    assert_eq!(conflict.status, 409);
    assert_eq!(conflict.code, "owner_conflict");
    assert!(
        conflict.reason.contains("viewer-a"),
        "reason names the holder: {}",
        conflict.reason
    );
    assert_eq!(
        conflict.current.as_ref().and_then(|s| s.owner.as_deref()),
        Some("viewer-a")
    );
}

#[test]
fn explicit_takeover_transfers_ownership_and_bumps_epoch() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let first = claim(&sup, "tile", "viewer-a").expect("first claim wins");
    let taken = sup
        .claim_owner("tile", "viewer-b", Some(VIEWER_PROTOCOL_VERSION), true)
        .expect("explicit takeover wins");
    assert_eq!(taken.owner.as_deref(), Some("viewer-b"));
    assert!(
        taken.epoch > first.epoch,
        "takeover bumps the epoch: {} -> {}",
        first.epoch,
        taken.epoch
    );
    assert!(claim(&sup, "tile", "viewer-a").is_err());
}

#[test]
fn writes_from_former_owner_are_rejected_after_takeover() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    claim(&sup, "tile", "viewer-a").expect("first claim wins");
    sup.claim_owner("tile", "viewer-b", Some(VIEWER_PROTOCOL_VERSION), true)
        .expect("takeover");
    let late = sup
        .authorize_write("tile", Some("viewer-a"))
        .expect_err("former owner is late");
    assert_eq!(late.code, "owner_conflict");
    assert!(sup.authorize_write("tile", Some("viewer-b")).is_ok());
}

#[test]
fn owner_disconnect_retains_ownership_and_reconnect_reclaims() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    claim(&sup, "tile", "viewer-a").expect("first claim wins");
    // A disconnect releases no ownership: no silent steal, no dual writer.
    assert_eq!(
        sup.owner_of("tile").and_then(|s| s.owner).as_deref(),
        Some("viewer-a")
    );
    assert!(claim(&sup, "tile", "viewer-b").is_err());
    // Same viewer reconnecting reclaims without a takeover.
    let again = claim(&sup, "tile", "viewer-a").expect("reconnect reclaims");
    assert_eq!(again.owner.as_deref(), Some("viewer-a"));
    // Explicit release frees the seat; the next claim wins outright.
    let freed = sup
        .release_owner("tile", "viewer-a")
        .expect("writer lock available")
        .expect("session exists");
    assert_eq!(freed.owner, None);
    let next = claim(&sup, "tile", "viewer-b").expect("claim after release wins");
    assert_eq!(next.owner.as_deref(), Some("viewer-b"));
}

#[test]
fn release_by_non_owner_is_a_noop() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    claim(&sup, "tile", "viewer-a").expect("first claim wins");
    let kept = sup
        .release_owner("tile", "viewer-b")
        .expect("writer lock available")
        .expect("session exists");
    assert_eq!(kept.owner.as_deref(), Some("viewer-a"));
    assert!(sup
        .release_owner("ghost", "viewer-a")
        .expect("missing session is not an ownership error")
        .is_none());
}

// NOTE (F-E correction 1): the old "unidentified writes are always
// admitted" test was deleted with the behavior it locked in. Untagged
// writers are refused (untagged_writes_are_refused_and_leave_ownership_untouched);
// PM automation writes under the reserved PM_AUTOMATION_VIEWER identity
// (pm_automation_writes_without_holding_or_claiming_ownership).

#[test]
fn incompatible_viewer_version_fails_with_clear_reason() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let reject = sup
        .claim_owner("tile", "viewer-a", Some(VIEWER_PROTOCOL_VERSION + 99), false)
        .expect_err("unknown version must fail safe");
    assert_eq!(reject.status, 400);
    assert_eq!(reject.code, "version_mismatch");
    assert!(
        reject.reason.contains(&VIEWER_PROTOCOL_VERSION.to_string()),
        "reason names the supported version: {}",
        reject.reason
    );
    assert_eq!(sup.owner_of("tile").and_then(|s| s.owner), None);
}

#[test]
fn ownership_on_missing_session_reports_no_such_session() {
    let sup = PtySupervisor::default();
    let reject = claim(&sup, "ghost", "viewer-a").expect_err("missing session");
    assert_eq!(reject.status, 404);
    assert_eq!(reject.code, "no_such_session");
    assert!(sup.authorize_write("ghost", Some("viewer-a")).is_err());
    assert_eq!(sup.owner_of("ghost"), None);
}

#[test]
fn empty_viewer_claim_is_rejected_without_touching_ownership() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let reject = sup
        .claim_owner("tile", "", Some(VIEWER_PROTOCOL_VERSION), false)
        .expect_err("empty viewer");
    assert_eq!(reject.status, 400);
    assert_eq!(reject.code, "missing_viewer");
    assert_eq!(sup.owner_of("tile").and_then(|s| s.owner), None);
}

// --- F-E correction 1: viewer_required + pm-automation + lease fence (RED) ---

#[test]
fn untagged_writes_are_refused_and_leave_ownership_untouched() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    // Even a free seat refuses an untagged writer: an old client fails
    // safe instead of silently bypassing ownership.
    for untagged in [None, Some(""), Some("   ")] {
        let reject = sup
            .authorize_write("tile", untagged)
            .expect_err("untagged write must fail");
        assert_eq!(reject.status, 409);
        assert_eq!(reject.code, "viewer_required");
        assert!(
            reject.reason.contains("viewer"),
            "reason demands an identity: {}",
            reject.reason
        );
    }
    assert_eq!(sup.owner_of("tile").and_then(|s| s.owner), None);
    claim(&sup, "tile", "viewer-a").expect("first claim wins");
    let reject = sup
        .authorize_write("tile", None)
        .expect_err("untagged write on an owned seat must fail");
    assert_eq!(reject.code, "viewer_required");
    assert_eq!(
        reject.current.as_ref().and_then(|s| s.owner.as_deref()),
        Some("viewer-a")
    );
    assert_eq!(
        sup.owner_of("tile").and_then(|s| s.owner).as_deref(),
        Some("viewer-a")
    );
    // The one-shot paths refuse identically.
    assert!(matches!(
        sup.send_text_as("tile", "x", None),
        Err(GatedWriteError::Rejected(r)) if r.code == "viewer_required"
    ));
    assert!(matches!(
        sup.resize_as("tile", 30, 100, Some("")),
        Err(GatedWriteError::Rejected(r)) if r.code == "viewer_required"
    ));
}

#[test]
fn pm_automation_writes_without_holding_or_claiming_ownership() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    // A free seat stays free: automation never adopts by writing.
    let lease = sup
        .authorize_write("tile", Some(PM_AUTOMATION_VIEWER))
        .expect("pm-automation is admitted");
    assert_eq!(lease.viewer, PM_AUTOMATION_VIEWER);
    assert_eq!(sup.owner_of("tile").and_then(|s| s.owner), None);
    sup.send_text_leased("tile", &lease, "x")
        .expect("pm leased send lands");
    assert_eq!(sup.owner_of("tile").and_then(|s| s.owner), None);
    // An owned seat is undisturbed by automation traffic.
    claim(&sup, "tile", "viewer-a").expect("first claim wins");
    let lease = sup
        .authorize_write("tile", Some(PM_AUTOMATION_VIEWER))
        .expect("pm-automation bypasses the holder");
    sup.send_text_leased("tile", &lease, "x")
        .expect("pm leased send lands on an owned seat");
    assert_eq!(
        sup.owner_of("tile").and_then(|s| s.owner).as_deref(),
        Some("viewer-a")
    );
    // Automation on a missing seat still reports the missing seat.
    let missing = sup
        .authorize_write("ghost", Some(PM_AUTOMATION_VIEWER))
        .expect_err("missing seat");
    assert_eq!(missing.code, "no_such_session");
}

#[test]
fn claim_as_pm_automation_is_refused() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let reject = sup
        .claim_owner("tile", PM_AUTOMATION_VIEWER, Some(VIEWER_PROTOCOL_VERSION), false)
        .expect_err("reserved identity cannot claim");
    assert_eq!(reject.status, 400);
    assert_eq!(reject.code, "reserved_viewer");
    assert!(
        reject.reason.contains(PM_AUTOMATION_VIEWER),
        "reason names the reserved id: {}",
        reject.reason
    );
    assert_eq!(sup.owner_of("tile").and_then(|s| s.owner), None);
    // Takeover with the reserved id is refused the same way.
    let reject = sup
        .claim_owner("tile", PM_AUTOMATION_VIEWER, Some(VIEWER_PROTOCOL_VERSION), true)
        .expect_err("reserved identity cannot take over");
    assert_eq!(reject.code, "reserved_viewer");
}

#[test]
fn first_identified_writer_adopts_a_free_seat() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    sup.authorize_write("tile", Some("viewer-b"))
        .expect("first identified writer adopts");
    assert_eq!(
        sup.owner_of("tile").and_then(|s| s.owner).as_deref(),
        Some("viewer-b")
    );
}

#[test]
fn delayed_submit_enter_lease_cannot_cross_close_and_restart_generation() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        sup.insert_test_session("tile", b"old");
        claim(&sup, "tile", "viewer-a").expect("old viewer claims");
        let delayed_enter = sup
            .authorize_write("tile", Some("viewer-a"))
            .expect("submit lease captured before restart");

        sup.close_session("tile").expect("close");
        sup.insert_test_session("tile", b"new");
        let landed = use_capturing_writer(&sup, "tile");
        claim(&sup, "tile", "viewer-a").expect("same viewer claims restarted session");
        let new_lease = sup
            .authorize_write("tile", Some("viewer-a"))
            .expect("new submit lease");
        assert_eq!(delayed_enter.epoch, new_lease.epoch, "owner epoch alone cannot distinguish restart");

        let enter = char::from(13).to_string();
        let result = sup.send_text_leased("tile", &delayed_enter, &enter);
        assert!(matches!(result, Err(GatedWriteError::Rejected(_))), "old delayed Enter is stale: {result:?}");
        assert!(landed.lock().unwrap().is_empty(), "old Enter must not reach the new PTY");
    });
}

#[test]
fn takeover_waits_for_inflight_write_before_changing_owner() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    claim(&sup, "tile", "viewer-a").expect("owner claims");
    let lease = sup
        .authorize_write("tile", Some("viewer-a"))
        .expect("writer lease");
    let (entered_rx, resume_tx, events) = install_paused_writer(&sup, "tile");
    let (write_tx, write_rx) = std::sync::mpsc::channel();
    let writer_sup = sup.clone();
    let writer = std::thread::spawn(move || {
        let result = writer_sup.send_text_leased("tile", &lease, "old-owner-bytes");
        write_tx.send(result).unwrap();
    });
    entered_rx
        .recv_timeout(Duration::from_secs(1))
        .expect("test Write is blocked inside write_all after lease validation");

    let (takeover_started_tx, takeover_started_rx) = std::sync::mpsc::channel();
    let (takeover_tx, takeover_rx) = std::sync::mpsc::channel();
    let takeover_sup = sup.clone();
    let takeover_events = Arc::clone(&events);
    let takeover = std::thread::spawn(move || {
        takeover_started_tx.send(()).unwrap();
        let result = takeover_sup.claim_owner(
            "tile",
            "viewer-b",
            Some(VIEWER_PROTOCOL_VERSION),
            true,
        );
        if result.is_ok() {
            takeover_events.lock().unwrap().push("owner_changed");
        }
        takeover_tx.send(result).unwrap();
    });
    takeover_started_rx
        .recv_timeout(Duration::from_secs(1))
        .expect("takeover thread started");
    let early_result = takeover_rx.recv_timeout(Duration::from_millis(750));
    let takeover_completed_while_bytes_in_flight = early_result.is_ok();
    let owner_while_write_is_blocked = sup.owner_of("tile").unwrap();

    resume_tx.send(()).unwrap();
    let write_result = write_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("writer completed after release");
    let takeover_result = match early_result {
        Ok(result) => result,
        Err(_) => takeover_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("takeover completed after the write released its lock"),
    };
    writer.join().unwrap();
    takeover.join().unwrap();

    assert!(
        !takeover_completed_while_bytes_in_flight,
        "takeover must not complete while write_all is in flight"
    );
    assert_eq!(owner_while_write_is_blocked.owner.as_deref(), Some("viewer-a"));
    assert!(write_result.is_ok(), "old owner's in-flight write lands: {write_result:?}");
    let new_owner = takeover_result.expect("takeover succeeds after the write finishes");
    assert_eq!(new_owner.owner.as_deref(), Some("viewer-b"));
    assert_eq!(
        *events.lock().unwrap(),
        vec!["write_started", "bytes_landed", "owner_changed"],
        "the old bytes land strictly before ownership changes"
    );
}

#[test]
fn resize_holds_shared_writer_lock_until_master_side_effect() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    claim(&sup, "tile", "viewer-a").expect("owner claims");
    let lease = sup
        .authorize_write("tile", Some("viewer-a"))
        .expect("writer lease");
    let (writer, master) = {
        let sessions = sup.sessions.lock().unwrap_or_else(|p| p.into_inner());
        let session = sessions.get("tile").expect("test session");
        (Arc::clone(&session.writer), Arc::clone(&session.master))
    };
    let master_guard = master.lock().unwrap_or_else(|p| p.into_inner());
    let (resize_started_tx, resize_started_rx) = std::sync::mpsc::channel();
    let (resize_tx, resize_rx) = std::sync::mpsc::channel();
    let resize_sup = sup.clone();
    let resize = std::thread::spawn(move || {
        resize_started_tx.send(()).unwrap();
        let result = resize_sup.resize_leased("tile", 45, 140, &lease);
        resize_tx.send(result).unwrap();
    });
    resize_started_rx
        .recv_timeout(Duration::from_secs(1))
        .expect("resize thread started");

    let lock_deadline = std::time::Instant::now() + Duration::from_secs(2);
    loop {
        match writer.try_lock() {
            Err(std::sync::TryLockError::WouldBlock) => break,
            Ok(guard) => drop(guard),
            Err(std::sync::TryLockError::Poisoned(poisoned)) => drop(poisoned.into_inner()),
        }
        assert!(
            std::time::Instant::now() < lock_deadline,
            "resize must hold the writer lock before it waits on the master lock"
        );
        std::thread::sleep(Duration::from_millis(5));
    }

    let (takeover_tx, takeover_rx) = std::sync::mpsc::channel();
    let takeover_sup = sup.clone();
    let takeover = std::thread::spawn(move || {
        let result = takeover_sup.claim_owner(
            "tile",
            "viewer-b",
            Some(VIEWER_PROTOCOL_VERSION),
            true,
        );
        takeover_tx.send(result).unwrap();
    });
    let early_takeover = takeover_rx.recv_timeout(Duration::from_millis(750));
    let takeover_completed_while_resize_blocked = early_takeover.is_ok();
    let owner_while_resize_is_blocked = sup.owner_of("tile").unwrap();
    drop(master_guard);

    let resize_result = resize_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("resize completes after the master lock is released");
    let takeover_result = match early_takeover {
        Ok(result) => result,
        Err(_) => takeover_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("takeover completes after resize releases the writer lock"),
    };
    resize.join().unwrap();
    takeover.join().unwrap();

    assert!(
        !takeover_completed_while_resize_blocked,
        "takeover must not complete while resize is pending on the master lock"
    );
    assert_eq!(owner_while_resize_is_blocked.owner.as_deref(), Some("viewer-a"));
    assert!(resize_result.is_ok(), "the original owner's resize completes first: {resize_result:?}");
    assert_eq!(takeover_result.unwrap().owner.as_deref(), Some("viewer-b"));
    assert_eq!(sup.size("tile").unwrap(), (140, 45));
}

#[test]
fn authorize_write_does_not_adopt_while_writer_is_stuck() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let (entered_rx, resume_tx, _) = install_paused_writer(&sup, "tile");
    let (write_tx, write_rx) = std::sync::mpsc::channel();
    let writer_sup = sup.clone();
    let writer = std::thread::spawn(move || {
        let result = writer_sup.send_text("tile", "in-flight-unowned-bytes");
        write_tx.send(result).unwrap();
    });
    entered_rx
        .recv_timeout(Duration::from_secs(1))
        .expect("test Write is blocked in write_all on the unowned session");

    let (authorize_tx, authorize_rx) = std::sync::mpsc::channel();
    let authorize_sup = sup.clone();
    let authorize = std::thread::spawn(move || {
        let result = authorize_sup.authorize_write("tile", Some("viewer-a"));
        authorize_tx.send(result).unwrap();
    });
    let started = std::time::Instant::now();
    let early_result = authorize_rx.recv_timeout(Duration::from_secs(3));
    let authorize_returned_within_bound = early_result.is_ok();
    let elapsed = started.elapsed();
    let owner_while_write_is_blocked = sup.owner_of("tile").unwrap();

    resume_tx.send(()).unwrap();
    let write_result = write_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("unowned in-flight write completes during cleanup");
    let authorize_result = match early_result {
        Ok(result) => result,
        Err(_) => authorize_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("unbounded authorization eventually unblocks during cleanup"),
    };
    writer.join().unwrap();
    authorize.join().unwrap();

    assert!(authorize_returned_within_bound, "unowned adoption must have a bounded wait");
    assert!(elapsed < Duration::from_secs(3), "authorization exceeded its bound: {elapsed:?}");
    assert!(write_result.is_ok(), "the in-flight write completes: {write_result:?}");
    let reject = authorize_result.expect_err("blocked writer must not cause an ownership epoch bump");
    assert_eq!(reject.status, 409);
    assert_eq!(reject.code, "write_in_progress");
    assert_eq!(owner_while_write_is_blocked.owner, None);
    assert_eq!(owner_while_write_is_blocked.epoch, 0);
    let owner_after_cleanup = sup.owner_of("tile").unwrap();
    assert_eq!(owner_after_cleanup.owner, None);
    assert_eq!(owner_after_cleanup.epoch, 0);
}

#[test]
fn takeover_returns_write_in_progress_when_writer_stays_blocked() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    claim(&sup, "tile", "viewer-a").expect("owner claims");
    let lease = sup
        .authorize_write("tile", Some("viewer-a"))
        .expect("writer lease");
    let (entered_rx, resume_tx, _) = install_paused_writer(&sup, "tile");
    let (write_tx, write_rx) = std::sync::mpsc::channel();
    let writer_sup = sup.clone();
    let writer = std::thread::spawn(move || {
        let result = writer_sup.send_text_leased("tile", &lease, "stuck-owner-bytes");
        write_tx.send(result).unwrap();
    });
    entered_rx
        .recv_timeout(Duration::from_secs(1))
        .expect("test Write is blocked inside write_all after lease validation");

    let (takeover_tx, takeover_rx) = std::sync::mpsc::channel();
    let takeover_sup = sup.clone();
    let takeover = std::thread::spawn(move || {
        let result = takeover_sup.claim_owner(
            "tile",
            "viewer-b",
            Some(VIEWER_PROTOCOL_VERSION),
            true,
        );
        takeover_tx.send(result).unwrap();
    });
    let started = std::time::Instant::now();
    let early_result = takeover_rx.recv_timeout(Duration::from_secs(3));
    let takeover_returned_within_bound = early_result.is_ok();
    let elapsed = started.elapsed();

    resume_tx.send(()).unwrap();
    let write_result = write_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("writer completed during cleanup");
    let takeover_result = match early_result {
        Ok(result) => result,
        Err(_) => takeover_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("unbounded takeover eventually unblocks during cleanup"),
    };
    writer.join().unwrap();
    takeover.join().unwrap();

    assert!(
        takeover_returned_within_bound,
        "a stuck writer must not make takeover wait forever"
    );
    assert!(elapsed < Duration::from_secs(3), "takeover exceeded its generous bound: {elapsed:?}");
    assert!(write_result.is_ok(), "the old write completes after cleanup: {write_result:?}");
    let reject = takeover_result.expect_err("stuck writer must reject takeover");
    assert_eq!(reject.status, 409);
    assert_eq!(reject.code, "write_in_progress");
    assert!(reject.reason.contains("writer"), "clear reason: {}", reject.reason);
    let owner = sup.owner_of("tile").unwrap();
    assert_eq!(owner.owner.as_deref(), Some("viewer-a"));
    assert_eq!(owner.epoch, 1, "timeout leaves ownership and epoch unchanged");
}

#[test]
fn stale_lease_after_takeover_does_not_land() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    claim(&sup, "tile", "viewer-a").expect("first claim wins");
    // A's operation authorizes, then pauses before its side effect.
    let lease_a = sup
        .authorize_write("tile", Some("viewer-a"))
        .expect("holder authorizes");
    let size_before = sup.size("tile").expect("test pty has a size");
    // B's takeover completes while A is paused.
    sup.claim_owner("tile", "viewer-b", Some(VIEWER_PROTOCOL_VERSION), true)
        .expect("takeover completes");
    // A's resumed effects are fenced out: nothing lands.
    let stale = sup
        .send_text_leased("tile", &lease_a, "late")
        .expect_err("stale write must not land");
    match stale {
        GatedWriteError::Rejected(reject) => assert_eq!(reject.code, "owner_conflict"),
        GatedWriteError::Failed(err) => panic!("stale write refused, not failed: {err}"),
    }
    let stale = sup
        .resize_leased("tile", 50, 200, &lease_a)
        .expect_err("stale resize must not land");
    assert!(
        matches!(stale, GatedWriteError::Rejected(_)),
        "stale resize refused: {stale:?}"
    );
    assert_eq!(
        sup.size("tile").expect("size still readable"),
        size_before,
        "the stale resize changed nothing"
    );
    // The new holder's fresh lease lands.
    let lease_b = sup
        .authorize_write("tile", Some("viewer-b"))
        .expect("new holder authorizes");
    sup.resize_leased("tile", 50, 200, &lease_b)
        .expect("fresh resize lands");
    let size_after = sup.size("tile").expect("size still readable");
    assert_ne!(size_after, size_before, "fresh resize took effect");
    assert_eq!(size_after, (200, 50));
}

#[test]
fn pm_lease_issued_before_takeover_still_lands() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    claim(&sup, "tile", "viewer-a").expect("first claim wins");
    let pm_lease = sup
        .authorize_write("tile", Some(PM_AUTOMATION_VIEWER))
        .expect("pm authorizes");
    sup.claim_owner("tile", "viewer-b", Some(VIEWER_PROTOCOL_VERSION), true)
        .expect("takeover completes");
    sup.send_text_leased("tile", &pm_lease, "x")
        .expect("pm coordination is never fenced out");
    assert_eq!(
        sup.owner_of("tile").and_then(|s| s.owner).as_deref(),
        Some("viewer-b")
    );
}
