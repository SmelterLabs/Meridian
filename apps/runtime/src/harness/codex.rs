//! Codex harness: npm-global `codex.js` run via `node`.

use portable_pty::CommandBuilder;

pub struct CodexAdapter;

const DEFAULT_MODEL: &str = "gpt-6.2-sol";
const DEFAULT_EFFORT: &str = "medium";
/// Skips every approval prompt and the sandbox. Emitted only for a no-prompt `permission_mode`.
pub const NO_PROMPT_FLAG: &str = "--dangerously-bypass-approvals-and-sandbox";

/// The two flag pairs that put a Codex spawn on the paid fast lane. Mirrored in
/// `shared/coding-model-policy.json` (asserted by `fast_lane_args_match_shared_policy`).
pub const CODEX_FAST_LANE_ARGS: [&str; 4] =
    ["-c", "service_tier=\"fast\"", "--enable", "fast_mode"];

impl super::HarnessAdapter for CodexAdapter {
    fn id(&self) -> &'static str {
        "codex"
    }

    fn resolve_program(&self) -> (String, Vec<String>) {
        // Verified 2026-06-27: npm-global codex.js, run via node (no native exe).
        let appdata = super::required_env_or_empty(self.id(), "APPDATA");
        let js = format!("{appdata}\\npm\\node_modules\\@openai\\codex\\bin\\codex.js");
        // Disable the startup updater prompt per spawn: the setting and one-run
        // `-c` override are documented by the Codex manual and were verified
        // against local Codex 0.144.6 help on 2026-07-22.
        //
        // The paid Fast-lane flags deliberately do NOT live here — base args are
        // upstream of every knob, which is exactly what made Fast unconditional.
        // See `fast_lane_args`.
        (
            "node".to_string(),
            vec![
                js,
                "-c".to_string(),
                "check_for_update_on_startup=false".to_string(),
            ],
        )
    }

    fn fast_lane_args(&self, fast: bool) -> Vec<String> {
        if fast {
            CODEX_FAST_LANE_ARGS.iter().map(|s| s.to_string()).collect()
        } else {
            vec![]
        }
    }

    fn model_args(&self, model: &str) -> Vec<String> {
        let selected = if model.is_empty() {
            DEFAULT_MODEL
        } else {
            model
        };
        // `-900k` is Meridian's selection suffix, never a provider model id.
        let extended = selected.ends_with("-900k");
        let provider_model = selected.strip_suffix("-900k").unwrap_or(selected);
        let mut args = vec!["--model".to_string(), provider_model.to_string()];
        if extended {
            args.extend(["-c".to_string(), "model_context_window=872000".to_string()]);
        }
        args
    }

    fn effort_args(&self, effort: &str) -> Vec<String> {
        let effort = if effort.is_empty() {
            DEFAULT_EFFORT
        } else {
            effort
        };
        vec![
            "-c".to_string(),
            format!("model_reasoning_effort=\"{effort}\""),
        ]
    }

    fn permission_args(&self, permission_mode: &str) -> Vec<String> {
        // Codex asks by its own approval policy and sandbox unless the caller asks
        // for the no-prompt start. (Flag verified via `codex --help` 2026-06-29.)
        if super::is_no_prompt_mode(permission_mode) {
            vec![NO_PROMPT_FLAG.to_string()]
        } else {
            vec![]
        }
    }

    fn strip_api_keys(&self, cmd: &mut CommandBuilder) {
        // Force ChatGPT/subscription sign-in: strip OpenAI metered keys + any
        // other API-key-shaped vars the shared catch-all finds.
        cmd.env_remove("OPENAI_API_KEY");
        cmd.env_remove("OPENAI_BASE_URL");
        super::strip_api_key_env(cmd, &[]);
    }

}

#[cfg(test)]
mod tests {
    use super::super::HarnessAdapter;
    use super::*;

    /// The shared cross-language policy file both apps and this crate read.
    const SHARED_POLICY: &str = include_str!("../../../../shared/coding-model-policy.json");

    fn shared_policy() -> serde_json::Value {
        serde_json::from_str(SHARED_POLICY)
            .expect("shared/coding-model-policy.json must be valid JSON")
    }

