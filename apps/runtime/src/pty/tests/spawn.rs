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

/// RT-9: a registered start whose row was closed before the reply is a typed
/// error, and answering it leaves the sessions mutex healthy.
#[test]
fn registered_start_reply_is_a_typed_error_when_the_row_is_gone() {
    let sup = PtySupervisor::default();
    let err = sup.registered_start_reply("closed-before-reply").unwrap_err();
    assert_eq!((err.status, err.code), (409, CODE_SEAT_CLOSING));
    assert!(!sup.sessions.is_poisoned());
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

    let (lit, _) = crate::harness::adapter_for("pwsh").resolve_program();
    assert_eq!(lit, "pwsh", "unknown names pass through as a literal exe");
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
            "--dangerously-bypass-approvals-and-sandbox".to_string(),
            "-c".to_string(),
            "check_for_update_on_startup=false".to_string(),
        ]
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
            "--dangerously-bypass-approvals-and-sandbox",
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
            "--dangerously-bypass-approvals-and-sandbox",
            "-c",
            "check_for_update_on_startup=false",
            "--model",
            "gpt-6.2-sol",
            "-c",
            "model_reasoning_effort=\"medium\"",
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
            "--dangerously-bypass-approvals-and-sandbox",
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
    assert!(crate::harness::adapter_for("pwsh").model_args("x").is_empty()); // literal exe -> no flag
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
    assert!(crate::harness::adapter_for("pwsh").effort_args("medium").is_empty()); // literal exe -> no flag
}

#[test]
fn permission_args_only_for_claude_with_nonempty_mode() {
    assert_eq!(
        crate::harness::adapter_for("claude").permission_args("bypassPermissions"),
        vec![
            "--permission-mode".to_string(),
            "bypassPermissions".to_string()
        ]
    );
    assert!(crate::harness::adapter_for("claude").permission_args("").is_empty()); // no mode -> no flag
    assert!(crate::harness::adapter_for("codex").permission_args("bypassPermissions").is_empty()); // codex base args already bypass prompts
    assert!(crate::harness::adapter_for("grok").permission_args("bypassPermissions").is_empty()); // grok base args already auto-approve
    assert!(crate::harness::adapter_for("antigravity").permission_args("bypassPermissions").is_empty()); // agy base args already skip prompts
    assert!(crate::harness::adapter_for("cmd").permission_args("bypassPermissions").is_empty()); // cmd has no permission mode
    assert!(crate::harness::adapter_for("pwsh").permission_args("bypassPermissions").is_empty()); // literal exe -> no flag
}

#[test]
fn antigravity_blank_model_uses_high_default_even_with_medium_effort() {
    let args = antigravity_launch_args("", "medium");
    assert_eq!(
        args,
        ["--dangerously-skip-permissions", "--model", "gemini-4-hydrogen-high"]
    );
}

#[test]
fn antigravity_blank_model_uses_high_default_with_empty_effort() {
    assert_eq!(
        antigravity_launch_args("", ""),
        ["--dangerously-skip-permissions", "--model", "gemini-4-hydrogen-high"]
    );
}

