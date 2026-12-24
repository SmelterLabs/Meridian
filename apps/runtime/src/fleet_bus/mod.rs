use crate::pty::PtySupervisor;
use serde::Deserialize;
use serde_json::json;
use std::path::Path;
use hyper::Method;
mod auth;
pub(crate) use auth::{
    authorize, authorize_ws_upgrade, ensure_daemon_token, is_allowed_cors_origin,
    is_allowed_daemon_host, is_open_health, WsUpgradeAuthorization,
};
mod misc_routes;
pub use misc_routes::filter_opencode_models;
mod projects_routes;
mod pty_routes;

/// A side effect the recv loop performs after routing. `route()` stays pure and
/// socket-free for unit tests, returning events or shutdown intent to the loop.
#[derive(Debug, PartialEq)]
pub enum Effect {
    None,
    Emit {
        event: String,
        payload: serde_json::Value,
    },
    Shutdown,
}

const PORT_RANGE: std::ops::RangeInclusive<u16> = 8750..=8750;
const FIRST_ENTER_DELAY_MS: u64 = 400;
const SECOND_ENTER_DELAY_MS: u64 = 600;

/// Two-write submit used by the Claude cost-picker auto-answer in `pty/spawn.rs`.
/// With `enter`, the PTY gets four separate writes: text, ESC, then two lone `\r`
/// keypresses spaced so TUI agents treat Enter as a discrete submit rather than
/// pasted multi-line content.
pub(crate) fn send_two_write(
    sup: &PtySupervisor,
    id: &str,
    text: &str,
    enter: bool,
) -> Result<(), String> {
    send_two_write_with(
        |chunk| sup.send_text(id, chunk),
        text,
        enter,
        |millis| {
            std::thread::sleep(std::time::Duration::from_millis(millis));
        },
    )
}

fn send_two_write_with<F, P>(
    mut send: F,
    text: &str,
    enter: bool,
    mut pause_before_enter: P,
) -> Result<(), String>
where
    F: FnMut(&str) -> Result<(), String>,
    P: FnMut(u64),
{
    send(text)?;
    if enter {
        let _ = send("\x1b");
        pause_before_enter(50);
        pause_before_enter(FIRST_ENTER_DELAY_MS);
        let _ = send("\r");
        pause_before_enter(SECOND_ENTER_DELAY_MS);
        let _ = send("\r");
    }
    Ok(())
}

/// Max age of last PTY output to still count as busy during graceful shutdown.
const BUSY_RECENCY_MS: u64 = 2000;

pub(crate) fn is_busy_by_recency(now_ms: u64, last_output_ms: u64) -> bool {
    now_ms.saturating_sub(last_output_ms) <= BUSY_RECENCY_MS
}

fn json_response(value: serde_json::Value) -> String {
    serde_json::to_string(&value)
        .unwrap_or_else(|_| r#"{"error":"json encode failed"}"#.to_string())
}

/// `viewer` field, normalized: missing or blank is `None`.
fn request_viewer(viewer: &Option<String>) -> Option<&str> {
    viewer.as_deref().map(str::trim).filter(|v| !v.is_empty())
}

/// Map an ownership refusal to its wire shape. Pre-ownership routes keep
/// their legacy missing-tile response; everything else maps verbatim.
fn owner_reject_response(
    reject: crate::pty::OwnerReject,
    missing_status: u16,
    missing_error: &str,
) -> (u16, String, Effect) {
    if reject.code == "no_such_session" {
        return (
            missing_status,
            json_response(json!({ "error": missing_error })),
            Effect::None,
        );
    }
    let (owner, epoch) = match &reject.current {
        Some(state) => (json!(state.owner), json!(state.epoch)),
        None => (json!(null), json!(0)),
    };
    (
        reject.status,
        json_response(json!({
            "error": reject.reason,
            "code": reject.code,
            "owner": owner,
            "epoch": epoch,
        })),
        Effect::None,
    )
}

/// Broadcast an ownership change to every attached viewer.
fn owner_changed_effect(id: &str, state: &crate::pty::OwnerState) -> Effect {
    Effect::Emit {
        event: "pty:owner".to_string(),
        payload: json!({ "id": id, "owner": state.owner, "epoch": state.epoch }),
    }
}

/// Refuse a writer stamp the runtime does not speak. Identified viewers must
/// negotiate explicitly; a missing viewer is left to `authorize_write` for the
/// clearer `viewer_required` response.
fn check_writer_version(
    version: Option<u32>,
    viewer: Option<&str>,
) -> Result<(), crate::pty::OwnerReject> {
    if version.is_none() {
        if let Some(id) = viewer {
            return Err(crate::pty::OwnerReject {
                status: 409,
                code: "viewer_version_required",
                reason: format!(
                    "viewer {id} must negotiate protocol version {} before writing",
                    crate::pty::VIEWER_PROTOCOL_VERSION
                ),
                current: None,
            });
        }
        return Ok(());
    }
    match version {
        Some(v) if v != crate::pty::VIEWER_PROTOCOL_VERSION => Err(crate::pty::OwnerReject {
            status: 400,
            code: "version_mismatch",
            reason: format!(
                "unsupported viewer protocol version {v}; this runtime speaks version {}",
                crate::pty::VIEWER_PROTOCOL_VERSION
            ),
            current: None,
        }),
        _ => Ok(()),
    }
}

/// Map a one-shot fenced write/resize to its wire shape. Rejections map like
/// the upfront gate; IO failures keep the legacy 500 error body.
fn gated_write_response(
    result: Result<(), crate::pty::GatedWriteError>,
    missing_status: u16,
    missing_error: &str,
) -> (u16, String, Effect) {
    match result {
        Ok(()) => (200, json_response(json!({ "ok": true })), Effect::None),
        Err(crate::pty::GatedWriteError::Rejected(reject)) => {
            owner_reject_response(reject, missing_status, missing_error)
        }
        Err(crate::pty::GatedWriteError::Failed(err)) => {
            (500, json_response(json!({ "error": err })), Effect::None)
        }
    }
}

fn query_value<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    query.split('&').find_map(|part| {
        let (k, v) = part.split_once('=')?;
        (k == key).then_some(v)
    })
}

