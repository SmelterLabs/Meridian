//! Read-only project registry access for registered PTY seat admission.

use serde::{Deserialize, Serialize};
use serde_json::{Map as JsonMap, Value as JsonValue};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::Duration;

fn default_sibling_layout() -> String {
    "sibling".to_string()
}

fn default_conductor_harness() -> String {
    "claude".to_string()
}

const PROJECT_KEY_MAX_LENGTH: usize = 64;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct WorkerSeat {
    pub id: String,
    /// Empty for seats the newer writers leave un-harnessed; readers must not
    /// reject them.
    #[serde(default)]
    pub harness: String,
    pub folder: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Admission fence used while a removal performs its final idle proof.
    #[serde(default, skip_serializing_if = "is_false")]
    pub retiring: bool,
    /// Forward-compatible worker metadata owned by later adapters.
    #[serde(flatten)]
    pub extra: JsonMap<String, JsonValue>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// Per-seat dispatch eligibility (order = rank; `standby` holds a seat out of the
/// eligible walk). Supersedes the per-harness `fleet_order`/`fleet_disabled` keying:
/// two seats on the same harness (e.g. two OpenCode seats on different models) rank
/// and stand by independently. Seeded by migration from the legacy per-harness prefs,
/// and reconciled against `workers[]` on every load — a newly added seat appends,
/// a removed seat drops — so the add/remove paths need not touch this list.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct SeatEligibility {
    pub id: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub standby: bool,
    /// Preserve Bridge-owned fields, including reviewOnly, across registry mutations.
    #[serde(flatten)]
    pub extra: JsonMap<String, JsonValue>,
}

/// `next_worker_number` accepts both current and legacy shapes: a single
/// per-project integer (`"next_worker_number": 5`, written by the Bridge) and
/// the legacy per-harness map (`{"claude": 6}`). Whichever shape is read is
/// the shape serialized back, so a read never rewrites the field.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(untagged)]
pub enum NextWorkerNumber {
    Int(u32),
    Map(BTreeMap<String, u32>),
}

impl NextWorkerNumber {
    /// Empty only for the legacy map shape with no entries; an integer always
    /// records a reservation.
    fn is_empty(&self) -> bool {
        matches!(self, Self::Map(map) if map.is_empty())
    }

}

