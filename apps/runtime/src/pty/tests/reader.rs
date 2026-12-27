use super::*;

#[test]
fn reader_keeps_buffering_chunks_when_ack_never_arrives() {
    let mut reader = ChunkReader {
        chunks: [b"one".to_vec(), b"two".to_vec(), b"three".to_vec()].into(),
    };
    let buffer = Arc::new(Mutex::new(Vec::new()));
    let last_output_ms = Arc::new(AtomicU64::new(0));
    let sink = AlwaysAckSink::default();
    let (_ack_tx, ack_rx) = sync_channel(1);

    read_pty_output(
        &mut reader,
        &ReaderContext {
            id: "headless",
            buffer: &buffer,
            output_bytes: &Arc::new(AtomicU64::new(0)),
            highest_acked: &Arc::new(AtomicU64::new(0)),
            last_output_ms: &last_output_ms,
            sink: &sink,
            ack_rx: &ack_rx,
            ack_wait_max: std::time::Duration::from_millis(5),
            gate: &Mutex::new(StreamGate { sealed: false, truncated: false }),
            drain_requested: &AtomicBool::new(false),
            generation_id: 1,
            writer: None,
        },
    );

    assert_eq!(
        buffer.lock().unwrap_or_else(|p| p.into_inner()).as_slice(),
        b"onetwothree",
        "a tile-less session must make progress without per-tile acks"
    );
    assert_eq!(sink.chunks_emitted.load(Ordering::Relaxed), 3);
}

#[test]
fn regression_ack_before_wait_does_not_block_reader() {
    let mut reader = ChunkReader { chunks: [b"data".to_vec()].into() };
    let buffer = Arc::new(Mutex::new(Vec::new()));
    let count = Arc::new(AtomicU64::new(0));
    let highest = Arc::new(AtomicU64::new(4));
    let last = Arc::new(AtomicU64::new(0));
    let (_tx, rx) = sync_channel(1);
    let sink = AlwaysAckSink::default();

    let start = std::time::Instant::now();
    read_pty_output(
        &mut reader,
        &ReaderContext {
            id: "ack-before-wait",
            buffer: &buffer,
            output_bytes: &count,
            highest_acked: &highest,
            last_output_ms: &last,
            sink: &sink,
            ack_rx: &rx,
            ack_wait_max: Duration::from_secs(2),
            gate: &Mutex::new(StreamGate { sealed: false, truncated: false }),
            drain_requested: &AtomicBool::new(false),
            generation_id: 1,
            writer: None,
        },
    );
    assert!(start.elapsed() < Duration::from_millis(200), "reader blocked despite credit >= end");
}

#[test]
fn regression_stale_ack_token_does_not_release_unconsumed_wait() {
    // The viewer is a whole window behind: this chunk ends past the window, so the reader must wait.
    let mut reader = ChunkReader { chunks: [b"123456".to_vec()].into() };
    let buffer = Arc::new(Mutex::new(Vec::new()));
    let count = Arc::new(AtomicU64::new(ACK_WINDOW_BYTES));
    let highest = Arc::new(AtomicU64::new(3));
    let last = Arc::new(AtomicU64::new(0));
    let (tx, rx) = sync_channel(1);
    let _ = tx.send(());
    let sink = AlwaysAckSink::default();

    let start = std::time::Instant::now();
    read_pty_output(
        &mut reader,
        &ReaderContext {
            id: "stale-ack",
            buffer: &buffer,
            output_bytes: &count,
            highest_acked: &highest,
            last_output_ms: &last,
            sink: &sink,
            ack_rx: &rx,
            ack_wait_max: Duration::from_millis(80),
            gate: &Mutex::new(StreamGate { sealed: false, truncated: false }),
            drain_requested: &AtomicBool::new(false),
            generation_id: 1,
            writer: None,
        },
    );
    assert!(start.elapsed() >= Duration::from_millis(60), "stale token prematurely released wait");
}

#[test]
fn output_count_advances_after_retained_history_saturates() {
    let mut reader = ChunkReader { chunks: [b"new".to_vec()].into() };
    let buffer = Arc::new(Mutex::new(vec![b'x'; 262_144]));
    let count = Arc::new(AtomicU64::new(262_144));
    let last = Arc::new(AtomicU64::new(0));
    let (_tx, rx) = sync_channel(1);
    read_pty_output(
        &mut reader,
        &ReaderContext {
            id: "saturated",
            buffer: &buffer,
            output_bytes: &count,
            highest_acked: &Arc::new(AtomicU64::new(0)),
            last_output_ms: &last,
            sink: &NoopEventSink,
            ack_rx: &rx,
            ack_wait_max: Duration::ZERO,
            gate: &Mutex::new(StreamGate { sealed: false, truncated: false }),
            drain_requested: &AtomicBool::new(false),
            generation_id: 1,
            writer: None,
        },
    );
    assert_eq!(buffer.lock().unwrap().len(), 262_144);
    assert_eq!(count.load(Ordering::Relaxed), 262_147);
}

#[test]
fn rolling_buffer_caps_to_most_recent() {
    let mut buf = Vec::<u8>::new();
    for chunk in [vec![b'a'; 200_000], vec![b'b'; 100_000]] {
        push_capped(&mut buf, &chunk, 262_144);
    }
    assert!(buf.len() <= 262_144);
    assert_eq!(*buf.last().unwrap(), b'b');
    assert_eq!(buf[0], b'a');
}

#[test]
fn self_exiting_session_removes_only_its_manifest_entry() {
    with_temp_data_dir(|_dir| {
        let sup = PtySupervisor::default();
        sup.insert_test_session("self-exit", &[]);
        write_sessions_manifest(vec![
            manifest_entry("self-exit", "codex", "C:\\Projects\\Meridian-w2", "", None),
            manifest_entry(
                "other-folder",
                "claude",
                "C:\\Projects\\Meridian-w1",
                "opus",
                None,
            ),
        ]);

        handle_session_exit("self-exit", sup.sessions.as_ref(), &NoopEventSink);

        let entries = read_sessions_manifest();
        assert!(!entries.iter().any(|entry| entry.id == "self-exit"));
        assert!(entries.iter().any(|entry| entry.id == "other-folder"));
    });
}

