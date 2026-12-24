//! Request admission: the in-flight guard, and client WebSocket message parsing and its limits.

#[allow(unused_imports)]
use super::*;

pub(crate) const MAX_IN_FLIGHT_REQUESTS: usize = 64;

pub(super) static IN_FLIGHT_REQUESTS: AtomicUsize = AtomicUsize::new(0);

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
