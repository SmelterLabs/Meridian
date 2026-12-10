//! Grok Build CLI harness, subscription-billed via SuperGrok or X Premium+ OAuth.

use portable_pty::CommandBuilder;

pub struct GrokAdapter;

/// Scrollback viewport. The fullscreen TUI pins the composer to the last rows.
/// docs/reviews/2026-10-03-grok-viewport-diagnosis.md
const GROK_VIEWPORT_FLAG: &str = "--minimal";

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
            // Subscription slot runs under orchestration — auto-approve
            // all tool executions so it never parks on a human prompt the orchestrator
            // can't see over the bus. (Flag verified via `grok --help` 2026-06-29.)
            // GROK_VIEWPORT_FLAG keeps the transcript in scrollback. See the constant.
            vec![
                "--always-approve".to_string(),
                GROK_VIEWPORT_FLAG.to_string(),
            ],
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
        let _ = permission_mode;
        // Hands-off mode is already a base arg from resolve_program; adding it
        // here would double-add --always-approve.
        vec![]
    }

    fn extra_spawn_args(&self, tile_id: &str) -> Vec<String> {
        vec!["--session-id".to_string(), tile_id.to_string()]
    }

    fn apply_env_policy(&self, cmd: &mut CommandBuilder) {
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
        assert_eq!(
            args,
            vec!["--always-approve".to_string(), "--minimal".to_string()]
        );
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