/// RT-9: a poisoned per-session buffer mutex is recovered the same way.
#[test]
fn session_readers_recover_from_a_poisoned_buffer_mutex() {
    let sup = PtySupervisor::default();
    sup.insert_test_session("tile", b"history");
    let buffer = {
        let table = sup.sessions.lock().unwrap_or_else(|p| p.into_inner());
        Arc::clone(&table.get("tile").expect("tile").buffer)
    };
    let poisoner = Arc::clone(&buffer);
    let _ = std::thread::spawn(move || {
        let _guard = poisoner.lock().unwrap_or_else(|p| p.into_inner());
        panic!("test: poison the buffer mutex");
    })
    .join();
    assert!(buffer.is_poisoned());

    assert_eq!(sup.list_sessions().expect("list_sessions").len(), 1);
    assert_eq!(sup.output_snapshot("tile").unwrap().0, b"history");
}

#[test]
fn child_self_exit_is_detected_by_try_wait() {
    // Root-cause guard (wezterm#4206): on Windows ConPTY reader.read() never
    // EOFs when the child exits, so self-exit must be detected by polling the
    // child handle. This mirrors the real pty_start: a draining reader thread
    // (without it, ConPTY backpressure can stop the child from finishing) plus
    // a poll of the child handle — proving the exit-watcher approach works.
    use std::io::{Read, Write};
    use std::time::Duration;
    let pair = native_pty_system()
        .openpty(PtySize {
            rows: 24,
            cols: 80,
            pixel_width: 0,
            pixel_height: 0,
        })
        .expect("openpty");
    let mut cmd = CommandBuilder::new("cmd.exe");
    cmd.args(["/c", "ver"]); // emits a line, then exits on its own
    let mut child = pair.slave.spawn_command(cmd).expect("spawn");
    drop(pair.slave);
    // Answer the conpty startup handshake (DSR cursor-position + Primary DA)
    // exactly as xterm.js does in the real tile — otherwise the child stalls
    // waiting for a terminal and never runs to completion.
    let mut reader = pair.master.try_clone_reader().expect("reader");
    let mut writer = pair.master.take_writer().expect("writer");
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let chunk = &buf[..n];
                    let has = |needle: &[u8]| chunk.windows(needle.len()).any(|w| w == needle);
                    if has(b"\x1b[6n") {
                        let _ = writer.write_all(b"\x1b[24;80R");
                        let _ = writer.flush();
                    }
                    if has(b"\x1b[c") || has(b"\x1b[0c") {
                        let _ = writer.write_all(b"\x1b[?1;2c");
                        let _ = writer.flush();
                    }
                }
            }
        }
    });
    let mut detected = false;
    for _ in 0..50 {
        if matches!(child.try_wait(), Ok(Some(_))) {
            detected = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(detected, "try_wait must detect the child's self-exit");
}

#[test]
fn reader_delivers_final_bytes_before_a_single_exit() {
    with_temp_data_dir(|_| {
        let sink = Arc::new(CaptureSink::default());
        let events = Arc::clone(&sink.events);
        let sink_dyn: Arc<dyn EventSink> = sink.clone();
        let sup = PtySupervisor::with_event_sink(sink_dyn);
        sup.insert_test_session("tile", b"");
        let (buffer, output_bytes, last_output, exit_emitted, gate) = {
            let sessions = sup.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let session = sessions.get("tile").expect("session");
            (
                Arc::clone(&session.buffer),
                Arc::clone(&session.output_bytes),
                Arc::clone(&session.last_output_ms),
                Arc::clone(&session.lifecycle.exit_emitted),
                Arc::clone(&session.lifecycle.gate),
            )
        };
        let (_ack_tx, ack_rx) = std::sync::mpsc::sync_channel(1);
        struct Chunks {
            parts: Vec<&'static [u8]>,
            idx: usize,
        }
        impl std::io::Read for Chunks {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if self.idx >= self.parts.len() {
                    return Ok(0);
                }
                let part = self.parts[self.idx];
                self.idx += 1;
                let n = part.len().min(buf.len());
                buf[..n].copy_from_slice(&part[..n]);
                Ok(n)
            }
        }
        let mut reader = Chunks {
            parts: vec![b"TAIL"],
            idx: 0,
        };
        let stop = read_pty_output(
            &mut reader,
            &ReaderContext {
                id: "tile",
                buffer: &buffer,
                output_bytes: &output_bytes,
                highest_acked: &Arc::new(AtomicU64::new(0)),
                last_output_ms: &last_output,
                sink: sink.as_ref(),
                ack_rx: &ack_rx,
                ack_wait_max: std::time::Duration::from_millis(1),
                gate: gate.as_ref(),
                drain_requested: exit_emitted.as_ref(),
                generation_id: 1,
                writer: None,
            },
        );
        assert_eq!(stop, ReaderStop::Eof);
        let mid: Vec<_> = events.lock().unwrap().clone();
        assert_eq!(mid.len(), 1, "exit must not precede the final chunk");
        assert_eq!(mid[0].0, "data");
        handle_session_exit("tile", sup.sessions.as_ref(), sink.as_ref());
        handle_session_exit("tile", sup.sessions.as_ref(), sink.as_ref());
        let after = events.lock().unwrap().clone();
        assert_eq!(
            after
                .iter()
                .map(|event| event.0.as_str())
                .collect::<Vec<_>>(),
            vec!["data", "exit"]
        );
        assert_eq!(sup.output_snapshot("tile").unwrap().0, b"TAIL");
    });
}

#[test]
fn reader_and_watcher_share_one_exit_and_keep_final_output() {
    with_temp_data_dir(|_| {
        let sink = Arc::new(CaptureSink::default());
        let events = Arc::clone(&sink.events);
        let sink_dyn: Arc<dyn EventSink> = sink.clone();
        let sup = PtySupervisor::with_event_sink(sink_dyn);
        sup.insert_test_session("tile", b"final");
        let sessions_a = Arc::clone(&sup.sessions);
        let sessions_b = Arc::clone(&sup.sessions);
        let sink_a = sink.clone();
        let sink_b = Arc::clone(&sink);
        std::thread::scope(|scope| {
            scope.spawn(|| handle_session_exit("tile", sessions_a.as_ref(), sink_a.as_ref()));
            scope.spawn(|| handle_session_exit("tile", sessions_b.as_ref(), sink_b.as_ref()));
        });
        let exits = events
            .lock()
            .unwrap()
            .iter()
            .filter(|event| event.0 == "exit")
            .count();
        assert_eq!(exits, 1);
        assert_eq!(sup.output_snapshot("tile").unwrap().0, b"final");
    });
}

