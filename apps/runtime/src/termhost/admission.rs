//! Request admission: the in-flight guard, client WebSocket message parsing and its limits, and HTTP request handling.

#[allow(unused_imports)]
use super::*;

pub(crate) const MAX_IN_FLIGHT_REQUESTS: usize = 64;

pub(super) static IN_FLIGHT_REQUESTS: AtomicUsize = AtomicUsize::new(0);

pub(super) static LAST_DOS_LOG_SECS: AtomicU64 = AtomicU64::new(0);

pub(crate) struct InFlightGuard;

impl InFlightGuard {
    pub(crate) fn try_acquire() -> Option<Self> {
        let mut current = IN_FLIGHT_REQUESTS.load(Ordering::Relaxed);
        loop {
            if current >= MAX_IN_FLIGHT_REQUESTS {
                return None;
            }
            match IN_FLIGHT_REQUESTS.compare_exchange_weak(
                current,
                current + 1,
                Ordering::SeqCst,
                Ordering::Relaxed,
            ) {
                Ok(_) => return Some(InFlightGuard),
                Err(actual) => current = actual,
            }
        }
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        IN_FLIGHT_REQUESTS.fetch_sub(1, Ordering::SeqCst);
    }
}

pub const MAX_SUB_IDS: usize = 256;

pub const MAX_SESSION_ID_LEN: usize = 128;

pub const MAX_CONTROL_METADATA_LEN: usize = 128;

/// Parsed client→server WebSocket text frame (subscription protocol + acks).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedClientMessage {
    /// Complete subscription set (replace-not-delta).
    Sub {
        ids: Vec<String>,
        flow_version: Option<u64>,
    },
    Ack {
        id: String,
        end: Option<u64>,
        flow_version: Option<u64>,
        generation: Option<String>,
        subscription: Option<String>,
    },
    Unsub {
        id: String,
    },
    /// Ask for a fresh snapshot of one session after a skipped byte range.
    Resync {
        id: String,
    },
    /// Unknown kind, malformed JSON, or incomplete ack — ignore, keep socket open.
    Ignore,
}

/// Pure parse of a client→server text frame. Unknown kinds are [`ParsedClientMessage::Ignore`].
pub fn parse_client_ws_text(text: &str) -> ParsedClientMessage {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(text) else {
        return ParsedClientMessage::Ignore;
    };
    let kind = v.get("kind").and_then(|k| k.as_str()).unwrap_or("");
    match kind {
        "sub" => {
            let Some(arr) = v.get("ids").and_then(|a| a.as_array()) else {
                return ParsedClientMessage::Ignore;
            };
            if arr.len() > MAX_SUB_IDS {
                return ParsedClientMessage::Ignore;
            }
            let mut ids = Vec::with_capacity(arr.len());
            for item in arr {
                let Some(s) = item.as_str() else {
                    return ParsedClientMessage::Ignore;
                };
                if s.len() > MAX_SESSION_ID_LEN {
                    return ParsedClientMessage::Ignore;
                }
                ids.push(s.to_string());
            }
            let flow_version = v.get("flowVersion").and_then(|f| f.as_u64());
            ParsedClientMessage::Sub { ids, flow_version }
        }
        "ack" => match v.get("id").and_then(|x| x.as_str()) {
            Some(id) if !id.is_empty() && id.len() <= MAX_SESSION_ID_LEN => {
                let end = v.get("end").and_then(|e| e.as_u64());
                let flow_version = v.get("flowVersion").and_then(|f| f.as_u64());
                let generation = v.get("generation").and_then(|g| g.as_str()).map(|s| s.to_string());
                if let Some(ref g) = generation {
                    if g.len() > MAX_CONTROL_METADATA_LEN {
                        return ParsedClientMessage::Ignore;
                    }
                }
                let subscription = v.get("subscription").and_then(|s| s.as_str()).map(|s| s.to_string());
                if let Some(ref s) = subscription {
                    if s.len() > MAX_CONTROL_METADATA_LEN {
                        return ParsedClientMessage::Ignore;
                    }
                }
                ParsedClientMessage::Ack {
                    id: id.to_string(),
                    end,
                    flow_version,
                    generation,
                    subscription,
                }
            }
            _ => ParsedClientMessage::Ignore,
        },
        "unsub" => match v.get("id").and_then(|x| x.as_str()) {
            Some(id) if !id.is_empty() && id.len() <= MAX_SESSION_ID_LEN => ParsedClientMessage::Unsub { id: id.to_string() },
            _ => ParsedClientMessage::Ignore,
        },
        "resync" => match v.get("id").and_then(|x| x.as_str()) {
            Some(id) if !id.is_empty() && id.len() <= MAX_SESSION_ID_LEN => ParsedClientMessage::Resync { id: id.to_string() },
            _ => ParsedClientMessage::Ignore,
        },
        _ => ParsedClientMessage::Ignore,
    }
}

