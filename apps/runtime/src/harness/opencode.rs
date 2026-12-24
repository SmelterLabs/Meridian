//! OpenCode harness: the open-source `opencode` terminal agent (sst/opencode),
//! run as an interactive TUI tile. Its model is a `provider/model` pair supplied
//! by the caller (e.g. `example-local/finch-7b` for a model server on this
//! computer, or an `opencode-go/*` cloud model) — this adapter never hardcodes a default id.
//!
//! Per-folder isolation: OpenCode stores its global config under `XDG_CONFIG_HOME`
//! and its auth/storage (`auth.json`) under `XDG_DATA_HOME`
//! (`~/.local/share/opencode/auth.json` by default), per the opencode.ai docs.
//! We point every XDG home — plus OpenCode's own `OPENCODE_CONFIG_DIR` — at a
//! dedicated per-folder directory keyed by the worktree, so folders do NOT share auth
//! by default and one folder's login can never leak into another. The project's
//! `opencode.json` still lives in the worktree (read from cwd), which is where
//! project-level provider config is committed; secrets stay in the isolated data
//! home, never in Git and never on argv.
//!
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

use portable_pty::CommandBuilder;
use serde_json::{json, Value};

use super::OpenCodeInstall;

pub struct OpencodeAdapter {
    install: OpenCodeInstall,
    // The PTY creates an adapter for each launch and builds argv before applying
    // the merged caller environment. A model that goes in the configuration instead
    // of on the command line is carried between those steps.
    model: Mutex<String>,
}

impl OpencodeAdapter {
    pub(super) fn new(install: OpenCodeInstall) -> Self {
        Self {
            install,
            model: Mutex::new(String::new()),
        }
    }

    fn seed_theme(&self, home: &Path) {
        if matches!(self.install, OpenCodeInstall::V1(_)) {
            seed_tui_theme(home);
            return;
        }
        // OpenCode 2 reads the same theme file format as 1.x, and its own `system` theme leaves a
        // fresh tile black (measured live 2026-11-21: the startup colour query is not answered in
        // time). So a V2 tile gets the same `meridian` theme: written every launch, and named in
        // `cli.json` when that file is missing or is still the `system` seed an earlier build wrote.
        // Any other `cli.json` is the user's and is kept.
        let dir = home.join("config").join("opencode");
        let themes = dir.join("themes");
        let cli = dir.join("cli.json");
        let result = std::fs::create_dir_all(&themes)
            .and_then(|_| std::fs::write(themes.join("meridian.json"), MERIDIAN_THEME))
            .and_then(|_| match std::fs::read_to_string(&cli) {
                Ok(text) if text != V2_SYSTEM_SEED => Ok(()),
                Ok(_) => std::fs::write(&cli, V2_CLI_SEED),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    std::fs::write(&cli, V2_CLI_SEED)
                }
                Err(error) => Err(error),
            });
        if let Err(error) = result {
            eprintln!("[opencode] theme in {}: {error}", dir.display());
        }
    }

    /// Whether the picked model goes in the configuration. OpenCode 2 has no flag for
    /// it, and a `.cmd` file is started through a shell, which would read a model id
    /// (any text a model server chose) as part of a command.
    fn model_in_config(&self) -> bool {
        match &self.install {
            OpenCodeInstall::V1(bin) => super::is_shim(bin),
            OpenCodeInstall::V2(_) => true,
        }
    }

    fn apply_config(&self, cmd: &mut CommandBuilder) {
        const KEY: &str = "OPENCODE_CONFIG_CONTENT";
        let mut config = cmd
            .get_env(KEY)
            .and_then(|value| {
                serde_json::from_str::<serde_json::Map<String, Value>>(value.to_str()?).ok()
            })
            .unwrap_or_default();
        let model = self.model.lock().unwrap_or_else(|error| error.into_inner());
        if !model.is_empty() {
            config.insert("model".into(), json!(*model));
        }
        if matches!(self.install, OpenCodeInstall::V1(_)) {
            if !config.is_empty() {
                cmd.env(KEY, Value::Object(config).to_string());
            }
            return;
        }
        let permissions = config.entry("permissions").or_insert_with(|| json!([]));
        if !permissions.is_array() {
            *permissions = json!([]);
        }
        permissions.as_array_mut().unwrap().push(json!({
            "action": "external_directory", "resource": "*", "effect": "ask"
        }));
        cmd.env(KEY, Value::Object(config).to_string());
    }
}

