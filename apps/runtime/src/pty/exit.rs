//! Noticing that a session's program has ended, and closing its console so
//! the reader sees the end of the output instead of waiting out the drain bound.
//!
//! Closing a console ends every program attached to it, whoever started it, so
//! one question decides what happens at exit: does a program other than the
//! child still use the child's console? `ExitSignal::occupancy` is the only
//! place that answers it, and the console is closed only on `Occupancy::Free`.
//! `InUse` and `Unknown` both leave the console open, and the exit then ends
//! through the drain bound as it did before the console could be closed.
//!
//! There are two ways to answer, and a session uses one of them:
//!
//! - **Its job object, when it has one** (`ExitSignal::with_job`). Windows
//!   counts the processes running in a job, and that count is a documented
//!   call. Nothing running in the job, and nothing running that the child
//!   created, is `Free`.
//! - **Otherwise, the console host each process reports.** A process attached
//!   to a console reports the id of the console host that serves it. That
//!   report comes from `NtQueryInformationProcess`, which Microsoft documents
//!   as subject to change, with an information class (49) that its headers
//!   name and its documentation does not describe. So the report is believed
//!   only when it has exactly the shape seen to be right, and every other
//!   outcome is `Unknown`: the call failing, an answer of another shape, a host
//!   that is not a console host this process started, a host that changes.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[cfg(windows)]
use super::close::lock_child;
use super::types::{Console, SharedChild};

/// How often a console that another program still uses is looked at again
/// during the drain bound.
const CONSOLE_RECHECK: Duration = Duration::from_millis(20);

/// How soon a new child that has not connected to its console yet is asked
/// again. A program that fails as it starts is gone within milliseconds of
/// connecting, and only an answer given while it ran is used.
#[cfg(windows)]
const HOST_ASK_AGAIN: Duration = Duration::from_millis(5);
/// How long a child counts as new for that. One that has still said nothing
/// after this is asked on every poll tick instead.
#[cfg(windows)]
const HOST_ASK_OFTEN_FOR: Duration = Duration::from_secs(2);

/// Whether a program other than the child still uses the child's console.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Occupancy {
    /// Nothing else uses it: closing it ends no program.
    Free,
    /// Another program uses it, or may be about to.
    InUse,
    /// The question could not be answered. Treated as `InUse`.
    Unknown,
}

/// What a process answers when asked which console host serves it.
#[cfg(windows)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum HostAnswer {
    /// The call failed, or this Windows does not have it.
    Failed,
    /// Attached to the console that the console host with this id serves.
    Attached(u32),
    /// Not attached to a console.
    Unattached,
    /// No console yet: it names the process with this id, as a process does
    /// from its creation until it connects to a console, and as a program with
    /// a window does for good. The id is then the process that created it.
    NotConnected(u32),
    /// An answer of a shape that has not been seen to mean either.
    Unexpected,
}

/// Asks one process, by handle, which console host serves it.
#[cfg(windows)]
pub(super) type HostQuery = fn(*mut std::ffi::c_void) -> HostAnswer;

/// Read the call's result. The value is a process id (a multiple of four)
/// with two flag bits below it. These shapes have been seen, on every process
/// of a busy computer and on new processes from their first microseconds, and
/// only they are given a meaning:
///
/// - first flag set, second clear, an id: attached to that console host;
/// - first flag set, second clear, no id: a console program with no console;
/// - no flag, an id: not connected to a console, or not yet (the id is the
///   process that created it; a new console program answers this way for its
///   first tens of milliseconds);
/// - second flag set, first clear: no console.
#[cfg(windows)]
pub(super) fn decode_host_answer(status: i32, value: usize) -> HostAnswer {
    if status < 0 {
        return HostAnswer::Failed;
    }
    let Ok(id) = u32::try_from(value & !3) else {
        return HostAnswer::Unexpected;
    };
    match value & 3 {
        1 if id != 0 => HostAnswer::Attached(id),
        0 if id != 0 => HostAnswer::NotConnected(id),
        3 => HostAnswer::Unexpected,
        _ => HostAnswer::Unattached,
    }
}