pub(super) fn run_http_loop(
    data_dir: &Path,
    sup: PtySupervisor,
    ws_sink: Arc<WebSocketSink>,
    ws_addr: &str,
    token: &str,
) -> Result<(), String> {
    let (port, server) = bind_first_available()?;
    write_lock_file(data_dir)?;
    write_discovery(data_dir, port, ws_addr)?;
    eprintln!("[termhost] http listening on {HOST}:{port}");
    loop {
        let request = match server.recv() {
            Ok(request) => request,
            Err(err) => {
                eprintln!("[termhost] accept/recv error: {err}");
                continue;
            }
        };

        let guard = match InFlightGuard::try_acquire() {
            Some(g) => g,
            None => {
                let now_secs = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                let last_log = LAST_DOS_LOG_SECS.load(Ordering::Relaxed);
                if now_secs > last_log
                    && LAST_DOS_LOG_SECS
                        .compare_exchange(last_log, now_secs, Ordering::Relaxed, Ordering::Relaxed)
                        .is_ok()
                {
                    eprintln!(
                        "[termhost] in-flight request cap reached ({MAX_IN_FLIGHT_REQUESTS}); dropping request with 503 Retry-After"
                    );
                }
                let response = Response::from_string("service unavailable")
                    .with_status_code(503)
                    .with_header(
                        Header::from_bytes(&b"Retry-After"[..], &b"1"[..]).expect("header"),
                    );
                let _ = request.respond(response);
                continue;
            }
        };

        // One thread per request: body reads and response writes block on the
        // client's socket, so a stalled browser must never hold the accept loop.
        // Channel hand-off keeps `request` available so a spawn failure can 503.
        let (tx, rx) = std::sync::mpsc::sync_channel::<tiny_http::Request>(1);
        let sup_t = sup.clone();
        let ws_sink_t = ws_sink.clone();
        let ws_addr_t = ws_addr.to_string();
        let token_t = token.to_string();
        match std::thread::Builder::new()
            .name("meridian-http".into())
            .spawn(move || {
                let _guard = guard;
                if let Ok(request) = rx.recv() {
                    handle_http_request(
                        request,
                        &sup_t,
                        &ws_sink_t,
                        &ws_addr_t,
                        &token_t,
                        port,
                    );
                }
            }) {
            Ok(_) => {
                let _ = tx.send(request);
            }
            Err(err) => {
                eprintln!("[termhost] failed to spawn request thread: {err}");
                let response = Response::from_string("service unavailable").with_status_code(503);
                let _ = request.respond(response);
            }
        }
    }
}

pub(super) enum BoundedBodyRead {
    Body(Vec<u8>),
    TooLarge,
    ReadError,
}

/// Read at most `max + 1` bytes so an exactly-`max` body is accepted while anything
/// larger is detected as oversize (and its buffered bytes discarded, never forwarded).
pub(super) fn read_bounded_body<R: Read>(reader: R, max: u64) -> BoundedBodyRead {
    let mut buf = Vec::new();
    match reader.take(max.saturating_add(1)).read_to_end(&mut buf) {
        Ok(_) => {
            if buf.len() as u64 > max {
                BoundedBodyRead::TooLarge
            } else {
                BoundedBodyRead::Body(buf)
            }
        }
        Err(_) => BoundedBodyRead::ReadError,
    }
}

/// Largest body a Runtime route accepts: the size these routes
/// already took (the Bridge forwards /pty/start bodies up to 256 KiB and pastes
/// arrive on /pty/write), now enforced instead of silently truncated.
pub(super) const ROUTE_MAX_BODY_BYTES: u64 = 1024 * 1024;

/// Over-limit is 413, unreadable or non-UTF-8 is 400 — never a truncated
/// body handed to a JSON parser. The unread remainder is drained by tiny_http
/// when the request drops (Content-Length) or ends the connection (chunked).
pub(super) fn read_route_body<R: Read>(reader: R, max: u64) -> Result<String, (u16, String)> {
    match read_bounded_body(reader, max) {
        BoundedBodyRead::Body(body) => {
            String::from_utf8(body).map_err(|_| (400, "request body must be UTF-8".to_string()))
        }
        BoundedBodyRead::TooLarge => Err((413, format!("request body exceeds {max} bytes"))),
        BoundedBodyRead::ReadError => Err((400, "request body could not be read".to_string())),
    }
}

