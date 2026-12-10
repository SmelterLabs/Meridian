//! Authorisation, Host, Origin and CSRF checks for the Runtime HTTP and WebSocket listeners.

#[allow(unused_imports)]
use super::*;

pub(super) const DAEMON_TOKEN_FILE: &str = "daemon-token";

pub(crate) fn constant_time_eq(a: &str, b: &str) -> bool {
    let a_bytes = a.as_bytes();
    let b_bytes = b.as_bytes();
    if a_bytes.len() != b_bytes.len() {
        return false;
    }
    a_bytes
        .iter()
        .zip(b_bytes.iter())
        .fold(0u8, |acc, (&x, &y)| acc | (x ^ y))
        == 0
}

/// Bearer auth for every caller, loopback included. Loopback is not a credential:
/// the Bridge and PM tools present the daemon token. The HTTP listener still binds
/// loopback only. Pure — unit-tested. The open `GET /health` route is exempted by the caller, not here.
pub(crate) fn authorize(_peer_is_loopback: bool, auth_header: Option<&str>, token: &str) -> bool {
    if token.is_empty() {
        return false;
    }
    let Some(header) = auth_header.map(str::trim) else {
        return false;
    };
    let expected = format!("Bearer {token}");
    constant_time_eq(header, &expected)
}

/// Parse `token` parameter from URL query string (e.g. `token=secret` or `foo=1&token=secret`).
pub(crate) fn parse_token_from_query(query: &str) -> Option<&str> {
    for pair in query.split('&') {
        let mut parts = pair.splitn(2, '=');
        let key = parts.next()?;
        if key.eq_ignore_ascii_case("token") {
            let val = parts.next()?;
            if !val.is_empty() {
                return Some(val);
            }
        }
    }
    None
}

/// Authorization check for WebSocket connections.
/// Loopback and non-loopback clients both present the daemon token in `?token=` or `Authorization: Bearer`.
pub(crate) fn authorize_ws(
    _peer_is_loopback: bool,
    query: Option<&str>,
    auth_header: Option<&str>,
    token: &str,
) -> bool {
    if token.is_empty() {
        return false;
    }
    if let Some(q) = query {
        if let Some(q_token) = parse_token_from_query(q) {
            // Note: WebSocket accepts token via ?token= query parameter because the browser
            // WebSocket API cannot set custom HTTP headers on WS handshake connections.
            if constant_time_eq(q_token, token) {
                return true;
            }
        }
    }
    authorize(false, auth_header, token)
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum WsUpgradeAuthorization {
    Allowed,
    ForbiddenOrigin,
    Unauthorized,
}

/// Authorize a terminal WebSocket upgrade before any client subscribes or receives replay.
/// Browser clients always send Origin and must come from an Meridian-served local origin. Native
/// and internal clients may omit Origin. Every client still presents the daemon token.
pub(crate) fn authorize_ws_upgrade(
    peer_is_loopback: bool,
    origin: Option<&str>,
    query: Option<&str>,
    auth_header: Option<&str>,
    token: &str,
) -> WsUpgradeAuthorization {
    if let Some(origin) = origin {
        let trusted_browser_origin = is_allowed_cors_origin(origin, 0)
            || PORT_RANGE
                .clone()
                .any(|port| is_allowed_cors_origin(origin, port));
        if !trusted_browser_origin {
            return WsUpgradeAuthorization::ForbiddenOrigin;
        }
    }

    if authorize_ws(peer_is_loopback, query, auth_header, token) {
        WsUpgradeAuthorization::Allowed
    } else {
        WsUpgradeAuthorization::Unauthorized
    }
}

pub(crate) const ALLOWED_CORS_ORIGINS: &[&str] =
    &["http://localhost:8740", "http://127.0.0.1:8740"];

/// Returns true if `origin` matches the explicit allowed origin list or the daemon's own HTTP port.
pub(crate) fn is_allowed_cors_origin(origin: &str, http_port: u16) -> bool {
    let trimmed = origin.trim();
    for &allowed in ALLOWED_CORS_ORIGINS {
        if trimmed.eq_ignore_ascii_case(allowed) {
            return true;
        }
    }
    http_port > 0
        && (trimmed.eq_ignore_ascii_case(&format!("http://localhost:{http_port}"))
            || trimmed.eq_ignore_ascii_case(&format!("http://127.0.0.1:{http_port}")))
}

/// True when the request is open GET /health (liveness, no auth).
pub(crate) fn is_open_health(method: &Method, url: &str) -> bool {
    let path = url.split('?').next().unwrap_or(url);
    *method == Method::Get && path == "/health"
}

/// Ensure `<dir>/daemon-token` exists (32 random bytes as hex). Returns the token.
/// Pure-ish: only filesystem; testable with a temp dir.
pub(crate) fn ensure_daemon_token(dir: &Path) -> Result<String, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("daemon-token dir: {e}"))?;
    let path = dir.join(DAEMON_TOKEN_FILE);
    if path.is_file() {
        let existing =
            std::fs::read_to_string(&path).map_err(|e| format!("daemon-token read: {e}"))?;
        let trimmed = existing.trim().to_string();
        if !trimmed.is_empty() {
            return Ok(trimmed);
        }
    }
    let token = generate_token_hex();
    std::fs::write(&path, format!("{token}\n")).map_err(|e| format!("daemon-token write: {e}"))?;
    Ok(token)
}

pub(super) fn generate_token_hex() -> String {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).expect("OS CSPRNG unavailable for daemon token");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Hostname portion of an HTTP Host header (port stripped). IPv6 bracket form preserved.
pub(crate) fn host_header_hostname(host: &str) -> &str {
    let host = host.trim();
    if host.starts_with('[') {
        if let Some(end) = host.find(']') {
            return &host[..=end];
        }
        return host;
    }
    match host.rfind(':') {
        Some(i) if host[i + 1..].chars().all(|c| c.is_ascii_digit()) => &host[..i],
        _ => host,
    }
}

/// True when Host names loopback (`localhost`, `127.0.0.1`, `::1`). The daemon binds loopback
/// only and remote browsers reach it through the Bridge, so tailnet names and `0.0.0.0` are
/// refused (DNS-rebinding guard). Missing/empty Host is rejected (HTTP/1.1 requires Host).
pub(crate) fn is_allowed_daemon_host(host_header: Option<&str>) -> bool {
    let Some(raw) = host_header.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let host = host_header_hostname(raw);
    host.eq_ignore_ascii_case("localhost")
        || host == "127.0.0.1"
        || host.eq_ignore_ascii_case("[::1]")
        || host == "::1"
}
