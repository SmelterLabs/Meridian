use super::*;
use serde_json::{json, Value};
use super::auth::{constant_time_eq, parse_token_from_query, authorize_ws};
use super::misc_routes::{resolve_opencode_command};
use super::tiles_routes::{strip_ansi_chrome};
#[test]
fn strip_ansi_chrome_removes_escapes_and_keeps_text() {
    let raw = "\u{1b}[2K\u{1b}]0;window title\u{7}Hello\r\n\u{1b}[38;5;10mWorld\u{1b}[0m\n\u{1b}(B\u{1b}=done";
    assert_eq!(strip_ansi_chrome(raw), "Hello\nWorld\ndone\n");
}

#[test]
fn strip_ansi_chrome_collapses_blank_runs() {
    let raw = "a\n\n\n\n\nb\n";
    assert_eq!(strip_ansi_chrome(raw), "a\n\nb\n");
}

#[test]
fn strip_ansi_chrome_breaks_lines_on_cursor_repositioning() {
    // TUI repaint: two rows painted via CUP with no newlines at all
    let raw = "\u{1b}[5;10HFirst row text\u{1b}[6;10HSecond row text";
    assert_eq!(strip_ansi_chrome(raw), "First row text\nSecond row text\n");
}

#[test]
fn strip_ansi_chrome_dedupes_consecutive_repaint_lines() {
    let raw = "The same repainted paragraph line\n\u{1b}[2KThe same repainted paragraph line\nThe same repainted paragraph line\nnext line\n";
    assert_eq!(
        strip_ansi_chrome(raw),
        "The same repainted paragraph line\nnext line\n"
    );
    // short structural lines (markdown dividers etc.) are NOT deduped
    assert_eq!(strip_ansi_chrome("---\n---\n"), "---\n---\n");
}