#[test]
fn antigravity_explicit_model_is_not_clobbered_by_effort() {
    assert_eq!(
        antigravity_launch_args("  custom-model  ", "medium"),
        ["--dangerously-skip-permissions", "--model", "  custom-model  "]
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
    assert!(crate::harness::adapter_for("pwsh").resume_args("latest").is_empty()); // literal exe -> no flag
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
fn test_is_cost_picker_prompt() {
    let sample = "Resuming this conversation will cost $0.66 in inputs.\nAnswer (1-3):";
    assert!(is_cost_picker_prompt(sample));
    assert!(!is_cost_picker_prompt("something else"));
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
            seat_role: None,
            profile_id: None,
            account_id: None,
            kickoff: String::new(),
            fast: false,
            env: std::collections::HashMap::new(),
            intent: SpawnIntent::Legacy,
        })
        .expect_err("duplicate id must be refused before a process is spawned");
    assert!(err.reason.contains("already in use"), "{}", err.reason);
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
            seat_role: None,
            profile_id: None,
            account_id: None,
            kickoff: String::new(),
            fast: false,
            env: std::collections::HashMap::new(),
            intent: SpawnIntent::Legacy,
        })
        .expect_err("unknown harness fails after the id is reserved");
    assert!(err.reason.contains("unknown harness"), "{}", err.reason);
    assert_eq!(err.status, 500);
    assert_eq!(err.code, "");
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
        kill_child_tree(&rejected.child, Instant::now() + Duration::from_secs(1))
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
fn concurrent_registered_starts_admit_one_process_and_share_the_committed_id() {
    with_temp_data_dir(|_| {
        let root = temp_seat_root("concurrent");
        let cwd = root.to_string_lossy().into_owned();
        let admission = seat_admission(&cwd, "atlas-w1", &cwd);
        let sup = PtySupervisor::default();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let sup_a = sup.clone();
        let sup_b = sup.clone();
        let adm_a = admission.clone();
        let adm_b = admission.clone();
        let cwd_a = cwd.clone();
        let cwd_b = cwd.clone();
        let barrier_a = std::sync::Arc::clone(&barrier);
        let barrier_b = std::sync::Arc::clone(&barrier);
        let handle_a = std::thread::spawn(move || {
            barrier_a.wait();
            spawn_registered(&sup_a, "seat-first", &cwd_a, "model-a", &adm_a)
        });
        let handle_b = std::thread::spawn(move || {
            barrier_b.wait();
            spawn_registered(&sup_b, "seat-second", &cwd_b, "model-b", &adm_b)
        });
        let a = registered(handle_a.join().expect("thread a"));
        let b = registered(handle_b.join().expect("thread b"));

        assert_eq!(live_session_count(&sup), 1, "exactly one process was admitted");
        let (winner, loser) = if a.reused { (b.clone(), a.clone()) } else { (a.clone(), b.clone()) };
        assert!(!winner.reused, "one start created the process");
        assert!(loser.reused, "the concurrent loser reused the winner");
        assert_eq!(loser.id, winner.id, "both answers name the committed session");
        assert_eq!(loser.generation, winner.generation);
        assert_eq!(loser.registered_seat, winner.registered_seat);

        // A follow-up request returns the committed winner untouched.
        let follow = registered(spawn_registered(&sup, "seat-third", &cwd, "model-c", &admission));
        assert!(follow.reused);
        assert_eq!(follow.id, winner.id);
        sup.close_session(&winner.id).expect("close the winner");
        let _ = std::fs::remove_dir_all(&root);
    });
}

