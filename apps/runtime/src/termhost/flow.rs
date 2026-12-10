//! Per-connection subscriptions and the ACK drain state machine (flow control).

#[allow(unused_imports)]
use super::*;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DrainDecision {
    pub wait_for_ack: bool,
    pub frames: Vec<TermFrame>,
}

#[derive(Debug, Clone)]
pub struct ClientSubscription {
    conn_id: u64,
    boot_id: String,
    flow_version: Option<u64>,
    /// `None` = legacy mode. `Some(set)` = filter mode with the complete id set.
    pub(super) filter: Option<HashSet<String>>,
    /// Session ids that already had scrollback backlog sent on this connection.
    pub(super) drained: HashSet<String>,
    pub(super) replay_end: HashMap<String, u64>,
    /// Session ids whose terminal exit was already sent on this connection.
    exit_sent: HashSet<String>,
    /// Session ids whose drain-truncation notice was already sent on this
    /// connection, live or by recovery. The notice is printed once.
    notice_sent: HashSet<String>,
    epochs: HashMap<String, String>,
    epoch_seq: u64,
    pub(super) generations: HashMap<String, String>,
    highest_delivered: HashMap<String, u64>,
    last_acknowledged: HashMap<String, u64>,
}

impl Default for ClientSubscription {
    fn default() -> Self {
        Self::new_with_conn_id(1)
    }
}

#[derive(Debug)]
pub(super) enum FrameOrder {
    Forward(TermFrame),
    Drop,
    /// `start > replay cursor`. The cursor is unchanged; the caller resnapshots.
    Gap { id: String, seen: u64, start: u64 },
}

impl ClientSubscription {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn new_with_conn_id(conn_id: u64) -> Self {
        Self::new_with_conn_and_boot(conn_id, process_boot_id())
    }

    pub fn new_with_conn_and_boot(conn_id: u64, boot_id: &str) -> Self {
        Self {
            conn_id,
            boot_id: boot_id.to_string(),
            flow_version: None,
            filter: None,
            drained: HashSet::new(),
            replay_end: HashMap::new(),
            exit_sent: HashSet::new(),
            notice_sent: HashSet::new(),
            epochs: HashMap::new(),
            epoch_seq: 0,
            generations: HashMap::new(),
            highest_delivered: HashMap::new(),
            last_acknowledged: HashMap::new(),
        }
    }

    pub fn is_legacy(&self) -> bool {
        self.filter.is_none()
    }

    pub fn flow_version(&self) -> Option<u64> {
        self.flow_version
    }

    pub fn set_flow_version(&mut self, version: Option<u64>) {
        if version == Some(1) {
            self.flow_version = Some(1);
        } else {
            self.flow_version = None;
        }
    }

    /// Apply a complete subscription set (replace-not-delta semantics).
    /// Returns session ids that still need their scrollback backlog on this connection
    /// (caller should send backlog, then [`mark_drained`]).
    pub fn apply_sub(&mut self, ids: impl IntoIterator<Item = String>) -> Vec<String> {
        let set: HashSet<String> = ids.into_iter().collect();
        if self.filter.is_none() {
            // A legacy replay may have gone to a socket with no PTY consumer.
            self.drained.clear();
            self.replay_end.clear();
            self.exit_sent.clear();
            self.notice_sent.clear();
            self.epochs.clear();
            self.generations.clear();
            self.highest_delivered.clear();
            self.last_acknowledged.clear();
        } else if let Some(previous) = &self.filter {
            for removed in previous.difference(&set) {
                self.drained.remove(removed);
                self.replay_end.remove(removed);
                self.exit_sent.remove(removed);
                self.notice_sent.remove(removed);
                self.epochs.remove(removed);
                self.generations.remove(removed);
                self.highest_delivered.remove(removed);
                self.last_acknowledged.remove(removed);
            }
        }
        for id in &set {
            if !self.epochs.contains_key(id) {
                self.epoch_seq += 1;
                let epoch = format!("sub-{}-{}-{}", self.boot_id, self.conn_id, self.epoch_seq);
                self.epochs.insert(id.clone(), epoch);
                self.highest_delivered.insert(id.clone(), 0);
                self.last_acknowledged.insert(id.clone(), 0);
            }
        }
        let mut need: Vec<String> = set
            .iter()
            .filter(|id| !self.drained.contains(*id))
            .cloned()
            .collect();
        need.sort();
        self.filter = Some(set);
        need
    }

