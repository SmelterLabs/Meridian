use super::*;

fn temp_registry(name: &str) -> PathBuf {
    let dir =
        std::env::temp_dir().join(format!("meridian-projects-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir.join("projects.json")
}

fn temp_root(name: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "meridian-projects-scaffold-{}-{name}-{nanos}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn entry(name: &str, folder: &str) -> ProjectEntry {
    ProjectEntry {
        key: None,
        dev_queue_tag: None,
        name: name.to_string(),
        folder: folder.to_string(),
        created_at: "2000-01-01T00:00:00Z".to_string(),
        last_active_at: "2000-01-01T00:00:00Z".to_string(),
        permanent: false,
        pinned: false,
        order: None,
        layout: "sibling".to_string(),
        fleet_order: Vec::new(),
        fleet_disabled: Vec::new(),
        conductor_harness: default_conductor_harness(),
        workers: Vec::new(),
        next_worker_number: NextWorkerNumber::Map(BTreeMap::new()),
        seat_eligibility: Vec::new(),
        extra: JsonMap::new(),
    }
}

#[test]
fn comparable_folder_unifies_verbatim_and_ordinary_paths() {
    // `git worktree list` entries arrive canonicalized (verbatim `\\?\`
    // prefix on Windows) while registry folders use ordinary spellings;
    // identity must match across both forms.
    let ordinary = PathBuf::from(r"C:\dev\DeleteMe-w2");
    let verbatim = PathBuf::from(r"\\?\C:\dev\DeleteMe-w2");
    let nested = ordinary.join("nested");
    assert!(same_folder(&ordinary, &verbatim));
    assert!(same_folder(&verbatim, &ordinary));
    assert!(!same_folder(&ordinary, &nested));
    // Lexical fallback: missing paths still compare by spelling.
    let missing_a = PathBuf::from(r"C:\definitely\missing\A");
    let missing_b = PathBuf::from(r"c:/definitely/missing/A");
    assert!(same_folder(&missing_a, &missing_b));
    assert!(!same_folder(&missing_a, &ordinary));
}

#[test]
fn old_format_json_without_layout_key_defaults_to_sibling() {
    let raw = r#"[{"name":"Legacy","folder":"C:\\dev\\Legacy","created_at":"2020-01-01T00:00:00Z","last_active_at":"2020-01-02T00:00:00Z"}]"#;
    let list: Vec<ProjectEntry> = serde_json::from_str(raw).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].layout, "sibling");
}

#[test]
fn legacy_rows_without_project_metadata_still_load() {
    let raw = r#"[{"name":"Legacy","folder":"C:\\dev\\Legacy","created_at":"2020-01-01T00:00:00Z","last_active_at":"2020-01-02T00:00:00Z"}]"#;
    let list: Vec<ProjectEntry> = serde_json::from_str(raw).unwrap();

    assert_eq!(list.len(), 1);
    assert_eq!(list[0].key, None);
    assert_eq!(list[0].dev_queue_tag, None);
    assert!(list[0].workers.is_empty());
    assert!(list[0].next_worker_number.is_empty());
    assert!(list[0].extra.is_empty());
}

#[test]
fn old_format_json_without_pinned_field_parses_with_default_and_roundtrips() {
    // Old registry on disk has no "pinned" key; serde default must tolerate it.
    let raw = r#"[{"name":"Legacy","folder":"C:\\dev\\Legacy","created_at":"2020-01-01T00:00:00Z","last_active_at":"2020-01-02T00:00:00Z"}]"#;
    let list: Vec<ProjectEntry> = serde_json::from_str(raw).unwrap();
    assert_eq!(list.len(), 1);
    assert!(!list[0].pinned); // defaulted

    // Writing back includes the field (new format)
    let path = temp_registry("old-roundtrip");
    fs::write(&path, serde_json::to_string_pretty(&list).unwrap()).unwrap();
    let reread = read_list_at(&path).unwrap();
    assert_eq!(reread.len(), 1);
    assert!(!reread[0].pinned);
    let on_disk = std::fs::read_to_string(&path).unwrap();
    assert!(on_disk.contains("\"pinned\": false"));
}

