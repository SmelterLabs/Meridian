use std::collections::HashMap;
use std::io::Write;
use std::ops::{Deref, DerefMut};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::SyncSender;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use portable_pty::{Child, MasterPty};

use super::close::CloseAttempt;

/// Caps flow-control waits because websocket attachment is global while acks are per tile:
/// sessions without a viewer have no tile to ack them, so an unbounded wait freezes their reader.
/// The timeout preserves rendered-tile backpressure while degrading tile-less sessions to
/// throttled streaming instead of deadlocking them after their first output chunk.
pub(super) const ACK_WAIT_MAX: Duration = Duration::from_millis(500);
/// Bound on a reader that never reaches EOF after the child exits (Windows
/// ConPTY often does not). This is not an ack timeout. The reader leaves its
/// ack wait when drain is requested, so bytes it can still read are emitted
/// before this bound. If the reader is still blocked when the bound elapses,
/// that generation is sealed with an explicit truncated-stream notice. Later
/// live bytes are not emitted and are not stored as a normal completion.
pub(super) const EXIT_DRAIN_GRACE: Duration = Duration::from_millis(400);
/// Live notice when the drain bound expires before the reader finishes.
/// A data frame with no byte cursor: clients write it and do not move replay.
pub(crate) const TRUNCATED_STREAM: &[u8] = b"\r\n[terminal output truncated]\r\n";
/// Exited sessions stay queryable for late attach, but the map cannot grow without bound.
pub(super) const MAX_RETAINED_EXITED_SESSIONS: usize = 16;
/// Monotonic exit order. Zero on a session means it is still the live owner.
pub(super) static EXIT_ORDER: AtomicU64 = AtomicU64::new(0);
/// Unique identity for each PTY session, even when its string id is reused.
pub(super) static SESSION_GENERATION: AtomicU64 = AtomicU64::new(1);
/// Maximum time ownership changes may wait for an in-flight PTY input effect.
pub(super) const OWNERSHIP_CHANGE_LOCK_TIMEOUT: Duration = Duration::from_secs(2);
/// Total budget for one process-tree teardown: child-lock acquisition, the
/// taskkill subprocess and confirming the child exited all share it.
pub(super) const CLOSE_TEARDOWN_DEADLINE: Duration = Duration::from_secs(5);
/// Once every kill path has reported failure, how long close still watches for
/// a late exit before it reports the child as still running.
pub(super) const FAILED_KILL_CONFIRM: Duration = Duration::from_millis(300);
/// How much longer than the teardown budget a close caller waits for the
/// teardown thread to publish its outcome.
pub(super) const CLOSE_RESULT_GRACE: Duration = Duration::from_millis(500);
/// Bound on a close failure reason carried to HTTP callers.
pub(super) const CLOSE_REASON_MAX: usize = 300;
/// Kept back from the close deadline so an overrunning taskkill helper can be
/// killed and reaped inside the same deadline.
pub(super) const HELPER_REAP_RESERVE: Duration = Duration::from_millis(100);

/// Wall-clock epoch milliseconds (0 if the clock is before the epoch — never happens).
pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub trait EventSink: Send + Sync + 'static {
    fn emit_data(&self, id: &str, b64: &str);
    fn emit_data_at(&self, id: &str, b64: &str, _end: u64) {
        self.emit_data(id, b64);
    }
    fn emit_data_with_gen(&self, id: &str, b64: &str, end: u64, _generation: Option<u64>) {
        self.emit_data_at(id, b64, end);
    }
    fn emit_exit(&self, id: &str);

    fn should_wait_for_ack(&self, _id: &str) -> bool {
        true
    }
}

#[derive(Default)]
pub(super) struct NoopEventSink;

