use std::io::Read;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

use portable_pty::Child;

use super::reader::{seal_generation_without_exit, seal_generation_without_exit_parts};
use super::sessions::{generation_is_current, generation_of, prune_session_manifest_entry_until};
use super::types::*;
use super::PtySupervisor;

pub(super) fn lock_child(
    child: &Mutex<Box<dyn Child + Send + Sync>>,
) -> MutexGuard<'_, Box<dyn Child + Send + Sync>> {
    child.lock().unwrap_or_else(|p| p.into_inner())
}

/// The child lock, or `None` once `deadline` passes while another holder keeps it.
pub(super) fn lock_child_until(
    child: &Mutex<Box<dyn Child + Send + Sync>>,
    deadline: Instant,
) -> Option<MutexGuard<'_, Box<dyn Child + Send + Sync>>> {
    loop {
        match child.try_lock() {
            Ok(guard) => return Some(guard),
            Err(TryLockError::Poisoned(poisoned)) => return Some(poisoned.into_inner()),
            Err(TryLockError::WouldBlock) => {}
        }
        let now = Instant::now();
        if now >= deadline {
            return None;
        }
        std::thread::sleep((deadline - now).min(Duration::from_millis(5)));
    }
}

/// `Some(true)` exited, `Some(false)` running, `None` when the lock is busy or
/// the status could not be read.
pub(super) fn child_exited_now(child: &Mutex<Box<dyn Child + Send + Sync>>) -> Option<bool> {
    let mut guard = match child.try_lock() {
        Ok(guard) => guard,
        Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
        Err(TryLockError::WouldBlock) => return None,
    };
    match guard.try_wait() {
        Ok(status) => Some(status.is_some()),
        Err(_) => None,
    }
}

/// Child status read within `deadline`: `None` when the child lock stays busy
/// or the status is unreadable. Call it outside every shared lock; `try_wait`
/// itself is not bounded.
pub(super) fn child_exited_until(child: &Mutex<Box<dyn Child + Send + Sync>>, deadline: Instant) -> Option<bool> {
    let mut guard = lock_child_until(child, deadline)?;
    match guard.try_wait() {
        Ok(status) => Some(status.is_some()),
        Err(_) => None,
    }
}

/// Run `taskkill /PID <pid> /T /F` without a console window and report what it
/// said. Never assumed to have worked: its exit status decides.
#[cfg(windows)]
pub(super) fn taskkill_tree(pid: u32, deadline: Instant) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let mut taskkill = std::process::Command::new("taskkill");
    taskkill
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW);
    run_bounded_helper(taskkill, "taskkill", deadline)
}

/// Run a helper process this teardown owns, entirely inside `deadline`. Its
/// stderr head arrives over a channel read with the deadline, so a pipe whose
/// EOF is late cannot hold the teardown. A helper that overruns is killed and
/// reaped in the reserve kept back at the end of the deadline.
pub(super) fn run_bounded_helper(
    mut command: std::process::Command,
    label: &str,
    deadline: Instant,
) -> Result<(), String> {
    let mut helper = command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("{label} did not start: {e}"))?;
    // Drain stderr on its own thread so a chatty failure cannot fill the pipe
    // and stall the helper. Only the head is kept.
    let (said_tx, said_rx) = std::sync::mpsc::channel::<String>();
    if let Some(mut pipe) = helper.stderr.take() {
        let _ = std::thread::Builder::new()
            .name("meridian-close-helper-stderr".into())
            .spawn(move || {
                let mut head = Vec::new();
                let mut chunk = [0u8; 512];
                while let Ok(n) = pipe.read(&mut chunk) {
                    if n == 0 {
                        break;
                    }
                    let room = CLOSE_REASON_MAX.saturating_sub(head.len());
                    head.extend_from_slice(&chunk[..n.min(room)]);
                }
                let _ = said_tx.send(String::from_utf8_lossy(&head).trim().to_string());
            });
    }
    let wait_until = deadline
        .checked_sub(HELPER_REAP_RESERVE)
        .unwrap_or(deadline)
        .max(Instant::now());
    loop {
        match helper.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => {
                let said = said_rx
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .unwrap_or_else(|_| "no diagnostics before the close deadline".to_string());
                return Err(format!("{label} exited {status}: {said}"));
            }
            Ok(None) => {}
            Err(e) => {
                return Err(stop_helper(&mut helper, deadline, format!("{label} status unreadable: {e}")))
            }
        }
        let now = Instant::now();
        if now >= wait_until {
            return Err(stop_helper(
                &mut helper,
                deadline,
                format!("{label} did not finish before the close deadline"),
            ));
        }
        std::thread::sleep((wait_until - now).min(Duration::from_millis(10)));
    }
}

