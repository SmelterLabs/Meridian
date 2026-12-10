use std::collections::HashSet;
#[cfg(test)]
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::atomic::Ordering;
#[cfg(test)]
use std::sync::mpsc::sync_channel;
use std::sync::{Arc, Mutex, TryLockError};
use std::time::{Duration, Instant};

#[cfg(test)]
use portable_pty::{native_pty_system, Child, PtySize};

use super::close::{child_exited_now, lock_child, table_closing};
use super::types::*;
use super::PtySupervisor;

/// `true` while `generation` is still the session stored under `id`.
pub(super) fn generation_is_current(table: &SessionTable, id: &str, generation: &Generation) -> bool {
    table
        .live
        .get(id)
        .is_some_and(|session| Arc::ptr_eq(&session.lifecycle.gate, &generation.gate))
}

pub(super) fn generation_of(session: &PtySession) -> Generation {
    Generation {
        generation_id: session.lifecycle.generation_id,
        gate: Arc::clone(&session.lifecycle.gate),
        highest_acked_cursor: Arc::clone(&session.lifecycle.highest_acked_cursor),
        exit_emitted: Arc::clone(&session.lifecycle.exit_emitted),
        exited_order: Arc::clone(&session.lifecycle.exited_order),
        closing: Arc::clone(&session.lifecycle.closing),
    }
}

/// Build the structured registered result from the stored session row, so a
/// created response and a reuse answer with the same single source: the
/// winning session's own values, never the losing request.
pub(super) fn registered_result_from(id: &str, reused: bool, session: &PtySession) -> RegisteredStartResult {
    let registered_seat = session
        .identity
        .registered_seat_wire()
        .cloned()
        .unwrap_or(RegisteredSeatWire { project_folder: String::new(), seat_id: String::new() });
    RegisteredStartResult {
        id: id.to_string(),
        reused,
        generation: crate::termhost::format_generation(session.lifecycle.generation_id),
        registered_seat,
        launch: session.launch.clone(),
    }
}

#[cfg(test)]
pub(super) fn lookup_generation(sessions: &Mutex<SessionTable>, id: &str) -> Option<Generation> {
    let table = sessions.lock().unwrap_or_else(|p| p.into_inner());
    table.get(id).map(generation_of)
}



/// Holds one admission attempt until spawn commits it or the reservation is dropped.
pub(super) struct SessionReservation {
    pub(super) id: String,
    pub(super) generation: u64,
    pub(super) sessions: Arc<Mutex<SessionTable>>,
    pub(super) armed: bool,
    /// The registered seat this reservation also holds, if any.
    pub(super) seat: Option<SeatKey>,
}

/// Remove `seat`'s claim only while it still names exactly this reservation
/// (`id` + reservation `generation`); a newer claim is left in place.
pub(super) fn drop_seat_claim(table: &mut SessionTable, seat: &SeatKey, id: &str, generation: u64) {
    let mine = table
        .seat_claims
        .get(seat)
        .is_some_and(|claim| claim.id == id && claim.generation == generation);
    if mine {
        table.seat_claims.remove(seat);
    }
}

impl SessionReservation {
    /// Insert the live session. `Err` means this generation is no longer the
    /// reservation (close, or a newer reserve of the same id). The caller must
    /// kill the returned child. A newer reservation is left in place.
    pub(super) fn commit(mut self, session: PtySession) -> Result<(), Box<PtySession>> {
        let mut table = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        if table.reserved.get(&self.id).copied() != Some(self.generation) {
            self.armed = false;
            if let Some(seat) = &self.seat {
                drop_seat_claim(&mut table, seat, &self.id, self.generation);
            }
            return Err(Box::new(session));
        }
        table.reserved.remove(&self.id);
        let gate = Arc::clone(&session.lifecycle.gate);
        table.live.insert(self.id.clone(), session);
        if let Some(seat) = &self.seat {
            let mine = table.seat_claims.get_mut(seat).is_some_and(|claim| {
                claim.id == self.id && claim.generation == self.generation && !claim.retained
            });
            if mine {
                if let Some(claim) = table.seat_claims.get_mut(seat) {
                    claim.gate = Some(gate);
                }
            }
        }
        self.armed = false;
        Ok(())
    }
}