#[test]
fn exited_history_is_bounded_and_live_sessions_stay() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        sup.insert_test_session("old", b"OLD");
        sup.insert_test_session("mid", b"MID");
        sup.insert_test_session("new", b"NEW");
        sup.insert_test_session("live", b"LIVE");
        handle_session_exit("old", sup.sessions.as_ref(), &NoopEventSink);
        handle_session_exit("mid", sup.sessions.as_ref(), &NoopEventSink);
        handle_session_exit("new", sup.sessions.as_ref(), &NoopEventSink);
        assert_eq!(sup.output_snapshot("old").unwrap().0, b"OLD");
        evict_oldest_exited_sessions_limited(sup.sessions.as_ref(), 2);
        assert!(sup.output_snapshot("old").is_none());
        assert_eq!(sup.output_snapshot("mid").unwrap().0, b"MID");
        assert_eq!(sup.output_snapshot("new").unwrap().0, b"NEW");
        assert_eq!(sup.output_snapshot("live").unwrap().0, b"LIVE");
        handle_session_exit("new", sup.sessions.as_ref(), &NoopEventSink);
        assert_eq!(sup.output_snapshot("new").unwrap().0, b"NEW");
    });
}

#[test]
fn ack_blocked_reader_emits_pending_bytes_before_exit() {
    with_temp_data_dir(|_| {
        let sink = Arc::new(RecordingSink {
            events: Arc::new(Mutex::new(Vec::new())),
        });
        let events = Arc::clone(&sink.events);
        let sup = PtySupervisor::with_event_sink(sink.clone());
        sup.insert_test_session("tile", b"");
        let (buffer, output_bytes, last_output, drain_requested, reader_finished, gate) = {
            let sessions = sup.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let session = sessions.get("tile").expect("session");
            (
                Arc::clone(&session.buffer),
                Arc::clone(&session.output_bytes),
                Arc::clone(&session.last_output_ms),
                Arc::clone(&session.lifecycle.drain_requested),
                Arc::clone(&session.lifecycle.reader_finished),
                Arc::clone(&session.lifecycle.gate),
            )
        };
        let (_ack_tx, ack_rx) = sync_channel(1);
        struct PendingTail {
            reads: usize,
        }
        impl Read for PendingTail {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                self.reads += 1;
                let chunk: &[u8] = match self.reads {
                    1 => b"HEAD",
                    2 => b"TAIL",
                    _ => return Ok(0),
                };
                buf[..chunk.len()].copy_from_slice(chunk);
                Ok(chunk.len())
            }
        }
        let started = std::time::Instant::now();
        let sessions = Arc::clone(&sup.sessions);
        let drain_for_reader = Arc::clone(&drain_requested);
        let finished_for_reader = Arc::clone(&reader_finished);
        let sink_for_reader = Arc::clone(&sink);
        let sessions_for_reader = Arc::clone(&sessions);
        let generation = lookup_generation(sup.sessions.as_ref(), "tile").expect("generation");
        let highest_acked_for_reader = Arc::clone(&generation.highest_acked_cursor);
        std::thread::scope(|scope| {
            scope.spawn(move || {
                let mut reader = PendingTail { reads: 0 };
                let stop = read_pty_output(
                    &mut reader,
                    &ReaderContext {
                        id: "tile",
                        buffer: &buffer,
                        output_bytes: &output_bytes,
                        highest_acked: &highest_acked_for_reader,
                        last_output_ms: &last_output,
                        sink: sink_for_reader.as_ref(),
                        ack_rx: &ack_rx,
                        ack_wait_max: ACK_WAIT_MAX,
                        gate: gate.as_ref(),
                        drain_requested: drain_for_reader.as_ref(),
                        generation_id: 1,
                        writer: None,
                    },
                );
                finished_for_reader.store(true, Ordering::Release);
                if stop == ReaderStop::Eof {
                    handle_session_exit("tile", sessions_for_reader.as_ref(), sink_for_reader.as_ref());
                }
            });
            scope.spawn(|| {
                while events.lock().unwrap().is_empty() {
                    std::thread::sleep(Duration::from_millis(5));
                }
                await_reader_drain(&drain_requested, &reader_finished, EXIT_DRAIN_GRACE);
                finish_after_child_exit(
                    &generation,
                    "tile",
                    sup.sessions.as_ref(),
                    sink.as_ref(),
                    reader_finished.as_ref(),
                );
            });
        });
        assert!(
            started.elapsed() < Duration::from_millis(350),
            "drain must interrupt the ack wait, not outlast it ({:?})",
            started.elapsed()
        );
        let kinds: Vec<_> = events.lock().unwrap().iter().map(|event| event.0.clone()).collect();
        assert_eq!(kinds, vec!["data".to_string(), "data".to_string(), "exit".to_string()]);
        let decode = |b64: &str| base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
        let recorded = events.lock().unwrap().clone();
        assert_eq!(decode(&recorded[0].1), b"HEAD");
        assert_eq!(decode(&recorded[1].1), b"TAIL");
        assert!(recorded.iter().all(|event| {
            event.0 != "data" || decode(&event.1) != TRUNCATED_STREAM
        }));
        assert_eq!(sup.output_snapshot("tile").unwrap().0, b"HEADTAIL");
    });
}

