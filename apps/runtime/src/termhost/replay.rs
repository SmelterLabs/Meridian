//! Replay: backlog and finality frames, scoped replay, and recovery after skipped output or lag.

#[allow(unused_imports)]
use super::*;

/// Build a sequenced snapshot, including empty history as a replay boundary.
pub(super) fn backlog_frame_from(id: &str, snapshot: &ReplaySnapshot) -> TermFrame {
    let b64 = base64::engine::general_purpose::STANDARD.encode(&snapshot.bytes);
    let mut frame = TermFrame::data_at(id.to_string(), b64, snapshot.end).into_replay();
    frame.generation = Some(format_generation(snapshot.generation));
    frame
}

/// The drain-bound notice, repeated for viewers that were not attached when
/// the generation was truncated. No byte cursor, like the live notice, so it
/// neither moves the replay cursor nor gets overlap-trimmed away.
pub(super) fn truncation_notice_frame(id: &str) -> TermFrame {
    TermFrame::data(
        id,
        base64::engine::general_purpose::STANDARD.encode(crate::pty::TRUNCATED_STREAM),
    )
}

/// Finality frames for one generation-consistent snapshot: the truncation
/// notice when the drain bound sealed it, then exactly one exit if sealed.
pub(super) fn finality_frames(id: &str, snapshot: &ReplaySnapshot) -> Vec<TermFrame> {
    let mut frames = Vec::new();
    if snapshot.truncated {
        frames.push(truncation_notice_frame(id));
    }
    if snapshot.sealed {
        frames.push(TermFrame::exit(id));
    }
    frames
}

#[cfg(test)]
pub(super) fn session_backlog_frame(sup: &PtySupervisor, id: &str) -> Option<TermFrame> {
    let snapshot = sup.replay_snapshot(id)?;
    Some(backlog_frame_from(id, &snapshot))
}

/// Replay follows stream completion, not child liveness. A dead child whose
/// reader is still draining is backlog only. A sealed generation appends one
/// exit. A missing id is an empty replay boundary, not an exit. Bytes and
/// finality come from one snapshot, so a close-and-respawn between reads
/// cannot pair the old generation's seal with the new generation's bytes.
pub(super) fn scoped_replay_frames(sup: &PtySupervisor, id: &str) -> Vec<TermFrame> {
    let Some(snapshot) = sup.replay_snapshot(id) else {
        return vec![TermFrame::data_at(id, "", 0).into_replay()];
    };
    let backlog = backlog_frame_from(id, &snapshot);
    let mut frames = vec![backlog];
    frames.extend(finality_frames(id, &snapshot));
    frames
}

pub(super) fn frame_span(frame: &TermFrame) -> Option<(u64, u64)> {
    let end = frame.end?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&frame.b64)
        .ok()?;
    Some((end.saturating_sub(bytes.len() as u64), end))
}

/// Finality for a recovery path, from the SAME snapshot the bytes came from.
/// Process death is not stream completion: exit only after this generation
/// sealed. The truncation notice travels with the first exit this connection
/// sends, so a client that missed the live notice still learns the tail was
/// dropped, and a repeated resync does not print it twice.
pub(super) fn push_finality(
    sub: &mut ClientSubscription,
    id: &str,
    snapshot: &ReplaySnapshot,
    frames: &mut Vec<TermFrame>,
) {
    if snapshot.sealed && sub.note_exit(id) {
        if snapshot.truncated && sub.note_truncation(id) {
            frames.push(truncation_notice_frame(id));
        }
        frames.push(TermFrame::exit(id));
    }
}

/// ECMA-48 RIS. Written by every client that applies data-frame bytes, including
/// a client that does not understand kind `resync`.
pub(super) const STREAM_RESET: &[u8] = b"\x1bc";

