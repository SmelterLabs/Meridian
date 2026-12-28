use super::*;

#[test]
fn terminal_capability_env_overrides_degraded_parent_values() {
    let mut cmd = CommandBuilder::new("cmd.exe");
    cmd.env("TERM", "dumb");
    cmd.env("COLORTERM", "0");
    cmd.env("NO_COLOR", "1");

    apply_terminal_capability_env(&mut cmd);

    assert_eq!(
        cmd.get_env("TERM").and_then(|value| value.to_str()),
        Some("xterm-256color")
    );
    assert_eq!(
        cmd.get_env("COLORTERM").and_then(|value| value.to_str()),
        Some("truecolor")
    );
    assert_eq!(cmd.get_env("NO_COLOR"), None);
}

#[test]
fn spawn_manifest_upsert_replaces_only_stale_same_folder_harness_entry() {
    with_temp_data_dir(|_dir| {
        let sup = PtySupervisor::default();
        sup.insert_test_session("live-peer", &[]);
        sup.insert_test_session("replacement", &[]);
        let folder = "C:\\Projects\\Meridian-w2";
        write_sessions_manifest(vec![
            manifest_entry("stale", "codex", folder, "gpt-5.6-sol", None),
            manifest_entry("live-peer", "codex", folder, "gpt-5.6-sol", None),
            manifest_entry(
                "other-folder",
                "codex",
                "C:\\Projects\\Meridian-w1",
                "gpt-5.6-sol",
                None,
            ),
            manifest_entry("other-harness", "claude", folder, "opus", None),
        ]);

        let current = lookup_generation(sup.sessions.as_ref(), "replacement").expect("live");
        sup.upsert_manifest_if_current(
            manifest_entry("replacement", "codex", folder, "gpt-5.6-sol", None),
            &current,
        );

        let entries = read_sessions_manifest();
        assert!(!entries.iter().any(|entry| entry.id == "stale"));
        for preserved in ["live-peer", "other-folder", "other-harness", "replacement"] {
            assert!(entries.iter().any(|entry| entry.id == preserved));
        }
    });
}

#[test]
fn resolve_cmd_and_claude_and_literal() {
    let (cmd, a) = crate::harness::adapter_for("cmd").resolve_program();
    assert_eq!(cmd, "cmd.exe");
    assert!(a.is_empty());

    let (claude, _) = crate::harness::adapter_for("claude").resolve_program();
    assert!(
        claude.ends_with("claude.exe") && claude.contains("claude-code"),
        "claude must resolve to the npm-global native exe, got {claude}"
    );

    let (lit, _) = crate::harness::adapter_for("unlisted").resolve_program();
    assert_eq!(lit, "unlisted", "unknown names pass through as a literal exe");
}

// This is the same catalog the settings picker and the New Terminal tests use.
fn terminal_shells() -> serde_json::Map<String, serde_json::Value> {
    serde_json::from_str(include_str!("../../../../../shared/terminal-shells.json")).unwrap()
}

fn start_shell(sup: &PtySupervisor, program: &str, cwd: &std::path::Path) -> (u16, String) {
    let body = serde_json::json!({
        "id": "shell-test", "program": program, "cwd": cwd, "terminal_kind": "freeform",
        "viewer": "terminal-viewer", "viewer_version": 1,
        "model": "", "effort": "", "permission_mode": "", "resume": "", "fast": false,
        "rows": 24, "cols": 80, "kickoff": ""
    });
    let (status, result, _) = crate::fleet_bus::route(
        &hyper::Method::POST, "/pty/start", &body.to_string(), sup,
    );
    (status, result)
}

#[test]
fn terminal_shells_reach_the_spawn_boundary_without_cli_arguments() {
    let sup = PtySupervisor::default();
    let _fault = PtyFactoryFaultGuard::arm(PTY_FAULT_SPAWN);
    for id in terminal_shells().keys() {
        let adapter = crate::harness::adapter_for(id);
        assert_eq!(adapter.id(), id);
        let (exe, args) = spawn_command(adapter.as_ref(), id, "tile", &LaunchArgs {
            model: "ignored", effort: "high", resume: "latest", permission_mode: "default", fast: true,
        });
        assert_eq!(exe, format!("{id}.exe"));
        assert!(args.is_empty());
        let (status, result) = start_shell(&sup, id, &std::env::temp_dir());
        assert_eq!(status, 500);
        let expected = match crate::harness::cmd::shell_for(id).unwrap().installed_program() {
            Ok(_) => format!("spawn {exe}: injected factory fault"),
            Err(error) => error,
        };
        assert_eq!(serde_json::from_str::<serde_json::Value>(&result).unwrap()["error"], expected);
    }
    for invalid in ["arbitrary", "pwsh.exe", "pwsh -File", "../bash", "CMD", ""] {
        let (status, result) = start_shell(&sup, invalid, &std::env::temp_dir());
        assert_ne!(status, 200);
        assert!(result.contains("unknown harness"), "{result}");
    }
}