#[test]
fn old_format_json_without_order_field_parses_none_and_roundtrips() {
    let raw = r#"[{"name":"Legacy","folder":"C:\\dev\\Legacy","created_at":"2020-01-01T00:00:00Z","last_active_at":"2020-01-02T00:00:00Z"}]"#;
    let list: Vec<ProjectEntry> = serde_json::from_str(raw).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].order, None);

    let path = temp_registry("old-order-roundtrip");
    fs::write(&path, serde_json::to_string(&list).unwrap()).unwrap();
    let reread = read_list_at(&path).unwrap();
    assert_eq!(reread.len(), 1);
    assert_eq!(reread[0].order, None);
}

#[test]
fn old_format_json_without_fleet_keys_defaults_empty() {
    let raw = r#"[{"name":"Legacy","folder":"C:\\dev\\Legacy","created_at":"2020-01-01T00:00:00Z","last_active_at":"2020-01-02T00:00:00Z","layout":"sibling"}]"#;
    let list: Vec<ProjectEntry> = serde_json::from_str(raw).unwrap();
    assert_eq!(list.len(), 1);
    assert!(list[0].fleet_order.is_empty());
    assert!(list[0].fleet_disabled.is_empty());
}

#[test]
fn old_format_json_defaults_conductor_to_claude() {
    let raw = r#"[{"name":"Legacy","folder":"C:\\dev\\Legacy","created_at":"x","last_active_at":"x"}]"#;
    let list: Vec<ProjectEntry> = serde_json::from_str(raw).unwrap();
    assert_eq!(list[0].conductor_harness, "claude");
}

#[test]
fn corrupt_json_is_preserved_and_reported_not_quarantined() {
    let path = temp_registry("corrupt");
    let raw = "{not json";
    std::fs::write(&path, raw).unwrap();

    let err = read_list_at(&path).unwrap_err();
    assert!(!err.is_empty());

    // Read-only loader: the unparseable file is left exactly as found —
    // no rename to a .corrupt sidecar, no reseed over it.
    assert_eq!(std::fs::read_to_string(&path).unwrap(), raw);
    let sidecars: Vec<_> = std::fs::read_dir(path.parent().unwrap())
        .unwrap()
        .filter_map(Result::ok)
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("projects.json.")
        })
        .collect();
    assert!(sidecars.is_empty());
}

#[test]
fn parse_error_recheck_keeps_a_valid_concurrent_registry() {
    let path = temp_registry("corrupt-race");
    let observed_corrupt = "{partial";
    std::fs::write(&path, observed_corrupt).unwrap();
    let valid = vec![entry("Concurrent", r"C:\dev\Concurrent")];
    std::fs::write(&path, serde_json::to_string_pretty(&valid).unwrap()).unwrap();

    let list = list_from_raw_at(&path, observed_corrupt).unwrap();

    assert!(list.iter().any(|entry| entry.name == "Concurrent"));
    assert!(read_list_at(&path)
        .unwrap()
        .iter()
        .any(|entry| entry.name == "Concurrent"));
}

