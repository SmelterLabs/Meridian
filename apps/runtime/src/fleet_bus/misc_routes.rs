//! Route handlers for the external-app launcher, OpenCode models, daemon shutdown, fleet manifest and folder picker.

#[allow(unused_imports)]
use super::*;

#[derive(Deserialize)]
pub(super) struct ExternalAppRequest {
    app: String,
}

/// Hardcoded PowerShell that pops the native Windows folder chooser and writes
/// the chosen absolute path to stdout (empty on cancel). It is a fixed constant:
/// NO caller-supplied text is ever interpolated, so `/dialog/pick-folder` cannot
/// be turned into arbitrary script/command execution.
///
/// The daemon is launched through the hidden `Meridian Termhost OneShot` task, so it
/// owns no console/foreground window. A `FolderBrowserDialog.ShowDialog()` with no
/// owner then opens behind Chrome (or on a non-visible surface) and blocks forever
/// on input the user never sees. The fix: create an invisible top-most owner form and
/// pass it to `ShowDialog($owner)` so the shell chooser is forced to the front of
/// the logged-in desktop even from an ownerless daemon.
pub(super) const PICK_FOLDER_PS: &str = "\
Add-Type -AssemblyName System.Windows.Forms; \
Add-Type -AssemblyName System.Drawing; \
$owner = New-Object System.Windows.Forms.Form; \
$owner.TopMost = $true; \
$owner.ShowInTaskbar = $false; \
$owner.Opacity = 0; \
$owner.Size = New-Object System.Drawing.Size(1, 1); \
$owner.StartPosition = 'CenterScreen'; \
$owner.Show(); \
$owner.Activate(); \
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog; \
$dlg.Description = 'Select a project folder'; \
$dlg.ShowNewFolderButton = $true; \
$result = $dlg.ShowDialog($owner); \
$owner.Close(); \
if ($result -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.SelectedPath) }";

/// Upper bound on the folder chooser. The top-most-owner fix means the dialog is
/// visible immediately and the user picks in seconds, so this only fires when Windows
/// genuinely cannot show or complete the chooser — turning an indefinite hang into
/// a visible, sanitized error. Generous enough never to bite a real folder hunt.
pub(super) const PICK_FOLDER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(180);

/// Result of a bounded child process: whether it exited cleanly plus its captured
/// streams. Distinct from `std::process::Output` so the timeout path can report a
/// killed process without fabricating an exit status.
pub(crate) struct BoundedOutput {
    pub(crate) success: bool,
    pub(crate) stdout: String,
    pub(crate) stderr: String,
}

/// Spawn `cmd`, wait up to `timeout`, and kill it if it overruns. stdout/stderr
/// are drained on dedicated threads so a chatty child can never deadlock against a
/// full pipe buffer while we wait. Ok = process finished within the bound; the
/// timeout is reported as an Err so the caller surfaces it instead of blocking.
pub(super) fn run_bounded_command(
    mut cmd: std::process::Command,
    timeout: std::time::Duration,
) -> Result<BoundedOutput, String> {
    use std::io::Read;
    use std::process::Stdio;

    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to launch folder picker: {e}"))?;

    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    let out_handle = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(mut p) = stdout_pipe.take() {
            let _ = p.read_to_string(&mut s);
        }
        s
    });
    let err_handle = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(mut p) = stderr_pipe.take() {
            let _ = p.read_to_string(&mut s);
        }
        s
    });

    let deadline = std::time::Instant::now() + timeout;
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    timed_out = true;
                    break None;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("folder picker failed: {e}"));
            }
        }
    };

    let stdout = out_handle.join().unwrap_or_default();
    let stderr = err_handle.join().unwrap_or_default();
    if timed_out {
        return Err("folder picker timed out".to_string());
    }
    let status = status.expect("status is set unless timed out");
    Ok(BoundedOutput {
        success: status.success(),
        stdout,
        stderr,
    })
}

