//! Grok Build CLI harness, subscription-billed via SuperGrok or X Premium+ OAuth.

use portable_pty::CommandBuilder;

pub struct GrokAdapter;

/// Scrollback viewport. The fullscreen TUI pins the composer to the last rows.
/// docs/reviews/2026-10-03-grok-viewport-diagnosis.md
const GROK_VIEWPORT_FLAG: &str = "--minimal";
/// Approves every tool execution. Emitted only for a no-prompt `permission_mode`.
pub const NO_PROMPT_FLAG: &str = "--always-approve";

impl super::HarnessAdapter for GrokAdapter {
    fn id(&self) -> &'static str {
        "grok"
    }

    fn resolve_program(&self) -> (String, Vec<String>) {
        (
            format!(
                "{}\\.grok\\bin\\grok.exe",
                super::required_env_or_empty(self.id(), "USERPROFILE")
            ),
            // GROK_VIEWPORT_FLAG keeps the transcript in scrollback. See the constant.
            vec![GROK_VIEWPORT_FLAG.to_string()],
        )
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

    fn permission_args(&self, permission_mode: &str) -> Vec<String> {
        // Grok asks before it runs a tool unless the caller asks for the no-prompt
        // start. (Flag verified via `grok --help` 2026-06-29.)
        if super::is_no_prompt_mode(permission_mode) {
            vec![NO_PROMPT_FLAG.to_string()]
        } else {
            vec![]
        }
    }

    fn extra_spawn_args(&self, tile_id: &str) -> Vec<String> {
        vec!["--session-id".to_string(), tile_id.to_string()]
    }

    fn strip_api_keys(&self, cmd: &mut CommandBuilder) {
        for k in super::merged_env_names(cmd) {
            let ku = k.to_ascii_uppercase();
            if ku == "GROK_CODE_XAI_API_KEY" || ku.starts_with("XAI_") {
                cmd.env_remove(&k);
            }
        }
        // Also the generic Grok key name the phone bridge already strips.
        cmd.env_remove("GROK_API_KEY");
        super::strip_api_key_env(cmd, &[]);
    }

}

#[cfg(test)]
mod tests {
    use super::super::HarnessAdapter;
    use super::*;

    #[test]
    fn grok_resolve_and_args() {
        let a = GrokAdapter;
        let (exe, args) = a.resolve_program();
        assert!(exe.ends_with(".grok\\bin\\grok.exe"));
        assert_eq!(args, vec!["--minimal".to_string()], "the base args never approve for the person");
        assert_eq!(a.permission_args("bypassPermissions"), [NO_PROMPT_FLAG]);
        assert!(a.permission_args("").is_empty());
        assert_eq!(
            a.model_args("grok-composer-2.5-fast"),
            vec!["--model".to_string(), "grok-composer-2.5-fast".to_string()]
        );
        assert!(a.model_args("").is_empty());
        assert_eq!(
            a.extra_spawn_args("tile-9"),
            vec!["--session-id".to_string(), "tile-9".to_string()]
        );
    }

    #[test]
    fn grok_minimal_precedes_session_id() {
        let a = GrokAdapter;
        let (_, mut args) = a.resolve_program();
        args.extend(a.extra_spawn_args("tile-9"));
        let minimal = args.iter().position(|arg| arg == "--minimal").unwrap();
        let session = args.iter().position(|arg| arg == "--session-id").unwrap();
        assert!(
            minimal < session,
            "--minimal must come before --session-id, got {args:?}"
        );
    }

}
