use std::io::Write;
#[cfg(test)]
use std::sync::Arc;
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use portable_pty::PtySize;

use super::types::*;
use super::PtySupervisor;

pub(super) fn validate_write_lease(
    id: &str,
    lease: &WriteLease,
    generation: u64,
    ownership: &SessionOwnership,
) -> Result<(), OwnerReject> {
    if lease.generation != generation {
        return Err(OwnerReject {
            status: 409,
            code: "stale_session_generation",
            reason: format!("session {id} was restarted; this operation belongs to an earlier PTY"),
            current: Some(ownership.snapshot()),
        });
    }
    if lease.viewer == PM_AUTOMATION_VIEWER
        || (ownership.owner.as_deref() == Some(lease.viewer.as_str())
            && ownership.epoch == lease.epoch)
    {
        return Ok(());
    }
    let holder = ownership.owner.clone().unwrap_or_default();
    Err(OwnerReject {
        status: 409,
        code: "owner_conflict",
        reason: format!(
            "session {id} is owned by another viewer ({holder}); take over explicitly to write"
        ),
        current: Some(ownership.snapshot()),
    })
}

/// Acquire the per-session writer before mutating ownership, but never let a wedged PTY
/// write hold ownership hostage indefinitely. All ownership-changing paths use this order.
pub(super) fn lock_writer_for_ownership<'a>(
    id: &str,
    writer: &'a Mutex<Box<dyn Write + Send>>,
    ownership: &Mutex<SessionOwnership>,
) -> Result<MutexGuard<'a, Box<dyn Write + Send>>, OwnerReject> {
    let started = std::time::Instant::now();
    loop {
        match writer.try_lock() {
            Ok(guard) => return Ok(guard),
            Err(std::sync::TryLockError::Poisoned(poisoned)) => {
                return Ok(poisoned.into_inner())
            }
            Err(std::sync::TryLockError::WouldBlock)
                if started.elapsed() < OWNERSHIP_CHANGE_LOCK_TIMEOUT =>
            {
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(std::sync::TryLockError::WouldBlock) => {
                let current = ownership
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .snapshot();
                return Err(OwnerReject {
                    status: 409,
                    code: "write_in_progress",
                    reason: format!(
                        "session {id} still has a PTY writer in progress; ownership was not changed"
                    ),
                    current: Some(current),
                });
            }
        }
    }
}

impl PtySupervisor {
    /// Current owner snapshot, or `None` when no session owns `id`.
    pub fn owner_of(&self, id: &str) -> Option<OwnerState> {
        let ownership = {
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            sessions.get(id)?.ownership.clone()
        };
        let ownership = ownership.lock().unwrap_or_else(|p| p.into_inner());
        Some(ownership.snapshot())
    }