#[test]
#[ignore = "starts installed interactive shells on the host"]
fn installed_terminal_shells_start_and_close_through_runtime() {
    with_temp_data_dir(|dir| {
        std::fs::create_dir_all(&dir).unwrap();
        // No attached viewer. Let Runtime answer ConPTY's startup queries.
        let sup = PtySupervisor::with_event_sink(Arc::new(CaptureSink::default()));
        let mut failed = Vec::new();
        for id in terminal_shells().keys() {
            let (status, result) = start_shell(&sup, id, &dir);
            eprintln!("shell {id}: {status} {result}");
            if status != 200 {
                failed.push(id.clone());
                continue;
            }
            if id == "wsl" {
                let wsl = crate::harness::cmd::shell_for(id).unwrap().installed_program().unwrap();
                let inventory = std::process::Command::new(wsl).args(["--list", "--quiet"]).output().unwrap();
                if inventory.status.success() && inventory.stdout.is_empty() {
                    eprintln!("WSL launcher ran, no installed distribution for the interactive probe");
                    let _ = sup.close_session("shell-test");
                    continue;
                }
            }
            // The marker is absent from the input so an echoed keystroke cannot pass.
            let probe = match id.as_str() {
                "cmd" => "echo MERIDIAN^_READY\r",
                "powershell" | "pwsh" => "echo ('MERIDIAN' + '_READY')\r",
                _ => "echo MERIDIAN''_READY\r",
            };
            std::thread::sleep(Duration::from_millis(900));
            let started = Instant::now();
            let _ = sup.send_text("shell-test", probe);
            loop {
                std::thread::sleep(Duration::from_millis(100));
                let bytes = sup.get_buffer_bytes("shell-test").unwrap_or_default();
                if String::from_utf8_lossy(&bytes).contains("MERIDIAN_READY") {
                    eprintln!("{id} returned the interactive marker");
                    break;
                }
                if started.elapsed() >= Duration::from_secs(12) {
                    failed.push(id.clone());
                    break;
                }
            }
            let _ = sup.close_session("shell-test");
        }
        assert!(failed.is_empty(), "no interactive reply from {failed:?}");
    });
}

/// Stage-2 headless backend proof: the real `claude.exe` spawns inside a
/// portable-pty PTY on Windows and streams TUI bytes (ANSI escapes). This
/// is the half of Stage 2 that does NOT need human eyes — it confirms the
/// pipeline carries Claude's output; only the visual render quality is left
/// for a person. #[ignore]'d (spawns a real process, needs claude installed,
/// ~4s). Run explicitly:
///   cargo test --lib pty::claude_pty_streams -- --ignored --nocapture
#[test]
fn resolve_codex_runs_node_with_codex_js() {
    let (exe, args) = crate::harness::adapter_for("codex").resolve_program();
    assert_eq!(exe, "node");
    assert!(
        args[0].ends_with("codex.js") && args[0].contains("@openai"),
        "codex must resolve to node + the npm-global codex.js, got {:?}",
        args
    );
    assert_eq!(
        args,
        vec![
            args[0].clone(),
            "-c".to_string(),
            "check_for_update_on_startup=false".to_string(),
        ],
        "the base args never switch approval prompts off"
    );
}

#[test]
fn codex_spawn_argv_defaults_blank_model_and_effort_to_sol_high_fast() {
    let adapter = crate::harness::adapter_for("codex");
    let (_, args) = spawn_command(
        adapter.as_ref(),
        "codex",
        "tile-id",
        &LaunchArgs {
            model: "",
            effort: "",
            permission_mode: "bypassPermissions",
            resume: "",
            fast: true, // global Fast toggle on
        },
    );

    assert_eq!(
        args[1..],
        [
            "-c",
            "check_for_update_on_startup=false",
            "-c",
            "service_tier=\"fast\"",
            "--enable",
            "fast_mode",
            "--model",
            "gpt-6.2-sol",
            "-c",
            "model_reasoning_effort=\"medium\"",
            "--dangerously-bypass-approvals-and-sandbox",
        ]
    );
}

#[test]
fn codex_spawn_argv_fast_off_drops_fast_lane_but_keeps_sol_medium() {
    let adapter = crate::harness::adapter_for("codex");
    let (_, args) = spawn_command(
        adapter.as_ref(),
        "codex",
        "tile-id",
        &LaunchArgs {
            model: "",
            effort: "",
            permission_mode: "bypassPermissions",
            resume: "",
            fast: false, // global Fast toggle off
        },
    );

    assert_eq!(
        args[1..],
        [
            "-c",
            "check_for_update_on_startup=false",
            "--model",
            "gpt-6.2-sol",
            "-c",
            "model_reasoning_effort=\"medium\"",
            "--dangerously-bypass-approvals-and-sandbox",
        ]
    );
    assert!(!args.iter().any(|a| a.contains("fast")), "{args:?}");
}

#[test]
fn claude_spawn_argv_fast_toggle_changes_only_settings() {
    let adapter = crate::harness::adapter_for("claude");
    let (_, fast_args) = spawn_command(
        adapter.as_ref(),
        "claude",
        "tile-id",
        &LaunchArgs {
            model: "claude-opus-5",
            effort: "high",
            permission_mode: "bypassPermissions",
            resume: "",
            fast: true,
        },
    );
    let (_, standard_args) = spawn_command(
        adapter.as_ref(),
        "claude",
        "tile-id",
        &LaunchArgs {
            model: "claude-opus-5",
            effort: "high",
            permission_mode: "bypassPermissions",
            resume: "",
            fast: false,
        },
    );

    assert_eq!(&fast_args[..2], ["--settings", "{\"fastMode\":true}"]);
    assert!(!standard_args.iter().any(|arg| arg == "--settings"));
    for args in [&fast_args, &standard_args] {
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--model", "claude-opus-5"]));
        assert!(args.windows(2).any(|pair| pair == ["--effort", "high"]));
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--permission-mode", "bypassPermissions"]));
    }
    assert_eq!(
        fast_args.iter().skip(2).collect::<Vec<_>>(),
        standard_args.iter().collect::<Vec<_>>()
    );
}