/// What a session's child has said about its console host over its life. A
/// child connects to its console as it starts, so it is asked on every poll
/// tick and at exit. Once an answer cannot be trusted, none is for the session.
#[cfg(windows)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum HostSeen {
    NotYet,
    Is(u32),
    Unusable,
}

#[cfg(windows)]
impl HostSeen {
    /// `me` is this process: a child that names it as its console host is wrong.
    pub(super) fn note(self, answer: HostAnswer, me: u32) -> Self {
        match (self, answer) {
            (Self::Unusable, _) | (_, HostAnswer::Failed | HostAnswer::Unexpected) => Self::Unusable,
            (seen, HostAnswer::Unattached | HostAnswer::NotConnected(_)) => seen,
            (_, HostAnswer::Attached(id)) if id == me => Self::Unusable,
            (Self::Is(before), HostAnswer::Attached(id)) if before != id => Self::Unusable,
            (_, HostAnswer::Attached(id)) => Self::Is(id),
        }
    }
}

/// One row of the process table, with what the process answered.
#[cfg(windows)]
#[derive(Clone, Debug)]
pub(super) struct ProcessRow {
    pub(super) id: u32,
    /// The process that created it.
    pub(super) creator: u32,
    /// Its program is a console host (`conhost.exe`, `OpenConsole.exe`).
    pub(super) console_host_program: bool,
    /// `None` when the process could not be opened, and so not asked.
    pub(super) answer: Option<HostAnswer>,
    pub(super) running: bool,
    /// Created so recently that it may not have connected to its console yet.
    pub(super) just_started: bool,
}

/// The console-host way. `host` is what the child reported; `me` is this
/// process, which starts every session's console host.
///
/// `InUse` when a running process reports `host`, and when one may be about
/// to: a process that has just started and still names the process that
/// created it counts when the child created it or when whatever created it is
/// gone (a wrapper that started it and ended). A process that cannot be opened counts when the
/// child created it. `Unknown` when `host` is not a console host that `me`
/// started, or when any process that was asked failed to answer or answered in
/// a shape with no meaning: the call is then not behaving as it was seen to.
#[cfg(windows)]
pub(super) fn occupancy_by_host(rows: &[ProcessRow], me: u32, child: u32, host: u32) -> Occupancy {
    let host_is_ours = rows
        .iter()
        .any(|row| row.id == host && row.creator == me && row.console_host_program);
    if !host_is_ours {
        return Occupancy::Unknown;
    }
    let mut in_use = false;
    for row in rows.iter().filter(|row| row.id != 0 && row.id != child && row.id != host) {
        match row.answer {
            None => in_use |= row.creator == child,
            Some(HostAnswer::Failed | HostAnswer::Unexpected) => return Occupancy::Unknown,
            Some(HostAnswer::Attached(id)) => in_use |= row.running && id == host,
            Some(HostAnswer::Unattached) => {}
            Some(HostAnswer::NotConnected(named)) => {
                // An ended process stays in the table while anything holds a handle to it, so
                // "gone" is "not running", and a creator that cannot be opened counts as running.
                let creator_gone = !rows
                    .iter()
                    .any(|other| other.id == row.creator && (other.running || other.answer.is_none()));
                let may_connect = named == row.creator && row.just_started && (row.creator == child || creator_gone);
                in_use |= row.running && may_connect;
            }
        }
    }
    if in_use {
        Occupancy::InUse
    } else {
        Occupancy::Free
    }
}

/// The job way. `active` is the number of processes running in the session's
/// job, `None` when the job could not be asked. The child itself has ended, so
/// any process still counted is another program. A process the child created
/// in the moment before the job was attached is outside the job, so the
/// process table is read as well for running processes the child created.
/// `rows` is `None` when the table could not be read.
#[cfg(windows)]
pub(super) fn occupancy_by_job(active: Option<u32>, rows: Option<&[ProcessRow]>, child: u32) -> Occupancy {
    match (active, rows) {
        (None, _) | (Some(0), None) => Occupancy::Unknown,
        (Some(0), Some(rows)) => {
            let child_left_one = rows
                .iter()
                .any(|row| row.creator == child && row.id != child && (row.answer.is_none() || row.running));
            if child_left_one {
                Occupancy::InUse
            } else {
                Occupancy::Free
            }
        }
        (Some(_), _) => Occupancy::InUse,
    }
}

