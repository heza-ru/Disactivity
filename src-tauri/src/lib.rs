use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Mutex;
use std::thread;
use tauri::{Emitter, Manager};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tokio::sync::broadcast;

const DISCORD_GAMES_API_URL: &str = "https://discord.com/api/v9/games/detectable";
const DISCORD_NON_GAMES_API_URL: &str = "https://discord.com/api/v9/applications/non-games/detectable";

const REMOTE_DEFAULT_PORT: u16 = 7523;

// v3 stores only what the UI needs (see `Game`).
const CACHE_FILE_NAME: &str = "disactivity_games_cache_v3.json";
const OLD_CACHE_FILE_NAMES: [&str; 2] = ["disactivity_games_cache.json", "disactivity_games_cache_v2.json"];
/// Used when the user has not configured an application of their own.
const DEFAULT_CLIENT_ID: &str = "1498099063659298948";
const CUSTOM_GAMES_FILE_NAME: &str = "disactivity_custom_games.json";
const API_KEYS_FILE_NAME: &str = "disactivity_api_keys.json";
const METADATA_CACHE_FILE_NAME: &str = "disactivity_metadata_cache.json";
const DISCOVERY_CACHE_FILE_NAME: &str = "disactivity_discovery_cache.json";
const TWITCH_TOKEN_FILE_NAME: &str = "disactivity_twitch_token.json";
const PROFILES_FILE_NAME: &str = "disactivity_profiles.json";
const SCHEDULES_FILE_NAME: &str = "disactivity_schedules.json";

const CACHE_EXPIRY_DAYS: i64 = 2;
const METADATA_CACHE_EXPIRY_DAYS: i64 = 7;
const DISCOVERY_CACHE_EXPIRY_HOURS: i64 = 24;
const METADATA_CACHE_MAX_ENTRIES: usize = 500;
const KEYRING_SERVICE: &str = "disactivity";

mod discord;
mod favorites;
mod history;
mod steam;

#[cfg(target_os = "windows")]
const SLAVE_EXE: &[u8] = include_bytes!("../slave/target/release/slave.exe");

#[cfg(not(target_os = "windows"))]
const SLAVE_EXE: &[u8] = include_bytes!("../slave/target/release/slave");

// ─── Core types ───────────────────────────────────────────────────────────────

/// Helper files on disk; removed on drop once the process is dead.
#[allow(dead_code)]
enum RunFiles {
    Temp(tempfile::TempDir),
    Steam(steam::SteamRun),
}

struct RunningGame {
    process: Child,
    #[allow(dead_code)]
    files: RunFiles,
    ipc_shutdown: Option<std::sync::mpsc::Sender<()>>,
    name: String,
    icon_hash: Option<String>,
    started_at: i64,
}