    /// Record that backlog for these session ids has been sent on this connection.
    pub fn mark_drained(&mut self, ids: impl IntoIterator<Item = String>) {
        self.drained.extend(ids);
    }

    pub fn mark_replayed(&mut self, frame: &TermFrame) {
        if let Some(end) = frame.end {
            let seen = self.replay_cursor(&frame.id);
            if end > seen {
                self.replay_end.insert(frame.id.clone(), end);
            }
            if self.flow_version == Some(1) {
                let cur = self.highest_delivered.entry(frame.id.clone()).or_insert(0);
                if end > *cur {
                    *cur = end;
                }
            }
        }
        if self.flow_version == Some(1) {
            if let Some(gen) = &frame.generation {
                self.generations.insert(frame.id.clone(), gen.clone());
            }
        }
    }

    pub fn forget(&mut self, id: &str) {
        self.drained.remove(id);
        self.replay_end.remove(id);
        self.exit_sent.remove(id);
        self.notice_sent.remove(id);
        self.epochs.remove(id);
        self.generations.remove(id);
        self.highest_delivered.remove(id);
        self.last_acknowledged.remove(id);
        if let Some(filter) = &mut self.filter {
            filter.remove(id);
        }
    }

    pub fn reset_session_dedup(&mut self, id: &str, generation: Option<&str>) {
        self.replay_end.remove(id);
        self.highest_delivered.insert(id.to_string(), 0);
        self.last_acknowledged.insert(id.to_string(), 0);
        self.exit_sent.remove(id);
        self.notice_sent.remove(id);
        if self.flow_version == Some(1) {
            if let Some(gen) = generation {
                self.generations.insert(id.to_string(), gen.to_string());
            } else {
                self.generations.remove(id);
            }
        }
    }

    pub fn session_subscription_epoch(&self, id: &str) -> Option<&str> {
        self.epochs.get(id).map(|s| s.as_str())
    }

    pub fn session_generation(&self, id: &str) -> Option<&str> {
        self.generations.get(id).map(|s| s.as_str())
    }

    pub fn record_delivered(&mut self, id: &str, end: u64, generation: Option<&str>) {
        if let Some(gen) = generation {
            self.generations.insert(id.to_string(), gen.to_string());
        }
        let entry = self.highest_delivered.entry(id.to_string()).or_insert(0);
        if end > *entry {
            *entry = end;
        }
    }

    pub fn highest_delivered(&self, id: &str) -> u64 {
        self.highest_delivered.get(id).copied().unwrap_or(0)
    }

    pub fn last_acknowledged(&self, id: &str) -> u64 {
        self.last_acknowledged.get(id).copied().unwrap_or(0)
    }

    pub fn validate_and_advance_ack(
        &mut self,
        id: &str,
        end: Option<u64>,
        flow_version: Option<u64>,
        generation: Option<&str>,
        subscription: Option<&str>,
    ) -> bool {
        if self.flow_version == Some(1) {
            // Modern stream requires flowVersion: 1
            if flow_version != Some(1) {
                return false;
            }
            let Some(ack_end) = end else { return false; };
            let Some(ack_gen) = generation else { return false; };
            let Some(ack_sub) = subscription else { return false; };
            if !self.includes_session(id) {
                return false;
            }
            let Some(expected_sub) = self.epochs.get(id) else {
                return false;
            };
            if ack_sub != expected_sub {
                return false;
            }
            let Some(expected_gen) = self.generations.get(id) else {
                return false;
            };
            if ack_gen != expected_gen {
                return false;
            }
            let last_ack = self.last_acknowledged.get(id).copied().unwrap_or(0);
            let highest = self.highest_delivered.get(id).copied().unwrap_or(0);
            if ack_end > last_ack && ack_end <= highest {
                self.last_acknowledged.insert(id.to_string(), ack_end);
                true
            } else {
                false
            }
        } else {
            // Legacy stream: scoped legacy or unscoped socket.
            if flow_version.is_some() {
                return false;
            }
            if !self.includes_session(id) {
                return false;
            }
            true
        }
    }

    pub(super) fn replay_cursor(&self, id: &str) -> u64 {
        self.replay_end.get(id).copied().unwrap_or(0)
    }

    pub(super) fn includes_session(&self, id: &str) -> bool {
        match &self.filter {
            None => true,
            Some(ids) => ids.contains(id),
        }
    }

    /// `true` the first time this connection is told the session exited.
    pub(super) fn note_exit(&mut self, id: &str) -> bool {
        self.exit_sent.insert(id.to_string())
    }

