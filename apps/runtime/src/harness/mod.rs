//! Harness-adapter registry for launch arguments, environments, and preparation.

use std::path::{Path, PathBuf};

use portable_pty::CommandBuilder;

pub mod antigravity;
pub mod claude;
pub mod cmd;
pub mod codex;
pub mod copilot;
pub mod grok;
pub mod muse;
pub mod opencode;

pub(crate) fn required_env_or_empty(harness: &str, var: &str) -> String {
    std::env::var(var).unwrap_or_else(|_| {
        eprintln!("[harness:{harness}] missing required env var {var}; using empty fallback for executable path");
        String::new()
    })
}

/// One harness's full behavior. Optional methods default to "no special
/// behavior" so a trivial harness (cmd, a literal exe) implements only
/// `id` + `resolve_program`.
pub trait HarnessAdapter: Send + Sync {
    /// Stable harness key ("claude" | "codex" | "cmd" | "grok" | "antigravity").
    fn id(&self) -> &'static str;

    /// (exe, base args). Windows path resolution lives here.
    fn resolve_program(&self) -> (String, Vec<String>);

    /// Per-harness model flag. Empty `model` -> no flag.
    fn model_args(&self, model: &str) -> Vec<String> {
        let _ = model;
        vec![]
    }

    /// Per-harness effort flag. Empty `effort` -> no flag.
    fn effort_args(&self, effort: &str) -> Vec<String> {
        let _ = effort;
        vec![]
    }

    /// Args that put the spawn on a paid fast/priority lane, if the harness has
    /// one. `fast` is the user's global Fast toggle. Missing wire fields default
    /// to false at the spawn boundary so an older caller cannot opt into premium
    /// billing accidentally.
    fn fast_lane_args(&self, fast: bool) -> Vec<String> {
        let _ = fast;
        vec![]
    }

    /// Per-harness permission flag. Empty `permission_mode` -> no flag: the tool
    /// asks by its own rules. A harness with a no-prompt start emits its flag only
    /// for a mode `is_no_prompt_mode` accepts; the caller decides, never the adapter.
    fn permission_args(&self, permission_mode: &str) -> Vec<String> {
        let _ = permission_mode;
        vec![]
    }

    /// Per-harness resume flag. Empty `resume` -> no flag.
    fn resume_args(&self, resume: &str) -> Vec<String> {
        let _ = resume;
        vec![]
    }

    /// Extra spawn args that need the tile id (e.g. Claude's `--session-id`).
    fn extra_spawn_args(&self, tile_id: &str) -> Vec<String> {
        let _ = tile_id;
        vec![]
    }

    /// Environment work that does not depend on the key setting and always runs:
    /// session markers, per-folder homes, generated configuration.
    fn prepare_env(&self, cmd: &mut CommandBuilder) {
        let _ = cmd;
    }

    /// Remove API keys and tokens from the child's environment, so the CLI uses
    /// its own sign-in. Skipped when the person chose to pass keys on. The default
    /// removes nothing: a plain shell or a literal program keeps the environment
    /// it inherits, whatever the setting.
    fn strip_api_keys(&self, cmd: &mut CommandBuilder) {
        let _ = cmd;
    }

    /// The environment of a start with keys removed, which is the default.
    fn apply_env_policy(&self, cmd: &mut CommandBuilder) {
        self.prepare_env(cmd);
        self.strip_api_keys(cmd);
    }

    /// Filesystem preparation that must happen before the child starts, given
    /// the tile's working folder (e.g. OpenCode's per-folder auth copy). Errors
    /// are the adapter's to log; a failure here must not stop the spawn.
    fn before_spawn(&self, cwd: &str) {
        let _ = cwd;
    }
}

/// The `permission_mode` values that ask for a tool's no-prompt start. Anything
/// else, the empty string included, starts the tool asking by its own rules.
pub fn is_no_prompt_mode(permission_mode: &str) -> bool {
    matches!(permission_mode, "bypassPermissions" | "unrestricted" | "yolo")
}

