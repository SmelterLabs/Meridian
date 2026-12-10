//! Route handlers under /projects.

#[allow(unused_imports)]
use super::*;

pub(super) fn recent_sessions(query: &str) -> (u16, String, Effect) {
    let folder = match query_value(query, "folder").filter(|folder| !folder.is_empty()) {
        Some(folder) => decode_query_value(folder),
        None => {
            return (
                400,
                json_response(json!({ "error": "missing folder" })),
                Effect::None,
            )
        }
    };
    let limit = query_value(query, "limit")
        .and_then(|limit| limit.parse::<usize>().ok())
        .unwrap_or(5);
    match crate::claude_history::claude_recent_sessions(folder, limit) {
        Ok(sessions) => (200, json_response(json!(sessions)), Effect::None),
        Err(error) => (400, json_response(json!({ "error": error })), Effect::None),
    }
}
