use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::time::UNIX_EPOCH;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct RecentSession {
    pub id: String,
    pub mtime_ms: u64,
    pub preview: String,
}

fn collapse_whitespace(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_chars(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

/// Bytes read from the head of a transcript for its preview. The first user
/// message sits in the first few lines; a line still open at this boundary is
/// treated as unreadable rather than read to its end.
const PREVIEW_PREFIX_BYTES: u64 = 256 * 1024;
/// Directory entries examined per request. A projects folder holding more
/// transcripts than this lists a best-effort subset instead of stalling.
const MAX_SCANNED_ENTRIES: usize = 5_000;
/// Largest `limit` honoured; every listed row costs one bounded prefix read.
const MAX_LIMIT: usize = 50;

fn preview_from_file(path: &Path) -> String {
    let mut raw = Vec::new();
    match fs::File::open(path) {
        Ok(file) => {
            if file.take(PREVIEW_PREFIX_BYTES).read_to_end(&mut raw).is_err() {
                return String::new();
            }
        }
        Err(_) => return String::new(),
    }
    let raw = String::from_utf8_lossy(&raw);

    for line in raw.lines().take(80) {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if value.get("type").and_then(Value::as_str) != Some("user") {
            continue;
        }
        let Some(Value::String(content)) = value.get("message").and_then(|m| m.get("content"))
        else {
            continue;
        };
        return truncate_chars(&collapse_whitespace(content), 80);
    }

    String::new()
}

pub fn recent_sessions_at(dir: &Path, limit: usize) -> Result<Vec<RecentSession>, String> {
    recent_sessions_bounded(dir, limit.min(MAX_LIMIT), MAX_SCANNED_ENTRIES, preview_from_file)
}

/// Stat at most `max_scanned` entries, order by mtime, keep `limit`, and only
/// then read previews — so the heavy per-file work is `limit` reads, not one
/// per transcript in the folder.
fn recent_sessions_bounded(
    dir: &Path,
    limit: usize,
    max_scanned: usize,
    mut preview: impl FnMut(&Path) -> String,
) -> Result<Vec<RecentSession>, String> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.to_string()),
    };

    let mut candidates = Vec::new();
    for entry in entries.take(max_scanned).flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let Some(id) = path
            .file_stem()
            .and_then(|s| s.to_str())
            .map(str::to_string)
        else {
            continue;
        };
        let mtime_ms = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        candidates.push((id, mtime_ms, path));
    }

    candidates.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    candidates.truncate(limit);
    Ok(candidates
        .into_iter()
        .map(|(id, mtime_ms, path)| RecentSession {
            id,
            mtime_ms,
            preview: preview(&path),
        })
        .collect())
}

pub fn claude_recent_sessions(folder: String, limit: usize) -> Result<Vec<RecentSession>, String> {
    let Some(dir) = crate::session_files::sessions_dir(&folder) else {
        return Ok(vec![]);
    };
    recent_sessions_at(&dir, limit)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "meridian-claude-history-{}-{name}-{nanos}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_session(dir: &Path, id: &str, lines: Vec<String>) {
        fs::write(dir.join(format!("{id}.jsonl")), lines.join("\n")).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(25));
    }

    #[test]
    fn missing_dir_returns_empty() {
        let dir = temp_dir("missing").join("nope");
        assert_eq!(
            recent_sessions_at(&dir, 5).unwrap(),
            Vec::<RecentSession>::new()
        );
    }

    #[test]
    fn sorts_by_mtime_desc_and_caps_limit() {
        let dir = temp_dir("sort-limit");
        write_session(
            &dir,
            "old",
            vec![json!({"type":"user","message":{"content":"old"}}).to_string()],
        );
        write_session(
            &dir,
            "middle",
            vec![json!({"type":"user","message":{"content":"middle"}}).to_string()],
        );
        write_session(
            &dir,
            "new",
            vec![json!({"type":"user","message":{"content":"new"}}).to_string()],
        );

        let rows = recent_sessions_at(&dir, 2).unwrap();

        assert_eq!(
            rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
            vec!["new", "middle"]
        );

        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn extracts_first_user_string_preview_with_collapsed_whitespace_and_truncation() {
        let dir = temp_dir("preview");
        let long = format!("{} {}", "word ".repeat(20), "tail");
        write_session(
            &dir,
            "abc",
            vec![
                json!({"type":"assistant","message":{"content":[{"type":"text","text":"skip"}]}})
                    .to_string(),
                json!({"type":"user","message":{"content":long}}).to_string(),
            ],
        );

        let rows = recent_sessions_at(&dir, 5).unwrap();

        assert_eq!(rows.len(), 1);
        assert!(!rows[0].preview.contains("  "));
        assert!(rows[0].preview.chars().count() <= 80);
        assert!(rows[0].preview.starts_with("word word word"));

        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn skips_user_array_content_but_still_lists_session() {
        let dir = temp_dir("array-content");
        write_session(
            &dir,
            "tool-result-only",
            vec![json!({"type":"user","message":{"content":[{"type":"tool_result","content":"done"}]}}).to_string()],
        );

        let rows = recent_sessions_at(&dir, 5).unwrap();

        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "tool-result-only");
        assert_eq!(rows[0].preview, "");

        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn oversized_transcript_preview_reads_only_a_bounded_prefix() {
        let dir = temp_dir("oversized");
        // A preview-worthy user line that sits after 4 MiB of one unbroken line:
        // a bounded prefix read must not reach it.
        let mut raw = "x".repeat(4 * 1024 * 1024);
        raw.push('\n');
        raw.push_str(&json!({"type":"user","message":{"content":"too deep"}}).to_string());
        fs::write(dir.join("huge-first-line.jsonl"), raw).unwrap();
        // A normal head followed by a large body still previews from its head.
        let mut big = json!({"type":"user","message":{"content":"from the head"}}).to_string();
        big.push('\n');
        big.push_str(&"y".repeat(4 * 1024 * 1024));
        fs::write(dir.join("big-body.jsonl"), big).unwrap();

        let rows = recent_sessions_at(&dir, 5).unwrap();
        let preview = |id: &str| rows.iter().find(|r| r.id == id).unwrap().preview.clone();
        assert_eq!(preview("huge-first-line"), "");
        assert_eq!(preview("big-body"), "from the head");
        fs::remove_dir_all(dir).ok();
    }

    fn write_many(dir: &Path, count: usize) {
        for i in 0..count {
            let line = json!({"type":"user","message":{"content":format!("s{i}")}}).to_string();
            fs::write(dir.join(format!("s{i:03}.jsonl")), line).unwrap();
        }
    }

    #[test]
    fn limit_is_applied_before_any_preview_is_read() {
        let dir = temp_dir("limit-first");
        write_many(&dir, 30);
        let mut reads = 0;
        let rows = recent_sessions_bounded(&dir, 3, MAX_SCANNED_ENTRIES, |path| {
            reads += 1;
            preview_from_file(path)
        })
        .unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(reads, 3, "previews read for rows that were then dropped");
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn candidate_enumeration_is_capped() {
        let dir = temp_dir("scan-cap");
        write_many(&dir, 12);
        let rows = recent_sessions_bounded(&dir, 10, 4, preview_from_file).unwrap();
        assert_eq!(rows.len(), 4);
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn requested_limit_is_clamped() {
        let dir = temp_dir("limit-cap");
        write_many(&dir, MAX_LIMIT + 5);
        assert_eq!(recent_sessions_at(&dir, usize::MAX).unwrap().len(), MAX_LIMIT);
        fs::remove_dir_all(dir).ok();
    }
}