/// Production folder chooser: run the fixed, top-most-owner PowerShell picker on an
/// STA thread, bounded by `PICK_FOLDER_TIMEOUT`. Ok(Some(path)) = chosen,
/// Ok(None) = cancelled, Err = launch/exec/timeout failure.
pub(super) fn native_folder_chooser() -> Result<Option<String>, String> {
    let mut cmd = std::process::Command::new("powershell.exe");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-Command",
        PICK_FOLDER_PS,
    ]);
    let output = run_bounded_command(cmd, PICK_FOLDER_TIMEOUT)?;
    if !output.success {
        let detail = output.stderr.trim();
        return Err(if detail.is_empty() {
            "folder picker exited with an error".to_string()
        } else {
            format!("folder picker failed: {detail}")
        });
    }
    let path = output.stdout.trim().to_string();
    Ok(if path.is_empty() { None } else { Some(path) })
}

/// Pure shaping for `/dialog/pick-folder`: map the injected chooser's result to
/// the stable `{ folder: string | null }` contract (500 `{error}` on failure).
/// Chooser is injected so tests never open an interactive dialog.
pub(super) fn pick_folder_with<F>(chooser: F) -> (u16, serde_json::Value)
where
    F: FnOnce() -> Result<Option<String>, String>,
{
    match chooser() {
        Ok(Some(folder)) => (200, json!({ "folder": folder })),
        Ok(None) => (200, json!({ "folder": null })),
        Err(err) => (500, json!({ "error": err })),
    }
}

pub(super) const OPENCODE_MODELS_CACHE_TTL: std::time::Duration = std::time::Duration::from_secs(60);

pub(crate) struct OpencodeModelsCache {
    pub(crate) expires_at: std::time::Instant,
    pub(crate) models: Vec<String>,
}

pub(super) static OPENCODE_MODELS_CACHE: std::sync::Mutex<Option<OpencodeModelsCache>> =
    std::sync::Mutex::new(None);

pub fn filter_opencode_models(raw: &str) -> Vec<String> {
    let mut models = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("opencode/") && !models.contains(&trimmed.to_string()) {
            models.push(trimmed.to_string());
        }
    }
    models
}

pub(crate) fn resolve_opencode_command() -> std::process::Command {
    if let Ok(cmd_override) = std::env::var("OPENCODE_BIN") {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let mut cmd = std::process::Command::new("cmd.exe");
            cmd.arg("/C")
                .arg(&cmd_override)
                .arg("models")
                .arg("--refresh");
            cmd.creation_flags(CREATE_NO_WINDOW);
            return cmd;
        }
        #[cfg(not(windows))]
        {
            let mut cmd = std::process::Command::new(&cmd_override);
            cmd.arg("models").arg("--refresh");
            return cmd;
        }
    }

    // One lookup shared with the tile spawn (harness::resolve_opencode_bin), so
    // the model list and the tiles can never disagree about which OpenCode runs.
    let bin = crate::harness::resolve_opencode_bin();

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut cmd = std::process::Command::new("cmd.exe");
        cmd.arg("/C").arg(&bin).arg("models").arg("--refresh");
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd
    }
    #[cfg(not(windows))]
    {
        let mut cmd = std::process::Command::new(&bin);
        cmd.arg("models").arg("--refresh");
        cmd
    }
}

pub(crate) fn handle_opencode_models_with_cache<F>(
    cache: &std::sync::Mutex<Option<OpencodeModelsCache>>,
    runner: F,
) -> (u16, String)
where
    F: FnOnce() -> Result<BoundedOutput, String>,
{
    let now = std::time::Instant::now();
    {
        let guard = cache.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(ref entry) = *guard {
            if now < entry.expires_at {
                return (
                    200,
                    json_response(json!({
                        "ok": true,
                        "models": entry.models,
                        "live": true,
                        "fallback": false,
                    })),
                );
            }
        }
    }

    match runner() {
        Ok(output) if output.success => {
            let models = filter_opencode_models(&output.stdout);
            {
                let mut guard = cache.lock().unwrap_or_else(|p| p.into_inner());
                *guard = Some(OpencodeModelsCache {
                    expires_at: now + OPENCODE_MODELS_CACHE_TTL,
                    models: models.clone(),
                });
            }
            (
                200,
                json_response(json!({
                    "ok": true,
                    "models": models,
                    "live": true,
                    "fallback": false,
                })),
            )
        }
        _ => {
            // The CLI could not be asked. No model is assumed to exist on this computer.
            let fallback_models: Vec<String> = Vec::new();
            (
                200,
                json_response(json!({
                    "ok": true,
                    "models": fallback_models,
                    "live": false,
                    "fallback": true,
                })),
            )
        }
    }
}

