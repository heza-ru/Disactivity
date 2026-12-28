//! Steam library mode (ported from upstream `f0c2c35`, hardened for this fork).
//!
//! Many catalogue entries have no executable rule and are only detected when a
//! process runs from inside a Steam library folder. For those we either
//!   * drop the helper into a reserved `_disactivity` folder of an already
//!     installed game (Steam's own files are never touched), or
//!   * register a temporary manifest + library index entry for the app id.
//!
//! Everything registered is journalled to disk *before* Steam's files change, so
//! a crash is repaired on the next launch. Cleanup only ever removes entries that
//! are still recognisably ours.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const HELPER_DIR: &str = "_disactivity";
const HELPER_EXE: &str = "game.exe";
/// Size value written to the library index; Steam replaces it for real installs.
const INDEX_VALUE: &str = "0";

/// Serialises every read-modify-write of Steam's files and of the journal.
static STEAM_LOCK: Mutex<()> = Mutex::new(());

/// A temporary registration that must be undone eventually.
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct Registration {
    pub app_id: u32,
    pub steam_root: PathBuf,
}

/// Helper files prepared for one run. Dropping it removes the helper folder.
#[derive(Debug)]
pub struct SteamRun {
    pub exe_path: PathBuf,
    /// `true` when a new library entry was added, i.e. Discord must be restarted once.
    pub newly_registered: bool,
    helper_dir: PathBuf,
}

impl Drop for SteamRun {
    fn drop(&mut self) {
        // Windows can hold the image file briefly after the process exits.
        for attempt in 0..5 {
            if !self.helper_dir.exists() || fs::remove_dir_all(&self.helper_dir).is_ok() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(40 * (attempt + 1)));
        }
    }
}

// ─── VDF scanning ─────────────────────────────────────────────────────────────

#[derive(Debug, PartialEq)]
enum Token {
    /// Unescaped text and the byte offset where the quoted string starts.
    Str(String, usize),
    Open,
    Close(usize),
}

fn tokenize(src: &str) -> Vec<Token> {
    let mut out = Vec::new();
    let mut chars = src.char_indices().peekable();
    while let Some((at, c)) = chars.next() {
        match c {
            '{' => out.push(Token::Open),
            '}' => out.push(Token::Close(at)),
            '"' => {
                let mut text = String::new();
                while let Some((_, c)) = chars.next() {
                    match c {
                        '"' => break,
                        '\\' => {
                            if let Some((_, escaped)) = chars.next() {
                                text.push(escaped);
                            }
                        }
                        other => text.push(other),
                    }
                }
                out.push(Token::Str(text, at));
            }
            _ => {}
        }
    }
    out
}

/// One library in `libraryfolders.vdf`.
#[derive(Debug, Default)]
struct Library {
    path: PathBuf,
    /// Offset of the `}` closing this library's `apps` block.
    apps_close: Option<usize>,
    /// (app id, value, offset of the key)
    apps: Vec<(String, String, usize)>,
}

fn parse_libraries(src: &str) -> Result<Vec<Library>, String> {
    let mut libraries: Vec<Library> = Vec::new();
    let mut stack: Vec<String> = Vec::new();
    let mut pending: Option<(String, usize)> = None;
    for token in tokenize(src) {
        match token {
            Token::Str(text, at) => match pending.take() {
                None => pending = Some((text, at)),
                Some((key, key_at)) => {
                    if let Some(lib) = libraries.last_mut() {
                        if stack.len() == 2 && key == "path" {
                            lib.path = PathBuf::from(&text);
                        } else if stack.len() == 3 && stack[2] == "apps" {
                            lib.apps.push((key, text, key_at));
                        }
                    }
                }
            },
            Token::Open => {
                let (key, _) = pending.take().ok_or("Steam library index has an unsupported format")?;
                stack.push(key);
                if stack.len() == 2 {
                    libraries.push(Library::default());
                }
            }
            Token::Close(at) => {
                if stack.len() == 3 && stack[2] == "apps" {
                    if let Some(lib) = libraries.last_mut() {
                        lib.apps_close = Some(at);
                    }
                }
                stack.pop().ok_or("Steam library index has unbalanced braces")?;
            }
        }
    }
    if !stack.is_empty() {
        return Err("Steam library index has unbalanced braces".into());
    }
    Ok(libraries)
}

