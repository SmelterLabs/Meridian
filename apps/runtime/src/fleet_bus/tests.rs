use super::*;
use serde_json::{json, Value};
use super::auth::{constant_time_eq, parse_token_from_query, authorize_ws};
use super::misc_routes::resolve_opencode_command;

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
fn route_pty_start_unknown_harness_returns_error() {
    let sup = PtySupervisor::default();
    let (status, body, _) = route(
        &Method::POST,
        "/pty/start",
        r#"{"id":"x","program":"calc.exe","cwd":"C:/tmp","model":"","effort":"","permission_mode":"","resume":"","rows":24,"cols":80,"kickoff":""}"#,
        &sup,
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
    let (status, body, _) = route(&Method::GET, "/opencode/models", "", &sup);
    assert_eq!(status, 400);
    assert_eq!(json_body(&body), json!({ "error": "unknown route" }));
}

#[cfg(windows)]
#[test]
fn host_processes_lists_this_runtime_on_get_only() {
    let sup = PtySupervisor::default();
    let (status, body, _) = route(&Method::POST, "/host/processes", "", &sup);
    assert_eq!(status, 400);
    assert_eq!(json_body(&body), json!({ "error": "unknown route" }));

    let (status, body, effect) = route(&Method::GET, "/host/processes", "", &sup);
    assert_eq!(status, 200);
    assert_eq!(effect, Effect::None);
    let parsed = json_body(&body);
    let list = parsed.get("processes").and_then(Value::as_array).expect("processes array");
    let me = list
        .iter()
        .find(|row| row.get("pid").and_then(Value::as_u64) == Some(u64::from(std::process::id())))
        .expect("this process is in /host/processes");
    assert!(me.get("name").and_then(Value::as_str).is_some_and(|s| !s.is_empty()));
    assert!(me.get("executablePath").and_then(Value::as_str).is_some_and(|s| !s.is_empty()));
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
    assert!(is_open_health(&Method::GET, "/health"));
    assert!(is_open_health(&Method::GET, "/health?x=1"));
    assert!(!is_open_health(&Method::POST, "/health"));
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
#[test]
fn route_list_sessions_returns_live_rows_without_buffers() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile-1", b"scrollback");

    let (status, body, _) = route(&Method::GET, "/pty/list_sessions", "", &sup);
    assert_eq!(status, 200, "{body}");
    let rows = json_body(&body);
    assert_eq!(rows.as_array().map(Vec::len), Some(1), "{rows}");
    assert_eq!(rows[0]["id"], json!("tile-1"));
    assert!(rows[0].get("bufferB64").is_none(), "no buffer in session list: {rows}");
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
        let (status, _, _) = route(&Method::GET, path, "", &supervisor);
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
        let (status, _, effect) = route(&Method::POST, path, body, &supervisor);
        assert_eq!(status, 400, "retired route still served: {path}");
        assert!(matches!(effect, Effect::None), "retired route still emits: {path}");
    }
}

#[test]
fn retired_runtime_routes_return_unknown_without_side_effects() {
    let supervisor = PtySupervisor::default();
    for (method, path) in [
        (Method::GET, "/projects/workers"),
        (Method::GET, "/vault/search"),
        (Method::GET, "/desk/projects"),
        (Method::POST, "/desk/ensure"),
        (Method::POST, "/projects/fleet"),
        (Method::POST, "/projects/upsert"),
        (Method::GET, "/tiles"),
        (Method::GET, "/tiles/status"),
        (Method::GET, "/tiles/folder-status"),
        (Method::POST, "/tiles/send"),
        (Method::GET, "/tiles/read"),
        (Method::POST, "/tiles/spawn"),
        (Method::POST, "/tiles/close"),
        (Method::GET, "/pty/read_tail"),
        (Method::GET, "/pty/list_tiles"),
        (Method::POST, "/pty/send_submit"),
        (Method::GET, "/seats/resume"),
        (Method::POST, "/seats/resume"),
        (Method::GET, "/mc/recents"),
        (Method::POST, "/mc/recents"),
        (Method::GET, "/kanban/board"),
        (Method::GET, "/artifacts"),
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

    let (status, response, _) = route(&Method::POST, "/pty/close", &body, &sup);
    assert_eq!(status, 500, "a running child after a denied kill is a failure: {response}");
    let failure = json_body(&response);
    assert_eq!(failure["code"], "close_failed");
    assert!(
        failure["error"].as_str().unwrap_or("").contains("access is denied"),
        "{response}"
    );
    assert!(sup.session_generation(&id).is_some(), "the process stays tracked");

    let (status, response, _) = route(&Method::POST, "/pty/close", &body, &sup);
    assert_eq!(status, 200, "{response}");
    assert_eq!(json_body(&response), json!({ "ok": true }));
    assert_eq!(kills.load(std::sync::atomic::Ordering::SeqCst), 2);
    assert!(sup.session_generation(&id).is_none());

    let (status, response, _) = route(&Method::POST, "/pty/close", &body, &sup);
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
        &Method::POST,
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
        &Method::POST,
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
        &Method::POST,
        "/pty/claim",
        &claim_body("tile", "viewer-a", false),
        &sup,
    );
    assert_eq!(first, 200);
    let (status, body, effect) = route(
        &Method::POST,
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
        &Method::POST,
        "/pty/claim",
        &claim_body("tile", "viewer-a", false),
        &sup,
    );
    let first_epoch = json_body(&first_body)
        .get("epoch")
        .and_then(|e| e.as_u64())
        .expect("epoch");
    let (status, body, effect) = route(
        &Method::POST,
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
fn route_release_frees_the_terminal_and_emits() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let (first, _, _) = route(
        &Method::POST,
        "/pty/claim",
        &claim_body("tile", "viewer-a", false),
        &sup,
    );
    assert_eq!(first, 200);
    let (status, body, effect) = route(
        &Method::POST,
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
        &Method::POST,
        "/pty/claim",
        &claim_body("tile", "viewer-a", false),
        &sup,
    );
    assert_eq!(second, 200);
    let (status, _, _) = route(
        &Method::POST,
        "/pty/release",
        r#"{"id":"tile","viewer":"viewer-b"}"#,
        &sup,
    );
    assert_eq!(status, 200);
    let (_, owner_body, _) = route(&Method::GET, "/pty/owner?id=tile", "", &sup);
    assert_eq!(json_body(&owner_body).get("owner"), Some(&json!("viewer-a")));
}

#[test]
fn route_owner_reports_state_and_version() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let (status, body, _) =
        route(&Method::GET, "/pty/owner?id=tile", "", &sup);
    assert_eq!(status, 200);
    let v = json_body(&body);
    assert_eq!(v.get("owner"), Some(&json!(Value::Null)));
    assert_eq!(
        v.get("version"),
        Some(&json!(crate::pty::VIEWER_PROTOCOL_VERSION))
    );
    let (missing, _, _) =
        route(&Method::GET, "/pty/owner?id=ghost", "", &sup);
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
    let (status, text, _) = route(&Method::POST, "/pty/claim", &body, &sup);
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
        &Method::POST,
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
        &Method::POST,
        "/pty/claim",
        &claim_body("tile", "viewer-a", false),
        &sup,
    );
    assert_eq!(first, 200);
    let (status, body, _) = route(
        &Method::POST,
        "/pty/write",
        &format!(r#"{{"id":"tile","data":"x","viewer":"viewer-b","viewer_version":{}}}"#, crate::pty::VIEWER_PROTOCOL_VERSION),
        &sup,
    );
    assert_eq!(status, 409);
    assert_eq!(json_body(&body).get("code"), Some(&json!("owner_conflict")));
    let (status, body, _) = route(
        &Method::POST,
        "/pty/resize",
        &json!({"id":"tile","rows":30,"cols":100,"viewer":"viewer-b","viewer_version":crate::pty::VIEWER_PROTOCOL_VERSION}).to_string(),
        &sup,
    );
    assert_eq!(status, 409);
    assert_eq!(json_body(&body).get("code"), Some(&json!("owner_conflict")));
    // The holder's own resize still lands.
    let (status, _, _) = route(
        &Method::POST,
        "/pty/resize",
        &json!({"id":"tile","rows":30,"cols":100,"viewer":"viewer-a","viewer_version":crate::pty::VIEWER_PROTOCOL_VERSION}).to_string(),
        &sup,
    );
    assert_eq!(status, 200);
}