pub(crate) fn handle_opencode_models_with<F>(runner: F) -> (u16, String)
where
    F: FnOnce() -> Result<BoundedOutput, String>,
{
    handle_opencode_models_with_cache(&OPENCODE_MODELS_CACHE, runner)
}

pub(crate) fn handle_opencode_models() -> (u16, String) {
    handle_opencode_models_with(|| {
        let cmd = resolve_opencode_command();
        run_bounded_command(cmd, std::time::Duration::from_secs(5))
    })
}

pub(super) fn opencode_models() -> (u16, String, Effect) {
    let (status, body) = handle_opencode_models();
    (status, body, Effect::None)
}

/// Every process the Runtime's user can see, with its executable path and command line. A failure is answered
/// as one, never as an empty list: the caller must not read "could not look" as "nothing is running".
pub(super) fn host_processes() -> (u16, String, Effect) {
    match crate::host_processes::list() {
        Ok(processes) => (200, json_response(json!({ "processes": processes })), Effect::None),
        Err(error) => (500, json_response(json!({ "error": error })), Effect::None),
    }
}

/// The desktop apps installed on this computer: the rail shows a button for each and no others.
pub(super) fn external_apps_list() -> (u16, String, Effect) {
    let apps: Vec<serde_json::Value> = crate::external_apps::installed_apps()
        .into_iter()
        .map(|(id, name)| json!({ "id": id, "name": name }))
        .collect();
    (200, json_response(json!({ "apps": apps })), Effect::None)
}

pub(super) fn external_apps_open(body: &str) -> (u16, String, Effect) {
    let req = match serde_json::from_str::<ExternalAppRequest>(body) {
        Ok(req) => req,
        Err(_) => {
            return (
                400,
                json_response(json!({ "error": "bad json" })),
                Effect::None,
            )
        }
    };
    match crate::external_apps::launch_external_app(&req.app) {
        Ok(()) => (200, json_response(json!({ "ok": true })), Effect::None),
        Err(err) => (400, json_response(json!({ "error": err })), Effect::None),
    }
}

pub(super) fn daemon_shutdown(query: &str, sup: &PtySupervisor) -> (u16, String, Effect) {
    let force = query_value(query, "force") == Some("1");
    if !force {
        let now = crate::pty::now_ms();
        let busy_tiles: Vec<serde_json::Value> = sup
            .tile_infos()
            .into_iter()
            .filter(|t| is_busy_by_recency(now, t.last_output_ms))
            .map(|t| {
                json!({
                    "id": t.id,
                    "harness": t.harness,
                    "folder": t.folder,
                })
            })
            .collect();
        if !busy_tiles.is_empty() {
            return (
                409,
                json_response(json!({
                    "ok": false,
                    "error": "tiles busy",
                    "busy": busy_tiles,
                })),
                Effect::None,
            );
        }
    }
    (200, json_response(json!({ "ok": true })), Effect::Shutdown)
}

pub(super) fn fleet_manifest() -> (u16, String, Effect) {
    let entries = crate::pty::read_sessions_manifest();
    (200, json_response(json!(entries)), Effect::None)
}

pub(super) fn pick_folder(body: &str) -> (u16, String, Effect) {
    if !body.trim().is_empty() && serde_json::from_str::<serde_json::Value>(body).is_err() {
        return (
            400,
            json_response(json!({ "error": "bad json" })),
            Effect::None,
        );
    }
    let (status, payload) = pick_folder_with(native_folder_chooser);
    (status, json_response(payload), Effect::None)
}
