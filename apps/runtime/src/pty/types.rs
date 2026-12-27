use std::collections::HashMap;
use std::io::Write;
use std::ops::{Deref, DerefMut};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::SyncSender;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use portable_pty::{Child, MasterPty, PtySize};

use super::close::CloseAttempt;
use super::job::TerminalJob;

/// Caps flow-control waits because websocket attachment is global while acks are per tile:
/// sessions without a viewer have no tile to ack them, so an unbounded wait freezes their reader.
/// The timeout preserves rendered-tile backpressure while degrading tile-less sessions to
/// throttled streaming instead of deadlocking them after their first output chunk.
pub(super) const ACK_WAIT_MAX: Duration = Duration::from_millis(500);
/// Retained output per session. Replay after a reload, and a lagging viewer's
/// catch-up, are served from this ring.
pub(super) const REPLAY_RING_BYTES: usize = 262_144;
/// Largest single PTY read.
pub(super) const READ_CHUNK_BYTES: usize = 65_536;
/// Flow control is a sliding window: the reader keeps reading until the viewer
/// is this many bytes behind, then waits for an ack. A window of one chunk
/// (stop-and-wait) tied a program's output to the viewer's screen refresh.
/// It is the viewer's 64 KiB write batch: the reader stops only once more than
/// that is unacked, so a viewer whose frame timer is not running (a hidden
/// tab) has a full batch, writes it at once and acks. It is no larger, because
/// on a slow link the whole window is in flight ahead of the next key echo.
pub(super) const ACK_WINDOW_BYTES: u64 = 65_536;
/// Smallest read when the window is nearly full. It is also what a viewer that
/// stopped acking lets through per `ACK_WAIT_MAX` until it counts as stalled,
/// and the size of every read while it is stalled, which bounds what the
/// broadcast queue holds for it at 1,024 of these.
pub(super) const MIN_READ_BYTES: usize = 16_384;
/// A viewer whose ack cursor has not moved at all through this many whole
/// `ACK_WAIT_MAX` waits in a row (10 s) has stopped: a frozen page or a
/// sleeping device that still holds its connection. The reader stops waiting
/// for it until the cursor moves, because holding a program to a viewer nobody
/// is looking at slowed the program to one smallest read per wait for as long
/// as the connection lasted. The rule is any progress, not a speed, and the
/// count is set by the longest a living viewer goes between two acks that
/// reach the reader: 1.2 s for a hidden tab on throttled timers, 2 s for the
/// largest frame (64 KiB, 88 KiB on the wire) on a 0.35 Mbit/s link, the
/// slowest that one smallest read per wait does not outrun. Four waits left
/// too little room above those. Ten seconds once is nothing against a program
/// held for as long as a page stays frozen.
pub(super) const ACK_STALL_WAITS: u32 = 20;
/// The window also ends at this many unacked chunks, so a run of tiny reads
/// stays well inside a viewer's 1,024-frame broadcast queue.
pub(super) const ACK_WINDOW_FRAMES: usize = 768;
// A viewer at the edge of the window, plus the read that follows, must still
// be inside the ring: that is what lets a lagging viewer catch up losslessly.
const _: () = assert!(ACK_WINDOW_BYTES as usize + READ_CHUNK_BYTES < REPLAY_RING_BYTES);
/// Longest wait between two looks at a child the exit watcher cannot wait on.
/// Where it can wait on the process itself, the wait ends when the child does.
pub(super) const EXIT_POLL: Duration = Duration::from_millis(200);
/// Bound on a reader that has not reached EOF after the child exited. A
/// Windows pseudoconsole sends EOF only when it is closed, and it is closed at
/// exit only once no other program is using it, so a program that outlives the
/// shell keeps the console and this bound is what ends the wait. This is not
/// an ack timeout. The reader leaves its ack wait when drain is requested, so
/// bytes it can still read are emitted before this bound. If the reader is
/// still blocked when the bound elapses, that generation is sealed with an
/// explicit truncated-stream notice. Later live bytes are not emitted and are
/// not stored as a normal completion.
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
/// Total budget for one process-tree teardown: child-lock acquisition, ending
/// the tree (a taskkill subprocess when the terminal's job cannot do it) and
/// confirming the child exited all share it.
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
}

impl CloseError {
    pub fn status(&self) -> u16 {
        match self {
            Self::StillRunning(_) => 500,
            Self::TimedOut(_) | Self::Unavailable(_) => 503,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            Self::StillRunning(_) => "close_failed",
            Self::TimedOut(_) => "close_in_progress",
            Self::Unavailable(_) => "close_unavailable",
        }
    }