    #[test]
    fn codex_resolve_runs_node_with_codex_js_and_no_fast_lane() {
        let (exe, args) = CodexAdapter.resolve_program();
        assert_eq!(exe, "node");
        assert_eq!(args.len(), 3);
        assert!(args[0].ends_with("codex.js") && args[0].contains("@openai"));
        // Approval prompts are never switched off from the base args.
        assert!(!args.iter().any(|arg| arg == NO_PROMPT_FLAG));
        assert_eq!(&args[1..], ["-c", "check_for_update_on_startup=false"]);
        assert_eq!(CodexAdapter.permission_args("bypassPermissions"), [NO_PROMPT_FLAG]);
        assert!(CodexAdapter.permission_args("").is_empty());
        // The paid flags must NOT be reachable from the base args — that is the
        // whole point of the fix.
        assert!(
            !args.iter().any(|a| a.contains("fast")),
            "resolve_program must not carry the fast lane: {args:?}"
        );
    }

    #[test]
    fn global_fast_on_gets_the_fast_lane() {
        assert_eq!(
            CodexAdapter.fast_lane_args(true),
            ["-c", "service_tier=\"fast\"", "--enable", "fast_mode"]
        );
    }

    #[test]
    fn global_fast_off_gets_no_fast_lane() {
        assert!(CodexAdapter.fast_lane_args(false).is_empty());
    }

    #[test]
    fn fast_lane_args_match_shared_policy() {
        let policy = shared_policy();
        let expected: Vec<String> = policy["fastLane"]["codex"]
            .as_array()
            .expect("fastLane.codex must be an array")
            .iter()
            .map(|v| v.as_str().expect("arg must be a string").to_string())
            .collect();
        assert_eq!(CODEX_FAST_LANE_ARGS.to_vec(), expected);
    }

    #[test]
    fn codex_model_and_effort_match_shared_policy() {
        // A model bump that edits only the TS side fails here.
        let policy = shared_policy();
        assert_eq!(
            policy["harnesses"]["codex"]["model"].as_str(),
            Some(DEFAULT_MODEL),
        );
        assert_eq!(
            policy["harnesses"]["codex"]["effort"].as_str(),
            Some(DEFAULT_EFFORT),
        );
    }

    #[test]
    fn empty_selection_launches_the_policy_default() {
        assert_eq!(CodexAdapter.model_args(""), ["--model", "gpt-6.2-sol"]);
        assert_eq!(
            CodexAdapter.model_args("gpt-6-sol"),
            ["--model", "gpt-6-sol"]
        );
    }

    #[test]
    fn real_gpt6_ids_launch_with_the_requested_context_window() {
        assert_eq!(
            CodexAdapter.model_args("gpt-6-luna"),
            ["--model", "gpt-6-luna"]
        );
        assert_eq!(
            CodexAdapter.model_args("gpt-6-sol-900k"),
            ["--model", "gpt-6-sol", "-c", "model_context_window=872000"]
        );
        assert_eq!(
            CodexAdapter.model_args("gpt-6-luna-900k"),
            ["--model", "gpt-6-luna", "-c", "model_context_window=872000"]
        );
    }

    #[test]
    fn real_codex_ids_are_never_rewritten() {
        for id in [
            "gpt-6.3-astra",
            "gpt-6-astra",
            "gpt-6-sol",
            "gpt-6-luna",
            "gpt-5.6-sol",
            "gpt-5.6-terra",
            "gpt-5.6-luna",
            "gpt-5.5",
        ] {
            assert_eq!(CodexAdapter.model_args(id), ["--model", id]);
        }
    }

    #[test]
    fn extended_selections_use_the_real_base_id_plus_context_window() {
        for (selected, base) in [
            ("gpt-6.3-astra-900k", "gpt-6.3-astra"),
            ("gpt-6-astra-900k", "gpt-6-astra"),
            ("gpt-6-sol-900k", "gpt-6-sol"),
            ("gpt-6-luna-900k", "gpt-6-luna"),
            ("gpt-5.6-sol-900k", "gpt-5.6-sol"),
            ("gpt-5.6-luna-900k", "gpt-5.6-luna"),
        ] {
            assert_eq!(
                CodexAdapter.model_args(selected),
                ["--model", base, "-c", "model_context_window=872000"],
                "{selected}"
            );
        }
    }
}
