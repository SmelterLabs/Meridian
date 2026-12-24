//! The Runtime's HTTP server. Any process on the computer can connect to it, with or without the daemon token, and
//! this process owns every terminal, so nothing a client sends or leaves out may stop it. What a request declares
//! allocates nothing, no wait on a client holds one of the request slots or the accept loop, and every such wait
//! ends by itself.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use http_body_util::{BodyExt, Full};
use hyper::body::{Body, Bytes, Incoming};
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::http::request::Parts;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::json;
use tokio::net::TcpListener;
use tokio::time::{timeout, timeout_at, Instant};

use super::admission::{InFlightGuard, MAX_IN_FLIGHT_REQUESTS};

/// Largest body a route accepts. The Bridge forwards /pty/start bodies up to 256 KiB and pastes arrive on
/// /pty/write.
pub(super) const ROUTE_MAX_BODY_BYTES: usize = 1024 * 1024;
/// How long a client may take to send a request's headers, which is also how long an idle connection is kept.
const HEADER_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a caller with the token may take to send a body.
const BODY_TIMEOUT: Duration = Duration::from_secs(60);
/// The most a request's line and headers may take.
const MAX_HEAD_BYTES: usize = 64 * 1024;

type Reply = Response<Full<Bytes>>;

/// What a route answered.
pub(super) struct Answer {
    pub(super) status: u16,
    pub(super) body: String,
    /// End the Runtime once this answer is sent.
    pub(super) shutdown: bool,
}

/// Answers a request that carried the token, from its method, path with query, and body. It may block.
pub(super) type Route = dyn Fn(&Method, &str, &str) -> Answer + Send + Sync;

pub(super) struct HttpService {
    pub(super) port: u16,
    pub(super) token: String,
    /// The one public route. It is answered without a request slot and without reading a body.
    pub(super) health: Box<dyn Fn() -> String + Send + Sync>,
    pub(super) route: Box<Route>,
    pub(super) on_shutdown: Box<dyn Fn() + Send + Sync>,
}

/// Accepts connections for as long as the process lives.
pub(super) async fn serve(listener: TcpListener, service: Arc<HttpService>) {
    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(accepted) => accepted,
            Err(err) => {
                eprintln!("[termhost] accept error: {err}");
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        // Keystrokes are small writes: they go out at once.
        let _ = stream.set_nodelay(true);
        let service = service.clone();
        tokio::spawn(async move {
            let ending = Arc::new(AtomicBool::new(false));
            let handler = service_fn(|request| {
                let (service, ending) = (service.clone(), ending.clone());
                async move { Ok::<_, Infallible>(handle(request, peer, service, &ending).await) }
            });
            let _ = http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(HEADER_TIMEOUT)
                .max_buf_size(MAX_HEAD_BYTES)
                .serve_connection(TokioIo::new(stream), handler)
                .await;
            // The answer to a shutdown closes its connection, so by now it has been sent.
            if ending.load(Ordering::SeqCst) {
                (service.on_shutdown)();
            }
        });
    }
}

async fn handle(request: Request<Incoming>, peer: SocketAddr, service: Arc<HttpService>, ending: &AtomicBool) -> Reply {
    let (head, mut body) = request.into_parts();
    let mut reply = match admit(&head, peer, &service) {
        Admission::Refused(reply) => reply,
        Admission::Health => json_reply(200, (service.health)()),
        Admission::Admitted => match read_route_body(&mut body).await {
            Err((status, message)) => json_reply(status, json!({ "error": message }).to_string()),
            Ok(text) => {
                let answer = run_route(&service, &head, text).await;
                if answer.as_ref().is_ok_and(|answer| answer.shutdown) {
                    ending.store(true, Ordering::SeqCst);
                }
                answer.map_or_else(|reply| reply, |answer| json_reply(answer.status, answer.body))
            }
        },
    };
    // A connection is used again only when all of its request was read.
    if !read_rest(&mut body).await || ending.load(Ordering::SeqCst) {
        reply.headers_mut().insert(header::CONNECTION, HeaderValue::from_static("close"));
    }
    allow_origin(&head.headers, service.port, reply.headers_mut());
    reply
}

enum Admission {
    Refused(Reply),
    Health,
    Admitted,
}

/// Judges a request by its headers alone, before anything of its body is read.
fn admit(head: &Parts, peer: SocketAddr, service: &HttpService) -> Admission {
    // A preflight cannot carry the token.
    if head.method == Method::OPTIONS {
        return Admission::Refused(reply(204, String::new()));
    }
    // Reject a rebound or spoofed Host before any route work.
    if !crate::fleet_bus::is_allowed_daemon_host(text_of(&head.headers, header::HOST.as_str())) {
        return Admission::Refused(json_reply(403, json!({ "error": "forbidden host" }).to_string()));
    }
    // A page of another site can send a simple POST without a preflight, and cannot set this header on one.
    let changes = matches!(head.method, Method::POST | Method::PUT | Method::PATCH | Method::DELETE);
    if changes && text_of(&head.headers, "X-Meridian-Client").is_none_or(|value| value.trim().is_empty()) {
        return Admission::Refused(json_reply(403, json!({ "error": "missing X-Meridian-Client" }).to_string()));
    }
    if crate::fleet_bus::is_open_health(&head.method, head.uri.path()) {
        return Admission::Health;
    }
    // Every other caller presents the daemon token, one on this computer included.
    let authorization = text_of(&head.headers, header::AUTHORIZATION.as_str());
    if !crate::fleet_bus::authorize(peer.ip().is_loopback(), authorization, &service.token) {
        return Admission::Refused(json_reply(401, String::new()));
    }
    Admission::Admitted
}