fn json_body(body: &str) -> Value {
    serde_json::from_str(body).unwrap()
}
#[test]
fn opencode_models_command_refreshes_upstream_cache_on_cache_miss() {
    let command = resolve_opencode_command();
    let args: Vec<_> = command
        .get_args()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    assert_eq!(args.last().map(String::as_str), Some("--refresh"));
    assert!(args.iter().any(|arg| arg == "models"));
}
#[test]
fn route_send_unknown_tile_returns_404() {
    let sup = PtySupervisor::default();

    let (status, body, _) = route(
        &Method::Post,
        "/tiles/send",
        r#"{"id":"ghost","text":"hello","enter":true}"#,
        &sup,
    );

    assert_eq!(status, 404);
    assert_eq!(json_body(&body), json!({ "error": "no such tile" }));
}
#[test]
fn route_pty_start_unknown_harness_returns_error() {
    let sup = PtySupervisor::default();
    let registry = temp_seat_registry("unknown-harness", serde_json::json!([]));
    let (status, body, _) = route_with_registry(
        &Method::Post,
        "/pty/start",
        r#"{"id":"x","program":"calc.exe","cwd":"C:/tmp","model":"","effort":"","permission_mode":"","resume":"","rows":24,"cols":80,"kickoff":""}"#,
        &sup,
        Some(&registry),
    );
    assert_eq!(status, 500);
    let v = json_body(&body);
    let err = v.get("error").and_then(|e| e.as_str()).unwrap_or("");
    assert!(
        err.contains("unknown harness"),
        "expected unknown harness error, got {err:?}"
    );
}
#[test]
fn opencode_models_is_not_a_get_route() {
    let sup = PtySupervisor::default();
    let (status, body, _) = route(&Method::Get, "/opencode/models", "", &sup);
    assert_eq!(status, 400);
    assert_eq!(json_body(&body), json!({ "error": "unknown route" }));
}
#[test]
fn wildcard_address_is_not_an_allowed_browser_origin() {
    let origin = "http://0.0.0.0:8750";
    assert!(!is_allowed_cors_origin(origin, 8750));
    assert_eq!(
        authorize_ws_upgrade(true, Some(origin), None, Some("Bearer fixture"), "fixture"),
        WsUpgradeAuthorization::ForbiddenOrigin
    );
}
#[test]
fn authorize_loopback_requires_bearer() {
    assert!(!authorize(true, None, "secret"));
    assert!(!authorize(true, Some("Bearer wrong"), "secret"));
    assert!(authorize(true, Some("Bearer secret"), "secret"));
    assert!(!authorize(true, Some("Bearer secret"), ""));
}
#[test]
fn authorize_non_loopback_requires_correct_bearer() {
    assert!(!authorize(false, None, "secret"));
    assert!(!authorize(false, Some("Bearer wrong"), "secret"));
    assert!(!authorize(false, Some("secret"), "secret"));
    assert!(authorize(false, Some("Bearer secret"), "secret"));
    assert!(authorize(false, Some("  Bearer secret  "), "secret"));
}
#[test]
fn authorize_health_exemption_is_caller_side() {
    // /health is open via is_open_health — authorize itself requires the bearer on loopback too
    assert!(is_open_health(&Method::Get, "/health"));
    assert!(is_open_health(&Method::Get, "/health?x=1"));
    assert!(!is_open_health(&Method::Post, "/health"));
    assert!(!authorize(true, None, "secret"));
    assert!(!authorize(false, None, "secret"));
}
#[test]
fn constant_time_eq_validates_tokens_accurately() {
    assert!(constant_time_eq("secret123", "secret123"));
    assert!(!constant_time_eq("secret123", "secret124"));
    assert!(!constant_time_eq("secret123", "secret12"));
    assert!(!constant_time_eq("secret123", "secret1234"));
    assert!(!constant_time_eq("", "secret123"));

    let token = "tok_abc123xyz";
    assert!(authorize(false, Some("Bearer tok_abc123xyz"), token));
    assert!(!authorize(false, Some("Bearer tok_abc123xyZ"), token));
    assert!(!authorize(false, Some("Bearer tok_abc123xy"), token));
}
#[test]
fn parse_token_from_query_extracts_token() {
    assert_eq!(parse_token_from_query("token=secret123"), Some("secret123"));
    assert_eq!(
        parse_token_from_query("foo=bar&token=secret123&baz=1"),
        Some("secret123")
    );
    assert_eq!(parse_token_from_query("foo=bar"), None);
    assert_eq!(parse_token_from_query("token="), None);
}
#[test]
fn authorize_ws_validates_token_sources() {
    let token = "mydaemonsecret";
    // Loopback presents the same token as any other peer.
    assert!(!authorize_ws(true, None, None, token));
    assert!(!authorize_ws(true, Some("token=wrong"), None, token));
    assert!(authorize_ws(true, Some("token=mydaemonsecret"), None, token));
    assert!(authorize_ws(true, None, Some("Bearer mydaemonsecret"), token));

    // Non-loopback requires valid token via query param or Authorization header
    assert!(!authorize_ws(false, None, None, token));
    assert!(!authorize_ws(false, Some("token=wrongtoken"), None, token));
    assert!(!authorize_ws(false, None, Some("Bearer wrongtoken"), token));

    assert!(authorize_ws(
        false,
        Some("token=mydaemonsecret"),
        None,
        token
    ));
    assert!(authorize_ws(
        false,
        Some("foo=bar&token=mydaemonsecret"),
        None,
        token
    ));
    assert!(authorize_ws(
        false,
        None,
        Some("Bearer mydaemonsecret"),
        token
    ));
}
#[test]
fn authorize_ws_upgrade_allows_trusted_meridian_origin() {
    assert_eq!(
        authorize_ws_upgrade(
            true,
            Some("http://127.0.0.1:8750"),
            Some("token=mydaemonsecret"),
            None,
            "mydaemonsecret",
        ),
        WsUpgradeAuthorization::Allowed
    );
    assert_eq!(
        authorize_ws_upgrade(
            true,
            Some("http://127.0.0.1:8750"),
            None,
            None,
            "mydaemonsecret",
        ),
        WsUpgradeAuthorization::Unauthorized
    );
}
#[test]
fn authorize_ws_upgrade_rejects_hostile_origin_even_on_loopback() {
    assert_eq!(
        authorize_ws_upgrade(
            true,
            Some("https://evil.example"),
            None,
            None,
            "mydaemonsecret",
        ),
        WsUpgradeAuthorization::ForbiddenOrigin
    );
}
#[test]
fn authorize_ws_upgrade_allows_originless_internal_client() {
    assert_eq!(
        authorize_ws_upgrade(true, None, Some("token=mydaemonsecret"), None, "mydaemonsecret"),
        WsUpgradeAuthorization::Allowed
    );
    assert_eq!(
        authorize_ws_upgrade(true, None, None, None, "mydaemonsecret"),
        WsUpgradeAuthorization::Unauthorized
    );
}
#[test]
fn authorize_ws_upgrade_preserves_non_loopback_token_rules() {
    let origin = Some("http://localhost:8740");
    let token = "mydaemonsecret";

    assert_eq!(
        authorize_ws_upgrade(false, origin, Some("token=mydaemonsecret"), None, token),
        WsUpgradeAuthorization::Allowed
    );
    assert_eq!(
        authorize_ws_upgrade(false, origin, None, Some("Bearer mydaemonsecret"), token),
        WsUpgradeAuthorization::Allowed
    );
    assert_eq!(
        authorize_ws_upgrade(false, origin, Some("token=wrong"), None, token),
        WsUpgradeAuthorization::Unauthorized
    );
}
#[test]
fn is_allowed_daemon_host_accepts_loopback_only_rejects_missing_tailnet_and_evil() {
    assert!(!is_allowed_daemon_host(None));
    assert!(!is_allowed_daemon_host(Some("")));
    assert!(is_allowed_daemon_host(Some("localhost")));
    assert!(is_allowed_daemon_host(Some("localhost:8750")));
    assert!(is_allowed_daemon_host(Some("127.0.0.1:8750")));
    assert!(is_allowed_daemon_host(Some("[::1]")));
    assert!(is_allowed_daemon_host(Some("[::1]:8750")));
    // RT-7: the daemon binds loopback only; wildcard and tailnet Host names are refused.
    assert!(!is_allowed_daemon_host(Some("0.0.0.0")));
    assert!(!is_allowed_daemon_host(Some("0.0.0.0:8750")));
    assert!(!is_allowed_daemon_host(Some("machine.ts.net")));
    assert!(!is_allowed_daemon_host(Some("100.64.1.2:8750")));
    assert!(!is_allowed_daemon_host(Some("evil.example.com")));
    assert!(!is_allowed_daemon_host(Some("8.8.8.8")));
}
/// RT-8: the 5 s rail poll and the Bridge read session rows, never the replay buffers,
/// so a plain listing carries none; `?buffers=1` (grepscreen) still gets them.
#[test]
fn route_list_sessions_omits_buffers_unless_asked() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile-1", b"scrollback");

    let (status, body, _) = route(&Method::Get, "/pty/list_sessions", "", &sup);
    assert_eq!(status, 200, "{body}");
    let rows = json_body(&body);
    assert_eq!(rows.as_array().map(Vec::len), Some(1), "{rows}");
    assert_eq!(rows[0]["id"], json!("tile-1"));
    assert!(rows[0].get("bufferB64").is_none(), "no buffer by default: {rows}");

    let (status, body, _) =
        route(&Method::Get, "/pty/list_sessions?buffers=1", "", &sup);
    assert_eq!(status, 200, "{body}");
    let rows = json_body(&body);
    assert_eq!(rows[0]["bufferB64"], json!("c2Nyb2xsYmFjaw=="), "{rows}");

    let (_, body, _) = route(&Method::Get, "/pty/list_sessions?buffers=0", "", &sup);
    assert!(json_body(&body)[0].get("bufferB64").is_none());
}
#[test]
fn route_seats_resume_requires_params() {
    let sup = PtySupervisor::default();
    let (status, body, _) = route(
        &Method::Get,
        "/seats/resume",
        "",
        &sup,
    );
    assert_eq!(status, 400);
    assert_eq!(json_body(&body), json!({ "error": "missing folder" }));

    let (status2, body2, _) = route(
        &Method::Post,
        "/seats/resume",
        r#"{"folder":"C:/x"}"#,
        &sup,
    );
    assert_eq!(status2, 400);
    assert!(json_body(&body2).get("error").is_some());
}

#[test]
fn runtime_only_accepts_meridian_browser_origins() {
    for origin in [
        "http://localhost:8740",
        "http://127.0.0.1:8740",
        "http://localhost:8750",
    ] {
        assert!(is_allowed_cors_origin(origin, 8750));
    }
    for origin in [
        "http://localhost:8730",
        "http://localhost:1420",
        "https://evil.example",
    ] {
        assert!(!is_allowed_cors_origin(origin, 8750));
    }
}
#[test]
fn dashboard_and_app_proxy_routes_are_absent() {
    let supervisor = PtySupervisor::default();
    for path in [
        "/dashboard/snapshot",
        "/gpus",
        "/slack/dms",
        "/mail/action",
        "/relay/overview",
        "/notifier",
        "/clickup/daily-todo",
        "/",
    ] {
        let (status, _, _) = route(&Method::Get, path, "", &supervisor);
        assert_eq!(status, 400, "unexpected route: {path}");
    }
}