    /// Bounded, human-readable reason.
    pub fn reason(&self) -> String {
        let reason = match self {
            Self::StillRunning(reason)
            | Self::TimedOut(reason)
            | Self::Unavailable(reason) => reason,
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
/// folder, last-output clock, terminal role, explicit close in flight.
pub(super) type TileSnapshot = (String, SharedChild, String, String, Arc<AtomicU64>, Option<String>, bool);

/// A session's pseudoconsole. It is closed once its program has ended and no
/// other program uses it: closing is what makes the reader see the end of the
/// output. The session stays queryable afterwards, so the last size is kept and
/// a resize of a closed console succeeds without doing anything.
pub(super) struct Console {
    pty: Option<Box<dyn MasterPty + Send>>,
    size: PtySize,
}

impl Console {
    pub(super) fn new(pty: Box<dyn MasterPty + Send>) -> Self {
        let size = pty.get_size().unwrap_or_default();
        Self { pty: Some(pty), size }
    }

    pub(super) fn resize(&mut self, size: PtySize) -> Result<(), String> {
        if let Some(pty) = &self.pty {
            pty.resize(size).map_err(|e| e.to_string())?;
        }
        self.size = size;
        Ok(())
    }

    pub(super) fn size(&self) -> PtySize {
        self.size
    }

    #[cfg(test)]
    pub(super) fn is_open(&self) -> bool {
        self.pty.is_some()
    }

    /// Hand the pseudoconsole to the caller, who closes it by dropping it.
    pub(super) fn take(&mut self) -> Option<Box<dyn MasterPty + Send>> {
        self.pty.take()
    }
}

pub(super) struct PtySession {
    // Lock order: sessions (released after cloning) -> writer -> master (resize) -> ownership.
    // Ownership is never held while acquiring sessions or writer, so there is no lock cycle.
    pub(super) master: Arc<Mutex<Console>>,
    pub(super) writer: Arc<Mutex<Box<dyn Write + Send>>>,
    pub(super) child: SharedChild,
    /// The Windows job the child was put in at spawn, which a close uses to end the process tree
    /// without taskkill. `None` when it could not be created or attached: that close runs taskkill.
    pub(super) job: Option<Arc<TerminalJob>>,
    pub(super) ack_tx: SyncSender<()>,
    pub(super) buffer: Arc<Mutex<Vec<u8>>>,
    pub(super) output_bytes: Arc<AtomicU64>,
    pub(super) last_output_ms: Arc<AtomicU64>,
    pub(super) harness: String,
    pub(super) folder: String,
    pub(super) model: String,
    pub(super) terminal_role: Option<String>,
    /// Profile the tile was launched under (account routing); echoed to the UI so a
    /// reattached tile can restart under the same account.
    pub(super) profile_id: Option<String>,
    /// Account the tile was launched under (claude_personal, codex_work_1, ...).
    pub(super) account_id: Option<String>,
    /// Optional freeform marker echoed on session listings and manifest rows.
    pub(super) terminal_kind: Option<String>,
    /// Effective nonsecret launch options stored once at creation.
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
}

impl SessionTable {
    pub(super) fn new() -> Self {
        Self {
            live: HashMap::new(),
            reserved: HashMap::new(),
            next_reservation: 1,
            closing: HashMap::new(),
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
    pub terminal_role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    /// Explicit freeform identity, when the session was started with one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_kind: Option<String>,
    /// The live session's process incarnation (same generation I-FLOW uses).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<String>,
    /// Bounded nonsecret launch snapshot, when stored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch: Option<SafeWinningLaunch>,
    pub alive: bool,
}

/// Lightweight on-disk session record (no buffer). Written to
/// `%LOCALAPPDATA%\com.smelterlabs.meridian\sessions-manifest.json`.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ManifestEntry {
    pub id: String,
    pub harness: String,
    pub folder: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_role: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    /// Explicit freeform identity, when the row was started with one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_kind: Option<String>,
    /// The saved execution's process incarnation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<String>,
    /// Bounded nonsecret launch snapshot of the session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch: Option<SafeWinningLaunch>,
}

/// The bounded nonsecret launch snapshot of a session: a fixed safe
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
    pub terminal_role: Option<String>,
}

pub(super) const SESSIONS_MANIFEST_FILE: &str = "sessions-manifest.json";
pub(super) static SESSIONS_MANIFEST_LOCK: Mutex<()> = Mutex::new(());


/// Lightweight terminal listing for internal Runtime bookkeeping (NO buffer).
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

/// One PTY's resize/input owner. `owner` is the holding viewer id, or `None`
/// when unowned; `epoch` bumps on every holder change so a late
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