#[test]
fn harnesses_without_fast_lanes_are_byte_identical_in_both_states() {
    for harness in ["grok", "antigravity"] {
        let adapter = crate::harness::adapter_for(harness);
        let fast = spawn_command(
            adapter.as_ref(),
            harness,
            "tile-id",
            &LaunchArgs {
                model: "",
                effort: "high",
                permission_mode: "",
                resume: "",
                fast: true,
            },
        );
        let standard = spawn_command(
            adapter.as_ref(),
            harness,
            "tile-id",
            &LaunchArgs {
                model: "",
                effort: "high",
                permission_mode: "",
                resume: "",
                fast: false,
            },
        );
        assert_eq!(fast, standard, "{harness}");
    }
}

#[test]
fn codex_spawn_argv_preserves_explicit_model_and_effort_without_duplicates() {
    let adapter = crate::harness::adapter_for("codex");
    let (_, args) = spawn_command(
        adapter.as_ref(),
        "codex",
        "tile-id",
        &LaunchArgs {
            model: "gpt-explicit",
            effort: "medium",
            permission_mode: "",
            resume: "",
            fast: true,
        },
    );

    assert_eq!(
        args[1..],
        [
            "-c",
            "check_for_update_on_startup=false",
            "-c",
            "service_tier=\"fast\"",
            "--enable",
            "fast_mode",
            "--model",
            "gpt-explicit",
            "-c",
            "model_reasoning_effort=\"medium\"",
        ]
    );
    assert_eq!(
        args.iter().filter(|arg| arg.as_str() == "--model").count(),
        1
    );
    assert_eq!(
        args.iter()
            .filter(|arg| arg.starts_with("model_reasoning_effort="))
            .count(),
        1
    );
}

#[test]
fn model_args_only_for_claude_and_codex_with_nonempty_model() {
    assert_eq!(
        crate::harness::adapter_for("claude").model_args("opus"),
        vec!["--model".to_string(), "opus".to_string()]
    );
    assert_eq!(
        crate::harness::adapter_for("codex").model_args("gpt-5.5-codex"),
        vec!["--model".to_string(), "gpt-5.5-codex".to_string()]
    );
    assert!(crate::harness::adapter_for("claude").model_args("").is_empty()); // no model -> no flag
    assert_eq!(
        crate::harness::adapter_for("codex").model_args(""),
        vec!["--model".to_string(), "gpt-6.2-sol".to_string()]
    );
    assert!(crate::harness::adapter_for("cmd").model_args("opus").is_empty()); // cmd has no model
    assert!(crate::harness::adapter_for("unlisted").model_args("x").is_empty()); // literal exe -> no flag
}

#[test]
fn effort_args_only_for_claude_with_nonempty_effort() {
    assert_eq!(
        crate::harness::adapter_for("claude").effort_args("medium"),
        vec!["--effort".to_string(), "medium".to_string()]
    );
    assert_eq!(
        crate::harness::adapter_for("codex").effort_args("medium"),
        vec![
            "-c".to_string(),
            "model_reasoning_effort=\"medium\"".to_string()
        ]
    );
    assert_eq!(
        crate::harness::adapter_for("grok").effort_args("medium"),
        vec!["--effort".to_string(), "medium".to_string()]
    );
    assert!(crate::harness::adapter_for("claude").effort_args("").is_empty()); // no effort -> no flag
    assert_eq!(
        crate::harness::adapter_for("codex").effort_args(""),
        vec![
            "-c".to_string(),
            "model_reasoning_effort=\"medium\"".to_string()
        ]
    );
    assert!(crate::harness::adapter_for("grok").effort_args("").is_empty()); // no effort -> no flag
    assert!(crate::harness::adapter_for("antigravity").effort_args("medium").is_empty()); // agy encodes effort in model
    assert!(crate::harness::adapter_for("cmd").effort_args("medium").is_empty()); // cmd has no effort
    assert!(crate::harness::adapter_for("unlisted").effort_args("medium").is_empty()); // literal exe -> no flag
}

