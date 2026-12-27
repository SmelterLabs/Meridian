use std::io::Read;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;

use super::queries::{write_startup_replies, ReplyWriter, StartupQueryParser};
#[cfg(test)]
use super::sessions::lookup_generation;
use super::sessions::remove_manifest_if_current;
use super::types::*;
use super::PtySupervisor;

/// The session state one PTY reader works against.
#[derive(Clone, Copy)]
pub(super) struct ReaderContext<'a> {
    pub(super) id: &'a str,
    pub(super) buffer: &'a Arc<Mutex<Vec<u8>>>,
    pub(super) output_bytes: &'a Arc<AtomicU64>,
    pub(super) highest_acked: &'a Arc<AtomicU64>,
    pub(super) last_output_ms: &'a Arc<AtomicU64>,
    pub(super) sink: &'a dyn EventSink,
    pub(super) ack_rx: &'a Receiver<()>,
    pub(super) ack_wait_max: Duration,
    pub(super) gate: &'a Mutex<StreamGate>,
    pub(super) drain_requested: &'a AtomicBool,
    pub(super) generation_id: u64,
    /// Child input. Replies to startup queries are written here, never into `buffer`.
    pub(super) writer: Option<&'a ReplyWriter>,
}

pub(super) fn read_pty_output<R: Read + ?Sized>(
    reader: &mut R,
    ctx: &ReaderContext<'_>,
) -> ReaderStop {
    read_pty_output_with(reader, ctx, ctx.ack_rx)
}

/// How the reader waits for an ack: its clock and its wake-up. The product
/// waits on the session's ack channel in real time. Tests step time by hand,
/// so what they assert does not depend on how busy the machine is.
pub(super) trait AckWait {
    fn now(&self) -> std::time::Instant;
    /// Drop wake-ups left over from acks that were already counted.
    fn clear(&self);
    /// Wait up to `timeout` for a wake-up.
    fn wait(&self, timeout: Duration) -> Result<(), RecvTimeoutError>;
}

impl AckWait for Receiver<()> {
    fn now(&self) -> std::time::Instant {
        std::time::Instant::now()
    }

    fn clear(&self) {
        while self.try_recv().is_ok() {}
    }

    fn wait(&self, timeout: Duration) -> Result<(), RecvTimeoutError> {
        self.recv_timeout(timeout)
    }
}

