//! Own the sidecar and every download engine it starts for the host's lifetime.
use std::{io, process::{Child, Command}};

#[cfg(unix)]
pub struct ProcessTree { group: libc::pid_t }

#[cfg(unix)]
impl ProcessTree {
    pub fn spawn(command: &mut Command) -> io::Result<(Child, Self)> {
        use std::os::unix::process::CommandExt;
        let child = command.process_group(0).spawn()?;
        let group = child.id() as libc::pid_t;
        Ok((child, Self { group }))
    }
    pub fn terminate(&self) {
        let group = -self.group;
        unsafe {
            if libc::kill(group, 0) != 0 { return; }
            libc::kill(group, libc::SIGTERM);
            // Paused Axel/aria2 processes cannot handle TERM until continued.
            libc::kill(group, libc::SIGCONT);
        }
        for _ in 0..20 {
            if unsafe { libc::kill(group, 0) } != 0 { return; }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        unsafe { libc::kill(group, libc::SIGKILL); }
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::{mem::{size_of, zeroed}, os::windows::{io::{AsRawHandle, FromRawHandle, OwnedHandle}, process::CommandExt}, ptr::{null, null_mut}};
    use windows_sys::Win32::{Foundation::INVALID_HANDLE_VALUE, System::{
        Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Thread32First, Thread32Next, THREADENTRY32, TH32CS_SNAPTHREAD},
        JobObjects::{AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE},
        Threading::{OpenThread, ResumeThread, CREATE_NO_WINDOW, CREATE_SUSPENDED, THREAD_SUSPEND_RESUME}
    }};
    pub struct ProcessTree { job: OwnedHandle }
    impl ProcessTree {
        pub fn spawn(command: &mut Command) -> io::Result<(Child, Self)> {
            unsafe {
                let raw = CreateJobObjectW(null(), null());
                if raw.is_null() { return Err(io::Error::last_os_error()); }
                let job = OwnedHandle::from_raw_handle(raw);
                let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if SetInformationJobObject(raw, JobObjectExtendedLimitInformation, (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(), size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32) == 0 {
                    return Err(io::Error::last_os_error());
                }
                // Assignment precedes the first instruction of the runtime. An engine
                // spawned during module initialization therefore also inherits the job.
                let mut child = command.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED).spawn()?;
                let attached = if AssignProcessToJobObject(raw, child.as_raw_handle()) == 0 { Err(io::Error::last_os_error()) } else { resume_primary_thread(child.id()) };
                if let Err(err) = attached { let _ = child.kill(); let _ = child.wait(); return Err(err); }
                Ok((child, Self { job }))
            }
        }
        pub fn terminate(&self) { unsafe { TerminateJobObject(self.job.as_raw_handle(), 1); } }
    }
    unsafe fn resume_primary_thread(pid: u32) -> io::Result<()> {
        let raw = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if raw == INVALID_HANDLE_VALUE { return Err(io::Error::last_os_error()); }
        let snapshot = OwnedHandle::from_raw_handle(raw);
        let mut entry: THREADENTRY32 = zeroed();
        entry.dwSize = size_of::<THREADENTRY32>() as u32;
        let mut next = Thread32First(snapshot.as_raw_handle(), &mut entry);
        while next != 0 {
            if entry.th32OwnerProcessID == pid {
                let raw_thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                if raw_thread == null_mut() { return Err(io::Error::last_os_error()); }
                let thread = OwnedHandle::from_raw_handle(raw_thread);
                if ResumeThread(thread.as_raw_handle()) == u32::MAX { return Err(io::Error::last_os_error()); }
                return Ok(());
            }
            entry.dwSize = size_of::<THREADENTRY32>() as u32;
            next = Thread32Next(snapshot.as_raw_handle(), &mut entry);
        }
        Err(io::Error::new(io::ErrorKind::NotFound, "suspended sidecar thread missing"))
    }
}
#[cfg(windows)]
pub use windows::ProcessTree;
