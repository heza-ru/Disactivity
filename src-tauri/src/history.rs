//! Local session history: one record per finished simulation.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const MAX_RECORDS: usize = 5_000;
/// Accidental start/stop clicks are not worth remembering.
const MIN_SESSION_MS: i64 = 5_000;

static HISTORY_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct SessionRecord {
    pub game_id: String,
    pub name: String,
    #[serde(default)]
    pub icon_hash: Option<String>,
    /// Unix milliseconds
    pub started_at: i64,
    pub ended_at: i64,
}

fn default_path() -> Option<PathBuf> {
    dirs::config_dir().map(|p| p.join("disactivity").join("disactivity_history.json"))
}

fn read(path: &Path) -> Vec<SessionRecord> {
    fs::read_to_string(path).ok().and_then(|c| serde_json::from_str(&c).ok()).unwrap_or_default()
}

fn append(path: &Path, new: Vec<SessionRecord>) -> Result<(), String> {
    let _guard = HISTORY_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let new: Vec<_> = new.into_iter().filter(|r| r.ended_at - r.started_at >= MIN_SESSION_MS).collect();
    if new.is_empty() {
        return Ok(());
    }
    let mut all = read(path);
    all.extend(new);
    if all.len() > MAX_RECORDS {
        all.drain(..all.len() - MAX_RECORDS);
    }
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, serde_json::to_string(&all).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

pub fn record(new: Vec<SessionRecord>) {
    if let Some(path) = default_path() {
        if let Err(e) = append(&path, new) {
            eprintln!("[Disactivity] could not save history: {e}");
        }
    }
}

#[tauri::command]
pub fn get_history() -> Vec<SessionRecord> {
    default_path().map(|p| read(&p)).unwrap_or_default()
}

#[tauri::command]
pub fn clear_history() -> Result<(), String> {
    let _guard = HISTORY_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    match default_path().map(fs::remove_file) {
        Some(Err(e)) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(start: i64, len: i64) -> SessionRecord {
        SessionRecord { game_id: "1".into(), name: "G".into(), icon_hash: None, started_at: start, ended_at: start + len }
    }

    #[test]
    fn appends_skips_blips_and_caps() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("a").join("h.json");
        append(&path, vec![rec(0, 1_000)]).unwrap();
        assert!(!path.exists());
        append(&path, vec![rec(0, 60_000)]).unwrap();
        append(&path, vec![rec(1, 60_000)]).unwrap();
        assert_eq!(read(&path).len(), 2);
        append(&path, (0..MAX_RECORDS as i64).map(|i| rec(100 + i, 60_000)).collect()).unwrap();
        let all = read(&path);
        assert_eq!(all.len(), MAX_RECORDS);
        assert_eq!(all[0].started_at, 100);
    }
}