pub(super) fn read_pty_output_with<R: Read + ?Sized>(
    reader: &mut R,
    ctx: &ReaderContext<'_>,
    acks: &dyn AckWait,
) -> ReaderStop {
    let ReaderContext {
        id,
        buffer,
        output_bytes,
        highest_acked,
        last_output_ms,
        sink,
        ack_rx: _,
        ack_wait_max,
        gate,
        drain_requested,
        generation_id,
        writer,
    } = *ctx;
    let mut buf = [0u8; READ_CHUNK_BYTES];
    let mut window = AckWindow::default();
    let mut stall = AckStall::default();
    // A query can arrive split across reads. The parser keeps only a short prefix.
    let mut startup_queries = StartupQueryParser::default();
    loop {
        // With a viewer attached, a read is no larger than what is left of the
        // window (and never tiny), so output in flight to the viewer stays near
        // one window. On a slow link everything in flight is ahead of the next
        // key echo.
        let room = if sink.should_wait_for_ack(id) {
            let unacked = output_bytes
                .load(Ordering::Relaxed)
                .saturating_sub(highest_acked.load(Ordering::Acquire));
            (ACK_WINDOW_BYTES.saturating_sub(unacked) as usize).clamp(MIN_READ_BYTES, READ_CHUNK_BYTES)
        } else {
            READ_CHUNK_BYTES
        };
        match reader.read(&mut buf[..room]) {
            Ok(0) | Err(_) => {
                eprintln!("[pty] exit id={id}");
                return ReaderStop::Eof;
            }
            Ok(n) => {
                // Hold the gate across store and emit, then release it before
                // the ack wait. Publish never takes the sessions lock.
                let gate_guard = gate.lock().unwrap_or_else(|p| p.into_inner());
                if gate_guard.sealed {
                    return ReaderStop::Sealed;
                }
                let end = {
                    let mut rolling = buffer.lock().unwrap_or_else(|p| p.into_inner());
                    push_capped(&mut rolling, &buf[..n], REPLAY_RING_BYTES);
                    output_bytes.fetch_add(n as u64, Ordering::Relaxed) + n as u64
                };
                last_output_ms.store(now_ms(), Ordering::Relaxed);
                let b64 = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                sink.emit_data_with_gen(id, &b64, end, Some(generation_id));
                drop(gate_guard);
                // Subscribers are the attached viewers: they receive this chunk and
                // their terminal answers. ConPTY (PSEUDOCONSOLE_INHERIT_CURSOR)
                // is the side blocked on the cursor report, not the harness.
                // With no subscriber, answer here so the host can start the
                // child. Either way the stored chunk is the child's bytes.
                let queries = startup_queries.push(&buf[..n]);
                if !queries.is_empty() && !sink.should_wait_for_ack(id) {
                    if let Some(writer) = writer {
                        write_startup_replies(writer, &queries);
                    }
                }
                // Sliding window: read on until the viewer is a bounded amount
                // behind, then wait for it. The viewer acks after it has drawn.
                let target = window.push(end, highest_acked.load(Ordering::Acquire));
                let acked = highest_acked.load(Ordering::Acquire);
                // A viewer that has gone silent (a frozen page that still holds its
                // connection) is not waited for again until its cursor moves.
                if sink.should_wait_for_ack(id) && acked < target && !stall.is_stalled_at(acked) {
                    acks.clear();
                    if highest_acked.load(Ordering::Acquire) < target
                        && !wait_for_output_ack(
                            id,
                            sink,
                            highest_acked,
                            target,
                            acks,
                            ack_wait_max,
                            drain_requested,
                        )
                    {
                        return ReaderStop::AckDisconnected;
                    }
                    // Under a subscribed viewer the cursor stays put only when the
                    // wait ran to its timeout. A wait cut short by a drain or by the
                    // viewer leaving says nothing about the viewer.
                    let timed_out = sink.should_wait_for_ack(id) && !drain_requested.load(Ordering::Acquire);
                    stall.waited(acked, highest_acked.load(Ordering::Acquire), timed_out);
                }
            }
        }
    }
}

/// Unacked output of one reader. `push` records a chunk and returns the cursor
/// the viewer must have acked before the next read: the chunk's end less
/// `ACK_WINDOW_BYTES`, or the end of the chunk `ACK_WINDOW_FRAMES` back,
/// whichever is later.
#[derive(Default)]
pub(super) struct AckWindow {
    /// End cursors of chunks the viewer has not acked, oldest first.
    pub(super) unacked: std::collections::VecDeque<u64>,
}

impl AckWindow {
    pub(super) fn push(&mut self, end: u64, acked: u64) -> u64 {
        while self.unacked.front().is_some_and(|chunk_end| *chunk_end <= acked) {
            self.unacked.pop_front();
        }
        self.unacked.push_back(end);
        let mut target = end.saturating_sub(ACK_WINDOW_BYTES);
        // A viewer that never acks leaves the wait on its timeout, so the
        // queue is trimmed here and never grows past the frame bound.
        while self.unacked.len() > ACK_WINDOW_FRAMES {
            if let Some(oldest) = self.unacked.pop_front() {
                target = target.max(oldest);
            }
        }
        target
    }
}

/// Tells a viewer that has stopped from one that is slow. A viewer whose ack
/// cursor has not moved at all through `ACK_STALL_WAITS` whole waits in a row
/// is stalled, and stays so until the cursor moves. The reader does not wait
/// for a stalled viewer: the program runs as it would with no viewer, and the
/// viewer catches up from the replay ring when it comes back.
#[derive(Default)]
pub(super) struct AckStall {
    /// The ack cursor the silent waits were counted at.
    cursor: u64,
    silent_waits: u32,
}

