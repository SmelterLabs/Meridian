use super::*;

#[test]
fn session_and_manifest_wire_shapes_match_contract() {
    let info = SessionInfo {
        id: "pty-1".to_string(),
        harness: "cmd".to_string(),
        folder: "C:\\Projects\\Atlas".to_string(),
        model: String::new(),
        terminal_role: None,
        profile_id: None,
        account_id: None,
        terminal_kind: Some("freeform".to_string()),
        generation: Some("g7".to_string()),
        launch: Some(SafeWinningLaunch {
            harness: "cmd".to_string(),
            folder: "C:\\Projects\\Atlas".to_string(),
            model: String::new(),
            effort: String::new(),
            permission_mode: String::new(),
            resume: String::new(),
            fast: false,
            profile_id: None,
            account_id: None,
            terminal_role: None,
        }),
        alive: true,
    };
    assert_eq!(
        serde_json::to_value(&info).unwrap(),
        serde_json::json!({
            "id": "pty-1",
            "harness": "cmd",
            "folder": "C:\\Projects\\Atlas",
            "model": "",
            "terminalRole": null,
            "terminalKind": "freeform",
            "generation": "g7",
            "launch": {
                "harness": "cmd",
                "folder": "C:\\Projects\\Atlas",
                "model": "",
                "effort": "",
                "permissionMode": "",
                "resume": "",
                "fast": false,
                "profileId": null,
                "accountId": null,
                "terminalRole": null
            },
            "alive": true
        })
    );

    let entry = ManifestEntry {
        id: "pty-1".to_string(),
        harness: "cmd".to_string(),
        folder: "C:\\Projects\\Atlas".to_string(),
        model: String::new(),
        terminal_role: None,
        profile_id: None,
        account_id: None,
        terminal_kind: Some("freeform".to_string()),
        generation: Some("g7".to_string()),
        launch: None,
    };
    assert_eq!(
        serde_json::to_value(&entry).unwrap(),
        serde_json::json!({
            "id": "pty-1",
            "harness": "cmd",
            "folder": "C:\\Projects\\Atlas",
            "model": "",
            "terminal_kind": "freeform",
            "generation": "g7"
        })
    );
}