    /// Claim the seat, or take it over explicitly. The first claim on a free
    /// seat wins; a repeat claim by the holder is idempotent; any other claim
    /// conflicts unless `takeover` is set. Claims must negotiate the current
    /// version; an absent or explicit non-current version fails safe.
    pub fn claim_owner(
        &self,
        id: &str,
        viewer: &str,
        version: Option<u32>,
        takeover: bool,
    ) -> Result<OwnerState, OwnerReject> {
        let viewer = viewer.trim();
        let Some(v) = version else {
            return Err(OwnerReject {
                status: 409,
                code: "viewer_version_required",
                reason: format!(
                    "claim needs viewer protocol version {}; negotiate before claiming",
                    VIEWER_PROTOCOL_VERSION
                ),
                current: self.owner_of(id),
            });
        };
        if v != VIEWER_PROTOCOL_VERSION {
            return Err(OwnerReject {
                status: 400,
                code: "version_mismatch",
                reason: format!(
                    "unsupported viewer protocol version {v}; this runtime speaks version {VIEWER_PROTOCOL_VERSION}"
                ),
                current: self.owner_of(id),
            });
        }
        if viewer.is_empty() {
            return Err(OwnerReject {
                status: 400,
                code: "missing_viewer",
                reason: "claim needs a non-empty viewer id".to_string(),
                current: self.owner_of(id),
            });
        }
        if viewer == PM_AUTOMATION_VIEWER {
            return Err(OwnerReject {
                status: 400,
                code: "reserved_viewer",
                reason: format!(
                    "viewer id {PM_AUTOMATION_VIEWER:?} is reserved for PM automation and cannot claim ownership"
                ),
                current: self.owner_of(id),
            });
        }
        let (writer, ownership) = {
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let session = sessions.get(id).ok_or_else(|| OwnerReject {
                status: 404,
                code: "no_such_session",
                reason: format!("no such session: {id}"),
                current: None,
            })?;
            (session.writer.clone(), session.ownership.clone())
        };
        {
            let ownership = ownership.lock().unwrap_or_else(|p| p.into_inner());
            match &ownership.owner {
                Some(holder) if holder == viewer => return Ok(ownership.snapshot()),
                Some(holder) if !takeover => {
                    return Err(OwnerReject {
                        status: 409,
                        code: "owner_conflict",
                        reason: format!(
                            "session {id} is owned by another viewer ({holder}); take over explicitly to write"
                        ),
                        current: Some(ownership.snapshot()),
                    });
                }
                _ => {}
            }
        }
        let _writer = lock_writer_for_ownership(id, &writer, &ownership)?;
        let mut ownership = ownership.lock().unwrap_or_else(|p| p.into_inner());
        match &ownership.owner {
            Some(holder) if holder == viewer => Ok(ownership.snapshot()),
            Some(holder) if !takeover => Err(OwnerReject {
                status: 409,
                code: "owner_conflict",
                reason: format!(
                    "session {id} is owned by another viewer ({holder}); take over explicitly to write"
                ),
                current: Some(ownership.snapshot()),
            }),
            _ => {
                ownership.owner = Some(viewer.to_string());
                ownership.epoch = ownership.epoch.wrapping_add(1);
                Ok(ownership.snapshot())
            }
        }
    }

    /// Release the seat, but only when `viewer` holds it. A stranger's
    /// release changes nothing. No session returns `Ok(None)`; a busy writer
    /// returns the same bounded 409 as takeover and leaves ownership unchanged.
    pub fn release_owner(
        &self,
        id: &str,
        viewer: &str,
    ) -> Result<Option<OwnerState>, OwnerReject> {
        let viewer = viewer.trim();
        let (writer, ownership) = {
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let Some(session) = sessions.get(id) else {
                return Ok(None);
            };
            (session.writer.clone(), session.ownership.clone())
        };
        {
            let ownership = ownership.lock().unwrap_or_else(|p| p.into_inner());
            if ownership.owner.as_deref() != Some(viewer) {
                return Ok(Some(ownership.snapshot()));
            }
        }
        let _writer = lock_writer_for_ownership(id, &writer, &ownership)?;
        let mut ownership = ownership.lock().unwrap_or_else(|p| p.into_inner());
        if ownership.owner.as_deref() == Some(viewer) {
            ownership.owner = None;
        }
        Ok(Some(ownership.snapshot()))
    }