/// The job a session's processes run in, as the exit watcher holds it.
#[cfg(windows)]
enum SessionJob {
    /// The session has no job: the console-host way answers.
    None,
    Held(std::os::windows::io::OwnedHandle),
    /// A job was given and could not be kept. Nothing answers for this session.
    Lost,
}

/// The exit watcher's view of one child. On Windows it holds its own handle to
/// the process, so a wait ends the moment the child does. Without a handle
/// every answer is the careful one: `wait` sleeps the whole time and the
/// console's occupancy is unknown, which is the path taken before the watcher
/// could wait on a process.
pub(super) struct ExitSignal {
    #[cfg(windows)]
    process: Option<std::os::windows::io::OwnedHandle>,
    #[cfg(windows)]
    job: SessionJob,
    #[cfg(windows)]
    ask: HostQuery,
    #[cfg(windows)]
    host: Mutex<HostSeen>,
    #[cfg(windows)]
    since: Instant,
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
            Self {
                process,
                job: SessionJob::None,
                ask: host_query_for_new_signals(),
                host: Mutex::new(HostSeen::NotYet),
                since: Instant::now(),
            }
        }
        #[cfg(not(windows))]
        {
            let _ = child;
            Self {}
        }
    }

    /// Answer from the job the session's processes run in, and never from the
    /// console host a process reports. The handle is copied, and needs the
    /// right to query the job.
    #[cfg(windows)]
    #[allow(dead_code)] // The close job allows breakaway, so its count cannot establish console occupancy.
    pub(super) fn with_job(mut self, job: std::os::windows::io::BorrowedHandle<'_>) -> Self {
        self.job = job.try_clone_to_owned().map_or(SessionJob::Lost, SessionJob::Held);
        self
    }

    /// Ask the child which console host serves it, and keep the answer.
    #[cfg(windows)]
    fn note_console_host(&self) -> HostSeen {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        let mut seen = self.host.lock().unwrap_or_else(|p| p.into_inner());
        if let (Some(process), SessionJob::None) = (&self.process, &self.job) {
            // Only a running child is asked: what an ended one answers is not relied on.
            if unsafe { windows_calls::is_running(HANDLE(process.as_raw_handle())) } {
                *seen = seen.note((self.ask)(process.as_raw_handle()), std::process::id());
            }
        }
        *seen
    }

    /// Return when the child has ended, or after `max` at the latest.
    pub(super) fn wait(&self, max: Duration) {
        #[cfg(windows)]
        if let Some(process) = &self.process {
            use std::os::windows::io::AsRawHandle;
            use windows::Win32::Foundation::{HANDLE, WAIT_FAILED, WAIT_TIMEOUT};
            use windows::Win32::System::Threading::WaitForSingleObject;
            let started = Instant::now();
            loop {
                // A new child that has not said yet is asked again soon, so one that ends
                // within its first poll tick has still been asked while it ran.
                let left = max.saturating_sub(started.elapsed());
                let waiting_for_host = self.note_console_host() == HostSeen::NotYet
                    && matches!(self.job, SessionJob::None)
                    && self.since.elapsed() < HOST_ASK_OFTEN_FOR;
                let slice = if waiting_for_host { left.min(HOST_ASK_AGAIN) } else { left };
                let millis = u32::try_from(slice.as_millis()).unwrap_or(u32::MAX - 1);
                let outcome = unsafe { WaitForSingleObject(HANDLE(process.as_raw_handle()), millis) };
                if outcome == WAIT_FAILED {
                    // Never spin on a handle that cannot be waited on.
                    std::thread::sleep(max.saturating_sub(started.elapsed()));
                    return;
                }
                if outcome != WAIT_TIMEOUT || started.elapsed() >= max {
                    return;
                }
            }
        }
        std::thread::sleep(max);
    }

    /// Whether a program other than the child still uses the child's console:
    /// the one question the exit path asks, answered in the one way this
    /// session has (see the module text).
    pub(super) fn occupancy(&self) -> Occupancy {
        #[cfg(windows)]
        if let Some(process) = &self.process {
            use std::os::windows::io::AsRawHandle;
            let child = unsafe { windows_calls::process_id(process.as_raw_handle()) };
            if child == 0 {
                return Occupancy::Unknown;
            }
            return match &self.job {
                SessionJob::Lost => Occupancy::Unknown,
                SessionJob::Held(job) => {
                    let active = unsafe { windows_calls::running_in_job(job.as_raw_handle()) };
                    // Nobody is asked for a console host on this path, and only the
                    // processes the child created are looked at.
                    let rows = unsafe { windows_calls::process_rows(|_| HostAnswer::Unattached, child, true) };
                    occupancy_by_job(active, rows.as_deref(), child)
                }
                SessionJob::None => match self.note_console_host() {
                    HostSeen::Is(host) => {
                        let look = || {
                            unsafe { windows_calls::process_rows(self.ask, child, false) }
                                .map_or(Occupancy::Unknown, |rows| occupancy_by_host(&rows, std::process::id(), child, host))
                        };
                        // The table is read row by row while processes come and go: a program
                        // created during one look, by a wrapper that ended during it, is in
                        // neither state that look can see. It is there for the next one.
                        match look() {
                            Occupancy::Free => {
                                std::thread::sleep(CONSOLE_RECHECK);
                                look()
                            }
                            other => other,
                        }
                    }
                    HostSeen::NotYet | HostSeen::Unusable => Occupancy::Unknown,
                },
            };
        }
        Occupancy::Unknown
    }

    /// Only `Occupancy::Free` lets the console be closed.
    pub(super) fn console_in_use(&self) -> bool {
        self.occupancy() != Occupancy::Free
    }
}

