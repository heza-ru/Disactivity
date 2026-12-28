//! Discord IPC rich presence.
//!
//! A session keeps trying until it is shut down: Discord may start after the game,
//! or be restarted (Steam library mode asks for exactly that).

use std::io::{Error, ErrorKind, Read, Result as IoResult, Write};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::time::Duration;

const RETRY: Duration = Duration::from_secs(15);
/// Re-sending the activity doubles as a check that Discord is still there.
const HEARTBEAT: Duration = Duration::from_secs(30);
const OP_HANDSHAKE: u32 = 0;
const OP_FRAME: u32 = 1;
const OP_CLOSE: u32 = 2;
const MAX_FRAME: usize = 1 << 20;

#[derive(Debug, Clone, Default)]
pub struct Presence {
    pub client_id: String,
    pub details: Option<String>,
    pub state: Option<String>,
    /// 0 = Playing, 2 = Listening
    pub activity_type: u8,
    pub large_image: Option<String>,
    pub pid: Option<u32>,
}

impl Presence {
    fn activity(&self, start: u64) -> serde_json::Value {
        let mut activity = serde_json::json!({
            "type": self.activity_type,
            "timestamps": { "start": start },
        });
        // Discord rejects the whole activity if a text is shorter than two characters.
        for (key, text) in [("details", &self.details), ("state", &self.state)] {
            if let Some(text) = text.as_deref().map(str::trim).filter(|t| t.chars().count() >= 2) {
                activity[key] = text.chars().take(128).collect::<String>().into();
            }
        }
        if let Some(image) = &self.large_image {
            activity["assets"] = serde_json::json!({ "large_image": image });
        }
        activity
    }
}

/// Start a presence session. Dropping the returned sender ends it.
pub fn spawn(presence: Presence) -> Sender<()> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || run(&presence, &rx));
    tx
}

/// Waits; `true` means the session should end.
fn stopped(rx: &Receiver<()>, wait: Duration) -> bool {
    !matches!(rx.recv_timeout(wait), Err(RecvTimeoutError::Timeout))
}

enum End {
    Shutdown,
    /// Discord refused the client id; retrying cannot help.
    Rejected,
}

fn run(presence: &Presence, rx: &Receiver<()>) {
    let start = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    loop {
        if let Some(mut pipe) = connect() {
            if session(&mut pipe, presence, start, rx, HEARTBEAT).is_ok() {
                return;
            }
        }
        if stopped(rx, RETRY) {
            return;
        }
    }
}

/// `Err` = the connection was lost and is worth retrying.
fn session<S: Read + Write>(pipe: &mut S, presence: &Presence, start: u64, rx: &Receiver<()>, heartbeat: Duration) -> IoResult<End> {
    write_frame(pipe, OP_HANDSHAKE, &serde_json::json!({ "v": 1, "client_id": presence.client_id }))?;
    if read_frame(pipe)?.0 == OP_CLOSE {
        return Ok(End::Rejected);
    }
    let message = serde_json::json!({
        "cmd": "SET_ACTIVITY",
        "args": { "pid": presence.pid.unwrap_or_else(std::process::id), "activity": presence.activity(start) },
        "nonce": start.to_string(),
    });
    loop {
        write_frame(pipe, OP_FRAME, &message)?;
        if read_frame(pipe)?.0 == OP_CLOSE {
            return Err(Error::from(ErrorKind::ConnectionAborted));
        }
        if stopped(rx, heartbeat) {
            return Ok(End::Shutdown);
        }
    }
}

fn write_frame<W: Write>(pipe: &mut W, op: u32, payload: &serde_json::Value) -> IoResult<()> {
    let json = serde_json::to_vec(payload)?;
    let mut frame = Vec::with_capacity(8 + json.len());
    frame.extend_from_slice(&op.to_le_bytes());
    frame.extend_from_slice(&(json.len() as u32).to_le_bytes());
    frame.extend_from_slice(&json);
    pipe.write_all(&frame)
}

fn read_frame<R: Read>(pipe: &mut R) -> IoResult<(u32, Vec<u8>)> {
    let mut word = [0u8; 4];
    pipe.read_exact(&mut word)?;
    let op = u32::from_le_bytes(word);
    pipe.read_exact(&mut word)?;
    let len = u32::from_le_bytes(word) as usize;
    if len > MAX_FRAME {
        return Err(Error::from(ErrorKind::InvalidData));
    }
    let mut body = vec![0u8; len];
    pipe.read_exact(&mut body)?;
    Ok((op, body))
}

#[cfg(windows)]
fn connect() -> Option<std::fs::File> {
    (0..10).find_map(|i| {
        std::fs::OpenOptions::new().read(true).write(true).open(format!(r"\\.\pipe\discord-ipc-{i}")).ok()
    })
}

/// Lists pipe names instead of opening one, so no connection slot is used up.
#[cfg(windows)]
pub fn is_running() -> bool {
    std::fs::read_dir(r"\\.\pipe\")
        .map(|pipes| pipes.flatten().any(|p| p.file_name().to_string_lossy().starts_with("discord-ipc-")))
        .unwrap_or(false)
}

#[cfg(unix)]
fn socket_paths() -> impl Iterator<Item = std::path::PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(d) = std::env::var("XDG_RUNTIME_DIR") {
        dirs.push(format!("{d}/snap.discord"));
        dirs.push(format!("{d}/app/com.discordapp.Discord"));
        dirs.push(d);
    }
    if let Ok(d) = std::env::var("TMPDIR") {
        dirs.push(d);
    }
    dirs.push("/tmp".into());
    dirs.into_iter().flat_map(|d| (0..10).map(move |i| std::path::Path::new(&d).join(format!("discord-ipc-{i}"))))
}

#[cfg(unix)]
fn connect() -> Option<std::os::unix::net::UnixStream> {
    socket_paths().find_map(|p| std::os::unix::net::UnixStream::connect(p).ok())
}

#[cfg(unix)]
pub fn is_running() -> bool {
    socket_paths().any(|p| p.exists())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    struct Fake { input: Cursor<Vec<u8>>, output: Vec<u8> }
    impl Read for Fake { fn read(&mut self, b: &mut [u8]) -> IoResult<usize> { self.input.read(b) } }
    impl Write for Fake {
        fn write(&mut self, b: &[u8]) -> IoResult<usize> { self.output.write(b) }
        fn flush(&mut self) -> IoResult<()> { Ok(()) }
    }
    fn fake(ops: &[u32]) -> Fake {
        let mut input = Vec::new();
        for op in ops { write_frame(&mut input, *op, &serde_json::json!({})).unwrap(); }
        Fake { input: Cursor::new(input), output: Vec::new() }
    }

    #[test]
    fn short_texts_are_left_out() {
        let a = Presence { details: Some(" ".into()), state: Some("ok".into()), ..Default::default() }.activity(5);
        assert!(a.get("details").is_none());
        assert_eq!(a["state"], "ok");
    }

    #[test]
    fn session_ends_on_shutdown_retries_on_loss_and_gives_up_when_rejected() {
        let presence = Presence::default();
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let tick = Duration::from_millis(1);
        // Two replies, then the pipe is gone: must be reported as lost
        assert!(session(&mut fake(&[1, 1]), &presence, 0, &rx, tick).is_err());
        assert!(matches!(session(&mut fake(&[2]), &presence, 0, &rx, tick), Ok(End::Rejected)));
        drop(tx);
        assert!(matches!(session(&mut fake(&[1, 1]), &presence, 0, &rx, tick), Ok(End::Shutdown)));
    }
}
