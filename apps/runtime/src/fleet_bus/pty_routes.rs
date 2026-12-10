//! Route handlers under /pty: start, writes, resize, ownership, size, close, reads and listings.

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
    seat_role: Option<String>,
    /// Profile the tile runs as; the Bridge resolves its account. Absent = none.
    #[serde(default)]
    profile_id: Option<String>,
    /// Account the tile runs under (the Bridge resolved it into `env`); kept for reattach/restart.
    #[serde(default)]
    account_id: Option<String>,
    kickoff: String,
    /// The user's global Fast toggle. Absent defaults false so older callers
    /// cannot opt into premium billing.
    #[serde(default)]
    fast: bool,
    /// Extra child environment (CLAUDE_CONFIG_DIR / CODEX_HOME select an account). Absent = none.
    #[serde(default)]
    env: std::collections::HashMap<String, String>,
    /// Viewer that owns the seat from spawn. Absent = unowned until claimed.
    #[serde(default)]
    viewer: Option<String>,
    /// Writer protocol stamp; ordinary viewers must provide the supported version.
    /// Only the reserved PM automation viewer may omit it.
    #[serde(default)]
    viewer_version: Option<u32>,
}

/// Explicit start intent from the raw request body. Null, partial, wrong-type
/// or both-supplied forms are invalid intent, not absent legacy.
pub(super) enum ParsedStartIntent {
    Legacy,
    Freeform,
    Registered { project_folder: String, seat_id: String },
}

/// Parse the additive intent fields off a `/pty/start` body. Returns the
/// intent plus the parsed JSON value for the typed request decode. `Err`
/// carries "bad json" for a malformed body and a bounded reason otherwise.
pub(super) fn parse_start_intent(body: &str) -> Result<(ParsedStartIntent, serde_json::Value), String> {
    let value: serde_json::Value = serde_json::from_str(body).map_err(|_| "bad json".to_string())?;
    let Some(obj) = value.as_object() else {
        return Err("bad json".to_string());
    };
    let has_registered = obj.contains_key("registered_seat");
    let has_kind = obj.contains_key("terminal_kind");
    if has_registered && has_kind {
        return Err("supply exactly one of registered_seat or terminal_kind".to_string());
    }
    if has_registered {
        let seat = &obj["registered_seat"];
        let Some(seat_obj) = seat.as_object() else {
            return Err("registered_seat must be an object".to_string());
        };
        if seat_obj.len() != 2
            || !seat_obj.contains_key("project_folder")
            || !seat_obj.contains_key("seat_id")
        {
            return Err(
                "registered_seat must have exactly the fields project_folder and seat_id"
                    .to_string(),
            );
        }
        match (
            seat_obj.get("project_folder").and_then(|v| v.as_str()),
            seat_obj.get("seat_id").and_then(|v| v.as_str()),
        ) {
            (Some(project_folder), Some(seat_id)) => Ok((
                ParsedStartIntent::Registered {
                    project_folder: project_folder.to_string(),
                    seat_id: seat_id.to_string(),
                },
                value,
            )),
            _ => Err("registered_seat fields must be strings".to_string()),
        }
    } else if has_kind {
        match obj.get("terminal_kind").and_then(|v| v.as_str()) {
            Some("freeform") => Ok((ParsedStartIntent::Freeform, value)),
            _ => Err("terminal_kind must be the string \"freeform\"".to_string()),
        }
    } else {
        Ok((ParsedStartIntent::Legacy, value))
    }
}

#[derive(Deserialize)]
pub(super) struct PtyWriteRequest {
    id: String,
    data: String,
    /// Identifying viewer. Missing or blank is refused (409 viewer_required);
    /// PM automation writes as the reserved `pm-automation` identity.
    #[serde(default)]
    viewer: Option<String>,
    /// Writer protocol stamp; ordinary viewers must provide the supported version.
    /// Only the reserved PM automation viewer may omit it.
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
    /// Writer protocol stamp; ordinary viewers must provide the supported version.
    /// Only the reserved PM automation viewer may omit it.
    #[serde(default)]
    viewer_version: Option<u32>,
}

#[derive(Deserialize)]
pub(super) struct PtyCloseRequest {
    id: String,
}

