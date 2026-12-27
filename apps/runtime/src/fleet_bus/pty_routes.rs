//! Route handlers under /pty: start, writes, resize, ownership, size, close and session listing.

#[allow(unused_imports)]
use super::*;

#[derive(Deserialize)]
pub(super) struct PtyStartRequest {
    id: String,
    program: String,
    cwd: String,
    model: String,
    effort: String,
    permission_mode: String,
    resume: String,
    rows: u16,
    cols: u16,
    #[serde(default)]
    terminal_role: Option<String>,
    /// Profile the tile runs as; the Bridge resolves its account. Absent = none.
    #[serde(default)]
    profile_id: Option<String>,
    /// Account the tile runs under (the Bridge resolved it into `env`); kept for reattach/restart.
    #[serde(default)]
    account_id: Option<String>,
    /// Optional freeform marker echoed on session listings and manifest rows.
    #[serde(default)]
    terminal_kind: Option<String>,
    kickoff: String,
    /// The user's global Fast toggle. Absent defaults false so older callers
    /// cannot opt into premium billing.
    #[serde(default)]
    fast: bool,
    /// Leave API keys and tokens in the child's environment. Absent defaults
    /// false: they are removed, as for every caller before this field.
    #[serde(default)]
    pass_api_keys: bool,
    /// Extra child environment (CLAUDE_CONFIG_DIR / CODEX_HOME select an account). Absent = none.
    #[serde(default)]
    env: std::collections::HashMap<String, String>,
    /// Where the starting viewer's cursor is, 1-based. With both, the runtime
    /// answers the console's opening cursor query for that viewer. Absent: the
    /// viewer answers, as for every caller before these fields.
    #[serde(default)]
    cursor_row: Option<u16>,
    #[serde(default)]
    cursor_col: Option<u16>,
    /// Viewer that owns the terminal from spawn. Absent = unowned until claimed.
    #[serde(default)]
    viewer: Option<String>,
    /// Writer protocol stamp; identified viewers must provide the supported version.
    #[serde(default)]
    viewer_version: Option<u32>,
}

#[derive(Deserialize)]
pub(super) struct PtyWriteRequest {
    id: String,
    data: String,
    /// Identifying viewer. Missing or blank is refused (409 viewer_required).
    #[serde(default)]
    viewer: Option<String>,
    /// Writer protocol stamp; identified viewers must provide the supported version.
    #[serde(default)]
    viewer_version: Option<u32>,
}

#[derive(Deserialize)]
pub(super) struct PtyResizeRequest {
    id: String,
    rows: u16,
    cols: u16,
    /// Identifying viewer; missing or blank is refused like on write.
    #[serde(default)]
    viewer: Option<String>,
    /// Writer protocol stamp; identified viewers must provide the supported version.
    #[serde(default)]
    viewer_version: Option<u32>,
}

#[derive(Deserialize)]
pub(super) struct PtyCloseRequest {
    id: String,
}

#[derive(Deserialize)]
pub(super) struct PtyClaimRequest {
    id: String,
    viewer: String,
    /// Viewer protocol version. Claims require the supported version; an
    /// omission fails closed with viewer_version_required.
    #[serde(default)]
    version: Option<u32>,
    /// Explicit takeover from another holder. Absent = false (claim only).
    #[serde(default)]
    takeover: bool,
}

#[derive(Deserialize)]
pub(super) struct PtyReleaseRequest {
    id: String,
    viewer: String,
}

pub(super) fn start(body: &str, sup: &PtySupervisor) -> (u16, String, Effect) {
    let req = match serde_json::from_str::<PtyStartRequest>(body) {
        Ok(req) => req,
        Err(_) => {
            return (
                400,
                json_response(json!({ "error": "bad json" })),
                Effect::None,
            )
        }
    };
    let start_viewer = req.viewer.clone();
    let start_version = req.viewer_version;
    if let Err(reject) = check_writer_version(start_version, request_viewer(&start_viewer)) {
        return owner_reject_response(reject, 500, "no such tile");
    }
    match sup.spawn_session(crate::pty::SpawnSessionRequest {
        id: req.id,
        program: req.program,
        cwd: req.cwd,
        model: req.model,
        effort: req.effort,
        permission_mode: req.permission_mode,
        resume: req.resume,
        rows: req.rows,
        cols: req.cols,
        terminal_role: req.terminal_role,
        profile_id: req.profile_id,
        account_id: req.account_id,
        terminal_kind: req.terminal_kind,
        kickoff: req.kickoff,
        fast: req.fast,
        pass_api_keys: req.pass_api_keys,
        env: req.env,
        viewer_cursor: crate::pty::viewer_cursor(req.cursor_row, req.cursor_col, req.rows, req.cols),
    }) {
        Ok(id) => {
            // The spawner owns its terminal from birth, so the first paint
            // never races a claim. Absent viewer = unowned as before.
            let effect = match request_viewer(&start_viewer) {
                Some(viewer) => match sup.claim_owner(&id, viewer, start_version, false) {
                    Ok(state) => owner_changed_effect(&id, &state),
                    Err(_) => Effect::None,
                },
                None => Effect::None,
            };
            (200, json_response(json!(id)), effect)
        }
        Err(err) => (500, json_response(json!({ "error": err })), Effect::None),
    }
}

pub(super) fn write(body: &str, sup: &PtySupervisor) -> (u16, String, Effect) {
    let req = match serde_json::from_str::<PtyWriteRequest>(body) {
        Ok(req) => req,
        Err(_) => {
            return (
                400,
                json_response(json!({ "error": "bad json" })),
                Effect::None,
            )
        }
    };
    let viewer = request_viewer(&req.viewer);
    if let Err(reject) = check_writer_version(req.viewer_version, viewer) {
        return owner_reject_response(reject, 500, "no such tile");
    }
    gated_write_response(
        sup.send_text_as(&req.id, &req.data, viewer),
        500,
        "no such tile",
    )
}