#[test]
fn worker_schema_round_trips_unknown_project_and_worker_fields() {
    let raw = serde_json::json!([{
        "key": "nova",
        "name": "Nova",
        "folder": r"C:\dev\Nova",
        "created_at": "2000-01-01T00:00:00Z",
        "last_active_at": "2000-01-01T00:00:00Z",
        "future_project_field": { "kept": true },
        "workers": [{
            "id": "nova-codex",
            "harness": "codex",
            "folder": r"C:\dev\Nova-codex",
            "label": "Nova Codex",
            "model": "gpt-6-sol",
            "future_worker_field": [1, 2, 3]
        }],
        "next_worker_number": { "codex": 2 }
    }]);

    let decoded: Vec<ProjectEntry> = serde_json::from_value(raw.clone()).unwrap();
    let encoded = serde_json::to_value(decoded).unwrap();

    assert_eq!(
        encoded[0]["future_project_field"],
        raw[0]["future_project_field"]
    );
    assert_eq!(
        encoded[0]["workers"][0]["future_worker_field"],
        raw[0]["workers"][0]["future_worker_field"]
    );
    assert_eq!(encoded[0]["next_worker_number"]["codex"], 2);
}

#[test]
fn bridge_schema_fields_round_trip_untouched() {
    let raw = serde_json::json!([{
        "key": "meridian",
        "name": "Meridian",
        "folder": r"C:\Projects\Meridian",
        "created_at": "2000-01-01T00:00:00Z",
        "last_active_at": "2000-01-01T00:00:00Z",
        "layout": "nested",
        "profile_order": ["opencode", "grok", "claude", "codex", "antigravity"],
        "profile_standby": ["antigravity"],
        "next_worker_number": 5,
        "workers": [
            {
                "id": "meridian-grok",
                "harness": "grok",
                "folder": r"C:\Projects\Meridian\grok",
                "label": "Worker 1 (was Meridian Grok)",
                "number": 1,
                "provenance": "adopted",
                "lastProfileId": "grok"
            },
            {
                "id": "meridian-claude",
                "folder": r"C:\Projects\Meridian\claude",
                "label": "Worker 2 (was Meridian Claude)",
                "number": 2,
                "provenance": "adopted"
            }
        ]
    }]);

    let decoded: Vec<ProjectEntry> = serde_json::from_value(raw.clone()).unwrap();
    let encoded = serde_json::to_value(&decoded).unwrap();

    // Project-level Bridge fields survive through the flatten extra.
    assert_eq!(encoded[0]["profile_order"], raw[0]["profile_order"]);
    assert_eq!(encoded[0]["profile_standby"], raw[0]["profile_standby"]);
    // The integer shape round-trips as an integer, not a map.
    assert_eq!(encoded[0]["next_worker_number"], 5);
    // Worker-level Bridge fields survive through the seat extra.
    assert_eq!(encoded[0]["workers"][0]["number"], 1);
    assert_eq!(encoded[0]["workers"][0]["provenance"], "adopted");
    assert_eq!(encoded[0]["workers"][0]["lastProfileId"], "grok");
    // A harness-less seat parses and its other fields survive.
    assert_eq!(decoded[0].workers[1].harness, "");
    assert_eq!(encoded[0]["workers"][1]["harness"], "");
    assert_eq!(encoded[0]["workers"][1]["number"], 2);
    assert_eq!(encoded[0]["workers"][1]["provenance"], "adopted");
}