    /// Authorize one write effect, returning the epoch-fenced lease the
    /// effect must present. Missing or blank viewers are refused outright so
    /// an old client fails safe; PM automation passes without adopting or
    /// disturbing ownership; the first identified writer adopts a free seat;
    /// writers for any other holder conflict.
    pub fn authorize_write(
        &self,
        id: &str,
        viewer: Option<&str>,
    ) -> Result<WriteLease, OwnerReject> {
        let viewer = viewer.map(str::trim).filter(|v| !v.is_empty());
        let (writer, ownership, generation) = {
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let session = sessions.get(id).ok_or_else(|| OwnerReject {
                status: 404,
                code: "no_such_session",
                reason: format!("no such session: {id}"),
                current: None,
            })?;
            (
                session.writer.clone(),
                session.ownership.clone(),
                session.lifecycle.generation_id,
            )
        };
        let Some(viewer) = viewer else {
            let ownership = ownership.lock().unwrap_or_else(|p| p.into_inner());
            return Err(OwnerReject {
                status: 409,
                code: "viewer_required",
                reason: format!(
                    "viewer_required: session {id} needs an identifying viewer id to write; this client predates ownership"
                ),
                current: Some(ownership.snapshot()),
            });
        };
        if viewer == PM_AUTOMATION_VIEWER {
            let ownership = ownership.lock().unwrap_or_else(|p| p.into_inner());
            return Ok(WriteLease {
                viewer: viewer.to_string(),
                epoch: ownership.epoch,
                generation,
            });
        }
        {
            let ownership = ownership.lock().unwrap_or_else(|p| p.into_inner());
            match &ownership.owner {
                Some(holder) if holder == viewer => {
                    return Ok(WriteLease {
                        viewer: viewer.to_string(),
                        epoch: ownership.epoch,
                        generation,
                    });
                }
                Some(holder) => {
                    return Err(OwnerReject {
                        status: 409,
                        code: "owner_conflict",
                        reason: format!(
                            "session {id} is owned by another viewer ({holder}); take over explicitly to write"
                        ),
                        current: Some(ownership.snapshot()),
                    });
                }
                None => {}
            }
        }
        let _writer = lock_writer_for_ownership(id, &writer, &ownership)?;
        let mut ownership = ownership.lock().unwrap_or_else(|p| p.into_inner());
        match &ownership.owner {
            None => {
                ownership.owner = Some(viewer.to_string());
                ownership.epoch = ownership.epoch.wrapping_add(1);
                Ok(WriteLease {
                    viewer: viewer.to_string(),
                    epoch: ownership.epoch,
                    generation,
                })
            }
            Some(holder) if holder == viewer => Ok(WriteLease {
                viewer: viewer.to_string(),
                epoch: ownership.epoch,
                generation,
            }),
            Some(holder) => Err(OwnerReject {
                status: 409,
                code: "owner_conflict",
                reason: format!(
                    "session {id} is owned by another viewer ({holder}); take over explicitly to write"
                ),
                current: Some(ownership.snapshot()),
            }),
        }
    }

    /// Fenced input write. The test hook pauses before lease revalidation so
    /// concurrency tests can prove takeover ordering.
    pub fn send_text_leased(
        &self,
        id: &str,
        lease: &WriteLease,
        text: &str,
    ) -> Result<(), GatedWriteError> {
        self.send_text_leased_with_hook(id, lease, text, || {})
    }

    pub(super) fn send_text_leased_with_hook<F>(
        &self,
        id: &str,
        lease: &WriteLease,
        text: &str,
        before_write: F,
    ) -> Result<(), GatedWriteError>
    where
        F: FnOnce(),
    {
        let (writer, ownership, generation) = {
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let session = sessions.get(id).ok_or_else(|| {
                GatedWriteError::Rejected(OwnerReject {
                    status: 404,
                    code: "no_such_session",
                    reason: format!("no such session: {id}"),
                    current: None,
                })
            })?;
            (
                session.writer.clone(),
                session.ownership.clone(),
                session.lifecycle.generation_id,
            )
        };
        // Never take sessions while waiting for this lock. The fence is checked
        // after serialization and immediately before write_all/flush.
        let mut writer = writer.lock().unwrap_or_else(|p| p.into_inner());
        before_write();
        {
            let ownership = ownership.lock().unwrap_or_else(|p| p.into_inner());
            validate_write_lease(id, lease, generation, &ownership)
                .map_err(GatedWriteError::Rejected)?;
        }
        writer
            .write_all(text.as_bytes())
            .map_err(|e| GatedWriteError::Failed(e.to_string()))?;
        writer
            .flush()
            .map_err(|e| GatedWriteError::Failed(e.to_string()))
    }