#[test]
fn registered_reuse_echoes_the_winner_launch_and_ownership_not_the_loser() {
    with_temp_data_dir(|_| {
        let root = temp_seat_root("reuse-echo");
        let cwd = root.to_string_lossy().into_owned();
        let admission = seat_admission(&cwd, "atlas-w1", &cwd);
        let sup = PtySupervisor::default();
        let created = registered(spawn_registered(&sup, "seat-a", &cwd, "model-winner", &admission));
        assert!(!created.reused);
        assert_eq!(created.launch.model, "model-winner");
        assert_eq!(created.launch.effort, "high");
        assert_eq!(created.launch.harness, "cmd");
        assert_eq!(created.launch.folder, cwd);
        assert_eq!(created.registered_seat.seat_id, "atlas-w1");

        claim(&sup, &created.id, "viewer-a").expect("viewer-a owns the created seat");
        let owner_before = sup.owner_of(&created.id);
        let generation_before = sup.session_generation_wire(&created.id);

        // A losing request with a different model, effort and identity.
        let losing = sup.spawn_session(SpawnSessionRequest {
            id: "seat-b".to_string(),
            program: "cmd".to_string(),
            cwd: cwd.clone(),
            model: "model-loser".to_string(),
            effort: "low".to_string(),
            permission_mode: "plan".to_string(),
            resume: String::new(),
            rows: 30,
            cols: 100,
            seat_role: Some("coder".to_string()),
            profile_id: Some("profile-loser".to_string()),
            account_id: Some("account-loser".to_string()),
            kickoff: String::new(),
            fast: true,
            env: std::collections::HashMap::new(),
            intent: SpawnIntent::Registered(admission.clone()),
        });
        let reused = registered(losing);
        assert!(reused.reused);
        assert_eq!(reused.id, created.id);
        assert_eq!(reused.generation, created.generation);
        // The winner's stored launch wins on every field.
        assert_eq!(reused.launch.model, "model-winner");
        assert_eq!(reused.launch.effort, "high");
        assert_eq!(reused.launch.permission_mode, "default");
        assert!(!reused.launch.fast);
        assert_eq!(reused.launch.profile_id, None);
        assert_eq!(reused.launch.account_id, None);
        assert_eq!(reused.launch.seat_role, None);
        assert_eq!(reused.launch, created.launch);
        // Ownership and generation are untouched by reuse, and no second
        // resurrection row appears for the losing id.
        assert_eq!(sup.owner_of(&created.id), owner_before);
        assert_eq!(sup.session_generation_wire(&created.id), generation_before);
        assert_eq!(live_session_count(&sup), 1);
        assert_eq!(manifest_ids(), vec![created.id.clone()]);
        sup.close_session(&created.id).expect("close");
        let _ = std::fs::remove_dir_all(&root);
    });
}

#[test]
fn registered_seat_key_uses_the_registry_folder_component() {
    with_temp_data_dir(|_| {
        let root = temp_seat_root("key-forms");
        let cwd = root.to_string_lossy().into_owned();
        // Equivalent slash/uppercased spellings of the same registered
        // project folder resolve to one seat key (same seat id).
        let plain = seat_admission(&cwd, "atlas-w1", &cwd);
        let equivalent = seat_admission(
            &cwd.replace('\\', "/").to_uppercase(),
            "atlas-w1",
            &cwd.replace('\\', "/"),
        );
        let sup = PtySupervisor::default();
        let first = registered(spawn_registered(&sup, "k-a", &cwd, "m", &plain));
        let second = registered(spawn_registered(&sup, "k-b", &cwd, "m", &equivalent));
        assert_eq!(second.id, first.id);
        assert!(second.reused);
        // The wire carries the registered spelling of the winning row.
        assert_eq!(second.registered_seat.project_folder, cwd);
        // A different project folder with the same seat id is a different
        // seat (the registry keeps worker ids globally unique, so a valid
        // registry never exercises this — the key must still discriminate).
        let other_project = seat_admission(
            &root.parent().unwrap().to_string_lossy(),
            "atlas-w1",
            &cwd,
        );
        let third = registered(spawn_registered(&sup, "k-c", &cwd, "m", &other_project));
        assert_ne!(third.id, first.id);
        assert!(!third.reused);
        assert_eq!(live_session_count(&sup), 2);
        sup.close_session(&first.id).expect("close first");
        sup.close_session(&third.id).expect("close third");
        let _ = std::fs::remove_dir_all(&root);
    });
}