/// A running simulation as seen by the UI.
#[derive(Debug, Serialize, Clone)]
pub struct RunningSession {
    pub game_id: String,
    pub name: String,
    pub icon_hash: Option<String>,
    /// Unix milliseconds
    pub started_at: i64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
struct TwitchToken {
    access_token: String,
    expires_at: DateTime<Utc>,
}

struct AppState {
    running_games: Mutex<HashMap<String, RunningGame>>,
    starting_games: Mutex<HashSet<String>>,
    minimize_to_tray: Mutex<bool>,
    twitch_token: Mutex<Option<TwitchToken>>,
    custom_presence_shutdown: Mutex<Option<std::sync::mpsc::Sender<()>>>,
    idle_watcher_shutdown: Mutex<Option<std::sync::mpsc::Sender<()>>>,
    schedule_watcher_shutdown: Mutex<Option<std::sync::mpsc::Sender<()>>>,
    media_watcher_shutdown: Mutex<Option<std::sync::mpsc::Sender<()>>>,
    ide_watcher_shutdown: Mutex<Option<std::sync::mpsc::Sender<()>>>,
    remote_server_shutdown: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    remote_event_tx: Mutex<Option<broadcast::Sender<String>>>,
    remote_port: Mutex<u16>,
    applied_settings: Mutex<Option<StartupUiSettings>>,
    catalogue_refreshing: std::sync::atomic::AtomicBool,
    remote_pin: Mutex<Option<String>>,
}

fn lock_or_recover<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ─── Game / API types ─────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Executable {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Game {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executables: Option<Vec<Executable>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steam_app_id: Option<u32>,
    /// Only read from Discord's API; reduced to `steam_app_id` for our own use.
    #[serde(default, skip_serializing)]
    third_party_skus: Vec<GameSku>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct GameSku {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub sku: Option<String>,
    pub distributor: String,
}

impl Game {
    fn has_windows_executable(&self) -> bool {
        self.executables.as_deref().and_then(select_best_executable).is_some()
    }

    /// Keep games we can run, with 20k+ entries stripped to what is used.
    fn into_catalogue_entry(mut self) -> Option<Self> {
        self.steam_app_id = std::mem::take(&mut self.third_party_skus).iter()
            .filter(|s| s.distributor == "steam")
            .find_map(|s| s.id.as_ref().or(s.sku.as_ref())?.parse().ok().filter(|id| *id > 0));
        self.executables = self.executables.filter(|e| !e.is_empty());
        self.icon_hash = self.icon_hash.filter(|h| !h.is_empty());
        (self.executables.is_some() || self.steam_app_id.is_some()).then_some(self)
    }
}

/// Parse entry by entry so one malformed record cannot hide the whole catalogue.
fn parse_games(values: Vec<serde_json::Value>) -> Vec<Game> {
    values.into_iter()
        .filter_map(|v| serde_json::from_value::<Game>(v).ok())
        .filter_map(Game::into_catalogue_entry)
        .collect()
}

#[derive(Debug, Serialize, Deserialize)]
struct CacheData {
    timestamp: DateTime<Utc>,
    games: Vec<Game>,
}

// ─── Keyring helpers ──────────────────────────────────────────────────────────

fn keyring_get(key: &str) -> Option<String> {
    keyring::Entry::new(KEYRING_SERVICE, key)
        .ok()
        .and_then(|e| e.get_password().ok())
        .filter(|s| !s.is_empty())
}

/// `true` once the value can be read back, i.e. the keyring really works here.
fn keyring_set(key: &str, value: &str) -> bool {
    keyring::Entry::new(KEYRING_SERVICE, key).is_ok_and(|e| e.set_password(value).is_ok())
        && keyring_get(key).as_deref() == Some(value)
}

fn keyring_delete(key: &str) {
    if let Ok(e) = keyring::Entry::new(KEYRING_SERVICE, key) {
        let _ = e.delete_password();
    }
}

// ─── API Keys ─────────────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone, Default)]
pub struct ApiKeys {
    pub igdb_client_id: Option<String>,
    pub igdb_client_secret: Option<String>,
    pub rawg_api_key: Option<String>,
    pub media_client_id: Option<String>,
    pub ide_client_id: Option<String>,
}

fn get_api_keys_path() -> Option<PathBuf> {
    dirs::config_dir().map(|p| p.join("disactivity").join(API_KEYS_FILE_NAME))
}

fn read_api_keys() -> ApiKeys {
    let mut keys = ApiKeys {
        igdb_client_id: keyring_get("igdb_client_id"),
        igdb_client_secret: keyring_get("igdb_client_secret"),
        rawg_api_key: keyring_get("rawg_api_key"),
        media_client_id: keyring_get("media_client_id"),
        ide_client_id: keyring_get("ide_client_id"),
    };
    // A file exists if the keyring does not work here, or was left by an older version
    // that always kept a plain-text copy. Saving again removes it where possible.
    let from_file = get_api_keys_path()
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|c| serde_json::from_str::<ApiKeys>(&c).ok());
    if let Some(file) = from_file {
        keys.igdb_client_id = keys.igdb_client_id.or(file.igdb_client_id);
        keys.igdb_client_secret = keys.igdb_client_secret.or(file.igdb_client_secret);
        keys.rawg_api_key = keys.rawg_api_key.or(file.rawg_api_key);
        keys.media_client_id = keys.media_client_id.or(file.media_client_id);
        keys.ide_client_id = keys.ide_client_id.or(file.ide_client_id);
        let _ = write_api_keys(&keys);
    }
    keys
}

fn write_api_keys(keys: &ApiKeys) -> Result<(), String> {
    let mut in_keyring = true;
    for (name, val) in [
        ("igdb_client_id", &keys.igdb_client_id),
        ("igdb_client_secret", &keys.igdb_client_secret),
        ("rawg_api_key", &keys.rawg_api_key),
        ("media_client_id", &keys.media_client_id),
        ("ide_client_id", &keys.ide_client_id),
    ] {
        match val.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(v) => in_keyring &= keyring_set(name, v.trim()),
            None => keyring_delete(name),
        }
    }
    let path = get_api_keys_path().ok_or("Could not determine config directory")?;
    if in_keyring {
        // Secrets stay out of plain files; the file is only for systems without a keyring.
        return match fs::remove_file(&path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        };
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let content = serde_json::to_string(keys).map_err(|e| e.to_string())?;
    fs::write(&path, content).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn get_api_keys() -> ApiKeys {
    read_api_keys()
}

#[tauri::command]
fn set_api_keys(
    igdb_client_id: Option<String>,
    igdb_client_secret: Option<String>,
    rawg_api_key: Option<String>,
    media_client_id: Option<String>,
    ide_client_id: Option<String>,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    let before = read_api_keys();
    write_api_keys(&ApiKeys {
        igdb_client_id, igdb_client_secret, rawg_api_key,
        media_client_id: media_client_id.clone(), ide_client_id: ide_client_id.clone(),
    })?;
    // Running watchers hold on to the id they were started with
    if before.media_client_id != media_client_id && lock_or_recover(&state.media_watcher_shutdown).is_some() {
        set_media_watcher_impl(state.inner(), app.clone(), true)?;
    }
    if before.ide_client_id != ide_client_id && lock_or_recover(&state.ide_watcher_shutdown).is_some() {
        set_ide_watcher_impl(state.inner(), app, true)?;
    }
    Ok(())
}

// ─── IGDB / Twitch token ──────────────────────────────────────────────────────

fn get_twitch_token_path() -> Option<PathBuf> {
    dirs::config_dir().map(|p| p.join("disactivity").join(TWITCH_TOKEN_FILE_NAME))
}

fn load_twitch_token_from_disk() -> Option<TwitchToken> {
    let path = get_twitch_token_path()?;
    let content = fs::read_to_string(&path).ok()?;
    let token: TwitchToken = serde_json::from_str(&content).ok()?;
    // Only use if still valid (with 5-min buffer)
    if token.expires_at > Utc::now() + Duration::minutes(5) {
        Some(token)
    } else {
        None
    }
}

fn save_twitch_token_to_disk(token: &TwitchToken) {
    let Some(path) = get_twitch_token_path() else { return };
    if let Some(parent) = path.parent() { let _ = fs::create_dir_all(parent); }
    if let Ok(content) = serde_json::to_string(token) {
        let _ = fs::write(&path, content);
    }
}

async fn get_twitch_token(
    client_id: &str,
    client_secret: &str,
    cached: &Mutex<Option<TwitchToken>>,
) -> Result<String, String> {
    {
        let guard = lock_or_recover(cached);
        if let Some(ref t) = *guard {
            if t.expires_at > Utc::now() + Duration::minutes(5) {
                return Ok(t.access_token.clone());
            }
        }
    }

    let client = reqwest::Client::new();
    let resp: serde_json::Value = client
        .post("https://id.twitch.tv/oauth2/token")
        .query(&[
            ("client_id", client_id),
            ("client_secret", client_secret),
            ("grant_type", "client_credentials"),
        ])
        .send()
        .await
        .map_err(|e| format!("Twitch token request failed: {}", e))?
        .json()
        .await
        .map_err(|e| format!("Twitch token parse failed: {}", e))?;

    let access_token = resp["access_token"]
        .as_str()
        .ok_or("No access_token in Twitch response")?
        .to_string();
    let expires_in = resp["expires_in"].as_i64().unwrap_or(3600);

    let new_token = TwitchToken {
        access_token: access_token.clone(),
        expires_at: Utc::now() + Duration::seconds(expires_in),
    };
    save_twitch_token_to_disk(&new_token);
    *lock_or_recover(cached) = Some(new_token);

    Ok(access_token)
}

// ─── IGDB Metadata ────────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct GameMetadata {
    pub cover_url: Option<String>,
    pub release_date: Option<i64>,
    pub genres: Vec<String>,
    pub platforms: Vec<String>,
    pub publishers: Vec<String>,
    pub developers: Vec<String>,
    pub rating: Option<f64>,
    pub summary: Option<String>,
    pub igdb_name: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct MetadataCache {
    timestamp: DateTime<Utc>,
    data: HashMap<String, GameMetadata>,
}

fn get_metadata_cache_path() -> Option<PathBuf> {
    dirs::cache_dir().map(|p| p.join(METADATA_CACHE_FILE_NAME))
}

fn read_metadata_cache() -> HashMap<String, GameMetadata> {
    let Some(path) = get_metadata_cache_path() else { return HashMap::new() };
    let Ok(content) = fs::read_to_string(&path) else { return HashMap::new() };
    let Ok(cache): Result<MetadataCache, _> = serde_json::from_str(&content) else {
        return HashMap::new()
    };
    if Utc::now().signed_duration_since(cache.timestamp).num_days() < METADATA_CACHE_EXPIRY_DAYS {
        cache.data
    } else {
        HashMap::new()
    }
}

fn save_metadata_cache(data: &HashMap<String, GameMetadata>) {
    let Some(path) = get_metadata_cache_path() else { return };
    let trimmed: HashMap<String, GameMetadata> = if data.len() > METADATA_CACHE_MAX_ENTRIES {
        data.iter()
            .take(METADATA_CACHE_MAX_ENTRIES)
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    } else {
        data.clone()
    };
    let cache = MetadataCache { timestamp: Utc::now(), data: trimmed };
    if let Ok(content) = serde_json::to_string(&cache) {
        let _ = fs::write(&path, content);
    }
}

fn normalize_game_name(name: &str) -> String {
    name.chars()
        .filter(|c| c.is_alphanumeric() || c.is_whitespace())
        .collect::<String>()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

#[tauri::command]
async fn fetch_igdb_metadata(
    game_name: String,
    state: tauri::State<'_, AppState>,
) -> Result<Option<GameMetadata>, String> {
    let keys = read_api_keys();
    let (client_id, client_secret) = match (&keys.igdb_client_id, &keys.igdb_client_secret) {
        (Some(id), Some(secret)) if !id.trim().is_empty() && !secret.trim().is_empty() => {
            (id.trim().to_string(), secret.trim().to_string())
        }
        _ => return Ok(None),
    };

    let normalized = normalize_game_name(&game_name);

    let mut cache = read_metadata_cache();
    if let Some(meta) = cache.get(&normalized) {
        return Ok(Some(meta.clone()));
    }

    let access_token = get_twitch_token(&client_id, &client_secret, &state.twitch_token).await?;

    let body = format!(
        "fields name,cover.url,first_release_date,genres.name,platforms.abbreviation,involved_companies.publisher,involved_companies.developer,involved_companies.company.name,rating,summary; search \"{}\"; limit 3; where version_parent = null;",
        game_name.replace('"', "\\\"")
    );

    let client = reqwest::Client::new();
    let resp = client
        .post("https://api.igdb.com/v4/games")
        .header("Client-ID", &client_id)
        .header("Authorization", format!("Bearer {}", access_token))
        .header("Content-Type", "text/plain")
        .body(body)
        .send()
        .await
        .map_err(|e| format!("IGDB request failed: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("IGDB API error: {}", resp.status()));
    }

    let games: Vec<serde_json::Value> = resp.json().await.map_err(|e| e.to_string())?;
    if games.is_empty() { return Ok(None); }

    let best = &games[0];
    let cover_url = best["cover"]["url"].as_str().map(|url| {
        let without_scheme = url.trim_start_matches("//");
        let big = without_scheme.replace("t_thumb", "t_cover_big");
        if big.starts_with("http") { big } else { format!("https://{}", big) }
    });

    let genres = best["genres"]
        .as_array()
        .map(|arr| arr.iter().filter_map(|g| g["name"].as_str().map(String::from)).collect())
        .unwrap_or_default();

    let platforms = best["platforms"]
        .as_array()
        .map(|arr| arr.iter().filter_map(|p| p["abbreviation"].as_str().map(String::from)).collect())
        .unwrap_or_default();

    let mut publishers: Vec<String> = Vec::new();
    let mut developers: Vec<String> = Vec::new();
    if let Some(companies) = best["involved_companies"].as_array() {
        for c in companies {
            let name = c["company"]["name"].as_str().map(String::from);
            let is_publisher = c["publisher"].as_bool().unwrap_or(false);
            let is_developer = c["developer"].as_bool().unwrap_or(false);
            if let Some(company_name) = name {
                if is_publisher && !publishers.contains(&company_name) {
                    publishers.push(company_name.clone());
                }
                if is_developer && !developers.contains(&company_name) {
                    developers.push(company_name);
                }
            }
        }
    }

    let metadata = GameMetadata {
        cover_url,
        release_date: best["first_release_date"].as_i64(),
        genres,
        platforms,
        publishers,
        developers,
        rating: best["rating"].as_f64(),
        summary: best["summary"].as_str().map(String::from),
        igdb_name: best["name"].as_str().map(String::from),
    };

    cache.insert(normalized, metadata.clone());
    save_metadata_cache(&cache);
    Ok(Some(metadata))
}

// ─── RAWG Discovery ───────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DiscoveryGame {
    pub rawg_id: i64,
    pub name: String,
    pub background_image: Option<String>,
    pub rating: Option<f64>,
    pub released: Option<String>,
    pub genres: Vec<String>,
    pub platforms: Vec<String>,
    pub metacritic: Option<i64>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DiscoveryData {
    pub trending: Vec<DiscoveryGame>,
    pub new_releases: Vec<DiscoveryGame>,
}

#[derive(Debug, Serialize, Deserialize)]
struct DiscoveryCacheData {
    timestamp: DateTime<Utc>,
    data: DiscoveryData,
}

#[derive(Debug, Deserialize)]
struct FreeToGameEntry {
    id: i64,
    title: String,
    #[serde(default)] thumbnail: Option<String>,
    #[serde(default)] genre: Option<String>,
    #[serde(default)] platform: Option<String>,
    #[serde(default)] release_date: Option<String>,
}

fn get_discovery_cache_path() -> Option<PathBuf> {
    dirs::cache_dir().map(|p| p.join(DISCOVERY_CACHE_FILE_NAME))
}

fn read_discovery_cache() -> Option<DiscoveryData> {
    let path = get_discovery_cache_path()?;
    let content = fs::read_to_string(&path).ok()?;
    let cache: DiscoveryCacheData = serde_json::from_str(&content).ok()?;
    if Utc::now().signed_duration_since(cache.timestamp).num_hours() < DISCOVERY_CACHE_EXPIRY_HOURS {
        Some(cache.data)
    } else {
        None
    }
}

fn save_discovery_cache(data: &DiscoveryData) {
    let Some(path) = get_discovery_cache_path() else { return };
    let cache = DiscoveryCacheData { timestamp: Utc::now(), data: data.clone() };
    if let Ok(content) = serde_json::to_string(&cache) {
        let _ = fs::write(&path, content);
    }
}

fn parse_rawg_game(game: &serde_json::Value) -> Option<DiscoveryGame> {
    let rawg_id = game["id"].as_i64()?;
    let name = game["name"].as_str()?.to_string();
    let background_image = game["background_image"].as_str().map(String::from);
    let rating = game["rating"].as_f64().filter(|&r| r > 0.0);
    let released = game["released"].as_str().map(String::from);
    let metacritic = game["metacritic"].as_i64();
    let genres = game["genres"].as_array()
        .map(|a| a.iter().filter_map(|g| g["name"].as_str().map(String::from)).collect())
        .unwrap_or_default();
    let platforms = game["platforms"].as_array()
        .map(|a| a.iter().filter_map(|p| p["platform"]["name"].as_str().map(String::from)).collect())
        .unwrap_or_default();
    Some(DiscoveryGame { rawg_id, name, background_image, rating, released, genres, platforms, metacritic })
}

async fn freetogame_fetch(sort_by: &str) -> Result<Vec<DiscoveryGame>, String> {
    let url = format!("https://www.freetogame.com/api/games?sort-by={}", sort_by);
    let resp = reqwest::Client::new()
        .get(&url)
        .header("User-Agent", "Disactivity/0.1.0")
        .send()
        .await
        .map_err(|e| format!("FreeToGame request failed: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("FreeToGame API error: {}", resp.status()));
    }
    let entries: Vec<FreeToGameEntry> = resp.json().await.map_err(|e| e.to_string())?;
    Ok(entries.into_iter().take(12).map(|e| DiscoveryGame {
        rawg_id: e.id,
        name: e.title,
        background_image: e.thumbnail,
        rating: None,
        released: e.release_date,
        genres: e.genre.map(|g| vec![g]).unwrap_or_default(),
        platforms: e.platform.map(|p| vec![p]).unwrap_or_default(),
        metacritic: None,
    }).collect())
}

async fn rawg_fetch(url: &str) -> Result<Vec<DiscoveryGame>, String> {
    let resp = reqwest::Client::new()
        .get(url)
        .header("User-Agent", "Disactivity/0.1.0")
        .send()
        .await
        .map_err(|e| format!("RAWG request failed: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("RAWG API error: {}", resp.status()));
    }
    let body: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    Ok(body["results"].as_array()
        .map(|a| a.iter().filter_map(parse_rawg_game).collect())
        .unwrap_or_default())
}

#[tauri::command]
async fn fetch_discovery(force_refresh: bool) -> Result<DiscoveryData, String> {
    if !force_refresh {
        if let Some(cached) = read_discovery_cache() { return Ok(cached); }
    }
    let keys = read_api_keys();
    let rawg_key = keys.rawg_api_key.as_deref()
        .filter(|k| !k.trim().is_empty())
        .map(str::to_string);
    let data = if let Some(rawg_key) = rawg_key {
        let today = Utc::now().date_naive();
        let six_months_ago = today - Duration::days(180);
        let trending_url = format!(
            "https://api.rawg.io/api/games?key={}&ordering=-added&page_size=12&metacritic=70,100", rawg_key
        );
        let new_releases_url = format!(
            "https://api.rawg.io/api/games?key={}&dates={},{}&ordering=-rating&page_size=12&platforms=4&metacritic=60,100",
            rawg_key, six_months_ago.format("%Y-%m-%d"), today.format("%Y-%m-%d")
        );
        let (tr, nr) = tokio::join!(rawg_fetch(&trending_url), rawg_fetch(&new_releases_url));
        DiscoveryData { trending: tr.unwrap_or_default(), new_releases: nr.unwrap_or_default() }
    } else {
        let (tr, nr) = tokio::join!(
            freetogame_fetch("popularity"),
            freetogame_fetch("release-date")
        );
        DiscoveryData { trending: tr.unwrap_or_default(), new_releases: nr.unwrap_or_default() }
    };
    if data.trending.is_empty() && data.new_releases.is_empty() {
        // Offline or rate limited: don't remember "nothing" for a day
        return Ok(read_discovery_cache().unwrap_or(data));
    }
    save_discovery_cache(&data);
    Ok(data)
}

// ─── Games cache ──────────────────────────────────────────────────────────────

fn get_cache_path() -> Option<PathBuf> {
    dirs::cache_dir().map(|p| p.join(CACHE_FILE_NAME))
}

fn read_cache() -> Option<CacheData> {
    let content = fs::read_to_string(get_cache_path()?).ok()?;
    serde_json::from_str(&content).ok()
}

fn write_cache(games: &[Game]) -> Result<(), String> {
    let path = get_cache_path().ok_or("Could not determine cache directory")?;
    let content = serde_json::to_string(&CacheData { timestamp: Utc::now(), games: games.to_vec() })
        .map_err(|e| e.to_string())?;
    // Swap in the finished file: a crash mid-write must not lose the catalogue
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, content).and_then(|_| fs::rename(&tmp, &path)).map_err(|e| e.to_string())?;
    for old in OLD_CACHE_FILE_NAMES {
        let _ = fs::remove_file(path.with_file_name(old));
    }
    Ok(())
}

/// The cache file with its games left as raw JSON. The webview parses them anyway,
/// so going through Rust types would only double the work.
#[derive(Deserialize)]
struct RawCache<'a> {
    timestamp: DateTime<Utc>,
    #[serde(borrow)]
    games: &'a serde_json::value::RawValue,
}

// ─── Custom games ─────────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone)]
struct CustomGame { id: String, name: String, executable: String }

fn get_custom_games_path() -> Option<PathBuf> {
    dirs::config_dir().map(|p| p.join("disactivity").join(CUSTOM_GAMES_FILE_NAME))
}

fn read_custom_games() -> Vec<CustomGame> {
    let Some(path) = get_custom_games_path() else { return Vec::new() };
    let Ok(content) = fs::read_to_string(&path) else { return Vec::new() };
    serde_json::from_str(&content).unwrap_or_default()
}

fn write_custom_games(games: &[CustomGame]) -> Result<(), String> {
    let path = get_custom_games_path().ok_or("Could not determine config directory")?;
    if let Some(p) = path.parent() { fs::create_dir_all(p).map_err(|e| e.to_string())?; }
    fs::write(&path, serde_json::to_string(games).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

fn custom_game_to_game(cg: &CustomGame) -> Game {
    Game {
        id: cg.id.clone(), name: cg.name.clone(), icon_hash: None,
        executables: Some(vec![Executable { name: cg.executable.clone(), os: Some("win32".into()) }]),
        aliases: vec![],
        steam_app_id: None,
        third_party_skus: vec![],
    }
}

fn generate_custom_id() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    format!("custom_{}", SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0))
}

fn validate_executable_name(exe: &str) -> Result<(), String> {
    let t = exe.trim();
    if t.is_empty() { return Err("Executable name cannot be empty".into()); }
    if !t.to_lowercase().ends_with(".exe") { return Err("Executable must end with .exe".into()); }
    if t.contains("..") { return Err("Executable path cannot contain '..'".into()); }
    if t.len() >= 2 && t.chars().nth(1) == Some(':') {
        return Err("Executable must be a relative path, not an absolute one".into());
    }
    if t.contains([':', '*', '?', '"', '<', '>', '|']) || t.chars().any(char::is_control) {
        return Err("Executable name contains characters Windows does not allow".into());
    }
    Ok(())
}

#[tauri::command]
fn get_custom_games() -> Vec<Game> {
    read_custom_games().iter().map(custom_game_to_game).collect()
}

#[tauri::command]
fn add_custom_game(name: String, executable: String, game_id: Option<String>) -> Result<Game, String> {
    if name.trim().is_empty() { return Err("Game name cannot be empty".into()); }
    validate_executable_name(&executable)?;
    let mut games = read_custom_games();
    // Undoing a delete passes the old id, which keeps the favourite and the playtime
    let id = game_id
        .filter(|id| id.starts_with("custom_") && games.iter().all(|g| &g.id != id))
        .unwrap_or_else(generate_custom_id);
    let cg = CustomGame { id, name: name.trim().into(), executable: executable.trim().into() };
    let game = custom_game_to_game(&cg);
    games.push(cg);
    write_custom_games(&games)?;
    Ok(game)
}

#[tauri::command]
fn remove_custom_game(game_id: String) -> Result<(), String> {
    let mut games = read_custom_games();
    games.retain(|g| g.id != game_id);
    write_custom_games(&games)
}

// ─── Discord API fetch ────────────────────────────────────────────────────────

async fn fetch_from_api() -> Result<Vec<Game>, String> {
    let client = reqwest::Client::new();
    let rg = client.get(DISCORD_GAMES_API_URL).header("User-Agent", "Disactivity/0.1.0")
        .send().await.map_err(|e| format!("Failed to fetch games: {}", e))?;
    if !rg.status().is_success() { return Err(format!("API returned status: {}", rg.status())); }

    let rng = client.get(DISCORD_NON_GAMES_API_URL).header("User-Agent", "Disactivity/0.1.0")
        .send().await.map_err(|e| format!("Failed to fetch non-games: {}", e))?;

    let raw: Vec<serde_json::Value> = rg.json().await.map_err(|e| format!("Failed to parse response: {}", e))?;
    let mut games = parse_games(raw);
    if games.is_empty() { return Err("The games catalogue came back empty".into()); }
    if rng.status().is_success() {
        games.extend(parse_games(rng.json().await.unwrap_or_default()));
    }
    Ok(games)
}

/// Returns `{ games, from_cache }`. An outdated cache is served at once and refreshed
/// in the background, followed by a `games-updated` event.
#[tauri::command]
async fn fetch_games(force_refresh: bool, app: tauri::AppHandle) -> Result<tauri::ipc::Response, String> {
    if !force_refresh {
        let content = get_cache_path().and_then(|p| fs::read_to_string(p).ok()).unwrap_or_default();
        if let Ok(cache) = serde_json::from_str::<RawCache>(&content) {
            if Utc::now().signed_duration_since(cache.timestamp).num_days() >= CACHE_EXPIRY_DAYS {
                refresh_in_background(app);
            }
            return Ok(tauri::ipc::Response::new(format!("{{\"from_cache\":true,\"games\":{}}}", cache.games.get())));
        }
    }
    let games = fetch_from_api().await?;
    if let Err(e) = write_cache(&games) { eprintln!("Warning: Failed to write cache: {}", e); }
    let body = serde_json::json!({ "from_cache": false, "games": games }).to_string();
    Ok(tauri::ipc::Response::new(body))
}

fn refresh_in_background(app: tauri::AppHandle) {
    use std::sync::atomic::Ordering;
    if app.state::<AppState>().catalogue_refreshing.swap(true, Ordering::SeqCst) { return; }
    tauri::async_runtime::spawn(async move {
        let result = fetch_from_api().await.and_then(|games| write_cache(&games));
        app.state::<AppState>().catalogue_refreshing.store(false, Ordering::SeqCst);
        match result {
            Ok(()) => { let _ = app.emit("games-updated", ()); }
            Err(e) => eprintln!("[Disactivity] background refresh failed: {e}"),
        }
    });
}

#[tauri::command]
fn get_cache_info() -> Option<String> {
    let content = fs::read_to_string(get_cache_path()?).ok()?;
    Some(serde_json::from_str::<RawCache>(&content).ok()?.timestamp.to_rfc3339())
}

// ─── Game execution ───────────────────────────────────────────────────────────

fn select_best_executable(executables: &[Executable]) -> Option<String> {
    executables.iter()
        .filter(|e| e.os.as_deref() == Some("win32") && !e.name.starts_with('>'))
        .min_by_key(|e| (e.name.matches('/').count() + e.name.matches('\\').count(), e.name.len()))
        .map(|e| e.name.clone())
}

/// Creates a randomised temp directory (prevents guessable paths) and writes slave.exe into it.
fn setup_game_executable(game_id: &str, exe_path: &str) -> Result<(tempfile::TempDir, PathBuf), String> {
    let disactivity_base = std::env::temp_dir().join("disactivity");
    fs::create_dir_all(&disactivity_base).map_err(|e| e.to_string())?;

    let temp_dir = tempfile::Builder::new()
        .prefix(game_id)
        .tempdir_in(&disactivity_base)
        .map_err(|e| format!("Failed to create temp directory: {}", e))?;

    let exe_path_normalized = exe_path.replace('\\', "/");
    // Catalogue data is remote: never let it climb out of the temp directory.
    let parts: Vec<&str> = exe_path_normalized
        .split('/')
        .filter(|p| !p.is_empty() && *p != "." && *p != ".." && !p.contains(':'))
        .collect();

    let mut full_dir = temp_dir.path().to_path_buf();
    for part in &parts[..parts.len().saturating_sub(1)] {
        full_dir = full_dir.join(part);
    }
    fs::create_dir_all(&full_dir).map_err(|e| format!("Failed to create directories: {}", e))?;

    let exe_filename = parts.last().ok_or("Invalid executable path")?;
    #[cfg(not(target_os = "windows"))]
    let exe_filename_str: String = exe_filename.trim_end_matches(".exe").to_string();
    #[cfg(not(target_os = "windows"))]
    let exe_filename = &exe_filename_str;
    let final_exe_path = full_dir.join(exe_filename);
    fs::write(&final_exe_path, SLAVE_EXE).map_err(|e| format!("Failed to write executable: {}", e))?;

    Ok((temp_dir, final_exe_path))
}

async fn download_game_icon(game_id: &str, icon_hash: &str, temp_dir: &Path) -> Option<PathBuf> {
    let url = format!(
        "https://cdn.discordapp.com/app-icons/{}/{}.png?size=64&keep_aspect_ratio=false",
        game_id, icon_hash
    );
    let bytes = reqwest::Client::new()
        .get(&url).header("User-Agent", "Disactivity/0.1.0")
        .timeout(std::time::Duration::from_secs(4)) // the icon is cosmetic; don't hold up the start
        .send().await.ok()?.bytes().await.ok()?;
    let ico = png_to_ico(&bytes);
    let path = temp_dir.join("icon.ico");
    fs::write(&path, ico).ok()?;
    Some(path)
}

/// Wraps a PNG in a proper ICO container, reading actual dimensions from the PNG IHDR chunk.
fn png_to_ico(png: &[u8]) -> Vec<u8> {
    // PNG header: 8-byte sig + 4-byte chunk-len + 4-byte "IHDR" + 4-byte width + 4-byte height
    let (ico_w, ico_h) = if png.len() >= 24 {
        let w = u32::from_be_bytes([png[16], png[17], png[18], png[19]]);
        let h = u32::from_be_bytes([png[20], png[21], png[22], png[23]]);
        // ICO byte field: 0 means 256, values >255 are clamped
        let to_ico_dim = |d: u32| if d == 0 || d >= 256 { 0u8 } else { d as u8 };
        (to_ico_dim(w), to_ico_dim(h))
    } else {
        (0u8, 0u8) // 0 = 256 in ICO format
    };

    let mut buf = Vec::with_capacity(22 + png.len());
    buf.extend_from_slice(&[0u8, 0]);        // ICONDIR: reserved
    buf.extend_from_slice(&[1u8, 0]);        // type = ICO
    buf.extend_from_slice(&[1u8, 0]);        // image count = 1
    buf.push(ico_w);                         // ICONDIRENTRY: width
    buf.push(ico_h);                         // height
    buf.push(0);                             // color count
    buf.push(0);                             // reserved
    buf.extend_from_slice(&[1u8, 0]);        // planes
    buf.extend_from_slice(&[32u8, 0]);       // bit count
    buf.extend_from_slice(&(png.len() as u32).to_le_bytes()); // data size
    buf.extend_from_slice(&22u32.to_le_bytes());              // data offset
    buf.extend_from_slice(png);
    buf
}

// ─── Custom Rich Presence ─────────────────────────────────────────────────────

#[tauri::command]
async fn set_custom_presence(
    client_id: String,
    details: Option<String>,
    state_text: Option<String>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    if client_id.trim().is_empty() {
        return Err("Client ID cannot be empty".into());
    }
    set_presence(&app, Some(discord::Presence {
        client_id: client_id.trim().into(), details, state: state_text, ..Default::default()
    }));
    Ok(())
}

#[tauri::command]
fn clear_custom_presence(app: tauri::AppHandle) {
    set_presence(&app, None);
}

/// Replace the custom presence and tell every open page, whoever changed it.
fn set_presence(app: &tauri::AppHandle, presence: Option<discord::Presence>) {
    let state = app.state::<AppState>();
    let active = presence.is_some();
    // Assigning drops the old sender, which ends the old session
    *lock_or_recover(&state.custom_presence_shutdown) = presence.map(discord::spawn);
    emit_remote_event(state.inner(), "presence", &serde_json::json!(active));
    let _ = app.emit("presence-changed", active);
}

#[tauri::command]
fn get_custom_presence_active(state: tauri::State<'_, AppState>) -> bool {
    lock_or_recover(&state.custom_presence_shutdown).is_some()
}

// ─── AFK / Idle detection ─────────────────────────────────────────────────────

/// Returns seconds since the last keyboard/mouse input.
#[cfg(windows)]
fn get_idle_seconds() -> u64 {
    use windows_sys::Win32::System::SystemInformation::GetTickCount;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    unsafe {
        let mut info = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        if GetLastInputInfo(&mut info) != 0 {
            let tick = GetTickCount();
            (tick.wrapping_sub(info.dwTime) / 1000) as u64
        } else {
            0
        }
    }
}

#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventSourceSecondsSinceLastEventType(state_id: i32, event_type: u32) -> f64;
}

#[cfg(target_os = "macos")]
fn get_idle_seconds() -> u64 {
    unsafe { CGEventSourceSecondsSinceLastEventType(1, u32::MAX) as u64 }
}

#[cfg(target_os = "linux")]
fn get_idle_seconds() -> u64 {
    std::process::Command::new("xprintidle")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .map(|ms| ms / 1000)
        .unwrap_or(0)
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn get_idle_seconds() -> u64 { 0 }

fn run_idle_watcher(
    threshold_secs: u64,
    app: tauri::AppHandle,
    rx: std::sync::mpsc::Receiver<()>,
) {
    loop {
        match rx.recv_timeout(std::time::Duration::from_secs(60)) {
            Ok(()) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
        }
        if get_idle_seconds() >= threshold_secs {
            // Only stop games: the watchers and remote server must survive an AFK stop.
            if let Some(s) = app.try_state::<AppState>() {
                if stop_all_running(s.inner()) > 0 {
                    notify_sessions(&app);
                    let _ = app.emit("idle-games-stopped", ());
                }
            }
        }
    }
}

fn set_idle_stop_impl(
    state: &AppState,
    app: tauri::AppHandle,
    enabled: bool,
    minutes: u32,
) {
    drop(lock_or_recover(&state.idle_watcher_shutdown).take());
    if enabled && minutes > 0 {
        let threshold_secs = minutes as u64 * 60;
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        thread::spawn(move || run_idle_watcher(threshold_secs, app, rx));
        *lock_or_recover(&state.idle_watcher_shutdown) = Some(tx);
    }
}

#[tauri::command]
fn set_idle_stop(
    enabled: bool,
    minutes: u32,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    set_idle_stop_impl(state.inner(), app, enabled, minutes);
    Ok(())
}

// ─── start_game ───────────────────────────────────────────────────────────────

struct LaunchRequest {
    game_id: String,
    name: String,
    executables: Vec<Executable>,
    selected_executable: Option<String>,
    icon_hash: Option<String>,
    /// Run through the Steam library instead of an executable name.
    steam_app_id: Option<u32>,
}

#[derive(Debug, Serialize)]
struct StartGameResponse {
    path: String,
    needs_discord_restart: bool,
    discord_running: bool,
}

/// Put the helper in a job that Windows closes with us, so a crash or a forced quit
/// cannot leave a fake game running forever.
#[cfg(windows)]
fn tie_to_app(child: &Child) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    static JOB: std::sync::OnceLock<isize> = std::sync::OnceLock::new();
    // SAFETY: plain Win32 calls with a zeroed, correctly sized struct. The job handle
    // is deliberately kept open for the life of the process.
    unsafe {
        let job = *JOB.get_or_init(|| {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&raw const info).cast(),
                std::mem::size_of_val(&info) as u32,
            );
            job as isize
        });
        AssignProcessToJobObject(job as _, child.as_raw_handle() as _);
    }
}

#[cfg(not(windows))]
fn tie_to_app(_: &Child) {}

async fn spawn_helper(req: &LaunchRequest) -> Result<(PathBuf, Child, RunFiles, bool), String> {
    let (files, exe, icon_dir, needs_restart) = if let Some(app_id) = req.steam_app_id {
        let journal = steam::default_journal_path().ok_or("Could not determine config directory")?;
        let run = steam::prepare(&steam::find_steam_root()?, &journal, app_id, &req.name, SLAVE_EXE)?;
        let exe = run.exe_path.clone();
        let dir = exe.parent().map(Path::to_path_buf).unwrap_or_default();
        let restart = run.newly_registered;
        (RunFiles::Steam(run), exe, dir, restart)
    } else {
        let exe_path = req.selected_executable.clone()
            .or_else(|| select_best_executable(&req.executables))
            .ok_or("No suitable win32 executable found for this game")?;
        let (dir, exe) = setup_game_executable(&req.game_id, &exe_path)?;
        let path = dir.path().to_path_buf();
        (RunFiles::Temp(dir), exe, path, false)
    };

    let icon_path = match req.icon_hash.as_deref() {
        Some(hash) => download_game_icon(&req.game_id, hash, &icon_dir).await,
        None => None,
    };

    let process = Command::new(&exe)
        .arg(icon_path.map(|p| p.to_string_lossy().into_owned()).unwrap_or_default())
        .arg(&req.name)
        .spawn()
        .map_err(|e| {
            #[cfg(windows)]
            if e.raw_os_error() == Some(4551) {
                return "Windows blocked the game helper process (Smart App Control / Application Control Policy).\n\nTo fix: open Windows Security → App & browser control → Smart App Control settings → set to Off, then restart your PC.".to_string();
            }
            format!("Failed to start process: {}", e)
        })?;
    tie_to_app(&process);
    Ok((exe, process, files, needs_restart))
}

/// Single entry point for starting a game, shared by the desktop UI and the remote.
async fn launch_game(app: &tauri::AppHandle, req: LaunchRequest) -> Result<StartGameResponse, String> {
    let state = app.state::<AppState>();
    prune_exited(state.inner());
    // Atomically reserve the slot — prevents the TOCTOU race between check and insert
    {
        let running = lock_or_recover(&state.running_games);
        let mut starting = lock_or_recover(&state.starting_games);
        if running.contains_key(&req.game_id) || !starting.insert(req.game_id.clone()) {
            return Err("Game is already running or starting".into());
        }
    }
    let result = spawn_helper(&req).await;
    let response = result.map(|(exe, process, files, needs_discord_restart)| {
        let pid = process.id();
        let large_image = req.icon_hash.as_ref()
            .map(|h| format!("https://cdn.discordapp.com/app-icons/{}/{}.png", req.game_id, h));
        // Custom games have no Discord application; only their process is detected.
        let is_discord_app = req.game_id.bytes().all(|b| b.is_ascii_digit());
        let ipc_shutdown = is_discord_app.then(|| discord::spawn(discord::Presence {
            client_id: req.game_id.clone(),
            details: Some(req.name.clone()),
            state: Some("via Disactivity".into()),
            activity_type: 0,
            large_image,
            pid: Some(pid),
        }));
        lock_or_recover(&state.running_games).insert(req.game_id.clone(), RunningGame {
            process,
            files,
            ipc_shutdown,
            name: req.name,
            icon_hash: req.icon_hash,
            started_at: Utc::now().timestamp_millis(),
        });
        StartGameResponse {
            path: exe.to_string_lossy().into_owned(),
            needs_discord_restart,
            discord_running: discord::is_running(),
        }
    });
    lock_or_recover(&state.starting_games).remove(&req.game_id);
    if response.is_ok() { notify_sessions(app); }
    response
}

/// Kill the helper, clean its files up and return the history record.
fn end_session(game_id: String, mut game: RunningGame) -> history::SessionRecord {
    drop(game.ipc_shutdown.take()); // signals IPC thread to close pipe
    let _ = game.process.kill(); // harmless if it already exited
    let _ = game.process.wait();
    history::SessionRecord {
        game_id,
        name: game.name,
        icon_hash: game.icon_hash,
        started_at: game.started_at,
        ended_at: Utc::now().timestamp_millis(),
        // game.files is dropped here, deleting the helper's folder
    }
}

fn stop_all_running(state: &AppState) -> usize {
    let games: Vec<_> = lock_or_recover(&state.running_games).drain().collect();
    let records: Vec<_> = games.into_iter().map(|(id, g)| end_session(id, g)).collect();
    let count = records.len();
    history::record(records);
    count
}

/// Drop games whose helper died on its own (e.g. killed from Task Manager).
fn prune_exited(state: &AppState) {
    let dead: Vec<_> = {
        let mut running = lock_or_recover(&state.running_games);
        let ids: Vec<String> = running.iter_mut()
            .filter_map(|(id, g)| matches!(g.process.try_wait(), Ok(Some(_))).then(|| id.clone()))
            .collect();
        ids.into_iter().filter_map(|id| running.remove_entry(&id)).collect()
    };
    if !dead.is_empty() {
        history::record(dead.into_iter().map(|(id, g)| end_session(id, g)).collect());
    }
}

fn running_sessions(state: &AppState) -> Vec<RunningSession> {
    prune_exited(state);
    let mut sessions: Vec<_> = lock_or_recover(&state.running_games).iter()
        .map(|(id, g)| RunningSession {
            game_id: id.clone(),
            name: g.name.clone(),
            icon_hash: g.icon_hash.clone(),
            started_at: g.started_at,
        })
        .collect();
    sessions.sort_by_key(|s| s.started_at);
    sessions
}

/// Tell every window and connected remote that the set of running games changed.
fn notify_sessions(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        let sessions = running_sessions(state.inner());
        emit_remote_event(state.inner(), "sessions", &serde_json::json!(sessions));
        let _ = app.emit("sessions-changed", sessions);
    }
}

fn stop_game_impl(app: &tauri::AppHandle, game_id: String) {
    let state = app.state::<AppState>();
    let removed = lock_or_recover(&state.running_games).remove(&game_id);
    if let Some(game) = removed {
        history::record(vec![end_session(game_id, game)]);
        notify_sessions(app);
    }
}

#[tauri::command]
async fn start_game(
    game_id: String,
    game_name: Option<String>,
    executables: Vec<Executable>,
    selected_executable: Option<String>,
    icon_hash: Option<String>,
    steam_app_id: Option<u32>,
    app: tauri::AppHandle,
) -> Result<StartGameResponse, String> {
    launch_game(&app, LaunchRequest {
        name: game_name.unwrap_or_else(|| "Game".into()),
        game_id, executables, selected_executable, icon_hash, steam_app_id,
    }).await
}

#[tauri::command]
async fn stop_game(game_id: String, app: tauri::AppHandle) -> Result<(), String> {
    stop_game_impl(&app, game_id);
    Ok(())
}

#[tauri::command]
fn get_running_sessions(state: tauri::State<'_, AppState>) -> Vec<RunningSession> {
    running_sessions(state.inner())
}

fn set_minimize_to_tray_impl(state: &AppState, enabled: bool) {
    *lock_or_recover(&state.minimize_to_tray) = enabled;
}

#[tauri::command]
fn set_minimize_to_tray(enabled: bool, state: tauri::State<'_, AppState>) -> Result<(), String> {
    set_minimize_to_tray_impl(state.inner(), enabled);
    Ok(())
}

// ─── Presence Profiles ────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct PresenceProfile {
    pub id: String,
    pub name: String,
    pub client_id: String,
    pub details: Option<String>,
    pub state_text: Option<String>,
}