#[test]
fn retired_kanban_event_routes_answer_like_unknown_routes() {
    let supervisor = PtySupervisor::default();
    let body = r#"{"cardId":"c1","specialistId":"s1","column":"done","text":"t","steps":[{"specialistId":"s1"}]}"#;
    for path in [
        "/kanban/route",
        "/kanban/move",
        "/kanban/route-to",
        "/kanban/route-chain",
        "/kanban/amend",
        "/kanban/run",
        "/kanban/cancel",
    ] {
        let (status, _, effect) = route(&Method::Post, path, body, &supervisor);
        assert_eq!(status, 400, "retired route still served: {path}");
        assert!(matches!(effect, Effect::None), "retired route still emits: {path}");
    }
}

#[test]
fn retired_runtime_routes_return_unknown_without_side_effects() {
    let supervisor = PtySupervisor::default();
    for (method, path) in [
        (Method::Get, "/projects/workers"),
        (Method::Get, "/vault/search"),
        (Method::Get, "/desk/projects"),
        (Method::Post, "/desk/ensure"),
        (Method::Post, "/projects/fleet"),
        (Method::Post, "/projects/upsert"),
        (Method::Get, "/tiles"),
        (Method::Get, "/tiles/status"),
        (Method::Get, "/tiles/folder-status"),
        (Method::Get, "/mc/recents"),
        (Method::Post, "/mc/recents"),
        (Method::Get, "/kanban/board"),
        (Method::Get, "/artifacts"),
    ] {
        let (status, body, effect) = route(&method, path, "{}", &supervisor);
        assert_eq!(status, 400, "unexpected status for {method} {path}");
        assert_eq!(json_body(&body), json!({ "error": "unknown route" }), "{method} {path}");
        assert_eq!(effect, Effect::None, "{method} {path}");
    }
}

// --- F-E viewer ownership routes: claim/release/owner + write gates (RED) ---

fn claim_body(id: &str, viewer: &str, takeover: bool) -> String {
    serde_json::to_string(&serde_json::json!({
        "id": id,
        "viewer": viewer,
        "version": crate::pty::VIEWER_PROTOCOL_VERSION,
        "takeover": takeover,
    }))
    .expect("claim body")
}

struct TestCaptureWriter(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for TestCaptureWriter {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn assert_submit_restart_does_not_write_enter(owned_again: bool) {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    sup.claim_owner("tile", "viewer-a", Some(crate::pty::VIEWER_PROTOCOL_VERSION), false)
        .expect("viewer-a owns original session");
    let old_bytes = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    sup.replace_writer_for_test("tile", Box::new(TestCaptureWriter(old_bytes.clone())));
    sup.set_last_output_ms_for_test("tile", crate::pty::now_ms());

    let route_sup = sup.clone();
    let body = json!({
        "id": "tile",
        "text": "queue this",
        "viewer": "viewer-a",
        "viewer_version": crate::pty::VIEWER_PROTOCOL_VERSION,
    })
    .to_string();
    let (delay_started_tx, delay_started_rx) = std::sync::mpsc::channel();
    let (resume_delay_tx, resume_delay_rx) = std::sync::mpsc::channel();
    let (route_tx, route_rx) = std::sync::mpsc::channel();
    let route_thread = std::thread::spawn(move || {
        let pause = move |millis| {
            if millis == super::FIRST_ENTER_DELAY_MS {
                delay_started_tx.send(millis).unwrap();
                resume_delay_rx.recv().unwrap();
            }
        };
        let result = super::route_with_pause(
            &Method::Post,
            "/pty/send_submit",
            &body,
            &route_sup,
            None,
            pause,
        );
        route_tx.send(result).unwrap();
    });
    assert_eq!(
        delay_started_rx.recv_timeout(std::time::Duration::from_secs(1)).unwrap(),
        super::FIRST_ENTER_DELAY_MS,
        "the request is paused at its delayed Enter"
    );
    assert_eq!(
        *old_bytes.lock().unwrap(),
        b"queue this",
        "the busy path wrote the text chunk and has not written Enter"
    );

    sup.close_session("tile").expect("close test session");
    sup.insert_test_session("tile", b"new-session");
    let new_bytes = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    sup.replace_writer_for_test("tile", Box::new(TestCaptureWriter(new_bytes.clone())));
    if owned_again {
        sup.claim_owner("tile", "viewer-a", Some(crate::pty::VIEWER_PROTOCOL_VERSION), false)
            .expect("viewer-a reclaims restarted session");
    }
    resume_delay_tx.send(()).unwrap();
    let (status, response, _) = route_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("submit route returned after the delayed Enter");
    route_thread.join().unwrap();

    assert_eq!(status, 500, "the captured lease is rejected for the new generation: {response}");
    assert!(
        json_body(&response)["error"].as_str().unwrap_or("").contains("restarted"),
        "the refusal explains that the PTY generation changed: {response}"
    );
    assert!(
        new_bytes.lock().unwrap().is_empty(),
        "the delayed Enter must not land in the restarted PTY"
    );
    assert_eq!(
        sup.owner_of("tile").unwrap().owner.as_deref(),
        if owned_again { Some("viewer-a") } else { None },
        "the rejected Enter does not adopt or change ownership"
    );
}

#[test]
fn send_submit_idle_path_does_not_enter_restarted_session() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    sup.claim_owner("tile", "viewer-a", Some(crate::pty::VIEWER_PROTOCOL_VERSION), false)
        .expect("viewer-a owns original session");
    let old_bytes = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    sup.replace_writer_for_test("tile", Box::new(TestCaptureWriter(old_bytes.clone())));

    let route_sup = sup.clone();
    let body = json!({
        "id": "tile",
        "text": "queue this",
        "viewer": "viewer-a",
        "viewer_version": crate::pty::VIEWER_PROTOCOL_VERSION,
    })
    .to_string();
    let (delay_started_tx, delay_started_rx) = std::sync::mpsc::channel();
    let (resume_delay_tx, resume_delay_rx) = std::sync::mpsc::channel();
    let (route_tx, route_rx) = std::sync::mpsc::channel();
    let route_thread = std::thread::spawn(move || {
        let pause = move |millis| {
            if millis == super::FIRST_ENTER_DELAY_MS {
                delay_started_tx.send(millis).unwrap();
                resume_delay_rx.recv().unwrap();
            }
        };
        let result = super::route_with_pause(
            &Method::Post,
            "/pty/send_submit",
            &body,
            &route_sup,
            None,
            pause,
        );
        route_tx.send(result).unwrap();
    });
    assert_eq!(
        delay_started_rx.recv_timeout(std::time::Duration::from_secs(1)).unwrap(),
        super::FIRST_ENTER_DELAY_MS,
        "the request is paused at its delayed Enter"
    );
    assert_eq!(
        *old_bytes.lock().unwrap(),
        b"queue this\x1b",
        "the idle path wrote text and Escape before its delayed Enter"
    );

    sup.close_session("tile").expect("close test session");
    sup.insert_test_session("tile", b"new-session");
    let new_bytes = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    sup.replace_writer_for_test("tile", Box::new(TestCaptureWriter(new_bytes.clone())));
    sup.claim_owner("tile", "viewer-a", Some(crate::pty::VIEWER_PROTOCOL_VERSION), false)
        .expect("viewer-a reclaims restarted session");
    resume_delay_tx.send(()).unwrap();
    let (status, _, _) = route_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("submit route returned after the delayed Enter");
    route_thread.join().unwrap();

    assert_eq!(status, 200, "the rest of the delayed sequence is best effort");
    assert!(
        new_bytes.lock().unwrap().is_empty(),
        "neither delayed Enter may land in the restarted PTY"
    );
    assert_eq!(sup.owner_of("tile").unwrap().owner.as_deref(), Some("viewer-a"));
}

#[test]
fn send_submit_does_not_enter_restarted_unowned_session() {
    assert_submit_restart_does_not_write_enter(false);
}

#[test]
fn send_submit_does_not_enter_restarted_session_reowned_by_same_viewer() {
    assert_submit_restart_does_not_write_enter(true);
}

/// First kill is denied and the child keeps running; the next one works.
#[derive(Debug)]
struct DenyFirstKill {
    kills: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    exited: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl portable_pty::ChildKiller for DenyFirstKill {
    fn kill(&mut self) -> std::io::Result<()> {
        use std::sync::atomic::Ordering;
        if self.kills.fetch_add(1, Ordering::SeqCst) == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "access is denied",
            ));
        }
        self.exited.store(true, Ordering::SeqCst);
        Ok(())
    }

    fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
        Box::new(Self {
            kills: self.kills.clone(),
            exited: self.exited.clone(),
        })
    }
}