#[test]
fn exited_generation_in_the_finisher_gap_is_not_a_successful_reuse() {
    with_temp_data_dir(|_| {
        let root = temp_seat_root("finisher-gap");
        let cwd = root.to_string_lossy().into_owned();
        let admission = seat_admission(&cwd, "atlas-w1", &cwd);
        let sup = PtySupervisor::default();
        let created = registered(spawn_registered(&sup, "gap-seat", &cwd, "m", &admission));

        // Reproduce the finisher gap exactly: the generation is sealed and
        // marked exited, while the manifest pruning and claim release that
        // `finish_generation` performs afterwards have not run yet.
        let generation = lookup_generation(sup.sessions.as_ref(), &created.id)
            .expect("the winning session is live");
        assert!(seal_and_finish(&generation, &created.id, &NoopEventSink));

        let err = spawn_registered(&sup, "gap-loser", &cwd, "m", &admission)
            .expect_err("an exited generation is never a successful live reuse");
        assert_eq!((err.status, err.code), (409, CODE_SEAT_CLOSING));
        let tracked = sup
            .sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .live
            .len();
        assert_eq!(tracked, 1, "no second process admitted");

        // The finisher's continuation (claim release) makes the seat
        // admissible again, exactly as production does microseconds later.
        release_seat_claim_if_matching(sup.sessions.as_ref(), &created.id, &generation);
        let fresh = registered(spawn_registered(&sup, "gap-fresh", &cwd, "m", &admission));
        assert!(!fresh.reused, "the freed seat starts a new generation");
        assert_ne!(fresh.id, created.id);
        sup.close_session(&fresh.id).expect("close");
        sup.close_session(&created.id).expect("close the gap session's real child");
        let _ = std::fs::remove_dir_all(&root);
    });
}

#[test]
fn pty_factory_failures_roll_back_the_reservation_and_seat_claim_without_orphans() {
    with_temp_data_dir(|_| {
        let root = temp_seat_root("factory-fault");
        let cwd = root.to_string_lossy().into_owned();
        let admission = seat_admission(&cwd, "atlas-w1", &cwd);
        let sup = PtySupervisor::default();
        let faults = [
            (PTY_FAULT_OPENPTY, "openpty"),
            (PTY_FAULT_CLONE_READER, "clone reader"),
            (PTY_FAULT_TAKE_WRITER, "take writer"),
            (PTY_FAULT_SPAWN, "spawn"),
        ];
        for (step, label) in faults {
            let _fault = PtyFactoryFaultGuard::arm(step);
            let err = spawn_registered(&sup, &format!("fault-{step}"), &cwd, "m", &admission)
                .expect_err("the injected factory fault fails the start");
            assert_eq!(err.status, 500, "{label}");
            assert!(err.code.is_empty(), "{label}");
            assert!(err.reason.contains(label), "{}: {}", label, err.reason);
            assert_eq!(live_session_count(&sup), 0, "{label}: no session survived");
            assert!(
                sup.reserve_session_id(&format!("fault-{step}")).is_ok(),
                "{label}: the reservation rolled back"
            );
            // The guard's drop disarms the fault; the seat claim rolled
            // back with it and the same seat starts cleanly.
            drop(_fault);
            let fresh = registered(spawn_registered(&sup, &format!("after-{step}"), &cwd, "m", &admission));
            assert!(!fresh.reused, "{label}: the seat was free again");
            sup.close_session(&fresh.id).expect("close");
        }
        let _ = std::fs::remove_dir_all(&root);
    });
}

#[test]
fn factory_faults_never_cross_threads() {
    with_temp_data_dir(|_| {
        let root = temp_seat_root("fault-isolation");
        let cwd = root.to_string_lossy().into_owned();
        let admission = seat_admission(&cwd, "atlas-w1", &cwd);
        let sup = PtySupervisor::default();
        // Armed on this thread for this caller only.
        let _fault = PtyFactoryFaultGuard::arm(PTY_FAULT_OPENPTY);
        let err = spawn_registered(&sup, "local-blocked", &cwd, "m", &admission)
            .expect_err("the fault applies to starts on the arming thread");
        assert!(err.reason.contains("openpty"), "{}", err.reason);

        // A start on another thread must not observe the fault.
        let sup_other = sup.clone();
        let adm_other = admission.clone();
        let cwd_other = cwd.clone();
        let other = std::thread::spawn(move || {
            let created = registered(spawn_registered(&sup_other, "other-thread", &cwd_other, "m", &adm_other));
            sup_other.close_session(&created.id).expect("close on the other thread");
        });
        other.join().expect("the other thread's start succeeded");

        // Still armed here until the guard drops, then this thread too.
        let err = spawn_registered(&sup, "local-blocked-2", &cwd, "m", &admission)
            .expect_err("the fault persists on the arming thread");
        assert!(err.reason.contains("openpty"), "{}", err.reason);
        drop(_fault);
        let fresh = registered(spawn_registered(&sup, "local-after", &cwd, "m", &admission));
        assert!(!fresh.reused);
        sup.close_session(&fresh.id).expect("close");
        let _ = std::fs::remove_dir_all(&root);
    });
}