#[test]
fn route_untagged_writes_are_refused() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let (first, _, _) = route(
        &Method::POST,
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
    ] {
        let (status, text, _) = route(&Method::POST, path, body, &sup);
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
    let (_, owner_body, _) = route(&Method::GET, "/pty/owner?id=tile", "", &sup);
    assert_eq!(json_body(&owner_body).get("owner"), Some(&json!("viewer-a")));
}

#[test]
fn route_write_with_wrong_viewer_version_is_refused() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"buf");
    let (first, _, _) = route(
        &Method::POST,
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
    let (status, text, _) = route(&Method::POST, "/pty/write", &body, &sup);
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
        &Method::POST,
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
        &Method::POST,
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
        &Method::POST,
        "/pty/claim",
        &claim_body("tile", "viewer-a", false),
        &sup,
    );
    assert_eq!(status, 200);

    let paths = [
        ("/pty/write", json!({"id":"tile","data":"x","viewer":"viewer-a"})),
        ("/pty/resize", json!({"id":"tile","rows":30,"cols":100,"viewer":"viewer-a"})),
    ];
    for (path, body) in paths {
        let (status, text, _) = route(
            &Method::POST,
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
        &Method::POST,
        "/pty/write",
        &json!({"id":"ghost","data":"x","viewer":"viewer-a","viewer_version":crate::pty::VIEWER_PROTOCOL_VERSION}).to_string(),
        &sup,
    );
    assert_eq!(status, 500);
    assert_eq!(json_body(&body), json!({ "error": "no such tile" }));
}

fn temp_start_dir(name: &str) -> std::path::PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "meridian-fleet-start-{}-{name}-{nanos}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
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

fn start_route(sup: &PtySupervisor, body: &str) -> (u16, serde_json::Value) {
    let (status, body, _) = route(&Method::POST, "/pty/start", body, sup);
    (status, json_body(&body))
}

fn live_terminals(sup: &PtySupervisor) -> usize {
    sup.tile_infos().into_iter().filter(|tile| tile.alive).count()
}

#[test]
fn pty_start_freeform_terminals_in_one_cwd_stay_distinct() {
    let root = temp_start_dir("route-freeform");
    let cwd = root.to_string_lossy().into_owned();
    let sup = PtySupervisor::default();
    let intent = json!({ "terminal_kind": "freeform" });
    let (status_a, a) = start_route(&sup, &pty_start_body("free-a", &cwd, intent.clone()));
    let (status_b, b) = start_route(&sup, &pty_start_body("free-b", &cwd, intent));
    assert_eq!(status_a, 200);
    assert_eq!(status_b, 200);
    assert_eq!(a, json!("free-a"), "freeform keeps the JSON string id");
    assert_eq!(b, json!("free-b"));
    assert_eq!(live_terminals(&sup), 2, "two freeform terminals coexist");
    sup.close_session("free-a").expect("close");
    sup.close_session("free-b").expect("close");
    let _ = std::fs::remove_dir_all(&root);
}
