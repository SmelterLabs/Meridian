//! Startup queries answered while no viewer is attached to the session.
//!
//! portable-pty opens ConPTY with `PSEUDOCONSOLE_INHERIT_CURSOR`. The console
//! host then writes a cursor-position request and blocks in its input thread
//! until a report arrives, so the child produces nothing until something
//! answers. A headless terminal has no browser viewer yet, so the reader answers
//! that request and primary device attributes on the PTY input. The bytes the
//! child wrote stay in the output stream unchanged.

use std::io::Write;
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

pub(super) fn write_startup_replies(writer: &ReplyWriter, queries: &[StartupQuery]) {
    if queries.is_empty() {
        return;
    }
    let mut bytes = Vec::with_capacity(queries.len() * PRIMARY_DA_REPLY.len());
    for query in queries {
        bytes.extend_from_slice(query.reply());
    }
    let mut guard = writer
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Err(error) = guard.write_all(&bytes).and_then(|_| guard.flush()) {
        eprintln!("[pty] startup query reply failed: {error}");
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