#[test]
fn factory_fault_guard_restores_on_unwind() {
    with_temp_data_dir(|_| {
        let root = temp_seat_root("fault-unwind");
        let cwd = root.to_string_lossy().into_owned();
        let admission = seat_admission(&cwd, "atlas-w1", &cwd);
        let sup = PtySupervisor::default();
        let previous_hook = std::panic::take_hook();
        std::panic::set_hook(Box::new(|_| {}));
        let unwound = std::panic::catch_unwind(|| {
            let _fault = PtyFactoryFaultGuard::arm(PTY_FAULT_SPAWN);
            panic!("unwind inside the guarded fault scope");
        });
        std::panic::set_hook(previous_hook);
        assert!(unwound.is_err(), "the closure unwound");

        // The guard's Drop ran during the unwind: this thread's next
        // start reaches the real factory boundary and succeeds.
        let fresh = registered(spawn_registered(&sup, "after-unwind", &cwd, "m", &admission));
        assert!(!fresh.reused, "the fault was restored on unwind");
        sup.close_session(&fresh.id).expect("close");
        let _ = std::fs::remove_dir_all(&root);
    });
}

#[test]
fn seat_start_in_progress_is_typed_when_a_pending_reservation_holds_the_seat() {
    with_temp_data_dir(|_| {
        let root = temp_seat_root("in-progress");
        let cwd = root.to_string_lossy().into_owned();
        let admission = seat_admission(&cwd, "atlas-w1", &cwd);
        let sup = PtySupervisor::default();
        let _held = match sup
            .admit_registered_seat("inprogress-holder", &admission)
            .expect("reserve the seat")
        {
            SeatAdmission::Reserved(reservation) => reservation,
            SeatAdmission::Reuse(_) => panic!("nothing is live yet"),
        };
        // The bounded wait expires and the caller gets the typed conflict.
        let err = spawn_registered(&sup, "inprogress-loser", &cwd, "m", &admission)
            .expect_err("a pending reservation does not admit a second spawn");
        assert_eq!(err.status, 409);
        assert_eq!(err.code, CODE_SEAT_START_IN_PROGRESS);
        assert_eq!(live_session_count(&sup), 0, "no process was spawned");
        drop(_held);
        let created = registered(spawn_registered(&sup, "inprogress-after", &cwd, "m", &admission));
        assert!(!created.reused);
        sup.close_session(&created.id).expect("close");
        let _ = std::fs::remove_dir_all(&root);
    });
}