fn path_key(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/").trim_end_matches('/').to_lowercase()
}

fn library_for_root<'a>(libraries: &'a [Library], root: &Path) -> Option<&'a Library> {
    let want = path_key(root);
    libraries.iter().find(|l| path_key(&l.path) == want)
}

/// Reads the value of a flat `"key" "value"` pair from a manifest.
fn manifest_value(src: &str, wanted: &str) -> Option<String> {
    let mut pending: Option<String> = None;
    for token in tokenize(src) {
        match token {
            Token::Str(text, _) => match pending.take() {
                Some(key) if key.eq_ignore_ascii_case(wanted) => return Some(text),
                Some(_) => {}
                None => pending = Some(text),
            },
            _ => pending = None,
        }
    }
    None
}

fn is_safe_dir_name(name: &str) -> bool {
    !name.trim().is_empty() && name != "." && name != ".." && !name.contains(['/', '\\', ':'])
}

// ─── Paths ────────────────────────────────────────────────────────────────────

fn index_path(root: &Path) -> PathBuf {
    root.join("steamapps").join("libraryfolders.vdf")
}

fn manifest_path(library: &Path, app_id: u32) -> PathBuf {
    library.join("steamapps").join(format!("appmanifest_{app_id}.acf"))
}

fn placeholder_dir_name(app_id: u32) -> String {
    format!("Disactivity_{app_id}")
}

/// Write via a sibling temp file so Steam never sees a half-written index.
fn write_atomic(path: &Path, content: &str) -> std::io::Result<()> {
    let tmp = path.with_extension("disactivity-tmp");
    fs::write(&tmp, content)?;
    fs::rename(&tmp, path).inspect_err(|_| {
        let _ = fs::remove_file(&tmp);
    })
}

#[cfg(windows)]
fn registry_steam_path() -> Option<PathBuf> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let output = std::process::Command::new("reg")
        .args(["query", r"HKCU\Software\Valve\Steam", "/v", "SteamPath"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    parse_reg_output(&String::from_utf8_lossy(&output.stdout))
}

/// `    SteamPath    REG_SZ    c:/program files (x86)/steam` — the value may contain spaces.
#[cfg_attr(not(windows), allow(dead_code))]
fn parse_reg_output(text: &str) -> Option<PathBuf> {
    let value = text.lines().find_map(|l| l.split_once("REG_SZ"))?.1.trim();
    (!value.is_empty()).then(|| PathBuf::from(value.replace('/', "\\")))
}

#[cfg(windows)]
pub fn find_steam_root() -> Result<PathBuf, String> {
    let env_dir = |var: &str, tail: &str| std::env::var_os(var).map(|p| PathBuf::from(p).join(tail));
    [
        registry_steam_path(),
        env_dir("ProgramFiles(x86)", "Steam"),
        env_dir("ProgramFiles", "Steam"),
        env_dir("LOCALAPPDATA", "Programs/Steam"),
    ]
    .into_iter()
    .flatten()
    .find(|p| index_path(p).is_file())
    .ok_or_else(|| "Steam was not found on this PC. Install Steam to use Steam library mode.".into())
}

#[cfg(not(windows))]
pub fn find_steam_root() -> Result<PathBuf, String> {
    Err("Steam library mode is only available on Windows".into())
}

// ─── Journal ──────────────────────────────────────────────────────────────────

pub fn default_journal_path() -> Option<PathBuf> {
    dirs::config_dir().map(|p| p.join("disactivity").join("disactivity_steam_registrations.json"))
}

fn read_journal(journal: &Path) -> Vec<Registration> {
    fs::read_to_string(journal)
        .ok()
        .and_then(|c| serde_json::from_str(&c).ok())
        .unwrap_or_default()
}

fn write_journal(journal: &Path, entries: &[Registration]) -> Result<(), String> {
    if entries.is_empty() {
        return match fs::remove_file(journal) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        };
    }
    if let Some(dir) = journal.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(entries).map_err(|e| e.to_string())?;
    write_atomic(journal, &json).map_err(|e| e.to_string())
}

// ─── Register / unregister ────────────────────────────────────────────────────