#[test]
fn permission_args_follow_the_requested_mode_and_nothing_else() {
    assert_eq!(
        crate::harness::adapter_for("claude").permission_args("bypassPermissions"),
        vec![
            "--permission-mode".to_string(),
            "bypassPermissions".to_string()
        ]
    );
    assert!(crate::harness::adapter_for("claude").permission_args("").is_empty()); // no mode -> no flag
    // Each tool's no-prompt flag is emitted for a no-prompt mode and for nothing else.
    for (program, flag) in [
        ("codex", "--dangerously-bypass-approvals-and-sandbox"),
        ("grok", "--always-approve"),
        ("antigravity", "--dangerously-skip-permissions"),
        ("muse", "--yolo"),
    ] {
        let adapter = crate::harness::adapter_for(program);
        assert_eq!(adapter.permission_args("bypassPermissions"), vec![flag.to_string()], "{program}");
        for asks in ["", "default"] {
            assert!(adapter.permission_args(asks).is_empty(), "{program} must ask for mode {asks:?}");
        }
        // Nothing in a start that names no mode switches prompts off, base args included.
        let (_, args) = spawn_command(
            adapter.as_ref(),
            program,
            "tile-id",
            &LaunchArgs { model: "", effort: "", permission_mode: "", resume: "", fast: false },
        );
        assert!(!args.iter().any(|arg| arg == flag), "{program} started without prompts unasked: {args:?}");
    }
    assert!(crate::harness::adapter_for("cmd").permission_args("bypassPermissions").is_empty()); // cmd has no permission mode
    assert!(crate::harness::adapter_for("unlisted").permission_args("bypassPermissions").is_empty()); // literal exe -> no flag
}

#[test]
fn antigravity_blank_model_uses_high_default_even_with_medium_effort() {
    let args = antigravity_launch_args("", "medium");
    assert_eq!(
        args,
        ["--model", "gemini-4-hydrogen-high"]
    );
}

#[test]
fn antigravity_blank_model_uses_high_default_with_empty_effort() {
    assert_eq!(
        antigravity_launch_args("", ""),
        ["--model", "gemini-4-hydrogen-high"]
    );
}

#[test]
fn antigravity_explicit_model_is_not_clobbered_by_effort() {
    assert_eq!(
        antigravity_launch_args("  custom-model  ", "medium"),
        ["--model", "  custom-model  "]
    );
}

#[test]
fn resume_args_only_for_claude_with_nonempty_resume() {
    assert_eq!(
        crate::harness::adapter_for("claude").resume_args("latest"),
        vec!["--continue".to_string(), "--fork-session".to_string()]
    );
    assert_eq!(
        crate::harness::adapter_for("claude").resume_args("uuid-1234"),
        vec![
            "--resume".to_string(),
            "uuid-1234".to_string(),
            "--fork-session".to_string()
        ]
    );
    assert!(crate::harness::adapter_for("claude").resume_args("").is_empty()); // no resume -> no flag
    assert!(crate::harness::adapter_for("codex").resume_args("latest").is_empty()); // codex has no resume
    assert!(crate::harness::adapter_for("cmd").resume_args("latest").is_empty()); // cmd has no resume
    assert!(crate::harness::adapter_for("unlisted").resume_args("latest").is_empty()); // literal exe -> no flag
}

#[test]
#[ignore]
fn claude_pty_streams() {
    use std::io::Read;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    let (exe, _) = crate::harness::adapter_for("claude").resolve_program();
    assert!(
        std::path::Path::new(&exe).exists(),
        "claude.exe not found at {exe}"
    );

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: 34,
            cols: 120,
            pixel_width: 0,
            pixel_height: 0,
        })
        .expect("openpty");
    let mut cmd = CommandBuilder::new(&exe);
    // Neutral cwd isolates the PTY/claude mechanism from Meridian session hooks.
    cmd.cwd(std::env::temp_dir().to_string_lossy().to_string());
    let mut child = pair.slave.spawn_command(cmd).expect("spawn claude");
    drop(pair.slave);

    let mut reader = pair.master.try_clone_reader().expect("reader");
    let mut writer = pair.master.take_writer().expect("writer");
    let buf = Arc::new(Mutex::new(Vec::<u8>::new()));
    let buf_t = buf.clone();
    let handle = std::thread::spawn(move || {
        let mut tmp = [0u8; 8192];
        loop {
            match reader.read(&mut tmp) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let chunk = &tmp[..n];
                    buf_t
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .extend_from_slice(chunk);
                    // Answer the startup handshakes a real emulator (xterm.js)
                    // would, so claude proceeds past the probe and renders:
                    //   DSR cursor query  ESC[6n -> ESC[row;colR
                    //   Primary DA        ESC[c  -> a VT100-ish id
                    let has = |needle: &[u8]| chunk.windows(needle.len()).any(|w| w == needle);
                    if has(b"\x1b[6n") {
                        let _ = writer.write_all(b"\x1b[24;80R");
                        let _ = writer.flush();
                    }
                    if has(b"\x1b[c") || has(b"\x1b[0c") {
                        let _ = writer.write_all(b"\x1b[?1;2c");
                        let _ = writer.flush();
                    }
                }
            }
        }
    });

    std::thread::sleep(Duration::from_secs(6));
    // Snapshot the bytes captured during the window, THEN tear down. We do
    // NOT join the reader: on Windows the cloned reader can block on read()
    // past an external child kill (the master keeps the pty open), so a join
    // would hang. The thread is detached and dies at process exit. (The real
    // pty_start avoids this entirely — its reader breaks on the ack channel
    // closing at pty_close, not on EOF.)
    let out = buf.lock().unwrap_or_else(|p| p.into_inner()).clone();
    let _ = child.kill();
    drop(pair.master);
    drop(handle);

    let preview: String = String::from_utf8_lossy(&out).chars().take(800).collect();
    eprintln!(
        "[claude_pty_streams] captured {} bytes through the pty; preview:\n{preview}",
        out.len()
    );

    // 4 bytes = just the DSR probe (claude stalled waiting for a terminal).
    // A real render is hundreds+ of bytes once we answer the handshake.
    assert!(
        out.len() > 100,
        "claude only emitted {} bytes — it stalled at the startup handshake \
         instead of rendering (expected a full TUI banner)",
        out.len()
    );
    assert!(
        out.contains(&0x1b),
        "expected ANSI escape sequences (TUI rendering) in claude's pty output"
    );
}