impl AckStall {
    pub(super) fn is_stalled_at(&self, acked: u64) -> bool {
        self.silent_waits >= ACK_STALL_WAITS && self.cursor == acked
    }

    /// Record one wait: the cursor `before` and `after` it, and whether it ran
    /// to its timeout with a viewer there to ack.
    pub(super) fn waited(&mut self, before: u64, after: u64, timed_out: bool) {
        if after != before || !timed_out {
            self.silent_waits = 0;
        } else if self.cursor == before {
            self.silent_waits = self.silent_waits.saturating_add(1);
        } else {
            self.silent_waits = 1;
        }
        self.cursor = after;
    }
}

pub(super) fn push_capped(buf: &mut Vec<u8>, chunk: &[u8], cap: usize) {
    buf.extend_from_slice(chunk);
    if buf.len() > cap {
        let over = buf.len() - cap;
        buf.drain(..over);
    }
}

/// Mark the generation finished without a terminal exit. Explicit close uses
/// this so a reused id does not receive the previous generation's exit.
pub(super) fn seal_generation_without_exit(lifecycle: &SessionLifecycle) {
    seal_generation_without_exit_parts(&lifecycle.gate, &lifecycle.exit_emitted);
}

pub(super) fn seal_generation_without_exit_parts(gate: &Mutex<StreamGate>, exit_emitted: &AtomicBool) {
    let mut gate = gate.lock().unwrap_or_else(|p| p.into_inner());
    gate.sealed = true;
    exit_emitted.store(true, Ordering::Release);
}