impl EventSink for NoopEventSink {
    fn emit_data(&self, _id: &str, _b64: &str) {}
    fn emit_exit(&self, _id: &str) {}
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ReaderStop {
    /// Reader observed EOF or a read error after delivering every chunk it got.
    Eof,
    /// The session dropped its ack sender (explicit close). Do not emit exit here.
    AckDisconnected,
    /// This generation was sealed. Do not store or emit the bytes just read.
    Sealed,
}

/// One generation's emission latch. The reader holds this arc, not a session id,
/// so a reused id cannot receive the previous reader's bytes.
pub(super) struct StreamGate {
    pub(super) sealed: bool,
    /// Sealed by the drain bound rather than by EOF or close. Replay repeats
    /// the truncation notice so a viewer that attaches later learns the tail
    /// was dropped instead of seeing a clean exit.
    pub(super) truncated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CloseError {
    /// Teardown ran and the child is still running.
    StillRunning(String),
    /// Teardown did not report within the close deadline. It continues in the
    /// background; a later close joins it instead of killing again.
    TimedOut(String),
    /// Teardown could not be started. Nothing was killed.
    Unavailable(String),
    /// The id belongs to a registered start whose spawn is still in flight.
    /// Nothing was killed and no reservation was revoked; retry once the
    /// spawn settles so a replacement can never overlap its child.
    StartInFlight(String),
}

impl CloseError {
    pub fn status(&self) -> u16 {
        match self {
            Self::StillRunning(_) => 500,
            Self::StartInFlight(_) => 409,
            Self::TimedOut(_) | Self::Unavailable(_) => 503,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            Self::StillRunning(_) => "close_failed",
            Self::TimedOut(_) | Self::StartInFlight(_) => "close_in_progress",
            Self::Unavailable(_) => "close_unavailable",
        }
    }

    /// Bounded, human-readable reason.
    pub fn reason(&self) -> String {
        let reason = match self {
            Self::StillRunning(reason)
            | Self::TimedOut(reason)
            | Self::Unavailable(reason)
            | Self::StartInFlight(reason) => reason,
        };
        if reason.len() <= CLOSE_REASON_MAX {
            return reason.clone();
        }
        let mut end = CLOSE_REASON_MAX;
        while !reason.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}...", &reason[..end])
    }
}

impl std::fmt::Display for CloseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.reason())
    }
}

pub(crate) fn is_cost_picker_prompt(output: &str) -> bool {
    output.contains("Resuming this conversation will cost") && output.contains("Answer (1-3):")
}

#[derive(Clone)]
pub(super) struct SessionLifecycle {
    /// Unique within the process; leases cannot cross a same-id restart.
    pub(super) generation_id: u64,
    pub(super) exit_emitted: Arc<AtomicBool>,
    pub(super) reader_finished: Arc<AtomicBool>,
    /// Set when the child has exited so the reader stops blocking on an ack.
    pub(super) drain_requested: Arc<AtomicBool>,
    /// Zero while this session is the live process owner.
    pub(super) exited_order: Arc<AtomicU64>,
    /// Emission latch for this generation. A new session under the same id
    /// gets a new gate; the reader captures this arc at spawn.
    pub(super) gate: Arc<Mutex<StreamGate>>,
    /// Consumed output high-water mark for this generation. An ACK <= this boundary
    /// has already been credited and does not release later unconsumed reads.
    pub(super) highest_acked_cursor: Arc<AtomicU64>,
    /// Set while an explicit close tears this generation down. Its finishers
    /// then seal without an exit; close owns the end of the generation.
    pub(super) closing: Arc<AtomicBool>,
    /// Test stand-in so a dummy child can look dead while the stream is open.
    #[cfg(test)]
    pub(super) child_exited: Arc<AtomicBool>,
}

impl SessionLifecycle {
    pub(super) fn new() -> Self {
        Self {
            generation_id: SESSION_GENERATION.fetch_add(1, Ordering::Relaxed),
            exit_emitted: Arc::new(AtomicBool::new(false)),
            reader_finished: Arc::new(AtomicBool::new(false)),
            drain_requested: Arc::new(AtomicBool::new(false)),
            exited_order: Arc::new(AtomicU64::new(0)),
            gate: Arc::new(Mutex::new(StreamGate {
                sealed: false,
                truncated: false,
            })),
            highest_acked_cursor: Arc::new(AtomicU64::new(0)),
            closing: Arc::new(AtomicBool::new(false)),
            #[cfg(test)]
            child_exited: Arc::new(AtomicBool::new(false)),
        }
    }
}