pub(super) fn resize(body: &str, sup: &PtySupervisor) -> (u16, String, Effect) {
    let req = match serde_json::from_str::<PtyResizeRequest>(body) {
        Ok(req) => req,
        Err(_) => {
            return (
                400,
                json_response(json!({ "error": "bad json" })),
                Effect::None,
            )
        }
    };
    let viewer = request_viewer(&req.viewer);
    if let Err(reject) = check_writer_version(req.viewer_version, viewer) {
        return owner_reject_response(reject, 500, "pty not found");
    }
    gated_write_response(
        sup.resize_as(&req.id, req.rows, req.cols, viewer),
        500,
        "pty not found",
    )
}

pub(super) fn claim(body: &str, sup: &PtySupervisor) -> (u16, String, Effect) {
    let req = match serde_json::from_str::<PtyClaimRequest>(body) {
        Ok(req) => req,
        Err(_) => {
            return (
                400,
                json_response(json!({ "error": "bad json" })),
                Effect::None,
            )
        }
    };
    let before = sup.owner_of(&req.id);
    match sup.claim_owner(&req.id, &req.viewer, req.version, req.takeover) {
        Ok(state) => {
            let effect = if before.as_ref() != Some(&state) {
                owner_changed_effect(&req.id, &state)
            } else {
                Effect::None
            };
            (
                200,
                json_response(json!({
                    "ok": true,
                    "owner": state.owner,
                    "epoch": state.epoch,
                    "version": crate::pty::VIEWER_PROTOCOL_VERSION,
                })),
                effect,
            )
        }
        Err(reject) => {
            let status = reject.status;
            let (owner, epoch) = match &reject.current {
                Some(state) => (json!(state.owner), json!(state.epoch)),
                None => (json!(null), json!(0)),
            };
            (
                status,
                json_response(json!({
                    "error": reject.reason,
                    "code": reject.code,
                    "owner": owner,
                    "epoch": epoch,
                })),
                Effect::None,
            )
        }
    }
}

pub(super) fn release(body: &str, sup: &PtySupervisor) -> (u16, String, Effect) {
    let req = match serde_json::from_str::<PtyReleaseRequest>(body) {
        Ok(req) => req,
        Err(_) => {
            return (
                400,
                json_response(json!({ "error": "bad json" })),
                Effect::None,
            )
        }
    };
    let before = sup.owner_of(&req.id);
    // Release is idempotent: a missing session or a stranger's
    // release still answers ok, freeing nobody.
    let state = match sup.release_owner(&req.id, &req.viewer) {
        Ok(Some(state)) => state,
        Ok(None) => crate::pty::OwnerState {
            owner: None,
            epoch: 0,
        },
        Err(reject) => return owner_reject_response(reject, 200, "no such session"),
    };
    let effect = if before.as_ref() != Some(&state) {
        owner_changed_effect(&req.id, &state)
    } else {
        Effect::None
    };
    (
        200,
        json_response(json!({
            "ok": true,
            "owner": state.owner,
            "epoch": state.epoch,
        })),
        effect,
    )
}

pub(super) fn owner(query: &str, sup: &PtySupervisor) -> (u16, String, Effect) {
    let id = match query_value(query, "id").filter(|id| !id.is_empty()) {
        Some(id) => id,
        None => {
            return (
                400,
                json_response(json!({ "error": "missing id" })),
                Effect::None,
            )
        }
    };
    match sup.owner_of(id) {
        Some(state) => (
            200,
            json_response(json!({
                "owner": state.owner,
                "epoch": state.epoch,
                "version": crate::pty::VIEWER_PROTOCOL_VERSION,
            })),
            Effect::None,
        ),
        None => (
            404,
            json_response(json!({ "error": "no such tile" })),
            Effect::None,
        ),
    }
}

pub(super) fn size(query: &str, sup: &PtySupervisor) -> (u16, String, Effect) {
    let id = match query_value(query, "id").filter(|id| !id.is_empty()) {
        Some(id) => id,
        None => {
            return (
                400,
                json_response(json!({ "error": "missing id" })),
                Effect::None,
            )
        }
    };
    match sup.size(id) {
        Ok(size) => (200, json_response(json!(size)), Effect::None),
        Err(err) => (500, json_response(json!({ "error": err })), Effect::None),
    }
}

pub(super) fn close(body: &str, sup: &PtySupervisor) -> (u16, String, Effect) {
    let req = match serde_json::from_str::<PtyCloseRequest>(body) {
        Ok(req) => req,
        Err(_) => {
            return (
                400,
                json_response(json!({ "error": "bad json" })),
                Effect::None,
            )
        }
    };
    // Success only once the child is confirmed gone. A survivor stays
    // tracked under its id, so the caller keeps the tile and retries.
    match sup.close_session(&req.id) {
        Ok(()) => (200, json_response(json!({ "ok": true })), Effect::None),
        Err(err) => (
            err.status(),
            json_response(json!({ "error": err.reason(), "code": err.code() })),
            Effect::None,
        ),
    }
}

pub(super) fn list_sessions(sup: &PtySupervisor) -> (u16, String, Effect) {
    match sup.list_sessions() {
        Ok(list) => (200, json_response(json!(list)), Effect::None),
        Err(err) => (500, json_response(json!({ "error": err })), Effect::None),
    }
}