impl From<PresenceProfile> for discord::Presence {
    fn from(p: PresenceProfile) -> Self {
        Self { client_id: p.client_id, details: p.details, state: p.state_text, ..Default::default() }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ScheduleEntry {
    pub id: String,
    pub profile_id: String,
    pub label: String,
    pub start_hour: u8,
    pub start_minute: u8,
    pub end_hour: u8,
    pub end_minute: u8,
    pub days: Vec<u8>,   // 0=Sun..6=Sat, empty = all days
    pub enabled: bool,
}

fn get_profiles_path() -> Option<PathBuf> {
    dirs::config_dir().map(|p| p.join("disactivity").join(PROFILES_FILE_NAME))
}

fn read_profiles() -> Vec<PresenceProfile> {
    let Some(path) = get_profiles_path() else { return vec![] };
    let Ok(content) = fs::read_to_string(&path) else { return vec![] };
    serde_json::from_str(&content).unwrap_or_default()
}

fn write_profiles(profiles: &[PresenceProfile]) -> Result<(), String> {
    let path = get_profiles_path().ok_or("no config dir")?;
    if let Some(p) = path.parent() { fs::create_dir_all(p).map_err(|e| e.to_string())?; }
    fs::write(&path, serde_json::to_string(profiles).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

fn get_schedules_path() -> Option<PathBuf> {
    dirs::config_dir().map(|p| p.join("disactivity").join(SCHEDULES_FILE_NAME))
}

fn read_schedules() -> Vec<ScheduleEntry> {
    let Some(path) = get_schedules_path() else { return vec![] };
    let Ok(content) = fs::read_to_string(&path) else { return vec![] };
    serde_json::from_str(&content).unwrap_or_default()
}

fn write_schedules(schedules: &[ScheduleEntry]) -> Result<(), String> {
    let path = get_schedules_path().ok_or("no config dir")?;
    if let Some(p) = path.parent() { fs::create_dir_all(p).map_err(|e| e.to_string())?; }
    fs::write(&path, serde_json::to_string(schedules).map_err(|e| e.to_string())?).map_err(|e| e.to_string())
}

/// `dow`: 0 = Sunday. A schedule that crosses midnight belongs to the day it starts on.
fn schedule_covers(s: &ScheduleEntry, dow: u8, minute_of_day: u16) -> bool {
    let start = s.start_hour as u16 * 60 + s.start_minute as u16;
    let end = s.end_hour as u16 * 60 + s.end_minute as u16;
    let on = |day: u8| s.days.is_empty() || s.days.contains(&day);
    // Equal times mean the whole day
    s.enabled && if start < end {
        on(dow) && (start..end).contains(&minute_of_day)
    } else {
        (on(dow) && minute_of_day >= start) || (on((dow + 6) % 7) && minute_of_day < end)
    }
}

fn find_active_profile() -> Option<PresenceProfile> {
    use chrono::{Datelike, Timelike, Local};
    let now = Local::now();
    let minute = (now.hour() * 60 + now.minute()) as u16;
    let dow = now.weekday().num_days_from_sunday() as u8;
    let active = read_schedules().into_iter().find(|s| schedule_covers(s, dow, minute))?;
    read_profiles().into_iter().find(|p| p.id == active.profile_id)
}

fn run_schedule_watcher(app: tauri::AppHandle, rx: std::sync::mpsc::Receiver<()>) {
    let mut current: Option<PresenceProfile> = None;
    let mut ipc_shutdown: Option<std::sync::mpsc::Sender<()>> = None;
    loop {
        // Comparing the whole profile also picks up edits to the active one
        let active = find_active_profile();
        if active != current {
            drop(ipc_shutdown.take());
            ipc_shutdown = active.clone().map(|p| discord::spawn(p.into()));
            let _ = app.emit("schedule-profile-changed", active.as_ref().map(|p| p.id.clone()));
            current = active;
        }
        if watcher_stopped(&rx, 30) { break; }
    }
}

/// Sleep between two checks of a background watcher; `true` = shut down.
fn watcher_stopped(rx: &std::sync::mpsc::Receiver<()>, secs: u64) -> bool {
    !matches!(
        rx.recv_timeout(std::time::Duration::from_secs(secs)),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout)
    )
}

#[tauri::command]
fn get_profiles() -> Vec<PresenceProfile> { read_profiles() }

#[tauri::command]
fn add_profile(name: String, client_id: String, details: Option<String>, state_text: Option<String>) -> Result<PresenceProfile, String> {
    let mut profiles = read_profiles();
    let profile = PresenceProfile {
        id: format!("prof_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis()),
        name, client_id, details, state_text,
    };
    profiles.push(profile.clone());
    write_profiles(&profiles)?;
    Ok(profile)
}

#[tauri::command]
fn update_profile(id: String, name: String, client_id: String, details: Option<String>, state_text: Option<String>) -> Result<(), String> {
    let mut profiles = read_profiles();
    if let Some(p) = profiles.iter_mut().find(|p| p.id == id) {
        p.name = name; p.client_id = client_id; p.details = details; p.state_text = state_text;
    }
    write_profiles(&profiles)
}

#[tauri::command]
fn remove_profile(id: String) -> Result<(), String> {
    let mut profiles = read_profiles();
    profiles.retain(|p| p.id != id);
    write_profiles(&profiles)?;
    // Schedules without a profile can never do anything
    let mut schedules = read_schedules();
    schedules.retain(|s| s.profile_id != id);
    write_schedules(&schedules)
}

#[tauri::command]
fn get_schedules() -> Vec<ScheduleEntry> { read_schedules() }

#[tauri::command]
fn add_schedule(profile_id: String, label: String, start_hour: u8, start_minute: u8, end_hour: u8, end_minute: u8, days: Vec<u8>) -> Result<ScheduleEntry, String> {
    let mut schedules = read_schedules();
    let entry = ScheduleEntry {
        id: format!("sched_{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis()),
        profile_id, label, start_hour, start_minute, end_hour, end_minute, days, enabled: true,
    };
    schedules.push(entry.clone());
    write_schedules(&schedules)?;
    Ok(entry)
}

#[tauri::command]
fn update_schedule(id: String, profile_id: String, enabled: bool, label: String, start_hour: u8, start_minute: u8, end_hour: u8, end_minute: u8, days: Vec<u8>) -> Result<(), String> {
    let mut schedules = read_schedules();
    if let Some(s) = schedules.iter_mut().find(|s| s.id == id) {
        s.profile_id = profile_id;
        s.enabled = enabled; s.label = label;
        s.start_hour = start_hour; s.start_minute = start_minute;
        s.end_hour = end_hour; s.end_minute = end_minute;
        s.days = days;
    }
    write_schedules(&schedules)
}

#[tauri::command]
fn remove_schedule(id: String) -> Result<(), String> {
    let mut schedules = read_schedules();
    schedules.retain(|s| s.id != id);
    write_schedules(&schedules)
}

fn set_schedule_watcher_impl(
    state: &AppState,
    app: tauri::AppHandle,
    enabled: bool,
) {
    drop(lock_or_recover(&state.schedule_watcher_shutdown).take());
    if enabled {
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        thread::spawn(move || run_schedule_watcher(app, rx));
        *lock_or_recover(&state.schedule_watcher_shutdown) = Some(tx);
    }
}

#[tauri::command]
fn set_schedule_watcher(enabled: bool, state: tauri::State<'_, AppState>, app: tauri::AppHandle) -> Result<(), String> {
    set_schedule_watcher_impl(state.inner(), app, enabled);
    Ok(())
}

// ─── Music Status Passthrough ─────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct NowPlaying {
    pub artist: String,
    pub title: String,
    pub source: String,
}

#[cfg(windows)]
fn get_window_entries() -> Vec<(String, String)> {
    use windows_sys::Win32::Foundation::{BOOL, HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::EnumWindows;

    let mut results: Vec<(String, String)> = Vec::new();
    let ptr = &mut results as *mut Vec<(String, String)> as isize;

    unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
        use windows_sys::Win32::Foundation::{TRUE, CloseHandle};
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetWindowTextW, IsWindowVisible, GetWindowThreadProcessId,
        };
        use windows_sys::Win32::System::Threading::{
            OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
        };

        if unsafe { IsWindowVisible(hwnd) } == 0 {
            return TRUE;
        }

        let mut title_buf = [0u16; 512];
        let title_len = unsafe { GetWindowTextW(hwnd, title_buf.as_mut_ptr(), title_buf.len() as i32) };
        if title_len == 0 {
            return TRUE;
        }
        let title = String::from_utf16_lossy(&title_buf[..title_len as usize]);

        let mut pid: u32 = 0;
        unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        if pid == 0 { return TRUE; }

        let hproc = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if hproc.is_null() { return TRUE; }

        let mut name_buf = [0u16; 260];
        let mut name_size = name_buf.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(hproc, 0, name_buf.as_mut_ptr(), &mut name_size) };
        unsafe { CloseHandle(hproc) };

        if ok != 0 && name_size > 0 {
            let full_path = String::from_utf16_lossy(&name_buf[..name_size as usize]);
            let process_name = full_path.split('\\').last().unwrap_or("").to_lowercase();
            let results = unsafe { &mut *(lparam as *mut Vec<(String, String)>) };
            results.push((process_name, title));
        }

        TRUE
    }

    unsafe { EnumWindows(Some(callback), ptr) };
    results
}

#[cfg(windows)]
fn get_now_playing() -> Option<NowPlaying> {
    let entries = get_window_entries();
    for (proc_name, title) in &entries {
        // Spotify: "Artist - Title" when playing, "Spotify Free/Premium" when idle
        if proc_name == "spotify.exe" {
            if title.starts_with("Spotify") || title.is_empty() { continue; }
            if let Some((artist, track)) = title.split_once(" - ") {
                return Some(NowPlaying {
                    artist: artist.trim().to_string(),
                    title: track.trim().to_string(),
                    source: "Spotify".to_string(),
                });
            }
        }
        // Tidal: title format "Artist - Title | TIDAL" or just "Artist - Title"
        if proc_name == "tidal.exe" || proc_name == "tidal" {
            let clean = title.split(" | TIDAL").next().unwrap_or(title);
            if let Some((artist, track)) = clean.split_once(" - ") {
                return Some(NowPlaying {
                    artist: artist.trim().to_string(),
                    title: track.trim().to_string(),
                    source: "TIDAL".to_string(),
                });
            }
        }
        // YouTube Music (Chrome tab): "Title - YouTube Music - Google Chrome"
        if (proc_name == "chrome.exe" || proc_name == "msedge.exe") && title.contains("YouTube Music") {
            let parts: Vec<&str> = title.splitn(3, " - ").collect();
            if parts.len() >= 2 {
                return Some(NowPlaying {
                    artist: String::new(),
                    title: parts[0].trim().to_string(),
                    source: "YouTube Music".to_string(),
                });
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn get_now_playing() -> Option<NowPlaying> {
    let script = "tell application \"System Events\"\nif exists process \"Spotify\" then\ntell application \"Spotify\"\nif player state is playing then\nreturn (artist of current track) & \" ||| \" & (name of current track)\nend if\nend tell\nend if\nend tell\nreturn \"\"";
    let out = std::process::Command::new("osascript").arg("-e").arg(script).output().ok()?;
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() { return None; }
    let (artist, title) = s.split_once(" ||| ")?;
    Some(NowPlaying { artist: artist.trim().to_string(), title: title.trim().to_string(), source: "Spotify".to_string() })
}

#[cfg(target_os = "linux")]
fn get_now_playing() -> Option<NowPlaying> {
    let out = std::process::Command::new("playerctl")
        .args(["metadata", "--format", "{{artist}} ||| {{title}} ||| {{playerName}}"])
        .output().ok()?;
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let parts: Vec<&str> = s.splitn(3, " ||| ").collect();
    if parts.len() == 3 && !parts[1].is_empty() {
        return Some(NowPlaying { artist: parts[0].trim().to_string(), title: parts[1].trim().to_string(), source: parts[2].trim().to_string() });
    }
    None
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn get_now_playing() -> Option<NowPlaying> { None }

fn run_media_watcher(client_id: String, app: tauri::AppHandle, rx: std::sync::mpsc::Receiver<()>) {
    let mut last_playing: Option<NowPlaying> = None;
    let mut ipc_shutdown: Option<std::sync::mpsc::Sender<()>> = None;

    loop {
        let current = get_now_playing();
        let changed = match (&last_playing, &current) {
            (None, None) => false,
            (Some(a), Some(b)) => a.title != b.title || a.artist != b.artist,
            _ => true,
        };

        if changed {
            drop(ipc_shutdown.take());
            last_playing = current.clone();
            if let Some(np) = current {
                let details = if np.artist.is_empty() {
                    np.title.clone()
                } else {
                    format!("{} - {}", np.artist, np.title)
                };
                let state_text = Some(format!("via {}", np.source));
                ipc_shutdown = Some(discord::spawn(discord::Presence {
                    client_id: client_id.clone(), details: Some(details), state: state_text,
                    activity_type: 2, ..Default::default()
                }));
            }
            let _ = app.emit("media-now-playing", last_playing.clone());
        }
        if watcher_stopped(&rx, 15) { break; }
    }
    drop(ipc_shutdown);
}

fn set_media_watcher_impl(
    state: &AppState,
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<(), String> {
    drop(lock_or_recover(&state.media_watcher_shutdown).take());
    if enabled {
        let keys = read_api_keys();
        let client_id = keys
            .media_client_id
            .filter(|k| !k.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_CLIENT_ID.into());
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        thread::spawn(move || run_media_watcher(client_id.trim().to_string(), app, rx));
        *lock_or_recover(&state.media_watcher_shutdown) = Some(tx);
    }
    Ok(())
}

#[tauri::command]
fn set_media_watcher(enabled: bool, state: tauri::State<'_, AppState>, app: tauri::AppHandle) -> Result<(), String> {
    set_media_watcher_impl(state.inner(), app, enabled)
}

#[tauri::command]
fn get_now_playing_status() -> Option<NowPlaying> { get_now_playing() }

// ─── IDE Activity Integration ─────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct IdeActivity {
    pub editor: String,
    pub project: Option<String>,
    pub file: Option<String>,
}

/// `● main.rs - project - Visual Studio Code` (newer and mac builds use em dashes).
#[cfg_attr(not(windows), allow(dead_code))]
fn parse_vscode_title(title: &str) -> Option<IdeActivity> {
    let normalized = title.replace(" \u{2014} ", " - ");
    let at = normalized.rfind("Visual Studio Code")?;
    let editor = if normalized[at..].contains("Insiders") { "VS Code Insiders" } else { "Visual Studio Code" };
    let head = normalized[..at].strip_suffix(" - ")?;
    let (file, project) = match head.rsplit_once(" - ") {
        Some((file, project)) => (Some(file), project),
        None => (None, head),
    };
    let clean = |s: &str| s.trim_start_matches('\u{25CF}').trim().to_string();
    Some(IdeActivity { editor: editor.into(), project: Some(clean(project)), file: file.map(clean) })
}

/// `project – main.rs` (current) or `main.rs [project] — IntelliJ IDEA` (older).
#[cfg_attr(not(windows), allow(dead_code))]
fn parse_jetbrains_title(title: &str) -> (&str, Option<String>, Option<String>) {
    let base = title.split(" \u{2014} ").next().unwrap_or(title).trim();
    let own = |s: &str| Some(s.trim().to_string()).filter(|s| !s.is_empty());
    if let Some((project, file)) = base.split_once(" \u{2013} ") {
        return (base, own(file), own(project));
    }
    if let (Some(open), Some(close)) = (base.rfind('['), base.rfind(']')) {
        if open < close { return (base, own(&base[..open]), own(&base[open + 1..close])); }
    }
    (base, None, own(base))
}

#[cfg(windows)]
fn get_ide_activity() -> Option<IdeActivity> {
    let entries = get_window_entries();
    for (proc_name, title) in &entries {
        if proc_name == "code.exe" || proc_name == "code - insiders.exe" {
            if let Some(activity) = parse_vscode_title(title) { return Some(activity); }
            continue;
        }
        // JetBrains IDEs
        let ide_name = if proc_name.starts_with("idea") { Some("IntelliJ IDEA") }
            else if proc_name.starts_with("pycharm") { Some("PyCharm") }
            else if proc_name.starts_with("webstorm") { Some("WebStorm") }
            else if proc_name.starts_with("clion") { Some("CLion") }
            else if proc_name.starts_with("rider") { Some("Rider") }
            else { None };
        if let Some(name) = ide_name {
            let (base, file, project) = parse_jetbrains_title(title);
            if !base.is_empty() {
                return Some(IdeActivity { editor: name.to_string(), project, file });
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn get_ide_activity() -> Option<IdeActivity> {
    let script = "tell application \"System Events\"\nset fa to name of first application process whose frontmost is true\nset ft to \"\"\ntry\nset ft to name of front window of (first application process whose frontmost is true)\nend try\nreturn fa & \" ||| \" & ft\nend tell";
    let out = std::process::Command::new("osascript").arg("-e").arg(script).output().ok()?;
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let (app_name, title) = s.split_once(" ||| ")?;
    let editor = if app_name.contains("Code") { "Visual Studio Code" }
        else if app_name.contains("IntelliJ") { "IntelliJ IDEA" }
        else if app_name.contains("PyCharm") { "PyCharm" }
        else if app_name.contains("WebStorm") { "WebStorm" }
        else if app_name.contains("CLion") { "CLion" }
        else { return None; };
    let parts: Vec<&str> = title.split(" \u{2014} ").collect();
    let file = parts.first().map(|s| s.trim().to_string());
    let project = if parts.len() >= 2 { parts.get(parts.len()-2).map(|s| s.trim().replace(editor, "").trim().to_string()).filter(|s| !s.is_empty()) } else { None };
    Some(IdeActivity { editor: editor.to_string(), project, file })
}

#[cfg(target_os = "linux")]
fn get_ide_activity() -> Option<IdeActivity> {
    let out = std::process::Command::new("xdotool")
        .args(["getactivewindow", "getwindowname"])
        .output().ok()?;
    let title = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if title.is_empty() { return None; }
    let editor = if title.contains("Visual Studio Code") { "Visual Studio Code" }
        else if title.contains("IntelliJ IDEA") { "IntelliJ IDEA" }
        else if title.contains("PyCharm") { "PyCharm" }
        else if title.contains("WebStorm") { "WebStorm" }
        else { return None; };
    let parts: Vec<&str> = title.split(" \u{2014} ").collect();
    let file = parts.first().map(|s| s.trim().to_string());
    let project = if parts.len() >= 2 { parts.get(parts.len()-2).map(|s| s.trim().to_string()) } else { None };
    Some(IdeActivity { editor: editor.to_string(), project, file })
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn get_ide_activity() -> Option<IdeActivity> { None }

// ─── Remote control types ─────────────────────────────────────────────────────

#[derive(Debug, Serialize, Clone)]
pub struct RemoteStatus {
    pub running_game_ids: Vec<String>,
    pub sessions: Vec<RunningSession>,
    pub custom_presence_active: bool,
    pub schedule_active: bool,
    pub now_playing: Option<NowPlaying>,
    pub ide_activity: Option<IdeActivity>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct RemoteServerInfo {
    pub port: u16,
    pub addresses: Vec<String>,
    pub pin_required: bool,
    /// For building the link to share; never leaves this PC over the network.
    pub pin: Option<String>,
    pub running: bool,
}

fn run_ide_watcher(client_id: String, app: tauri::AppHandle, rx: std::sync::mpsc::Receiver<()>) {
    let mut last_activity: Option<IdeActivity> = None;
    let mut ipc_shutdown: Option<std::sync::mpsc::Sender<()>> = None;

    loop {
        let current = get_ide_activity();
        let changed = match (&last_activity, &current) {
            (None, None) => false,
            (Some(a), Some(b)) => a.project != b.project || a.file != b.file || a.editor != b.editor,
            _ => true,
        };

        if changed {
            drop(ipc_shutdown.take());
            last_activity = current.clone();
            if let Some(ide) = current {
                let details = ide.file.clone().unwrap_or_else(|| ide.editor.clone());
                let state_text = ide.project.clone().map(|p| format!("in {}", p)).or_else(|| Some(ide.editor.clone()));
                ipc_shutdown = Some(discord::spawn(discord::Presence {
                    client_id: client_id.clone(), details: Some(details), state: state_text, ..Default::default()
                }));
            }
            let _ = app.emit("ide-activity", last_activity.clone());
        }
        if watcher_stopped(&rx, 10) { break; }
    }
    drop(ipc_shutdown);
}

fn set_ide_watcher_impl(
    state: &AppState,
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<(), String> {
    drop(lock_or_recover(&state.ide_watcher_shutdown).take());
    if enabled {
        let keys = read_api_keys();
        let client_id = keys
            .ide_client_id
            .filter(|k| !k.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_CLIENT_ID.into());
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        thread::spawn(move || run_ide_watcher(client_id.trim().to_string(), app, rx));
        *lock_or_recover(&state.ide_watcher_shutdown) = Some(tx);
    }
    Ok(())
}

#[tauri::command]
fn set_ide_watcher(enabled: bool, state: tauri::State<'_, AppState>, app: tauri::AppHandle) -> Result<(), String> {
    set_ide_watcher_impl(state.inner(), app, enabled)
}

/// Applies tray, idle, schedule, media, and IDE startup settings in one IPC round trip.
#[derive(serde::Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
struct StartupUiSettings {
    minimize_to_tray: bool,
    idle_stop_enabled: bool,
    idle_stop_minutes: u32,
    schedule_enabled: bool,
    media_enabled: bool,
    ide_enabled: bool,
}

// The UI sends `{ settings: {...} }`; the argument name is part of the IPC contract.
#[tauri::command]
fn apply_startup_ui_settings(
    settings: StartupUiSettings,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<(), String> {
    // Restarting a watcher drops its presence, so leave the unchanged ones alone
    let before = lock_or_recover(&state.applied_settings).replace(settings.clone());
    let before = before.as_ref();
    set_minimize_to_tray_impl(state.inner(), settings.minimize_to_tray);
    if before.map(|b| (b.idle_stop_enabled, b.idle_stop_minutes)) != Some((settings.idle_stop_enabled, settings.idle_stop_minutes)) {
        set_idle_stop_impl(state.inner(), app.clone(), settings.idle_stop_enabled, settings.idle_stop_minutes);
    }
    if before.map(|b| b.schedule_enabled) != Some(settings.schedule_enabled) {
        set_schedule_watcher_impl(state.inner(), app.clone(), settings.schedule_enabled);
    }
    if before.map(|b| b.media_enabled) != Some(settings.media_enabled) {
        set_media_watcher_impl(state.inner(), app.clone(), settings.media_enabled)?;
    }
    if before.map(|b| b.ide_enabled) != Some(settings.ide_enabled) {
        set_ide_watcher_impl(state.inner(), app, settings.ide_enabled)?;
    }
    Ok(())
}

#[tauri::command]
fn get_ide_status() -> Option<IdeActivity> { get_ide_activity() }

// ─── Remote control server ────────────────────────────────────────────────────

#[derive(serde::Deserialize, Default)]
struct RemoteQueryPin {
    #[serde(default)]
    pin: Option<String>,
    /// Game search; without it `/api/games` returns the full list.
    #[serde(default)]
    q: Option<String>,
}

const MAX_PIN_FAILURES: u32 = 10;
const PIN_LOCKOUT: std::time::Duration = std::time::Duration::from_secs(60);
static PIN_FAILURES: Mutex<Option<(u32, std::time::Instant)>> = Mutex::new(None);

/// PINs are short, so guessing has to be slow: ten misses block everyone for a minute.
fn remote_request_authenticated(expected: &Option<String>, headers: &axum::http::HeaderMap, q_pin: Option<&str>) -> bool {
    if expected.as_deref().unwrap_or_default().is_empty() { return true; }
    let mut failures = lock_or_recover(&PIN_FAILURES);
    if failures.is_some_and(|(_, last)| last.elapsed() >= PIN_LOCKOUT) { *failures = None; }
    if failures.is_some_and(|(n, _)| n >= MAX_PIN_FAILURES) { return false; }
    if pin_matches(expected, headers, q_pin) { *failures = None; return true; }
    let has_guess = q_pin.is_some_and(|p| !p.is_empty())
        || headers.contains_key("x-pin") || headers.contains_key(axum::http::header::AUTHORIZATION);
    if has_guess {
        *failures = Some((failures.map_or(0, |(n, _)| n) + 1, std::time::Instant::now()));
    }
    false
}

fn pin_matches(
    expected: &Option<String>,
    headers: &axum::http::HeaderMap,
    q_pin: Option<&str>,
) -> bool {
    use axum::http::header::AUTHORIZATION;
    let need = match expected {
        None => return true,
        Some(s) if s.is_empty() => return true,
        Some(s) => s.as_str(),
    };
    if let Some(p) = headers
        .get("x-pin")
        .and_then(|v| v.to_str().ok()) {
        if p == need { return true; }
    }
    if let Some(p) = q_pin {
        if !p.is_empty() && p == need { return true; }
    }
    if let Some(Ok(h)) = headers.get(AUTHORIZATION).map(|a| a.to_str()) {
        for prefix in ["Bearer ", "bearer "] {
            if let Some(t) = h.strip_prefix(prefix) {
                if t.trim() == need { return true; }
            }
        }
    }
    false
}

/// LAN IPv4 addresses, stable order (typical private ranges first). Fallback: UDP self-route, then `127.0.0.1`.
fn get_local_ips(port: u16) -> Vec<String> {
    let mut v: Vec<Ipv4Addr> = Vec::new();
    if let Ok(list) = if_addrs::get_if_addrs() {
        for iface in list {
            if let if_addrs::IfAddr::V4(a) = iface.addr {
                if !a.ip.is_loopback() {
                    v.push(a.ip);
                }
            }
        }
    }
    if v.is_empty() {
        if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") {
            let _ = sock.connect("8.8.8.8:80");
            if let Ok(addr) = sock.local_addr() {
                if let std::net::IpAddr::V4(ip) = addr.ip() {
                    v.push(ip);
                }
            }
        }
    }
    v.sort_unstable_by_key(|a: &Ipv4Addr| ipv4_sort_key(a));
    v.dedup();
    if v.is_empty() {
        return vec![format!("127.0.0.1:{}", port)];
    }
    v.into_iter()
        .map(|a| format!("{}:{}", a, port))
        .collect()
}

fn ipv4_sort_key(a: &Ipv4Addr) -> (u8, u32) {
    let b = a.octets();
    let tier: u8 = if b[0] == 10 {
        0
    } else if b[0] == 192 && b[1] == 168 {
        1
    } else if b[0] == 172 && (16..=31).contains(&b[1]) {
        2
    } else if b[0] == 100 && (64..=127).contains(&b[1]) {
        3
    } else {
        4
    };
    (tier, a.to_bits())
}

/// Best 50 matches with only the fields the phone page needs; favourites when not searching.
fn search_for_remote(games: Vec<Game>, query: &str) -> Vec<serde_json::Value> {
    let query = query.trim().to_lowercase();
    let mut hits: Vec<(u8, Game)> = if query.is_empty() {
        let favorites: HashSet<String> = favorites::get_favorites().into_iter().collect();
        games.into_iter().filter(|g| favorites.contains(&g.id) || g.id.starts_with("custom_")).map(|g| (0, g)).collect()
    } else {
        games.into_iter().filter_map(|g| {
            let name = g.name.to_lowercase();
            let rank = if name == query { 0 }
                else if name.starts_with(&query) { 1 }
                else if name.contains(&query) { 2 }
                else if g.aliases.iter().any(|a| a.to_lowercase().contains(&query)) { 3 }
                else { return None };
            Some((rank, g))
        }).collect()
    };
    hits.sort_by(|(a, x), (b, y)| a.cmp(b).then(x.name.len().cmp(&y.name.len())));
    hits.into_iter().take(50)
        .map(|(_, g)| serde_json::json!({ "id": g.id, "name": g.name, "icon_hash": g.icon_hash }))
        .collect()
}

/// The same status the phone page gets. Off the main thread: it looks at every open window.
#[tauri::command(async)]
fn get_remote_status(state: tauri::State<'_, AppState>) -> RemoteStatus {
    build_remote_status(state.inner())
}

/// Turns away requests that another website makes through a browser on this network:
/// scripts send a foreign `Origin`, and DNS rebinding shows up as a foreign `Host`.
fn is_direct_request(headers: &axum::http::HeaderMap) -> bool {
    let text = |name| headers.get(name).and_then(|v: &axum::http::HeaderValue| v.to_str().ok());
    let Some(host) = text("host") else { return false };
    let name = host.rsplit_once(':').map_or(host, |(name, _)| name);
    let local = name.parse::<std::net::Ipv4Addr>().is_ok() || name == "localhost" || name.ends_with(".local");
    local && text("origin").is_none_or(|o| o.strip_prefix("http://") == Some(host))
}

fn build_remote_status(state: &AppState) -> RemoteStatus {
    let sessions = running_sessions(state);
    RemoteStatus {
        running_game_ids: sessions.iter().map(|s| s.game_id.clone()).collect(),
        sessions,
        custom_presence_active: lock_or_recover(&state.custom_presence_shutdown).is_some(),
        schedule_active: lock_or_recover(&state.schedule_watcher_shutdown).is_some(),
        now_playing: get_now_playing(),
        ide_activity: get_ide_activity(),
    }
}

async fn run_remote_server(
    listener: tokio::net::TcpListener,
    pin: Option<String>,
    app: tauri::AppHandle,
    event_tx: broadcast::Sender<String>,
    shutdown_rx: tokio::sync::oneshot::Receiver<()>,
) {
    use axum::{
        Router,
        extract::Query,
        routing::{delete, get, post},
        extract::ws::{Message, WebSocket, WebSocketUpgrade},
        http::{HeaderMap, StatusCode},
        response::{IntoResponse, Response},
        Json,
    };
    use std::sync::Arc;

    #[derive(Clone)]
    struct Ctx {
        app: tauri::AppHandle,
        pin: Option<String>,
        event_tx: broadcast::Sender<String>,
        /// Turns true when the server stops; open event streams must end then.
        closing: tokio::sync::watch::Receiver<bool>,
    }

    fn unauth() -> Response {
        (StatusCode::UNAUTHORIZED, Json(serde_json::json!({"error": "PIN required"}))).into_response()
    }

    let (closing_tx, closing) = tokio::sync::watch::channel(false);
    let ctx = Arc::new(Ctx { app, pin, event_tx, closing });

    let app_routes = Router::new()
        // Mobile: serve web UI (opens in phone browser) — was 404 on `/` before
        .route(
            "/",
            get(|| async { axum::response::Html(include_str!("remote_landing.html")) }),
        )
        // GET /api/status
        .route("/api/status", get({
            let ctx = ctx.clone();
            move |Query(q): Query<RemoteQueryPin>, headers: HeaderMap| {
                let ctx = ctx.clone();
                async move {
                    if !remote_request_authenticated(&ctx.pin, &headers, q.pin.as_deref()) { return unauth(); }
                    if let Some(s) = ctx.app.try_state::<AppState>() {
                        Json(build_remote_status(s.inner())).into_response()
                    } else {
                        StatusCode::SERVICE_UNAVAILABLE.into_response()
                    }
                }
            }
        }))
        // GET /api/games
        .route("/api/games", get({
            let ctx = ctx.clone();
            move |Query(q): Query<RemoteQueryPin>, headers: HeaderMap| {
                let ctx = ctx.clone();
                async move {
                    if !remote_request_authenticated(&ctx.pin, &headers, q.pin.as_deref()) { return unauth(); }
                    // Steam-only titles need a one-time consent on the PC, so the remote skips them.
                    let mut games = read_cache().map(|c| c.games).unwrap_or_default();
                    games.retain(Game::has_windows_executable);
                    games.extend(read_custom_games().iter().map(custom_game_to_game));
                    if let Some(query) = q.q.as_deref() {
                        return Json(search_for_remote(games, query)).into_response();
                    }
                    Json(games).into_response()
                }
            }
        }))
        // POST /api/games/start  body: {"game_id": "..."}
        .route("/api/games/start", post({
            let ctx = ctx.clone();
            move |Query(q): Query<RemoteQueryPin>, headers: HeaderMap, Json(body): Json<serde_json::Value>| {
                let ctx = ctx.clone();
                async move {
                    if !remote_request_authenticated(&ctx.pin, &headers, q.pin.as_deref()) { return unauth(); }
                    let game_id = match body["game_id"].as_str() {
                        Some(id) => id.to_string(),
                        None => return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "game_id required"}))).into_response(),
                    };
                    let game = read_custom_games().iter().map(custom_game_to_game).find(|g| g.id == game_id)
                        .or_else(|| read_cache()?.games.into_iter().find(|g| g.id == game_id));
                    let Some(game) = game else {
                        return (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "game not found"}))).into_response();
                    };
                    let request = LaunchRequest {
                        game_id: game.id, name: game.name, icon_hash: game.icon_hash,
                        executables: game.executables.unwrap_or_default(),
                        selected_executable: None, steam_app_id: None,
                    };
                    match launch_game(&ctx.app, request).await {
                        Ok(_) => Json(serde_json::json!({"ok": true})).into_response(),
                        Err(e) => (StatusCode::CONFLICT, Json(serde_json::json!({"error": e}))).into_response(),
                    }
                }
            }
        }))
        // POST /api/games/stop  body: {"game_id": "..."}
        .route("/api/games/stop", post({
            let ctx = ctx.clone();
            move |Query(q): Query<RemoteQueryPin>, headers: HeaderMap, Json(body): Json<serde_json::Value>| {
                let ctx = ctx.clone();
                async move {
                    if !remote_request_authenticated(&ctx.pin, &headers, q.pin.as_deref()) { return unauth(); }
                    let game_id = match body["game_id"].as_str() {
                        Some(id) => id.to_string(),
                        None => return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "game_id required"}))).into_response(),
                    };
                    stop_game_impl(&ctx.app, game_id);
                    (StatusCode::OK, Json(serde_json::json!({"ok": true}))).into_response()
                }
            }
        }))
        // GET /api/profiles
        .route("/api/profiles", get({
            let ctx = ctx.clone();
            move |Query(q): Query<RemoteQueryPin>, headers: HeaderMap| {
                let ctx = ctx.clone();
                async move {
                    if !remote_request_authenticated(&ctx.pin, &headers, q.pin.as_deref()) { return unauth(); }
                    Json(read_profiles()).into_response()
                }
            }
        }))
        // POST /api/profiles/activate  body: {"profile_id": "..."}
        .route("/api/profiles/activate", post({
            let ctx = ctx.clone();
            move |Query(q): Query<RemoteQueryPin>, headers: HeaderMap, Json(body): Json<serde_json::Value>| {
                let ctx = ctx.clone();
                async move {
                    if !remote_request_authenticated(&ctx.pin, &headers, q.pin.as_deref()) { return unauth(); }
                    let pid = match body["profile_id"].as_str() {
                        Some(id) => id.to_string(),
                        None => return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "profile_id required"}))).into_response(),
                    };
                    if let Some(profile) = read_profiles().into_iter().find(|p| p.id == pid) {
                        set_presence(&ctx.app, Some(profile.into()));
                        return (StatusCode::OK, Json(serde_json::json!({"ok": true}))).into_response();
                    }
                    (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "profile not found"}))).into_response()
                }
            }
        }))
        // DELETE /api/presence — stop all custom presence
        .route("/api/presence", delete({
            let ctx = ctx.clone();
            move |Query(q): Query<RemoteQueryPin>, headers: HeaderMap| {
                let ctx = ctx.clone();
                async move {
                    if !remote_request_authenticated(&ctx.pin, &headers, q.pin.as_deref()) { return unauth(); }
                    set_presence(&ctx.app, None);
                    (StatusCode::OK, Json(serde_json::json!({"ok": true}))).into_response()
                }
            }
        }))
        // GET /api/events — WebSocket event stream
        .route("/api/events", get({
            let ctx = ctx.clone();
            move |Query(q): Query<RemoteQueryPin>, headers: HeaderMap, ws: WebSocketUpgrade| {
                let ctx = ctx.clone();
                async move {
                    if !remote_request_authenticated(&ctx.pin, &headers, q.pin.as_deref()) { return unauth(); }
                    let mut rx = ctx.event_tx.subscribe();
                    let mut closing = ctx.closing.clone();
                    ws.on_upgrade(move |mut socket: WebSocket| async move {
                        loop {
                            tokio::select! {
                                _ = closing.changed() => break,
                                incoming = socket.recv() => {
                                    // The phone went away; anything else it sends is ignored
                                    if !matches!(incoming, Some(Ok(_))) { break; }
                                }
                                msg = rx.recv() => match msg {
                                    Ok(text) => {
                                        if socket.send(Message::Text(text)).await.is_err() { break; }
                                    }
                                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                                    Err(_) => break,
                                }
                            }
                        }
                    }).into_response()
                }
            }
        }));

    // No CORS headers on purpose: the phone page is served from this origin, and any
    // other website the user visits must not be able to drive the app.
    let router = app_routes.layer(axum::middleware::from_fn(
        |request: axum::extract::Request, next: axum::middleware::Next| async move {
            if is_direct_request(request.headers()) { next.run(request).await } else { StatusCode::FORBIDDEN.into_response() }
        },
    ));

    // mDNS advertisement (best-effort; failures are silently ignored)
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(REMOTE_DEFAULT_PORT);
    let mdns = mdns_sd::ServiceDaemon::new().ok();
    let mdns_svc_type = "_disactivity._tcp.local.";
    let instance_name = "Disactivity";
    let host_name = format!("disactivity-{}.local.", port);
    let registered: Option<String> = mdns.as_ref().and_then(|d| {
        let properties: &[(&str, &str)] = &[];
        let info = mdns_sd::ServiceInfo::new(
            mdns_svc_type,
            instance_name,
            &host_name,
            "",
            port,
            properties,
        ).ok()?;
        let fullname = info.get_fullname().to_string();
        d.register(info).ok().map(|_| fullname)
    });

    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            let _ = shutdown_rx.await;
            let _ = closing_tx.send(true);
        })
        .await
        .ok();

    // Unregister mDNS
    if let (Some(d), Some(fullname)) = (mdns, registered) {
        let _ = d.unregister(&fullname);
        let _ = d.shutdown();
    }
}