#[test]
fn duplicate_session_id_is_refused_and_failed_spawn_releases_reservation() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("same", b"original");
    let err = sup
        .spawn_session(SpawnSessionRequest {
            id: "same".into(),
            program: "not-a-harness".into(),
            cwd: "C:\\temp".into(),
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
        .expect_err("duplicate id must be refused before a process is spawned");
    assert!(err.contains("already in use"), "{err}");
    assert_eq!(
        sup.get_buffer_bytes("same").as_deref(),
        Some(b"original".as_slice())
    );

    let err = sup
        .spawn_session(SpawnSessionRequest {
            id: "fresh".into(),
            program: "not-a-harness".into(),
            cwd: "C:\\temp".into(),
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
        .expect_err("unknown harness fails after the id is reserved");
    assert!(err.contains("unknown harness"), "{err}");
    let held = sup
        .reserve_session_id("fresh")
        .expect("failed spawn must roll the reservation back");
    assert!(
        sup.reserve_session_id("fresh").is_err(),
        "an in-flight reservation blocks a second admit"
    );
    drop(held);
    assert!(sup.reserve_session_id("fresh").is_ok());
}

#[test]
fn reservation_commit_and_drop_revoke_only_their_own_generation() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        let killed_a = Arc::new(AtomicBool::new(false));
        let session_a = sup.detached_test_session(b"owner-a", Arc::clone(&killed_a));
        let reservation_a = sup.reserve_session_id("tile").expect("first reserve");
        sup.close_session("tile").expect("close revokes the reservation");
        let reservation_b = sup
            .reserve_session_id("tile")
            .expect("close must leave the id free for a new reserve");
        let rejected = reservation_a
            .commit(session_a)
            .expect_err("the closed reservation must not steal the newer one");
        kill_child_tree(&rejected.child, rejected.job.as_deref(), Instant::now() + Duration::from_secs(1))
            .expect("the canceled child is confirmed gone");
        assert!(
            killed_a.load(Ordering::Acquire),
            "the canceled child is the one whose reservation lost"
        );
        assert!(sup.get_buffer_bytes("tile").is_none());
        assert!(
            sup.reserve_session_id("tile").is_err(),
            "B's reservation must still be held after A's commit fails"
        );

        let killed_stale = Arc::new(AtomicBool::new(false));
        let stale = sup.reserve_session_id("other").expect("other reserve");
        sup.close_session("other").expect("close");
        let current = sup.reserve_session_id("other").expect("other re-reserve");
        drop(stale);
        assert!(
            sup.reserve_session_id("other").is_err(),
            "dropping an older reservation must not release the newer one"
        );
        let owner = sup.detached_test_session(b"owner-b", Arc::new(AtomicBool::new(false)));
        match reservation_b.commit(owner) {
            Ok(()) => {}
            Err(_) => panic!("B commits its own reservation"),
        }
        assert_eq!(sup.get_buffer_bytes("tile").as_deref(), Some(b"owner-b".as_slice()));
        let other = sup.detached_test_session(b"owner-c", killed_stale);
        match current.commit(other) {
            Ok(()) => {}
            Err(_) => panic!("the newer reservation still commits"),
        }
        assert_eq!(sup.get_buffer_bytes("other").as_deref(), Some(b"owner-c".as_slice()));
    });
}

#[test]
fn late_spawn_manifest_upsert_does_not_replace_a_reused_generation() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        sup.insert_test_session("tile", b"OLD");
        let old = lookup_generation(sup.sessions.as_ref(), "tile").expect("old");
        // Close and respawn land before the old spawn's upsert runs.
        sup.close_session("tile").expect("close");
        sup.insert_test_session("tile", b"NEW");
        let current = lookup_generation(sup.sessions.as_ref(), "tile").expect("new");
        sup.upsert_manifest_if_current(
            manifest_entry("tile", "codex", "C:\\Projects\\Meridian\\w2", "", None),
            &current,
        );
        sup.upsert_manifest_if_current(
            manifest_entry("tile", "grok", "C:\\Projects\\Meridian\\w8", "", None),
            &old,
        );
        let entries = read_sessions_manifest();
        let tile: Vec<_> = entries.iter().filter(|e| e.id == "tile").collect();
        assert_eq!(tile.len(), 1);
        assert_eq!(tile[0].harness, "codex", "the stale spawn must not overwrite the newer record");
    });
}

#[test]
fn caller_env_cannot_reintroduce_keys_the_claude_policy_strips() {
    let cmd = spawn_env_for(
        "claude",
        &[
            ("ANTHROPIC_API_KEY", "sk-caller"),
            ("ANTHROPIC_AUTH_TOKEN", "caller-token"),
            ("MY_SERVICE_API_KEY", "caller-key"),
            ("CLAUDE_CONFIG_DIR", r"C:\homes\claude_work"),
            ("CLAUDE_CODE_OAUTH_TOKEN", "subscription"),
        ],
    );
    assert!(cmd.get_env("ANTHROPIC_API_KEY").is_none());
    assert!(cmd.get_env("ANTHROPIC_AUTH_TOKEN").is_none());
    assert!(cmd.get_env("MY_SERVICE_API_KEY").is_none());
    assert_eq!(
        cmd.get_env("CLAUDE_CONFIG_DIR").and_then(|v| v.to_str()),
        Some(r"C:\homes\claude_work")
    );
    assert_eq!(
        cmd.get_env("CLAUDE_CODE_OAUTH_TOKEN").and_then(|v| v.to_str()),
        Some("subscription")
    );
}