/// The query a new signal asks with. A test can put another in its place for
/// the sessions it starts on its own thread.
#[cfg(windows)]
fn host_query_for_new_signals() -> HostQuery {
    #[cfg(test)]
    if let Some(query) = HOST_QUERY_FOR_TEST.with(|query| query.get()) {
        return query;
    }
    windows_calls::ask_console_host
}

#[cfg(all(test, windows))]
thread_local! {
    static HOST_QUERY_FOR_TEST: std::cell::Cell<Option<HostQuery>> = const { std::cell::Cell::new(None) };
}

/// Scoped test-only replacement of the console-host query. Drop restores it.
#[cfg(all(test, windows))]
pub(super) struct HostQueryGuard {
    previous: Option<HostQuery>,
}

#[cfg(all(test, windows))]
impl HostQueryGuard {
    pub(super) fn arm(query: HostQuery) -> Self {
        Self { previous: HOST_QUERY_FOR_TEST.with(|current| current.replace(Some(query))) }
    }
}

#[cfg(all(test, windows))]
impl Drop for HostQueryGuard {
    fn drop(&mut self) {
        HOST_QUERY_FOR_TEST.with(|current| current.set(self.previous));
    }
}

/// The real query, and the same call with another information class, for tests.
#[cfg(all(test, windows))]
pub(super) fn ask_console_host(process: *mut std::ffi::c_void) -> HostAnswer {
    windows_calls::ask_console_host(process)
}

#[cfg(all(test, windows))]
pub(super) fn ask_with_class(process: *mut std::ffi::c_void, class: u32) -> HostAnswer {
    unsafe { windows_calls::ask(process, class) }
}

