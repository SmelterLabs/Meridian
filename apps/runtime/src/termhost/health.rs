//! The /health body, build stamp and the single-instance probe (lock file and discovery).

#[allow(unused_imports)]
use super::*;

pub(super) const HEALTH_PROBE_TIMEOUT: Duration = Duration::from_millis(1000);

/// Build identity stamped by build.rs from the build environment; `None` when unstamped.
#[derive(Clone, Copy, Debug, Default)]
pub struct BuildStamp {
    pub sha: Option<&'static str>,
    pub date: Option<&'static str>,
    pub dirty: Option<&'static str>,
}

/// This binary's stamp: build.rs forwards MERIDIAN_BUILD_SHA / _DATE / _DIRTY
/// from the build environment, and a build without them stays unstamped.
pub const BUILD_STAMP: BuildStamp = BuildStamp {
    sha: option_env!("MERIDIAN_BUILD_SHA"),
    date: option_env!("MERIDIAN_BUILD_DATE"),
    dirty: option_env!("MERIDIAN_BUILD_DIRTY"),
};

pub fn health_body(version: &str, ws_addr: &str) -> serde_json::Value {
    health_body_with(version, ws_addr, &BUILD_STAMP)
}

/// `/health`, with the build identity under the Bridge's key names. A missing
/// stamp reads "unstamped" (sha) or null (date, dirty) — never a guess.
pub(super) fn health_body_with(version: &str, ws_addr: &str, stamp: &BuildStamp) -> serde_json::Value {
    let present = |value: Option<&'static str>| value.map(str::trim).filter(|v| !v.is_empty());
    let dirty = match present(stamp.dirty).map(str::to_ascii_lowercase) {
        Some(d) if d == "true" || d == "1" => Some(true),
        Some(d) if d == "false" || d == "0" => Some(false),
        _ => None,
    };
    json!({
        "service": "meridian-runtime",
        "version": version,
        "ws_addr": ws_addr,
        "release_id": std::env::var("MERIDIAN_RELEASE_ID").ok(),
        "source_sha": std::env::var("MERIDIAN_RELEASE_SHA").ok(),
        "buildSha": present(stamp.sha).unwrap_or("unstamped"),
        "buildDate": present(stamp.date),
        "dirty": dirty,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SingleInstanceDecision {
    RefuseHealthyExisting,
    Start,
}

#[derive(Deserialize)]
pub(super) struct HealthProbe {
    service: Option<String>,
}

pub fn single_instance_decision(existing_health: Option<&str>) -> SingleInstanceDecision {
    let is_termhost = existing_health
        .and_then(|body| serde_json::from_str::<HealthProbe>(body).ok())
        .and_then(|probe| probe.service)
        .is_some_and(|service| service == "meridian-runtime");
    if is_termhost {
        SingleInstanceDecision::RefuseHealthyExisting
    } else {
        SingleInstanceDecision::Start
    }
}

pub(super) fn locked_daemon_pid_in(data_dir: &Path) -> Option<u32> {
    let raw = std::fs::read_to_string(data_dir.join(LOCK_FILE)).ok()?;
    let pid = parse_lock_pid(&raw)?;
    is_pid_alive(pid).then_some(pid)
}

pub(super) fn parse_lock_pid(raw: &str) -> Option<u32> {
    raw.trim().parse::<u32>().ok().filter(|pid| *pid > 0)
}

/// Whether `pid` is a running Runtime. Asked of the system directly: this runs on
/// every start, and starting `tasklist` to ask took about two seconds.
#[cfg(windows)]
pub(super) fn is_pid_alive(pid: u32) -> bool {
    running_process_image(pid).is_some_and(|image| is_runtime_image(&image))
}

/// A process ID is reused once its process is gone, so a live process only counts
/// as a Runtime when its program file is the Runtime's.
#[cfg(windows)]
pub(super) fn is_runtime_image(image: &str) -> bool {
    Path::new(image)
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.eq_ignore_ascii_case("meridian-runtime.exe"))
}

/// The program file of the process with this ID, or `None` when there is no such
/// process, it has exited, or it cannot be asked.
#[cfg(windows)]
pub(super) fn running_process_image(pid: u32) -> Option<String> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_core::PWSTR;

    const STILL_ACTIVE: u32 = 259;

    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    // An exited process stays openable for as long as anyone holds a handle to it.
    let mut exit_code = 0u32;
    let running = unsafe { GetExitCodeProcess(handle, &mut exit_code) }.is_ok()
        && exit_code == STILL_ACTIVE;
    let mut buffer = vec![0u16; 32768];
    let mut size = buffer.len() as u32;
    let named = running
        && unsafe {
            QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(buffer.as_mut_ptr()),
                &mut size,
            )
        }
        .is_ok();
    let _ = unsafe { CloseHandle(handle) };
    named.then(|| String::from_utf16_lossy(&buffer[..size as usize]))
}

#[cfg(not(windows))]
pub(super) fn is_pid_alive(pid: u32) -> bool {
    std::process::Command::new("sh")
        .arg("-c")
        .arg(format!("kill -0 {pid}"))
        .status()
        .is_ok_and(|status| status.success())
}

pub(super) fn existing_health_from_discovery(data_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(data_dir.join(DISCOVERY_FILE)).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let host = value.get("host")?.as_str()?;
    let port = value.get("port")?.as_u64()?;
    fetch_health_body(&format!("http://{host}:{port}/health"))
}

pub(super) fn fetch_health_body(url: &str) -> Option<String> {
    let without_scheme = url.strip_prefix("http://")?;
    let (addr, path) = without_scheme.split_once('/')?;
    let mut stream = TcpStream::connect_timeout(&addr.parse().ok()?, HEALTH_PROBE_TIMEOUT).ok()?;
    stream.set_read_timeout(Some(HEALTH_PROBE_TIMEOUT)).ok()?;
    let request = format!("GET /{path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).ok()?;
    let mut raw = String::new();
    stream.read_to_string(&mut raw).ok()?;
    raw.split_once("\r\n\r\n").map(|(_, body)| body.to_string())
}
