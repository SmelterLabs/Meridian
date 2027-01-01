//! A second Runtime, started as the services start it: the built program in a process of its own.

use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

const LOCK_FILE: &str = "termhost.lock";

/// Ends the process and removes the folder whatever the test finds.
struct Cleanup(Vec<Child>, PathBuf);

impl Drop for Cleanup {
    fn drop(&mut self) {
        for child in &mut self.0 {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = std::fs::remove_dir_all(&self.1);
    }
}

fn exit_within(child: &mut Child, limit: Duration) -> Option<ExitStatus> {
    let start = Instant::now();
    while start.elapsed() < limit {
        if let Some(status) = child.try_wait().expect("the second Runtime can be asked") {
            return Some(status);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    None
}

/// Not a test: what the stand-in below runs, until it is ended.
#[test]
#[ignore = "run by the test below as the live Runtime"]
fn stand_in_for_a_live_runtime() {
    std::thread::sleep(Duration::from_secs(60));
}

#[test]
fn a_live_runtime_named_by_the_lock_stops_a_second_one() {
    let root = std::env::temp_dir().join(format!("meridian-single-instance-{}", std::process::id()));
    let data = root.join("com.smelterlabs.meridian");
    std::fs::create_dir_all(&data).expect("data folder");
    let mut cleanup = Cleanup(Vec::new(), root.clone());

    // A live process counts as a Runtime by its program file. A real one would take the fixed ports.
    let program = root.join(Path::new(env!("CARGO_BIN_EXE_meridian-runtime")).file_name().expect("program name"));
    std::fs::copy(std::env::current_exe().expect("own program file"), &program).expect("stand-in");
    let live = Command::new(&program)
        .args(["--exact", "stand_in_for_a_live_runtime", "--ignored"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("the stand-in starts");
    let named = live.id().to_string();
    cleanup.0.push(live);
    std::fs::write(data.join(LOCK_FILE), &named).expect("lock file");

    let log = root.join("second.log");
    let second = Command::new(env!("CARGO_BIN_EXE_meridian-runtime"))
        .env("LOCALAPPDATA", &root)
        .env("APPDATA", &root)
        .stdout(Stdio::null())
        .stderr(std::fs::File::create(&log).expect("log"))
        .spawn()
        .expect("the second Runtime starts");
    cleanup.0.push(second);
    let status = exit_within(&mut cleanup.0[1], Duration::from_secs(20));
    let said = std::fs::read_to_string(&log).unwrap_or_default();

    assert!(cleanup.0[0].try_wait().expect("the stand-in can be asked").is_none(), "the stand-in ended too early");
    assert_eq!(status.and_then(|status| status.code()), Some(1), "the second Runtime was not stopped: {said}");
    assert!(said.contains("a healthy meridian-runtime instance is already running"), "it stopped for another reason: {said}");
    assert!(!said.contains("listening"), "it opened a port first: {said}");
    assert_eq!(std::fs::read_to_string(data.join(LOCK_FILE)).expect("lock file"), named, "it took the lock over");
}