#[tauri::command]
async fn set_remote_server(
    enabled: bool,
    port: Option<u16>,
    pin: Option<String>,
    state: tauri::State<'_, AppState>,
    app: tauri::AppHandle,
) -> Result<RemoteServerInfo, String> {
    // Stop any existing server
    if let Ok(mut g) = state.remote_server_shutdown.lock() {
        if let Some(tx) = g.take() {
            let _ = tx.send(());
        }
    }
    drop(lock_or_recover(&state.remote_event_tx).take());

    let actual_port = port.unwrap_or(REMOTE_DEFAULT_PORT);
    if enabled && actual_port < 1024 { return Err("Choose a port between 1024 and 65535".into()); }

    *lock_or_recover(&state.remote_pin) = None;

    if !enabled {
        return Ok(RemoteServerInfo {
            port: actual_port,
            addresses: vec![],
            pin_required: false,
            pin: None,
            running: false,
        });
    }

    let pin_effective = pin
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let addr = std::net::SocketAddr::from(([0, 0, 0, 0], actual_port));
    let listener = tokio::net::TcpListener::bind(addr).await
        .map_err(|e| format!("Cannot start remote server: port {} is already in use or blocked ({})", actual_port, e))?;

    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let (event_tx, _) = broadcast::channel::<String>(64);

    *lock_or_recover(&state.remote_server_shutdown) = Some(shutdown_tx);
    *lock_or_recover(&state.remote_event_tx) = Some(event_tx.clone());
    *lock_or_recover(&state.remote_port) = actual_port;
    *lock_or_recover(&state.remote_pin) = pin_effective.clone();

    let app_clone = app.clone();
    let pin_clone = pin_effective.clone();
    let etx = event_tx.clone();
    tokio::spawn(async move {
        run_remote_server(listener, pin_clone, app_clone, etx, shutdown_rx).await;
    });

    Ok(RemoteServerInfo {
        port: actual_port,
        addresses: get_local_ips(actual_port),
        pin_required: pin_effective.is_some(),
        pin: pin_effective,
        running: true,
    })
}