/// Patterns in an uppercased env-var name that mark it as an API-key / secret.
/// Substring match — same idea as the Bridge's `cliChildEnvironment` catch-all.
const API_KEY_ENV_PATTERNS: &[&str] = &[
    "API_KEY",
    "APIKEY",
    "AUTH_TOKEN",
    "ACCESS_TOKEN",
    "SECRET",
    "_TOKEN",
    "BEARER",
    "PASSWORD",
    "PASSWD",
    "CREDENTIAL",
];

/// Pure decision: should this env var name be stripped from a harness spawn?
///
/// `keep` is a case-insensitive allow-list for subscription credentials that
/// must survive (e.g. `CLAUDE_CODE_OAUTH_TOKEN` contains `AUTH_TOKEN` and would
/// otherwise match the catch-all).
pub fn should_strip_env(name: &str, keep: &[&str]) -> bool {
    for allowed in keep {
        if name.eq_ignore_ascii_case(allowed) {
            return false;
        }
    }
    let upper = name.to_ascii_uppercase();
    API_KEY_ENV_PATTERNS.iter().any(|pat| upper.contains(pat))
}

/// Names in the command's merged environment: the inherited parent copy plus
/// anything the spawn added (the caller's env), less what was removed. Env
/// policies scan this, so a key that arrives only with the request is held to
/// the same rules as one inherited from the Runtime.
pub(crate) fn merged_env_names(cmd: &CommandBuilder) -> Vec<String> {
    cmd.iter_full_env_as_str()
        .map(|(k, _)| k.to_string())
        .collect()
}

/// Remove API-key-shaped env vars from a spawn so the CLI must use its
/// OAuth/subscription login. `keep` is an explicit allow-list of vars that are
/// themselves subscription credentials and MUST survive.
pub fn strip_api_key_env(cmd: &mut CommandBuilder, keep: &[&str]) {
    for k in merged_env_names(cmd) {
        if should_strip_env(&k, keep) {
            cmd.env_remove(&k);
        }
    }
}

/// Fallback for an unknown program name: treat it as a literal exe on PATH
/// (preserves the historic `resolve_program` "other => literal" behavior).
pub struct LiteralAdapter(pub String);

impl HarnessAdapter for LiteralAdapter {
    fn id(&self) -> &'static str {
        "literal"
    }
    fn resolve_program(&self) -> (String, Vec<String>) {
        (self.0.clone(), vec![])
    }
}

/// CLI ids the daemon may spawn. Plain shells have their own fixed executable table.
const KNOWN_CLI_HARNESSES: &[&str] = &[
    "claude",
    "codex",
    "grok",
    "antigravity",
    "copilot",
    "opencode",
    "muse",
];

pub(crate) enum OpenCodeInstall {
    V1(String),
    V2(String),
}

/// Shared with the model-list handler, which only needs the program path.
pub fn resolve_opencode_bin() -> String {
    match installed_opencode() {
        OpenCodeInstall::V1(bin) | OpenCodeInstall::V2(bin) => bin,
    }
}

/// Where OpenCode is looked for, in order. OpenCode is installed in different
/// places on different computers, so no single folder is assumed:
/// 1. npm's global folder for the user (`%APPDATA%\npm`), where
///    `npm install -g opencode-ai` puts it;
/// 2. every folder on `PATH`, as an npm prefix (`<folder>\node_modules`) and as
///    a folder holding the program itself;
/// 3. OpenCode's own installer folder (`%USERPROFILE%\.opencode\bin`);
/// 4. a Node tree under `%LOCALAPPDATA%` that earlier setups installed OpenCode
///    into, kept last so those installs keep starting.
struct OpenCodeSearch {
    /// `node_modules` folders that may hold an OpenCode package.
    roots: Vec<PathBuf>,
    /// Folders that may hold `opencode.exe` or `opencode.cmd` directly.
    program_dirs: Vec<PathBuf>,
}

fn opencode_search(env: &dyn Fn(&str) -> Option<std::ffi::OsString>) -> OpenCodeSearch {
    let mut roots = Vec::new();
    let mut program_dirs = Vec::new();
    if let Some(appdata) = env("APPDATA") {
        roots.push(PathBuf::from(appdata).join("npm").join("node_modules"));
    }
    if let Some(path) = env("PATH") {
        for dir in std::env::split_paths(&path) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            roots.push(dir.join("node_modules"));
            program_dirs.push(dir);
        }
    }
    if let Some(home) = env("USERPROFILE") {
        program_dirs.push(PathBuf::from(home).join(".opencode").join("bin"));
    }
    if let Some(local) = env("LOCALAPPDATA") {
        roots.push(
            PathBuf::from(local)
                .join("hermes")
                .join("node")
                .join("node_modules"),
        );
    }
    OpenCodeSearch { roots, program_dirs }
}