    /// `true` the first time this connection carries the truncation notice.
    pub(super) fn note_truncation(&mut self, id: &str) -> bool {
        self.notice_sent.insert(id.to_string())
    }

    /// The live drain-truncation notice is a cursorless data frame carrying
    /// exactly `TRUNCATED_STREAM`. Recovery must not print it a second time.
    pub(super) fn is_truncation_notice(frame: &TermFrame) -> bool {
        frame.kind == "data"
            && frame.end.is_none()
            && base64::engine::general_purpose::STANDARD
                .decode(&frame.b64)
                .is_ok_and(|bytes| bytes == crate::pty::TRUNCATED_STREAM)
    }

    /// Broadcast frames queued while the snapshot was taken may overlap it.
    /// A frame that starts after the cursor is a gap: the cursor stays put.
    pub fn ordered_frame(&mut self, frame: &TermFrame) -> Option<TermFrame> {
        match self.order_frame(frame) {
            FrameOrder::Forward(frame) => Some(frame),
            FrameOrder::Drop | FrameOrder::Gap { .. } => None,
        }
    }

    pub(super) fn order_frame(&mut self, frame: &TermFrame) -> FrameOrder {
        if !self.should_forward(frame) {
            return FrameOrder::Drop;
        }
        if frame.kind == "exit" {
            if !self.note_exit(&frame.id) {
                return FrameOrder::Drop;
            }
            return FrameOrder::Forward(frame.clone());
        }
        if frame.kind != "data" {
            return FrameOrder::Forward(frame.clone());
        }
        let Some(end) = frame.end else {
            if Self::is_truncation_notice(frame) && !self.note_truncation(&frame.id) {
                // Recovery already carried the notice on this connection.
                return FrameOrder::Drop;
            }
            return FrameOrder::Forward(frame.clone());
        };
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(&frame.b64) else {
            return FrameOrder::Drop;
        };
        let gen_changed = match (&frame.generation, self.generations.get(&frame.id)) {
            (Some(new_g), Some(old_g)) => new_g != old_g,
            _ => false,
        };
        if gen_changed {
            self.replay_end.remove(&frame.id);
            self.highest_delivered.insert(frame.id.clone(), 0);
            self.last_acknowledged.insert(frame.id.clone(), 0);
            self.exit_sent.remove(&frame.id);
            self.notice_sent.remove(&frame.id);
            if let Some(new_g) = &frame.generation {
                self.generations.insert(frame.id.clone(), new_g.clone());
            }
        }
        let start = end.saturating_sub(bytes.len() as u64);
        let seen = self.replay_cursor(&frame.id);
        if end <= seen {
            return FrameOrder::Drop;
        }
        if start > seen {
            return FrameOrder::Gap {
                id: frame.id.clone(),
                seen,
                start,
            };
        }
        let offset = (seen - start) as usize;
        let mut out = frame.clone();
        out.b64 = base64::engine::general_purpose::STANDARD.encode(&bytes[offset..]);
        self.replay_end.insert(frame.id.clone(), end);
        if self.flow_version == Some(1) {
            out.flow_version = Some(1);
            if let Some(sub) = self.epochs.get(&frame.id) {
                out.subscription = Some(sub.clone());
            }
            if let Some(gen) = &frame.generation {
                self.generations.insert(frame.id.clone(), gen.clone());
            } else if let Some(known_gen) = self.generations.get(&frame.id) {
                out.generation = Some(known_gen.clone());
            }
            let cur = self.highest_delivered.entry(frame.id.clone()).or_insert(0);
            if end > *cur {
                *cur = end;
            }
        }
        FrameOrder::Forward(out)
    }

    /// Whether this outbound frame should be sent to this client.
    pub fn should_forward(&self, frame: &TermFrame) -> bool {
        match &self.filter {
            Some(ids) if frame.kind == "data" => ids.contains(&frame.id),
            _ => true,
        }
    }
}

#[derive(Clone, Debug)]
pub(super) struct ConnectionState {
    is_legacy: bool,
    flow_version: Option<u64>,
    subscribed: HashSet<String>,
}

#[derive(Default)]
pub(super) struct DrainInner {
    next_conn_id: u64,
    legacy_consumers: usize,
    connections: HashMap<u64, ConnectionState>,
}

impl DrainInner {
    fn is_attached(&self) -> bool {
        self.legacy_consumers > 0 || !self.connections.is_empty()
    }