impl portable_pty::Child for DenyFirstKill {
    fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
        Ok(self
            .exited
            .load(std::sync::atomic::Ordering::SeqCst)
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

#[test]
fn pty_close_reports_a_surviving_child_then_succeeds_on_retry() {
    let id = format!("close-route-{}", std::process::id());
    let sup = PtySupervisor::default();
    sup.set_close_deadline_for_test(std::time::Duration::from_secs(2));
    sup.insert_test_session(&id, b"");
    let kills = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    sup.replace_child_for_test(
        &id,
        Box::new(DenyFirstKill {
            kills: kills.clone(),
            exited: Default::default(),
        }),
    );
    let body = json!({ "id": id }).to_string();

    let (status, response, _) = route(&Method::Post, "/pty/close", &body, &sup);
    assert_eq!(status, 500, "a running child after a denied kill is a failure: {response}");
    let failure = json_body(&response);
    assert_eq!(failure["code"], "close_failed");
    assert!(
        failure["error"].as_str().unwrap_or("").contains("access is denied"),
        "{response}"
    );
    assert!(sup.session_generation(&id).is_some(), "the process stays tracked");

    let (status, response, _) = route(&Method::Post, "/pty/close", &body, &sup);
    assert_eq!(status, 200, "{response}");
    assert_eq!(json_body(&response), json!({ "ok": true }));
    assert_eq!(kills.load(std::sync::atomic::Ordering::SeqCst), 2);
    assert!(sup.session_generation(&id).is_none());

    let (status, response, _) = route(&Method::Post, "/pty/close", &body, &sup);
    assert_eq!((status, json_body(&response)), (200, json!({ "ok": true })), "idempotent");
}

fn owner_emit_payload(effect: &Effect) -> serde_json::Value {
    match effect {
        Effect::Emit { event, payload } => {
            assert_eq!(event, "pty:owner");
            payload.clone()
        }
        other => panic!("expected an ownership broadcast, got {other:?}"),
    }
}

#[test]
fn route_claim_assigns_owner_and_broadcasts_the_change() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let (status, body, effect) = route(
        &Method::Post,
        "/pty/claim",
        &claim_body("tile", "viewer-a", false),
        &sup,
    );
    assert_eq!(status, 200);
    let v = json_body(&body);
    assert_eq!(v.get("ok"), Some(&json!(true)));
    assert_eq!(v.get("owner"), Some(&json!("viewer-a")));
    assert_eq!(
        v.get("version"),
        Some(&json!(crate::pty::VIEWER_PROTOCOL_VERSION))
    );
    let payload = owner_emit_payload(&effect);
    assert_eq!(payload.get("id"), Some(&json!("tile")));
    assert_eq!(payload.get("owner"), Some(&json!("viewer-a")));
    // Idempotent re-claim by the holder: still 200, no new epoch required.
    let (again, _, _) = route(
        &Method::Post,
        "/pty/claim",
        &claim_body("tile", "viewer-a", false),
        &sup,
    );
    assert_eq!(again, 200);
}

#[test]
fn route_claim_conflict_reports_holder_and_epoch() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let (first, _, _) = route(
        &Method::Post,
        "/pty/claim",
        &claim_body("tile", "viewer-a", false),
        &sup,
    );
    assert_eq!(first, 200);
    let (status, body, effect) = route(
        &Method::Post,
        "/pty/claim",
        &claim_body("tile", "viewer-b", false),
        &sup,
    );
    assert_eq!(status, 409);
    let v = json_body(&body);
    assert_eq!(v.get("code"), Some(&json!("owner_conflict")));
    assert_eq!(v.get("owner"), Some(&json!("viewer-a")));
    assert!(v.get("epoch").and_then(|e| e.as_u64()).is_some());
    assert!(
        v.get("error")
            .and_then(|e| e.as_str())
            .is_some_and(|e| e.contains("viewer-a")),
        "conflict names the holder: {v}"
    );
    assert_eq!(effect, Effect::None, "a refused claim broadcasts nothing");
}