/// Percent-decode one query value. Folder paths arrive `encodeURIComponent`-encoded
/// (`C%3A%5Cdev%5CMeridian`), so the raw value is never a usable path. Invalid escapes
/// pass through verbatim rather than dropping bytes.
pub(crate) fn decode_query_value(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok();
            if let Some(byte) = hex.and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
                out.push(byte);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub(crate) fn route(
    method: &Method,
    url: &str,
    body: &str,
    sup: &PtySupervisor,
) -> (u16, String, Effect) {
    let (path, query) = url.split_once('?').unwrap_or((url, ""));
    match (method, path) {
        // A cache miss starts the CLI. POST uses the Runtime's mutation admission check.
        (&Method::POST, "/opencode/models") => misc_routes::opencode_models(),
        // Desktop-app launcher (the Mission Control rail buttons). The browser tab
        // cannot launch a local app; the daemon can. Input is the app NAME only —
        // `resolve_app`'s closed match is the allowlist, and no path, argument or
        // working directory is ever taken from the request body.
        (&Method::POST, "/external-apps/open") => misc_routes::external_apps_open(body),
        // Which of those apps are installed here. Reads folder names only.
        (&Method::GET, "/external-apps") => misc_routes::external_apps_list(),
        (&Method::GET, "/projects/recent-sessions") => projects_routes::recent_sessions(query),
        (&Method::POST, "/pty/start") => pty_routes::start(body, sup),
        (&Method::POST, "/pty/write") => pty_routes::write(body, sup),
        (&Method::POST, "/pty/resize") => pty_routes::resize(body, sup),
        (&Method::POST, "/pty/claim") => pty_routes::claim(body, sup),
        (&Method::POST, "/pty/release") => pty_routes::release(body, sup),
        (&Method::GET, "/pty/owner") => pty_routes::owner(query, sup),
        (&Method::GET, "/pty/size") => pty_routes::size(query, sup),
        (&Method::POST, "/pty/close") => pty_routes::close(body, sup),
        (&Method::POST, "/daemon/shutdown") => misc_routes::daemon_shutdown(query, sup),
        (&Method::GET, "/pty/list_sessions") => pty_routes::list_sessions(sup),
        (&Method::GET, "/fleet/manifest") => misc_routes::fleet_manifest(),
        // Native folder picker for the browser cockpit's "Browse for a folder…".
        // Body carries no picker input, so it is only validated as empty/JSON —
        // the chooser script (PICK_FOLDER_PS) is a fixed constant with nothing
        // interpolated from the request.
        (&Method::POST, "/dialog/pick-folder") => misc_routes::pick_folder(body),
        _ => (
            400,
            json_response(json!({ "error": "unknown route" })),
            Effect::None,
        ),
    }
}

#[cfg(test)]
mod tests;