pub(super) fn handle_http_request(
    mut request: tiny_http::Request,
    sup: &PtySupervisor,
    ws_sink: &Arc<WebSocketSink>,
    ws_addr: &str,
    token: &str,
    port: u16,
) {
    {
        let method = request.method().clone();
        let url = request.url().to_string();
        let origin_header = request
            .headers()
            .iter()
            .find(|h| h.field.equiv("Origin"))
            .map(|h| h.value.as_str().to_string());

        let cors_allowed = origin_header
            .as_deref()
            .map(|o| crate::fleet_bus::is_allowed_cors_origin(o, port))
            .unwrap_or(false);

        let apply_cors = |mut response: Response<std::io::Cursor<Vec<u8>>>| -> Response<std::io::Cursor<Vec<u8>>> {
            if cors_allowed {
                if let Some(orig) = origin_header.as_deref() {
                    if let Ok(h) = Header::from_bytes(&b"Access-Control-Allow-Origin"[..], orig.as_bytes()) {
                        response = response.with_header(h);
                    }
                    if let Ok(h) = Header::from_bytes(
                        &b"Access-Control-Allow-Methods"[..],
                        &b"GET, POST, OPTIONS, PUT, DELETE"[..],
                    ) {
                        response = response.with_header(h);
                    }
                    if let Ok(h) = Header::from_bytes(
                        &b"Access-Control-Allow-Headers"[..],
                        &b"Authorization, Content-Type, X-Requested-With, X-Meridian-Client"[..],
                    ) {
                        response = response.with_header(h);
                    }
                    if let Ok(h) = Header::from_bytes(&b"Access-Control-Allow-Credentials"[..], &b"true"[..]) {
                        response = response.with_header(h);
                    }
                }
            }
            response
        };

        // OPTIONS preflight check before auth
        if method == Method::Options {
            let response = apply_cors(Response::from_string("").with_status_code(204));
            let _ = request.respond(response);
            return;
        }

        // Host allowlist — reject DNS-rebinding / spoofed Host before any route work.
        let host_header = request
            .headers()
            .iter()
            .find(|h| h.field.equiv("Host"))
            .map(|h| h.value.as_str().to_string());
        if !crate::fleet_bus::is_allowed_daemon_host(host_header.as_deref()) {
            let response = apply_cors(
                Response::from_string(r#"{"error":"forbidden host"}"#)
                    .with_status_code(403)
                    .with_header(json_header()),
            );
            let _ = request.respond(response);
            return;
        }

        // Force CORS preflight on state-changing methods (simple POSTs cannot set this).
        if matches!(method, Method::Post | Method::Put | Method::Patch | Method::Delete)
        {
            let has_client = request.headers().iter().any(|h| {
                h.field.equiv("X-Meridian-Client") && !h.value.as_str().trim().is_empty()
            });
            if !has_client {
                let response = apply_cors(
                    Response::from_string(r#"{"error":"missing X-Meridian-Client"}"#)
                        .with_status_code(403)
                        .with_header(json_header()),
                );
                let _ = request.respond(response);
                return;
            }
        }

        // Missing remote addr fails closed (not assumed to be loopback).
        let peer_loopback = request
            .remote_addr()
            .map(|a| a.ip().is_loopback())
            .unwrap_or(false);
        let auth_header = request
            .headers()
            .iter()
            .find(|h| h.field.equiv("Authorization"))
            .map(|h| h.value.as_str().to_string());

        // Single chokepoint: every caller presents the daemon bearer, loopback included.
        // GET /health is the sole public route.
        let public = crate::fleet_bus::is_open_health(&method, &url);
        if !public && !crate::fleet_bus::authorize(peer_loopback, auth_header.as_deref(), token) {
            let response = apply_cors(
                Response::from_string("")
                    .with_status_code(401)
                    .with_header(json_header()),
            );
            let _ = request.respond(response);
            return;
        }

        let request_body = match read_route_body(request.as_reader(), ROUTE_MAX_BODY_BYTES) {
            Ok(body) => body,
            Err((status, message)) => {
                let response = apply_cors(
                    Response::from_string(
                        serde_json::to_string(&json!({ "error": message }))
                            .unwrap_or_else(|_| r#"{"error":"bad request body"}"#.to_string()),
                    )
                    .with_status_code(status)
                    .with_header(json_header()),
                );
                let _ = request.respond(response);
                return;
            }
        };
        let mut shutdown_triggered = false;
        let (status, response_body) =
            if method == Method::Get && url.split('?').next() == Some("/health") {
                (
                    200,
                    serde_json::to_string(&health_body(env!("CARGO_PKG_VERSION"), ws_addr))
                        .unwrap_or_else(|_| r#"{"service":"meridian-runtime"}"#.to_string()),
                )
            } else {
                let (status, body, effect) =
                    crate::fleet_bus::route(&method, &url, &request_body, sup);
                match &effect {
                    crate::fleet_bus::Effect::Shutdown => {
                        shutdown_triggered = true;
                    }
                    crate::fleet_bus::Effect::Emit { event, payload } => {
                        let payload_json =
                            serde_json::to_string(payload).unwrap_or_else(|_| "null".to_string());
                        ws_sink.broadcast_event(event, payload_json);
                    }
                    crate::fleet_bus::Effect::None => {}
                }
                (status, body)
            };
        let response = apply_cors(
            Response::from_string(response_body)
                .with_status_code(status)
                .with_header(json_header()),
        );
        let _ = request.respond(response);
        if shutdown_triggered {
            sup.close_all_sessions();
            std::process::exit(0);
        }
    }
}
