//! Route handlers under /tiles, and the vt100 screen render they read through.

#[allow(unused_imports)]
use super::*;

#[derive(Deserialize)]
pub(super) struct SendRequest {
    id: Option<String>,
    text: Option<String>,
    enter: Option<bool>,
    #[serde(default)]
    viewer: Option<String>,
    /// Writer protocol stamp; ordinary viewers must provide the supported version.
    /// Only the reserved PM automation viewer may omit it.
    #[serde(default)]
    viewer_version: Option<u32>,
}

#[derive(Deserialize)]
pub(super) struct SpawnRequest {
    id: Option<String>,
    harness: Option<String>,
    folder: Option<String>,
    model: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct CloseRequest {
    id: Option<String>,
}

/// Feed retained pty bytes through a vt100 emulator; return plain text with real
/// spaces (scrollback then screen). Per-line trailing whitespace trimmed.
pub(crate) fn render_vt100_screen(bytes: &[u8], rows: u16, cols: u16) -> String {
    let rows = rows.max(1);
    let cols = cols.max(1);
    let mut parser = vt100::Parser::new(rows, cols, 10_000);
    parser.process(bytes);

    // Walk scrollback top→bottom (one new row per offset step), then the live screen.
    // vt100 0.15.2 can retain more history than its visible grid can safely subtract.
    parser.set_scrollback(rows as usize);
    let max_sb = parser.screen().scrollback();
    let mut lines: Vec<String> = Vec::new();
    for offset in (1..=max_sb).rev() {
        parser.set_scrollback(offset);
        if let Some(row) = parser.screen().rows(0, cols).next() {
            lines.push(row.trim_end().to_string());
        }
    }
    parser.set_scrollback(0);
    for row in parser.screen().rows(0, cols) {
        lines.push(row.trim_end().to_string());
    }
    while lines.last().map(|l| l.is_empty()).unwrap_or(false) {
        lines.pop();
    }
    lines.join("\n")
}

/// Strip ANSI escape sequences (CSI / OSC / charset / other two-char ESC forms) and control
/// chars from a raw pty transcript, keeping printable text + newlines. Collapses blank-line
/// runs so TUI repaint padding doesn't bloat the capture. Pure.
pub(super) fn strip_ansi_chrome(raw: &str) -> String {
    let mut text = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            match chars.peek() {
                Some('[') => {
                    // CSI: params/intermediates until a final byte in @..~
                    chars.next();
                    let mut final_byte = '\0';
                    while let Some(&n) = chars.peek() {
                        chars.next();
                        if ('\u{40}'..='\u{7e}').contains(&n) {
                            final_byte = n;
                            break;
                        }
                    }
                    // Cursor repositioning (CUP `H` / VPA `d`) is how TUIs move between
                    // "lines" — without a break the repainted rows concatenate into soup.
                    if matches!(final_byte, 'H' | 'd') && !text.ends_with('\n') && !text.is_empty()
                    {
                        text.push('\n');
                    }
                }
                Some(']') => {
                    // OSC (window title etc.): until BEL or ESC \
                    chars.next();
                    while let Some(&n) = chars.peek() {
                        chars.next();
                        if n == '\u{7}' {
                            break;
                        }
                        if n == '\u{1b}' {
                            if chars.peek() == Some(&'\\') {
                                chars.next();
                            }
                            break;
                        }
                    }
                }
                Some('(') | Some(')') => {
                    // charset designation: ESC ( X — three chars total
                    chars.next();
                    chars.next();
                }
                Some(_) => {
                    // any other two-char escape (ESC =, ESC >, ...)
                    chars.next();
                }
                None => {}
            }
        } else if c != '\n' && (c == '\r' || c.is_control()) {
            // drop carriage returns + stray control chars
        } else {
            text.push(c);
        }
    }
    // collapse blank-line runs, trim line tails, drop consecutive duplicate repaint lines
    // (a TUI repaints the same row many times; a real answer rarely repeats a line back-to-back)
    let mut out = String::with_capacity(text.len());
    let mut blanks = 0;
    let mut prev_line = String::new();
    for line in text.lines() {
        let t = line.trim_end();
        if t.is_empty() {
            blanks += 1;
            if blanks > 1 {
                continue;
            }
        } else {
            blanks = 0;
            if t.len() > 3 && t == prev_line {
                continue;
            }
            prev_line = t.to_string();
        }
        out.push_str(t);
        out.push('\n');
    }
    out
}

pub(super) fn render_vt100_screen_guarded_with<F>(bytes: &[u8], rows: u16, cols: u16, renderer: F) -> String
where
    F: FnOnce(&[u8], u16, u16) -> String,
{
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| renderer(bytes, rows, cols))) {
        Ok(rendered) => rendered,
        Err(_) => strip_ansi_chrome(String::from_utf8_lossy(bytes).as_ref()),
    }
}

pub(super) fn render_vt100_screen_guarded(bytes: &[u8], rows: u16, cols: u16) -> String {
    render_vt100_screen_guarded_with(bytes, rows, cols, render_vt100_screen)
}