#[test]
fn adapter_stripping_covers_request_only_keys() {
    // Names the Runtime's own environment does not have: only the merged
    // (parent + caller) environment can show them to the adapter policy.
    let claude_only = "CLAUDE_CODE_MERIDIAN_REQUEST_ONLY";
    let grok_only = "XAI_MERIDIAN_REQUEST_ONLY";
    let shared_only = "MERIDIAN_REQUEST_ONLY_API_KEY";
    for name in [claude_only, grok_only, shared_only] {
        assert!(std::env::var_os(name).is_none(), "{name} must be absent from the parent");
    }
    let claude = spawn_env_for(
        "claude",
        &[(claude_only, "1"), (shared_only, "k"), ("CLAUDE_CONFIG_DIR", r"C:\homes\claude_work")],
    );
    assert!(claude.get_env(claude_only).is_none(), "Claude session marker reached the child");
    assert!(claude.get_env(shared_only).is_none(), "API key reached the child");
    assert!(claude.get_env("CLAUDE_CONFIG_DIR").is_some());
    let grok = spawn_env_for("grok", &[(grok_only, "1"), (shared_only, "k")]);
    assert!(grok.get_env(grok_only).is_none(), "xAI variable reached the child");
    assert!(grok.get_env(shared_only).is_none());
}

#[test]
fn policyless_harnesses_still_refuse_request_api_keys() {
    // `cmd` and the literal fallback have no env policy of their own.
    let shared_only = "MERIDIAN_REQUEST_ONLY_API_KEY";
    let token_only = "MERIDIAN_REQUEST_ONLY_AUTH_TOKEN";
    for name in [shared_only, token_only] {
        assert!(std::env::var_os(name).is_none(), "{name} must be absent from the parent");
    }
    for program in ["cmd", "some-literal-tool"] {
        let cmd = spawn_env_for(
            program,
            &[(shared_only, "k"), (token_only, "t"), ("MERIDIAN_REQUEST_PLAIN", "kept")],
        );
        assert!(cmd.get_env(shared_only).is_none(), "{program}: API key reached the child");
        assert!(cmd.get_env(token_only).is_none(), "{program}: token reached the child");
        assert_eq!(
            cmd.get_env("MERIDIAN_REQUEST_PLAIN").and_then(|v| v.to_str()),
            Some("kept"),
            "{program}: ordinary request env must pass"
        );
    }
}

#[test]
fn inherited_keys_are_stripped_and_kept_exactly_as_before() {
    let inherited = [
        ("CLAUDE_CODE_MERIDIAN_INHERITED", "1"),
        ("XAI_MERIDIAN_INHERITED", "1"),
        ("MERIDIAN_INHERITED_API_KEY", "k"),
        ("CLAUDE_CODE_OAUTH_TOKEN", "subscription"),
        ("MERIDIAN_INHERITED_PLAIN", "kept"),
    ];
    let value = |cmd: &CommandBuilder, name: &str| {
        cmd.get_env(name).and_then(|v| v.to_str()).map(str::to_string)
    };
    let claude = spawn_env_with_inherited("claude", &inherited, &[]);
    assert_eq!(value(&claude, "CLAUDE_CODE_MERIDIAN_INHERITED"), None);
    assert_eq!(value(&claude, "MERIDIAN_INHERITED_API_KEY"), None);
    assert_eq!(value(&claude, "CLAUDE_CODE_OAUTH_TOKEN").as_deref(), Some("subscription"));
    assert_eq!(value(&claude, "MERIDIAN_INHERITED_PLAIN").as_deref(), Some("kept"));
    let grok = spawn_env_with_inherited("grok", &inherited, &[]);
    assert_eq!(value(&grok, "XAI_MERIDIAN_INHERITED"), None);
    assert_eq!(value(&grok, "MERIDIAN_INHERITED_API_KEY"), None);
    assert_eq!(value(&grok, "MERIDIAN_INHERITED_PLAIN").as_deref(), Some("kept"));
    // Policy-less harnesses leave the inherited environment as it was.
    let shell = spawn_env_with_inherited("cmd", &inherited, &[]);
    assert_eq!(value(&shell, "MERIDIAN_INHERITED_API_KEY").as_deref(), Some("k"));
    assert_eq!(value(&shell, "CLAUDE_CODE_OAUTH_TOKEN").as_deref(), Some("subscription"));
}

#[test]
fn caller_env_cannot_reintroduce_keys_the_codex_policy_strips() {
    let cmd = spawn_env_for(
        "codex",
        &[
            ("OPENAI_API_KEY", "sk-caller"),
            // Not API-key shaped: only the policy's named removal catches it.
            ("OPENAI_BASE_URL", "https://metered.example"),
            ("CODEX_HOME", r"C:\homes\codex_work"),
        ],
    );
    assert!(cmd.get_env("OPENAI_API_KEY").is_none());
    assert!(cmd.get_env("OPENAI_BASE_URL").is_none());
    assert_eq!(
        cmd.get_env("CODEX_HOME").and_then(|v| v.to_str()),
        Some(r"C:\homes\codex_work")
    );
}

