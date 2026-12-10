//! Seat resume pins (`~/.meridian/seats.json`).
//!
//! Writes are atomic via `snapshot::atomic_write` (tmp + rename). Every
//! read-modify-write cycle is serialised by a process-level mutex so concurrent
//! pin updates cannot drop each other's seats.
//!
//! ## Residual cross-process race (KNOWN GAP)
//! Same shape as `projects.rs`: the mutex is per-process. Desktop + daemon each
//! have their own. A lock file next to `seats.json` (create-new + stale reclaim)
//! would close it; not implemented in this slice.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// Serialises seats.json read-modify-write cycles inside this process.
static SEATS_RMW_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn with_seats_rmw<T>(f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let lock = SEATS_RMW_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    f()
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SeatRecord {
    #[serde(default)]
    pub resume_id: String,
    #[serde(default)]
    pub prev_id: Option<String>,
    #[serde(default)]
    pub updated_at_ms: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct SeatStore {
    #[serde(default)]
    pub seats: HashMap<String, SeatRecord>,
}

fn home() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_default()
}

/// Canonical seats.json path (`~/.meridian/seats.json`). Public so the daemon HTTP
/// twin can share the same file the Tauri commands use.
pub fn seats_path() -> PathBuf {
    home().join(".meridian").join("seats.json")
}

fn normalize_folder(folder: &str) -> String {
    folder
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

fn read_store_at(path: &Path) -> Result<SeatStore, String> {
    let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
    let cleaned = raw.trim_start_matches('\u{FEFF}').trim();
    serde_json::from_str(cleaned).map_err(|e| e.to_string())
}

fn write_store_at(path: &Path, store: &SeatStore) -> Result<(), String> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| format!("seats path has no parent: {}", path.display()))?;
    let filename = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| format!("seats path has no filename: {}", path.display()))?;
    let raw = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
    crate::snapshot::atomic_write(parent, filename, &raw)
}

/// True when the recorded session id has a real transcript on disk. A pinned
/// id WITHOUT a transcript is a ghost (the seat idled with zero turns before
/// the app bounced — claude writes no JSONL for a turn-less session), and
/// `claude --resume <ghost-id>` ERRORS AND EXITS at spawn: both HB seats died
/// at birth on the first wave-2 boot (2026-07-05 18:1x). Only `--continue`
/// degrades gracefully on missing history; `--resume <id>` does not.
fn transcript_exists(transcripts_dir: Option<PathBuf>, resume_id: &str) -> bool {
    match transcripts_dir {
        Some(dir) => dir.join(format!("{resume_id}.jsonl")).is_file(),
        None => false,
    }
}

fn resolve_resume_id(record: &SeatRecord, transcripts_dir: Option<PathBuf>) -> Option<String> {
    if transcript_exists(transcripts_dir.clone(), &record.resume_id) {
        return Some(record.resume_id.clone());
    }
    if let Some(ref prev) = record.prev_id {
        if transcript_exists(transcripts_dir, prev) {
            return Some(prev.clone());
        }
    }
    None
}

/// Pure over a seats.json path — Tauri command and daemon HTTP twin both call this.
pub fn get_resume_at(path: &Path, folder: &str, role: &str) -> Result<Option<String>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let store = match read_store_at(path) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[seats] failed to read seats.json: {e}");
            return Ok(None);
        }
    };
    let key = format!("{}|{}", normalize_folder(folder), role);
    let Some(record) = store.seats.get(&key) else {
        return Ok(None);
    };
    let resolved = resolve_resume_id(record, crate::session_files::sessions_dir(folder));
    if resolved.is_none() {
        eprintln!(
            "[seats] pinned resume {} and fallback {:?} for {key} have no transcript — falling back (fresh/latest)",
            record.resume_id, record.prev_id
        );
    }
    Ok(resolved)
}

