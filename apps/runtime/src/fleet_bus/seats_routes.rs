//! Route handlers under /seats.

#[allow(unused_imports)]
use super::*;

#[derive(Deserialize)]
pub(super) struct SeatsSetResumeRequest {
    folder: String,
    role: String,
    resume_id: String,
}

pub(super) fn get_resume(query: &str) -> (u16, String, Effect) {
    let folder = match query_value(query, "folder").filter(|s| !s.is_empty()) {
        Some(v) => decode_query_value(v),
        None => {
            return (
                400,
                json_response(json!({ "error": "missing folder" })),
                Effect::None,
            )
        }
    };
    let role = match query_value(query, "role").filter(|s| !s.is_empty()) {
        Some(v) => decode_query_value(v),
        None => {
            return (
                400,
                json_response(json!({ "error": "missing role" })),
                Effect::None,
            )
        }
    };
    match crate::seats::get_resume_at(&crate::seats::seats_path(), &folder, &role) {
        Ok(id) => (200, json_response(json!(id)), Effect::None),
        Err(error) => (500, json_response(json!({ "error": error })), Effect::None),
    }
}

pub(super) fn set_resume(body: &str) -> (u16, String, Effect) {
    let req = match serde_json::from_str::<SeatsSetResumeRequest>(body) {
        Ok(req) => req,
        Err(_) => {
            return (
                400,
                json_response(json!({ "error": "bad json" })),
                Effect::None,
            )
        }
    };
    if req.folder.is_empty() || req.role.is_empty() || req.resume_id.is_empty() {
        return (
            400,
            json_response(json!({ "error": "missing folder, role, or resume_id" })),
            Effect::None,
        );
    }
    match crate::seats::set_resume_at(
        &crate::seats::seats_path(),
        &req.folder,
        &req.role,
        req.resume_id,
    ) {
        Ok(()) => (200, json_response(json!({ "ok": true })), Effect::None),
        Err(error) => (500, json_response(json!({ "error": error })), Effect::None),
    }
}
