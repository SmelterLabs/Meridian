//! Noticing that a session's program has ended, and closing its console so
//! the reader sees the end of the output instead of waiting out the drain bound.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[cfg(windows)]
use super::close::lock_child;
use super::types::{Console, SharedChild};

/// How often a console that another program still uses is looked at again
/// during the drain bound.
const CONSOLE_RECHECK: Duration = Duration::from_millis(20);

/// The exit watcher's view of one child. On Windows it holds its own handle to
/// the process, so a wait ends the moment the child does, and it learns which
/// console host serves the child, which is how the processes attached to the
/// child's console are told from every other process. Without a handle, or
/// without the console host, every answer is the careful one: `wait` sleeps the
/// whole time and the console counts as in use, which is the path taken before
/// the watcher could wait on a process.
pub(super) struct ExitSignal {
    #[cfg(windows)]
    process: Option<std::os::windows::io::OwnedHandle>,
    /// Process id of the child's console host; 0 until it is known.
    #[cfg(windows)]
    console_host: std::sync::atomic::AtomicU32,
}

impl ExitSignal {
    pub(super) fn of(child: &SharedChild) -> Self {
        #[cfg(windows)]
        {
            use std::os::windows::io::BorrowedHandle;
            let child = lock_child(child);
            // The child lock is held, so the handle being copied stays open.
            let process = child
                .as_raw_handle()
                .filter(|raw| !raw.is_null())
                .and_then(|raw| unsafe { BorrowedHandle::borrow_raw(raw) }.try_clone_to_owned().ok());
            Self { process, console_host: std::sync::atomic::AtomicU32::new(0) }
        }
        #[cfg(not(windows))]
        {
            let _ = child;
            Self {}
        }
    }

    /// The child's console host. A child connects to its console as it
    /// starts, and until then the answer is not its own, so the question is
    /// asked again on every poll tick and at exit, and the newest answer wins.
    #[cfg(windows)]
    fn console_host(&self) -> Option<u32> {
        use std::os::windows::io::AsRawHandle;
        if let Some(process) = &self.process {
            if let Some(host) = unsafe { windows_calls::console_host_of(process.as_raw_handle()) } {
                self.console_host.store(host, Ordering::Release);
            }
        }
        Some(self.console_host.load(Ordering::Acquire)).filter(|host| *host != 0)
    }

    /// Return when the child has ended, or after `max` at the latest.
    pub(super) fn wait(&self, max: Duration) {
        #[cfg(windows)]
        if let Some(process) = &self.process {
            use std::os::windows::io::AsRawHandle;
            use windows::Win32::Foundation::{HANDLE, WAIT_FAILED};
            use windows::Win32::System::Threading::WaitForSingleObject;
            let _ = self.console_host();
            let started = Instant::now();
            let millis = u32::try_from(max.as_millis()).unwrap_or(u32::MAX - 1);
            let outcome = unsafe { WaitForSingleObject(HANDLE(process.as_raw_handle()), millis) };
            if outcome == WAIT_FAILED {
                // Never spin on a handle that cannot be waited on.
                std::thread::sleep(max.saturating_sub(started.elapsed()));
            }
            return;
        }
        std::thread::sleep(max);
    }

    /// Whether a running process other than the child is attached to the
    /// child's console. Closing a console ends every program attached to it,
    /// whoever started it, so anything that cannot be ruled out counts as in
    /// use. A program with a window or a console of its own is not attached.
    pub(super) fn console_in_use(&self) -> bool {
        #[cfg(windows)]
        if let (Some(process), Some(host)) = (&self.process, self.console_host()) {
            use std::os::windows::io::AsRawHandle;
            return unsafe { windows_calls::console_has_another_program(process.as_raw_handle(), host) }
                .unwrap_or(true);
        }
        true
    }
}