/// Kill and reap an overrunning helper by `deadline`, reporting what failed.
/// One status check always runs, even when the deadline has passed.
pub(super) fn stop_helper(helper: &mut std::process::Child, deadline: Instant, why: String) -> String {
    let mut notes = vec![why];
    if let Err(e) = helper.kill() {
        notes.push(format!("helper kill: {e}"));
    }
    loop {
        match helper.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {}
            Err(e) => {
                notes.push(format!("helper reap: {e}"));
                break;
            }
        }
        let now = Instant::now();
        if now >= deadline {
            notes.push("helper not reaped before the close deadline".to_string());
            break;
        }
        std::thread::sleep((deadline - now).min(Duration::from_millis(5)));
    }
    notes.join("; ")
}

/// Kill a tile's child AND everything it spawned, then confirm the child is
/// gone. Harness CLIs are launched through `.cmd` shims (cmd.exe -> node ->
/// language servers), and `kill()` only terminates the direct child: the
/// grandchildren kept running with the seat folder as their working directory,
/// so `git worktree remove` failed with "Permission denied" (2026-09-23,
/// Workers 1 and 5). On Windows, `taskkill /T /F` walks the tree; the plain
/// `kill()` still follows as the fallback for a child with no pid.
///
/// `Ok` only when the child is observed exited. Every wait, including the
/// child lock, ends at `deadline`. The child lock is never held across
/// taskkill, so status readers are not stalled behind it. A child that has
/// already exited is not taskkilled: its pid may belong to someone else now.
pub(super) fn kill_child_tree(child: &Mutex<Box<dyn Child + Send + Sync>>, deadline: Instant) -> Result<(), String> {
    let busy = || "child is busy until the close deadline".to_string();
    let pid = {
        let mut guard = lock_child_until(child, deadline).ok_or_else(busy)?;
        if matches!(guard.try_wait(), Ok(Some(_))) {
            return Ok(());
        }
        guard.process_id()
    };
    let mut failures: Vec<String> = Vec::new();
    let mut any_kill_reported_success = false;
    #[cfg(windows)]
    if let Some(pid) = pid {
        match taskkill_tree(pid, deadline) {
            Ok(()) => any_kill_reported_success = true,
            Err(e) => failures.push(e),
        }
    }
    #[cfg(not(windows))]
    let _ = pid;
    {
        let mut guard = lock_child_until(child, deadline).ok_or_else(busy)?;
        if matches!(guard.try_wait(), Ok(Some(_))) {
            return Ok(());
        }
        match guard.kill() {
            Ok(()) => any_kill_reported_success = true,
            Err(e) => failures.push(format!("kill: {e}")),
        }
    }
    let confirm_until = if any_kill_reported_success {
        deadline
    } else {
        deadline.min(Instant::now() + FAILED_KILL_CONFIRM)
    };
    loop {
        if child_exited_now(child) == Some(true) {
            return Ok(());
        }
        let now = Instant::now();
        if now >= confirm_until {
            break;
        }
        std::thread::sleep((confirm_until - now).min(Duration::from_millis(10)));
    }
    if failures.is_empty() {
        failures.push("no exit observed before the close deadline".to_string());
    }
    Err(format!("child is still running: {}", failures.join("; ")))
}

pub(super) fn table_closing(table: &SessionTable, id: &str) -> bool {
    table.closing.contains_key(id)
}

/// One explicit close of one generation. The teardown thread publishes the
/// outcome; every caller closing that id meanwhile waits on the same attempt.
pub(super) struct CloseAttempt {
    outcome: Mutex<Option<Result<(), CloseError>>>,
    done: Condvar,
}

impl CloseAttempt {
    pub(super) fn new() -> Self {
        Self {
            outcome: Mutex::new(None),
            done: Condvar::new(),
        }
    }