fn add_index_entry(root: &Path, app_id: u32) -> Result<(), String> {
    let path = index_path(root);
    let mut content = fs::read_to_string(&path).map_err(|e| format!("Could not read Steam library index: {e}"))?;
    let libraries = parse_libraries(&content)?;
    let library = library_for_root(&libraries, root).ok_or("Steam's main library is missing from its index")?;
    let id = app_id.to_string();
    if library.apps.iter().any(|(key, _, _)| *key == id) {
        return Ok(());
    }
    let close = library.apps_close.ok_or("Steam library index has no apps section")?;
    // Insert as its own line ahead of the closing brace's indentation.
    let line_start = content[..close].rfind('\n').map_or(close, |i| i + 1);
    let at = if content[line_start..close].trim().is_empty() { line_start } else { close };
    content.insert_str(at, &format!("\t\t\t\"{id}\"\t\t\"{INDEX_VALUE}\"\n"));
    write_atomic(&path, &content).map_err(|e| format!("Could not update Steam library index: {e}"))
}

fn remove_index_entry(root: &Path, app_id: u32) -> Result<(), String> {
    let path = index_path(root);
    let content = match fs::read_to_string(&path) {
        Ok(c) => c,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.to_string()),
    };
    let libraries = parse_libraries(&content)?;
    let id = app_id.to_string();
    let Some((_, _, at)) = library_for_root(&libraries, root)
        .and_then(|l| l.apps.iter().find(|(key, value, _)| *key == id && value == INDEX_VALUE))
    else {
        return Ok(());
    };
    let start = content[..*at].rfind('\n').map_or(0, |i| i + 1);
    let end = content[*at..].find('\n').map_or(content.len(), |i| at + i + 1);
    let updated = format!("{}{}", &content[..start], &content[end..]);
    write_atomic(&path, &updated).map_err(|e| e.to_string())
}