#[test]
fn pty_factory_failures_roll_back_the_reservation_without_orphans() {
    with_temp_data_dir(|_| {
        let root = temp_test_root("factory-fault");
        let cwd = root.to_string_lossy().into_owned();
        let sup = PtySupervisor::default();
        let faults = [
            (PTY_FAULT_OPENPTY, "openpty"),
            (PTY_FAULT_CLONE_READER, "clone reader"),
            (PTY_FAULT_TAKE_WRITER, "take writer"),
            (PTY_FAULT_SPAWN, "spawn"),
        ];
        for (step, label) in faults {
            let _fault = PtyFactoryFaultGuard::arm(step);
            let err = spawn_freeform(&sup, &format!("fault-{step}"), &cwd, "m")
                .expect_err("the injected factory fault fails the start");
            assert!(err.contains(label), "{label}: {err}");
            assert_eq!(live_session_count(&sup), 0, "{label}: no session survived");
            assert!(
                sup.reserve_session_id(&format!("fault-{step}")).is_ok(),
                "{label}: the reservation rolled back"
            );
            drop(_fault);
            let fresh = spawn_freeform(&sup, &format!("after-{step}"), &cwd, "m")
                .expect("start succeeds after fault disarms");
            sup.close_session(&fresh).expect("close");
        }
        let _ = std::fs::remove_dir_all(&root);
    });
}

#[test]
fn factory_faults_never_cross_threads() {
    with_temp_data_dir(|_| {
        let root = temp_test_root("fault-isolation");
        let cwd = root.to_string_lossy().into_owned();
        let sup = PtySupervisor::default();
        let _fault = PtyFactoryFaultGuard::arm(PTY_FAULT_OPENPTY);
        let err = spawn_freeform(&sup, "local-blocked", &cwd, "m")
            .expect_err("the fault applies to starts on the arming thread");
        assert!(err.contains("openpty"), "{err}");

        let sup_other = sup.clone();
        let cwd_other = cwd.clone();
        let other = std::thread::spawn(move || {
            let created = spawn_freeform(&sup_other, "other-thread", &cwd_other, "m")
                .expect("start on another thread succeeds");
            sup_other.close_session(&created).expect("close on the other thread");
        });
        other.join().expect("the other thread's start succeeded");

        let err = spawn_freeform(&sup, "local-blocked-2", &cwd, "m")
            .expect_err("the fault persists on the arming thread");
        assert!(err.contains("openpty"), "{err}");
        drop(_fault);
        let fresh = spawn_freeform(&sup, "local-after", &cwd, "m")
            .expect("start succeeds after guard drops");
        sup.close_session(&fresh).expect("close");
        let _ = std::fs::remove_dir_all(&root);
    });
}

#[test]
fn factory_fault_guard_restores_on_unwind() {
    with_temp_data_dir(|_| {
        let root = temp_test_root("fault-unwind");
        let cwd = root.to_string_lossy().into_owned();
        let sup = PtySupervisor::default();
        let previous_hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(|_| {}));
        let unwound = std::panic::catch_unwind(|| {
            let _fault = PtyFactoryFaultGuard::arm(PTY_FAULT_SPAWN);
            panic!("unwind inside the guarded fault scope");
        });
        std::panic::set_hook(previous_hook);
        assert!(unwound.is_err(), "the closure unwound");

        let fresh = spawn_freeform(&sup, "after-unwind", &cwd, "m")
            .expect("the fault was restored on unwind");
        sup.close_session(&fresh).expect("close");
        let _ = std::fs::remove_dir_all(&root);
    });
}

#[test]
fn freeform_metadata_round_trips_and_multiple_terminals_share_a_folder() {
    with_temp_data_dir(|dir| {
        let root = temp_test_root("metadata");
        let cwd = root.to_string_lossy().into_owned();
        let sup = PtySupervisor::default();

        let first = spawn_freeform(&sup, "meta-free-1", &cwd, "m1").expect("first freeform");
        let second = spawn_freeform(&sup, "meta-free-2", &cwd, "m2").expect("second freeform");
        assert_eq!(live_session_count(&sup), 2);

        let manifest = read_sessions_manifest();
        let row = manifest.iter().find(|e| e.id == first).expect("freeform row");
        assert_eq!(row.terminal_kind.as_deref(), Some("freeform"));
        assert!(row.generation.as_deref().is_some_and(|g| !g.is_empty()));
        assert_eq!(row.launch.as_ref().unwrap().model, "m1");
        assert_eq!(row.launch.as_ref().unwrap().effort, "high");

        let list = sup.list_sessions().unwrap();
        let info = list.iter().find(|s| s.id == first).unwrap();
        assert_eq!(info.terminal_kind.as_deref(), Some("freeform"));
        assert_eq!(info.launch.as_ref().unwrap().model, "m1");

        // Old-format rows without optional fields still load cleanly.
        std::fs::write(
            dir.join(SESSIONS_MANIFEST_FILE),
            serde_json::to_string(&vec![serde_json::json!({
                "id": "old-row", "harness": "claude", "folder": cwd,
                "model": "opus", "terminal_role": null, "profile_id": null, "account_id": null
            })])
            .unwrap(),
        )
        .unwrap();
        let rows = read_sessions_manifest();
        let old = rows.iter().find(|e| e.id == "old-row").expect("old row loads");
        assert_eq!(old.terminal_kind, None);
        assert_eq!(old.generation, None);
        assert_eq!(old.launch, None);

        sup.close_session(&first).expect("close first");
        sup.close_session(&second).expect("close second");
        let _ = std::fs::remove_dir_all(&root);
    });
}