#[test]
fn live_legacy_session_conflicts_but_freeform_and_dead_legacy_do_not() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        let legacy_root = temp_seat_root("legacy-live");
        let legacy_cwd = legacy_root.to_string_lossy().into_owned();
        let admission = seat_admission(&legacy_cwd, "atlas-w1", &legacy_cwd);

        insert_meta_session(&sup, "old-tile", "cmd", &legacy_cwd, "", None);
        let err = spawn_registered(&sup, "seat-x", &legacy_cwd, "m", &admission)
            .expect_err("a live legacy session at the worker folder blocks the seat");
        assert_eq!((err.status, err.code), (409, CODE_SEAT_LEGACY_CONFLICT));
        assert_eq!(live_session_count(&sup), 1, "no spawn happened");

        // Once the legacy session is finished, the seat is startable.
        #[derive(Debug)]
        struct ExitedChild;
        impl portable_pty::ChildKiller for ExitedChild {
            fn kill(&mut self) -> std::io::Result<()> {
                Ok(())
            }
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
            fn process_id(&self) -> Option<u32> {
                None
            }
            #[cfg(windows)]
            fn as_raw_handle(&self) -> Option<std::os::windows::io::RawHandle> {
                None
            }
        }
        sup.replace_child_for_test("old-tile", Box::new(ExitedChild));
        handle_session_exit("old-tile", sup.sessions.as_ref(), &NoopEventSink);
        let created = registered(spawn_registered(&sup, "seat-y", &legacy_cwd, "m", &admission));
        assert!(!created.reused);
        sup.close_session(&created.id).expect("close");

        // An explicit freeform terminal in the same cwd never conflicts.
        let free_root = temp_seat_root("freeform-coexist");
        let free_cwd = free_root.to_string_lossy().into_owned();
        let free_admission = seat_admission(&free_cwd, "atlas-w1", &free_cwd);
        let freeform = sup
            .spawn_session(SpawnSessionRequest {
                id: "free-1".to_string(),
                program: "cmd".to_string(),
                cwd: free_cwd.clone(),
                model: String::new(),
                effort: String::new(),
                permission_mode: String::new(),
                resume: String::new(),
                rows: 24,
                cols: 80,
                seat_role: None,
                profile_id: None,
                account_id: None,
                kickoff: String::new(),
                fast: false,
                env: std::collections::HashMap::new(),
                intent: SpawnIntent::Freeform,
            })
            .expect("freeform start");
        assert_eq!(freeform, StartOutcome::Plain("free-1".to_string()));
        let seat = registered(spawn_registered(&sup, "seat-z", &free_cwd, "m", &free_admission));
        assert!(!seat.reused, "explicit freeform never conflicts with the seat");
        assert_eq!(live_session_count(&sup), 2);
        sup.close_session("free-1").expect("close freeform");
        sup.close_session(&seat.id).expect("close seat");
        let _ = std::fs::remove_dir_all(&legacy_root);
        let _ = std::fs::remove_dir_all(&free_root);
    });
}