#[test]
fn route_takeover_transfers_and_emits() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let (_, first_body, _) = route(
        &Method::Post,
        "/pty/claim",
        &claim_body("tile", "viewer-a", false),
        &sup,
    );
    let first_epoch = json_body(&first_body)
        .get("epoch")
        .and_then(|e| e.as_u64())
        .expect("epoch");
    let (status, body, effect) = route(
        &Method::Post,
        "/pty/claim",
        &claim_body("tile", "viewer-b", true),
        &sup,
    );
    assert_eq!(status, 200);
    let v = json_body(&body);
    assert_eq!(v.get("owner"), Some(&json!("viewer-b")));
    let epoch = v.get("epoch").and_then(|e| e.as_u64()).expect("epoch");
    assert!(epoch > first_epoch);
    let payload = owner_emit_payload(&effect);
    assert_eq!(payload.get("owner"), Some(&json!("viewer-b")));
    assert_eq!(payload.get("epoch"), Some(&json!(epoch)));
}

#[test]
fn route_release_frees_the_seat_and_emits() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let (first, _, _) = route(
        &Method::Post,
        "/pty/claim",
        &claim_body("tile", "viewer-a", false),
        &sup,
    );
    assert_eq!(first, 200);
    let (status, body, effect) = route(
        &Method::Post,
        "/pty/release",
        r#"{"id":"tile","viewer":"viewer-a"}"#,
        &sup,
    );
    assert_eq!(status, 200);
    assert_eq!(json_body(&body).get("owner"), Some(&json!(Value::Null)));
    let payload = owner_emit_payload(&effect);
    assert_eq!(payload.get("owner"), Some(&json!(Value::Null)));
    // A stranger's release is a no-op success that frees nobody.
    let (second, _, _) = route(
        &Method::Post,
        "/pty/claim",
        &claim_body("tile", "viewer-a", false),
        &sup,
    );
    assert_eq!(second, 200);
    let (status, _, _) = route(
        &Method::Post,
        "/pty/release",
        r#"{"id":"tile","viewer":"viewer-b"}"#,
        &sup,
    );
    assert_eq!(status, 200);
    let (_, owner_body, _) = route(&Method::Get, "/pty/owner?id=tile", "", &sup);
    assert_eq!(json_body(&owner_body).get("owner"), Some(&json!("viewer-a")));
}

#[test]
fn route_owner_reports_state_and_version() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let (status, body, _) =
        route(&Method::Get, "/pty/owner?id=tile", "", &sup);
    assert_eq!(status, 200);
    let v = json_body(&body);
    assert_eq!(v.get("owner"), Some(&json!(Value::Null)));
    assert_eq!(
        v.get("version"),
        Some(&json!(crate::pty::VIEWER_PROTOCOL_VERSION))
    );
    let (missing, _, _) =
        route(&Method::Get, "/pty/owner?id=ghost", "", &sup);
    assert_eq!(missing, 404);
}

#[test]
fn route_claim_version_mismatch_is_a_clear_400() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let body = serde_json::to_string(&json!({
        "id": "tile",
        "viewer": "viewer-a",
        "version": crate::pty::VIEWER_PROTOCOL_VERSION + 7,
    }))
    .expect("body");
    let (status, text, _) = route(&Method::Post, "/pty/claim", &body, &sup);
    assert_eq!(status, 400);
    let v = json_body(&text);
    assert_eq!(v.get("code"), Some(&json!("version_mismatch")));
    assert!(
        v.get("error")
            .and_then(|e| e.as_str())
            .is_some_and(|e| e.contains(&crate::pty::VIEWER_PROTOCOL_VERSION.to_string())),
        "mismatch names the supported version: {v}"
    );
}

#[test]
fn route_claim_without_version_is_refused() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let (status, text, _) = route(
        &Method::Post,
        "/pty/claim",
        r#"{"id":"tile","viewer":"viewer-a"}"#,
        &sup,
    );
    assert_eq!(status, 409);
    let body = json_body(&text);
    assert_eq!(body.get("code"), Some(&json!("viewer_version_required")));
    assert!(body.get("error").and_then(Value::as_str).unwrap().contains("version"));
    assert_eq!(sup.owner_of("tile").and_then(|state| state.owner), None);
}

#[test]
fn route_write_and_resize_from_an_observer_are_rejected() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let (first, _, _) = route(
        &Method::Post,
        "/pty/claim",
        &claim_body("tile", "viewer-a", false),
        &sup,
    );
    assert_eq!(first, 200);
    let (status, body, _) = route(
        &Method::Post,
        "/pty/write",
        &format!(r#"{{"id":"tile","data":"x","viewer":"viewer-b","viewer_version":{}}}"#, crate::pty::VIEWER_PROTOCOL_VERSION),
        &sup,
    );
    assert_eq!(status, 409);
    assert_eq!(json_body(&body).get("code"), Some(&json!("owner_conflict")));
    let (status, body, _) = route(
        &Method::Post,
        "/pty/resize",
        &json!({"id":"tile","rows":30,"cols":100,"viewer":"viewer-b","viewer_version":crate::pty::VIEWER_PROTOCOL_VERSION}).to_string(),
        &sup,
    );
    assert_eq!(status, 409);
    assert_eq!(json_body(&body).get("code"), Some(&json!("owner_conflict")));
    // The holder's own resize still lands.
    let (status, _, _) = route(
        &Method::Post,
        "/pty/resize",
        &json!({"id":"tile","rows":30,"cols":100,"viewer":"viewer-a","viewer_version":crate::pty::VIEWER_PROTOCOL_VERSION}).to_string(),
        &sup,
    );
    assert_eq!(status, 200);
}

#[test]
fn route_submit_paths_from_an_observer_are_rejected_without_side_effects() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let (first, _, _) = route(
        &Method::Post,
        "/pty/claim",
        &claim_body("tile", "viewer-a", false),
        &sup,
    );
    assert_eq!(first, 200);
    let (status, body, _) = route(
        &Method::Post,
        "/pty/send_submit",
        &json!({"id":"tile","text":"hi","viewer":"viewer-b","viewer_version":crate::pty::VIEWER_PROTOCOL_VERSION}).to_string(),
        &sup,
    );
    assert_eq!(status, 409);
    assert_eq!(json_body(&body).get("code"), Some(&json!("owner_conflict")));
    let (status, body, _) = route(
        &Method::Post,
        "/tiles/send",
        &json!({"id":"tile","text":"hi","enter":true,"viewer":"viewer-b","viewer_version":crate::pty::VIEWER_PROTOCOL_VERSION}).to_string(),
        &sup,
    );
    assert_eq!(status, 409);
    assert_eq!(json_body(&body).get("code"), Some(&json!("owner_conflict")));
}

