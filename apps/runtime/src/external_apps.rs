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

/// The desktop apps the rail can offer, as (id, name the button shows).
const KNOWN_APPS: &[(&str, &str)] = &[
    ("antigravity", "Antigravity"),
    ("claude", "Claude"),
    ("codex", "Codex"),
    ("cursor", "Cursor"),
    ("grok", "Grok"),
];

/// How to tell that one way of starting an app is installed on this computer.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Installed {
    /// This file or folder exists.
    Path(PathBuf),
    /// A web app installed from Chrome: some Chrome profile has its folder.
    ChromeWebApp(&'static str),
}

impl Installed {
    fn holds(&self, local: &Path) -> bool {
        match self {
            Installed::Path(path) => path.exists(),
            Installed::ChromeWebApp(id) => {
                let profiles = local.join("Google").join("Chrome").join("User Data");
                std::fs::read_dir(profiles).is_ok_and(|entries| {
                    entries.flatten().any(|profile| {
                        profile
                            .path()
                            .join("Web Applications")
                            .join(format!("_crx_{id}"))
                            .is_dir()
                    })
                })
            }
        }
    }
}

/// Every way one app may be installed, most specific first, each with how to tell
/// it is there. An app ships in more than one form (a classic installer, a Store
/// package, a browser web app), and a person has at most one of them.
fn app_candidates(app: &str, local: &Path) -> Result<Vec<(AppLaunch, Installed)>, String> {
    let exe = |path: PathBuf, proc_name: &str| {
        (
            AppLaunch::Exe { path: path.clone(), proc_name: proc_name.to_string() },
            Installed::Path(path),
        )
    };
    // A Store package: started by its app id, installed when its data folder exists.
    let store = |family: &str, entry: &str, proc_name: &str| {
        (
            AppLaunch::Store { aumid: format!("{family}!{entry}"), proc_name: proc_name.to_string() },
            Installed::Path(local.join("Packages").join(family)),
        )
    };
    match app.to_ascii_lowercase().as_str() {
        "antigravity" => Ok(vec![exe(
            local.join("Programs").join("antigravity").join("Antigravity.exe"),
            "Antigravity",
        )]),
        "claude" => Ok(vec![
            exe(local.join("AnthropicClaude").join("claude.exe"), "claude"),
            store("Claude_pzs8sxrjxfjjc", "Claude", "claude"),
        ]),
        "codex" => Ok(vec![store("OpenAI.Codex_2p2nqsd0c76g0", "App", "Codex")]),
        // Grok has no desktop installer: it is the web app Chrome installs from grok.com.
        // Windows names it by a shortened form of Chrome's id for that web app.
        "grok" => Ok(vec![(
            AppLaunch::Store {
                aumid: "Chrome._crx_ggjocahimgbfhghnlfcnjemagj".to_string(),
                proc_name: "Grok".to_string(),
            },
            Installed::ChromeWebApp("ggjocahimgaohmigbfhghnlfcnjemagj"),
        )]),
        "cursor" => Ok(vec![exe(
            local.join("Programs").join("cursor").join("Cursor.exe"),
            "Cursor.exe",
        )]),
        _ => Err(format!("unknown external app: {app}")),
    }
}

/// The installed way to start an app, or a sentence saying it is not installed.
fn resolve_app(app: &str, local_appdata: &str) -> Result<AppLaunch, String> {
    let local = PathBuf::from(local_appdata);
    let candidates = app_candidates(app, &local)?;
    let name = KNOWN_APPS
        .iter()
        .find(|(id, _)| id.eq_ignore_ascii_case(app))
        .map_or(app, |(_, name)| name);
    candidates
        .into_iter()
        .find(|(_, installed)| installed.holds(&local))
        .map(|(launch, _)| launch)
        .ok_or_else(|| format!("{name} is not installed on this computer."))
}

/// The known apps that are installed, as (id, name), in the rail's order.
fn installed_apps_in(local_appdata: &str) -> Vec<(&'static str, &'static str)> {
    KNOWN_APPS
        .iter()
        .filter(|(id, _)| resolve_app(id, local_appdata).is_ok())
        .copied()
        .collect()
}