#[test]
fn reader_past_drain_budget_seals_with_truncation_and_drops_the_tail() {
    with_temp_data_dir(|_| {
        let sink = Arc::new(RecordingSink {
            events: Arc::new(Mutex::new(Vec::new())),
        });
        let events = Arc::clone(&sink.events);
        let sup = PtySupervisor::with_event_sink(sink.clone());
        sup.insert_test_session("tile", b"");
        let (buffer, output_bytes, last_output, drain_requested, reader_finished, gate) = {
            let sessions = sup.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let session = sessions.get("tile").expect("session");
            (
                Arc::clone(&session.buffer),
                Arc::clone(&session.output_bytes),
                Arc::clone(&session.last_output_ms),
                Arc::clone(&session.lifecycle.drain_requested),
                Arc::clone(&session.lifecycle.reader_finished),
                Arc::clone(&session.lifecycle.gate),
            )
        };
        let (_ack_tx, ack_rx) = sync_channel(1);
        struct TailAfterSeal {
            reads: usize,
            gate: Arc<Mutex<StreamGate>>,
        }
        impl Read for TailAfterSeal {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                self.reads += 1;
                match self.reads {
                    1 => {
                        buf[..4].copy_from_slice(b"HEAD");
                        Ok(4)
                    }
                    2 => {
                        loop {
                            let sealed = self
                                .gate
                                .lock()
                                .unwrap_or_else(|p| p.into_inner())
                                .sealed;
                            if sealed {
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        buf[..4].copy_from_slice(b"TAIL");
                        Ok(4)
                    }
                    _ => Ok(0),
                }
            }
        }
        let gate_for_reader = Arc::clone(&gate);
        let drain_for_reader = Arc::clone(&drain_requested);
        let finished_for_reader = Arc::clone(&reader_finished);
        let sink_for_reader = Arc::clone(&sink);
        let generation = lookup_generation(sup.sessions.as_ref(), "tile").expect("generation");
        let highest_acked_for_reader = Arc::clone(&generation.highest_acked_cursor);
        std::thread::scope(|scope| {
            scope.spawn(move || {
                let mut reader = TailAfterSeal {
                    reads: 0,
                    gate: gate_for_reader,
                };
                let stop = read_pty_output(
                    &mut reader,
                    &ReaderContext {
                        id: "tile",
                        buffer: &buffer,
                        output_bytes: &output_bytes,
                        highest_acked: &highest_acked_for_reader,
                        last_output_ms: &last_output,
                        sink: sink_for_reader.as_ref(),
                        ack_rx: &ack_rx,
                        ack_wait_max: ACK_WAIT_MAX,
                        gate: gate.as_ref(),
                        drain_requested: drain_for_reader.as_ref(),
                        generation_id: 1,
                        writer: None,
                    },
                );
                finished_for_reader.store(true, Ordering::Release);
                assert_eq!(stop, ReaderStop::Sealed);
            });
            scope.spawn(|| {
                while events.lock().unwrap().is_empty() {
                    std::thread::sleep(Duration::from_millis(5));
                }
                await_reader_drain(
                    &drain_requested,
                    &reader_finished,
                    Duration::from_millis(80),
                );
                finish_after_child_exit(
                    &generation,
                    "tile",
                    sup.sessions.as_ref(),
                    sink.as_ref(),
                    reader_finished.as_ref(),
                );
            });
        });
        let recorded = events.lock().unwrap().clone();
        let decode = |b64: &str| base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
        assert_eq!(recorded.len(), 3, "no live bytes after the final event: {recorded:?}");
        assert_eq!(
            sup.replay_snapshot("tile").map(|snapshot| (snapshot.sealed, snapshot.truncated)),
            Some((true, true)),
            "the drain-bound seal must be retained as a truncation for late viewers"
        );
        assert_eq!(recorded[0].0, "data");
        assert_eq!(decode(&recorded[0].1), b"HEAD");
        assert_eq!(recorded[1].0, "data");
        assert_eq!(decode(&recorded[1].1), TRUNCATED_STREAM);
        assert_eq!(recorded[2].0, "exit");
        assert!(recorded.iter().all(|event| {
            event.0 != "data" || decode(&event.1) != b"TAIL"
        }));
        assert_eq!(sup.output_snapshot("tile").unwrap().0, b"HEAD");
        assert_eq!(sup.stream_sealed("tile"), Some(true));
    });
}

#[test]
fn closed_reader_does_not_emit_into_a_reused_session_id() {
    with_temp_data_dir(|_| {
        let sink = Arc::new(CaptureSink::default());
        let events = Arc::clone(&sink.events);
        let sup = PtySupervisor::with_event_sink(sink.clone());
        sup.insert_test_session("tile", b"");
        let (buffer, output_bytes, last_output, gate) = {
            let sessions = sup.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let session = sessions.get("tile").expect("session");
            (
                Arc::clone(&session.buffer),
                Arc::clone(&session.output_bytes),
                Arc::clone(&session.last_output_ms),
                Arc::clone(&session.lifecycle.gate),
            )
        };
        let (_ack_tx, ack_rx) = sync_channel(1);
        struct LateChunk {
            reads: usize,
            gate: Arc<Mutex<StreamGate>>,
        }
        impl Read for LateChunk {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                self.reads += 1;
                match self.reads {
                    1 => {
                        buf[..4].copy_from_slice(b"HEAD");
                        Ok(4)
                    }
                    2 => {
                        loop {
                            let sealed = self
                                .gate
                                .lock()
                                .unwrap_or_else(|p| p.into_inner())
                                .sealed;
                            if sealed {
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        buf[..4].copy_from_slice(b"LATE");
                        Ok(4)
                    }
                    _ => Ok(0),
                }
            }
        }
        let gate_for_reader = Arc::clone(&gate);
        let sink_for_reader = Arc::clone(&sink);
        std::thread::scope(|scope| {
            scope.spawn(move || {
                let mut reader = LateChunk {
                    reads: 0,
                    gate: Arc::clone(&gate_for_reader),
                };
                let stop = read_pty_output(
                    &mut reader,
                    &ReaderContext {
                        id: "tile",
                        buffer: &buffer,
                        output_bytes: &output_bytes,
                        highest_acked: &Arc::new(AtomicU64::new(0)),
                        last_output_ms: &last_output,
                        sink: sink_for_reader.as_ref(),
                        ack_rx: &ack_rx,
                        ack_wait_max: ACK_WAIT_MAX,
                        gate: gate_for_reader.as_ref(),
                        drain_requested: &AtomicBool::new(false),
                        generation_id: 1,
                        writer: None,
                    },
                );
                assert_eq!(stop, ReaderStop::Sealed);
            });
            while events.lock().unwrap().is_empty() {
                std::thread::sleep(Duration::from_millis(5));
            }
            sup.close_session("tile").expect("close");
            sup.insert_test_session("tile", b"NEW");
        });
        let decode = |b64: &str| base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
        let recorded = events.lock().unwrap().clone();
        assert!(recorded.iter().all(|event| {
            event.0 != "data" || decode(&event.2) != b"LATE"
        }));
        assert_eq!(sup.output_snapshot("tile").unwrap().0, b"NEW");
        assert_eq!(sup.stream_sealed("tile"), Some(false));

        let (new_buffer, new_count, new_last, new_gate) = {
            let sessions = sup.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let session = sessions.get("tile").expect("reused session");
            (
                Arc::clone(&session.buffer),
                Arc::clone(&session.output_bytes),
                Arc::clone(&session.last_output_ms),
                Arc::clone(&session.lifecycle.gate),
            )
        };
        let (_fresh_tx, fresh_rx) = sync_channel(1);
        struct OneChunk {
            sent: bool,
        }
        impl Read for OneChunk {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if self.sent {
                    return Ok(0);
                }
                self.sent = true;
                buf[..5].copy_from_slice(b"FRESH");
                Ok(5)
            }
        }
        let stop = read_pty_output(
            &mut OneChunk { sent: false },
            &ReaderContext {
                id: "tile",
                buffer: &new_buffer,
                output_bytes: &new_count,
                highest_acked: &Arc::new(AtomicU64::new(0)),
                last_output_ms: &new_last,
                sink: sink.as_ref(),
                ack_rx: &fresh_rx,
                ack_wait_max: Duration::from_millis(1),
                gate: new_gate.as_ref(),
                drain_requested: &AtomicBool::new(false),
                generation_id: 1,
                writer: None,
            },
        );
        assert_eq!(stop, ReaderStop::Eof);
        let after = events.lock().unwrap().clone();
        assert!(after.iter().any(|event| {
            event.0 == "data" && decode(&event.2) == b"FRESH"
        }));
        assert!(after.iter().all(|event| {
            event.0 != "data" || decode(&event.2) != b"LATE"
        }));
        assert_eq!(sup.output_snapshot("tile").unwrap().0, b"NEWFRESH");
    });
}

#[test]
fn stale_reader_eof_after_close_and_reuse_leaves_the_new_generation_open() {
    with_temp_data_dir(|_| {
        let sink = Arc::new(CaptureSink::default());
        let events = Arc::clone(&sink.events);
        let sup = PtySupervisor::with_event_sink(sink.clone());
        sup.insert_test_session("tile", b"OLD");
        let old = close_and_reuse_id(&sup, "tile", b"NEW");

        // The old reader reaches EOF late and finishes *its* generation.
        finish_generation(&old, "tile", sup.sessions.as_ref(), sink.as_ref());

        assert!(
            events.lock().unwrap().is_empty(),
            "a closed generation never emits into a reused id: {:?}",
            events.lock().unwrap()
        );
        let snapshot = sup.replay_snapshot("tile").expect("new session");
        assert_eq!(snapshot.bytes, b"NEW");
        assert!(!snapshot.sealed, "the new generation must stay open");
        assert!(!snapshot.truncated);
        assert!(
            read_sessions_manifest().iter().any(|entry| entry.id == "tile"),
            "the new generation keeps its manifest record"
        );
    });
}

#[test]
fn stale_watcher_drain_timeout_after_reuse_does_not_truncate_the_new_generation() {
    with_temp_data_dir(|_| {
        let sink = Arc::new(CaptureSink::default());
        let events = Arc::clone(&sink.events);
        let sup = PtySupervisor::with_event_sink(sink.clone());
        sup.insert_test_session("tile", b"OLD");
        let old = close_and_reuse_id(&sup, "tile", b"NEW");

        // Old child exits, old reader is still blocked: the watcher path.
        let reader_finished = AtomicBool::new(false);
        finish_after_child_exit(&old, "tile", sup.sessions.as_ref(), sink.as_ref(), &reader_finished);

        assert!(events.lock().unwrap().is_empty(), "{:?}", events.lock().unwrap());
        let snapshot = sup.replay_snapshot("tile").expect("new session");
        assert!(!snapshot.sealed);
        assert!(!snapshot.truncated);
        assert!(read_sessions_manifest().iter().any(|entry| entry.id == "tile"));
    });
}

#[test]
fn replay_snapshot_is_one_generation_consistent_view() {
    with_temp_data_dir(|_| {
        let sup = PtySupervisor::default();
        sup.insert_test_session("tile", b"OLD");
        sup.seal_truncated_for_test("tile");
        let sealed = sup.replay_snapshot("tile").expect("sealed");
        assert_eq!(
            (sealed.bytes.as_slice(), sealed.end, sealed.sealed, sealed.truncated),
            (b"OLD".as_slice(), 3, true, true)
        );

        close_and_reuse_id(&sup, "tile", b"NEW");
        let fresh = sup.replay_snapshot("tile").expect("fresh");
        assert_eq!(
            (fresh.bytes.as_slice(), fresh.end, fresh.sealed, fresh.truncated),
            (b"NEW".as_slice(), 3, false, false),
            "the old seal must never be paired with the new bytes"
        );
        assert_eq!(sup.replay_snapshot("missing"), None);
    });
}

/// A sink that records the bytes a viewer would be sent.
struct QuerySink {
    attached: bool,
    emitted: Mutex<Vec<u8>>,
    /// The byte cursor each frame was emitted with.
    ends: Mutex<Vec<u64>>,
}

impl EventSink for QuerySink {
    fn emit_data(&self, _id: &str, b64: &str) {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .expect("emitted data is base64");
        self.emitted.lock().unwrap().extend_from_slice(&bytes);
    }

    fn emit_data_at(&self, id: &str, b64: &str, end: u64) {
        self.ends.lock().unwrap().push(end);
        self.emit_data(id, b64);
    }

    fn emit_exit(&self, _id: &str) {}

    fn should_wait_for_ack(&self, _id: &str) -> bool {
        self.attached
    }
}

struct MemWrite(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for MemWrite {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// A child input that refuses every write.
struct BrokenWrite;

impl std::io::Write for BrokenWrite {
    fn write(&mut self, _buf: &[u8]) -> std::io::Result<usize> {
        Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "closed"))
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// How a driven session was started.
#[derive(Clone, Copy, PartialEq)]
enum Start {
    /// The starting viewer said its cursor is at home.
    FreshScreen,
    /// The same, and the child's input refuses the reply.
    FreshScreenBrokenInput,
    /// The starting viewer said its cursor is at this (row, column).
    CursorAt(u16, u16),
    /// The start said nothing about the viewer's cursor.
    Unstated,
}

/// What one reader run stored, sent to viewers and wrote back to the child.
struct Driven {
    stored: Vec<u8>,
    emitted: Vec<u8>,
    replied: Vec<u8>,
    /// The session's output byte count, which viewers acknowledge against.
    counted: u64,
    /// The byte cursor of each emitted frame.
    ends: Vec<u64>,
}

/// Drive the reader with `chunks` as the child's output.
/// Returns the stored buffer, the bytes emitted to viewers, and the bytes
/// written back to the child's input.
fn drive_child_output(chunks: &[&[u8]], attached: bool) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let driven = drive_child(chunks, attached, Start::Unstated);
    (driven.stored, driven.emitted, driven.replied)
}

fn drive_child(chunks: &[&[u8]], attached: bool, start: Start) -> Driven {
    let mut reader = ChunkReader {
        chunks: chunks.iter().copied().map(<[u8]>::to_vec).collect(),
    };
    let buffer = Arc::new(Mutex::new(Vec::new()));
    let input = Arc::new(Mutex::new(Vec::new()));
    let writer: Mutex<Box<dyn std::io::Write + Send>> = if start == Start::FreshScreenBrokenInput {
        Mutex::new(Box::new(BrokenWrite))
    } else {
        Mutex::new(Box::new(MemWrite(Arc::clone(&input))))
    };
    let output_bytes = Arc::new(AtomicU64::new(0));
    let sink = QuerySink {
        attached,
        emitted: Mutex::new(Vec::new()),
        ends: Mutex::new(Vec::new()),
    };
    let (_ack_tx, ack_rx) = sync_channel(1);
    // An attached viewer has already credited the cursor, so the test does not sit in the ack wait.
    let highest = Arc::new(AtomicU64::new(if attached { u64::MAX } else { 0 }));
    // As the spawn path wires it.
    let viewer_cursor = match start {
        Start::Unstated => None,
        Start::CursorAt(row, col) => Some((row, col)),
        Start::FreshScreen | Start::FreshScreenBrokenInput => Some((1, 1)),
    };
    let mut output = crate::pty::queries::OpeningCursorQuery::new(&mut reader, &writer, viewer_cursor);
    read_pty_output(
        &mut output,
        &ReaderContext {
            id: "headless",
            buffer: &buffer,
            output_bytes: &output_bytes,
            highest_acked: &highest,
            last_output_ms: &Arc::new(AtomicU64::new(0)),
            sink: &sink,
            ack_rx: &ack_rx,
            ack_wait_max: Duration::from_millis(5),
            gate: &Mutex::new(StreamGate {
                sealed: false,
                truncated: false,
            }),
            drain_requested: &AtomicBool::new(false),
            generation_id: 1,
            writer: Some(&writer),
        },
    );
    let stored = buffer.lock().unwrap().clone();
    let emitted = sink.emitted.lock().unwrap().clone();
    let replied = input.lock().unwrap().clone();
    let ends = sink.ends.lock().unwrap().clone();
    Driven { stored, emitted, replied, counted: output_bytes.load(Ordering::Relaxed), ends }
}

#[test]
fn headless_cursor_query_is_replied_on_the_child_input() {
    let child = b"\x1b[6nready";
    let (stored, emitted, replied) = drive_child_output(&[child], false);
    assert_eq!(stored, child, "the buffer stays byte-for-byte what the child wrote");
    assert_eq!(emitted, child, "the viewer stream is the child's bytes, with no reply mixed in");
    assert_eq!(replied, b"\x1b[1;1R");
}

#[test]
fn attached_viewer_gets_no_runtime_reply() {
    let child = b"\x1b[6n\x1b[c";
    let (stored, emitted, replied) = drive_child_output(&[child], true);
    assert_eq!(stored, child);
    assert_eq!(emitted, child);
    assert!(
        replied.is_empty(),
        "an attached viewer answers; the runtime must not, got {replied:?}"
    );
}

#[test]
fn opening_cursor_query_is_answered_at_once_and_dropped_with_or_without_a_viewer() {
    for attached in [true, false] {
        let driven = drive_child(&[b"\x1b[6nready"], attached, Start::FreshScreen);
        assert_eq!(driven.replied, b"\x1b[1;1R", "attached={attached}: one home report");
        assert_eq!(driven.stored, b"ready", "attached={attached}: a reload must not replay the query");
        assert_eq!(driven.emitted, b"ready", "attached={attached}: a live viewer must not answer it again");
    }
}

#[test]
fn opening_query_is_answered_with_the_position_the_viewer_gave() {
    // A viewer with a line of text already on screen: the console must be told
    // row 2, or the program's first output is drawn over that line.
    let driven = drive_child(&[b"\x1b[6nready"], true, Start::CursorAt(2, 1));
    assert_eq!(driven.replied, b"\x1b[2;1R");
    assert_eq!(driven.stored, b"ready");
    let driven = drive_child(&[b"\x1b[6nready"], true, Start::CursorAt(24, 80));
    assert_eq!(driven.replied, b"\x1b[24;80R");
}

#[test]
fn a_reported_cursor_outside_the_grid_is_not_used() {
    use crate::pty::queries::viewer_cursor;
    assert_eq!(viewer_cursor(Some(2), Some(1), 24, 80), Some((2, 1)));
    assert_eq!(viewer_cursor(Some(24), Some(80), 24, 80), Some((24, 80)));
    for (row, col) in [(None, None), (Some(1), None), (None, Some(1)), (Some(0), Some(1)), (Some(1), Some(0)), (Some(25), Some(1)), (Some(1), Some(81))] {
        assert_eq!(viewer_cursor(row, col, 24, 80), None, "{row:?} {col:?}");
    }
}

#[test]
fn dropped_opening_query_is_not_counted_as_output() {
    // The byte count is what viewers acknowledge against: the four dropped
    // bytes were never sent, so no cursor may include them.
    let driven = drive_child(&[b"\x1b[6nready", b"more"], true, Start::FreshScreen);
    assert_eq!(driven.counted, 9);
    assert_eq!(driven.ends, vec![5, 9]);
    assert_eq!(driven.stored, b"readymore");
}

#[test]
fn opening_query_alone_in_its_read_emits_no_frame() {
    // ConPTY writes the query by itself, then waits for the report.
    let driven = drive_child(&[b"\x1b[6n", b"\x1b[?9001h\x1b[?1004h", b"prompt>"], true, Start::FreshScreen);
    assert_eq!(driven.replied, b"\x1b[1;1R");
    assert_eq!(driven.emitted, b"\x1b[?9001h\x1b[?1004hprompt>");
    assert_eq!(driven.ends, vec![16, 23], "no empty frame for the dropped read");
    assert_eq!(driven.counted, 23);
}

#[test]
fn queries_after_the_opening_one_still_go_to_the_attached_viewer_unanswered_here() {
    // Later cursor requests, device attributes, keyboard protocol and version
    // queries are the viewer's to answer, and must reach it byte for byte.
    let later: &[u8] = b"text\x1b[6n\x1b[c\x1b[>c\x1b[?u\x1b[>q\x1b]11;?\x07\x1b[?2026$p";
    let driven = drive_child(&[b"\x1b[6n", later, b"\x1b[6n"], true, Start::FreshScreen);
    assert_eq!(driven.replied, b"\x1b[1;1R", "only the opening query is answered by the runtime");
    let mut expected = later.to_vec();
    expected.extend_from_slice(b"\x1b[6n");
    assert_eq!(driven.emitted, expected);
    assert_eq!(driven.stored, expected);
}

#[test]
fn device_attributes_in_the_opening_read_stay_for_the_attached_viewer() {
    let driven = drive_child(&[b"\x1b[6n\x1b[c"], true, Start::FreshScreen);
    assert_eq!(driven.stored, b"\x1b[c");
    assert_eq!(driven.emitted, b"\x1b[c");
    assert_eq!(driven.replied, b"\x1b[1;1R", "the viewer answers device attributes; the runtime must not");
}

#[test]
fn headless_session_answers_the_opening_query_once_and_later_ones_as_before() {
    let driven = drive_child(&[b"\x1b[6n\x1b[c", b"x\x1b[6n"], false, Start::FreshScreen);
    assert_eq!(driven.replied, b"\x1b[1;1R\x1b[?1;2c\x1b[1;1R");
    assert_eq!(driven.stored, b"\x1b[cx\x1b[6n");
}

#[test]
fn a_cursor_query_that_is_not_the_first_bytes_is_left_alone() {
    for chunks in [&[b"x\x1b[6n".as_slice()][..], &[b"banner".as_slice(), b"\x1b[6n".as_slice()][..]] {
        let driven = drive_child(chunks, true, Start::FreshScreen);
        assert_eq!(driven.stored, chunks.concat());
        assert_eq!(driven.emitted, chunks.concat());
        assert!(driven.replied.is_empty(), "got {:?}", driven.replied);
    }
}

#[test]
fn unanswerable_opening_query_stays_in_the_stream_for_the_viewer() {
    // No fast path: the bytes must reach the viewer, which answers as before.
    let driven = drive_child(&[b"\x1b[6nready", b"more"], true, Start::FreshScreenBrokenInput);
    assert_eq!(driven.stored, b"\x1b[6nreadymore");
    assert_eq!(driven.emitted, b"\x1b[6nreadymore");
    assert_eq!(driven.counted, 13);
    assert!(driven.replied.is_empty());
}

#[test]
fn opening_query_split_across_reads_takes_the_older_path() {
    let driven = drive_child(&[b"\x1b[6", b"nready"], true, Start::FreshScreen);
    assert_eq!(driven.stored, b"\x1b[6nready", "the viewer answers a split query, as before");
    assert!(driven.replied.is_empty());
}

#[test]
fn output_that_ends_with_the_opening_query_ends_the_stream_cleanly() {
    let driven = drive_child(&[b"\x1b[6n"], true, Start::FreshScreen);
    assert_eq!(driven.replied, b"\x1b[1;1R");
    assert!(driven.stored.is_empty());
    assert!(driven.ends.is_empty());
}

#[test]
fn large_first_read_keeps_every_byte_after_the_query() {
    let mut first = b"\x1b[6n".to_vec();
    first.extend(std::iter::repeat_n(b'x', 3 * READ_CHUNK_BYTES));
    let driven = drive_child(&[&first], true, Start::FreshScreen);
    assert_eq!(driven.counted as usize, 3 * READ_CHUNK_BYTES);
    assert!(driven.stored.iter().all(|byte| *byte == b'x'));
    assert_eq!(driven.emitted.len(), 3 * READ_CHUNK_BYTES);
}

/// A program in a real pseudoconsole starts with a viewer attached that never
/// answers anything. Before the runtime answered the opening query itself this
/// produced no output at all.
#[cfg(windows)]
#[test]
fn real_console_program_starts_while_the_attached_viewer_stays_silent() {
    let pair = native_pty_system()
        .openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 })
        .expect("openpty");
    let mut reader = pair.master.try_clone_reader().expect("reader");
    let writer: Mutex<Box<dyn std::io::Write + Send>> = Mutex::new(pair.master.take_writer().expect("writer"));
    let mut cmd = CommandBuilder::new("cmd.exe");
    cmd.args(["/d", "/c", "echo MERIDIAN_STARTED"]);
    let mut child = pair.slave.spawn_command(cmd).expect("spawn");
    drop(pair.slave);

    let buffer = Arc::new(Mutex::new(Vec::new()));
    let buffer_r = Arc::clone(&buffer);
    let gate = Arc::new(Mutex::new(StreamGate { sealed: false, truncated: false }));
    let gate_r = Arc::clone(&gate);
    // The reader thread is left blocked in its last read: ConPTY does not end
    // the stream when the child exits. Sealing the gate stops it publishing.
    std::thread::spawn(move || {
        let sink = QuerySink { attached: true, emitted: Mutex::new(Vec::new()), ends: Mutex::new(Vec::new()) };
        let (_ack_tx, ack_rx) = sync_channel(1);
        let mut output = crate::pty::queries::OpeningCursorQuery::new(&mut *reader, &writer, Some((1, 1)));
        read_pty_output(
            &mut output,
            &ReaderContext {
                id: "real",
                buffer: &buffer_r,
                output_bytes: &Arc::new(AtomicU64::new(0)),
                highest_acked: &Arc::new(AtomicU64::new(u64::MAX)),
                last_output_ms: &Arc::new(AtomicU64::new(0)),
                sink: &sink,
                ack_rx: &ack_rx,
                ack_wait_max: Duration::from_millis(5),
                gate: &gate_r,
                drain_requested: &AtomicBool::new(false),
                generation_id: 1,
                writer: Some(&writer),
            },
        );
    });

    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let has = |needle: &[u8]| buffer.lock().unwrap().windows(needle.len()).any(|w| w == needle);
    while !has(b"MERIDIAN_STARTED") && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    gate.lock().unwrap().sealed = true;
    let _ = child.kill();
    let stored = buffer.lock().unwrap().clone();
    assert!(has(b"MERIDIAN_STARTED"), "the program never ran: {:?}", String::from_utf8_lossy(&stored));
    assert!(!has(b"\x1b[6n"), "the opening query must not reach the stream: {:?}", String::from_utf8_lossy(&stored));
}

