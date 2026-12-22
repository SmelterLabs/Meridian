//! Claude harness: npm-global `claude.exe`, tile-based session ids and subscription billing.

use portable_pty::CommandBuilder;

pub struct ClaudeAdapter;

/// Claude Opus 5 Fast is a settings key, not a `--fast` flag. It bills at 2x
/// standard ($10/$50 per MTok vs $5/$25), so it is emitted only when the user
/// turns on the cockpit's global Fast switch.
pub const CLAUDE_FAST_LANE_ARGS: [&str; 2] = ["--settings", "{\"fastMode\":true}"];

impl super::HarnessAdapter for ClaudeAdapter {
    fn id(&self) -> &'static str {
        "claude"
    }

    fn resolve_program(&self) -> (String, Vec<String>) {
        // Verified 2026-06-27: npm-global native exe, ConPTY-spawnable directly.
        let appdata = super::required_env_or_empty(self.id(), "APPDATA");
        let exe =
            format!("{appdata}\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe");
        (exe, vec![])
    }

    fn model_args(&self, model: &str) -> Vec<String> {
        if model.is_empty() {
            vec![]
        } else {
            vec!["--model".to_string(), model.to_string()]
        }
    }

    fn effort_args(&self, effort: &str) -> Vec<String> {
        if effort.is_empty() {
            vec![]
        } else {
            vec!["--effort".to_string(), effort.to_string()]
        }
    }

    fn fast_lane_args(&self, fast: bool) -> Vec<String> {
        if fast {
            CLAUDE_FAST_LANE_ARGS
                .iter()
                .map(|arg| arg.to_string())
                .collect()
        } else {
            vec![]
        }
    }

    fn permission_args(&self, permission_mode: &str) -> Vec<String> {
        if permission_mode.is_empty() {
            vec![]
        } else {
            vec!["--permission-mode".to_string(), permission_mode.to_string()]
        }
    }

    fn resume_args(&self, resume: &str) -> Vec<String> {
        if resume.is_empty() {
            vec![]
        } else if resume == "latest" {
            // "latest" continues the most recent conversation in the tile's cwd — for the HB desk that is the
            // desk's own previous conversation in normal use (other HB-rooted tiles would compete on recency;
            // accepted product tradeoff for a persistent terminal).
            vec!["--continue".to_string(), "--fork-session".to_string()]
        } else {
            vec![
                "--resume".to_string(),
                resume.to_string(),
                "--fork-session".to_string(),
            ]
        }
    }

    fn extra_spawn_args(&self, tile_id: &str) -> Vec<String> {
        // Increment 4: deterministic transcript at <project>/<tile-id>.jsonl.
        vec!["--session-id".to_string(), tile_id.to_string()]
    }

    fn prepare_env(&self, cmd: &mut CommandBuilder) {
        // Strip the parent Claude Code session markers so the tile starts as a
        // clean top-level agent (a nested child session does NOT persist its own
        // transcript JSONL, so the badge meter would have no file to read). Keep
        // CLAUDE_CODE_OAUTH_TOKEN, the sign-in of the account the tile runs under.
        // This is not key removal: it runs whatever the key setting is.
        for k in super::merged_env_names(cmd) {
            if k == "CLAUDE_CODE_OAUTH_TOKEN" {
                continue;
            }
            let ku = k.to_ascii_uppercase();
            if ku == "CLAUDECODE"
                || ku.starts_with("CLAUDE_CODE_")
                || ku.starts_with("CLAUDE_AGENT_SDK")
            {
                cmd.env_remove(&k);
            }
        }
    }

    fn strip_api_keys(&self, cmd: &mut CommandBuilder) {
        // Named Anthropic metered keys, then the shared catch-all.
        cmd.env_remove("ANTHROPIC_API_KEY");
        cmd.env_remove("ANTHROPIC_AUTH_TOKEN");
        super::strip_api_key_env(cmd, &["CLAUDE_CODE_OAUTH_TOKEN"]);
    }

}

#[cfg(test)]
mod tests {
    use super::super::HarnessAdapter;
    use super::*;

    const SHARED_POLICY: &str = include_str!("../../../../shared/coding-model-policy.json");

    #[test]
    fn fast_lane_args_are_controlled_only_by_the_global_toggle() {
        assert_eq!(
            ClaudeAdapter.fast_lane_args(true),
            ["--settings", "{\"fastMode\":true}"]
        );
        assert!(ClaudeAdapter.fast_lane_args(false).is_empty());
    }

    #[test]
    fn fast_lane_args_match_shared_policy() {
        let policy: serde_json::Value = serde_json::from_str(SHARED_POLICY)
            .expect("shared/coding-model-policy.json must be valid JSON");
        let expected: Vec<String> = policy["fastLane"]["claude"]
            .as_array()
            .expect("fastLane.claude must be an array")
            .iter()
            .map(|value| value.as_str().expect("arg must be a string").to_string())
            .collect();
        assert_eq!(CLAUDE_FAST_LANE_ARGS.to_vec(), expected);
    }

    #[test]
    fn claude_resolve_args_and_session() {
        let a = ClaudeAdapter;
        let (exe, args) = a.resolve_program();
        assert!(exe.ends_with("claude.exe") && exe.contains("claude-code"));
        assert!(args.is_empty());
        assert_eq!(
            a.model_args("opus"),
            vec!["--model".to_string(), "opus".to_string()]
        );
        assert!(a.model_args("").is_empty());
        assert_eq!(
            a.effort_args("medium"),
            vec!["--effort".to_string(), "medium".to_string()]
        );
        assert!(a.effort_args("").is_empty());
        assert_eq!(
            a.permission_args("bypassPermissions"),
            vec![
                "--permission-mode".to_string(),
                "bypassPermissions".to_string()
            ]
        );
        assert!(a.permission_args("").is_empty());
        assert_eq!(a.resume_args(""), Vec::<String>::new());
        assert_eq!(
            a.resume_args("latest"),
            vec!["--continue".to_string(), "--fork-session".to_string()]
        );
        assert_eq!(
            a.resume_args("1234-uuid-5678"),
            vec![
                "--resume".to_string(),
                "1234-uuid-5678".to_string(),
                "--fork-session".to_string()
            ]
        );
        assert_eq!(
            a.extra_spawn_args("tile-123"),
            vec!["--session-id".to_string(), "tile-123".to_string()]
        );
    }

}