/// Runs a route in one of the request slots, which it holds only while it runs.
async fn run_route(service: &Arc<HttpService>, head: &Parts, body: String) -> Result<Answer, Reply> {
    let Some(slot) = InFlightGuard::try_acquire() else {
        log_slots_full();
        let mut full = reply(503, "service unavailable".to_string());
        full.headers_mut().insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
        return Err(full);
    };
    let (service, method) = (service.clone(), head.method.clone());
    let url = head.uri.path_and_query().map_or("/", |path| path.as_str()).to_string();
    tokio::task::spawn_blocking(move || {
        let _slot = slot;
        (service.route)(&method, &url, &body)
    })
    .await
    .map_err(|err| {
        eprintln!("[termhost] a route failed: {err}");
        json_reply(500, json!({ "error": "internal error" }).to_string())
    })
}

/// Reads a body in full: over the limit is 413, unreadable or not UTF-8 is 400, and it is never cut short.
async fn read_route_body(body: &mut Incoming) -> Result<String, (u16, String)> {
    let deadline = Instant::now() + BODY_TIMEOUT;
    let mut bytes = Vec::new();
    loop {
        match timeout_at(deadline, body.frame()).await {
            Ok(None) => break,
            Ok(Some(Ok(frame))) => {
                let Ok(data) = frame.into_data() else { continue };
                if bytes.len() + data.len() > ROUTE_MAX_BODY_BYTES {
                    return Err((413, format!("request body exceeds {ROUTE_MAX_BODY_BYTES} bytes")));
                }
                bytes.extend_from_slice(&data);
            }
            Ok(Some(Err(_))) | Err(_) => return Err((400, "request body could not be read".to_string())),
        }
    }
    String::from_utf8(bytes).map_err(|_| (400, "request body must be UTF-8".to_string()))
}

/// Reads past what is left of a body that is not wanted, keeping none of it, so that a client which is still
/// sending gets the answer and not a reset connection. Only so much and so long. Whether that was all of it.
async fn read_rest(body: &mut Incoming) -> bool {
    const MOST: usize = 4 * ROUTE_MAX_BODY_BYTES;
    const LONGEST: Duration = Duration::from_millis(500);
    if body.is_end_stream() {
        return true;
    }
    let mut left = MOST;
    timeout(LONGEST, async {
        loop {
            match body.frame().await {
                None => return true,
                Some(Err(_)) => return false,
                Some(Ok(frame)) => match left.checked_sub(frame.data_ref().map_or(0, Bytes::len)) {
                    Some(rest) => left = rest,
                    None => return false,
                },
            }
        }
    })
    .await
    .unwrap_or(false)
}

fn text_of<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

fn reply(status: u16, body: String) -> Reply {
    let mut reply = Response::new(Full::new(Bytes::from(body)));
    *reply.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    reply
}

fn json_reply(status: u16, body: String) -> Reply {
    let mut reply = reply(status, body);
    reply.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    reply
}

/// Lets the cockpit's own origins read an answer.
fn allow_origin(request: &HeaderMap, port: u16, reply: &mut HeaderMap) {
    let Some(origin) = request.get(header::ORIGIN) else { return };
    if !origin.to_str().is_ok_and(|origin| crate::fleet_bus::is_allowed_cors_origin(origin, port)) {
        return;
    }
    reply.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
    for (name, value) in [
        (header::ACCESS_CONTROL_ALLOW_METHODS, "GET, POST, OPTIONS, PUT, DELETE"),
        (header::ACCESS_CONTROL_ALLOW_HEADERS, "Authorization, Content-Type, X-Requested-With, X-Meridian-Client"),
        (header::ACCESS_CONTROL_ALLOW_CREDENTIALS, "true"),
    ] {
        reply.insert(name, HeaderValue::from_static(value));
    }
}

/// Says that the slots are full, once a second at most.
fn log_slots_full() {
    static LAST: AtomicU64 = AtomicU64::new(0);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |since| since.as_secs());
    let last = LAST.load(Ordering::Relaxed);
    if now > last && LAST.compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed).is_ok() {
        eprintln!("[termhost] in-flight request cap reached ({MAX_IN_FLIGHT_REQUESTS}); answering 503 Retry-After");
    }
}