/// The desktop apps the rail offers a button for: only the ones found on this computer.
pub fn installed_apps() -> Vec<(&'static str, &'static str)> {
    std::env::var("LOCALAPPDATA")
        .map(|local| installed_apps_in(&local))
        .unwrap_or_default()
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

    /// A stand-in `%LOCALAPPDATA%` with nothing installed in it.
    fn local(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("meridian-apps-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn touch(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "").unwrap();
    }

    fn ids(local: &Path) -> Vec<&'static str> {
        installed_apps_in(local.to_str().unwrap()).into_iter().map(|(id, _)| id).collect()
    }

    #[test]
    fn a_computer_with_none_of_the_apps_is_offered_none() {
        let local = local("none");
        assert!(ids(&local).is_empty());
        for (id, name) in KNOWN_APPS {
            assert_eq!(
                resolve_app(id, local.to_str().unwrap()),
                Err(format!("{name} is not installed on this computer.")),
            );
        }
        std::fs::remove_dir_all(&local).unwrap();
    }

    #[test]
    fn each_app_is_offered_once_it_is_installed_and_only_then() {
        let local = local("each");
        let root = local.to_str().unwrap();

        touch(&local.join(r"Programs\cursor\Cursor.exe"));
        assert_eq!(ids(&local), ["cursor"]);
        assert_eq!(
            resolve_app("cursor", root),
            Ok(AppLaunch::Exe {
                path: local.join(r"Programs\cursor\Cursor.exe"),
                proc_name: "Cursor.exe".to_string(),
            })
        );

        touch(&local.join(r"Programs\antigravity\Antigravity.exe"));
        assert_eq!(ids(&local), ["antigravity", "cursor"]);

        // A Store app is installed when its package folder exists.
        std::fs::create_dir_all(local.join(r"Packages\OpenAI.Codex_2p2nqsd0c76g0")).unwrap();
        assert_eq!(
            resolve_app("codex", root),
            Ok(AppLaunch::Store {
                aumid: "OpenAI.Codex_2p2nqsd0c76g0!App".to_string(),
                proc_name: "Codex".to_string(),
            })
        );

        // Grok is the web app Chrome installs, in whichever Chrome profile has it.
        assert!(resolve_app("grok", root).is_err());
        std::fs::create_dir_all(
            local.join(r"Google\Chrome\User Data\Profile 2\Web Applications\_crx_ggjocahimgaohmigbfhghnlfcnjemagj"),
        )
        .unwrap();
        assert_eq!(
            resolve_app("grok", root),
            Ok(AppLaunch::Store {
                aumid: "Chrome._crx_ggjocahimgbfhghnlfcnjemagj".to_string(),
                proc_name: "Grok".to_string(),
            })
        );
        assert_eq!(ids(&local), ["antigravity", "codex", "cursor", "grok"]);
        std::fs::remove_dir_all(&local).unwrap();
    }

    #[test]
    fn claude_is_found_as_either_of_its_two_installs() {
        let local = local("claude");
        let root = local.to_str().unwrap();
        // The Store package.
        std::fs::create_dir_all(local.join(r"Packages\Claude_pzs8sxrjxfjjc")).unwrap();
        assert_eq!(
            resolve_app("claude", root),
            Ok(AppLaunch::Store {
                aumid: "Claude_pzs8sxrjxfjjc!Claude".to_string(),
                proc_name: "claude".to_string(),
            })
        );
        // The classic installer, which wins when both are there.
        touch(&local.join(r"AnthropicClaude\claude.exe"));
        assert_eq!(
            resolve_app("claude", root),
            Ok(AppLaunch::Exe {
                path: local.join(r"AnthropicClaude\claude.exe"),
                proc_name: "claude".to_string(),
            })
        );
        assert_eq!(ids(&local), ["claude"]);
        std::fs::remove_dir_all(&local).unwrap();
    }

    #[test]
    fn an_unknown_app_is_refused_by_name() {
        assert_eq!(
            resolve_app("calc", r"C:\x"),
            Err("unknown external app: calc".to_string())
        );
        // No path, argument or folder comes from the caller: only a known name resolves.
        assert!(resolve_app(r"..\..\Windows\System32\cmd.exe", r"C:\x").is_err());
    }
}