/// The child has ended: let the reader run to the end of the output. The
/// reader is told to stop waiting for acks, and the console is closed as soon
/// as no other program uses it, which is what ends the reader's stream.
/// `true` when the console is closed or the reader has finished; `false` when
/// `grace` ran out with the console still in use, and it was left open.
pub(super) fn close_console_when_unused(
    signal: &ExitSignal,
    console: &Mutex<Console>,
    drain_requested: &AtomicBool,
    reader_finished: &AtomicBool,
    grace: Duration,
) -> bool {
    drain_requested.store(true, Ordering::Release);
    let deadline = Instant::now() + grace;
    loop {
        if reader_finished.load(Ordering::Acquire) {
            return true;
        }
        if !signal.console_in_use() {
            close_console(console);
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(CONSOLE_RECHECK);
    }
}

/// Close the pseudoconsole. The close runs on its own thread and outside the
/// console lock: on some Windows versions it returns only once the remaining
/// output has been read, and the caller's wait for that must stay bounded.
pub(super) fn close_console(console: &Mutex<Console>) {
    let pty = console.lock().unwrap_or_else(|p| p.into_inner()).take();
    if let Some(pty) = pty {
        let _ = std::thread::Builder::new()
            .name("pty-console-close".to_string())
            .spawn(move || drop(pty));
    }
}

#[cfg(windows)]
mod windows_calls {
    use std::ffi::c_void;

    use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, GetProcessId, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    /// `STILL_ACTIVE`: the exit code of a process that has not ended.
    const STILL_ACTIVE: u32 = 259;
    /// `ProcessConsoleHostProcess`: the id of the console host a process is
    /// attached to. The two low bits of the answer are flags, not part of the id.
    const PROCESS_CONSOLE_HOST_PROCESS: u32 = 49;

    #[link(name = "ntdll")]
    extern "system" {
        fn NtQueryInformationProcess(
            process: *mut c_void,
            class: u32,
            information: *mut c_void,
            length: u32,
            returned: *mut u32,
        ) -> i32;
    }

    /// The console host `process` is attached to. `None` when it has none, or
    /// when this Windows does not answer the question.
    pub(super) unsafe fn console_host_of(process: *mut c_void) -> Option<u32> {
        let mut host = 0usize;
        let status = NtQueryInformationProcess(
            process,
            PROCESS_CONSOLE_HOST_PROCESS,
            (&mut host as *mut usize).cast(),
            std::mem::size_of::<usize>() as u32,
            std::ptr::null_mut(),
        );
        let id = u32::try_from(host & !3).ok()?;
        (status >= 0 && id != 0).then_some(id)
    }

    /// A process connects to its console as it starts. For this long after it
    /// is created, a process that is not attached to anything yet may still be
    /// about to attach.
    const STARTING: std::time::Duration = std::time::Duration::from_secs(3);

    /// Whether `process` was created less than `STARTING` ago. A process whose
    /// age cannot be read counts as new.
    unsafe fn just_started(process: HANDLE) -> bool {
        let mut created = FILETIME::default();
        let (mut exited, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default());
        if GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user).is_err() {
            return true;
        }
        // Both in 100 ns units since 1601, which is 11,644,473,600 s before 1970.
        let created = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
        let Ok(since_1970) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) else {
            return true;
        };
        let now = since_1970.as_nanos() as u64 / 100 + 116_444_736_000_000_000;
        now.saturating_sub(created) < STARTING.as_nanos() as u64 / 100
    }

    /// Whether a running process other than `child` is attached to the console
    /// that `host` serves, or may be about to attach to it.
    ///
    /// Attached is what the process itself reports. About to attach covers a
    /// process still starting: until it connects to a console it reports the
    /// process that created it, so a new, unconnected process counts when
    /// `child` created it or when whatever created it is gone (a wrapper that
    /// started it and exited). A process
    /// that cannot be opened cannot be asked: it counts when `child` created
    /// it, and is otherwise left out, because a process this user may not even
    /// examine did not join this user's console.
    ///
    /// `None` when the process table could not be read, or when `host` is not
    /// a process this process started, as a session's console host is: then
    /// the answer about `host` is not to be trusted.
    pub(super) unsafe fn console_has_another_program(child: *mut c_void, host: u32) -> Option<bool> {
        let child_id = GetProcessId(HANDLE(child));
        if child_id == 0 {
            return None;
        }
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        // (process id, the id of the process that created it)
        let mut processes: Vec<(u32, u32)> = Vec::with_capacity(1024);
        let mut read = Process32FirstW(snapshot, &mut entry).is_ok();
        let complete = read;
        while read {
            processes.push((entry.th32ProcessID, entry.th32ParentProcessID));
            read = Process32NextW(snapshot, &mut entry).is_ok();
        }
        let _ = CloseHandle(snapshot);
        if !complete {
            return None;
        }
        let running: std::collections::HashSet<u32> = processes.iter().map(|(id, _)| *id).collect();
        let host_is_ours = processes.iter().any(|(id, creator)| *id == host && *creator == std::process::id());
        for (id, creator) in processes {
            if id == 0 || id == child_id || id == host {
                continue;
            }
            let in_use = match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, id) {
                Ok(process) => {
                    let mut code = 0u32;
                    let alive = GetExitCodeProcess(process, &mut code).is_err() || code == STILL_ACTIVE;
                    let reported = console_host_of(process.0);
                    let attached = reported == Some(host);
                    // Not connected to any console yet: it still reports its creator, or nothing.
                    let unconnected = reported.is_none_or(|id| id == creator);
                    let may_attach = unconnected
                        && (creator == child_id || !running.contains(&creator))
                        && just_started(process);
                    let _ = CloseHandle(process);
                    alive && (attached || may_attach)
                }
                Err(_) => creator == child_id,
            };
            if in_use {
                // An attached program is reported whether or not the host checks out.
                return Some(true);
            }
        }
        host_is_ours.then_some(false)
    }
}