#[test]
fn route_untagged_writes_are_refused_and_pm_identity_writes() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let (first, _, _) = route(
        &Method::Post,
        "/pty/claim",
        &claim_body("tile", "viewer-a", false),
        &sup,
    );
    assert_eq!(first, 200);
    // No viewer field at all: an old client fails safe with a clear 409.
    for (path, body) in [
        ("/pty/write", r#"{"id":"tile","data":"x"}"#),
        ("/pty/write", r#"{"id":"tile","data":"x","viewer":""}"#),
        ("/pty/resize", r#"{"id":"tile","rows":24,"cols":80}"#),
        ("/pty/send_submit", r#"{"id":"tile","text":"hi"}"#),
        ("/pty/send_submit", r#"{"id":"tile","text":"hi","viewer":" "}"#),
    ] {
        let (status, text, _) = route(&Method::Post, path, body, &sup);
        assert_eq!(status, 409, "{path} without a viewer must fail");
        let v = json_body(&text);
        assert_eq!(v.get("code"), Some(&json!("viewer_required")), "{v}");
        assert!(
            v.get("error")
                .and_then(|e| e.as_str())
                .is_some_and(|e| e.contains("viewer_required")),
            "refusal names viewer_required: {v}"
        );
    }
    let (_, owner_body, _) = route(&Method::Get, "/pty/owner?id=tile", "", &sup);
    assert_eq!(json_body(&owner_body).get("owner"), Some(&json!("viewer-a")));
    // PM automation writes under its reserved identity without holding
    // ownership: input, resize and submit all land; the holder is unchanged.
    let pm = crate::pty::PM_AUTOMATION_VIEWER;
    let (status, _, _) = route(
        &Method::Post,
        "/pty/write",
        &format!(r#"{{"id":"tile","data":"x","viewer":"{pm}"}}"#),
        &sup,
    );
    assert_eq!(status, 200);
    let (status, _, _) = route(
        &Method::Post,
        "/pty/resize",
        &json!({"id":"tile","rows":30,"cols":100,"viewer":pm}).to_string(),
        &sup,
    );
    assert_eq!(status, 200);
    let (status, _, _) = route(
        &Method::Post,
        "/pty/send_submit",
        &format!(r#"{{"id":"tile","text":"go","viewer":"{pm}"}}"#),
        &sup,
    );
    assert_eq!(status, 200);
    let (_, owner_body, _) = route(&Method::Get, "/pty/owner?id=tile", "", &sup);
    let owner_after = json_body(&owner_body);
    assert_eq!(owner_after.get("owner"), Some(&json!("viewer-a")));
    // A browser claim using the reserved identity is refused.
    let body = serde_json::to_string(&json!({
        "id": "tile",
        "viewer": pm,
        "version": crate::pty::VIEWER_PROTOCOL_VERSION,
    }))
    .expect("body");
    let (status, text, _) = route(&Method::Post, "/pty/claim", &body, &sup);
    assert_eq!(status, 400);
    assert_eq!(json_body(&text).get("code"), Some(&json!("reserved_viewer")));
}

#[test]
fn route_write_with_wrong_viewer_version_is_refused() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let (first, _, _) = route(
        &Method::Post,
        "/pty/claim",
        &claim_body("tile", "viewer-a", false),
        &sup,
    );
    assert_eq!(first, 200);
    let body = serde_json::to_string(&json!({
        "id": "tile",
        "data": "x",
        "viewer": "viewer-a",
        "viewer_version": crate::pty::VIEWER_PROTOCOL_VERSION + 5,
    }))
    .expect("body");
    let (status, text, _) = route(&Method::Post, "/pty/write", &body, &sup);
    assert_eq!(status, 400);
    let v = json_body(&text);
    assert_eq!(v.get("code"), Some(&json!("version_mismatch")));
    assert!(
        v.get("error")
            .and_then(|e| e.as_str())
            .is_some_and(|e| e.contains(&crate::pty::VIEWER_PROTOCOL_VERSION.to_string())),
        "mismatch names the supported version: {v}"
    );
    // A normal viewer without negotiation fails closed with a clear 409.
    let (status, text, _) = route(
        &Method::Post,
        "/pty/write",
        r#"{"id":"tile","data":"x","viewer":"viewer-a"}"#,
        &sup,
    );
    assert_eq!(status, 409);
    assert_eq!(
        json_body(&text).get("code"),
        Some(&json!("viewer_version_required"))
    );
    let (status, _, _) = route(
        &Method::Post,
        "/pty/write",
        &json!({"id":"tile","data":"x","viewer":"viewer-a","viewer_version":crate::pty::VIEWER_PROTOCOL_VERSION}).to_string(),
        &sup,
    );
    assert_eq!(status, 200);
}

#[test]
fn route_normal_viewers_need_a_supported_stamp_on_every_input_path() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let (status, _, _) = route(
        &Method::Post,
        "/pty/claim",
        &claim_body("tile", "viewer-a", false),
        &sup,
    );
    assert_eq!(status, 200);

    let paths = [
        ("/pty/write", json!({"id":"tile","data":"x","viewer":"viewer-a"})),
        ("/pty/resize", json!({"id":"tile","rows":30,"cols":100,"viewer":"viewer-a"})),
        ("/pty/send_submit", json!({"id":"tile","text":"hi","viewer":"viewer-a"})),
        ("/tiles/send", json!({"id":"tile","text":"hi","enter":true,"viewer":"viewer-a"})),
    ];
    for (path, body) in paths {
        let (status, text, _) = route(
            &Method::Post,
            path,
            &body.to_string(),
            &sup,
        );
        assert_eq!(status, 409, "{path} must require negotiation");
        assert_eq!(
            json_body(&text).get("code"),
            Some(&json!("viewer_version_required")),
            "{path} gives a clear negotiation error"
        );
    }
}

#[test]
fn route_write_to_missing_session_keeps_its_legacy_shape() {
    let sup = PtySupervisor::default();
    let (status, body, _) = route(
        &Method::Post,
        "/pty/write",
        &json!({"id":"ghost","data":"x","viewer":"viewer-a","viewer_version":crate::pty::VIEWER_PROTOCOL_VERSION}).to_string(),
        &sup,
    );
    assert_eq!(status, 500);
    assert_eq!(json_body(&body), json!({ "error": "no such tile" }));
}

// ---- I-SEAT /pty/start admission wire ----

fn temp_seat_dir(name: &str) -> std::path::PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "meridian-fleet-seat-{}-{name}-{nanos}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn temp_seat_registry(name: &str, rows: serde_json::Value) -> std::path::PathBuf {
    let dir = temp_seat_dir(name);
    let path = dir.join("projects.json");
    std::fs::write(&path, serde_json::to_string(&rows).unwrap()).unwrap();
    path
}

fn seat_registry_rows(project_folder: &str, seat_id: &str, seat_folder: &str, retiring: bool) -> serde_json::Value {
    let mut worker = serde_json::json!({
        "id": seat_id, "harness": "cmd", "folder": seat_folder, "label": "Seat"
    });
    if retiring {
        worker["retiring"] = serde_json::json!(true);
    }
    serde_json::json!([{
        "name": "Atlas", "key": "atlas", "folder": project_folder,
        "created_at": "2026-10-10", "last_active_at": "2026-10-10",
        "workers": [worker]
    }])
}

fn pty_start_body(id: &str, cwd: &str, extra: serde_json::Value) -> String {
    let mut body = serde_json::json!({
        "id": id, "program": "cmd", "cwd": cwd, "model": "", "effort": "",
        "permission_mode": "", "resume": "", "rows": 24, "cols": 80, "kickoff": ""
    });
    let map = body.as_object_mut().expect("base body is an object");
    for (key, value) in extra.as_object().expect("extra is an object") {
        map.insert(key.clone(), value.clone());
    }
    body.to_string()
}

fn start_route(
    registry: &Path,
    sup: &PtySupervisor,
    body: &str,
) -> (u16, serde_json::Value) {
    let (status, body, _) = route_with_registry(
        &Method::Post,
        "/pty/start",
        body,
        sup,
        Some(registry),
    );
    (status, json_body(&body))
}

fn live_seats(sup: &PtySupervisor) -> usize {
    sup.tile_infos().into_iter().filter(|tile| tile.alive).count()
}

#[test]
fn pty_start_rejects_invalid_intent_discriminators_with_zero_spawns() {
    let sup = PtySupervisor::default();
    let registry = temp_seat_registry("intent-invalid", serde_json::json!([]));
    let cwd = temp_seat_dir("intent-invalid-cwd").to_string_lossy().into_owned();
    let cases = [
        json!({ "registered_seat": {"project_folder": "C:/P", "seat_id": "w1"}, "terminal_kind": "freeform" }),
        json!({ "registered_seat": null }),
        json!({ "terminal_kind": null }),
        json!({ "registered_seat": "C:/P" }),
        json!({ "registered_seat": {"project_folder": "C:/P"} }),
        json!({ "registered_seat": {"seat_id": "w1"} }),
        json!({ "registered_seat": {"project_folder": "C:/P", "seat_id": "w1", "extra": 1} }),
        json!({ "registered_seat": {"project_folder": 7, "seat_id": "w1"} }),
        json!({ "terminal_kind": "worker" }),
        json!({ "terminal_kind": 3 }),
    ];
    for extra in cases {
        let body = pty_start_body("intent-x", &cwd, extra.clone());
        let (status, value) = start_route(&registry, &sup, &body);
        assert_eq!(status, 400, "case {extra}");
        assert_eq!(value["code"], "invalid_seat_intent", "case {extra}");
        assert!(value["error"].as_str().is_some_and(|e| !e.is_empty()));
    }
    assert_eq!(live_seats(&sup), 0, "invalid intent never spawns");
}

#[test]
fn pty_start_registered_seat_spawns_once_reuses_and_reports_the_winner() {
    let root = temp_seat_dir("route-registered");
    let project = root.join("Atlas");
    let seat_folder = root.join("Atlas-w1");
    std::fs::create_dir_all(&seat_folder).unwrap();
    let registry = temp_seat_registry(
        "route-registered",
        seat_registry_rows(
            &project.to_string_lossy(),
            "atlas-w1",
            &seat_folder.to_string_lossy(),
            false,
        ),
    );
    let sup = PtySupervisor::default();
    let cwd = seat_folder.to_string_lossy().into_owned();
    let intent = json!({
        "registered_seat": {
            "project_folder": project.to_string_lossy().replace('\\', "/").to_uppercase(),
            "seat_id": "atlas-w1"
        }
    });

    let (status, created) =
        start_route(&registry, &sup, &pty_start_body("route-seat-a", &cwd, intent.clone()));
    assert_eq!(status, 200, "{created}");
    assert_eq!(
        created,
        json!({
            "id": created["id"].as_str().unwrap(),
            "reused": false,
            "generation": created["generation"].as_str().unwrap(),
            "registered_seat": { "project_folder": project.to_string_lossy(), "seat_id": "atlas-w1" },
            "launch": {
                "harness": "cmd", "folder": cwd, "model": "", "effort": "",
                "permissionMode": "", "resume": "", "fast": false,
                "profileId": null, "accountId": null, "seatRole": null
            }
        }),
        "the registered success matches the frozen result shape"
    );
    let created_id = created["id"].as_str().unwrap().to_string();

    // A second registered start (different requested uuid) reuses it.
    let (status, reused) =
        start_route(&registry, &sup, &pty_start_body("route-seat-b", &cwd, intent.clone()));
    assert_eq!(status, 200);
    assert_eq!(reused["id"], created_id.clone(), "{reused}");
    assert_eq!(reused["reused"], true);
    assert_eq!(reused["generation"], created["generation"]);
    assert_eq!(live_seats(&sup), 1, "exactly one process");

    // Concurrent registered starts through the route admit one child.
    let sup_a = sup.clone();
    let sup_b = sup.clone();
    let reg_a = registry.clone();
    let reg_b = registry.clone();
    let body_a = pty_start_body("route-seat-c", &cwd, intent.clone());
    let body_b = pty_start_body("route-seat-d", &cwd, intent.clone());
    let handle_a = std::thread::spawn(move || start_route(&reg_a, &sup_a, &body_a));
    let handle_b = std::thread::spawn(move || start_route(&reg_b, &sup_b, &body_b));
    let (status_a, out_a) = handle_a.join().unwrap();
    let (status_b, out_b) = handle_b.join().unwrap();
    for (status, out) in [(status_a, &out_a), (status_b, &out_b)] {
        assert!(status == 200 || (status == 409 && out["code"] == "seat_start_in_progress"));
    }
    if status_a == 200 && status_b == 200 {
        assert_eq!(out_a["id"], out_b["id"], "concurrent answers agree");
    }
    assert_eq!(live_seats(&sup), 1, "still exactly one process");

    sup.close_session(&created_id).expect("close the winner");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn pty_start_fails_closed_for_identity_mismatches_and_registry_trouble() {
    let root = temp_seat_dir("route-rejects");
    let project = root.join("Atlas");
    let seat_folder = root.join("Atlas-w1");
    std::fs::create_dir_all(&seat_folder).unwrap();
    let registry = temp_seat_registry(
        "route-rejects",
        seat_registry_rows(
            &project.to_string_lossy(),
            "atlas-w1",
            &seat_folder.to_string_lossy(),
            false,
        ),
    );
    let sup = PtySupervisor::default();
    let seat_cwd = seat_folder.to_string_lossy().into_owned();
    let other_cwd = temp_seat_dir("route-rejects-other").to_string_lossy().into_owned();

    // Untagged start at the registered worker folder: fail closed.
    let (status, value) = start_route(&registry, &sup, &pty_start_body("untagged", &seat_cwd, json!({})));
    assert_eq!((status, value["code"].as_str()), (409, Some("registered_seat_identity_required")));
    // Untagged start elsewhere keeps the legacy string-id behavior.
    let (status, value) = start_route(&registry, &sup, &pty_start_body("legacy-ok", &other_cwd, json!({})));
    assert_eq!(status, 200);
    assert_eq!(value, json!("legacy-ok"));

    // Mismatched cwd.
    let intent = json!({"registered_seat": {"project_folder": project.to_string_lossy(), "seat_id": "atlas-w1"}});
    let (status, value) = start_route(&registry, &sup, &pty_start_body("wrong-cwd", &other_cwd, intent.clone()));
    assert_eq!((status, value["code"].as_str()), (409, Some("registered_seat_unavailable")));
    // Unknown seat id and unknown project.
    let unknown_seat = json!({"registered_seat": {"project_folder": project.to_string_lossy(), "seat_id": "atlas-w9"}});
    let (status, value) = start_route(&registry, &sup, &pty_start_body("wrong-seat", &seat_cwd, unknown_seat));
    assert_eq!((status, value["code"].as_str()), (409, Some("registered_seat_unavailable")));
    let unknown_project = json!({"registered_seat": {"project_folder": "C:/Nowhere", "seat_id": "atlas-w1"}});
    let (status, value) = start_route(&registry, &sup, &pty_start_body("wrong-project", &seat_cwd, unknown_project));
    assert_eq!((status, value["code"].as_str()), (409, Some("registered_seat_unavailable")));
    // Empty identity fields are missing identity.
    let empty = json!({"registered_seat": {"project_folder": " ", "seat_id": ""}});
    let (status, value) = start_route(&registry, &sup, &pty_start_body("empty-seat", &seat_cwd, empty));
    assert_eq!((status, value["code"].as_str()), (409, Some("registered_seat_unavailable")));

    // A retiring row refuses a later request.
    let retiring_registry = temp_seat_registry(
        "route-rejects-retiring",
        seat_registry_rows(&project.to_string_lossy(), "atlas-w1", &seat_folder.to_string_lossy(), true),
    );
    let (status, value) = start_route(&retiring_registry, &sup, &pty_start_body("retiring", &seat_cwd, intent));
    assert_eq!((status, value["code"].as_str()), (409, Some("registered_seat_unavailable")));
    assert!(
        value["error"].as_str().is_some_and(|e| e.contains("retiring")),
        "the reason distinguishes a retiring row"
    );

    // An unreadable registry blocks both registered and untagged starts.
    let corrupt = temp_seat_dir("route-rejects-corrupt").join("projects.json");
    std::fs::write(&corrupt, "{broken").unwrap();
    let bad_intent = json!({"registered_seat": {"project_folder": project.to_string_lossy(), "seat_id": "atlas-w1"}});
    let (status, value) = start_route(&corrupt, &sup, &pty_start_body("corrupt-registered", &seat_cwd, bad_intent));
    assert_eq!((status, value["code"].as_str()), (503, Some("registered_seat_registry_unavailable")));
    let (status, value) = start_route(&corrupt, &sup, &pty_start_body("corrupt-untagged", &other_cwd, json!({})));
    assert_eq!((status, value["code"].as_str()), (503, Some("registered_seat_registry_unavailable")));

    // Only the one legacy session ever spawned.
    assert_eq!(live_seats(&sup), 1);
    sup.close_session("legacy-ok").expect("close");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn pty_start_freeform_terminals_in_one_cwd_stay_distinct() {
    let root = temp_seat_dir("route-freeform");
    let cwd = root.to_string_lossy().into_owned();
    let registry = temp_seat_registry("route-freeform", serde_json::json!([]));
    let sup = PtySupervisor::default();
    let intent = json!({ "terminal_kind": "freeform" });
    let (status_a, a) = start_route(&registry, &sup, &pty_start_body("free-a", &cwd, intent.clone()));
    let (status_b, b) = start_route(&registry, &sup, &pty_start_body("free-b", &cwd, intent));
    assert_eq!(status_a, 200);
    assert_eq!(status_b, 200);
    assert_eq!(a, json!("free-a"), "freeform keeps the JSON string id");
    assert_eq!(b, json!("free-b"));
    assert_eq!(live_seats(&sup), 2, "two explicit freeform terminals coexist");
    sup.close_session("free-a").expect("close");
    sup.close_session("free-b").expect("close");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn parse_start_intent_treats_null_and_absent_separately() {
    let (intent, _) =
        super::parse_start_intent(r#"{"id":"x"}"#).expect("absent fields are legacy");
    assert!(matches!(intent, super::ParsedStartIntent::Legacy));
    let (intent, _) = super::parse_start_intent(
        r#"{"terminal_kind":"freeform"}"#,
    )
    .expect("explicit freeform parses");
    assert!(matches!(intent, super::ParsedStartIntent::Freeform));
    let (intent, _) = super::parse_start_intent(
        r#"{"registered_seat":{"project_folder":"C:/P","seat_id":"w1"}}"#,
    )
    .expect("registered parses");
    assert!(matches!(
        intent,
        super::ParsedStartIntent::Registered { .. }
    ));
    // Null is supplied, not absent.
    assert!(super::parse_start_intent(r#"{"registered_seat":null}"#).is_err());
    assert!(super::parse_start_intent(r#"{"terminal_kind":null}"#).is_err());
    assert!(super::parse_start_intent("not json").is_err());
    assert!(super::parse_start_intent("[1,2]").is_err());
}
