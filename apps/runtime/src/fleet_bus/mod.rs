use crate::pty::{PtySupervisor, WriteLease};
use serde::Deserialize;
use serde_json::json;
use std::path::Path;
use tiny_http::Method;
mod auth;
pub(crate) use auth::{authorize, WsUpgradeAuthorization, authorize_ws_upgrade, is_allowed_cors_origin, is_open_health, ensure_daemon_token, is_allowed_daemon_host};
mod misc_routes;
pub use misc_routes::filter_opencode_models;
mod projects_routes;
mod seats_routes;
mod tiles_routes;
mod pty_routes;
#[cfg(test)]
use pty_routes::{parse_start_intent, ParsedStartIntent};

/// A side effect the recv loop performs after routing. `route()` has no
/// AppHandle (kept pure + socket-free for unit tests), so instead of emitting a
/// Tauri event itself it returns the intent and the loop emits it.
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

/// The idle-tile submit used by `/tiles/send` (with `enter`), `/pty/send_submit`
/// and the cost-picker auto-answer in `pty.rs`. With `enter`, the PTY gets four
/// SEPARATE writes:
///
/// 1. the text;
/// 2. `ESC` (`\x1b`) straight after it;
/// 3. a lone `\r` 450 ms later (50 ms + `FIRST_ENTER_DELAY_MS`);
/// 4. a second lone `\r` `SECOND_ENTER_DELAY_MS` (600 ms) after that.
///
/// Without `enter` only the text is written. Only a failure of the text write is
/// reported; the Esc and Enter writes are best-effort. Because of the Esc this
/// must never be used on a tile mid-turn (Esc cancels a running turn): the busy
/// path is `send_while_busy`, text then one `\r`, no Esc.
///
/// Why separate writes: TUI agents (codex/claude) treat text + a trailing newline
/// in ONE write as pasted multi-line content and do NOT submit; a discrete Enter
/// in its own read cycle fires the submit. 40 ms was too tight (they coalesced);
/// ~400 ms reliably reads as a discrete keypress. Enter = `\r` (what xterm sends),
/// `\n` alone never submits. Post-boot settle can swallow a single `\r`; the
/// second one is a no-op when the first succeeded.
///
/// Callers that schedule more: `/pty/send_submit` (always) and `/tiles/send`
/// with `enter` also arm `schedule_kickoff_resend`, a bare `\r` 3 s later if the
/// tile produced no output meanwhile. So one idle submit sends two Enters, or
/// three when the tile stays silent.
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