/// The identity of one spawn. The reader and child watcher capture it at spawn
/// and finish *this* generation, never whatever session currently owns the id.
#[derive(Clone)]
pub(super) struct Generation {
    pub(super) generation_id: u64,
    pub(super) gate: Arc<Mutex<StreamGate>>,
    pub(super) highest_acked_cursor: Arc<AtomicU64>,
    pub(super) exit_emitted: Arc<AtomicBool>,
    pub(super) exited_order: Arc<AtomicU64>,
    pub(super) closing: Arc<AtomicBool>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReplaySnapshot {
    pub bytes: Vec<u8>,
    pub end: u64,
    pub sealed: bool,
    pub truncated: bool,
    pub generation: u64,
}

/// A session's child process, shared between the table and its reaper threads.
pub(super) type SharedChild = Arc<Mutex<Box<dyn Child + Send + Sync>>>;

/// What `tile_infos` copies out under the sessions lock: id, child, harness,
/// folder, last-output clock, seat role, explicit close in flight.
pub(super) type TileSnapshot = (String, SharedChild, String, String, Arc<AtomicU64>, Option<String>, bool);

/// A session's replay buffer, shared with its reader thread.
pub(super) type SharedBuffer = Arc<Mutex<Vec<u8>>>;

pub(super) struct PtySession {
    // Lock order: sessions (released after cloning) -> writer -> master (resize) -> ownership.
    // Ownership is never held while acquiring sessions or writer, so there is no lock cycle.
    pub(super) master: Arc<Mutex<Box<dyn MasterPty + Send>>>,
    pub(super) writer: Arc<Mutex<Box<dyn Write + Send>>>,
    pub(super) child: SharedChild,
    pub(super) ack_tx: SyncSender<()>,
    pub(super) buffer: Arc<Mutex<Vec<u8>>>,
    pub(super) output_bytes: Arc<AtomicU64>,
    pub(super) last_output_ms: Arc<AtomicU64>,
    pub(super) harness: String,
    pub(super) folder: String,
    pub(super) model: String,
    pub(super) seat_role: Option<String>,
    /// Profile the tile was launched under (account routing); echoed to the UI so a
    /// reattached or resurrected tile can restart under the same account.
    pub(super) profile_id: Option<String>,
    /// Account the tile was launched under (claude_personal, codex_work_1, ...).
    pub(super) account_id: Option<String>,
    /// Comparison form of `folder`, computed at spawn so scans under the
    /// sessions mutex never canonicalize paths.
    pub(super) folder_key: String,
    /// Explicit registered/freeform identity, or legacy absence.
    pub(super) identity: SessionIdentity,
    /// Effective nonsecret launch options stored once at creation; a reuse
    /// answers with these, never the losing request.
    pub(super) launch: SafeWinningLaunch,
    pub(super) lifecycle: SessionLifecycle,
    /// The one viewer allowed to write/resize. Fenced effects snapshot this
    /// lock with the session, then acquire writer/master before briefly checking
    /// the lease; it is never held across blocking PTY IO. Readers do not use it.
    pub(super) ownership: Arc<Mutex<SessionOwnership>>,
}

/// Live sessions plus ids reserved before spawn. One mutex makes admission atomic.
/// Each reservation has a generation so commit and drop can revoke only that attempt.
/// A session being closed stays in `live` until its child is confirmed gone, so
/// its id cannot be admitted again while the old process may still run.
pub(super) struct SessionTable {
    pub(super) live: HashMap<String, PtySession>,
    pub(super) reserved: HashMap<String, u64>,
    pub(super) next_reservation: u64,
    /// The one explicit close in flight per id. Later closes join it.
    pub(super) closing: HashMap<String, Arc<CloseAttempt>>,
    /// Registered-seat claims keyed by (canonical project folder, worker id).
    pub(super) seat_claims: HashMap<SeatKey, SeatClaim>,
}

impl SessionTable {
    pub(super) fn new() -> Self {
        Self {
            live: HashMap::new(),
            reserved: HashMap::new(),
            next_reservation: 1,
            closing: HashMap::new(),
            seat_claims: HashMap::new(),
        }
    }
}

impl Deref for SessionTable {
    type Target = HashMap<String, PtySession>;

