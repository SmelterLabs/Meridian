//! Startup queries the runtime answers itself.
//!
//! portable-pty opens ConPTY with `PSEUDOCONSOLE_INHERIT_CURSOR`. The console
//! host then writes a cursor-position request as the first bytes of every
//! session and blocks in its input thread until a report arrives, so the child
//! produces nothing until something answers, and there is no timeout.
//!
//! When the viewer that starts a session says its screen is empty, that
//! opening request is answered here and removed from the output
//! (`OpeningCursorQuery`), so the program's start does not wait on the viewer.
//! Every other query stays in the output unchanged for the viewer's terminal
//! to answer. While no viewer is attached the reader answers cursor requests
//! and primary device attributes on the PTY input, and the bytes the child
//! wrote stay in the output stream unchanged.

use std::io::{Read, Write};
use std::sync::Mutex;

/// Cursor-position report used when this runtime is not tracking a cursor.
/// Row 1, column 1.
const CURSOR_HOME_REPLY: &[u8] = b"\x1b[1;1R";

/// Primary device-attributes reply from the cockpit terminal.
///
/// `mountTerminalTile` constructs xterm.js without overriding `termName`, so
/// the default `xterm` applies. xterm.js answers `CSI c` (and `CSI 0 c`) with
/// `ESC [ ? 1 ; 2 c`. The same bytes are the device-attributes example in
/// `apps/ui/src/mc/heldTerminalReplies.test.ts`.
const PRIMARY_DA_REPLY: &[u8] = b"\x1b[?1;2c";

const DSR_CURSOR: &[u8] = b"\x1b[6n";
const PRIMARY_DA: &[u8] = b"\x1b[c";
/// Explicit parameter 0. xterm treats it as the same request as `CSI c`.
const PRIMARY_DA_ZERO: &[u8] = b"\x1b[0c";

pub(super) type ReplyWriter = Mutex<Box<dyn Write + Send>>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum StartupQuery {
    CursorPosition,
    PrimaryDeviceAttributes,
}

impl StartupQuery {
    fn reply(self) -> &'static [u8] {
        match self {
            // No cursor is tracked on the session, so the report is home.
            StartupQuery::CursorPosition => CURSOR_HOME_REPLY,
            StartupQuery::PrimaryDeviceAttributes => PRIMARY_DA_REPLY,
        }
    }
}

#[derive(Default)]
pub(super) struct StartupQueryParser {
    /// Unfinished prefix of a query we answer. At most three bytes.
    pending: Vec<u8>,
}

impl StartupQueryParser {
    /// Recognise queries in `chunk`, including one that began in an earlier chunk.
    /// A query is reported once, when its last byte arrives.
    pub(super) fn push(&mut self, chunk: &[u8]) -> Vec<StartupQuery> {
        let mut data = std::mem::take(&mut self.pending);
        data.extend_from_slice(chunk);
        let mut found = Vec::new();
        let mut index = 0;
        while index < data.len() {
            if data[index] != 0x1b {
                index += 1;
                continue;
            }
            let rest = &data[index..];
            if let Some((query, len)) = match_query(rest) {
                found.push(query);
                index += len;
                continue;
            }
            if is_proper_prefix(rest) {
                self.pending = rest.to_vec();
                return found;
            }
            index += 1;
        }
        found
    }
}

fn match_query(bytes: &[u8]) -> Option<(StartupQuery, usize)> {
    if bytes.starts_with(DSR_CURSOR) {
        return Some((StartupQuery::CursorPosition, DSR_CURSOR.len()));
    }
    if bytes.starts_with(PRIMARY_DA_ZERO) {
        return Some((StartupQuery::PrimaryDeviceAttributes, PRIMARY_DA_ZERO.len()));
    }
    if bytes.starts_with(PRIMARY_DA) {
        return Some((StartupQuery::PrimaryDeviceAttributes, PRIMARY_DA.len()));
    }
    None
}

fn is_proper_prefix(bytes: &[u8]) -> bool {
    let prefix_of =
        |full: &[u8]| !bytes.is_empty() && bytes.len() < full.len() && full.starts_with(bytes);
    prefix_of(DSR_CURSOR) || prefix_of(PRIMARY_DA) || prefix_of(PRIMARY_DA_ZERO)
}

/// A session's output with the console's opening cursor query answered and
/// taken out, for a session whose viewer said its screen is empty.
///
/// The report is row 1, column 1, which is what that viewer's terminal would
/// report: its screen is empty, and nothing has been written on this session
/// yet. Answering here takes the viewer out of the start. Its answer had to
/// cross the link and the page twice, and one lost answer left the program
/// waiting for ever.
///
/// The query is dropped because it has been answered. Left in the stream or
/// the replay ring, a live or reloaded viewer would answer it a second time
/// into a program that is already running. Dropped here, before the reader
/// stores or counts anything, it is never part of the byte count viewers
/// acknowledge against.
///
/// The older path stays in charge (the viewer's terminal answers, or the
/// reader does while no viewer is attached) when there is no `writer`, when
/// the first read does not open with the whole query, and when the reply
/// cannot be written. Every later read passes through untouched.
pub(super) struct OpeningCursorQuery<'a, R: Read + ?Sized> {
    output: &'a mut R,
    /// `Some` until the first read has been looked at.
    writer: Option<&'a ReplyWriter>,
}

