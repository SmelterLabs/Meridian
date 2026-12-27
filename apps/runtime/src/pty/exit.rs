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
/// the process, so a wait ends the moment the child does and the child's
/// process id cannot be given to another process while the watcher runs.
/// Without a handle every answer is the careful one: `wait` sleeps the whole
/// time and the console counts as in use, which is the path taken before the
/// watcher could wait on a process.
pub(super) struct ExitSignal {
    #[cfg(windows)]
    process: Option<std::os::windows::io::OwnedHandle>,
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
            Self { process }
        }
        #[cfg(not(windows))]
        {
            let _ = child;
            Self {}
        }
    }

    /// Return when the child has ended, or after `max` at the latest.
    pub(super) fn wait(&self, max: Duration) {
        #[cfg(windows)]
        if let Some(process) = &self.process {
            use std::os::windows::io::AsRawHandle;
            use windows::Win32::Foundation::{HANDLE, WAIT_FAILED};
            use windows::Win32::System::Threading::WaitForSingleObject;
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

    /// Whether a program the child started is still running, and so may still
    /// be using the child's console. Closing a console ends every program
    /// attached to it, so anything that cannot be ruled out counts as in use.
    pub(super) fn console_in_use(&self) -> bool {
        #[cfg(windows)]
        if let Some(process) = &self.process {
            use std::os::windows::io::AsRawHandle;
            use windows::Win32::Foundation::HANDLE;
            return unsafe { windows_calls::has_running_child(HANDLE(process.as_raw_handle())) }.unwrap_or(true);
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
    use windows::Win32::Foundation::{CloseHandle, FILETIME, HANDLE};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, GetProcessId, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    /// `STILL_ACTIVE`: the exit code of a process that has not ended.
    const STILL_ACTIVE: u32 = 259;

    /// When the process was created, in 100 ns units.
    unsafe fn created_at(process: HANDLE) -> Option<u64> {
        let mut created = FILETIME::default();
        let (mut exited, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default());
        GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user).ok()?;
        Some((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
    }

    /// Whether a process created by `parent` is still running. A process counts
    /// as created by it when it names `parent`'s id as its parent and is not
    /// older than `parent`, which rules out a child of an earlier process that
    /// had the same id. `None` when the process table could not be read.
    pub(super) unsafe fn has_running_child(parent: HANDLE) -> Option<bool> {
        let parent_id = GetProcessId(parent);
        if parent_id == 0 {
            return None;
        }
        let parent_created = created_at(parent)?;
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut found = Process32FirstW(snapshot, &mut entry).ok().map(|()| false);
        while found == Some(false) {
            if entry.th32ParentProcessID == parent_id && entry.th32ProcessID != parent_id {
                found = Some(match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, entry.th32ProcessID) {
                    Ok(child) => {
                        let mut code = 0u32;
                        let running = GetExitCodeProcess(child, &mut code).is_err() || code == STILL_ACTIVE;
                        let ours = created_at(child).is_none_or(|created| created >= parent_created);
                        let _ = CloseHandle(child);
                        running && ours
                    }
                    // It cannot be examined, so it cannot be ruled out.
                    Err(_) => true,
                });
            }
            if found == Some(false) && Process32NextW(snapshot, &mut entry).is_err() {
                break;
            }
        }
        let _ = CloseHandle(snapshot);
        found
    }
}