    fn deref(&self) -> &Self::Target {
        &self.live
    }
}

impl DerefMut for SessionTable {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.live
    }
}


#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub id: String,
    pub harness: String,
    pub folder: String,
    pub model: String,
    pub seat_role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    /// Explicit registered identity, when the session was started with one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registered_seat: Option<RegisteredSeatInfo>,
    /// Explicit freeform identity, when the session was started with one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_kind: Option<String>,
    /// The live session's process incarnation (same generation I-FLOW uses).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<String>,
    /// Bounded nonsecret launch snapshot, when stored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch: Option<SafeWinningLaunch>,
    /// The replay buffer, only when the caller asked (`/pty/list_sessions?buffers=1`).
    /// Absent from the JSON otherwise; replay reaches the UI over the WebSocket.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub buffer_b64: Option<String>,
    pub alive: bool,
}

/// Lightweight on-disk resurrection record (no buffer). Written to
/// `%LOCALAPPDATA%\com.smelterlabs.meridian\sessions-manifest.json` so a daemon restart
/// can put the fleet back.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ManifestEntry {
    pub id: String,
    pub harness: String,
    pub folder: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seat_role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    /// Explicit registered identity, when the row was started with one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registered_seat: Option<RegisteredSeatWire>,
    /// Explicit freeform identity, when the row was started with one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_kind: Option<String>,
    /// The saved execution's process incarnation (a restored process gets a new one).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<String>,
    /// Bounded nonsecret launch snapshot of the winning start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch: Option<SafeWinningLaunch>,
}

/// Registered-seat identity on the start result, request and disk manifest
/// (snake_case surfaces).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct RegisteredSeatWire {
    pub project_folder: String,
    pub seat_id: String,
}

/// Registered-seat identity as it appears in camelCase session-list rows.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredSeatInfo {
    pub project_folder: String,
    pub seat_id: String,
}

/// The bounded nonsecret launch snapshot of a winning session: a fixed safe
/// field set (camelCase on every surface). Never env, home paths, tokens,
/// kickoff or transcript content.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafeWinningLaunch {
    pub harness: String,
    pub folder: String,
    pub model: String,
    pub effort: String,
    pub permission_mode: String,
    pub resume: String,
    pub fast: bool,
    pub profile_id: Option<String>,
    pub account_id: Option<String>,
    pub seat_role: Option<String>,
}

/// Structured result of a registered-worker start. Created and reused
/// responses both carry the winning session's stored values; a reuse never
/// echoes the losing request.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct RegisteredStartResult {
    pub id: String,
    pub reused: bool,
    pub generation: String,
    pub registered_seat: RegisteredSeatWire,
    pub launch: SafeWinningLaunch,
}

/// One start's outcome: the plain JSON id (legacy and explicit freeform) or
/// the structured registered result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StartOutcome {
    Plain(String),
    Registered(Box<RegisteredStartResult>),
}

impl StartOutcome {
    /// The committed session id, whichever shape the start took.
    pub fn into_id(self) -> String {
        match self {
            Self::Plain(id) => id,
            Self::Registered(result) => result.id,
        }
    }
}