impl<'a, R: Read + ?Sized> OpeningCursorQuery<'a, R> {
    /// `writer`: the child's input, or `None` to pass every byte through.
    pub(super) fn new(output: &'a mut R, writer: Option<&'a ReplyWriter>) -> Self {
        Self { output, writer }
    }
}

impl<R: Read + ?Sized> Read for OpeningCursorQuery<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.output.read(buf)?;
        let Some(writer) = self.writer.take() else {
            return Ok(n);
        };
        if !buf[..n].starts_with(DSR_CURSOR)
            || !write_startup_replies(writer, &[StartupQuery::CursorPosition])
        {
            return Ok(n);
        }
        let rest = n - DSR_CURSOR.len();
        if rest == 0 {
            // The console writes the query alone and waits: hand the caller
            // the output that follows, not an empty read (which means EOF).
            return self.output.read(buf);
        }
        buf.copy_within(DSR_CURSOR.len()..n, 0);
        Ok(rest)
    }
}

/// `true` when every reply was written to the child's input.
pub(super) fn write_startup_replies(writer: &ReplyWriter, queries: &[StartupQuery]) -> bool {
    if queries.is_empty() {
        return true;
    }
    let mut bytes = Vec::with_capacity(queries.len() * PRIMARY_DA_REPLY.len());
    for query in queries {
        bytes.extend_from_slice(query.reply());
    }
    let mut guard = writer
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match guard.write_all(&bytes).and_then(|_| guard.flush()) {
        Ok(()) => true,
        Err(error) => {
            eprintln!("[pty] startup query reply failed: {error}");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_split_of_a_startup_query_is_answered_once() {
        let cases = [
            (DSR_CURSOR, StartupQuery::CursorPosition),
            (PRIMARY_DA, StartupQuery::PrimaryDeviceAttributes),
            (PRIMARY_DA_ZERO, StartupQuery::PrimaryDeviceAttributes),
        ];
        for (sequence, kind) in cases {
            for cut in 1..sequence.len() {
                let mut parser = StartupQueryParser::default();
                assert!(
                    parser.push(&sequence[..cut]).is_empty(),
                    "prefix of {sequence:?} at {cut} must wait"
                );
                assert_eq!(
                    parser.push(&sequence[cut..]),
                    vec![kind],
                    "completing {sequence:?} at {cut}"
                );
                assert!(
                    parser.push(b"tail").is_empty(),
                    "a finished query must not be answered again"
                );
            }
        }
    }

    #[test]
    fn other_reports_and_a_broken_sgr_are_not_answered() {
        for sequence in [
            b"\x1b[5n".as_slice(),
            b"\x1b[>c".as_slice(),
            b"\x1b[?6n".as_slice(),
            b"\x1b[0m".as_slice(),
            b"\x1b]11;rgb:0000/0000/0000\x07".as_slice(),
        ] {
            let mut parser = StartupQueryParser::default();
            assert!(parser.push(sequence).is_empty(), "{sequence:?}");
        }

        let mut parser = StartupQueryParser::default();
        assert!(parser.push(b"\x1b[0").is_empty());
        assert_eq!(
            parser.push(b"m\x1b[c"),
            vec![StartupQuery::PrimaryDeviceAttributes]
        );
    }

    #[test]
    fn two_queries_in_one_chunk_keep_their_order() {
        let mut parser = StartupQueryParser::default();
        assert_eq!(
            parser.push(b"\x1b[6n\x1b[c"),
            vec![
                StartupQuery::CursorPosition,
                StartupQuery::PrimaryDeviceAttributes
            ]
        );
    }

    #[test]
    fn a_query_split_into_three_reads_is_answered_once() {
        let mut parser = StartupQueryParser::default();
        assert!(parser.push(b"\x1b").is_empty());
        assert!(parser.push(b"[6").is_empty());
        assert_eq!(parser.push(b"n"), vec![StartupQuery::CursorPosition]);
        assert!(parser.push(b"n").is_empty());
    }

    #[test]
    fn completing_chunk_can_carry_the_next_query() {
        let mut parser = StartupQueryParser::default();
        assert!(parser.push(b"\x1b[6").is_empty());
        assert_eq!(
            parser.push(b"n\x1b[c"),
            vec![
                StartupQuery::CursorPosition,
                StartupQuery::PrimaryDeviceAttributes
            ]
        );
    }

    #[test]
    fn a_parameterised_da_is_not_the_primary_request() {
        let mut parser = StartupQueryParser::default();
        assert!(parser.push(b"\x1b[0").is_empty());
        assert!(parser.push(b";1c").is_empty(), "CSI 0 ; 1 c is not primary DA");
    }
}
