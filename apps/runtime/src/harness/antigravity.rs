use portable_pty::CommandBuilder;

pub struct AntigravityAdapter;

const DEFAULT_MODEL: &str = "gemini-4-hydrogen-high";
/// Skips the per-command permission prompts. Emitted only for a no-prompt `permission_mode`.
pub const NO_PROMPT_FLAG: &str = "--dangerously-skip-permissions";

pub(crate) fn model_name_for_effort(model: &str, effort: &str) -> String {
    if !model.trim().is_empty() {
        return model.to_string();
    }

    let _ = effort;
    DEFAULT_MODEL.to_string()
}

impl super::HarnessAdapter for AntigravityAdapter {
    fn id(&self) -> &'static str {
        "antigravity"
    }

    fn resolve_program(&self) -> (String, Vec<String>) {
        (
            format!(
                "{}\\agy\\bin\\agy.exe",
                super::required_env_or_empty(self.id(), "LOCALAPPDATA")
            ),
            vec![],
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
        let _ = effort;
        vec![]
    }

    fn permission_args(&self, permission_mode: &str) -> Vec<String> {
        // Antigravity asks before each command unless the caller asks for the
        // no-prompt start.
        if super::is_no_prompt_mode(permission_mode) {
            vec![NO_PROMPT_FLAG.to_string()]
        } else {
            vec![]
        }
    }

    fn strip_api_keys(&self, cmd: &mut CommandBuilder) {
        cmd.env_remove("GEMINI_API_KEY");
        cmd.env_remove("GOOGLE_API_KEY");
        super::strip_api_key_env(cmd, &[]);
    }

}

#[cfg(test)]
mod tests {
    use super::super::HarnessAdapter;
    use super::*;

    #[test]
    fn antigravity_resolve_and_model() {
        let a = AntigravityAdapter;
        let (exe, args) = a.resolve_program();
        assert!(exe.ends_with("agy\\bin\\agy.exe"));
        assert!(args.is_empty(), "the base args never skip permission prompts");
        assert_eq!(a.permission_args("bypassPermissions"), [NO_PROMPT_FLAG]);
        assert!(a.permission_args("").is_empty());
        assert_eq!(
            a.model_args("gemini-3-flash"),
            vec!["--model".to_string(), "gemini-3-flash".to_string()]
        );
        assert!(a.model_args("").is_empty());
    }

    #[test]
    fn antigravity_blank_model_always_falls_back_to_high() {
        assert_eq!(model_name_for_effort("", "medium"), "gemini-4-hydrogen-high");
        assert_eq!(model_name_for_effort("   ", ""), "gemini-4-hydrogen-high");
    }

    #[test]
    fn antigravity_explicit_model_is_preserved_byte_for_byte() {
        assert_eq!(
            model_name_for_effort("  custom-model  ", "medium"),
            "  custom-model  "
        );
    }

}