fn installed_opencode() -> OpenCodeInstall {
    let search = opencode_search(&|name| std::env::var_os(name));
    let override_bin = std::env::var("OPENCODE_BIN").ok();
    resolve_opencode_search(&search, override_bin.as_deref())
}

/// An OpenCode package under one `node_modules` folder, if it holds one.
fn opencode_in_root(root: &Path) -> Option<OpenCodeInstall> {
    // Use the package's own command, which remains unambiguous while both
    // packages coexist and avoids cmd.exe's worktree-path quoting issues.
    let v2 = root
        .join("@opencode")
        .join("cli")
        .join("bin")
        .join("opencode.exe");
    if v2.is_file() {
        return Some(OpenCodeInstall::V2(v2.to_string_lossy().into_owned()));
    }
    for package in ["opencode-ai", "opencode-windows-x64"] {
        let bin = root.join(package).join("bin").join("opencode.exe");
        if bin.exists() {
            return Some(OpenCodeInstall::V1(bin.to_string_lossy().into_owned()));
        }
    }
    let shim = root.join(".bin").join("opencode.cmd");
    if shim.exists() {
        return Some(OpenCodeInstall::V1(shim.to_string_lossy().into_owned()));
    }
    None
}

fn opencode_override(override_bin: Option<&str>) -> Option<OpenCodeInstall> {
    let bin = override_bin.filter(|bin| !bin.trim().is_empty())?;
    let path = bin.replace('\\', "/").to_ascii_lowercase();
    if path.contains("/node_modules/@opencode/cli/") {
        return Some(OpenCodeInstall::V2(bin.to_owned()));
    }
    Some(OpenCodeInstall::V1(bin.to_owned()))
}

fn resolve_opencode_search(search: &OpenCodeSearch, override_bin: Option<&str>) -> OpenCodeInstall {
    if let Some(install) = opencode_override(override_bin) {
        return install;
    }
    if let Some(install) = search.roots.iter().find_map(|root| opencode_in_root(root)) {
        return install;
    }
    // A program that is not an npm package: the full path is returned, so a
    // `.cmd` is run through cmd.exe and is not handed to CreateProcess by name.
    for dir in &search.program_dirs {
        for name in ["opencode.exe", "opencode.cmd"] {
            let program = dir.join(name);
            if program.is_file() {
                return OpenCodeInstall::V1(program.to_string_lossy().into_owned());
            }
        }
    }
    OpenCodeInstall::V1("opencode".to_string())
}

/// One `node_modules` folder and the override: the single-folder form the adapter tests use.
#[cfg(test)]
fn resolve_opencode_install(root: Option<&Path>, override_bin: Option<&str>) -> OpenCodeInstall {
    let search = OpenCodeSearch {
        roots: root.map(Path::to_path_buf).into_iter().collect(),
        program_dirs: Vec::new(),
    };
    resolve_opencode_search(&search, override_bin)
}

pub(crate) fn is_shim(bin: &str) -> bool {
    let lower = bin.to_ascii_lowercase();
    lower.ends_with(".cmd") || lower.ends_with(".bat")
}

/// `cmd.exe /c` reads its whole command line as a command of its own, and quoting
/// does not stop it: an argument with `&` or `%` in it runs or expands something.
/// So a start through a shim is refused when anything after the shim's path could
/// be more than a plain word. A program started directly is not affected.
pub fn refuse_shell_text(exe: &str, args: &[String]) -> Result<(), String> {
    if exe != "cmd.exe" || args.first().map(String::as_str) != Some("/c") {
        return Ok(());
    }
    let plain = |arg: &String| arg.chars().all(|c| c.is_alphanumeric() || "-_./:\\@+~=,".contains(c));
    match args.iter().skip(2).find(|arg| !plain(arg)) {
        None => Ok(()),
        Some(arg) => Err(format!(
            "\"{}\" cannot be passed to a program that is installed as a .cmd file",
            arg.chars().take(120).filter(|c| !c.is_control()).collect::<String>()
        )),
    }
}