#[test]
fn split_cursor_query_is_answered_once() {
    let (stored, emitted, replied) = drive_child_output(&[b"\x1b[6", b"n"], false);
    assert_eq!(stored, b"\x1b[6n");
    assert_eq!(emitted, b"\x1b[6n");
    assert_eq!(replied, b"\x1b[1;1R");
}

#[test]
fn attached_viewer_split_query_gets_no_runtime_reply() {
    let child_parts: &[&[u8]] = &[b"\x1b[6", b"n\x1b[c"];
    let (stored, emitted, replied) = drive_child_output(child_parts, true);
    assert_eq!(stored, b"\x1b[6n\x1b[c");
    assert_eq!(emitted, b"\x1b[6n\x1b[c");
    assert!(
        replied.is_empty(),
        "a viewer attached for both halves answers; the runtime must not, got {replied:?}"
    );
}

#[test]
fn split_between_two_queries_is_answered_once_each() {
    let (stored, emitted, replied) = drive_child_output(&[b"\x1b[6", b"n\x1b[c"], false);
    assert_eq!(stored, b"\x1b[6n\x1b[c");
    assert_eq!(emitted, b"\x1b[6n\x1b[c");
    assert_eq!(replied, b"\x1b[1;1R\x1b[?1;2c");
}

#[test]
fn headless_primary_device_attributes_match_the_cockpit_terminal() {
    let (stored, _, replied) = drive_child_output(&[b"before\x1b[c"], false);
    assert_eq!(stored, b"before\x1b[c");
    assert_eq!(replied, b"\x1b[?1;2c");

    let (stored_zero, _, replied_zero) = drive_child_output(&[b"\x1b[0c"], false);
    assert_eq!(stored_zero, b"\x1b[0c");
    assert_eq!(replied_zero, b"\x1b[?1;2c");
}

