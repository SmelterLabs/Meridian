use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[derive(Debug, Clone, PartialEq, Eq)]
enum AppLaunch {
    Exe { path: PathBuf, proc_name: String },
    Store { aumid: String, proc_name: String },
}

impl AppLaunch {
    fn proc_name(&self) -> &str {
        match self {
            AppLaunch::Exe { proc_name, .. } | AppLaunch::Store { proc_name, .. } => proc_name,
        }
    }
}

fn resolve_app(app: &str, local_appdata: &str) -> Result<AppLaunch, String> {
    let local = PathBuf::from(local_appdata);
    match app.to_ascii_lowercase().as_str() {
        "antigravity" => Ok(AppLaunch::Exe {
            path: local
                .join("Programs")
                .join("antigravity")
                .join("Antigravity.exe"),
            proc_name: "Antigravity".to_string(),
        }),
        "claude" => Ok(AppLaunch::Exe {
            path: local.join("AnthropicClaude").join("claude.exe"),
            proc_name: "claude".to_string(),
        }),
        "codex" => Ok(AppLaunch::Store {
            aumid: "OpenAI.Codex_2p2nqsd0c76g0!App".to_string(),
            proc_name: "Codex".to_string(),
        }),
        "grok" => Ok(AppLaunch::Store {
            aumid: "Chrome._crx_ggjocahimgbfhghnlfcnjemagj".to_string(),
            proc_name: "Grok".to_string(),
        }),
        "cursor" => Ok(AppLaunch::Exe {
            path: local.join("Programs").join("cursor").join("Cursor.exe"),
            proc_name: "Cursor.exe".to_string(),
        }),
        _ => Err(format!("unknown external app: {app}")),
    }
}

pub fn open_external_app(app: String) -> Result<(), String> {
    launch_external_app(&app)
}

/// Launch (or focus) one of the known desktop apps.
///
/// Split out of the Tauri command so the daemon's HTTP twin can call it too: the
/// browser cockpit is production and a web page cannot launch a local app, but the
/// daemon runs on the same machine and can. `resolve_app`'s closed match on the app
/// NAME is the security boundary — no path, argv or cwd ever comes from the caller.
pub fn launch_external_app(app: &str) -> Result<(), String> {
    let local_appdata =
        std::env::var("LOCALAPPDATA").map_err(|_| "LOCALAPPDATA is not set".to_string())?;
    let spec = resolve_app(app, &local_appdata)?;

    if focus_existing_window(spec.proc_name()) {
        return Ok(());
    }

    match spec {
        AppLaunch::Exe { path, proc_name } => {
            if !path.exists() {
                return Err(format!(
                    "{proc_name} is not installed (expected at {})",
                    path.display()
                ));
            }
            // Launch with cwd = install dir, matching the app's own Start-Menu shortcut
            // (Antigravity's Electron shell fails a cold launch when spawned from a
            // foreign working directory).
            // No standard handles: the app outlives this Runtime, and an inherited
            // stdout is the Runtime's log, which the next Runtime start must open.
            let mut cmd = Command::new(&path);
            cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
            if let Some(dir) = path.parent() {
                cmd.current_dir(dir);
            }
            cmd.spawn()
                .map(|_| ())
                .map_err(|e| format!("failed to launch {proc_name}: {e}"))
        }
        AppLaunch::Store { aumid, proc_name } => Command::new("explorer.exe")
            .arg(format!("shell:AppsFolder\\{aumid}"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("failed to launch {proc_name}: {e}")),
    }
}

#[cfg(windows)]
fn focus_existing_window(proc_name: &str) -> bool {
    use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM};
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowThreadProcessId, IsWindowVisible, SetForegroundWindow, ShowWindow,
        SW_RESTORE,
    };
    use windows_core::{BOOL, PWSTR};

    struct Search {
        target: String,
        found: HWND,
    }

    unsafe extern "system" fn enum_window(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let search = unsafe { &mut *(lparam.0 as *mut Search) };
        if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
            return true.into();
        }

        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
        if pid == 0 {
            return true.into();
        }

        if process_image_stem(pid).is_some_and(|stem| stem.eq_ignore_ascii_case(&search.target)) {
            search.found = hwnd;
            return false.into();
        }

        true.into()
    }

    unsafe fn process_image_stem(pid: u32) -> Option<String> {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()? };
        let mut buffer = vec![0u16; 32768];
        let mut size = buffer.len() as u32;
        let result = unsafe {
            QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(buffer.as_mut_ptr()),
                &mut size,
            )
        };
        let _ = unsafe { CloseHandle(handle) };
        result.ok()?;

        let image = String::from_utf16_lossy(&buffer[..size as usize]);
        Path::new(&image)
            .file_stem()
            .and_then(|name| name.to_str())
            .map(|name| name.to_string())
    }

    let mut search = Search {
        target: proc_name.trim_end_matches(".exe").to_string(),
        found: HWND::default(),
    };

    let _ = unsafe { EnumWindows(Some(enum_window), LPARAM(&mut search as *mut _ as isize)) };
    if search.found.is_invalid() {
        return false;
    }

    unsafe {
        let _ = ShowWindow(search.found, SW_RESTORE);
        let _ = SetForegroundWindow(search.found);
    }
    true
}

#[cfg(not(windows))]
fn focus_existing_window(_proc_name: &str) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_codex_store_aumid() {
        assert_eq!(
            resolve_app("codex", r"C:\x"),
            Ok(AppLaunch::Store {
                aumid: "OpenAI.Codex_2p2nqsd0c76g0!App".to_string(),
                proc_name: "Codex".to_string(),
            })
        );
    }

    #[test]
    fn resolve_grok_store_aumid() {
        assert_eq!(
            resolve_app("grok", r"C:\x"),
            Ok(AppLaunch::Store {
                aumid: "Chrome._crx_ggjocahimgbfhghnlfcnjemagj".to_string(),
                proc_name: "Grok".to_string(),
            })
        );
    }

    #[test]
    fn resolve_antigravity_exe_path() {
        let resolved = resolve_app("antigravity", r"C:\x").unwrap();
        match resolved {
            AppLaunch::Exe { path, proc_name } => {
                assert_eq!(proc_name, "Antigravity");
                assert!(path.ends_with(r"Programs\antigravity\Antigravity.exe"));
            }
            AppLaunch::Store { .. } => panic!("expected exe launch"),
        }
    }

    #[test]
    fn resolve_claude_exe_path() {
        let resolved = resolve_app("claude", r"C:\x").unwrap();
        match resolved {
            AppLaunch::Exe { path, proc_name } => {
                assert_eq!(proc_name, "claude");
                assert!(path.ends_with(r"AnthropicClaude\claude.exe"));
            }
            AppLaunch::Store { .. } => panic!("expected exe launch"),
        }
    }

    #[test]
    fn resolve_cursor_exe_path() {
        let resolved = resolve_app("cursor", r"C:\x").unwrap();
        match resolved {
            AppLaunch::Exe { path, proc_name } => {
                assert_eq!(proc_name, "Cursor.exe");
                assert!(path.ends_with(r"Programs\cursor\Cursor.exe"));
            }
            AppLaunch::Store { .. } => panic!("expected exe launch"),
        }
    }

    #[test]
    fn resolve_unknown_app_errors() {
        assert!(resolve_app("unknown", r"C:\x").is_err());
    }
}
