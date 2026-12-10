use super::*;

#[test]
fn session_buffer_is_listed_as_standard_base64() {
    let buffer = b"recent scrollback".to_vec();
    assert_eq!(
        encode_buffer(&buffer),
        base64::engine::general_purpose::STANDARD.encode(&buffer)
    );
    assert_eq!(encode_buffer(b""), "");
}

#[test]
fn atomic_write_file_creates_parent_and_replaces_cleanly() {
    with_temp_data_dir(|dir| {
        let path = dir.join("nested").join("out.json");
        atomic_write_file(&path, r#"[{"id":"a"}]"#).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), r#"[{"id":"a"}]"#);
        atomic_write_file(&path, r#"[{"id":"b"}]"#).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), r#"[{"id":"b"}]"#);
        // No leftover temps
        let leftovers: Vec<_> = std::fs::read_dir(path.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("tmp"))
            .collect();
        assert!(leftovers.is_empty());
    });
}

#[test]
fn read_sessions_manifest_fails_open_on_missing_or_garbage() {
    with_temp_data_dir(|dir| {
        assert!(read_sessions_manifest().is_empty());
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(SESSIONS_MANIFEST_FILE), "NOT JSON{{{").unwrap();
        assert!(read_sessions_manifest().is_empty());
    });
}

#[test]
fn list_sessions_returns_stored_seat_role() {
    let sup = PtySupervisor::default();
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
    sup.sessions
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(
            "router-session".to_string(),
            PtySession {
                master: Arc::new(Mutex::new(pair.master)),
                writer: Arc::new(Mutex::new(writer)),
                child: Arc::new(Mutex::new(Box::new(TestChild {
                    wait_calls: Arc::new(AtomicUsize::new(0)),
                    killed: Arc::new(AtomicBool::new(false)),
                }))),
                ack_tx,
                buffer: Arc::new(Mutex::new(b"router buffer".to_vec())),
                output_bytes: Arc::new(AtomicU64::new(0)),
                last_output_ms: Arc::new(AtomicU64::new(0)),
                harness: "claude".to_string(),
                folder: "C:\\Users\\dev\\Home Base".to_string(),
                model: "opus".to_string(),
                seat_role: Some("router".to_string()),
                profile_id: None,
                account_id: None,
                folder_key: crate::projects::comparable_folder_key(
                    "C:\\Users\\dev\\Home Base",
                ),
                identity: SessionIdentity::Legacy,
                launch: SafeWinningLaunch {
                    harness: "claude".to_string(),
                    folder: "C:\\Users\\dev\\Home Base".to_string(),
                    model: "opus".to_string(),
                    effort: String::new(),
                    permission_mode: String::new(),
                    resume: String::new(),
                    fast: false,
                    profile_id: None,
                    account_id: None,
                    seat_role: Some("router".to_string()),
                },
                lifecycle: SessionLifecycle::new(),
                ownership: Arc::new(Mutex::new(SessionOwnership::default())),
            },
        );

    let list = sup.list_sessions().unwrap();

    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, "router-session");
    assert_eq!(list[0].seat_role.as_deref(), Some("router"));
}

/// RT-9: one panic under the sessions lock must not blind the rail, the
/// Bridge and PM tools until a daemon restart.
#[test]
fn session_readers_recover_from_a_poisoned_sessions_mutex() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"history");
    poison_sessions_for_test(&sup);

    let list = sup.list_sessions().expect("list_sessions recovers from poison");
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].id, "tile");
    assert_eq!(sup.read_tail("tile", 64).as_deref(), Some("history"));
    assert_eq!(sup.output_count("tile"), Some(7));
}

/// RT-8: rows carry no replay buffer unless asked; when asked, each row has its own.
#[test]
fn list_sessions_carries_buffers_only_when_asked() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("b-tile", b"bravo");
    sup.insert_test_session("a-tile", b"alpha");

    let plain = sup.list_sessions().unwrap();
    assert_eq!(plain.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), ["a-tile", "b-tile"]);
    assert!(plain.iter().all(|row| row.buffer_b64.is_none()));
    let json = serde_json::to_value(&plain).unwrap();
    assert!(json[0].get("bufferB64").is_none(), "{json}");

    let with = sup.list_sessions_with_buffers().unwrap();
    assert_eq!(with[0].buffer_b64.as_deref(), Some(encode_buffer(b"alpha").as_str()));
    assert_eq!(with[1].buffer_b64.as_deref(), Some(encode_buffer(b"bravo").as_str()));
}

#[test]
fn natural_exit_without_viewer_is_not_listed_as_live() {
    #[derive(Debug)]
    struct ExitedChild;
    impl portable_pty::ChildKiller for ExitedChild {
        fn kill(&mut self) -> std::io::Result<()> { Ok(()) }
        fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
            Box::new(Self)
        }
    }
    impl Child for ExitedChild {
        fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
            Ok(Some(portable_pty::ExitStatus::with_exit_code(0)))
        }
        fn wait(&mut self) -> std::io::Result<portable_pty::ExitStatus> {
            Ok(portable_pty::ExitStatus::with_exit_code(0))
        }
        fn process_id(&self) -> Option<u32> { None }
        #[cfg(windows)]
        fn as_raw_handle(&self) -> Option<std::os::windows::io::RawHandle> { None }
    }
    let sup = PtySupervisor::default();
    sup.insert_test_session("finished", b"history");
    sup.sessions.lock().unwrap().get_mut("finished").unwrap().child =
        Arc::new(Mutex::new(Box::new(ExitedChild)));
    assert!(sup.list_sessions().unwrap().is_empty());
    assert_eq!(sup.output_snapshot("finished").unwrap().0, b"history");
}
#[test]
fn test_tile_info_serialization() {
    let info = TileInfo {
        id: "tile-1".to_string(),
        harness: "claude".to_string(),
        folder: "C:/foo".to_string(),
        alive: true,
        last_output_ms: 12345,
        role: Some("router".to_string()),
    };
    let serialized = serde_json::to_value(&info).unwrap();
    assert_eq!(serialized.get("id").unwrap().as_str().unwrap(), "tile-1");
    assert_eq!(
        serialized.get("harness").unwrap().as_str().unwrap(),
        "claude"
    );
    assert_eq!(
        serialized.get("folder").unwrap().as_str().unwrap(),
        "C:/foo"
    );
    assert!(serialized.get("alive").unwrap().as_bool().unwrap());
    assert_eq!(
        serialized.get("lastOutputMs").unwrap().as_u64().unwrap(),
        12345
    );
    assert_eq!(serialized.get("role").unwrap().as_str().unwrap(), "router");

    let info_none = TileInfo {
        id: "tile-1".to_string(),
        harness: "claude".to_string(),
        folder: "C:/foo".to_string(),
        alive: true,
        last_output_ms: 12345,
        role: None,
    };
    let serialized_none = serde_json::to_value(&info_none).unwrap();
    assert!(serialized_none.get("role").unwrap().is_null());
}

#[test]
fn supervisor_can_emit_through_tauri_agnostic_sink() {
    let sink = Arc::new(CaptureSink::default());
    let events = Arc::clone(&sink.events);
    let sup = PtySupervisor::with_event_sink(sink);

    sup.emit_data_for_test("tile-1", "YWJj");
    sup.emit_exit_for_test("tile-1");

    assert_eq!(
        *events.lock().unwrap_or_else(|p| p.into_inner()),
        vec![
            ("data".to_string(), "tile-1".to_string(), "YWJj".to_string()),
            ("exit".to_string(), "tile-1".to_string(), String::new()),
        ]
    );
}
