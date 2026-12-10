use portable_pty::CommandBuilder;

pub struct AntigravityAdapter;

const DEFAULT_MODEL: &str = "gemini-4-hydrogen-high";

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
            // Dogfooded build-fleet tiles run in isolated worktree slots, so we
            // auto-approve agy's per-command permission prompts (the maintainer-decided
            // 2026-06-28) — no babysitting an agent pointed at a scoped folder.
            vec!["--dangerously-skip-permissions".to_string()],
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
        let _ = permission_mode;
        // Hands-off mode is already a base arg from resolve_program; adding it
        // here would double-add --dangerously-skip-permissions.
        vec![]
    }

    fn apply_env_policy(&self, cmd: &mut CommandBuilder) {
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
        assert_eq!(args, vec!["--dangerously-skip-permissions".to_string()]);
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