/// Undo one registration. Leaves everything alone if Steam has since installed
/// real content into the placeholder folder.
fn unregister(reg: &Registration) -> Result<(), String> {
    let game_dir = reg.steam_root.join("steamapps").join("common").join(placeholder_dir_name(reg.app_id));
    let helper_dir = game_dir.join(HELPER_DIR);
    if helper_dir.exists() {
        // Still locked (e.g. helper running): report it so the journal retries later.
        fs::remove_dir_all(&helper_dir).map_err(|e| e.to_string())?;
    }
    let has_content = fs::read_dir(&game_dir).map(|mut d| d.next().is_some()).unwrap_or(false);
    if has_content {
        return Ok(());
    }
    let _ = fs::remove_dir(&game_dir);

    let manifest = manifest_path(&reg.steam_root, reg.app_id);
    match fs::read_to_string(&manifest) {
        Ok(content) => {
            if manifest_value(&content, "installdir").as_deref() != Some(&placeholder_dir_name(reg.app_id)) {
                return Ok(()); // a real install owns this app id now
            }
            fs::remove_file(&manifest).map_err(|e| e.to_string())?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    remove_index_entry(&reg.steam_root, reg.app_id)
}

/// Undo every journalled registration; failures stay journalled for next time.
pub fn cleanup_registrations(journal: &Path) {
    let _guard = STEAM_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let entries = read_journal(journal);
    if entries.is_empty() {
        return;
    }
    let failed: Vec<Registration> = entries
        .into_iter()
        .filter(|reg| {
            unregister(reg)
                .inspect_err(|e| eprintln!("[Disactivity] Steam cleanup for {} failed: {e}", reg.app_id))
                .is_err()
        })
        .collect();
    if let Err(e) = write_journal(journal, &failed) {
        eprintln!("[Disactivity] Steam journal write failed: {e}");
    }
}

/// Install directory of `app_id` in any of Steam's libraries.
fn find_installed(root: &Path, libraries: &[Library], app_id: u32) -> Result<Option<PathBuf>, String> {
    let roots = std::iter::once(root.to_path_buf()).chain(libraries.iter().map(|l| l.path.clone()));
    for library in roots {
        let Ok(content) = fs::read_to_string(manifest_path(&library, app_id)) else { continue };
        let dir = manifest_value(&content, "installdir")
            .filter(|d| is_safe_dir_name(d))
            .ok_or("Steam manifest has no safe install directory")?;
        return Ok(Some(library.join("steamapps").join("common").join(dir)));
    }
    Ok(None)
}

pub fn prepare(root: &Path, journal: &Path, app_id: u32, name: &str, helper: &[u8]) -> Result<SteamRun, String> {
    let _guard = STEAM_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let index = fs::read_to_string(index_path(root)).map_err(|e| format!("Could not read Steam library index: {e}"))?;
    let libraries = parse_libraries(&index)?;

    let (game_dir, new_registration) = match find_installed(root, &libraries, app_id)? {
        Some(dir) => (dir, None),
        None => {
            let reg = Registration { app_id, steam_root: root.to_path_buf() };
            let mut entries = read_journal(journal);
            if !entries.contains(&reg) {
                entries.push(reg.clone());
            }
            write_journal(journal, &entries)?;
            let dir = placeholder_dir_name(app_id);
            (root.join("steamapps").join("common").join(dir), Some(reg))
        }
    };

    let write_files = || -> Result<PathBuf, String> {
        if new_registration.is_some() {
            let safe_name: String = name.chars().filter(|c| !c.is_control() && !matches!(c, '"' | '\\')).collect();
            let dir = placeholder_dir_name(app_id);
            let acf = format!(
                "\"AppState\"\n{{\n\t\"appid\"\t\t\"{app_id}\"\n\t\"universe\"\t\t\"1\"\n\t\"name\"\t\t\"{safe_name}\"\n\t\"StateFlags\"\t\t\"4\"\n\t\"installdir\"\t\t\"{dir}\"\n\t\"AutoUpdateBehavior\"\t\t\"1\"\n}}\n"
            );
            write_atomic(&manifest_path(root, app_id), &acf)
                .map_err(|e| format!("Failed to register Steam game: {e}"))?;
            add_index_entry(root, app_id)?;
        }
        let helper_dir = game_dir.join(HELPER_DIR);
        fs::create_dir_all(&helper_dir).map_err(|e| format!("Failed to create Steam game directory: {e}"))?;
        fs::write(helper_dir.join(HELPER_EXE), helper)
            .map_err(|e| format!("Failed to write Steam activity process: {e}"))?;
        Ok(helper_dir)
    };

    match write_files() {
        Ok(helper_dir) => Ok(SteamRun {
            exe_path: helper_dir.join(HELPER_EXE),
            newly_registered: new_registration.is_some(),
            helper_dir,
        }),
        Err(e) => {
            let _ = fs::remove_dir_all(game_dir.join(HELPER_DIR));
            if let Some(reg) = new_registration {
                if unregister(&reg).is_ok() {
                    let rest: Vec<_> = read_journal(journal).into_iter().filter(|r| *r != reg).collect();
                    let _ = write_journal(journal, &rest);
                }
            }
            Err(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        _tmp: tempfile::TempDir,
        root: PathBuf,
        second: PathBuf,
        journal: PathBuf,
        original: String,
    }

    fn fixture() -> Fixture {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("Steam");
        let second = tmp.path().join("Games");
        for lib in [&root, &second] {
            fs::create_dir_all(lib.join("steamapps").join("common")).unwrap();
        }
        let esc = |p: &Path| p.to_string_lossy().replace('\\', "\\\\");
        let original = format!(
            "\"libraryfolders\"\n{{\n\t\"0\"\n\t{{\n\t\t\"path\"\t\t\"{}\"\n\t\t\"label\"\t\t\"\"\n\t\t\"apps\"\n\t\t{{\n\t\t\t\"228980\"\t\t\"123456\"\n\t\t}}\n\t}}\n\t\"1\"\n\t{{\n\t\t\"path\"\t\t\"{}\"\n\t\t\"apps\"\n\t\t{{\n\t\t\t\"730\"\t\t\"999\"\n\t\t}}\n\t}}\n}}\n",
            esc(&root),
            esc(&second)
        );
        fs::write(index_path(&root), &original).unwrap();
        let journal = tmp.path().join("cfg").join("journal.json");
        Fixture { root, second, journal, original, _tmp: tmp }
    }

    fn index(f: &Fixture) -> String {
        fs::read_to_string(index_path(&f.root)).unwrap()
    }

    #[test]
    fn registers_then_restores_index_byte_for_byte() {
        let f = fixture();
        let run = prepare(&f.root, &f.journal, 42, "A \"quoted\" \\ game", b"exe").unwrap();
        assert!(run.newly_registered);
        assert_eq!(fs::read(&run.exe_path).unwrap(), b"exe");
        let libs = parse_libraries(&index(&f)).unwrap();
        assert!(libs[0].apps.iter().any(|a| a.0 == "42"));
        assert!(!libs[1].apps.iter().any(|a| a.0 == "42"));
        let acf = fs::read_to_string(manifest_path(&f.root, 42)).unwrap();
        assert_eq!(manifest_value(&acf, "installdir").unwrap(), "Disactivity_42");

        let exe = run.exe_path.clone();
        drop(run);
        assert!(!exe.exists());
        assert!(manifest_path(&f.root, 42).exists(), "registration outlives a single run");

        cleanup_registrations(&f.journal);
        assert_eq!(index(&f), f.original);
        assert!(!manifest_path(&f.root, 42).exists());
        assert!(!f.root.join("steamapps/common/Disactivity_42").exists());
        assert!(!f.journal.exists());
    }

    #[test]
    fn second_run_does_not_ask_for_another_restart() {
        let f = fixture();
        drop(prepare(&f.root, &f.journal, 42, "G", b"x").unwrap());
        let again = prepare(&f.root, &f.journal, 42, "G", b"x").unwrap();
        assert!(!again.newly_registered);
        assert_eq!(read_journal(&f.journal).len(), 1);
    }

    #[test]
    fn game_installed_in_second_library_is_left_intact() {
        let f = fixture();
        let acf = "\"AppState\"\n{\n\t\"appid\"\t\"730\"\n\t\"installdir\"\t\"Counter Strike\"\n}\n";
        fs::write(manifest_path(&f.second, 730), acf).unwrap();
        let game = f.second.join("steamapps/common/Counter Strike");
        fs::create_dir_all(&game).unwrap();
        fs::write(game.join("real.exe"), b"real").unwrap();

        let run = prepare(&f.root, &f.journal, 730, "CS", b"x").unwrap();
        assert!(!run.newly_registered);
        assert!(run.exe_path.starts_with(&game));
        assert!(!manifest_path(&f.root, 730).exists());
        drop(run);
        cleanup_registrations(&f.journal);

        assert_eq!(index(&f), f.original);
        assert_eq!(fs::read(game.join("real.exe")).unwrap(), b"real");
        assert!(!game.join(HELPER_DIR).exists());
        assert_eq!(fs::read_to_string(manifest_path(&f.second, 730)).unwrap(), acf);
    }

    #[test]
    fn cleanup_keeps_a_real_install_made_after_registration() {
        let f = fixture();
        drop(prepare(&f.root, &f.journal, 42, "G", b"x").unwrap());
        let dir = f.root.join("steamapps/common/Disactivity_42");
        fs::write(dir.join("real.pak"), b"data").unwrap();
        cleanup_registrations(&f.journal);
        assert!(dir.join("real.pak").exists());
        assert!(manifest_path(&f.root, 42).exists());
    }

    #[test]
    fn unsupported_index_fails_without_leaving_files() {
        let f = fixture();
        let broken = "\"libraryfolders\"\n{\n\t\"0\"\n\t{\n";
        fs::write(index_path(&f.root), broken).unwrap();
        assert!(prepare(&f.root, &f.journal, 42, "G", b"x").is_err());
        assert_eq!(index(&f), broken);
        assert!(!manifest_path(&f.root, 42).exists());
    }

    #[test]
    fn rejects_manifest_that_escapes_the_library() {
        let f = fixture();
        fs::write(manifest_path(&f.root, 42), "\"AppState\"\n{\n\"installdir\" \"..\"\n}").unwrap();
        assert!(prepare(&f.root, &f.journal, 42, "G", b"x").is_err());
    }

    #[test]
    fn registry_value_with_spaces() {
        let out = "\r\nHKEY_CURRENT_USER\\Software\\Valve\\Steam\r\n    SteamPath    REG_SZ    c:/program files (x86)/steam\r\n\r\n";
        assert_eq!(parse_reg_output(out).unwrap(), PathBuf::from(r"c:\program files (x86)\steam"));
    }
}
