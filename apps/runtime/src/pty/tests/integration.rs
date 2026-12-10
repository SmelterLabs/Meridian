use super::*;

#[test]
fn seat_wire_shapes_match_the_frozen_contract() {
    let result = RegisteredStartResult {
        id: "pty-1".to_string(),
        reused: true,
        generation: "g7".to_string(),
        registered_seat: RegisteredSeatWire {
            project_folder: "C:\\Projects\\Atlas".to_string(),
            seat_id: "atlas-w1".to_string(),
        },
        launch: SafeWinningLaunch {
            harness: "cmd".to_string(),
            folder: "C:\\Projects\\Atlas-w1".to_string(),
            model: String::new(),
            effort: String::new(),
            permission_mode: String::new(),
            resume: String::new(),
            fast: false,
            profile_id: None,
            account_id: None,
            seat_role: None,
        },
    };
    assert_eq!(
        serde_json::to_value(&result).unwrap(),
        serde_json::json!({
            "id": "pty-1",
            "reused": true,
            "generation": "g7",
            "registered_seat": { "project_folder": "C:\\Projects\\Atlas", "seat_id": "atlas-w1" },
            "launch": {
                "harness": "cmd",
                "folder": "C:\\Projects\\Atlas-w1",
                "model": "",
                "effort": "",
                "permissionMode": "",
                "resume": "",
                "fast": false,
                "profileId": null,
                "accountId": null,
                "seatRole": null
            }
        })
    );

    let info = SessionInfo {
        id: "pty-1".to_string(),
        harness: "cmd".to_string(),
        folder: "C:\\Projects\\Atlas-w1".to_string(),
        model: String::new(),
        seat_role: None,
        profile_id: None,
        account_id: None,
        registered_seat: Some(RegisteredSeatInfo {
            project_folder: "C:\\Projects\\Atlas".to_string(),
            seat_id: "atlas-w1".to_string(),
        }),
        terminal_kind: None,
        generation: Some("g7".to_string()),
        launch: None,
        // Present only when asked (`?buffers=1`); the field name is unchanged.
        buffer_b64: Some(String::new()),
        alive: true,
    };
    assert_eq!(
        serde_json::to_value(&info).unwrap(),
        serde_json::json!({
            "id": "pty-1",
            "harness": "cmd",
            "folder": "C:\\Projects\\Atlas-w1",
            "model": "",
            "seatRole": null,
            "registeredSeat": { "projectFolder": "C:\\Projects\\Atlas", "seatId": "atlas-w1" },
            "generation": "g7",
            "bufferB64": "",
            "alive": true
        })
    );

    let entry = ManifestEntry {
        id: "pty-1".to_string(),
        harness: "cmd".to_string(),
        folder: "C:\\Projects\\Atlas-w1".to_string(),
        model: String::new(),
        seat_role: None,
        profile_id: None,
        account_id: None,
        registered_seat: None,
        terminal_kind: Some("freeform".to_string()),
        generation: Some("g7".to_string()),
        launch: None,
    };
    assert_eq!(
        serde_json::to_value(&entry).unwrap(),
        serde_json::json!({
            "id": "pty-1",
            "harness": "cmd",
            "folder": "C:\\Projects\\Atlas-w1",
            "model": "",
            "terminal_kind": "freeform",
            "generation": "g7"
        })
    );

    // The frozen admission error table.
    let table = [
        (StartError::invalid_seat_intent("x"), 400u16, CODE_INVALID_SEAT_INTENT),
        (StartError::identity_required(), 409, CODE_REGISTERED_SEAT_IDENTITY_REQUIRED),
        (StartError::seat_unavailable("x"), 409, CODE_REGISTERED_SEAT_UNAVAILABLE),
        (StartError::registry_unavailable(), 503, CODE_REGISTERED_SEAT_REGISTRY_UNAVAILABLE),
        (StartError::start_in_progress(), 409, CODE_SEAT_START_IN_PROGRESS),
        (StartError::seat_closing(), 409, CODE_SEAT_CLOSING),
        (StartError::legacy_conflict(), 409, CODE_SEAT_LEGACY_CONFLICT),
    ];
    for (err, status, code) in table {
        assert_eq!(err.status, status, "{code}");
        assert_eq!(err.code, code);
        assert!(!err.reason.is_empty() && err.reason.len() < 300, "{code}");
    }
    let plain = StartError::plain("unknown harness: nope");
    assert_eq!((plain.status, plain.code), (500, ""));
}