    pub(super) fn publish(&self, outcome: Result<(), CloseError>) {
        *self.outcome.lock().unwrap_or_else(|p| p.into_inner()) = Some(outcome);
        self.done.notify_all();
    }

    pub(super) fn wait_until(&self, deadline: Instant) -> Result<(), CloseError> {
        let mut outcome = self.outcome.lock().unwrap_or_else(|p| p.into_inner());
        loop {
            if let Some(outcome) = outcome.as_ref() {
                return outcome.clone();
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(CloseError::TimedOut(
                    "process-tree teardown is still running; retry the close".to_string(),
                ));
            }
            outcome = self
                .done
                .wait_timeout(outcome, deadline - now)
                .unwrap_or_else(|p| p.into_inner())
                .0;
        }
    }
}

/// Everything one explicit close's teardown thread needs.
pub(super) struct CloseTeardown {
    pub(super) sessions: Arc<Mutex<SessionTable>>,
    pub(super) id: String,
    pub(super) generation: Generation,
    pub(super) child: SharedChild,
    pub(super) attempt: Arc<CloseAttempt>,
    /// One absolute deadline, set when the close call entered.
    pub(super) deadline: Instant,
}

impl CloseTeardown {
    /// Tear the tree down, then settle. The resurrection record stays until the
    /// child is observed dead. Manifest, child and stream-gate work happen here
    /// with no shared table lock held; the sessions mutex is only taken for
    /// brief map checks and updates.
    pub(super) fn run(&self) {
        let killed = kill_child_tree(&self.child, self.deadline);
        self.attempt.publish(self.settle(killed));
    }

    /// `true` while this attempt is the close registered for its id. Admission
    /// refuses an id with a registered close, so until `release` no newer
    /// generation can exist and the id's manifest record is this generation's.
    pub(super) fn holds_admission(&self) -> bool {
        let table = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        table
            .closing
            .get(&self.id)
            .is_some_and(|attempt| Arc::ptr_eq(attempt, &self.attempt))
    }

    /// Clear `closing` under the gate, where the finishers check it, so a later
    /// natural exit is emitted normally. Returns whether the gate was sealed.
    pub(super) fn reopen_generation(&self) -> bool {
        let gate = self.generation.gate.lock().unwrap_or_else(|p| p.into_inner());
        self.generation.closing.store(false, Ordering::Release);
        gate.sealed
    }

    /// Settle this generation only. Success releases the id; failure leaves the
    /// session tracked, live and resurrectable. A stale attempt touches nothing.
    pub(super) fn settle(&self, killed: Result<(), String>) -> Result<(), CloseError> {
        if !self.holds_admission() {
            return killed.map_err(CloseError::StillRunning);
        }
        let killed = match killed {
            Ok(()) => Ok(()),
            Err(reason) => {
                // A finisher that sealed silently saw the child die after
                // teardown's last look; that is a completed close. The child is
                // asked outside every shared lock, within the deadline.
                if self.reopen_generation() && child_exited_until(&self.child, self.deadline) == Some(true) {
                    Ok(())
                } else {
                    Err(reason)
                }
            }
        };
        if let Err(reason) = killed {
            self.release(false);
            retain_seat_claim(&self.sessions, &self.id, &self.generation);
            return Err(CloseError::StillRunning(reason));
        }
        // The child is dead. Prune before the id is released: no newer
        // generation exists yet, so the record is this generation's.
        // A process that had already ended on its own keeps its record for the
        // exit grace (`remove_manifest_if_current`): the cockpit closes such a
        // tile by itself, and during a PC shutdown that close must not erase
        // the record the boot restore needs.
        let ended_on_its_own = self.generation.exited_order.load(Ordering::Acquire) > 0;
        if !ended_on_its_own && prune_session_manifest_entry_until(&self.id, self.deadline).is_none() {
            self.reopen_generation();
            self.release(false);
            retain_seat_claim(&self.sessions, &self.id, &self.generation);
            return Err(CloseError::TimedOut(
                "the child exited but its resurrection record stayed busy; retry the close".to_string(),
            ));
        }
        // Seal outside the sessions mutex, before the id can be admitted again.
        // Close does not emit exit: a reused id must not see a stale one.
        seal_generation_without_exit_parts(&self.generation.gate, &self.generation.exit_emitted);
        self.release(true);
        Ok(())
    }