/// Route-facing tile-send: every chunk is a fenced one-shot, so a takeover
/// mid-sequence stops the remainder instead of finishing a stale submit.
pub(crate) fn send_two_write_as<P>(
    sup: &PtySupervisor,
    id: &str,
    text: &str,
    enter: bool,
    lease: &WriteLease,
    pause_before_enter: P,
) -> Result<(), String>
where
    P: FnMut(u64),
{
    send_two_write_with(
        |chunk| sup.send_text_leased(id, lease, chunk).map_err(gated_chunk_error),
        text,
        enter,
        pause_before_enter,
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

/// Max age of last pty output to still count as mid-turn busy.
/// Measured: max intra-turn gap ~800ms (TUI chrome repaints during a turn, including
/// silent thinking); idle tiles stay quiet for minutes. 2000ms = 2.5× margin.
const BUSY_RECENCY_MS: u64 = 2000;

/// Busy = recent pty output. Replaces the old "esc to interrupt" tail scan — that
/// string never appears in this Claude Code build's TUI (live-verified).
pub(crate) fn is_busy_by_recency(now_ms: u64, last_output_ms: u64) -> bool {
    now_ms.saturating_sub(last_output_ms) <= BUSY_RECENCY_MS
}

/// Mid-turn send: type text into Claude's native input queue, pause, one Enter.
/// No ESC (would cancel the running turn), no second \r, no kickoff re-send.
fn send_while_busy_with<F, P>(
    mut send: F,
    text: &str,
    mut pause_before_enter: P,
) -> Result<(), String>
where
    F: FnMut(&str) -> Result<(), String>,
    P: FnMut(u64),
{
    send(text)?;
    pause_before_enter(FIRST_ENTER_DELAY_MS);
    send("\r")?;
    Ok(())
}

fn send_while_busy<P>(
    sup: &PtySupervisor,
    id: &str,
    text: &str,
    lease: &WriteLease,
    pause_before_enter: P,
) -> Result<(), String>
where
    P: FnMut(u64),
{
    send_while_busy_with(
        |chunk| sup.send_text_leased(id, lease, chunk).map_err(gated_chunk_error),
        text,
        pause_before_enter,
    )
}

fn json_response(value: serde_json::Value) -> String {
    serde_json::to_string(&value)
        .unwrap_or_else(|_| r#"{"error":"json encode failed"}"#.to_string())
}

/// `viewer` field, normalized: missing or blank is unidentified automation.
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

/// Refuse a writer stamp the runtime does not speak. Normal browser viewers
/// must negotiate explicitly; the reserved PM automation identity retains its
/// no-stamp exception. A missing viewer is left to authorize_write for the
/// clearer viewer_required response.
fn check_writer_version(
    version: Option<u32>,
    viewer: Option<&str>,
) -> Result<(), crate::pty::OwnerReject> {
    if version.is_none() {
        if viewer.is_some_and(|id| id != crate::pty::PM_AUTOMATION_VIEWER) {
            return Err(crate::pty::OwnerReject {
                status: 409,
                code: "viewer_version_required",
                reason: format!(
                    "viewer {} must negotiate protocol version {} before writing",
                    viewer.unwrap_or_default(),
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

/// A fenced chunk inside a multi-write sequence reports its refusal as the
/// human reason; the upfront authorize already gave the common case its
/// structured 409, so a mid-sequence takeover still fails safe with the
/// holder named even though the shape degrades to the legacy 500.
fn gated_chunk_error(err: crate::pty::GatedWriteError) -> String {
    match err {
        crate::pty::GatedWriteError::Rejected(reject) => reject.reason,
        crate::pty::GatedWriteError::Failed(failed) => failed,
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

pub(crate) fn should_schedule_double_submit(path: &str, enter: bool) -> bool {
    path == "/pty/send_submit" || (path == "/tiles/send" && enter)
}

/// Kickoff +3s re-send fires only when the tile produced no new output after the
/// initial send. Any progress means the CLI already took the first submit — a
/// follow-up ESC/Enter would cancel the turn (live-hit on grok/antigravity).
pub(crate) fn should_resend(len_at_send: u64, len_now: u64) -> bool {
    len_now <= len_at_send
}

/// Bare Enter only — never `send_two_write` (it writes an Esc after the text,
/// and an Esc cancels an active turn).
pub(crate) const KICKOFF_RESEND_PAYLOAD: &str = "\r";

/// After the 3s wait: re-send bare Enter only if output has not advanced.
/// Injected olen/send keep this unit-testable without sleeping or a real PTY.
fn kickoff_resend_if_stalled<OLen, Send>(len_at_send: u64, olen: OLen, mut send: Send) -> bool
where
    OLen: FnOnce() -> Option<u64>,
    Send: FnMut(&str) -> Result<(), String>,
{
    let len_now = olen().unwrap_or(len_at_send);
    if should_resend(len_at_send, len_now) {
        let _ = send(KICKOFF_RESEND_PAYLOAD);
        true
    } else {
        false
    }
}

fn schedule_kickoff_resend(
    sup: &PtySupervisor,
    id: &str,
    len_at_send: u64,
    lease: crate::pty::WriteLease,
) {
    let sup_c = sup.clone();
    let id_c = id.to_string();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(3000));
        // The delayed Enter presents the submit's lease: it is re-validated
        // atomically with its send, so a takeover inside the 3 s window
        // refuses it instead of submitting for the new holder.
        // PM-automation leases bypass the fence, as at submit time.
        let _ = kickoff_resend_if_stalled(
            len_at_send,
            || sup_c.output_count(&id_c),
            |chunk| {
                sup_c
                    .send_text_leased(&id_c, &lease, chunk)
                    .map_err(gated_chunk_error)
            },
        );
    });
}

pub(crate) fn route(
    method: &Method,
    url: &str,
    body: &str,
    sup: &PtySupervisor,
) -> (u16, String, Effect) {
    route_with_registry(method, url, body, sup, None)
}

fn route_with_registry(
    method: &Method,
    url: &str,
    body: &str,
    sup: &PtySupervisor,
    projects_path: Option<&Path>,
) -> (u16, String, Effect) {
    route_with_pause(
        method,
        url,
        body,
        sup,
        projects_path,
        |millis| std::thread::sleep(std::time::Duration::from_millis(millis)),
    )
}

fn route_with_pause<P>(
    method: &Method,
    url: &str,
    body: &str,
    sup: &PtySupervisor,
    projects_path: Option<&Path>,
    mut pause_before_enter: P,
) -> (u16, String, Effect)
where
    P: FnMut(u64),
{
    let (path, query) = url.split_once('?').unwrap_or((url, ""));
    match (method, path) {
        // A cache miss starts the CLI. POST uses the Runtime's mutation admission check.
        (Method::Post, "/opencode/models") => misc_routes::opencode_models(),
        // Desktop-app launcher (the Mission Control rail buttons). The browser tab
        // cannot launch a local app; the daemon can. Input is the app NAME only —
        // `resolve_app`'s closed match is the allowlist, and no path, argument or
        // working directory is ever taken from the request body.
        (Method::Post, "/external-apps/open") => misc_routes::external_apps_open(body),
        (Method::Get, "/projects/recent-sessions") => projects_routes::recent_sessions(query),
        (Method::Post, "/pty/start") => pty_routes::start(body, sup, projects_path),
        (Method::Post, "/pty/write") => pty_routes::write(body, sup),
        (Method::Post, "/pty/resize") => pty_routes::resize(body, sup),
        (Method::Post, "/pty/claim") => pty_routes::claim(body, sup),
        (Method::Post, "/pty/release") => pty_routes::release(body, sup),
        (Method::Get, "/pty/owner") => pty_routes::owner(query, sup),
        (Method::Get, "/pty/size") => pty_routes::size(query, sup),
        (Method::Post, "/pty/close") => pty_routes::close(body, sup),
        (Method::Post, "/daemon/shutdown") => misc_routes::daemon_shutdown(query, sup),
        (Method::Get, "/pty/read_tail") => pty_routes::read_tail(query, sup),
        (Method::Get, "/pty/list_sessions") => pty_routes::list_sessions(query, sup),
        (Method::Get, "/pty/list_tiles") => pty_routes::list_tiles(sup),
        (Method::Post, "/pty/send_submit") => pty_routes::send_submit(path, body, sup, &mut pause_before_enter),
        (Method::Post, "/tiles/send") => tiles_routes::send(path, body, sup, &mut pause_before_enter),
        (Method::Get, "/tiles/read") => tiles_routes::read(query, sup),
        (Method::Post, "/tiles/spawn") => tiles_routes::spawn(body, sup),
        (Method::Post, "/tiles/close") => tiles_routes::close(body),
        (Method::Get, "/seats/resume") => seats_routes::get_resume(query),
        (Method::Post, "/seats/resume") => seats_routes::set_resume(body),
        (Method::Get, "/fleet/manifest") => misc_routes::fleet_manifest(),
        // Native folder picker for the browser cockpit's "Browse for a folder…".
        // Body carries no picker input, so it is only validated as empty/JSON —
        // the chooser script (PICK_FOLDER_PS) is a fixed constant with nothing
        // interpolated from the request.
        (Method::Post, "/dialog/pick-folder") => misc_routes::pick_folder(body),
        _ => (
            400,
            json_response(json!({ "error": "unknown route" })),
            Effect::None,
        ),
    }
}

#[cfg(test)]
mod tests;