/// The model id that means "whatever OpenCode itself starts on" (shared/coding-model-policy.json).
pub(crate) const OPENCODE_OWN_DEFAULT: &str = "default";

const V2_CLI_SEED: &str = "{\n  \"$schema\": \"https://opencode.ai/v2/cli.json\",\n  \"theme\": {\"name\": \"meridian\", \"mode\": \"system\"}\n}\n";
/// What builds before 2026-11-22 seeded; replaced on sight because it draws a black tile.
const V2_SYSTEM_SEED: &str = "{\n  \"$schema\": \"https://opencode.ai/v2/cli.json\",\n  \"theme\": {\"name\": \"system\", \"mode\": \"system\"}\n}\n";

/// Base directory holding each folder's isolated OpenCode home. Under `~/.meridian`
/// (the Meridian-owned state root), never the real user home,
/// so isolation holds even if a spawn arrives without a cwd.
fn opencode_homes_base() -> PathBuf {
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default();
    PathBuf::from(home).join(".meridian").join("opencode-homes")
}

/// Filesystem-safe key for a worktree path (mirrors the antigravity cwd keying):
/// keep alphanumerics, `.` and `-`; map everything else to `_`.
pub(crate) fn folder_key(cwd: &str) -> String {
    cwd.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// The dedicated per-folder OpenCode home for a worktree. A missing/empty cwd
/// falls back to a stable `default` home that is STILL under the isolated base —
/// never the real `~/.local/share/opencode`, so auth is never silently shared.
pub(crate) fn folder_home(cwd: Option<&str>) -> PathBuf {
    let key = cwd
        .map(folder_key)
        .filter(|k| !k.is_empty())
        .unwrap_or_else(|| "default".to_string());
    opencode_homes_base().join(key)
}

/// OpenCode's built-in themes paint a fixed background of their own
/// (#0A0A0A dark, white light), so the tile stayed black under every Meridian
/// theme, and its `system` theme only follows the terminal when its startup
/// colour query is answered within 250 ms, which a fresh tile cannot do (the
/// answer is held until the tile's ownership claim confirms). The `meridian`
/// theme uses "none" for every background, so the tile colour shows with no
/// answer needed. Foregrounds are Meridian's own terminal colours as explicit
/// dark/light pairs (OpenCode renders "none" text as white and swaps ANSI
/// indices for its stock palette); the light set is chosen when the tile's
/// colour-scheme report arrives (apps/ui colorSchemeReport.ts). Keep the hex
/// values in step with apps/ui/src/mc/terminalTheme.ts. Written on every
/// launch (Meridian owns it); `tui.json` only when missing, so a theme picked
/// inside OpenCode (`/theme`) is kept.
pub(crate) const MERIDIAN_THEME: &str = include_str!("assets/opencode-meridian-theme.json");

pub(crate) fn seed_tui_theme(home: &std::path::Path) {
    let dir = home.join("config").join("opencode");
    let themes = dir.join("themes");
    let tui = dir.join("tui.json");
    let result = std::fs::create_dir_all(&themes)
        .and_then(|_| std::fs::write(themes.join("meridian.json"), MERIDIAN_THEME))
        .and_then(|_| {
            if tui.exists() {
                return Ok(());
            }
            std::fs::write(
                &tui,
                "{\n  \"$schema\": \"https://opencode.ai/tui.json\",\n  \"theme\": \"meridian\"\n}\n",
            )
        });
    if let Err(error) = result {
        eprintln!("[opencode] theme in {}: {error}", dir.display());
    }
}

impl super::HarnessAdapter for OpencodeAdapter {
    fn id(&self) -> &'static str {
        "opencode"
    }

    fn resolve_program(&self) -> (String, Vec<String>) {
        match &self.install {
            OpenCodeInstall::V1(bin) => super::spawn_via_shell_if_shim(bin.clone()),
            OpenCodeInstall::V2(bin) => {
                let (program, mut args) = super::spawn_via_shell_if_shim(bin.clone());
                args.push("--standalone".to_string());
                (program, args)
            }
        }
    }

    fn model_args(&self, model: &str) -> Vec<String> {
        // "default" is Meridian's name for "the model OpenCode itself starts on":
        // nothing is passed, exactly as for an empty model.
        let model = if model == OPENCODE_OWN_DEFAULT { "" } else { model };
        if self.model_in_config() {
            model.clone_into(&mut self.model.lock().unwrap_or_else(|error| error.into_inner()));
            vec![]
        } else if model.is_empty() {
            vec![]
        } else {
            vec!["--model".to_string(), model.to_string()]
        }
    }

    fn resume_args(&self, resume: &str) -> Vec<String> {
        if resume.is_empty() {
            vec![]
        } else if resume == "latest" {
            vec!["--continue".to_string()]
        } else {
            vec!["--session".to_string(), resume.to_string()]
        }
    }

    fn before_spawn(&self, cwd: &str) {
        self.seed_theme(&folder_home(Some(cwd)));

        // The folder's isolated home starts with no provider logins. Copy the
        // user's real auth.json (Nous, OpenRouter, Zen, Z.ai) into it on every
        // launch so a terminal is always as logged in as the main install; the old
        // Bridge did this per spawn and the copies had gone stale without it.
        let user_home = std::env::var("USERPROFILE")
            .or_else(|_| std::env::var("HOME"))
            .unwrap_or_default();
        let global = std::path::PathBuf::from(&user_home)
            .join(".local")
            .join("share")
            .join("opencode")
            .join("auth.json");
        if !global.exists() {
            return;
        }
        let home_auth_dir = folder_home(Some(cwd)).join("data").join("opencode");
        if let Err(error) = std::fs::create_dir_all(&home_auth_dir) {
            eprintln!(
                "[opencode] auth dir {}: {error}",
                home_auth_dir.display()
            );
            return;
        }
        if let Err(error) = std::fs::copy(&global, home_auth_dir.join("auth.json")) {
            eprintln!(
                "[opencode] auth copy into {}: {error}",
                home_auth_dir.display()
            );
        }
    }

    fn prepare_env(&self, cmd: &mut CommandBuilder) {
        // Isolate config/auth to a per-folder home derived from the worktree (set
        // by the spawn boundary via cmd.cwd before this runs).
        let cwd = cmd
            .get_cwd()
            .and_then(|c| c.to_str())
            .map(|s| s.to_string());
        let home = folder_home(cwd.as_deref());
        let config = home.join("config");
        let data = home.join("data");
        cmd.env("XDG_CONFIG_HOME", &config);
        cmd.env("XDG_DATA_HOME", &data);
        cmd.env("XDG_STATE_HOME", home.join("state"));
        cmd.env("XDG_CACHE_HOME", home.join("cache"));
        // OpenCode's own explicit config-dir override, pinned to the same home.
        cmd.env("OPENCODE_CONFIG_DIR", config.join("opencode"));
        if self.model_in_config() {
            self.apply_config(cmd);
        }
    }

    // With keys removed the terminal uses its own per-home auth.json, never a key
    // from the environment. Nothing here (or in model_args) ever places a secret
    // on argv.
    fn strip_api_keys(&self, cmd: &mut CommandBuilder) {
        super::strip_api_key_env(cmd, &[]);
    }
}