    /// Teardown could not start: nothing was killed. Hand the id back exactly
    /// as it was and say so.
    pub(super) fn abandon(&self, reason: String) {
        // This fallback runs on the caller when no teardown thread exists.
        // Never wait for the stream gate here: the caller has no asynchronous
        // owner left to enforce its deadline. No child or manifest was changed.
        self.generation.closing.store(false, Ordering::Release);
        self.release(false);
        self.attempt.publish(Err(CloseError::Unavailable(reason)));
    }

    /// Drop this attempt's admission hold and, after a confirmed close, the
    /// already sealed generation itself. Map updates only; never a gate.
    pub(super) fn release(&self, closed: bool) {
        let mut table = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        if closed && generation_is_current(&table, &self.id, &self.generation) {
            table.live.remove(&self.id);
            // The completed close frees the seat for a new generation; a
            // stale finisher cannot match this gate again.
            table.seat_claims.retain(|_, claim| {
                claim.id != self.id
                    || !claim
                        .gate
                        .as_ref()
                        .is_some_and(|gate| Arc::ptr_eq(gate, &self.generation.gate))
            });
        }
        if table
            .closing
            .get(&self.id)
            .is_some_and(|attempt| Arc::ptr_eq(attempt, &self.attempt))
        {
            table.closing.remove(&self.id);
        }
    }
}

/// Mark the seat claim of one (id, generation) retained: a failed close keeps
/// the seat unavailable instead of admitting a replacement alongside it.
pub(super) fn retain_seat_claim(sessions: &Mutex<SessionTable>, id: &str, generation: &Generation) {
    let mut table = sessions.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(claim) = table.seat_claims.values_mut().find(|claim| {
        claim.id == id
            && claim
                .gate
                .as_ref()
                .is_some_and(|gate| Arc::ptr_eq(gate, &generation.gate))
    }) {
        claim.retained = true;
    }
}

/// Release the seat claim a finished generation still holds. Stale finishers
/// (an older generation after a same-seat restart) match nothing and leave a
/// newer generation's claim untouched.
pub(super) fn release_seat_claim_if_matching(sessions: &Mutex<SessionTable>, id: &str, generation: &Generation) {
    let mut table = sessions.lock().unwrap_or_else(|p| p.into_inner());
    table.seat_claims.retain(|_, claim| {
        claim.id != id
            || !claim
                .gate
                .as_ref()
                .is_some_and(|gate| Arc::ptr_eq(gate, &generation.gate))
    });
}

impl PtySupervisor {
    /// Close `id` and confirm its process tree is gone. An absent or already
    /// exited id is closed. A child still running after the kill attempt is an
    /// error: the session stays tracked under its id with its output live and
    /// its resurrection record kept (it is pruned only once the child is
    /// observed dead), the id cannot be admitted to a new spawn, and the close
    /// can be retried.
    ///
    /// One deadline runs from entry. This call only takes the sessions mutex to
    /// register the attempt; manifest and process work run on a teardown thread
    /// under that deadline, and this call returns by it plus a short grace. A
    /// concurrent close of the same id joins the attempt in flight.
    pub fn close_session(&self, id: &str) -> Result<(), CloseError> {
        let started = Instant::now();
        let deadline =
            started + Duration::from_millis(self.close_deadline_ms.load(Ordering::Relaxed));
        let (attempt, teardown) = {
            let mut table = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            // A registered start whose spawn is still in flight owns its
            // reservation and may still commit a child: revoking the
            // reservation here could let a replacement admit while that child
            // appears, and a failed commit cleanup could lose it entirely.
            // Refuse; the caller retries the close once the spawn settles.
            // Legacy reservations keep the established revoke behavior.
            if table.reserved.contains_key(id)
                && table.seat_claims.values().any(|claim| {
                    claim.id == id && claim.gate.is_none() && !claim.retained
                })
            {
                return Err(CloseError::StartInFlight(
                    "a registered start for this session is still in flight; retry the close once it settles"
                        .to_string(),
                ));
            }
            // Revoke the current reservation only. An older spawn's commit or
            // drop matches its own generation and will not remove a later one.
            table.reserved.remove(id);
            if let Some(attempt) = table.closing.get(id) {
                (Arc::clone(attempt), None)
            } else {
                let Some(session) = table.live.get(id) else {
                    return Ok(());
                };
                let generation = generation_of(session);
                let child = Arc::clone(&session.child);
                generation.closing.store(true, Ordering::Release);
                let attempt = Arc::new(CloseAttempt::new());
                table.closing.insert(id.to_string(), Arc::clone(&attempt));
                let teardown = Arc::new(CloseTeardown {
                    sessions: Arc::clone(&self.sessions),
                    id: id.to_string(),
                    generation,
                    child,
                    attempt: Arc::clone(&attempt),
                    deadline,
                });
                (attempt, Some(teardown))
            }
        };
        if let Some(teardown) = teardown {
            let threaded = Arc::clone(&teardown);
            let spawned = std::thread::Builder::new()
                .name("meridian-pty-close".into())
                .spawn(move || threaded.run());
            if let Err(e) = spawned {
                // Never tear down inline: a stalled child would take this
                // call past its deadline.
                teardown.abandon(format!("could not start the teardown worker: {e}"));
            }
        }
        let outcome = attempt.wait_until(deadline + CLOSE_RESULT_GRACE);
        match &outcome {
            Ok(()) => eprintln!("[pty] closed id={id}"),
            Err(err) => eprintln!("[pty] close id={id} failed: {err}"),
        }
        outcome
    }

