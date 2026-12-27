//! One Windows job object per terminal, so a close can end the terminal's process tree with native calls
//! instead of starting `taskkill.exe` and waiting for it (a quarter of a second on a quiet computer, most
//! of a second on a busy one).
//!
//! The job is a fast list of the processes the terminal started; it is NOT what decides who dies.
//! `TerminateJobObject` would also end a program that detached itself and whose launcher has exited (an
//! editor, a build daemon), which `taskkill /T` leaves running. So the rule stays the one taskkill
//! applies: the root process and every process whose chain of parents leads to it. The job supplies the
//! candidates and each candidate's parent id is read from the process itself. One read of the system's
//! process table then finds a descendant that is in the chain but not in the job: one started in the
//! moment before the job was attached, or created with `CREATE_BREAKAWAY_FROM_JOB`.
//!
//! A terminal whose job could not be created or attached has no `TerminalJob`, and its close runs
//! taskkill as before.

#[cfg(not(windows))]
pub(super) struct TerminalJob;

#[cfg(not(windows))]
impl TerminalJob {
    pub(super) fn attach(_child: &dyn portable_pty::Child) -> Option<Self> {
        None
    }
}

#[cfg(all(test, windows))]
pub(super) use imp::process_table;
#[cfg(windows)]
pub(super) use imp::TerminalJob;

#[cfg(windows)]
mod imp {
    use std::collections::HashMap;
    use std::ffi::c_void;