#[derive(Deserialize)]
pub(super) struct PtySendSubmitRequest {
    id: String,
    text: String,
    /// Identifying viewer; missing or blank is refused like on write.
    #[serde(default)]
    viewer: Option<String>,
    /// Writer protocol stamp; ordinary viewers must provide the supported version.
    /// Only the reserved PM automation viewer may omit it.
    #[serde(default)]
    viewer_version: Option<u32>,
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

pub(super) fn start(body: &str, sup: &PtySupervisor, projects_path: Option<&Path>) -> (u16, String, Effect) {
    let (intent, value) = match parse_start_intent(body) {
        Ok(pair) => pair,
        Err(reason) if reason == "bad json" => {
            return (
                400,
                json_response(json!({ "error": "bad json" })),
                Effect::None,
            )
        }
        Err(reason) => {
            return (
                400,
                json_response(json!({
                    "error": reason,
                    "code": crate::pty::CODE_INVALID_SEAT_INTENT
                })),
                Effect::None,
            )
        }
    };
    let req = match serde_json::from_value::<PtyStartRequest>(value) {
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
    if request_viewer(&start_viewer) == Some(crate::pty::PM_AUTOMATION_VIEWER) {
        return owner_reject_response(
            crate::pty::OwnerReject {
                status: 400,
                code: "reserved_viewer",
                reason: format!(
                    "viewer id {:?} is reserved for PM automation and cannot claim ownership",
                    crate::pty::PM_AUTOMATION_VIEWER
                ),
                current: None,
            },
            500,
            "no such tile",
        );
    }
    // Registry reads and canonicalization happen here, outside the
    // supervisor's sessions mutex; the supervisor decides admission
    // atomically on the registry-derived key.
    let registry = projects_path
        .map(Path::to_path_buf)
        .unwrap_or_else(crate::projects::worker_registry_path);
    let spawn_intent = match intent {
        ParsedStartIntent::Legacy => {
            match crate::projects::registered_worker_folder_at(&registry, &req.cwd) {
                Ok(None) => crate::pty::SpawnIntent::Legacy,
                Ok(Some(_)) => {
                    return (
                        409,
                        json_response(json!({
                            "error": "the requested cwd is a registered worker folder; supply registered_seat or terminal_kind",
                            "code": crate::pty::CODE_REGISTERED_SEAT_IDENTITY_REQUIRED
                        })),
                        Effect::None,
                    )
                }
                Err(_) => {
                    return (
                        503,
                        json_response(json!({
                            "error": "the projects registry could not be read or validated; no seat admission",
                            "code": crate::pty::CODE_REGISTERED_SEAT_REGISTRY_UNAVAILABLE
                        })),
                        Effect::None,
                    )
                }
            }
        }
        ParsedStartIntent::Freeform => crate::pty::SpawnIntent::Freeform,
        ParsedStartIntent::Registered { project_folder, seat_id } => {
            let record = match crate::projects::resolve_registered_seat_at(
                &registry,
                &project_folder,
                &seat_id,
            ) {
                Ok(record) => record,
                Err(crate::projects::RegisteredSeatLookupError::Registry(_)) => {
                    return (
                        503,
                        json_response(json!({
                            "error": "the projects registry could not be read or validated; no seat admission",
                            "code": crate::pty::CODE_REGISTERED_SEAT_REGISTRY_UNAVAILABLE
                        })),
                        Effect::None,
                    )
                }
                Err(crate::projects::RegisteredSeatLookupError::Unavailable(reason)) => {
                    return (
                        409,
                        json_response(json!({
                            "error": reason,
                            "code": crate::pty::CODE_REGISTERED_SEAT_UNAVAILABLE
                        })),
                        Effect::None,
                    )
                }
            };
            if !crate::projects::folders_equivalent(&record.worker_folder, &req.cwd) {
                return (
                    409,
                    json_response(json!({
                        "error": "the requested cwd does not match the registered worker folder",
                        "code": crate::pty::CODE_REGISTERED_SEAT_UNAVAILABLE
                    })),
                    Effect::None,
                );
            }
            crate::pty::SpawnIntent::Registered(crate::pty::RegisteredSeatAdmission {
                project_folder: record.project_folder,
                seat_id: record.seat_id,
                project_folder_key: record.project_folder_key,
                worker_folder_key: record.worker_folder_key,
            })
        }
    };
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
        seat_role: req.seat_role,
        profile_id: req.profile_id,
        account_id: req.account_id,
        kickoff: req.kickoff,
        fast: req.fast,
        env: req.env,
        intent: spawn_intent,
    }) {
        Ok(crate::pty::StartOutcome::Plain(id)) => {
            // The spawner owns its seat from birth, so the first paint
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
        Ok(crate::pty::StartOutcome::Registered(result)) => {
            // A created start claims ownership exactly like a plain
            // one; a reuse never runs the start-path claim.
            let effect = if result.reused {
                Effect::None
            } else {
                match request_viewer(&start_viewer) {
                    Some(viewer) => match sup
                        .claim_owner(&result.id, viewer, start_version, false)
                    {
                        Ok(state) => owner_changed_effect(&result.id, &state),
                        Err(_) => Effect::None,
                    },
                    None => Effect::None,
                }
            };
            let body =
                serde_json::to_value(&*result).unwrap_or(serde_json::Value::Null);
            (200, json_response(body), effect)
        }
        Err(err) => {
            if err.code.is_empty() {
                (500, json_response(json!({ "error": err.reason })), Effect::None)
            } else {
                (
                    err.status,
                    json_response(json!({ "error": err.reason, "code": err.code })),
                    Effect::None,
                )
            }
        }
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

pub(super) fn read_tail(query: &str, sup: &PtySupervisor) -> (u16, String, Effect) {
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
    let max_bytes = query_value(query, "max_bytes")
        .and_then(|mb| mb.parse::<usize>().ok())
        .unwrap_or(8192);
    let tail = sup.read_tail(id, max_bytes).unwrap_or_default();
    (200, json_response(json!(tail)), Effect::None)
}

pub(super) fn list_sessions(query: &str, sup: &PtySupervisor) -> (u16, String, Effect) {
    // Replay buffers (up to 256 KiB each) only on request: the 5 s rail poll and
    // the Bridge never read them; `scripts/pm/grepscreen.py` asks with `buffers=1`.
    let listing = if query_value(query, "buffers") == Some("1") {
        sup.list_sessions_with_buffers()
    } else {
        sup.list_sessions()
    };
    match listing {
        Ok(list) => (200, json_response(json!(list)), Effect::None),
        Err(err) => (500, json_response(json!({ "error": err })), Effect::None),
    }
}

pub(super) fn list_tiles(sup: &PtySupervisor) -> (u16, String, Effect) {
    (200, json_response(json!(sup.tile_infos())), Effect::None)
}

pub(super) fn send_submit(path: &str, body: &str, sup: &PtySupervisor, mut pause_before_enter: impl FnMut(u64)) -> (u16, String, Effect) {
    let req = match serde_json::from_str::<PtySendSubmitRequest>(body) {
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
    let lease = match sup.authorize_write(&req.id, viewer) {
        Ok(lease) => lease,
        Err(reject) => return owner_reject_response(reject, 500, "no such tile"),
    };
    let now = crate::pty::now_ms();
    let last = sup.last_output_ms(&req.id).unwrap_or(0);
    let busy = is_busy_by_recency(now, last);
    let result = if busy {
        send_while_busy(sup, &req.id, &req.text, &lease, &mut pause_before_enter)
    } else {
        send_two_write_as(
            sup,
            &req.id,
            &req.text,
            true,
            &lease,
            &mut pause_before_enter,
        )
    };
    match result {
        Ok(()) => {
            // Re-send on both paths: payload is bare \r gated on zero output
            // progress (should_resend). A truly busy tile always progresses so
            // the re-send self-suppresses; a misread-busy swallowed submit goes
            // quiet and the re-send correctly fires.
            if should_schedule_double_submit(path, true) {
                let len_at_send = sup.output_count(&req.id).unwrap_or(0);
                schedule_kickoff_resend(sup, &req.id, len_at_send, lease);
            }
            (200, json_response(json!({ "ok": true })), Effect::None)
        }
        Err(err) => (500, json_response(json!({ "error": err })), Effect::None),
    }
}
