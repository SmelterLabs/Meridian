#[cfg(test)]
use std::io::{Read, Write};
use std::sync::atomic::AtomicU64;
#[cfg(test)]
use std::sync::atomic::Ordering;
#[cfg(test)]
use std::sync::mpsc::sync_channel;
use std::sync::{Arc, Mutex};
#[cfg(test)]
use std::time::{Duration, Instant};

#[cfg(test)]
use portable_pty::{native_pty_system, Child, CommandBuilder, PtySize};

mod close;
mod input;
mod queries;
mod reader;
mod sessions;
mod spawn;
mod types;

pub use sessions::{atomic_write_file, read_sessions_manifest};
pub use spawn::SpawnSessionRequest;
pub use types::{
    CloseError, EventSink, GatedWriteError, ManifestEntry, OwnerReject, OwnerState,
    RegisteredSeatAdmission, RegisteredSeatInfo, RegisteredSeatWire, RegisteredStartResult,
    ReplaySnapshot, SafeWinningLaunch, SessionInfo, SpawnIntent, StartError, StartOutcome,
    TileInfo, WriteLease, CODE_INVALID_SEAT_INTENT, CODE_REGISTERED_SEAT_IDENTITY_REQUIRED,
    CODE_REGISTERED_SEAT_REGISTRY_UNAVAILABLE, CODE_REGISTERED_SEAT_UNAVAILABLE,
    CODE_SEAT_CLOSING, CODE_SEAT_LEGACY_CONFLICT, CODE_SEAT_START_IN_PROGRESS,
    PM_AUTOMATION_VIEWER, VIEWER_PROTOCOL_VERSION,
};
pub(crate) use types::{now_ms, TRUNCATED_STREAM};

#[cfg(test)]
use close::*;
#[cfg(test)]
use reader::*;
#[cfg(test)]
use sessions::*;
#[cfg(test)]
use spawn::*;
use types::*;

#[derive(Clone)]
pub struct PtySupervisor {
    sessions: Arc<Mutex<SessionTable>>,
    sink: Arc<Mutex<Arc<dyn EventSink>>>,
    /// Teardown budget for one explicit close, in milliseconds.
    close_deadline_ms: Arc<AtomicU64>,
}

impl PtySupervisor {
    pub fn with_event_sink(sink: Arc<dyn EventSink>) -> Self {
        Self {
            sessions: Arc::new(Mutex::new(SessionTable::new())),
            sink: Arc::new(Mutex::new(sink)),
            close_deadline_ms: Arc::new(AtomicU64::new(CLOSE_TEARDOWN_DEADLINE.as_millis() as u64)),
        }
    }

    pub fn set_event_sink(&self, sink: Arc<dyn EventSink>) {
        *self.sink.lock().unwrap_or_else(|p| p.into_inner()) = sink;
    }

    pub(super) fn event_sink(&self) -> Arc<dyn EventSink> {
        Arc::clone(&self.sink.lock().unwrap_or_else(|p| p.into_inner()))
    }
}

impl Default for PtySupervisor {
    fn default() -> Self {
        Self::with_event_sink(Arc::new(NoopEventSink))
    }
}

#[cfg(test)]
mod tests;