#[cfg(all(test, windows))]
pub(super) fn process_id_of(process: *mut std::ffi::c_void) -> u32 {
    unsafe { windows_calls::process_id(process) }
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
    use windows::Win32::System::JobObjects::{
        JobObjectBasicAccountingInformation, QueryInformationJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    };
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, GetProcessId, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    use super::{decode_host_answer, HostAnswer, ProcessRow};

    /// `STILL_ACTIVE`: the exit code of a process that has not ended.
    const STILL_ACTIVE: u32 = 259;
    /// The information class whose answer is the console host of a process.
    /// Microsoft's driver-kit headers give it a name (`ProcessConsoleHostProcess`
    /// in the Windows 7 kit) and its documentation says nothing about it.
    const CONSOLE_HOST_CLASS: u32 = 49;
    /// A process connects to its console as it starts. For this long after it
    /// is created, a process attached to nothing may still be about to attach.
    const STARTING: std::time::Duration = std::time::Duration::from_secs(3);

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

    pub(super) unsafe fn ask(process: *mut c_void, class: u32) -> HostAnswer {
        let mut value = 0usize;
        let status = NtQueryInformationProcess(
            process,
            class,
            (&mut value as *mut usize).cast(),
            std::mem::size_of::<usize>() as u32,
            std::ptr::null_mut(),
        );
        decode_host_answer(status, value)
    }

    pub(super) fn ask_console_host(process: *mut c_void) -> HostAnswer {
        unsafe { ask(process, CONSOLE_HOST_CLASS) }
    }

    pub(super) unsafe fn process_id(process: *mut c_void) -> u32 {
        GetProcessId(HANDLE(process))
    }

    /// Whether the process has not ended. One that cannot be asked counts as running.
    pub(super) unsafe fn is_running(process: HANDLE) -> bool {
        let mut code = 0u32;
        GetExitCodeProcess(process, &mut code).is_err() || code == STILL_ACTIVE
    }

    /// How many processes are running in `job`. `None` when it cannot be asked.
    pub(super) unsafe fn running_in_job(job: *mut c_void) -> Option<u32> {
        let mut counts = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        QueryInformationJobObject(
            Some(HANDLE(job)),
            JobObjectBasicAccountingInformation,
            (&mut counts as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
            std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
            None,
        )
        .ok()?;
        Some(counts.ActiveProcesses)
    }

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

    /// The process table, each process asked with `ask`. `child` is not asked,
    /// and with `only_created_by_child` neither is any process it did not
    /// create: those rows say nothing but who created them. `None` when the
    /// table could not be read.
    pub(super) unsafe fn process_rows(
        ask: impl Fn(*mut c_void) -> HostAnswer,
        child: u32,
        only_created_by_child: bool,
    ) -> Option<Vec<ProcessRow>> {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut rows: Vec<ProcessRow> = Vec::with_capacity(1024);
        let mut read = Process32FirstW(snapshot, &mut entry).is_ok();
        let complete = read;
        while read {
            let length = entry.szExeFile.iter().position(|&unit| unit == 0).unwrap_or(entry.szExeFile.len());
            let program = String::from_utf16_lossy(&entry.szExeFile[..length]);
            rows.push(ProcessRow {
                id: entry.th32ProcessID,
                creator: entry.th32ParentProcessID,
                console_host_program: program.eq_ignore_ascii_case("conhost.exe")
                    || program.eq_ignore_ascii_case("OpenConsole.exe"),
                answer: None,
                running: false,
                just_started: false,
            });
            read = Process32NextW(snapshot, &mut entry).is_ok();
        }
        let _ = CloseHandle(snapshot);
        if !complete {
            return None;
        }
        let examined = |row: &&mut ProcessRow| {
            row.id != 0 && row.id != child && (!only_created_by_child || row.creator == child)
        };
        for row in rows.iter_mut().filter(examined) {
            let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, row.id) else {
                continue;
            };
            // A process that has ended stays in the table while anything holds a handle to it. It is
            // attached to nothing and is not asked; one that ends while being asked is the same.
            row.running = is_running(process);
            row.answer = Some(if row.running { ask(process.0) } else { HostAnswer::Unattached });
            if matches!(row.answer, Some(HostAnswer::Failed)) && !is_running(process) {
                row.running = false;
                row.answer = Some(HostAnswer::Unattached);
            }
            row.just_started = row.running && just_started(process);
            let _ = CloseHandle(process);
        }
        Some(rows)
    }
}