#[test]
fn bridge_schema_six_project_registry_parses_and_read_leaves_bytes_unchanged() {
    // The shape of the quarantined 2026-09-09 document: six projects,
    // integer next_worker_number (including 5), profile_order/
    // profile_standby, workers carrying number/provenance/lastProfileId,
    // and one seat with no harness key.
    let path = temp_registry("bridge-shape");
    let raw = r#"[
  {
"key": "home-base",
"name": "Home Base",
"folder": "C:\\Users\\dev\\CloudDrive\\AI\\ClaudeCode\\Home Base",
"created_at": "2026-07-04T23:07:51.616524600+00:00",
"last_active_at": "2026-07-06T00:05:54.754536800+00:00",
"permanent": true,
"order": null,
"layout": "sibling",
"fleet_order": ["antigravity", "claude", "grok", "codex"],
"fleet_disabled": ["codex"],
"conductor_harness": "claude",
"next_worker_number": 1
  },
  {
"key": "meridian",
"dev_queue_tag": "meridian",
"name": "Meridian",
"folder": "C:\\Projects\\Meridian",
"created_at": "2026-07-04T23:32:21.363249+00:00",
"last_active_at": "2026-09-08T20:25:22.068675300+00:00",
"pinned": true,
"order": 0,
"layout": "sibling",
"fleet_order": ["antigravity", "claude", "grok", "codex"],
"fleet_disabled": ["codex"],
"conductor_harness": "claude",
"workers": [
  {
    "id": "meridian-opencode6",
    "harness": "opencode",
    "folder": "C:\\Projects\\Meridian-opencode6",
    "label": "Worker 6 (was Meridian Opencode 6)",
    "number": 6,
    "provenance": "adopted",
    "model": "llama.cpp/qwen3.8-27b"
  },
  {
    "id": "meridian-claude",
    "folder": "C:\\Projects\\Meridian-claude",
    "label": "Worker 1 (was Meridian Claude)",
    "number": 1,
    "provenance": "adopted"
  }
],
"next_worker_number": 11,
"seat_eligibility": [
  { "id": "meridian-opencode6" },
  { "id": "meridian-claude" }
],
"profile_order": ["opencode", "grok", "claude", "codex", "antigravity"],
"profile_standby": ["antigravity"]
  },
  {
"key": "cs-console",
"dev_queue_tag": "cs console",
"name": "CS Console",
"folder": "C:\\dev\\CS Console",
"created_at": "2026-07-12T13:48:05.233114800+00:00",
"last_active_at": "2026-09-08T14:50:39.938313500+00:00",
"pinned": true,
"order": 2,
"layout": "nested",
"fleet_order": ["antigravity", "claude", "grok", "codex"],
"fleet_disabled": ["codex"],
"conductor_harness": "claude",
"workers": [
  {
    "id": "cs-console-opencode",
    "harness": "opencode",
    "folder": "C:\\dev\\CS Console\\opencode",
    "label": "Worker 1 (was CS Console Opencode)",
    "number": 1,
    "provenance": "adopted",
    "model": "llama.cpp/qwen3.8-27b"
  }
],
"next_worker_number": 2,
"profile_order": ["grok", "opencode", "codex", "claude", "antigravity"],
"profile_standby": ["antigravity", "claude"]
  },
  {
"key": "relay",
"dev_queue_tag": "relay",
"name": "Relay",
"folder": "C:\\dev\\Relay",
"created_at": "2026-07-26T21:13:48.461641300+00:00",
"last_active_at": "2026-08-30T13:40:27.010396100+00:00",
"pinned": true,
"order": 1,
"layout": "nested",
"fleet_order": ["antigravity", "claude", "grok", "codex"],
"fleet_disabled": ["codex"],
"conductor_harness": "claude",
"workers": [
  {
    "id": "relay-claude",
    "harness": "claude",
    "folder": "C:\\dev\\Relay\\claude",
    "label": "Worker 1 (was Relay Claude)",
    "number": 1,
    "provenance": "adopted"
  }
],
"next_worker_number": 2,
"profile_order": ["antigravity", "claude", "grok", "codex"],
"profile_standby": ["codex"]
  },
  {
"key": "sampleapp",
"dev_queue_tag": "sampleapp",
"name": "SampleApp",
"folder": "C:\\dev\\SampleApp",
"created_at": "2026-07-28T05:41:46.621788400+00:00",
"last_active_at": "2026-09-09T01:46:48.923754200+00:00",
"pinned": true,
"order": 3,
"layout": "nested",
"fleet_order": ["antigravity", "claude", "grok", "codex"],
"fleet_disabled": ["codex"],
"conductor_harness": "claude",
"workers": [
  {
    "id": "sampleapp-opencode",
    "harness": "opencode",
    "folder": "C:\\dev\\SampleApp\\opencode",
    "label": "Worker 1 (was SampleApp Opencode)",
    "number": 1,
    "provenance": "adopted",
    "model": "llama.cpp/qwen3.8-27b"
  }
],
"next_worker_number": 2,
"profile_order": ["claude", "grok", "opencode", "codex", "antigravity"],
"profile_standby": ["antigravity"]
  },
  {
"key": "sample-app",
"dev_queue_tag": "sample-app",
"name": "SampleApp",
"folder": "C:\\Projects\\SampleApp",
"created_at": "2026-09-08T21:32:22.133942100+00:00",
"last_active_at": "2026-09-09T02:52:13.586435200+00:00",
"order": 4,
"layout": "nested",
"fleet_order": ["antigravity", "claude", "grok", "codex"],
"fleet_disabled": ["codex"],
"conductor_harness": "claude",
"workers": [
  {
    "id": "sample-app-grok",
    "harness": "grok",
    "folder": "C:\\Projects\\SampleApp\\grok",
    "label": "Worker 1 (was SampleApp Grok)",
    "number": 1,
    "provenance": "adopted",
    "lastProfileId": "grok"
  }
],
"next_worker_number": 5,
"seat_eligibility": [
  { "id": "sample-app-grok" }
],
"profile_order": ["opencode", "grok", "claude", "codex", "antigravity"],
"profile_standby": ["antigravity"]
  }
]"#;
    std::fs::write(&path, raw).unwrap();

    let list = read_list_at(&path).unwrap();

    assert_eq!(list.len(), 6);
    // Integer next_worker_number parses as Int and round-trips as Int.
    assert!(matches!(
        list[0].next_worker_number,
        NextWorkerNumber::Int(1)
    ));
    assert!(matches!(
        list[1].next_worker_number,
        NextWorkerNumber::Int(11)
    ));
    assert!(matches!(
        list[5].next_worker_number,
        NextWorkerNumber::Int(5)
    ));
    assert_eq!(
        serde_json::to_value(&list).unwrap()[5]["next_worker_number"],
        5
    );
    // The harness-less meridian-claude seat parses; Bridge seat fields land
    // in the seat extra untouched.
    assert_eq!(list[1].workers[1].harness, "");
    assert_eq!(
        list[1].workers[0].extra.get("number"),
        Some(&serde_json::json!(6))
    );
    assert_eq!(
        list[1].workers[0].extra.get("provenance"),
        Some(&serde_json::json!("adopted"))
    );
    assert_eq!(
        list[5].workers[0].extra.get("lastProfileId"),
        Some(&serde_json::json!("grok"))
    );
    // Profile metadata survives through the project extra.
    assert_eq!(
        list[1].extra.get("profile_order"),
        Some(&serde_json::json!([
            "opencode",
            "grok",
            "claude",
            "codex",
            "antigravity"
        ]))
    );
    // Registry bytes remain identical after the read.
    assert_eq!(std::fs::read_to_string(path).unwrap(), raw);
}