/// Frozen admission failure codes (status pairs in the task appendix).
pub const CODE_INVALID_SEAT_INTENT: &str = "invalid_seat_intent";
pub const CODE_REGISTERED_SEAT_IDENTITY_REQUIRED: &str = "registered_seat_identity_required";
pub const CODE_REGISTERED_SEAT_UNAVAILABLE: &str = "registered_seat_unavailable";
pub const CODE_REGISTERED_SEAT_REGISTRY_UNAVAILABLE: &str = "registered_seat_registry_unavailable";
pub const CODE_SEAT_START_IN_PROGRESS: &str = "seat_start_in_progress";
pub const CODE_SEAT_CLOSING: &str = "seat_closing";
pub const CODE_SEAT_LEGACY_CONFLICT: &str = "seat_legacy_conflict";

/// Typed start failure. An empty `code` keeps the existing plain 500
/// `{"error"}` envelope; a frozen code carries its table status.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StartError {
    pub status: u16,
    pub code: &'static str,
    pub reason: String,
}

impl StartError {
    /// The pre-existing spawn-failure shape (500, no code).
    pub fn plain(reason: impl Into<String>) -> Self {
        Self { status: 500, code: "", reason: reason.into() }
    }

    pub(super) fn typed(status: u16, code: &'static str, reason: &str) -> Self {
        Self { status, code, reason: reason.to_string() }
    }

    pub fn invalid_seat_intent(reason: &str) -> Self {
        Self::typed(400, CODE_INVALID_SEAT_INTENT, reason)
    }

    pub fn identity_required() -> Self {
        Self::typed(
            409,
            CODE_REGISTERED_SEAT_IDENTITY_REQUIRED,
            "the requested cwd is a registered worker folder; supply registered_seat or terminal_kind",
        )
    }

    pub fn seat_unavailable(reason: &str) -> Self {
        Self::typed(409, CODE_REGISTERED_SEAT_UNAVAILABLE, reason)
    }

    pub fn registry_unavailable() -> Self {
        Self::typed(
            503,
            CODE_REGISTERED_SEAT_REGISTRY_UNAVAILABLE,
            "the projects registry could not be read or validated; no seat admission",
        )
    }

    pub fn start_in_progress() -> Self {
        Self::typed(
            409,
            CODE_SEAT_START_IN_PROGRESS,
            "another start for this registered seat is still in progress; retry",
        )
    }

    pub fn seat_closing() -> Self {
        Self::typed(
            409,
            CODE_SEAT_CLOSING,
            "the registered seat's previous process is closing or failed to close and is not yet replaceable",
        )
    }

    pub fn legacy_conflict() -> Self {
        Self::typed(
            409,
            CODE_SEAT_LEGACY_CONFLICT,
            "a live legacy session already runs at this registered worker seat; resolve it manually",
        )
    }
}

/// Explicit start intent, already validated by the caller against the
/// authoritative registry before it reaches the supervisor.
#[derive(Clone, Debug, PartialEq)]
pub enum SpawnIntent {
    /// No explicit intent: the legacy compatibility path.
    Legacy,
    /// Explicit freeform terminal: bypasses seat admission, keeps the
    /// existing session-id collision protection.
    Freeform,
    /// Registered worker seat: one live process per seat.
    Registered(RegisteredSeatAdmission),
}

/// Registry-resolved identity for a registered start. The key components use
/// the registry's canonical identity, not unchecked caller strings.
#[derive(Clone, Debug, PartialEq)]
pub struct RegisteredSeatAdmission {
    /// Registered project-folder spelling (wire and metadata).
    pub project_folder: String,
    /// Exact registry worker id.
    pub seat_id: String,
    /// Comparison form of the registered project folder (seat-key component).
    pub project_folder_key: String,
    /// Comparison form of the registered worker folder.
    pub worker_folder_key: String,
}

/// Explicit identity persisted with a session and its resurrection record.
/// Exactly one discriminator is ever recorded; `Legacy` rows stay legacy.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum SessionIdentity {
    Legacy,
    Freeform,
    Registered {
        wire: RegisteredSeatWire,
        key: SeatKey,
        worker_folder_key: String,
    },
}