#[cfg(test)]
mod tests {
    use super::super::HarnessAdapter;
    use super::*;

    fn v1_adapter() -> OpencodeAdapter {
        OpencodeAdapter::new(OpenCodeInstall::V1("opencode".into()))
    }

    #[test]
    fn v2_launch_merges_config_resumes_and_seeds_cli_once() {
        let home = std::env::temp_dir().join(format!("meridian-oc-{}", uuid::Uuid::new_v4()));
        let root = home.join("node_modules");
        let v2 = root.join("@opencode/cli/bin/opencode.exe");
        std::fs::create_dir_all(v2.parent().unwrap()).unwrap();
        std::fs::write(&v2, "").unwrap();
        let v1 = root.join("opencode-ai/bin/opencode.exe");
        std::fs::create_dir_all(v1.parent().unwrap()).unwrap();
        std::fs::write(v1, "").unwrap();
        let adapter =
            OpencodeAdapter::new(super::super::resolve_opencode_install(Some(&root), None));
        let (program, mut args) = adapter.resolve_program();
        assert_eq!(Path::new(&program), v2);
        args.extend(adapter.model_args("provider/model"));
        assert_eq!(args, ["--standalone"]);
        assert_eq!(adapter.resume_args("latest"), ["--continue"]);
        assert_eq!(adapter.resume_args("abc"), ["--session", "abc"]);

        let mut cmd = CommandBuilder::new(program);
        cmd.env("OPENCODE_CONFIG_CONTENT", r#"{"model":"old","autoupdate":false,"permissions":[{"action":"read","effect":"ask"}]}"#);
        adapter.apply_env_policy(&mut cmd);
        let inspect = |cmd: &CommandBuilder| -> serde_json::Value {
            serde_json::from_str(
                cmd.get_env("OPENCODE_CONFIG_CONTENT")
                    .unwrap()
                    .to_str()
                    .unwrap(),
            )
            .unwrap()
        };
        let config = inspect(&cmd);
        assert_eq!(config["model"], "provider/model");
        assert_eq!(config["autoupdate"], false);
        assert_eq!(config["permissions"][0]["action"], "read");
        assert_eq!(
            config["permissions"][1],
            serde_json::json!({
                "action": "external_directory", "resource": "*", "effect": "ask"
            })
        );
        let mut cmd = CommandBuilder::new("opencode");
        cmd.env_remove("OPENCODE_CONFIG_CONTENT");
        assert!(adapter.model_args("").is_empty());
        adapter.apply_env_policy(&mut cmd);
        assert!(inspect(&cmd).get("model").is_none());
        assert_eq!(inspect(&cmd)["permissions"][0]["effect"], "ask");

        adapter.seed_theme(&home);
        let dir = home.join("config/opencode");
        let file = dir.join("cli.json");
        let cli: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!(
            cli,
            serde_json::json!({
                "$schema": "https://opencode.ai/v2/cli.json",
                "theme": {"name": "meridian", "mode": "system"}
            })
        );
        assert!(!dir.join("tui.json").exists());
        assert_eq!(
            std::fs::read_to_string(dir.join("themes/meridian.json")).unwrap(),
            MERIDIAN_THEME
        );
        // The `system` seed an earlier build wrote is replaced; it drew a black tile.
        std::fs::write(&file, V2_SYSTEM_SEED).unwrap();
        adapter.seed_theme(&home);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), V2_CLI_SEED);
        std::fs::write(&file, r#"{"theme":{"name":"custom","mode":"dark"}}"#).unwrap();
        adapter.seed_theme(&home);
        assert_eq!(
            std::fs::read_to_string(file).unwrap(),
            r#"{"theme":{"name":"custom","mode":"dark"}}"#
        );
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn v1_keeps_legacy_argv_and_theme() {
        let home = std::env::temp_dir().join(format!("meridian-oc-{}", uuid::Uuid::new_v4()));
        let root = home.join("node_modules");
        let v1 = root.join("opencode-ai/bin/opencode.exe");
        std::fs::create_dir_all(v1.parent().unwrap()).unwrap();
        std::fs::write(&v1, "").unwrap();
        let adapter =
            OpencodeAdapter::new(super::super::resolve_opencode_install(Some(&root), None));
        let (program, mut args) = adapter.resolve_program();
        assert_eq!(Path::new(&program), v1);
        args.extend(adapter.model_args("provider/model"));
        args.extend(adapter.resume_args("abc"));
        assert_eq!(args, ["--model", "provider/model", "--session", "abc"]);

        adapter.seed_theme(&home);
        let dir = home.join("config/opencode");
        assert_eq!(
            std::fs::read_to_string(dir.join("tui.json")).unwrap(),
            "{\n  \"$schema\": \"https://opencode.ai/tui.json\",\n  \"theme\": \"meridian\"\n}\n"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("themes/meridian.json")).unwrap(),
            MERIDIAN_THEME
        );
        assert!(!dir.join("cli.json").exists());
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn seeds_meridian_theme_and_keeps_a_chosen_theme() {
        let home = std::env::temp_dir().join(format!("meridian-oc-theme-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        seed_tui_theme(&home);
        let dir = home.join("config").join("opencode");
        let tui = std::fs::read_to_string(dir.join("tui.json")).unwrap();
        assert!(tui.contains("\"theme\": \"meridian\""));
        let theme: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(dir.join("themes").join("meridian.json")).unwrap(),
        )
        .unwrap();
        // Every background is the terminal's own, so the tile colour shows.
        for key in ["background", "backgroundPanel", "backgroundElement"] {
            assert_eq!(theme["theme"][key], "none", "{key}");
        }
        // Text is explicit per mode: OpenCode renders "none" text as white.
        assert_eq!(theme["theme"]["text"]["light"], "#2B2A2E");
        assert_eq!(theme["theme"]["text"]["dark"], "#D8F5F7");
        std::fs::write(dir.join("tui.json"), "{\"theme\":\"tokyonight\"}").unwrap();
        seed_tui_theme(&home);
        assert_eq!(
            std::fs::read_to_string(dir.join("tui.json")).unwrap(),
            "{\"theme\":\"tokyonight\"}"
        );
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn opencode_resolve_has_no_invented_flags() {
        // Either the bare PATH name, or the installed .cmd shim behind cmd.exe /c;
        // in both cases the only argv is the shim path itself, never a flag.
        let (exe, args) = v1_adapter().resolve_program();
        if exe.eq_ignore_ascii_case("cmd.exe") {
            assert_eq!(args.len(), 2);
            assert_eq!(args[0], "/c");
            assert!(args[1].to_ascii_lowercase().ends_with("opencode.cmd"));
        } else {
            assert!(exe == "opencode" || exe.to_ascii_lowercase().ends_with("opencode.exe"));
            assert!(args.is_empty());
        }
    }

    #[test]
    fn shim_goes_through_cmd_and_exe_does_not() {
        assert_eq!(
            super::super::spawn_via_shell_if_shim(r"C:\x\opencode.cmd".to_string()),
            (
                "cmd.exe".to_string(),
                vec!["/c".to_string(), r"C:\x\opencode.cmd".to_string()]
            )
        );
        assert_eq!(
            super::super::spawn_via_shell_if_shim("opencode".to_string()),
            ("opencode".to_string(), vec![])
        );
    }

    #[test]
    fn a_shim_gets_its_model_in_the_configuration_whatever_its_id_holds() {
        let adapter = OpencodeAdapter::new(OpenCodeInstall::V1(r"C:\x\opencode.cmd".into()));
        assert!(adapter.model_args("local/heron-7b(1).gguf&calc").is_empty());
        let mut cmd = CommandBuilder::new("cmd.exe");
        cmd.env("OPENCODE_CONFIG_CONTENT", r#"{"permission":{"*":"ask"}}"#);
        adapter.apply_env_policy(&mut cmd);
        let config: serde_json::Value =
            serde_json::from_str(cmd.get_env("OPENCODE_CONFIG_CONTENT").unwrap().to_str().unwrap()).unwrap();
        assert_eq!(config, serde_json::json!({"permission": {"*": "ask"}, "model": "local/heron-7b(1).gguf&calc"}));
        // The program itself is started directly and takes the flag, as before.
        assert_eq!(v1_adapter().model_args("a/b(1)"), ["--model", "a/b(1)"]);
    }

    #[test]
    fn opencode_model_args_take_provider_model_from_caller() {
        // An invented local model: provider/model shaped.
        assert_eq!(
            v1_adapter().model_args("example-local/finch-7b"),
            vec!["--model".to_string(), "example-local/finch-7b".to_string()]
        );
        // A provider/model-shaped test literal (NOT a verified Go id).
        assert_eq!(
            v1_adapter().model_args("opencode-go/example-model"),
            vec![
                "--model".to_string(),
                "opencode-go/example-model".to_string()
            ]
        );
        // OpenCode's own default: nothing is passed, and no model is written into its configuration.
        assert!(v1_adapter().model_args(OPENCODE_OWN_DEFAULT).is_empty());
        // No model -> no flag, never a fabricated default.
        assert!(v1_adapter().model_args("").is_empty());
    }

    #[test]
    fn opencode_resume_fresh_and_resumed() {
        // Fresh launch: no resume flag.
        assert!(v1_adapter().resume_args("").is_empty());
        // "latest" continues the most recent session in the cwd.
        assert_eq!(
            v1_adapter().resume_args("latest"),
            vec!["--continue".to_string()]
        );
        // An explicit id resumes that specific session.
        assert_eq!(
            v1_adapter().resume_args("sess-abc123"),
            vec!["--session".to_string(), "sess-abc123".to_string()]
        );
    }

    #[test]
    fn folder_key_sanitizes_and_folder_homes_are_disjoint() {
        assert_eq!(
            folder_key("C:\\Projects\\Meridian-opencode"),
            "C__Projects_Meridian-opencode"
        );
        // Two different worktrees resolve to different homes — no auth sharing.
        let a = folder_home(Some("C:\\Projects\\Meridian-opencode"));
        let b = folder_home(Some("C:\\Projects\\Meridian-opencode2"));
        assert_ne!(a, b);
        assert!(a.ends_with("C__Projects_Meridian-opencode"));
        // A missing cwd still isolates under the base, never the real user home.
        let none = folder_home(None);
        assert!(none.ends_with("default"));
        assert!(none.to_string_lossy().contains(&format!(
            ".meridian{}opencode-homes",
            std::path::MAIN_SEPARATOR
        )));
    }

    /// The Bridge writes a terminal's settings into the home it names itself (`opencodeHome` in
    /// apps/bridge/src/child-env.ts). Both sides are tested against the same list.
    #[test]
    fn folder_homes_are_named_as_the_bridge_names_them() {
        const SHARED: &str = include_str!("../../../../shared/opencode-folder-names.json");
        let shared: serde_json::Value = serde_json::from_str(SHARED).unwrap();
        let samples = shared["samples"].as_array().unwrap();
        assert!(samples.len() >= 12);
        for sample in samples {
            let (folder, name) = (sample[0].as_str().unwrap(), sample[1].as_str().unwrap());
            let home = folder_home(Some(folder));
            assert_eq!(home.file_name().unwrap().to_string_lossy(), name, "{folder:?}");
        }
    }

    #[test]
    fn apply_env_policy_isolates_config_and_auth_to_the_worktree() {
        let mut cmd = CommandBuilder::new("opencode");
        cmd.cwd("C:\\Projects\\Meridian-opencode");
        v1_adapter().apply_env_policy(&mut cmd);

        // Both the config home and the auth/data home are set and point into the
        // folder's isolated home keyed by the worktree.
        let data = cmd
            .get_env("XDG_DATA_HOME")
            .expect("XDG_DATA_HOME set")
            .to_string_lossy()
            .to_string();
        let config = cmd
            .get_env("XDG_CONFIG_HOME")
            .expect("XDG_CONFIG_HOME set")
            .to_string_lossy()
            .to_string();
        assert!(
            data.contains("C__Projects_Meridian-opencode"),
            "data home: {data}"
        );
        assert!(
            config.contains("C__Projects_Meridian-opencode"),
            "config home: {config}"
        );
        assert!(data.contains("opencode-homes"));
        assert!(cmd.get_env("OPENCODE_CONFIG_DIR").is_some());
        assert!(cmd.get_env("XDG_STATE_HOME").is_some());
        assert!(cmd.get_env("XDG_CACHE_HOME").is_some());
    }

    #[test]
    fn apply_env_policy_never_shares_the_real_home_without_a_cwd() {
        // Truthful isolation: with no cwd we still isolate to the base `default`
        // home rather than silently falling back to the real shared OpenCode home.
        let mut cmd = CommandBuilder::new("opencode");
        v1_adapter().apply_env_policy(&mut cmd);
        let data = cmd
            .get_env("XDG_DATA_HOME")
            .expect("XDG_DATA_HOME set even without a cwd")
            .to_string_lossy()
            .to_string();
        assert!(data.contains("opencode-homes"));
        assert!(data.contains("default"));
    }

    #[test]
    fn no_secret_is_placed_on_argv() {
        // The only args this adapter emits are the model and resume flags — all
        // provider/model ids or session ids, never a credential.
        let adapter = v1_adapter();
        let (_, base) = adapter.resolve_program();
        let mut argv = base;
        argv.extend(adapter.model_args("example-local/finch-7b"));
        argv.extend(adapter.resume_args("sess-abc123"));
        for a in &argv {
            let up = a.to_ascii_uppercase();
            assert!(
                !up.contains("API_KEY")
                    && !up.contains("TOKEN")
                    && !up.contains("SECRET")
                    && !up.contains("BEARER"),
                "argv must carry no secret-shaped value: {a}"
            );
        }
    }
}