pub(super) fn send(path: &str, body: &str, sup: &PtySupervisor, mut pause_before_enter: impl FnMut(u64)) -> (u16, String, Effect) {
    let req = match serde_json::from_str::<SendRequest>(body) {
        Ok(req) => req,
        Err(_) => {
            return (
                400,
                json_response(json!({ "error": "bad json" })),
                Effect::None,
            )
        }
    };
    let id = match req.id.filter(|id| !id.is_empty()) {
        Some(id) => id,
        None => {
            return (
                400,
                json_response(json!({ "error": "missing id" })),
                Effect::None,
            )
        }
    };
    let text = match req.text {
        Some(text) => text,
        None => {
            return (
                400,
                json_response(json!({ "error": "missing text" })),
                Effect::None,
            )
        }
    };
    let enter = req.enter.unwrap_or(true);
    let viewer = request_viewer(&req.viewer);
    if let Err(reject) = check_writer_version(req.viewer_version, viewer) {
        return owner_reject_response(reject, 404, "no such tile");
    }
    let lease = match sup.authorize_write(&id, viewer) {
        Ok(lease) => lease,
        Err(reject) => return owner_reject_response(reject, 404, "no such tile"),
    };
    let now = crate::pty::now_ms();
    let last = sup.last_output_ms(&id).unwrap_or(0);
    let busy = is_busy_by_recency(now, last);
    // Busy + enter: queue into Claude natively (text + one \r, no ESC).
    // Idle (or enter=false): existing two-write discipline.
    let result = if busy && enter {
        send_while_busy(sup, &id, &text, &lease, &mut pause_before_enter)
    } else {
        send_two_write_as(
            sup,
            &id,
            &text,
            enter,
            &lease,
            &mut pause_before_enter,
        )
    };
    match result {
        Ok(()) => {
            // Re-send on both paths — progress-gated (see /pty/send_submit).
            if should_schedule_double_submit(path, enter) {
                let len_at_send = sup.output_count(&id).unwrap_or(0);
                schedule_kickoff_resend(sup, &id, len_at_send, lease);
            }
            (200, json_response(json!({ "ok": true })), Effect::None)
        }
        Err(_) => (
            404,
            json_response(json!({ "error": "no such tile" })),
            Effect::None,
        ),
    }
}

pub(super) fn read(query: &str, sup: &PtySupervisor) -> (u16, String, Effect) {
    let id = match query_value(query, "id").filter(|id| !id.is_empty()) {
        Some(id) => id,
        None => {
            return (
                400,
                json_response(json!({ "error": "missing id" })),
                Effect::None,
            )
        }
    };
    let tail = query_value(query, "tail")
        .and_then(|tail| tail.parse::<usize>().ok())
        .unwrap_or(8192);
    let render_screen = query_value(query, "render") == Some("screen");
    if render_screen {
        // Full retained buffer through vt100 — cursor moves become real spaces.
        // size() returns (cols, rows); fall back to 80x24 if unavailable.
        match sup.read_tail(id, usize::MAX / 4) {
            Some(raw) => {
                let (cols, rows) = sup.size(id).unwrap_or((80, 24));
                let rendered = render_vt100_screen_guarded(raw.as_bytes(), rows, cols);
                (
                    200,
                    json_response(json!({ "id": id, "output": rendered })),
                    Effect::None,
                )
            }
            None => (
                404,
                json_response(json!({ "error": "no such tile" })),
                Effect::None,
            ),
        }
    } else {
        match sup.read_tail(id, tail) {
            Some(output) => (
                200,
                json_response(json!({ "id": id, "output": output })),
                Effect::None,
            ),
            None => (
                404,
                json_response(json!({ "error": "no such tile" })),
                Effect::None,
            ),
        }
    }
}

pub(super) fn spawn(body: &str, sup: &PtySupervisor) -> (u16, String, Effect) {
    let req = match serde_json::from_str::<SpawnRequest>(body) {
        Ok(req) => req,
        Err(_) => {
            return (
                400,
                json_response(json!({ "error": "bad json" })),
                Effect::None,
            )
        }
    };
    let id = match req.id.filter(|s| !s.is_empty()) {
        Some(v) => v,
        None => {
            return (
                400,
                json_response(json!({ "error": "missing id" })),
                Effect::None,
            )
        }
    };
    let harness = match req.harness.filter(|s| !s.is_empty()) {
        Some(v) => v,
        None => {
            return (
                400,
                json_response(json!({ "error": "missing harness" })),
                Effect::None,
            )
        }
    };
    let folder = match req.folder.filter(|s| !s.is_empty()) {
        Some(v) => v,
        None => {
            return (
                400,
                json_response(json!({ "error": "missing folder" })),
                Effect::None,
            )
        }
    };
    let model = req.model.unwrap_or_default();
    if sup.tile_infos().iter().any(|t| t.id == id) {
        return (
            409,
            json_response(json!({ "error": "id exists" })),
            Effect::None,
        );
    }
    let payload = json!({ "id": id, "harness": harness, "folder": folder, "model": model });
    (
        200,
        json_response(json!({ "ok": true, "id": id })),
        Effect::Emit {
            event: "fleet:spawn".to_string(),
            payload,
        },
    )
}

pub(super) fn close(body: &str) -> (u16, String, Effect) {
    let req = match serde_json::from_str::<CloseRequest>(body) {
        Ok(req) => req,
        Err(_) => {
            return (
                400,
                json_response(json!({ "error": "bad json" })),
                Effect::None,
            )
        }
    };
    let id = match req.id.filter(|s| !s.is_empty()) {
        Some(v) => v,
        None => {
            return (
                400,
                json_response(json!({ "error": "missing id" })),
                Effect::None,
            )
        }
    };
    (
        200,
        json_response(json!({ "ok": true })),
        Effect::Emit {
            event: "fleet:close".to_string(),
            payload: json!({ "id": id }),
        },
    )
}