#[test]
fn unrelated_terminal_queries_are_not_answered() {
    let child = b"\x1b[5n\x1b[>c\x1b[?6n";
    let (stored, _, replied) = drive_child_output(&[child], false);
    assert_eq!(stored, child);
    assert!(replied.is_empty(), "got {replied:?}");
}

/// Runs a reader over `chunks` with a viewer attached whose ack cursor is `highest`.
fn read_with_viewer(chunks: Vec<Vec<u8>>, highest: &Arc<AtomicU64>, ack_rx: &std::sync::mpsc::Receiver<()>, ack_wait_max: Duration) -> usize {
    let mut reader = ChunkReader { chunks: chunks.into() };
    let sink = AlwaysAckSink::default();
    read_pty_output(
        &mut reader,
        &ReaderContext {
            id: "window",
            buffer: &Arc::new(Mutex::new(Vec::new())),
            output_bytes: &Arc::new(AtomicU64::new(0)),
            highest_acked: highest,
            last_output_ms: &Arc::new(AtomicU64::new(0)),
            sink: &sink,
            ack_rx,
            ack_wait_max,
            gate: &Mutex::new(StreamGate { sealed: false, truncated: false }),
            drain_requested: &AtomicBool::new(false),
            generation_id: 1,
            writer: None,
        },
    );
    sink.chunks_emitted.load(Ordering::Relaxed)
}