/// Pure over a seats.json path — Tauri command and daemon HTTP twin both call this.
pub fn set_resume_at(
    path: &Path,
    folder: &str,
    role: &str,
    resume_id: String,
) -> Result<(), String> {
    with_seats_rmw(|| {
        let mut store = if path.exists() {
            read_store_at(path).unwrap_or_default()
        } else {
            SeatStore::default()
        };
        let key = format!("{}|{}", normalize_folder(folder), role);
        let now = chrono::Utc::now().timestamp_millis();
        // Same prev semantics as get_resume_at: transcript-gated resolved id, computed
        // from the in-memory store so we do not re-read outside the lock.
        let prev_id = store
            .seats
            .get(&key)
            .and_then(|rec| resolve_resume_id(rec, crate::session_files::sessions_dir(folder)));
        store.seats.insert(
            key,
            SeatRecord {
                resume_id,
                prev_id,
                updated_at_ms: now,
            },
        );
        write_store_at(path, &store)
    })
}

pub fn seats_get_resume(folder: String, role: String) -> Result<Option<String>, String> {
    get_resume_at(&seats_path(), &folder, &role)
}

pub fn seats_set_resume(folder: String, role: String, resume_id: String) -> Result<(), String> {
    set_resume_at(&seats_path(), &folder, &role, resume_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store_path(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "meridian-seats-test-{}-{}.json",
            name,
            std::process::id()
        ))
    }

    #[test]
    fn test_normalize_folder() {
        assert_eq!(normalize_folder("c:/foo/bar/"), r"c:\foo\bar");
        assert_eq!(normalize_folder(r"C:\FOO\BAR\\"), r"c:\foo\bar");
    }

    #[test]
    fn test_store_get_and_set() {
        let path = temp_store_path("get_set");
        let _ = fs::remove_file(&path);

        let mut store = SeatStore::default();
        store.seats.insert(
            format!("{}|desk", normalize_folder("C:/foo")),
            SeatRecord {
                resume_id: "res-123".to_string(),
                prev_id: None,
                updated_at_ms: 1000,
            },
        );

        write_store_at(&path, &store).unwrap();

        let loaded = read_store_at(&path).unwrap();
        assert_eq!(loaded.seats.len(), 1);
        let record = loaded
            .seats
            .get(&format!("{}|desk", normalize_folder("C:/foo")))
            .unwrap();
        assert_eq!(record.resume_id, "res-123");
        assert_eq!(record.updated_at_ms, 1000);

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn test_bom_tolerant_read() {
        let path = temp_store_path("bom");
        let raw_json = "\u{FEFF}{\"seats\":{}}";
        fs::write(&path, raw_json).unwrap();

        let store = read_store_at(&path).unwrap();
        assert!(store.seats.is_empty());

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn test_serde_default_backward_compat() {
        // missing updated_at_ms or other fields should fall back to defaults
        let raw = r#"{"seats":{"c:\\foo|router":{"resumeId":"res-abc"}}}"#;
        let store: SeatStore = serde_json::from_str(raw).unwrap();
        let record = store.seats.get(r"c:\foo|router").unwrap();
        assert_eq!(record.resume_id, "res-abc");
        assert_eq!(record.prev_id, None);
        assert_eq!(record.updated_at_ms, 0); // defaulted
    }

    #[test]
    fn test_seats_fallback_resolution() {
        let dir =
            std::env::temp_dir().join(format!("meridian-seats-fallback-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        // 1. Both valid (new & prev exist) -> should return new
        fs::write(dir.join("new-id.jsonl"), "{}").unwrap();
        fs::write(dir.join("prev-id.jsonl"), "{}").unwrap();
        let record = SeatRecord {
            resume_id: "new-id".to_string(),
            prev_id: Some("prev-id".to_string()),
            updated_at_ms: 1000,
        };
        assert_eq!(
            resolve_resume_id(&record, Some(dir.clone())),
            Some("new-id".to_string())
        );

        // 2. New is ghost, prev exists -> should return prev
        let _ = fs::remove_file(dir.join("new-id.jsonl"));
        assert_eq!(
            resolve_resume_id(&record, Some(dir.clone())),
            Some("prev-id".to_string())
        );

        // 3. Both are ghost -> should return None
        let _ = fs::remove_file(dir.join("prev-id.jsonl"));
        assert_eq!(resolve_resume_id(&record, Some(dir.clone())), None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_transcript_exists_gates_ghost_ids() {
        let dir =
            std::env::temp_dir().join(format!("meridian-seats-transcripts-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("real-id.jsonl"), "{}").unwrap();

        assert!(transcript_exists(Some(dir.clone()), "real-id"));
        assert!(!transcript_exists(Some(dir.clone()), "ghost-id"));
        assert!(!transcript_exists(None, "real-id"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_json_key_spelling() {
        let mut store = SeatStore::default();
        store.seats.insert(
            "folder|role".to_string(),
            SeatRecord {
                resume_id: "res-id".to_string(),
                prev_id: None,
                updated_at_ms: 9999,
            },
        );
        let serialized = serde_json::to_string(&store).unwrap();
        assert!(serialized.contains("\"resumeId\":\"res-id\""));
        assert!(serialized.contains("\"updatedAtMs\":9999"));
    }

    /// seats.json must never be written with a direct live-path overwrite — a kill
    /// mid-write would wipe every resume pin. Write goes through the atomic helper.
    #[test]
    fn write_store_is_atomic_and_preserves_preexisting_valid_file() {
        let path = temp_store_path("atomic");
        let _ = fs::remove_file(&path);

        // Seed a valid store with one pin.
        let mut seed = SeatStore::default();
        seed.seats.insert(
            format!("{}|desk", normalize_folder("C:/proj-a")),
            SeatRecord {
                resume_id: "pin-a".to_string(),
                prev_id: None,
                updated_at_ms: 1,
            },
        );
        write_store_at(&path, &seed).unwrap();
        assert!(path.is_file());
        let before = fs::read_to_string(&path).unwrap();
        assert!(serde_json::from_str::<SeatStore>(&before).is_ok());

        // Second write (set_resume RMW path) must leave a complete valid file;
        // prior seat must survive if we only add another key via write_store.
        let mut next = seed.clone();
        next.seats.insert(
            format!("{}|desk", normalize_folder("C:/proj-b")),
            SeatRecord {
                resume_id: "pin-b".to_string(),
                prev_id: Some("old-b".to_string()),
                updated_at_ms: 2,
            },
        );
        write_store_at(&path, &next).unwrap();

        let after = fs::read_to_string(&path).unwrap();
        let loaded: SeatStore =
            serde_json::from_str(&after).expect("seats.json must stay valid JSON");
        assert_eq!(loaded.seats.len(), 2);
        assert_eq!(
            loaded
                .seats
                .get(&format!("{}|desk", normalize_folder("C:/proj-a")))
                .unwrap()
                .resume_id,
            "pin-a"
        );
        assert_eq!(
            loaded
                .seats
                .get(&format!("{}|desk", normalize_folder("C:/proj-b")))
                .unwrap()
                .resume_id,
            "pin-b"
        );

        // No orphaned temp from the atomic helper left next to the live file.
        let parent = path.parent().unwrap();
        let stem = path.file_name().unwrap().to_string_lossy();
        let leftovers: Vec<_> = fs::read_dir(parent)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                name.starts_with(&*stem) && name.ends_with(".tmp")
            })
            .collect();
        assert!(
            leftovers.is_empty(),
            "atomic write must not leave temp files: {:?}",
            leftovers.iter().map(|e| e.file_name()).collect::<Vec<_>>()
        );

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn set_resume_preserves_other_seats() {
        let path = temp_store_path("set-preserve");
        let _ = fs::remove_file(&path);

        set_resume_at(&path, "C:/alpha", "desk", "alpha-id".into()).unwrap();
        set_resume_at(&path, "C:/beta", "router", "beta-id".into()).unwrap();

        let store = read_store_at(&path).unwrap();
        assert_eq!(store.seats.len(), 2);
        let alpha = store
            .seats
            .get(&format!("{}|desk", normalize_folder("C:/alpha")))
            .unwrap();
        assert_eq!(alpha.resume_id, "alpha-id");
        let beta = store
            .seats
            .get(&format!("{}|router", normalize_folder("C:/beta")))
            .unwrap();
        assert_eq!(beta.resume_id, "beta-id");

        let _ = fs::remove_file(&path);
    }
}
