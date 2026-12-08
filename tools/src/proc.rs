//! Running external programs with a time limit, in their own process group.

use std::io::Read;
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub struct Finished {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub code: Option<i32>,
    pub timed_out: bool,
    /// More output arrived than `cap`; the excess was dropped.
    pub clipped: bool,
}

impl Finished {
    pub fn out(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
    pub fn err(&self) -> String {
        String::from_utf8_lossy(&self.stderr).into_owned()
    }
}

fn pump<R: Read + Send + 'static>(mut pipe: R, cap: usize) -> std::thread::JoinHandle<(Vec<u8>, bool)> {
    std::thread::spawn(move || {
        let mut kept = Vec::new();
        let mut clipped = false;
        let mut buf = [0u8; 16 * 1024];
        loop {
            match pipe.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let room = cap.saturating_sub(kept.len());
                    if n > room {
                        clipped = true;
                    }
                    kept.extend_from_slice(&buf[..n.min(room)]);
                }
            }
        }
        (kept, clipped)
    })
}

fn kill_group(pid: u32) {
    // A negative pid addresses the whole process group the child leads.
    let target = format!("-{pid}");
    for program in ["/bin/kill", "/usr/bin/kill", "kill"] {
        let sent = Command::new(program).args(["-KILL", &target]).stdout(Stdio::null()).stderr(Stdio::null()).status();
        if sent.is_ok() {
            break;
        }
    }
}

/// Runs `cmd` to completion or until `limit` passes, then kills its whole process group.
pub fn run_limited(mut cmd: Command, limit: Duration, cap: usize) -> Result<Finished, String> {
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).process_group(0);
    let mut child = cmd.spawn().map_err(|e| format!("cannot run {}: {e}", cmd.get_program().to_string_lossy()))?;
    let out = pump(child.stdout.take().expect("piped stdout"), cap);
    let err = pump(child.stderr.take().expect("piped stderr"), cap);
    let start = Instant::now();
    let mut timed_out = false;
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        if start.elapsed() >= limit {
            timed_out = true;
            kill_group(child.id());
            let _ = child.kill();
            break child.wait().map_err(|e| e.to_string())?;
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    // Descendants that kept the pipes open must not stall the readers after the group is gone.
    kill_group(child.id());
    let (stdout, clipped_out) = out.join().unwrap_or_default();
    let (stderr, clipped_err) = err.join().unwrap_or_default();
    Ok(Finished { stdout, stderr, code: status.code(), timed_out, clipped: clipped_out || clipped_err })
}

/// True when `program --version` (or the given probe arguments) runs successfully.
pub fn available(program: &str, probe: &[&str]) -> bool {
    let mut cmd = Command::new(program);
    cmd.args(probe);
    run_limited(cmd, Duration::from_secs(20), 64 * 1024).map(|f| f.code == Some(0)).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn captures_output_and_exit_code() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "echo hi; echo oops >&2; exit 3"]);
        let done = run_limited(cmd, Duration::from_secs(5), 1000).unwrap();
        assert_eq!(done.out().trim(), "hi");
        assert_eq!(done.err().trim(), "oops");
        assert_eq!(done.code, Some(3));
    }

    #[test]
    fn kills_slow_commands_and_their_children() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "sleep 30 & wait"]);
        let start = Instant::now();
        let done = run_limited(cmd, Duration::from_millis(200), 1000).unwrap();
        assert!(done.timed_out);
        assert!(start.elapsed() < Duration::from_secs(5));
    }
}