/// One window of output in two reads, then 8 KiB more.
fn a_window_and_a_bit() -> Vec<Vec<u8>> {
    let half = (ACK_WINDOW_BYTES / 2) as usize;
    vec![vec![b'x'; half], vec![b'x'; half], vec![b'x'; 2 * MIN_READ_BYTES]]
}

#[test]
fn reader_does_not_wait_for_acks_inside_the_window() {
    // Exactly one window: no read may wait on a viewer that has acked nothing.
    let (_tx, rx) = sync_channel(1);
    let mut chunks = a_window_and_a_bit();
    chunks.pop();
    let start = std::time::Instant::now();
    let emitted = read_with_viewer(chunks, &Arc::new(AtomicU64::new(0)), &rx, Duration::from_secs(5));
    assert_eq!(emitted, 2);
    assert!(start.elapsed() < Duration::from_secs(2), "a read inside the window waited for an ack");
}

#[test]
fn reader_waits_and_reads_less_once_the_viewer_is_a_window_behind() {
    // Past the window the reader takes the smallest read and waits out the ack timeout after each.
    let (_tx, rx) = sync_channel(1);
    let start = std::time::Instant::now();
    let emitted = read_with_viewer(a_window_and_a_bit(), &Arc::new(AtomicU64::new(0)), &rx, Duration::from_millis(100));
    assert_eq!(emitted, 4, "the last 8 KiB is taken as two smallest reads; a viewer that never acks slows the reader, it does not stop it");
    assert!(start.elapsed() >= Duration::from_millis(180), "the reader ran past the window without waiting");
}

