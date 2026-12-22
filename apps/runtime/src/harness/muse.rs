//! muse harness: Meta's Muse Code CLI (interactive TUI), run on the
//! browser-signed-in subscription. Installed user-scope as a `.cmd` shim at
//! `%LOCALAPPDATA%\Programs\muse\muse.cmd`; `MUSE_BIN` overrides.
//!
//! The model is pinned by the subscription, so the profile's model string is
//! informational only and no `--model` flag is emitted. API-key-shaped env vars
//! are stripped so the CLI cannot fall back to pay-per-call billing
//! (`META_API_KEY` matches the shared `API_KEY` pattern).


pub struct MuseAdapter;

pub fn resolve_muse_bin() -> String {
    if let Ok(over) = std::env::var("MUSE_BIN") {
        if !over.trim().is_empty() {
            return over;
        }
    }
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let shim = format!(r"{local_app_data}\Programs\muse\muse.cmd");
        if std::path::Path::new(&shim).exists() {
            return shim;
        }
    }
    "muse".to_string()
}

impl super::HarnessAdapter for MuseAdapter {
    fn id(&self) -> &'static str {
        "muse"
    }

    fn resolve_program(&self) -> (String, Vec<String>) {
        super::spawn_via_shell_if_shim(resolve_muse_bin())
    }

    fn strip_api_keys(&self, cmd: &mut super::CommandBuilder) {
        super::strip_api_key_env(cmd, &[]);
    }

    // Muse asks by its own rules unless the caller asks for the no-prompt start.
    // The choice stays in the child's argv; the installed CLI's own settings are
    // never rewritten.
    fn permission_args(&self, permission_mode: &str) -> Vec<String> {
        if super::is_no_prompt_mode(permission_mode) {
            vec!["--yolo".into()]
        } else {
            vec![]
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::HarnessAdapter;
    use portable_pty::CommandBuilder;
    use super::*;

    #[test]
    fn muse_emits_no_model_or_effort_flags() {
        assert!(MuseAdapter.model_args("anything").is_empty());
        assert!(MuseAdapter.effort_args("high").is_empty());
        assert!(MuseAdapter.resume_args("").is_empty());
    }

    #[test]
    fn muse_skips_prompts_only_when_asked_to() {
        for mode in ["bypassPermissions", "unrestricted", "yolo"] {
            assert_eq!(MuseAdapter.permission_args(mode), vec!["--yolo"]);
        }
        // No mode at all is Muse's own default, not a silent no-prompt start.
        for mode in ["", "default", "untrusted", "on-request", "unknown"] {
            assert!(MuseAdapter.permission_args(mode).is_empty());
        }
    }

    #[test]
    fn muse_shim_runs_through_cmd() {
        let (exe, args) = MuseAdapter.resolve_program();
        if exe.eq_ignore_ascii_case("cmd.exe") {
            assert_eq!(args[0], "/c");
            assert!(args[1].to_ascii_lowercase().ends_with("muse.cmd"));
        } else {
            assert_eq!(exe, "muse");
            assert!(args.is_empty());
        }
    }

    #[test]
    fn muse_strips_api_keys_from_the_child() {
        // The shared strip walks the PROCESS environment (what the child would
        // inherit), so the secret has to exist there for the test to mean anything.
        const VAR: &str = "MERIDIAN_MUSE_TEST_META_API_KEY";
        std::env::set_var(VAR, "x");
        let mut cmd = CommandBuilder::new("muse");
        cmd.env("PATH", "keep");
        MuseAdapter.apply_env_policy(&mut cmd);
        std::env::remove_var(VAR);
        assert!(cmd.get_env(VAR).is_none());
        assert!(cmd.get_env("PATH").is_some());
    }
}