/// Fill a skipped range from the retained buffer, or mark an explicit resync
/// when that buffer no longer contains the bytes the client already showed.
///
/// An uncovered hole (the ring starts after the client's cursor) is not sent as
/// a normal append. The wire shape, which a baseline client (transport at
/// 1a5b074) already implements, is:
/// - `kind: resync` — explicit discontinuity. Old clients ignore unknown kinds.
/// - when the client has already shown bytes: a `data` frame of RIS with no
///   `end`. Old clients write that frame and do not move their byte cursor.
/// - the retained tail as `replay` data at the real output cursor.
///
/// A client that drops data frames lacking `end` will not reset; `resync` is
/// the signal that client must handle. This runtime does not pretend the marker
/// alone cleared an older terminal.
pub(super) fn recover_skipped_output(
    sup: &PtySupervisor,
    sub: &mut ClientSubscription,
    id: &str,
) -> Vec<TermFrame> {
    if !sub.includes_session(id) {
        return Vec::new();
    }
    let seen = sub.replay_cursor(id);
    // One snapshot for bytes, cursor and finality: a close and same-id respawn
    // between two reads could otherwise pair one generation's bytes with
    // another generation's exit. A missing id is a boundary, never an exit.
    let Some(snapshot) = sup.replay_snapshot(id) else {
        return vec![TermFrame::resync(id, seen)];
    };
    let backlog = backlog_frame_from(id, &snapshot);
    let Some((start, end)) = frame_span(&backlog) else {
        return Vec::new();
    };
    let current_gen = format_generation(snapshot.generation);
    let gen_changed = sub.generations.get(id).is_some_and(|old_g| old_g != &current_gen);
    if gen_changed || end < seen {
        sub.reset_session_dedup(id, Some(&current_gen));
    }
    let seen = sub.replay_cursor(id);
    let mut frames = Vec::new();
    if end <= seen {
        push_finality(sub, id, &snapshot, &mut frames);
        return frames;
    }
    if start > seen {
        sub.mark_replayed(&backlog);
        frames.push(TermFrame::resync(id, end));
        if seen > 0 {
            frames.push(TermFrame::data(
                id,
                base64::engine::general_purpose::STANDARD.encode(STREAM_RESET),
            ));
        }
        let mut backlog_out = backlog;
        if sub.flow_version() == Some(1) {
            backlog_out.flow_version = Some(1);
            backlog_out.subscription = sub.session_subscription_epoch(id).map(|s| s.to_string());
        } else {
            backlog_out.generation = None;
        }
        frames.push(backlog_out);
        push_finality(sub, id, &snapshot, &mut frames);
        return frames;
    }
    if let FrameOrder::Forward(mut frame) = sub.order_frame(&backlog) {
        if sub.flow_version() == Some(1) {
            frame.flow_version = Some(1);
            if frame.subscription.is_none() {
                frame.subscription = sub.session_subscription_epoch(id).map(|s| s.to_string());
            }
            if frame.generation.is_none() {
                frame.generation = Some(format_generation(snapshot.generation));
            }
        } else {
            frame.generation = None;
        }
        frames.push(frame);
    }
    push_finality(sub, id, &snapshot, &mut frames);
    frames
}

pub(super) fn resync_after_lag(sup: &PtySupervisor, sub: &mut ClientSubscription) -> Vec<TermFrame> {
    let ids: Vec<String> = match &sub.filter {
        Some(filter) => filter.iter().cloned().collect(),
        None => {
            if sub.replay_end.is_empty() && sub.drained.is_empty() {
                Vec::new()
            } else {
                sup.tile_infos().into_iter().map(|tile| tile.id).collect()
            }
        }
    };
    let mut frames = Vec::new();
    for id in ids {
        frames.extend(recover_skipped_output(sup, sub, &id));
    }
    frames
}

pub(super) async fn write_term_frames<S>(write: &mut S, frames: &[TermFrame]) -> bool
where
    S: SinkExt<Message> + Unpin,
{
    for frame in frames {
        let Ok(text) = serde_json::to_string(frame) else {
            continue;
        };
        if write.feed(Message::Text(text.into())).await.is_err() {
            return true;
        }
    }
    write.flush().await.is_err()
}

/// Most frames one connection takes from its queue in one pass.
pub(super) const MAX_BATCH_FRAMES: usize = 256;
/// While output keeps coming, a connection holds it this long so that small
/// reads join, unless `HOLD_MAX_BYTES` are waiting. Shorter than a screen refresh.
pub(super) const LIVE_HOLD: Duration = Duration::from_millis(4);
/// A connection that sent nothing for this long is quiet: what comes next (a
/// key echo, a prompt) is sent at once. Two screen refreshes, so output paced
/// by a viewer's acks on a slow link still counts as coming.
pub(super) const LIVE_QUIET: Duration = Duration::from_millis(32);
/// Held output is sent at once when it reaches this size (base64 characters).
const HOLD_MAX_BYTES: usize = 16 * 1024;

/// Whether held frames may wait for `LIVE_HOLD`: only cursor-bearing live
/// data, and not much of it. An exit, an event or a notice is sent at once.
pub(super) fn holdable(held: &[TermFrame]) -> bool {
    held.len() < MAX_BATCH_FRAMES
        && held.iter().all(|frame| frame.kind == "data" && frame.end.is_some() && frame.replay.is_none())
        && held.iter().map(|frame| frame.b64.len()).sum::<usize>() < HOLD_MAX_BYTES
}

/// What a connection does with the live frames it holds after taking from its queue.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum LiveStep {
    /// Nothing is held: the queue only had output this connection does not
    /// take. Nothing is sent and the connection does not count as busy.
    Skip,
    Send,
    /// Wait up to `LIVE_HOLD` for more to join.
    Hold,
}

pub(super) fn live_step(held: &[TermFrame], lagged: bool, since_last_send: Duration) -> LiveStep {
    if lagged {
        return LiveStep::Send;
    }
    if held.is_empty() {
        return LiveStep::Skip;
    }
    if !holdable(held) || since_last_send >= LIVE_QUIET {
        LiveStep::Send
    } else {
        LiveStep::Hold
    }
}