/// A `.cmd`/`.bat` shim cannot be handed to CreateProcess as the program; run
/// it through `cmd.exe /c`. Anything else is spawned directly.
pub fn spawn_via_shell_if_shim(bin: String) -> (String, Vec<String>) {
    if is_shim(&bin) {
        ("cmd.exe".to_string(), vec!["/c".to_string(), bin])
    } else {
        (bin, vec![])
    }
}

pub fn is_known_harness(id: &str) -> bool {
    KNOWN_CLI_HARNESSES.contains(&id) || cmd::shell_for(id).is_some()
}

/// The registry: map a harness id to its adapter. Unknown -> literal passthrough.
pub fn adapter_for(id: &str) -> Box<dyn HarnessAdapter> {
    if let Some(shell) = cmd::shell_for(id) {
        return Box::new(shell);
    }
    match id {
        "claude" => Box::new(claude::ClaudeAdapter),
        "codex" => Box::new(codex::CodexAdapter),
        "grok" => Box::new(grok::GrokAdapter),
        "antigravity" => Box::new(antigravity::AntigravityAdapter),
        "copilot" => Box::new(copilot::CopilotAdapter),
        "opencode" => Box::new(opencode::OpencodeAdapter::new(installed_opencode())),
        "muse" => Box::new(muse::MuseAdapter),
        other => Box::new(LiteralAdapter(other.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_maps_ids_and_falls_back_to_literal() {
        assert_eq!(adapter_for("claude").id(), "claude");
        assert_eq!(adapter_for("codex").id(), "codex");
        assert_eq!(adapter_for("cmd").id(), "cmd");
        assert_eq!(adapter_for("grok").id(), "grok");
        assert_eq!(adapter_for("antigravity").id(), "antigravity");
        assert_eq!(adapter_for("opencode").id(), "opencode");
        assert_eq!(adapter_for("muse").id(), "muse");
        assert!(is_known_harness("muse"));

        // unknown name -> literal passthrough exe, no args
        let (exe, args) = adapter_for("unlisted").resolve_program();
        assert_eq!(exe, "unlisted");
        assert!(args.is_empty());
        assert_eq!(adapter_for("unlisted").id(), "literal");
    }

    fn opencode_fixture(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("meridian-oc-search-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn touch(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "").unwrap();
    }

    fn program(install: OpenCodeInstall) -> (PathBuf, bool) {
        match install {
            OpenCodeInstall::V1(bin) => (PathBuf::from(bin), false),
            OpenCodeInstall::V2(bin) => (PathBuf::from(bin), true),
        }
    }

    #[test]
    fn opencode_is_looked_for_in_the_usual_places_before_the_earlier_one() {
        let dir = opencode_fixture("order");
        let (appdata, local, home) = (dir.join("Roaming"), dir.join("Local"), dir.join("home"));
        let on_path = dir.join("tools");
        let path = std::env::join_paths([dir.join("empty"), on_path.clone()]).unwrap();
        let env = |name: &str| -> Option<std::ffi::OsString> {
            match name {
                "APPDATA" => Some(appdata.clone().into()),
                "LOCALAPPDATA" => Some(local.clone().into()),
                "USERPROFILE" => Some(home.clone().into()),
                "PATH" => Some(path.clone()),
                _ => None,
            }
        };
        let npm = appdata.join("npm/node_modules/opencode-ai/bin/opencode.exe");
        let path_npm = on_path.join("node_modules/@opencode/cli/bin/opencode.exe");
        let path_cmd = on_path.join("opencode.cmd");
        let installer = home.join(".opencode/bin/opencode.exe");
        let earlier = local.join("hermes/node/node_modules/opencode-ai/bin/opencode.exe");

        // Nothing installed anywhere: the bare name, as before.
        let found = |over: Option<&str>| program(resolve_opencode_search(&opencode_search(&env), over));
        assert_eq!(found(None), (PathBuf::from("opencode"), false));

        // Only the earlier location: an install from before still starts.
        touch(&earlier);
        assert_eq!(found(None), (earlier.clone(), false));
        // OpenCode's own installer folder is a usual place and comes before it.
        touch(&installer);
        assert_eq!(found(None), (earlier.clone(), false), "a package in any npm folder wins over a bare program");
        std::fs::remove_file(&earlier).unwrap();
        assert_eq!(found(None), (installer.clone(), false));
        // A `.cmd` on PATH is returned by its full path, never by bare name.
        touch(&path_cmd);
        assert_eq!(found(None), (path_cmd.clone(), false));
        assert_eq!(spawn_via_shell_if_shim(path_cmd.to_string_lossy().into_owned()).0, "cmd.exe");
        // An npm prefix on PATH, then npm's own global folder, each ahead of what came before.
        touch(&earlier);
        touch(&path_npm);
        assert_eq!(found(None), (path_npm.clone(), true));
        touch(&npm);
        assert_eq!(found(None), (npm.clone(), false));
        // The override still wins over everything.
        assert_eq!(found(Some("D:\\tools\\opencode.exe")), (PathBuf::from("D:\\tools\\opencode.exe"), false));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn is_known_harness_allowlist() {
        for id in KNOWN_CLI_HARNESSES {
            assert!(is_known_harness(id), "{id}");
        }
        assert!(!is_known_harness("unlisted"));
        assert!(!is_known_harness("calc.exe"));
        assert!(!is_known_harness(""));
    }

    #[test]
    fn optional_methods_default_to_no_behavior() {
        let lit = LiteralAdapter("x".to_string());
        assert!(lit.model_args("opus").is_empty());
        assert!(lit.fast_lane_args(true).is_empty());
        assert!(lit.fast_lane_args(false).is_empty());
        assert!(lit.effort_args("medium").is_empty());
        assert!(lit.permission_args("bypassPermissions").is_empty());
        assert!(is_no_prompt_mode("bypassPermissions"));
        for asks in ["", "default", "acceptEdits", "plan", "on-request"] {
            assert!(!is_no_prompt_mode(asks), "{asks} must not switch prompts off");
        }
        assert!(lit.resume_args("latest").is_empty());
        assert!(lit.extra_spawn_args("tile").is_empty());
    }

    #[test]
    fn required_env_falls_back_to_empty_when_missing() {
        let var = "MERIDIAN_TEST_MISSING_HARNESS_ENV_SHOULD_NOT_EXIST";
        std::env::remove_var(var);
        assert_eq!(required_env_or_empty("test", var), "");
    }

    #[test]
    fn should_strip_env_strips_api_key_shaped_names() {
        let empty: &[&str] = &[];
        for name in [
            "OPENAI_API_KEY",
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "GROK_API_KEY",
            "XAI_API_KEY",
            "AWS_SECRET_ACCESS_KEY",
            "CLIENTSECRET",
            "PGPASSWORD",
            "DB_PASSWD",
            "AZURE_CREDENTIALS",
        ] {
            assert!(should_strip_env(name, empty), "expected strip for {name}");
        }
    }

    #[test]
    fn should_strip_env_keeps_oauth_token_when_listed() {
        assert!(!should_strip_env(
            "CLAUDE_CODE_OAUTH_TOKEN",
            &["CLAUDE_CODE_OAUTH_TOKEN"]
        ));
        // keep-list is case-insensitive
        assert!(!should_strip_env(
            "claude_code_oauth_token",
            &["CLAUDE_CODE_OAUTH_TOKEN"]
        ));
    }

    #[test]
    fn should_strip_env_strips_oauth_token_without_keep() {
        // Proves the keep-list is what saves CLAUDE_CODE_OAUTH_TOKEN, not luck
        // (name contains AUTH_TOKEN / _TOKEN).
        assert!(should_strip_env("CLAUDE_CODE_OAUTH_TOKEN", &[]));
    }

    #[test]
    fn should_strip_env_leaves_ordinary_vars() {
        let empty: &[&str] = &[];
        for name in ["PATH", "HOME", "TERM", "USERPROFILE"] {
            assert!(
                !should_strip_env(name, empty),
                "must not strip ordinary var {name}"
            );
        }
    }

    #[test]
    fn should_strip_env_is_case_insensitive() {
        assert!(should_strip_env("openai_api_key", &[]));
        assert!(should_strip_env("OpenAi_Api_Key", &[]));
    }
}