#[test]
fn spawn_failure_releases_the_seat_claim() {
    with_temp_data_dir(|_| {
        let root = temp_seat_root("spawn-fail");
        let cwd = root.to_string_lossy().into_owned();
        let admission = seat_admission(&cwd, "atlas-w1", &cwd);
        let sup = PtySupervisor::default();
        // An invalid program fails after the id and the seat key are
        // reserved; the RAII reservation must roll both back. (A failing
        // openpty/spawn takes the identical `?` path out of spawn.)
        let err = sup
            .spawn_session(SpawnSessionRequest {
                id: "doomed".to_string(),
                program: "not-a-harness".to_string(),
                cwd: cwd.clone(),
                model: "m".to_string(),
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
            .expect_err("the reservation rolls back on spawn failure");
        assert_eq!(err.status, 500, "spawn failures keep the plain envelope");
        assert!(err.code.is_empty());
        assert_eq!(live_session_count(&sup), 0);
        assert!(
            sup.reserve_session_id("doomed").is_ok(),
            "the reservation rolled back with the claim"
        );

        // The seat is immediately startable again in the same folder.
        let fresh = registered(spawn_registered(&sup, "retry", &cwd, "m", &admission));
        assert!(!fresh.reused);
        sup.close_session(&fresh.id).expect("close");
        let _ = std::fs::remove_dir_all(&root);
    });
}

#[test]
fn registered_and_freeform_metadata_round_trip_and_legacy_rows_stay_legacy() {
    with_temp_data_dir(|dir| {
        let root = temp_seat_root("metadata");
        let project = root.join("Atlas");
        let seat_folder = root.join("Atlas-w1");
        std::fs::create_dir_all(&seat_folder).unwrap();
        let project_str = project.to_string_lossy().into_owned();
        let seat_cwd = seat_folder.to_string_lossy().into_owned();
        let admission = seat_admission(&project_str, "atlas-w1", &seat_cwd);
        let sup = PtySupervisor::default();

        let created = registered(spawn_registered(&sup, "meta-seat", &seat_cwd, "m1", &admission));
        let freeform = sup
            .spawn_session(SpawnSessionRequest {
                id: "meta-free".to_string(),
                program: "cmd".to_string(),
                cwd: seat_cwd.clone(),
                model: String::new(),
                effort: String::new(),
                permission_mode: String::new(),
                resume: String::new(),
                rows: 24,
                cols: 80,
                seat_role: None,
                profile_id: None,
                account_id: None,
                kickoff: String::new(),
                fast: false,
                env: std::collections::HashMap::new(),
                intent: SpawnIntent::Freeform,
            })
            .expect("freeform start")
            .into_id();

        let manifest = read_sessions_manifest();
        let seat_row = manifest.iter().find(|e| e.id == created.id).expect("seat row");
        assert_eq!(
            seat_row.registered_seat,
            Some(RegisteredSeatWire {
                project_folder: project_str.clone(),
                seat_id: "atlas-w1".to_string()
            })
        );
        assert_eq!(seat_row.terminal_kind, None);
        assert!(seat_row.generation.as_deref().is_some_and(|g| !g.is_empty()));
        assert_eq!(seat_row.launch.as_ref().unwrap().model, "m1");
        assert_eq!(seat_row.launch.as_ref().unwrap().effort, "high");
        let free_row = manifest.iter().find(|e| e.id == freeform).expect("freeform row");
        assert_eq!(free_row.registered_seat, None);
        assert_eq!(free_row.terminal_kind.as_deref(), Some("freeform"));

        // A restoration request (new id, same seat) cannot create a second
        // process: it reuses the committed winner.
        let restored = registered(spawn_registered(&sup, "meta-restore", &seat_cwd, "m2", &admission));
        assert!(restored.reused);
        assert_eq!(restored.id, created.id);
        assert_eq!(live_session_count(&sup), 2, "the seat plus one freeform");

        // Old-format rows (no new fields) still load and stay ambiguous.
        std::fs::write(
            dir.join(SESSIONS_MANIFEST_FILE),
            serde_json::to_string(&vec![serde_json::json!({
                "id": "old-row", "harness": "claude", "folder": seat_cwd,
                "model": "opus", "seat_role": null, "profile_id": null, "account_id": null
            })])
            .unwrap(),
        )
        .unwrap();
        let rows = read_sessions_manifest();
        let old = rows.iter().find(|e| e.id == "old-row").expect("old row loads");
        assert_eq!(old.registered_seat, None, "legacy rows stay ambiguous");
        assert_eq!(old.terminal_kind, None);
        assert_eq!(old.generation, None);
        assert_eq!(old.launch, None);

        // The live list carries camelCase identity + generation + launch.
        let list = sup.list_sessions().unwrap();
        let seat_info = list.iter().find(|s| s.id == created.id).unwrap();
        assert_eq!(
            seat_info.registered_seat,
            Some(RegisteredSeatInfo {
                project_folder: project_str.clone(),
                seat_id: "atlas-w1".to_string()
            })
        );
        assert_eq!(seat_info.terminal_kind, None);
        assert_eq!(seat_info.generation.as_deref(), Some(created.generation.as_str()));
        assert_eq!(seat_info.launch.as_ref().unwrap().model, "m1");
        let free_info = list.iter().find(|s| s.id == freeform).unwrap();
        assert_eq!(free_info.terminal_kind.as_deref(), Some("freeform"));
        assert_eq!(free_info.registered_seat, None);

        sup.close_session(&created.id).expect("close seat");
        sup.close_session(&freeform).expect("close freeform");
        let _ = std::fs::remove_dir_all(&root);
    });
}
