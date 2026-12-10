//! Terminal frames, their generation and subscription ids, and the WebSocket event sink.

#[allow(unused_imports)]
use super::*;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TermFrame {
    pub id: String,
    pub kind: String,
    pub b64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replay: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<String>,
    #[serde(default, rename = "flowVersion", skip_serializing_if = "Option::is_none")]
    pub flow_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subscription: Option<String>,
}

impl TermFrame {
    pub fn data(id: impl Into<String>, b64: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            kind: "data".to_string(),
            b64: b64.into(),
            end: None,
            replay: None,
            event: None,
            payload: None,
            flow_version: None,
            generation: None,
            subscription: None,
        }
    }

    pub fn exit(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            kind: "exit".to_string(),
            b64: String::new(),
            end: None,
            replay: None,
            event: None,
            payload: None,
            flow_version: None,
            generation: None,
            subscription: None,
        }
    }

    pub fn event(event: impl Into<String>, payload_json: impl Into<String>) -> Self {
        Self {
            id: String::new(),
            kind: "event".to_string(),
            b64: String::new(),
            end: None,
            replay: None,
            event: Some(event.into()),
            payload: Some(payload_json.into()),
            flow_version: None,
            generation: None,
            subscription: None,
        }
    }

    pub(super) fn data_at(id: impl Into<String>, b64: impl Into<String>, end: u64) -> Self {
        let mut frame = Self::data(id, b64);
        frame.end = Some(end);
        frame
    }

    /// The retained buffer no longer covers bytes the client already has.
    /// `end` is the snapshot cursor the following replay replaces up to.
    /// Old clients ignore this kind. The bytes that actually reset their
    /// screen are a following data frame with no `end` (see recover_skipped_output).
    pub(super) fn resync(id: impl Into<String>, end: u64) -> Self {
        Self {
            id: id.into(),
            kind: "resync".to_string(),
            b64: String::new(),
            end: Some(end),
            replay: Some(true),
            event: None,
            payload: None,
            flow_version: None,
            generation: None,
            subscription: None,
        }
    }

    pub(super) fn into_replay(mut self) -> Self {
        self.replay = Some(true);
        self
    }
}

/// Per-WebSocket-connection subscription filter.
///
/// Starts in **legacy** mode (forward everything). After the first client
/// `{"kind":"sub","ids":[...]}` message, only pty **data** frames whose session
/// id is in the set are forwarded. Non-data frames (exit, event, …) always pass.
/// Scrollback backlog is tracked so each `(connection, id)` is drained once.
pub fn process_boot_id() -> &'static str {
    static BOOT_ID: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    BOOT_ID.get_or_init(|| uuid::Uuid::new_v4().simple().to_string())
}

pub fn format_generation(gen: u64) -> String {
    format!("gen-{}-{}", process_boot_id(), gen)
}

pub fn format_subscription(conn_id: u64, epoch_seq: u64) -> String {
    format!("sub-{}-{}-{}", process_boot_id(), conn_id, epoch_seq)
}

#[derive(Clone)]
pub struct WebSocketSink {
    drain: DrainStateMachine,
    tx: broadcast::Sender<TermFrame>,
}

impl WebSocketSink {
    pub fn new(drain: DrainStateMachine) -> Self {
        let (tx, _) = broadcast::channel(1024);
        Self { drain, tx }
    }

    pub(super) fn subscribe(&self) -> broadcast::Receiver<TermFrame> {
        self.tx.subscribe()
    }

    pub fn register_connection(&self) -> u64 {
        self.drain.register_connection()
    }

    pub fn unregister_connection(&self, conn_id: u64) {
        self.drain.unregister_connection(conn_id);
    }

    pub fn set_connection_scoped(&self, conn_id: u64, ids: &[String], flow_version: Option<u64>) {
        self.drain.set_connection_scoped(conn_id, ids, flow_version);
    }

    pub fn set_connection_legacy(&self, conn_id: u64) {
        self.drain.set_connection_legacy(conn_id);
    }

    pub fn remove_connection_sub(&self, conn_id: u64, id: &str) {
        self.drain.remove_connection_sub(conn_id, id);
    }

    pub fn has_modern_subscribers_for(&self, id: &str) -> bool {
        self.drain.has_modern_subscribers_for(id)
    }

    #[allow(dead_code)]
    fn attach(&self, sup: &PtySupervisor) -> Vec<TermFrame> {
        self.drain.attach(sup)
    }

    #[allow(dead_code)]
    pub(crate) fn detach(&self) {
        self.drain.detach();
    }

    #[allow(dead_code)]
    pub(crate) fn detach_all(&self) {
        self.drain.detach_all();
    }

    pub(super) fn broadcast_event(&self, event: &str, payload_json: String) {
        let _ = self.tx.send(TermFrame::event(event, payload_json));
    }
}

impl EventSink for WebSocketSink {
    fn emit_data(&self, id: &str, b64: &str) {
        for frame in self.drain.record_output(id, b64).frames {
            let _ = self.tx.send(frame);
        }
    }

    fn emit_data_at(&self, id: &str, b64: &str, end: u64) {
        for mut frame in self.drain.record_output(id, b64).frames {
            frame.end = Some(end);
            let _ = self.tx.send(frame);
        }
    }

    fn emit_data_with_gen(&self, id: &str, b64: &str, end: u64, generation: Option<u64>) {
        for mut frame in self.drain.record_output(id, b64).frames {
            frame.end = Some(end);
            if let Some(gen) = generation {
                frame.generation = Some(format_generation(gen));
            }
            let _ = self.tx.send(frame);
        }
    }

    fn emit_exit(&self, id: &str) {
        for frame in self.drain.record_exit(id) {
            let _ = self.tx.send(frame);
        }
    }

    fn should_wait_for_ack(&self, id: &str) -> bool {
        self.drain.has_subscribers_for(id)
    }
}