#[test]
fn an_ack_short_of_the_newest_byte_reopens_the_window() {
    // The reader stops one smallest read past the window. An ack for two of them, far short of
    // what was emitted, must let it go on long before the timeout.
    let (tx, rx) = sync_channel(1);
    let highest = Arc::new(AtomicU64::new(0));
    let acker = {
        let highest = Arc::clone(&highest);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            highest.store(2 * MIN_READ_BYTES as u64, Ordering::Release);
            let _ = tx.try_send(());
            tx
        })
    };
    let start = std::time::Instant::now();
    let emitted = read_with_viewer(a_window_and_a_bit(), &highest, &rx, Duration::from_secs(10));
    let _tx = acker.join().unwrap();
    assert_eq!(emitted, 4);
    assert!(start.elapsed() < Duration::from_secs(5), "a partial ack did not release the reader");
}

#[test]
fn ack_window_bounds_bytes_and_chunks() {
    let mut window = AckWindow::default();
    // Inside the byte window nothing has to be acked yet.
    assert_eq!(window.push(ACK_WINDOW_BYTES, 0), 0);
    // One byte past it, the viewer must have acked that byte.
    assert_eq!(window.push(ACK_WINDOW_BYTES + 1, 0), 1);

    // Tiny chunks: the chunk bound ends the window long before the byte bound.
    let mut window = AckWindow::default();
    for end in 1..=ACK_WINDOW_FRAMES as u64 {
        assert_eq!(window.push(end, 0), 0, "chunk {end} is inside both bounds");
    }
    assert_eq!(window.push(ACK_WINDOW_FRAMES as u64 + 1, 0), 1, "the oldest chunk must be acked first");
    // Acks free chunks again.
    assert_eq!(window.push(ACK_WINDOW_FRAMES as u64 + 2, 500), 0);
}

#[test]
fn ack_window_stays_bounded_when_nothing_is_acked() {
    let mut window = AckWindow::default();
    for end in 1..=10_000u64 {
        window.push(end, 0);
    }
    assert!(window.unacked.len() <= ACK_WINDOW_FRAMES);
}