    use portable_pty::Child;
    use windows::Win32::Foundation::{CloseHandle, E_ACCESSDENIED, FILETIME, HANDLE, WAIT_OBJECT_0};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation,
        QueryInformationJobObject, SetInformationJobObject, JOBOBJECT_BASIC_PROCESS_ID_LIST,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_BREAKAWAY_OK,
    };
    use windows::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    };

    use crate::host_processes::NtQueryInformationProcess;

    /// Bound on repeated looks at one process list. A look that finds no new descendant ends the
    /// loop, so a tree that is not growing costs two looks at the job and one at the process table.
    const MAX_PASSES: usize = 4;

    pub(in crate::pty) struct TerminalJob {
        job: HANDLE,
    }

    // A job handle is a reference to a kernel object and may be used from any thread.
    unsafe impl Send for TerminalJob {}
    unsafe impl Sync for TerminalJob {}

    impl Drop for TerminalJob {
        fn drop(&mut self) {
            // The job has no kill-on-close limit: closing the handle ends nobody.
            let _ = unsafe { CloseHandle(self.job) };
        }
    }

    /// A process as the kill rule sees it. `created` tells a real child from a newer process that
    /// was handed a dead parent's id: a child is never older than its parent.
    #[derive(Clone, Copy)]
    struct Member {
        pid: u32,
        parent: u32,
        created: u64,
    }

    /// An open handle, closed on drop.
    struct Opened(HANDLE);

    impl Drop for Opened {
        fn drop(&mut self) {
            let _ = unsafe { CloseHandle(self.0) };
        }
    }

    impl Opened {
        fn process(pid: u32) -> Result<Self, windows_core::Error> {
            let rights = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE;
            unsafe { OpenProcess(rights, false, pid) }.map(Self)
        }

        /// `None` for a process that cannot be opened or read: it has exited, or it is one this
        /// user may not end.
        fn member(pid: u32) -> Option<(Member, Self)> {
            let opened = Self::process(pid).ok()?;
            Some((Member { pid, parent: opened.parent()?, created: opened.created()? }, opened))
        }

        fn created(&self) -> Option<u64> {
            let mut created = FILETIME::default();
            let (mut exited, mut kernel, mut user) = (FILETIME::default(), FILETIME::default(), FILETIME::default());
            unsafe { GetProcessTimes(self.0, &mut created, &mut exited, &mut kernel, &mut user) }.ok()?;
            Some(((created.dwHighDateTime as u64) << 32) | created.dwLowDateTime as u64)
        }

        fn parent(&self) -> Option<u32> {
            /// `PROCESS_BASIC_INFORMATION`; `parent` is the id of the process that created this one.
            #[repr(C)]
            struct Basic {
                exit_status: i32,
                peb: *mut c_void,
                affinity: usize,
                priority: i32,
                pid: usize,
                parent: usize,
            }
            const PROCESS_BASIC_INFORMATION: u32 = 0;
            let mut basic = std::mem::MaybeUninit::<Basic>::zeroed();
            let status = unsafe {
                NtQueryInformationProcess(
                    self.0 .0,
                    PROCESS_BASIC_INFORMATION,
                    basic.as_mut_ptr().cast(),
                    std::mem::size_of::<Basic>() as u32,
                    std::ptr::null_mut(),
                )
            };
            (status >= 0).then(|| unsafe { basic.assume_init() }.parent as u32)
        }
    }

    /// The tree being ended: every process chosen so far, by id. A member stays after it has been
    /// ended, so a process it started just before is still recognised as its child.
    #[derive(Default)]
    struct Tree {
        members: HashMap<u32, Member>,
        /// Why a process in the tree could not be ended.
        refused: Vec<String>,
    }

    impl Tree {
        fn is_child(&self, candidate: &Member) -> bool {
            !self.members.contains_key(&candidate.pid)
                && self
                    .members
                    .get(&candidate.parent)
                    .is_some_and(|parent| candidate.created >= parent.created)
        }

        /// Take in the candidates whose chain of parents reaches the tree and end them, the deepest
        /// first as taskkill does. Returns how many joined.
        fn end_descendants(&mut self, mut candidates: Vec<(Member, Opened)>) -> usize {
            let mut joined: Vec<(Member, Opened)> = Vec::new();
            loop {
                let before = joined.len();
                let mut rest = Vec::with_capacity(candidates.len());
                for (member, opened) in candidates {
                    if self.is_child(&member) {
                        self.members.insert(member.pid, member);
                        joined.push((member, opened));
                    } else {
                        rest.push((member, opened));
                    }
                }
                candidates = rest;
                if joined.len() == before {
                    break;
                }
            }
            for (member, opened) in joined.iter().rev() {
                self.end(member, opened);
            }
            joined.len()
        }

        fn end(&mut self, member: &Member, opened: &Opened) {
            if let Err(error) = unsafe { TerminateProcess(opened.0, 1) } {
                // Ending a process that has just exited is refused too; that is not a failure.
                if unsafe { WaitForSingleObject(opened.0, 0) } != WAIT_OBJECT_0 {
                    self.refused.push(format!("end {}: {error}", member.pid));
                }
            }
        }

        /// Descendants among the job's processes. No process table is read.
        fn end_in_job(&mut self, job: &TerminalJob) -> Result<(), String> {
            for _ in 0..MAX_PASSES {
                let candidates = job
                    .process_ids()?
                    .into_iter()
                    .filter(|pid| !self.members.contains_key(pid))
                    // One that cannot be opened is left for the process table pass to judge.
                    .filter_map(Opened::member)
                    .collect();
                if self.end_descendants(candidates) == 0 {
                    break;
                }
            }
            Ok(())
        }

        /// Descendants that are in the chain of parents but not in the job. Only a process whose
        /// parent is already in the tree is opened, so with none this is one read of the table.
        fn end_outside_job(&mut self) -> Result<(), String> {
            for _ in 0..MAX_PASSES {
                let mut candidates = Vec::new();
                for (pid, parent) in process_table()? {
                    if self.members.contains_key(&pid) || !self.members.contains_key(&parent) {
                        continue;
                    }
                    match Opened::process(pid) {
                        Ok(opened) => {
                            if let (Some(parent), Some(created)) = (opened.parent(), opened.created()) {
                                candidates.push((Member { pid, parent, created }, opened));
                            }
                        }
                        // Refused rather than gone: taskkill gets its turn at this one.
                        Err(error) if error.code() == E_ACCESSDENIED => {
                            self.refused.push(format!("open {pid}: {error}"));
                        }
                        Err(_) => {}
                    }
                }
                if self.end_descendants(candidates) == 0 {
                    break;
                }
            }
            Ok(())
        }
    }

    impl TerminalJob {
        /// Create a job and put the terminal's root process in it; every process started from then
        /// on by a process in the job is in it from birth. `None` when Windows refuses a step, and
        /// the caller closes this terminal with taskkill.
        pub(in crate::pty) fn attach(child: &dyn Child) -> Option<Self> {
            let process = child.as_raw_handle()?;
            #[cfg(test)]
            if super::attach_refused() {
                return None;
            }
            let job = Self { job: unsafe { CreateJobObjectW(None, None) }.ok()? };
            // Without this limit, a program in the terminal that starts another with
            // CREATE_BREAKAWAY_FROM_JOB would be refused where today it succeeds.
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_BREAKAWAY_OK;
            unsafe {
                SetInformationJobObject(
                    job.job,
                    JobObjectExtendedLimitInformation,
                    (&raw const limits).cast(),
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            }
            .ok()?;
            unsafe { AssignProcessToJobObject(job.job, HANDLE(process as _)) }.ok()?;
            Some(job)
        }

        /// Test-only: whether `pid` is in this job.
        #[cfg(test)]
        pub(in crate::pty) fn contains(&self, pid: u32) -> bool {
            self.process_ids().is_ok_and(|ids| ids.contains(&pid))
        }

        /// The ids of the processes now in the job.
        fn process_ids(&self) -> Result<Vec<u32>, String> {
            let header = std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList);
            let word = std::mem::size_of::<usize>();
            let mut room = 256usize;
            loop {
                // Words, so the id list that follows the header is aligned.
                let mut buffer = vec![0usize; header.div_ceil(word) + room];
                let read = unsafe {
                    QueryInformationJobObject(
                        Some(self.job),
                        JobObjectBasicProcessIdList,
                        buffer.as_mut_ptr().cast(),
                        (buffer.len() * word) as u32,
                        None,
                    )
                };
                let list = buffer.as_ptr().cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
                let (assigned, listed) =
                    unsafe { ((*list).NumberOfAssignedProcesses as usize, (*list).NumberOfProcessIdsInList as usize) };
                // A list that did not fit is reported as an error with the count that would.
                if assigned > room && room < 1 << 20 {
                    room = assigned * 2;
                    continue;
                }
                read.map_err(|error| format!("job process list: {error}"))?;
                let ids = unsafe { buffer.as_ptr().cast::<u8>().add(header).cast::<usize>() };
                return Ok((0..listed.min(room)).map(|at| unsafe { *ids.add(at) } as u32).collect());
            }
        }

        /// End `root` and every process whose chain of parents leads to it: the set
        /// `taskkill /PID <root> /T /F` ends. `Err` means part of the tree may be left, and the
        /// caller runs taskkill.
        pub(in crate::pty) fn end_tree(&self, root: u32) -> Result<(), String> {
            let (root_member, root_process) =
                Opened::member(root).ok_or_else(|| format!("process {root} could not be opened"))?;
            let mut tree = Tree::default();
            tree.members.insert(root, root_member);
            tree.end_in_job(self)?;
            tree.end(&root_member, &root_process);
            // What a member started while the tree was being ended.
            tree.end_in_job(self)?;
            tree.end_outside_job()?;
            if tree.refused.is_empty() {
                Ok(())
            } else {
                Err(tree.refused.join("; "))
            }
        }
    }

    /// Every process on the system as (id, parent's id).
    pub(in crate::pty) fn process_table() -> Result<Vec<(u32, u32)>, String> {
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }
            .map(Opened)
            .map_err(|error| format!("process snapshot failed: {error}"))?;
        let mut entry =
            PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        unsafe { Process32FirstW(snapshot.0, &mut entry) }
            .map_err(|error| format!("process snapshot could not be read: {error}"))?;
        let mut table = Vec::with_capacity(1024);
        loop {
            table.push((entry.th32ProcessID, entry.th32ParentProcessID));
            if unsafe { Process32NextW(snapshot.0, &mut entry) }.is_err() {
                return Ok(table);
            }
        }
    }
}

// Test-only: while set, `attach` on this thread fails, as it does when Windows refuses a job.
#[cfg(test)]
thread_local! {
    static ATTACH_REFUSED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(all(test, windows))]
fn attach_refused() -> bool {
    ATTACH_REFUSED.with(|refused| refused.get())
}

/// Scoped test-only switch: terminals started on this thread get no job until it is dropped.
#[cfg(test)]
pub(super) struct NoJobGuard;

#[cfg(test)]
impl NoJobGuard {
    pub(super) fn arm() -> Self {
        ATTACH_REFUSED.with(|refused| refused.set(true));
        Self
    }
}

#[cfg(test)]
impl Drop for NoJobGuard {
    fn drop(&mut self) {
        ATTACH_REFUSED.with(|refused| refused.set(false));
    }
}