/// The "pass API keys" setting: nothing key-shaped is refused or removed, for a
/// key the Runtime inherited and for one the request supplied alike.
fn spawn_env_passing_keys(program: &str, inherited: &[(&str, &str)], caller: &[(&str, &str)]) -> CommandBuilder {
    let mut cmd = CommandBuilder::new(program);
    for (key, value) in inherited {
        cmd.env(key, value);
    }
    let adapter = crate::harness::adapter_for(program);
    let env: std::collections::HashMap<String, String> = caller
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    apply_spawn_env(&mut cmd, adapter.as_ref(), program, &env, true);
    cmd
}

#[test]
fn passing_keys_leaves_inherited_and_requested_keys_for_every_tool() {
    let value = |cmd: &CommandBuilder, name: &str| {
        cmd.get_env(name).and_then(|v| v.to_str()).map(str::to_string)
    };
    for program in ["claude", "codex", "grok", "antigravity", "muse", "opencode", "copilot"] {
        let cmd = spawn_env_passing_keys(
            program,
            &[
                ("OPENAI_API_KEY", "inherited-openai"),
                ("ANTHROPIC_API_KEY", "inherited-anthropic"),
                ("XAI_API_KEY", "inherited-xai"),
                ("GEMINI_API_KEY", "inherited-gemini"),
                ("GITHUB_TOKEN", "inherited-github"),
            ],
            &[("MERIDIAN_REQUEST_API_KEY", "requested")],
        );
        for (name, expected) in [
            ("OPENAI_API_KEY", "inherited-openai"),
            ("ANTHROPIC_API_KEY", "inherited-anthropic"),
            ("XAI_API_KEY", "inherited-xai"),
            ("GEMINI_API_KEY", "inherited-gemini"),
            ("GITHUB_TOKEN", "inherited-github"),
            ("MERIDIAN_REQUEST_API_KEY", "requested"),
        ] {
            assert_eq!(value(&cmd, name).as_deref(), Some(expected), "{program}: {name} was removed");
        }
    }
}

#[test]
fn passing_keys_still_prepares_the_environment() {
    // Claude's parent-session markers are not keys: they go whatever the setting.
    let claude = spawn_env_passing_keys(
        "claude",
        &[("CLAUDE_CODE_MERIDIAN_INHERITED", "1"), ("CLAUDECODE", "1"), ("CLAUDE_CODE_OAUTH_TOKEN", "sign-in")],
        &[],
    );
    assert!(claude.get_env("CLAUDE_CODE_MERIDIAN_INHERITED").is_none());
    assert!(claude.get_env("CLAUDECODE").is_none());
    assert_eq!(claude.get_env("CLAUDE_CODE_OAUTH_TOKEN").and_then(|v| v.to_str()), Some("sign-in"));
    // OpenCode still gets its own per-folder home.
    let mut opencode = CommandBuilder::new("opencode");
    opencode.cwd("C:\\work\\sample");
    let adapter = crate::harness::adapter_for("opencode");
    apply_spawn_env(&mut opencode, adapter.as_ref(), "opencode", &std::collections::HashMap::new(), true);
    assert!(opencode.get_env("XDG_DATA_HOME").is_some());
}

#[test]
fn keys_are_removed_unless_the_request_says_to_pass_them() {
    let removed = spawn_env_with_inherited("codex", &[("OPENAI_API_KEY", "k")], &[]);
    assert!(removed.get_env("OPENAI_API_KEY").is_none());
    let passed = spawn_env_passing_keys("codex", &[("OPENAI_API_KEY", "k")], &[]);
    assert_eq!(passed.get_env("OPENAI_API_KEY").and_then(|v| v.to_str()), Some("k"));
}

#[test]
fn a_cmd_shim_is_never_given_text_the_shell_would_act_on() {
    let shim = || ("cmd.exe".to_string(), vec!["/c".to_string(), r"C:\R&D\opencode.cmd".to_string()]);
    let with = |arg: &str| {
        let (exe, mut args) = shim();
        args.push(arg.to_string());
        crate::harness::refuse_shell_text(&exe, &args)
    };
    for safe in ["--session", "ses_0123abc", "provider/model-7b:q4", "high", "1.2.3"] {
        assert!(with(safe).is_ok(), "{safe}");
    }
    for unsafe_text in ["a&calc", "a|b", "a>b", "%PATH%", "a^b", "a\"b", "a!b!", "a\nb", "(a)", "a b"] {
        assert!(with(unsafe_text).is_err(), "{unsafe_text}");
    }
    // A program that is not a shim takes its arguments as they are.
    assert!(crate::harness::refuse_shell_text("codex.exe", &["a&b %c%".to_string()]).is_ok());
}