fn seat_registry(name: &str, rows: serde_json::Value) -> PathBuf {
    let path = temp_registry(name);
    fs::write(&path, serde_json::to_string(&rows).unwrap()).unwrap();
    path
}

fn seat_row(project: &str, folder: &str, seat_id: &str, seat_folder: &str) -> serde_json::Value {
    serde_json::json!({
        "name": project, "key": project.to_lowercase(), "folder": folder,
        "created_at": "2026-10-10", "last_active_at": "2026-10-10",
        "workers": [{
            "id": seat_id, "harness": "cmd", "folder": seat_folder,
            "label": format!("Seat {seat_id}")
        }]
    })
}

#[test]
fn resolve_registered_seat_matches_equivalent_windows_spellings() {
    let root = temp_root("seat-resolve");
    let project_folder = root.join("Atlas");
    let seat_folder = root.join("Atlas-w1");
    fs::create_dir_all(&seat_folder).unwrap();
    let registry = seat_registry(
        "seat-resolve",
        serde_json::json!([seat_row(
            "Atlas",
            &project_folder.to_string_lossy(),
            "atlas-w1",
            &seat_folder.to_string_lossy()
        )]),
    );
    // Equivalent slash/case/verbatim spellings of the project folder all
    // resolve to the same registry row and produce one seat key.
    let plain = resolve_registered_seat_at(&registry, &project_folder.to_string_lossy(), "atlas-w1")
        .expect("resolve plain");
    let slashed = resolve_registered_seat_at(
        &registry,
        &project_folder.to_string_lossy().replace('\\', "/").to_uppercase(),
        "atlas-w1",
    )
    .expect("resolve slashed and uppercased");
    let verbatim = resolve_registered_seat_at(
        &registry,
        &format!(r"\\?\{}", project_folder.to_string_lossy()),
        "atlas-w1",
    )
    .expect("resolve verbatim");
    assert_eq!(plain, slashed);
    assert_eq!(plain, verbatim);
    assert_eq!(plain.project_folder, project_folder.to_string_lossy());
    assert_eq!(plain.seat_id, "atlas-w1");
    assert_eq!(plain.project_folder_key, plain.worker_folder_key.replace("-w1", ""));
    assert!(folders_equivalent(&plain.worker_folder, &seat_folder.to_string_lossy()));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn resolve_registered_seat_rejects_missing_retiring_and_mismatched_identities() {
    let root = temp_root("seat-reject");
    let project_folder = root.join("Atlas");
    let seat_folder = root.join("Atlas-w1");
    fs::create_dir_all(&seat_folder).unwrap();
    let registry = seat_registry(
        "seat-reject",
        serde_json::json!([
            seat_row("Atlas", &project_folder.to_string_lossy(), "atlas-w1", &seat_folder.to_string_lossy()),
            seat_row("Bolt", &root.join("Bolt").to_string_lossy(), "bolt-w1", &root.join("Bolt-w1").to_string_lossy()),
        ]),
    );
    let missing_project = resolve_registered_seat_at(&registry, &root.join("Nope").to_string_lossy(), "atlas-w1");
    assert_eq!(
        missing_project,
        Err(RegisteredSeatLookupError::Unavailable(
            "no registered project matches the requested project folder".to_string()
        ))
    );
    let missing_seat = resolve_registered_seat_at(&registry, &project_folder.to_string_lossy(), "atlas-w2");
    assert_eq!(
        missing_seat,
        Err(RegisteredSeatLookupError::Unavailable(
            "the registered project has no worker seat with the requested id".to_string()
        ))
    );
    // A different project's seat id is not a cross-project match.
    let cross = resolve_registered_seat_at(&registry, &project_folder.to_string_lossy(), "bolt-w1");
    assert!(matches!(cross, Err(RegisteredSeatLookupError::Unavailable(_))));
    // Empty identity fields are missing identity, not legacy absence.
    let empty = resolve_registered_seat_at(&registry, "  ", "");
    assert!(matches!(empty, Err(RegisteredSeatLookupError::Unavailable(_))));

    let retiring = serde_json::json!([{
        "name":"Atlas", "key":"atlas", "folder": project_folder.to_string_lossy(),
        "created_at":"2026-10-10", "last_active_at":"2026-10-10",
        "workers":[{
            "id":"atlas-w1", "harness":"cmd",
            "folder": seat_folder.to_string_lossy(), "label":"Seat", "retiring": true
        }]
    }]);
    let registry = seat_registry("seat-reject-retiring", retiring);
    assert_eq!(
        resolve_registered_seat_at(&registry, &project_folder.to_string_lossy(), "atlas-w1"),
        Err(RegisteredSeatLookupError::Unavailable(
            "the registered worker seat is retiring".to_string()
        ))
    );
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn resolve_registered_seat_fails_closed_on_unreadable_or_ambiguous_registries() {
    let root = temp_root("seat-fail-closed");
    let registry = temp_registry("seat-fail-closed");
    fs::write(&registry, "{not json").unwrap();
    assert!(matches!(
        resolve_registered_seat_at(&registry, r"C:\anywhere", "any-w1"),
        Err(RegisteredSeatLookupError::Registry(_))
    ));
    assert!(matches!(
        registered_worker_folder_at(&registry, r"C:\anywhere"),
        Err(RegisteredSeatLookupError::Registry(_))
    ));

    // Two projects canonically at the same folder are ambiguous.
    let folder = root.join("Twin").to_string_lossy().into_owned();
    let ambiguous = seat_registry(
        "seat-fail-closed-ambiguous",
        serde_json::json!([
            seat_row("Twin", &folder, "twin-a", &root.join("Twin-wa").to_string_lossy()),
            seat_row("Twin2", &folder.replace("Twin", "twin"), "twin-b", &root.join("Twin-wb").to_string_lossy()),
        ]),
    );
    assert_eq!(
        resolve_registered_seat_at(&ambiguous, &folder, "twin-a"),
        Err(RegisteredSeatLookupError::Unavailable(
            "the registry has ambiguous project folders for the requested identity".to_string()
        ))
    );
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn registered_worker_folder_lookup_distinguishes_worker_folders_only() {
    let root = temp_root("seat-folder-lookup");
    let project_folder = root.join("Atlas");
    let seat_folder = root.join("Atlas-w1");
    fs::create_dir_all(&project_folder).unwrap();
    fs::create_dir_all(&seat_folder).unwrap();
    let registry = seat_registry(
        "seat-folder-lookup",
        serde_json::json!([seat_row(
            "Atlas",
            &project_folder.to_string_lossy(),
            "atlas-w1",
            &seat_folder.to_string_lossy()
        )]),
    );
    // A worker folder is found under equivalent spellings...
    let hit = registered_worker_folder_at(
        &registry,
        &seat_folder.to_string_lossy().replace('\\', "/"),
    )
    .expect("registry readable")
    .expect("worker folder matches");
    assert_eq!(hit.seat_id, "atlas-w1");
    assert_eq!(hit.worker_folder_key, comparable_folder_key(&seat_folder.to_string_lossy()));
    // ...the project root and unrelated folders are not worker folders.
    assert!(registered_worker_folder_at(&registry, &project_folder.to_string_lossy())
        .expect("registry readable")
        .is_none());
    assert!(registered_worker_folder_at(&registry, &root.join("Elsewhere").to_string_lossy())
        .expect("registry readable")
        .is_none());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn missing_registry_has_no_worker_folders_for_untagged_starts() {
    // A missing registry file seeds the builtins, which carry no worker
    // seats, so an untagged start cannot be flagged as a worker folder.
    let registry = temp_registry("seat-missing-registry");
    assert!(registered_worker_folder_at(&registry, r"C:\Projects\Anywhere-w1")
        .expect("missing registry is not an error")
        .is_none());
}

#[test]
fn admission_reads_without_taking_or_removing_a_writer_lock() {
    let root = temp_root("read-during-writer-lock");
    let path = root.join("projects.json");
    let lock = root.join("projects.json.lock");
    let content = serde_json::json!([seat_row("Atlas", "C:/Dev/Atlas", "atlas-w1", "C:/Dev/Atlas/w1")]);
    fs::write(&path, content.to_string()).unwrap();
    fs::write(&lock, "writer still owns this lock").unwrap();

    let seat = resolve_registered_seat_at(&path, "C:/Dev/Atlas", "atlas-w1").unwrap();
    assert_eq!(seat.seat_id, "atlas-w1");
    assert_eq!(fs::read_to_string(&lock).unwrap(), "writer still owns this lock");
    assert_eq!(fs::read_to_string(&path).unwrap(), content.to_string());
    let _ = fs::remove_dir_all(root);
}