impl Drop for SessionReservation {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut table = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        if table.reserved.get(&self.id).copied() == Some(self.generation) {
            table.reserved.remove(&self.id);
        }
        if let Some(seat) = self.seat.clone() {
            drop_seat_claim(&mut table, &seat, &self.id, self.generation);
        }
    }
}

/// One registered start's admission decision: the id and seat key are
/// reserved together (spawn may proceed), or a live matching generation is
/// reused untouched.
pub(super) enum SeatAdmission {
    Reserved(SessionReservation),
    Reuse(Box<RegisteredStartResult>),
}

/// Atomic write: temp file + rename so a crash mid-write cannot corrupt the target.
pub fn atomic_write_file(path: &std::path::Path, contents: &str) -> Result<(), String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static WRITE_SEQ: AtomicU64 = AtomicU64::new(0);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("sessions-manifest.json");
    let parent = path.parent().unwrap_or_else(|| std::path::Path::new("."));
    let tmp = parent.join(format!(
        "{file_name}.{}.{}.tmp",
        std::process::id(),
        WRITE_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::write(&tmp, contents).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

pub(super) fn sessions_manifest_path() -> std::path::PathBuf {
    // Under `cargo test` the manifest never lives in the real data directory: tests that start real
    // sessions used to rewrite the running Runtime's own manifest, which is the list tiles are
    // reopened from after a restart. A test that redirects LOCALAPPDATA into the temp directory
    // keeps that redirect.
    #[cfg(test)]
    {
        let dir = crate::termhost::default_data_dir();
        if !dir.starts_with(std::env::temp_dir()) {
            return std::env::temp_dir()
                .join(format!("meridian-test-data-{}", std::process::id()))
                .join(SESSIONS_MANIFEST_FILE);
        }
    }
    crate::termhost::default_data_dir().join(SESSIONS_MANIFEST_FILE)
}

pub(super) fn write_sessions_manifest(mut entries: Vec<ManifestEntry>) {
    entries.sort_by(|a, b| a.id.cmp(&b.id));
    match serde_json::to_string(&entries) {
        Ok(json) => {
            if let Err(e) = atomic_write_file(&sessions_manifest_path(), &json) {
                eprintln!("[pty] sessions-manifest write failed: {e}");
            }
        }
        Err(e) => eprintln!("[pty] sessions-manifest serialize failed: {e}"),
    }
}

pub(super) fn update_sessions_manifest(update: impl FnOnce(&mut Vec<ManifestEntry>)) {
    let _guard = SESSIONS_MANIFEST_LOCK
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    let mut entries = read_sessions_manifest();
    let before = entries.clone();
    update(&mut entries);
    // A no-op update leaves the file alone; close probes ids that have no record.
    if entries != before {
        write_sessions_manifest(entries);
    }
}

pub(super) fn upsert_session_manifest_entry(entry: ManifestEntry, live_session_ids: &HashSet<String>) {
    update_sessions_manifest(|entries| {
        entries.retain(|existing| {
            existing.id != entry.id
                && (existing.folder != entry.folder
                    || existing.harness != entry.harness
                    || live_session_ids.contains(&existing.id))
        });
        entries.push(entry);
    });
}

pub(super) fn remove_session_manifest_entry(id: &str) {
    update_sessions_manifest(|entries| entries.retain(|entry| entry.id != id));
}

/// `update_sessions_manifest` that waits for the manifest lock only until
/// `deadline` (always trying once). `None` when the lock stayed busy.
pub(super) fn update_sessions_manifest_until<R>(
    deadline: Instant,
    update: impl FnOnce(&mut Vec<ManifestEntry>) -> R,
) -> Option<R> {
    let _guard = loop {
        match SESSIONS_MANIFEST_LOCK.try_lock() {
            Ok(guard) => break guard,
            Err(TryLockError::Poisoned(poisoned)) => break poisoned.into_inner(),
            Err(TryLockError::WouldBlock) => {}
        }
        let now = Instant::now();
        if now >= deadline {
            return None;
        }
        std::thread::sleep((deadline - now).min(Duration::from_millis(5)));
    };
    let mut entries = read_sessions_manifest();
    let before = entries.clone();
    let result = update(&mut entries);
    if entries != before {
        write_sessions_manifest(entries);
    }
    Some(result)
}

/// Remove the record for `id`. `None` when the manifest stayed busy.
pub(super) fn prune_session_manifest_entry_until(id: &str, deadline: Instant) -> Option<()> {
    update_sessions_manifest_until(deadline, |entries| entries.retain(|entry| entry.id != id))
}

/// Remove the resurrection record for `id` only while `generation` still owns
/// it. The check and the removal share the sessions mutex, so a same-id
/// respawn (reserve → commit → upsert) cannot slip between them and lose its
/// own entry to a stale finisher.
///
/// The record is not removed at once. A PC shutdown or sign-out kills the
/// harness processes seconds before it kills this Runtime, and a record removed
/// in that gap is a tile that does not come back after the restart. So the
/// record outlives its process by `EXIT_RECORD_GRACE`: a Runtime still running
/// after that removes it, and a Runtime that died with the machine leaves it
/// for the boot restore.
pub(super) fn remove_manifest_if_current(sessions: &Mutex<SessionTable>, id: &str, generation: &Generation) {
    remove_manifest_if_current_after(EXIT_RECORD_GRACE, sessions, id, generation);
}

/// How long a resurrection record outlives a process that ended on its own.
/// Zero under `cargo test`, where the removal runs inline.
#[cfg(not(test))]
const EXIT_RECORD_GRACE: Duration = Duration::from_secs(60);
#[cfg(test)]
const EXIT_RECORD_GRACE: Duration = Duration::ZERO;

pub(super) fn remove_manifest_if_current_after(
    grace: Duration,
    sessions: &Mutex<SessionTable>,
    id: &str,
    generation: &Generation,
) {
    let table = sessions.lock().unwrap_or_else(|p| p.into_inner());
    if !generation_is_current(&table, id, generation) {
        return;
    }
    if grace.is_zero() {
        remove_session_manifest_entry(id);
        return;
    }
    drop(table);
    // By then the id may have been closed and started again. The record names
    // its own incarnation, so a newer one is left alone.
    let id = id.to_string();
    let incarnation = crate::termhost::format_generation(generation.generation_id);
    std::thread::spawn(move || {
        std::thread::sleep(grace);
        update_sessions_manifest(|entries| {
            entries.retain(|entry| {
                entry.id != id || entry.generation.as_deref().is_some_and(|saved| saved != incarnation)
            })
        });
    });
}


/// Read the boot manifest from disk. Fail-open: missing/unparseable → `[]`.
pub fn read_sessions_manifest() -> Vec<ManifestEntry> {
    let path = sessions_manifest_path();
    let raw = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    serde_json::from_str(raw.trim()).unwrap_or_default()
}

impl PtySupervisor {
    #[cfg(test)]
    pub fn insert_test_session(&self, id: &str, initial_buffer: &[u8]) {
        let (ack_tx, _ack_rx) = sync_channel(1);
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let writer = pair.master.take_writer().unwrap();
        let lifecycle = SessionLifecycle::new();
        let child_exited = Arc::clone(&lifecycle.child_exited);
        #[derive(Debug)]
        struct DummyChild {
            exited: Arc<AtomicBool>,
        }
        impl Child for DummyChild {
            fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
                if self.exited.load(Ordering::Acquire) {
                    Ok(Some(portable_pty::ExitStatus::with_exit_code(0)))
                } else {
                    Ok(None)
                }
            }
            fn wait(&mut self) -> std::io::Result<portable_pty::ExitStatus> {
                Ok(portable_pty::ExitStatus::with_exit_code(0))
            }
            fn process_id(&self) -> Option<u32> {
                None
            }
            #[cfg(windows)]
            fn as_raw_handle(&self) -> Option<std::os::windows::io::RawHandle> {
                None
            }
        }
        impl portable_pty::ChildKiller for DummyChild {
            fn kill(&mut self) -> std::io::Result<()> {
                self.exited.store(true, Ordering::Release);
                Ok(())
            }
            fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
                Box::new(DummyChild {
                    exited: Arc::clone(&self.exited),
                })
            }
        }
        let session = PtySession {
            master: Arc::new(Mutex::new(pair.master)),
            writer: Arc::new(Mutex::new(writer)),
            child: Arc::new(Mutex::new(Box::new(DummyChild { exited: child_exited }))),
            ack_tx,
            buffer: Arc::new(Mutex::new(initial_buffer.to_vec())),
            output_bytes: Arc::new(AtomicU64::new(initial_buffer.len() as u64)),
            last_output_ms: Arc::new(AtomicU64::new(0)),
            harness: "dummy".to_string(),
            folder: "dummy".to_string(),
            model: "dummy".to_string(),
            seat_role: None,
            profile_id: None,
            account_id: None,
            folder_key: crate::projects::comparable_folder_key("dummy"),
            identity: SessionIdentity::Legacy,
            launch: SafeWinningLaunch {
                harness: "dummy".to_string(),
                folder: "dummy".to_string(),
                model: "dummy".to_string(),
                effort: String::new(),
                permission_mode: String::new(),
                resume: String::new(),
                fast: false,
                profile_id: None,
                account_id: None,
                seat_role: None,
            },
            lifecycle,
            ownership: Arc::new(Mutex::new(SessionOwnership::default())),
        };
        self.sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(id.to_string(), session);
    }

    /// A session value that is not in the map. `killed` flips when the child is killed.
    #[cfg(test)]
    pub(super) fn detached_test_session(&self, initial_buffer: &[u8], killed: Arc<AtomicBool>) -> PtySession {
        let _ = self;
        let (ack_tx, _ack_rx) = sync_channel(1);
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        let writer = pair.master.take_writer().unwrap();
        #[derive(Debug)]
        struct KillProbe {
            killed: Arc<AtomicBool>,
        }
        impl Child for KillProbe {
            fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
                Ok(self
                    .killed
                    .load(Ordering::Acquire)
                    .then(|| portable_pty::ExitStatus::with_exit_code(1)))
            }
            fn wait(&mut self) -> std::io::Result<portable_pty::ExitStatus> {
                Ok(portable_pty::ExitStatus::with_exit_code(0))
            }
            fn process_id(&self) -> Option<u32> {
                None
            }
            #[cfg(windows)]
            fn as_raw_handle(&self) -> Option<std::os::windows::io::RawHandle> {
                None
            }
        }
        impl portable_pty::ChildKiller for KillProbe {
            fn kill(&mut self) -> std::io::Result<()> {
                self.killed.store(true, Ordering::Release);
                Ok(())
            }
            fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
                Box::new(KillProbe {
                    killed: Arc::clone(&self.killed),
                })
            }
        }
        PtySession {
            master: Arc::new(Mutex::new(pair.master)),
            writer: Arc::new(Mutex::new(writer)),
            child: Arc::new(Mutex::new(Box::new(KillProbe { killed }))),
            ack_tx,
            buffer: Arc::new(Mutex::new(initial_buffer.to_vec())),
            output_bytes: Arc::new(AtomicU64::new(initial_buffer.len() as u64)),
            last_output_ms: Arc::new(AtomicU64::new(0)),
            harness: "dummy".to_string(),
            folder: "dummy".to_string(),
            model: "dummy".to_string(),
            seat_role: None,
            profile_id: None,
            account_id: None,
            folder_key: crate::projects::comparable_folder_key("dummy"),
            identity: SessionIdentity::Legacy,
            launch: SafeWinningLaunch {
                harness: "dummy".to_string(),
                folder: "dummy".to_string(),
                model: "dummy".to_string(),
                effort: String::new(),
                permission_mode: String::new(),
                resume: String::new(),
                fast: false,
                profile_id: None,
                account_id: None,
                seat_role: None,
            },
            lifecycle: SessionLifecycle::new(),
            ownership: Arc::new(Mutex::new(SessionOwnership::default())),
        }
    }



    /// Test-only: run `f` while this supervisor's sessions mutex is held, so a
    /// test can prove which other locks publish and attach do not wait behind.
    #[cfg(test)]
    pub fn while_sessions_locked_for_test(&self, f: impl FnOnce()) {
        let _guard = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        f();
    }





    /// Live session rows without replay buffers (the rail, Bridge and PM polls).
    pub fn list_sessions(&self) -> Result<Vec<SessionInfo>, String> {
        self.list_sessions_inner(false)
    }

    /// Live session rows with each replay buffer base64-encoded (`?buffers=1`).
    pub fn list_sessions_with_buffers(&self) -> Result<Vec<SessionInfo>, String> {
        self.list_sessions_inner(true)
    }

    /// Rows are copied under the sessions lock; buffers are copied under their
    /// own lock and encoded after both are released, so a listing never holds
    /// the global sessions mutex while encoding up to 256 KiB per tile.
    fn list_sessions_inner(&self, include_buffers: bool) -> Result<Vec<SessionInfo>, String> {
        let live_ids: std::collections::HashSet<String> = self.tile_infos()
            .into_iter().filter(|tile| tile.alive).map(|tile| tile.id).collect();
        let mut rows: Vec<(SessionInfo, Option<SharedBuffer>)> = {
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let mut rows = Vec::with_capacity(sessions.len());
            for (id, session) in sessions.iter() {
                if !live_ids.contains(id) { continue; }
                let info = SessionInfo {
                    id: id.to_string(),
                    harness: session.harness.clone(),
                    folder: session.folder.clone(),
                    model: session.model.clone(),
                    seat_role: session.seat_role.clone(),
                    profile_id: session.profile_id.clone(),
                    account_id: session.account_id.clone(),
                    registered_seat: session.identity.registered_seat_info(),
                    terminal_kind: session.identity.freeform_terminal_kind(),
                    generation: Some(crate::termhost::format_generation(
                        session.lifecycle.generation_id,
                    )),
                    launch: Some(session.launch.clone()),
                    buffer_b64: None,
                    alive: true,
                };
                rows.push((info, include_buffers.then(|| Arc::clone(&session.buffer))));
            }
            rows
        };
        for (info, buffer) in rows.iter_mut() {
            if let Some(buffer) = buffer {
                let bytes = buffer.lock().unwrap_or_else(|p| p.into_inner()).clone();
                info.buffer_b64 = Some(encode_buffer(&bytes));
            }
        }
        let mut infos: Vec<SessionInfo> = rows.into_iter().map(|(info, _)| info).collect();
        infos.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(infos)
    }

    /// Write the spawn's resurrection record only while `generation` still owns
    /// its id. The check and the write share the sessions mutex (lock order
    /// sessions → manifest, the same order close and the finishers use), so a
    /// close plus same-id respawn that already wrote the newer record cannot be
    /// overwritten by this older spawn's late upsert.
    pub(super) fn upsert_manifest_if_current(&self, entry: ManifestEntry, generation: &Generation) {
        let live_session_ids: HashSet<String> = self
            .tile_infos()
            .into_iter()
            .filter(|session| session.alive)
            .map(|session| session.id)
            .collect();
        let table = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        if generation_is_current(&table, &entry.id, generation) {
            upsert_session_manifest_entry(entry, &live_session_ids);
        }
    }

    #[cfg(test)]
    pub(super) fn emit_data_for_test(&self, id: &str, b64: &str) {
        self.event_sink().emit_data(id, b64);
    }

    #[cfg(test)]
    pub(super) fn emit_exit_for_test(&self, id: &str) {
        self.event_sink().emit_exit(id);
    }


    pub fn tile_infos(&self) -> Vec<TileInfo> {
        // Snapshot under the sessions lock, then release before try_wait() — portable-pty
        // may panic/unwrap on DuplicateHandle under handle pressure; that must not poison
        // the sessions mutex and brick every later lock site.
        let entries: Vec<TileSnapshot> = {
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            sessions
                .iter()
                .map(|(id, session)| {
                    (
                        id.clone(),
                        Arc::clone(&session.child),
                        session.harness.clone(),
                        session.folder.clone(),
                        Arc::clone(&session.last_output_ms),
                        session.seat_role.clone(),
                        table_closing(&sessions, id),
                    )
                })
                .collect()
        };
        let mut infos: Vec<TileInfo> = entries
            .into_iter()
            .map(|(id, child, harness, folder, last_output_ms, role, closing)| {
                // A close may be inside a slow kill holding this child's lock;
                // a listing must not wait behind it. Still tracked means alive.
                let alive = if closing {
                    child_exited_now(&child) != Some(true)
                } else {
                    matches!(lock_child(&child).try_wait(), Ok(None))
                };
                TileInfo {
                    id,
                    harness,
                    folder,
                    alive,
                    last_output_ms: last_output_ms.load(Ordering::Relaxed),
                    role,
                }
            })
            .collect();
        infos.sort_by(|a, b| a.id.cmp(&b.id));
        infos
    }

}