    /// Whether a reader of `id` should wait for an ACK after each chunk. Only a
    /// connection that subscribed to `id` counts. A legacy connection (one that
    /// sent no `sub` within the grace window) still receives every frame through
    /// `is_attached`, but it cannot ack per id, so it must not gate every
    /// terminal's reader on ACK_WAIT_MAX (RT-10).
    fn has_subscribers_for(&self, id: &str) -> bool {
        if self.legacy_consumers > 0 {
            return true;
        }
        self.connections
            .values()
            .any(|conn| !conn.is_legacy && conn.subscribed.contains(id))
    }

    fn has_modern_subscribers_for(&self, id: &str) -> bool {
        for conn in self.connections.values() {
            if conn.flow_version == Some(1) && conn.subscribed.contains(id) {
                return true;
            }
        }
        false
    }

    #[cfg(test)]
    pub(super) fn active_consumers(&self) -> usize {
        self.legacy_consumers + self.connections.len()
    }
}

/// State machine managing viewer attach/detach states and headless flow-control.
/// Supports multi-consumer attach refcounting so disconnecting one viewer
/// does not detach streams for other connected clients.
#[derive(Clone)]
pub struct DrainStateMachine {
    pub(super) inner: Arc<Mutex<DrainInner>>,
}

impl Default for DrainStateMachine {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(DrainInner {
                next_conn_id: 1,
                legacy_consumers: 1,
                connections: HashMap::new(),
            })),
        }
    }
}

impl DrainStateMachine {
    pub fn detached() -> Self {
        Self {
            inner: Arc::new(Mutex::new(DrainInner {
                next_conn_id: 1,
                legacy_consumers: 0,
                connections: HashMap::new(),
            })),
        }
    }

    pub fn register_connection(&self) -> u64 {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let id = inner.next_conn_id;
        inner.next_conn_id += 1;
        inner.connections.insert(
            id,
            ConnectionState {
                is_legacy: false,
                flow_version: None,
                subscribed: HashSet::new(),
            },
        );
        id
    }

    pub fn unregister_connection(&self, conn_id: u64) {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        inner.connections.remove(&conn_id);
    }

    pub fn set_connection_scoped(&self, conn_id: u64, ids: &[String], flow_version: Option<u64>) {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(conn) = inner.connections.get_mut(&conn_id) {
            conn.is_legacy = false;
            conn.flow_version = flow_version;
            conn.subscribed = ids.iter().cloned().collect();
        }
    }

    pub fn set_connection_legacy(&self, conn_id: u64) {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(conn) = inner.connections.get_mut(&conn_id) {
            conn.is_legacy = true;
            conn.flow_version = None;
            conn.subscribed.clear();
        }
    }

    pub fn remove_connection_sub(&self, conn_id: u64, id: &str) {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(conn) = inner.connections.get_mut(&conn_id) {
            conn.subscribed.remove(id);
        }
    }

    pub fn has_subscribers_for(&self, id: &str) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .has_subscribers_for(id)
    }

    pub fn has_modern_subscribers_for(&self, id: &str) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .has_modern_subscribers_for(id)
    }

    pub fn attach(&self, sup: &PtySupervisor) -> Vec<TermFrame> {
        {
            let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            inner.legacy_consumers += 1;
        }
        build_full_legacy_snapshot(sup)
    }

    pub fn detach(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        inner.legacy_consumers = inner.legacy_consumers.saturating_sub(1);
    }

    pub fn detach_all(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        inner.legacy_consumers = 0;
        inner.connections.clear();
    }

    pub fn active_consumers(&self) -> usize {
        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        inner.legacy_consumers + inner.connections.len()
    }

    pub fn is_attached(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_attached()
    }

    pub fn record_output(&self, id: &str, b64: &str) -> DrainDecision {
        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let frame = TermFrame::data(id, b64);
        let has_sub = inner.has_subscribers_for(id);
        let is_att = inner.is_attached();
        if has_sub {
            DrainDecision {
                wait_for_ack: true,
                frames: vec![frame],
            }
        } else if is_att {
            DrainDecision {
                wait_for_ack: false,
                frames: vec![frame],
            }
        } else {
            DrainDecision {
                wait_for_ack: false,
                frames: vec![],
            }
        }
    }

    pub fn record_exit(&self, id: &str) -> Vec<TermFrame> {
        let inner = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let frame = TermFrame::exit(id);
        if inner.is_attached() {
            vec![frame]
        } else {
            vec![]
        }
    }
}