/// `true` when the reader should keep going. `false` when the ack channel is gone.
pub(super) fn wait_for_output_ack(
    id: &str,
    sink: &dyn EventSink,
    highest_acked: &AtomicU64,
    end: u64,
    acks: &dyn AckWait,
    ack_wait_max: Duration,
    drain_requested: &AtomicBool,
) -> bool {
    let deadline = acks.now() + ack_wait_max;
    loop {
        if drain_requested.load(Ordering::Acquire) {
            return true;
        }
        if !sink.should_wait_for_ack(id) {
            return true;
        }
        if highest_acked.load(Ordering::Acquire) >= end {
            return true;
        }
        let now = acks.now();
        if now >= deadline {
            return true;
        }
        let slice = (deadline - now).min(Duration::from_millis(20));
        match acks.wait(slice) {
            Ok(()) => {
                if drain_requested.load(Ordering::Acquire)
                    || !sink.should_wait_for_ack(id)
                    || highest_acked.load(Ordering::Acquire) >= end
                {
                    return true;
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return false,
        }
    }
}

/// Tell the reader to abandon its ack wait, then wait until it finishes or `grace` elapses.
pub(super) fn await_reader_drain(drain_requested: &AtomicBool, reader_finished: &AtomicBool, grace: Duration) {
    drain_requested.store(true, Ordering::Release);
    let deadline = std::time::Instant::now() + grace;
    while std::time::Instant::now() < deadline && !reader_finished.load(Ordering::Acquire) {
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Ordinary completion of one generation. The final event is the exit, and it
/// is emitted while the gate is held so a reader cannot publish between the
/// seal and the exit. A generation that close already sealed is a no-op here,
/// even if its id has since been reused by a new session.
pub(super) fn finish_generation(
    generation: &Generation,
    id: &str,
    sessions: &Mutex<SessionTable>,
    sink: &dyn EventSink,
) {
    if !seal_and_finish(generation, id, sink) {
        return;
    }
    remove_manifest_if_current(sessions, id, generation);
    evict_oldest_exited_sessions(sessions);
}

/// Id-keyed completion for tests that stand in for the spawn threads. Live
/// readers and watchers hold their own `Generation` and never look it up.
#[cfg(test)]
pub(super) fn handle_session_exit(id: &str, sessions: &Mutex<SessionTable>, sink: &dyn EventSink) {
    let Some(generation) = lookup_generation(sessions, id) else {
        return;
    };
    finish_generation(&generation, id, sessions, sink);
}

/// Drain bound elapsed and the reader has not finished. Say so, then exit.
/// Bytes read after this are dropped for this generation, and the truncation
/// is recorded on the gate so later replays repeat the notice.
pub(super) fn seal_truncated_stream(
    generation: &Generation,
    id: &str,
    sessions: &Mutex<SessionTable>,
    sink: &dyn EventSink,
    reader_finished: &AtomicBool,
) {
    let mut gate = generation.gate.lock().unwrap_or_else(|p| p.into_inner());
    if gate.sealed {
        return;
    }
    if reader_finished.load(Ordering::Acquire) {
        drop(gate);
        finish_generation(generation, id, sessions, sink);
        return;
    }
    gate.sealed = true;
    gate.truncated = true;
    generation.exit_emitted.store(true, Ordering::Release);
    if generation.closing.load(Ordering::Acquire) {
        // Explicit close owns this generation's end and its manifest record.
        return;
    }
    let order = EXIT_ORDER.fetch_add(1, Ordering::Relaxed) + 1;
    generation.exited_order.store(order, Ordering::Release);
    let b64 = base64::engine::general_purpose::STANDARD.encode(TRUNCATED_STREAM);
    // No byte cursor: an `end` at the real count would be overlap-trimmed away,
    // and an `end` past it would skip the retained buffer on the next replay.
    sink.emit_data(id, &b64);
    sink.emit_exit(id);
    drop(gate);
    remove_manifest_if_current(sessions, id, generation);
    evict_oldest_exited_sessions(sessions);
}

pub(super) fn finish_after_child_exit(
    generation: &Generation,
    id: &str,
    sessions: &Mutex<SessionTable>,
    sink: &dyn EventSink,
    reader_finished: &AtomicBool,
) {
    if reader_finished.load(Ordering::Acquire) {
        finish_generation(generation, id, sessions, sink);
    } else {
        seal_truncated_stream(generation, id, sessions, sink, reader_finished);
    }
}

/// `true` when this call sealed the generation and emitted its exit. Exit is
/// emitted before the gate is released, so a reader cannot publish between the
/// seal and the exit. A generation being explicitly closed is sealed silently.
pub(super) fn seal_and_finish(generation: &Generation, id: &str, sink: &dyn EventSink) -> bool {
    let mut gate = generation.gate.lock().unwrap_or_else(|p| p.into_inner());
    if gate.sealed {
        return false;
    }
    gate.sealed = true;
    generation.exit_emitted.store(true, Ordering::Release);
    if generation.closing.load(Ordering::Acquire) {
        // Explicit close owns this generation's end: no exit is emitted into an
        // id that close is about to release, and close settles the manifest.
        return false;
    }
    let order = EXIT_ORDER.fetch_add(1, Ordering::Relaxed) + 1;
    generation.exited_order.store(order, Ordering::Release);
    sink.emit_exit(id);
    true
}

pub(super) fn evict_oldest_exited_sessions(sessions: &Mutex<SessionTable>) {
    evict_oldest_exited_sessions_limited(sessions, MAX_RETAINED_EXITED_SESSIONS);
}

pub(super) fn evict_oldest_exited_sessions_limited(sessions: &Mutex<SessionTable>, limit: usize) {
    let mut table = sessions.lock().unwrap_or_else(|p| p.into_inner());
    let mut dead: Vec<(String, u64)> = table
        .iter()
        .filter_map(|(id, session)| {
            let order = session.lifecycle.exited_order.load(Ordering::Acquire);
            (order > 0).then_some((id.clone(), order))
        })
        .collect();
    if dead.len() <= limit {
        return;
    }
    dead.sort_by_key(|(_, order)| *order);
    let overflow = dead.len() - limit;
    for (id, _) in dead.into_iter().take(overflow) {
        table.remove(&id);
    }
}

impl PtySupervisor {
    pub fn get_buffer_bytes(&self, id: &str) -> Option<Vec<u8>> {
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        let s = sessions.get(id)?;
        let buf = s.buffer.lock().unwrap_or_else(|p| p.into_inner());
        Some(buf.clone())
    }

    /// Snapshot and sequence share the buffer lock, so replay cannot straddle a read.
    pub fn output_snapshot(&self, id: &str) -> Option<(Vec<u8>, u64)> {
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        let s = sessions.get(id)?;
        let buf = s.buffer.lock().unwrap_or_else(|p| p.into_inner());
        Some((buf.clone(), s.output_bytes.load(Ordering::Relaxed)))
    }

    /// `None` when no session owns `id`. Child death alone stays `Some(false)`
    /// until this generation's final event or an explicit close.
    pub fn stream_sealed(&self, id: &str) -> Option<bool> {
        self.replay_snapshot(id).map(|snapshot| snapshot.sealed)
    }

    /// Bytes, cursor and finality of the generation that owns `id` right now,
    /// read under one hold of the sessions mutex. Lock order is sessions →
    /// gate → buffer, the same gate → buffer order the reader uses.
    pub fn replay_snapshot(&self, id: &str) -> Option<ReplaySnapshot> {
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        let session = sessions.get(id)?;
        let gate = session
            .lifecycle
            .gate
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let buffer = session.buffer.lock().unwrap_or_else(|p| p.into_inner());
        Some(ReplaySnapshot {
            bytes: buffer.clone(),
            end: session.output_bytes.load(Ordering::Relaxed),
            sealed: gate.sealed,
            truncated: gate.truncated,
            generation: session.lifecycle.generation_id,
        })
    }

    pub fn session_generation(&self, id: &str) -> Option<u64> {
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        sessions.get(id).map(|s| s.lifecycle.generation_id)
    }

    /// Test-only: seal as the drain bound would, without emitting live events.
    #[cfg(test)]
    pub fn seal_truncated_for_test(&self, id: &str) {
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        let Some(session) = sessions.get(id) else {
            return;
        };
        let mut gate = session
            .lifecycle
            .gate
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        gate.sealed = true;
        gate.truncated = true;
        session.lifecycle.exit_emitted.store(true, Ordering::Release);
        let order = EXIT_ORDER.fetch_add(1, Ordering::Relaxed) + 1;
        session.lifecycle.exited_order.store(order, Ordering::Release);
    }

    #[cfg(test)]
    pub fn mark_child_exited_for_test(&self, id: &str) {
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(session) = sessions.get(id) {
            session
                .lifecycle
                .child_exited
                .store(true, Ordering::Release);
        }
    }

    /// Seal without writing the sessions manifest or emitting exit. Replay
    /// treats the sealed generation as finished.
    #[cfg(test)]
    pub fn seal_stream_for_test(&self, id: &str) {
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        let Some(session) = sessions.get(id) else {
            return;
        };
        seal_generation_without_exit(&session.lifecycle);
        let order = EXIT_ORDER.fetch_add(1, Ordering::Relaxed) + 1;
        session.lifecycle.exited_order.store(order, Ordering::Release);
    }

    #[cfg(test)]
    pub fn set_output_end_for_test(&self, id: &str, end: u64) {
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(session) = sessions.get(id) {
            session.output_bytes.store(end, Ordering::Relaxed);
        }
    }

    /// Test-only: set a session's last_output_ms so busy-by-recency can be driven.
    #[cfg(test)]
    pub fn set_last_output_ms_for_test(&self, id: &str, ms: u64) {
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(s) = sessions.get(id) {
            s.last_output_ms.store(ms, Ordering::Relaxed);
        }
    }

    #[cfg(test)]
    pub fn append_to_buffer_for_test(&self, id: &str, data: &[u8]) {
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(s) = sessions.get(id) {
            if let Ok(mut buf) = s.buffer.lock() {
                push_capped(&mut buf, data, REPLAY_RING_BYTES);
                s.output_bytes.fetch_add(data.len() as u64, Ordering::Relaxed);
            }
        }
    }

    pub fn is_current_generation(&self, id: &str, generation: Option<&str>) -> bool {
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        let Some(session) = sessions.get(id) else {
            return false;
        };
        let expected_gen = crate::termhost::format_generation(session.lifecycle.generation_id);
        generation == Some(expected_gen.as_str())
    }

    pub fn ack_modern(&self, id: &str, generation: Option<&str>, end: u64) -> bool {
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        let Some(session) = sessions.get(id) else {
            return false;
        };
        let expected_gen = crate::termhost::format_generation(session.lifecycle.generation_id);
        if generation != Some(expected_gen.as_str()) {
            return false;
        }
        let emitted = session.output_bytes.load(Ordering::Acquire);
        if end < emitted {
            let last = session.lifecycle.highest_acked_cursor.load(Ordering::Relaxed);
            if end > last {
                session.lifecycle.highest_acked_cursor.store(end, Ordering::Relaxed);
                // An ack short of the newest byte can still reopen the window.
                let _ = session.ack_tx.try_send(());
            }
            return false;
        }
        let last = session.lifecycle.highest_acked_cursor.load(Ordering::Relaxed);
        if end > last {
            session.lifecycle.highest_acked_cursor.store(end, Ordering::Relaxed);
            let _ = session.ack_tx.try_send(());
            true
        } else {
            false
        }
    }

    pub fn ack(&self, id: &str) {
        let (tx, high, cur_out) = {
            let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            match sessions.get(id) {
                Some(s) => (
                    Some(s.ack_tx.clone()),
                    Some(s.lifecycle.highest_acked_cursor.clone()),
                    s.output_bytes.load(Ordering::Relaxed),
                ),
                None => (None, None, 0),
            }
        };
        if let (Some(tx), Some(high)) = (tx, high) {
            let mut prev = high.load(Ordering::Relaxed);
            while cur_out > prev {
                match high.compare_exchange_weak(
                    prev,
                    cur_out,
                    Ordering::Release,
                    Ordering::Relaxed,
                ) {
                    Ok(_) => break,
                    Err(actual) => prev = actual,
                }
            }
            let _ = tx.try_send(());
        }
    }

    pub fn release_all_acks(&self) {
        let sink = self.event_sink();
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        for (id, session) in sessions.iter() {
            if !sink.should_wait_for_ack(id) {
                let cur = session.output_bytes.load(Ordering::Relaxed);
                session.lifecycle.highest_acked_cursor.store(cur, Ordering::Release);
                let _ = session.ack_tx.try_send(());
            }
        }
    }

    pub fn session_generation_wire(&self, id: &str) -> Option<String> {
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        sessions.get(id).map(|s| crate::termhost::format_generation(s.lifecycle.generation_id))
    }

    #[cfg(test)]
    pub fn replace_ack_tx_for_test(&self, id: &str) -> std::sync::mpsc::Receiver<()> {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let mut sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        sessions.get_mut(id).expect("session").ack_tx = tx;
        rx
    }

    /// Cheap per-id last output time. None for unknown id. Uses poison recovery.
    #[allow(dead_code)]
    pub fn last_output_ms(&self, id: &str) -> Option<u64> {
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        sessions
            .get(id)
            .map(|s| s.last_output_ms.load(Ordering::Relaxed))
    }

    pub fn output_count(&self, id: &str) -> Option<u64> {
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        Some(sessions.get(id)?.output_bytes.load(Ordering::Relaxed))
    }

}
