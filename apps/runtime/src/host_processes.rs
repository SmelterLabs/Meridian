//! Every process on this computer that the Runtime's user can see, with its executable path and command line.
//! The Bridge asks for it before it deletes a task's copy, to see that nothing runs inside the copy. It is read
//! with native calls because the other way to learn a command line on Windows, a WMI query through PowerShell,
//! takes seconds. A process that cannot be opened is left out, as WMI leaves its path and command line empty.

use serde::Serialize;

#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct HostProcess {
    pub pid: u32,
    pub name: String,
    #[serde(rename = "executablePath", skip_serializing_if = "Option::is_none")]
    pub executable_path: Option<String>,
    #[serde(rename = "commandLine", skip_serializing_if = "Option::is_none")]
    pub command_line: Option<String>,
}

#[cfg(not(windows))]
pub fn list() -> Result<Vec<HostProcess>, String> {
    Err("the process list is not available on this system".to_string())
}

#[cfg(windows)]
pub fn list() -> Result<Vec<HostProcess>, String> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }
        .map_err(|error| format!("process snapshot failed: {error}"))?;
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    if let Err(error) = unsafe { Process32FirstW(snapshot, &mut entry) } {
        let _ = unsafe { CloseHandle(snapshot) };
        return Err(format!("process snapshot could not be read: {error}"));
    }
    let mut buffers = windows_calls::Buffers::new();
    let mut processes = Vec::new();
    loop {
        let pid = entry.th32ProcessID;
        // Process 0 is the idle process: it has neither a path nor a command line.
        if pid != 0 {
            if let Ok(handle) = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
                let executable_path = unsafe { windows_calls::image_path(handle, &mut buffers) };
                let command_line = unsafe { windows_calls::command_line(handle, &mut buffers) };
                let _ = unsafe { CloseHandle(handle) };
                if executable_path.is_some() || command_line.is_some() {
                    let length = entry.szExeFile.iter().position(|&unit| unit == 0).unwrap_or(entry.szExeFile.len());
                    processes.push(HostProcess {
                        pid,
                        name: String::from_utf16_lossy(&entry.szExeFile[..length]),
                        executable_path,
                        command_line,
                    });
                }
            }
        }
        if unsafe { Process32NextW(snapshot, &mut entry) }.is_err() {
            break;
        }
    }
    let _ = unsafe { CloseHandle(snapshot) };
    Ok(processes)
}

#[cfg(windows)]
pub(crate) use windows_calls::NtQueryInformationProcess;

#[cfg(windows)]
mod windows_calls {
    use std::ffi::c_void;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::Threading::{QueryFullProcessImageNameW, PROCESS_NAME_WIN32};
    use windows_core::PWSTR;

    #[link(name = "ntdll")]
    extern "system" {
        pub(crate) fn NtQueryInformationProcess(
            process: *mut c_void,
            class: u32,
            information: *mut c_void,
            length: u32,
            returned: *mut u32,
        ) -> i32;
    }

    /// `ProcessCommandLineInformation`: the kernel copies the command line out, so the caller needs no right to
    /// read the other process's memory. Windows 8.1 and later.
    const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;

    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *const u16,
    }

    /// Reused for every process. A `UNICODE_STRING` holds at most 65,535 bytes of text, so the answer, which is
    /// that header followed by the text, always fits in `command`.
    pub(super) struct Buffers {
        path: Vec<u16>,
        command: Vec<u64>,
    }

    impl Buffers {
        pub(super) fn new() -> Self {
            Self { path: vec![0u16; 32_768], command: vec![0u64; 9_000] }
        }
    }

    pub(super) unsafe fn image_path(handle: HANDLE, buffers: &mut Buffers) -> Option<String> {
        let mut size = buffers.path.len() as u32;
        unsafe { QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(buffers.path.as_mut_ptr()), &mut size) }
            .ok()?;
        let path = String::from_utf16_lossy(&buffers.path[..(size as usize).min(buffers.path.len())]);
        (!path.is_empty()).then_some(path)
    }

    pub(super) unsafe fn command_line(handle: HANDLE, buffers: &mut Buffers) -> Option<String> {
        let bytes = buffers.command.len() * std::mem::size_of::<u64>();
        let mut returned = 0u32;
        let status = unsafe {
            NtQueryInformationProcess(
                handle.0,
                PROCESS_COMMAND_LINE_INFORMATION,
                buffers.command.as_mut_ptr().cast(),
                bytes as u32,
                &mut returned,
            )
        };
        if status < 0 {
            return None;
        }
        // The header's pointer leads to the text that follows it in the same buffer.
        let text = unsafe { &*(buffers.command.as_ptr() as *const UnicodeString) };
        let start = buffers.command.as_ptr() as usize;
        let limit = (returned as usize).min(bytes);
        let at = text.buffer as usize;
        let length = text.length as usize;
        if text.buffer.is_null()
            || length < 2
            || !at.is_multiple_of(std::mem::align_of::<u16>())
            || at < start + std::mem::size_of::<UnicodeString>()
            || at.checked_add(length).is_none_or(|end| end > start + limit)
        {
            return None;
        }
        let units = unsafe { std::slice::from_raw_parts(text.buffer, length / 2) };
        Some(String::from_utf16_lossy(units))
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::list;

    #[test]
    fn lists_this_process_with_its_path_and_command_line() {
        let processes = list().expect("process list");
        let me = processes.iter().find(|process| process.pid == std::process::id()).expect("this process is listed");
        let exe = std::env::current_exe().expect("current exe").to_string_lossy().to_lowercase();
        let listed = me.executable_path.as_deref().expect("executable path").to_lowercase();
        assert_eq!(listed.trim_start_matches(r"\\?\"), exe.trim_start_matches(r"\\?\"));
        assert!(exe.ends_with(&me.name.to_lowercase()));
        assert!(me.command_line.as_deref().is_some_and(|line| !line.is_empty()));
    }

    #[test]
    fn lists_a_child_with_the_arguments_it_was_started_with() {
        let marker = format!("meridian-host-process-test-{}", std::process::id());
        let mut child = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "pause", &marker])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .spawn()
            .expect("start child");
        let processes = list().expect("process list");
        let found = processes.iter().find(|process| process.pid == child.id()).cloned();
        let _ = child.kill();
        let _ = child.wait();
        let found = found.expect("the child is listed");
        assert!(found.command_line.as_deref().is_some_and(|line| line.contains(&marker)));
        assert!(found.executable_path.as_deref().is_some_and(|path| path.to_lowercase().ends_with("cmd.exe")));
    }
}