    /// Fenced resize: same authorize/fence discipline as [`Self::send_text_leased`].
    pub fn resize_leased(
        &self,
        id: &str,
        rows: u16,
        cols: u16,
        lease: &WriteLease,
    ) -> Result<(), GatedWriteError> {
        if rows == 0 || cols == 0 {
            return Ok(());
        }
        let (writer, master, ownership, generation) = {
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let session = sessions.get(id).ok_or_else(|| {
                GatedWriteError::Rejected(OwnerReject {
                    status: 404,
                    code: "no_such_session",
                    reason: format!("no such session: {id}"),
                    current: None,
                })
            })?;
            (
                session.writer.clone(),
                session.master.clone(),
                session.ownership.clone(),
                session.lifecycle.generation_id,
            )
        };
        // The shared writer lock serializes resize with takeover and writes; the
        // master lock is then taken before lease validation and the resize effect.
        let _writer = writer.lock().unwrap_or_else(|p| p.into_inner());
        let guard = master.lock().unwrap_or_else(|p| p.into_inner());
        {
            let ownership = ownership.lock().unwrap_or_else(|p| p.into_inner());
            validate_write_lease(id, lease, generation, &ownership)
                .map_err(GatedWriteError::Rejected)?;
        }
        guard
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| GatedWriteError::Failed(e.to_string()))
    }

    /// One-shot fenced input write: authorize, fence, and effect.
    pub fn send_text_as(
        &self,
        id: &str,
        text: &str,
        viewer: Option<&str>,
    ) -> Result<(), GatedWriteError> {
        let lease = self
            .authorize_write(id, viewer)
            .map_err(GatedWriteError::Rejected)?;
        self.send_text_leased(id, &lease, text)
    }

    /// One-shot fenced resize: authorize, fence, and effect.
    pub fn resize_as(
        &self,
        id: &str,
        rows: u16,
        cols: u16,
        viewer: Option<&str>,
    ) -> Result<(), GatedWriteError> {
        let lease = self
            .authorize_write(id, viewer)
            .map_err(GatedWriteError::Rejected)?;
        self.resize_leased(id, rows, cols, &lease)
    }

    /// Test-only: replace a writer so route tests can inspect PTY input bytes.
    #[cfg(test)]
    pub(crate) fn replace_writer_for_test(&self, id: &str, writer: Box<dyn Write + Send>) {
        let mut sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        sessions.get_mut(id).expect("test session").writer = Arc::new(Mutex::new(writer));
    }

    pub fn send_text(&self, id: &str, text: &str) -> Result<(), String> {
        let writer = {
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            sessions.get(id).ok_or("no such tile")?.writer.clone()
        };
        let mut writer = writer.lock().unwrap_or_else(|p| p.into_inner());
        writer
            .write_all(text.as_bytes())
            .map_err(|e| e.to_string())?;
        writer.flush().map_err(|e| e.to_string())
    }


    pub fn resize(&self, id: &str, rows: u16, cols: u16) -> Result<(), String> {
        if rows == 0 || cols == 0 {
            return Ok(());
        }
        let master = {
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            sessions.get(id).ok_or("pty not found")?.master.clone()
        };
        // Bind the guard to a named local so it drops before `master` (a chained
        // master.lock().unwrap_or_else(|p| p.into_inner()).resize() leaves the guard borrowing master past its
        // drop — E0597).
        let guard = master.lock().unwrap_or_else(|p| p.into_inner());
        guard
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())
    }

    pub fn size(&self, id: &str) -> Result<(u16, u16), String> {
        let master = {
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            sessions.get(id).ok_or("pty not found")?.master.clone()
        };
        let guard = master.lock().unwrap_or_else(|p| p.into_inner());
        let size = guard.get_size().map_err(|e| e.to_string())?;
        Ok((size.cols, size.rows))
    }

}