    /// Test-only: shorten the teardown budget so failure paths finish quickly.
    #[cfg(test)]
    pub(crate) fn set_close_deadline_for_test(&self, deadline: Duration) {
        self.close_deadline_ms
            .store(deadline.as_millis() as u64, Ordering::Relaxed);
    }

    /// Test-only: give a session a scripted child.
    #[cfg(test)]
    pub(crate) fn replace_child_for_test(&self, id: &str, child: Box<dyn Child + Send + Sync>) {
        let mut sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        sessions.get_mut(id).expect("test session").child = Arc::new(Mutex::new(child));
    }

    pub fn close_all_sessions(&self) {
        // Drop the sessions lock before tearing any process tree down.
        let children: Vec<(String, SharedChild)> = {
            let mut sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            sessions.reserved.clear();
            sessions.closing.clear();
            sessions.seat_claims.clear();
            let keys: Vec<String> = sessions.keys().cloned().collect();
            let mut out = Vec::with_capacity(keys.len());
            for id in keys {
                if let Some(session) = sessions.get(&id) {
                    seal_generation_without_exit(&session.lifecycle);
                }
                if let Some(s) = sessions.remove(&id) {
                    out.push((id, s.child));
                }
            }
            out
        };
        // Tear the trees down in parallel under one deadline. Shutdown reports
        // a survivor but does not wait past the deadline for it.
        let budget = Duration::from_millis(self.close_deadline_ms.load(Ordering::Relaxed));
        let deadline = Instant::now() + budget;
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let mut pending = 0usize;
        for (id, child) in children {
            let done_tx = done_tx.clone();
            let spawned = std::thread::Builder::new()
                .name("meridian-pty-close".into())
                .spawn(move || {
                    let outcome = kill_child_tree(&child, deadline);
                    let _ = done_tx.send((id, outcome));
                });
            match spawned {
                Ok(_) => pending += 1,
                Err(e) => eprintln!("[pty] close_all_sessions could not start a teardown: {e}"),
            }
        }
        drop(done_tx);
        let wait_until = deadline + CLOSE_RESULT_GRACE;
        while pending > 0 {
            let remaining = wait_until.saturating_duration_since(Instant::now());
            match done_rx.recv_timeout(remaining) {
                Ok((id, Ok(()))) => eprintln!("[pty] closed id={id} via close_all_sessions"),
                Ok((id, Err(e))) => eprintln!("[pty] close_all_sessions id={id} failed: {e}"),
                Err(_) => {
                    eprintln!(
                        "[pty] close_all_sessions: {pending} teardown(s) still running at the deadline"
                    );
                    break;
                }
            }
            pending -= 1;
        }
        // Do NOT rewrite the manifest here. Shutdown kills every pty; the
        // on-disk file must still describe what was alive at the moment of
        // death so boot resurrection can put the fleet back.
    }
}
