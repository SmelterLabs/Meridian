//! GitHub Copilot harness (the standalone agentic `copilot` CLI, GA Feb 2026),
//! subscription-billed via the user's GitHub Copilot seat (device-login OAuth).
//!
//! Minimal: it finds the WinGet install, passes the model and removes tokens.

use portable_pty::CommandBuilder;

pub struct CopilotAdapter;

impl super::HarnessAdapter for CopilotAdapter {
    fn id(&self) -> &'static str {
        "copilot"
    }

    fn resolve_program(&self) -> (String, Vec<String>) {
        (
            format!(
                "{}\\Microsoft\\WinGet\\Packages\\GitHub.Copilot_Microsoft.Winget.Source_8wekyb3d8bbwe\\copilot.exe",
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

    fn strip_api_keys(&self, cmd: &mut CommandBuilder) {
        cmd.env_remove("COPILOT_GITHUB_TOKEN");
        cmd.env_remove("GH_TOKEN");
        cmd.env_remove("GITHUB_TOKEN");
        super::strip_api_key_env(cmd, &[]);
    }

}

#[cfg(test)]
mod tests {
    use super::super::HarnessAdapter;
    use super::*;

    #[test]
    fn copilot_resolve_and_model() {
        let a = CopilotAdapter;
        let (exe, args) = a.resolve_program();
        assert!(exe.ends_with("copilot.exe"));
        assert!(exe.contains("GitHub.Copilot"));
        assert!(args.is_empty());
        assert_eq!(
            a.model_args("claude-sonnet-4.6"),
            vec!["--model".to_string(), "claude-sonnet-4.6".to_string()]
        );
        assert!(a.model_args("").is_empty());
    }

}