impl SessionIdentity {
    pub(super) fn registered_seat_wire(&self) -> Option<&RegisteredSeatWire> {
        match self {
            Self::Registered { wire, .. } => Some(wire),
            _ => None,
        }
    }

    pub(super) fn registered_seat_info(&self) -> Option<RegisteredSeatInfo> {
        self.registered_seat_wire().map(|wire| RegisteredSeatInfo {
            project_folder: wire.project_folder.clone(),
            seat_id: wire.seat_id.clone(),
        })
    }

    pub(super) fn freeform_terminal_kind(&self) -> Option<String> {
        match self {
            Self::Freeform => Some("freeform".to_string()),
            _ => None,
        }
    }
}

/// Registered uniqueness key: (canonical registered project folder, exact
/// registered worker id).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct SeatKey {
    pub(super) project_folder: String,
    pub(super) seat_id: String,
}

/// One seat's admission claim, held from reservation through close. A stale
/// reservation, drop, watcher or close finisher only ever touches the claim
/// whose reservation generation and stream gate it captured.
#[derive(Clone)]
pub(super) struct SeatClaim {
    pub(super) id: String,
    /// The reservation generation that created the claim.
    pub(super) generation: u64,
    /// The live session's stream gate once committed.
    pub(super) gate: Option<Arc<Mutex<StreamGate>>>,
    /// A failed close retains admission: the seat stays unavailable.
    pub(super) retained: bool,
}

pub(super) const SESSIONS_MANIFEST_FILE: &str = "sessions-manifest.json";
pub(super) static SESSIONS_MANIFEST_LOCK: Mutex<()> = Mutex::new(());


/// Lightweight fleet listing for the control bus (NO buffer — keep it cheap).
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TileInfo {
    pub id: String,
    pub harness: String,
    pub folder: String,
    pub alive: bool,
    pub last_output_ms: u64,
    pub role: Option<String>,
}

/// Viewer ownership protocol version. Bumped only for wire-incompatible
/// changes; claim and owner responses echo it so clients can fail safe.
pub const VIEWER_PROTOCOL_VERSION: u32 = 1;

/// Reserved writer id for PM automation (dispatch/keys/note). It may write
/// and submit without holding ownership and never adopts, claims, or disturbs
/// ownership. Cooperative coordination, NOT a security boundary: every caller
/// shares the daemon token, so any local caller can use this id.
pub const PM_AUTOMATION_VIEWER: &str = "pm-automation";

/// One PTY's resize/input owner. `owner` is the holding viewer id, or `None`
/// when the seat is free; `epoch` bumps on every holder change so a late
/// message from a former owner is recognizable as stale.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OwnerState {
    pub owner: Option<String>,
    pub epoch: u64,
}

/// Structured refusal from the ownership gate. The HTTP layer maps `status`
/// verbatim, except `no_such_session` on pre-ownership routes keeps each
/// route's legacy missing-tile shape.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OwnerReject {
    pub status: u16,
    pub code: &'static str,
    pub reason: String,
    pub current: Option<OwnerState>,
}

/// Authorization to perform one write effect, fenced by the ownership epoch
/// and unique PTY session generation observed at authorize time. Each effect
/// re-checks both immediately before its side effect; ownership is not held
/// across blocking PTY I/O.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WriteLease {
    pub viewer: String,
    pub epoch: u64,
    pub generation: u64,
}

/// Outcome of a fenced write effect: refused by the gate, or failed doing IO.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GatedWriteError {
    Rejected(OwnerReject),
    Failed(String),
}

#[derive(Clone, Debug, Default)]
pub(super) struct SessionOwnership {
    pub(super) owner: Option<String>,
    pub(super) epoch: u64,
}

impl SessionOwnership {
    pub(super) fn snapshot(&self) -> OwnerState {
        OwnerState {
            owner: self.owner.clone(),
            epoch: self.epoch,
        }
    }
}

/// A session's scrollback as listed to clients.
pub(super) fn encode_buffer(buffer: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(buffer)
}