#[tauri::command]
fn get_remote_server_info(state: tauri::State<'_, AppState>) -> RemoteServerInfo {
    let running = lock_or_recover(&state.remote_server_shutdown).is_some();
    let port = *lock_or_recover(&state.remote_port);
    let pin = lock_or_recover(&state.remote_pin).clone().filter(|_| running);
    RemoteServerInfo {
        port,
        addresses: if running { get_local_ips(port) } else { vec![] },
        pin_required: pin.is_some(),
        pin,
        running,
    }
}

fn emit_remote_event(state: &AppState, event: &str, data: &serde_json::Value) {
    if let Some(tx) = lock_or_recover(&state.remote_event_tx).as_ref() {
        let msg = serde_json::json!({"event": event, "data": data});
        let _ = tx.send(msg.to_string());
    }
}

// ─── Cleanup ──────────────────────────────────────────────────────────────────

fn cleanup_all_games(state: &AppState) {
    // Shut down auxiliary background sessions
    drop(lock_or_recover(&state.custom_presence_shutdown).take());
    drop(lock_or_recover(&state.idle_watcher_shutdown).take());
    drop(lock_or_recover(&state.schedule_watcher_shutdown).take());
    drop(lock_or_recover(&state.media_watcher_shutdown).take());
    drop(lock_or_recover(&state.ide_watcher_shutdown).take());
    if let Ok(mut g) = state.remote_server_shutdown.lock() { drop(g.take()); }

    stop_all_running(state);
    if let Some(journal) = steam::default_journal_path() { steam::cleanup_registrations(&journal); }
    // Clean up the disactivity base dir for any stragglers from previous runs
    let base = std::env::temp_dir().join("disactivity");
    if base.exists() { let _ = fs::remove_dir_all(&base); }
}