/// What a connection sends for live frames taken from its queue: neighbours
/// joined, each frame ordered against the client's cursor, a gap or a lagged
/// queue filled from the ring.
pub(super) fn live_frames(
    sup: &PtySupervisor,
    sub: &mut ClientSubscription,
    batch: Vec<TermFrame>,
    lagged: bool,
) -> Vec<TermFrame> {
    let mut out = Vec::new();
    for frame in join_neighbours(batch, sub) {
        match sub.order_frame(&frame) {
            FrameOrder::Drop => {}
            FrameOrder::Forward(frame) => out.push(frame),
            FrameOrder::Gap { id, seen, start } => {
                eprintln!("[termhost] replay gap on {id}: client at {seen}, frame starts at {start}; resyncing");
                out.extend(recover_skipped_output(sup, sub, &id));
            }
        }
    }
    if lagged {
        out.extend(resync_after_lag(sup, sub));
    }
    out
}
/// Largest joined frame, the size of the largest single read.
const MAX_JOINED_BYTES: usize = 65_536;

/// Joins live data frames of one terminal whose byte ranges touch, so a run
/// of small reads goes out as one message. A terminal's own frames keep their
/// order, and they are joined across another terminal's frames in between,
/// which changes nothing either terminal can see. Only cursor-bearing live
/// data of one generation is joined. An exit, an event, a replay or a
/// cursorless notice is a barrier: everything before it is sent before it.
/// Data this connection is not subscribed to is dropped here, as
/// `order_frame` would drop it.
pub(super) fn join_neighbours(batch: Vec<TermFrame>, sub: &ClientSubscription) -> Vec<TermFrame> {
    let b64 = &base64::engine::general_purpose::STANDARD;
    let mut out: Vec<TermFrame> = Vec::with_capacity(batch.len());
    // One open run per terminal since the last barrier, in first-seen order.
    // `None` bytes: a single frame so far, sent as it came.
    let mut runs: Vec<(TermFrame, Option<Vec<u8>>)> = Vec::new();
    fn close(run: (TermFrame, Option<Vec<u8>>), out: &mut Vec<TermFrame>) {
        let (mut frame, bytes) = run;
        if let Some(bytes) = bytes {
            frame.b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        }
        out.push(frame);
    }
    for frame in batch {
        if !sub.should_forward(&frame) {
            continue;
        }
        let joinable = frame.kind == "data" && frame.replay.is_none() && frame.generation.is_some();
        let Some(end) = frame.end.filter(|_| joinable) else {
            for run in runs.drain(..) {
                close(run, &mut out);
            }
            out.push(frame);
            continue;
        };
        let Some(open) = runs.iter().position(|(held, _)| held.id == frame.id) else {
            runs.push((frame, None));
            continue;
        };
        let (held, held_bytes) = &mut runs[open];
        if held.generation == frame.generation {
            if let Ok(bytes) = b64.decode(&frame.b64) {
                if held_bytes.is_none() {
                    *held_bytes = b64.decode(&held.b64).ok();
                }
                let touches = held.end == Some(end.saturating_sub(bytes.len() as u64));
                if let (Some(joined), true) = (held_bytes.as_mut(), touches) {
                    if joined.len() + bytes.len() <= MAX_JOINED_BYTES {
                        joined.extend_from_slice(&bytes);
                        held.end = Some(end);
                        continue;
                    }
                }
            }
        }
        // This terminal's run ends here; its next one starts with this frame.
        close(runs.remove(open), &mut out);
        runs.push((frame, None));
    }
    for run in runs {
        close(run, &mut out);
    }
    out
}

/// Gate for every direct replay send (legacy attach replay and scoped
/// replay). Finality frames are delivered once per subscription epoch: an
/// exit through `exit_sent`, the drain-truncation notice through
/// `notice_sent`. A replay that already carried the notice makes a queued
/// live copy a duplicate, which `order_frame` then drops. Both sets are
/// cleared together on the first `sub` and on `forget`, because those
/// transitions re-deliver backlog plus finality on purpose.
pub(super) fn remember_sent_exit(sub: &mut ClientSubscription, frame: &TermFrame) -> bool {
    if frame.kind == "exit" {
        sub.note_exit(&frame.id)
    } else if ClientSubscription::is_truncation_notice(frame) {
        sub.note_truncation(&frame.id)
    } else {
        true
    }
}

pub fn build_full_legacy_snapshot(sup: &PtySupervisor) -> Vec<TermFrame> {
    let tiles = sup.tile_infos();
    let mut frames = Vec::new();
    for tile in tiles {
        let Some(snapshot) = sup.replay_snapshot(&tile.id) else {
            continue;
        };
        if !snapshot.bytes.is_empty() {
            let mut frame = backlog_frame_from(&tile.id, &snapshot);
            frame.generation = None;
            frames.push(frame);
        }
        frames.extend(finality_frames(&tile.id, &snapshot));
    }
    frames
}