impl Default for NextWorkerNumber {
    fn default() -> Self {
        Self::Map(BTreeMap::new())
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct ProjectEntry {
    /// Stable routing identity. Missing on legacy rows; readers may fall back to a safe name slug.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    /// Exact project-specific Dev Queue tag. Never derived from the display name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dev_queue_tag: Option<String>,
    pub name: String,
    pub folder: String,
    pub created_at: String,
    pub last_active_at: String,
    #[serde(default)]
    pub permanent: bool,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub order: Option<f64>,
    /// Worktree layout: "sibling" (`<folder>-<suffix>`) or "nested" (`<folder>/<suffix>`).
    /// Missing key on disk → "sibling" (back-compat for legacy registries).
    #[serde(default = "default_sibling_layout")]
    pub layout: String,
    /// Global harness priority (same value on every project after set_fleet).
    /// Empty = default order (codex, grok, antigravity, claude) at the TS reader.
    #[serde(default)]
    pub fleet_order: Vec<String>,
    /// Global harness ids unchecked in the rail (disabled for ⚡ Fleet spawn).
    /// Empty = all enabled. Same value on every project after set_fleet.
    #[serde(default)]
    pub fleet_disabled: Vec<String>,
    /// Legacy registry field kept only so older registry files still load; the role that
    /// used it was removed and nothing writes or reads it any more. Missing on disk → "claude".
    #[serde(default = "default_conductor_harness")]
    pub conductor_harness: String,
    /// Durable worker seats. Missing on legacy rows and seeded by the Rust migration.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workers: Vec<WorkerSeat>,
    /// Next worker number: a single integer (Bridge schema) or the legacy
    /// per-harness map. Presence records that the unnumbered id was used, so
    /// removing a seat can never make a prior id eligible for reuse.
    #[serde(default, skip_serializing_if = "NextWorkerNumber::is_empty")]
    pub next_worker_number: NextWorkerNumber,
    /// Per-seat dispatch eligibility (order + standby), superseding the per-harness
    /// `fleet_order`/`fleet_disabled` keying. Reconciled against `workers[]` on load.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub seat_eligibility: Vec<SeatEligibility>,
    /// Lossless storage for fields written by newer readers.
    #[serde(flatten)]
    pub extra: JsonMap<String, JsonValue>,
}

pub(crate) fn is_valid_project_key(key: &str) -> bool {
    if key.is_empty() || key.len() > PROJECT_KEY_MAX_LENGTH {
        return false;
    }
    let mut chars = key.chars();
    if !chars.next().is_some_and(|c| c.is_ascii_lowercase()) {
        return false;
    }
    chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn validate_project_entries(list: &[ProjectEntry]) -> Result<(), String> {
    let mut seen = HashSet::new();
    let mut worker_ids = HashSet::new();
    let mut worker_folders = HashSet::new();
    for entry in list {
        if let Some(key) = entry.key.as_deref() {
            if !is_valid_project_key(key) {
                return Err(format!("invalid project key for {}: {key}", entry.name));
            }
            if !seen.insert(key) {
                return Err(format!("duplicate project key: {key}"));
            }
        }
        for worker in &entry.workers {
            if !is_valid_worker_token(&worker.id)
                || (!worker.harness.is_empty() && !is_valid_worker_token(&worker.harness))
                || worker.folder.trim().is_empty()
                || worker.label.trim().is_empty()
                || worker.label.trim() != worker.label
                || worker
                    .model
                    .as_ref()
                    .is_some_and(|model| model.trim().is_empty() || model.trim() != model)
            {
                return Err(format!("invalid worker seat: {}", worker.id));
            }
            if !worker_ids.insert(worker.id.as_str()) {
                return Err(format!("duplicate worker id: {}", worker.id));
            }
            let folder = normalize_folder(&worker.folder);
            if !worker_folders.insert(folder) {
                return Err(format!("duplicate worker folder: {}", worker.folder));
            }
        }
        match &entry.next_worker_number {
            NextWorkerNumber::Int(next) if *next < 1 => {
                return Err(format!("invalid next worker number: {next}"));
            }
            NextWorkerNumber::Int(_) => {}
            NextWorkerNumber::Map(map) => {
                for (harness, next) in map {
                    if !is_valid_worker_token(harness) || *next < 2 {
                        return Err(format!(
                            "invalid next worker number for {}: {next}",
                            harness
                        ));
                    }
                }
            }
        }
    }
    Ok(())
}

fn is_valid_worker_token(value: &str) -> bool {
    let mut chars = value.chars();
    chars.next().is_some_and(|ch| ch.is_ascii_lowercase())
        && chars.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-')
}

fn home() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_default()
}

fn projects_path() -> PathBuf {
    home().join(".meridian").join("projects.json")
}

fn normalize_folder(folder: &str) -> String {
    folder
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_lowercase()
}

/// Comparison form for folder identity: canonical when the path resolves,
/// lexical otherwise. Strips the Windows verbatim (`\\?\`) prefix so a
/// canonical path and its ordinary registry spelling compare equal.
fn comparable_folder(path: &Path) -> String {
    let raw = match path.canonicalize() {
        Ok(canonical) => canonical.to_string_lossy().to_string(),
        Err(_) => path.to_string_lossy().to_string(),
    };
    let stripped = raw
        .strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{rest}"))
        .unwrap_or_else(|| raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_string());
    normalize_folder(&stripped)
}

fn same_folder(left: &Path, right: &Path) -> bool {
    comparable_folder(left) == comparable_folder(right)
}

fn read_registry(path: &Path) -> io::Result<String> {
    match fs::read_to_string(path) {
        Err(error) if matches!(error.kind(), ErrorKind::Interrupted | ErrorKind::PermissionDenied | ErrorKind::NotFound)
            || matches!(error.raw_os_error(), Some(32 | 33)) =>
        {
            // Windows may briefly deny access during an atomic replacement.
            std::thread::sleep(Duration::from_millis(25));
            fs::read_to_string(path)
        }
        result => result,
    }
}

fn parse_registry(raw: &str) -> Result<Vec<ProjectEntry>, String> {
    let list: Vec<ProjectEntry> = serde_json::from_str(raw.trim()).map_err(|error| error.to_string())?;
    validate_project_entries(&list)?;
    Ok(list)
}

fn list_from_raw_at(path: &Path, raw: &str) -> Result<Vec<ProjectEntry>, String> {
    parse_registry(raw).or_else(|first_error| {
        // A legacy writer may still be present during a rolling deployment.
        let current = read_registry(path).map_err(|error| error.to_string())?;
        parse_registry(&current).map_err(|_| first_error)
    })
}

fn read_list_at(path: &Path) -> Result<Vec<ProjectEntry>, String> {
    match read_registry(path) {
        Ok(raw) => list_from_raw_at(path, &raw),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error.to_string()),
    }
}

pub(crate) fn worker_registry_path() -> PathBuf {
    projects_path()
}

/// Registry-checked identity of one registered worker seat. Every spelling
/// comes from the registry row, never from caller strings.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RegisteredSeatRecord {
    /// Registered spelling of the project folder (authoritative; echoed on the wire).
    pub project_folder: String,
    /// Exact registered worker id.
    pub seat_id: String,
    /// Comparison form of the project folder (the seat-uniqueness component).
    pub project_folder_key: String,
    /// Registered spelling of the worker folder.
    pub worker_folder: String,
    /// Comparison form of the worker folder.
    pub worker_folder_key: String,
}