// ─── App entrypoint ───────────────────────────────────────────────────────────

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Must come first. The app hides in the tray, so launching it again is common; a
        // second copy would delete the files of the games the first one is running.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show_main_window(app)))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(AppState {
            running_games: Mutex::new(HashMap::new()),
            starting_games: Mutex::new(HashSet::new()),
            minimize_to_tray: Mutex::new(true),
            twitch_token: Mutex::new(load_twitch_token_from_disk()),
            custom_presence_shutdown: Mutex::new(None),
            idle_watcher_shutdown: Mutex::new(None),
            schedule_watcher_shutdown: Mutex::new(None),
            media_watcher_shutdown: Mutex::new(None),
            ide_watcher_shutdown: Mutex::new(None),
            remote_server_shutdown: Mutex::new(None),
            remote_event_tx: Mutex::new(None),
            remote_port: Mutex::new(REMOTE_DEFAULT_PORT),
            remote_pin: Mutex::new(None),
            applied_settings: Mutex::new(None),
            catalogue_refreshing: Default::default(),
        })
        .setup(|app| {
            // Leftovers of a crashed run; single-instance guarantees nobody is using them
            let _ = fs::remove_dir_all(std::env::temp_dir().join("disactivity"));
            // Repair Steam's library if a previous run crashed before cleaning up
            if let Some(journal) = steam::default_journal_path() { steam::cleanup_registrations(&journal); }

            // Apply Mica backdrop on Windows 11; no-op on other platforms
            #[cfg(target_os = "windows")]
            if let Some(win) = app.get_webview_window("main") {
                use tauri::window::{Effect, EffectsBuilder};
                let _ = win.set_effects(EffectsBuilder::new().effect(Effect::Mica).build());
            }

            let show_item = MenuItem::with_id(app, "show", "Show Disactivity", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let stop_item = MenuItem::with_id(app, "stop_all", "Stop all games", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &stop_item, &sep, &quit_item])?;

            let icon = app.default_window_icon().expect("no default window icon").clone();

            let _tray = TrayIconBuilder::new()
                .icon(icon)
                .menu(&menu)
                .tooltip("Disactivity")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main_window(app),
                    "stop_all" => {
                        if stop_all_running(app.state::<AppState>().inner()) > 0 { notify_sessions(app); }
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left, button_state: MouseButtonState::Up, ..
                    } = event {
                        let app = tray.app_handle();
                        if let Some(win) = app.get_webview_window("main") {
                            if win.is_visible().unwrap_or(false) { let _ = win.hide(); }
                            else { show_main_window(app); }
                        }
                    }
                })
                .build(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            fetch_games,
            get_cache_info,
            start_game,
            stop_game,
            get_running_sessions,
            history::get_history,
            history::clear_history,
            favorites::get_favorites,
            favorites::add_favorite,
            favorites::add_favorites_if_missing,
            favorites::remove_favorite,
            favorites::toggle_favorite,
            set_minimize_to_tray,
            get_custom_games,
            add_custom_game,
            remove_custom_game,
            get_api_keys,
            set_api_keys,
            fetch_igdb_metadata,
            fetch_discovery,
            set_custom_presence,
            clear_custom_presence,
            get_custom_presence_active,
            set_idle_stop,
            get_profiles,
            add_profile,
            update_profile,
            remove_profile,
            get_schedules,
            add_schedule,
            update_schedule,
            remove_schedule,
            set_schedule_watcher,
            set_media_watcher,
            get_now_playing_status,
            set_ide_watcher,
            get_ide_status,
            apply_startup_ui_settings,
            set_remote_server,
            get_remote_server_info,
            get_remote_status,
        ])
        .on_window_event(|window, event| {
            // The mini popup simply closes; only the main window hides to tray or quits.
            if window.label() != "main" { return; }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                let minimize = app.try_state::<AppState>()
                    .map(|s| *lock_or_recover(&s.minimize_to_tray))
                    .unwrap_or(true);
                if minimize {
                    api.prevent_close();
                    let _ = window.hide();
                } else {
                    app.exit(0);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app, event| {
            // The one place every way out passes through: quit, close and restart-to-update
            if let tauri::RunEvent::Exit = event { cleanup_all_games(app.state::<AppState>().inner()); }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalogue_keeps_steam_only_titles_and_survives_bad_entries() {
        let games = parse_games(vec![
            serde_json::json!({"id": "1", "name": "Exe", "executables": [{"name": "a/b.exe", "os": "win32"}]}),
            serde_json::json!({"id": "2", "name": "Steam", "aliases": [], "third_party_skus": [
                {"distributor": "xbox", "id": "ABC"}, {"distributor": "steam", "id": "730"}]}),
            serde_json::json!({"id": "3", "name": "Nothing", "aliases": []}),
            serde_json::json!({"id": 4, "broken": true}),
        ]);
        assert_eq!(games.iter().map(|g| g.id.as_str()).collect::<Vec<_>>(), ["1", "2"]);
        assert!(games[0].has_windows_executable() && games[0].steam_app_id.is_none());
        assert!(!games[1].has_windows_executable());
        assert_eq!(games[1].steam_app_id, Some(730));

        // What we write must survive the trip through the cache file, without padding
        let json = serde_json::to_string(&games[1]).unwrap();
        assert_eq!(json, r#"{"id":"2","name":"Steam","steam_app_id":730}"#);
        assert_eq!(serde_json::from_str::<Game>(&json).unwrap().steam_app_id, Some(730));
    }

    fn schedule(start: u8, end: u8, days: Vec<u8>) -> ScheduleEntry {
        ScheduleEntry {
            id: String::new(), profile_id: String::new(), label: String::new(),
            start_hour: start, start_minute: 0, end_hour: end, end_minute: 0, days, enabled: true,
        }
    }

    #[test]
    fn overnight_schedules_belong_to_the_day_they_start() {
        let friday_night = schedule(22, 2, vec![5]);
        assert!(schedule_covers(&friday_night, 5, 23 * 60));
        assert!(schedule_covers(&friday_night, 6, 60)); // Saturday 01:00
        assert!(!schedule_covers(&friday_night, 5, 60)); // Friday 01:00
        assert!(!schedule_covers(&friday_night, 6, 23 * 60));
        assert!(schedule_covers(&schedule(22, 2, vec![6]), 0, 60)); // Saturday into Sunday
        let work = schedule(9, 17, vec![]);
        assert!(schedule_covers(&schedule(8, 8, vec![2]), 3, 60) && !schedule_covers(&schedule(8, 8, vec![2]), 3, 9 * 60));
        assert!(schedule_covers(&work, 3, 9 * 60) && !schedule_covers(&work, 3, 17 * 60));
    }

    #[test]
    fn editor_titles() {
        let parse = |t| parse_vscode_title(t).map(|a| (a.file.unwrap_or_default(), a.project.unwrap_or_default()));
        let pair = |a: &str, b: &str| Some((a.to_string(), b.to_string()));
        assert_eq!(parse("\u{25CF} lib.rs - app - Visual Studio Code"), pair("lib.rs", "app"));
        assert_eq!(parse("lib.rs \u{2014} app \u{2014} Visual Studio Code"), pair("lib.rs", "app"));
        assert_eq!(parse("app - Visual Studio Code"), pair("", "app"));
        assert_eq!(parse("Visual Studio Code"), None);
        assert_eq!(parse_jetbrains_title("app \u{2013} Main.kt").1.as_deref(), Some("Main.kt"));
        assert_eq!(parse_jetbrains_title("Main.kt [app] \u{2014} IntelliJ IDEA").2.as_deref(), Some("app"));
    }

    #[test]
    fn pin_guessing_is_locked_out() {
        let pin = Some("1234".to_string());
        let none = axum::http::HeaderMap::new();
        for _ in 0..20 { assert!(!remote_request_authenticated(&pin, &none, None)); } // no guess, no penalty
        assert!(remote_request_authenticated(&pin, &none, Some("1234")));
        for _ in 0..MAX_PIN_FAILURES { assert!(!remote_request_authenticated(&pin, &none, Some("0"))); }
        assert!(!remote_request_authenticated(&pin, &none, Some("1234")));
        *lock_or_recover(&PIN_FAILURES) = None;
    }

    #[test]
    fn remote_refuses_other_websites() {
        let check = |host: &str, origin: Option<&str>| {
            let mut h = axum::http::HeaderMap::new();
            h.insert("host", host.parse().unwrap());
            if let Some(o) = origin { h.insert("origin", o.parse().unwrap()); }
            is_direct_request(&h)
        };
        assert!(check("192.168.1.5:7523", None));
        assert!(check("192.168.1.5:7523", Some("http://192.168.1.5:7523")));
        assert!(!check("192.168.1.5:7523", Some("https://evil.example")));
        assert!(!check("evil.example:7523", None));
        assert!(!is_direct_request(&axum::http::HeaderMap::new()));
    }

    #[test]
    fn phone_search_ranks_and_limits() {
        let games = parse_games(["Doom Eternal", "The Doomed", "DOOM"].iter().enumerate().map(|(i, n)|
            serde_json::json!({"id": i.to_string(), "name": n, "executables": [{"name": "a.exe", "os": "win32"}]})).collect());
        let names: Vec<_> = search_for_remote(games, " doom ").iter().map(|g| g["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(names, ["DOOM", "Doom Eternal", "The Doomed"]);
    }

    #[test]
    fn executable_paths_stay_inside_the_temp_dir() {
        let (dir, exe) = setup_game_executable("t", "../../C:/x/../game.exe").unwrap();
        assert!(exe.starts_with(dir.path()));
        assert!(exe.exists());
        assert!(setup_game_executable("t", "..").is_err());
    }
}