/// Why a registered-seat lookup failed. `Registry` blocks all admission
/// (503, no spawn); `Unavailable` is a bounded identity-level rejection (409).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RegisteredSeatLookupError {
    /// The authoritative registry could not be read or validated.
    Registry(String),
    /// Missing, retiring, mismatched or ambiguous registered identity.
    Unavailable(String),
}

/// Comparison form of a folder string: canonical when the path resolves,
/// lexical otherwise, with the Windows verbatim prefix policy applied.
/// Public seam for the PTY seat table's stored folder keys.
pub fn comparable_folder_key(folder: &str) -> String {
    comparable_folder(Path::new(folder))
}

/// `true` when two folder strings resolve to the same directory under the
/// existing Windows canonical/verbatim/UNC normalization policy.
pub fn folders_equivalent(left: &str, right: &str) -> bool {
    same_folder(Path::new(left), Path::new(right))
}

fn registered_seat_record(project: &ProjectEntry, worker: &WorkerSeat) -> RegisteredSeatRecord {
    RegisteredSeatRecord {
        project_folder: project.folder.clone(),
        seat_id: worker.id.clone(),
        project_folder_key: comparable_folder(Path::new(&project.folder)),
        worker_folder: worker.folder.clone(),
        worker_folder_key: comparable_folder(Path::new(&worker.folder)),
    }
}

/// Resolve `(project_folder, seat_id)` against the authoritative registry.
/// The project is matched by canonical registered folder; the worker by its
/// exact registry id. The row must not be retiring. Reads and validates the
/// registry outside any PTY lock and never rewrites it.
pub fn resolve_registered_seat_at(
    registry_path: &Path,
    project_folder: &str,
    seat_id: &str,
) -> Result<RegisteredSeatRecord, RegisteredSeatLookupError> {
    if project_folder.trim().is_empty() || seat_id.trim().is_empty() {
        return Err(RegisteredSeatLookupError::Unavailable(
            "registered_seat project_folder and seat_id must be nonempty".to_string(),
        ));
    }
    let list = read_list_at(registry_path).map_err(RegisteredSeatLookupError::Registry)?;
    let projects: Vec<&ProjectEntry> = list
        .iter()
        .filter(|entry| same_folder(Path::new(&entry.folder), Path::new(project_folder)))
        .collect();
    let project = match projects.as_slice() {
        [] => {
            return Err(RegisteredSeatLookupError::Unavailable(
                "no registered project matches the requested project folder".to_string(),
            ))
        }
        [project] => project,
        _ => {
            return Err(RegisteredSeatLookupError::Unavailable(
                "the registry has ambiguous project folders for the requested identity".to_string(),
            ))
        }
    };
    let workers: Vec<&WorkerSeat> = project
        .workers
        .iter()
        .filter(|worker| worker.id == seat_id)
        .collect();
    let worker = match workers.as_slice() {
        [] => {
            return Err(RegisteredSeatLookupError::Unavailable(
                "the registered project has no worker seat with the requested id".to_string(),
            ))
        }
        [worker] => worker,
        _ => {
            return Err(RegisteredSeatLookupError::Unavailable(
                "the registry has ambiguous worker seats for the requested identity".to_string(),
            ))
        }
    };
    if worker.retiring {
        return Err(RegisteredSeatLookupError::Unavailable(
            "the registered worker seat is retiring".to_string(),
        ));
    }
    Ok(registered_seat_record(project, worker))
}

/// The registered worker seat whose folder resolves to `folder`, if any.
/// Backs the fail-closed rule for untagged starts at registered worker
/// folders. Registry validation keeps worker folders unique, so at most one
/// row can match; a duplicated match is reported as ambiguous.
pub fn registered_worker_folder_at(
    registry_path: &Path,
    folder: &str,
) -> Result<Option<RegisteredSeatRecord>, RegisteredSeatLookupError> {
    if folder.trim().is_empty() {
        return Ok(None);
    }
    let list = read_list_at(registry_path).map_err(RegisteredSeatLookupError::Registry)?;
    let matches: Vec<(&ProjectEntry, &WorkerSeat)> = list
        .iter()
        .flat_map(|project| project.workers.iter().map(move |worker| (project, worker)))
        .filter(|(_, worker)| same_folder(Path::new(&worker.folder), Path::new(folder)))
        .collect();
    match matches.as_slice() {
        [] => Ok(None),
        [(project, worker)] => Ok(Some(registered_seat_record(project, worker))),
        _ => Err(RegisteredSeatLookupError::Unavailable(
            "the registry has ambiguous worker folders for the requested cwd".to_string(),
        )),
    }
}

#[cfg(test)]
mod tests;
