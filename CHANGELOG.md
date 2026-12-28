# Changelog

All notable changes to this fork are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and our version is aligned with `package.json` / `src-tauri/tauri.conf.json`.

## [Unreleased]

## [0.2.0] - 2026-12-29

### Brought in from upstream ([holasoyender/disactivity](https://github.com/holasoyender/disactivity) `f0c2c35`)

- **Steam library mode** for titles without an executable rule, which roughly doubles the usable catalogue. Compared with upstream, this fork checks every Steam library, keeps an on-disk journal so a crash is repaired at the next launch, never removes entries it did not add, and asks before the first change to Steam's files.
- Dependency security updates: `tar` 0.4.46, `openssl` 0.10.80, `rustls-webpki` 0.103.13.

### Added

- **Command palette** (`Ctrl+K`) for games and actions, and `Ctrl+1`–`5` to switch tabs.
- **Activity page**: playtime, streaks, a 14-day chart, top games and milestones. Stored locally; can be cleared.
- **Lineups**: save the running games as a set and start them together.
- Filters, sorting, ranked search and "Surprise me" on the home page. Search now sits at the top.
- Per-session timer controls: add 15 minutes or keep running until stopped.
- Settings for theme (system / light / dark), language and the mini window.

### Fixed

- The Windows helper did not compile (missing `Win32_Graphics_Gdi` feature).
- Tray, idle-stop, schedule, music and IDE settings were never applied at startup.
- Auto-stop only fired while the game's card was on screen.
- Idle-stop also shut down the schedule, music, IDE and remote services.
- The mini window could not open, and closing it would have hidden or quit the app.
- Helpers killed from Task Manager stayed listed as running.
- Custom games could not be started from the phone remote.
- Theme and language choices were lost on restart.
- Helper processes kept running after a crash or a forced quit.
- Opening the app a second time started a second copy, which could remove the first copy's running Steam entries.
- Discord status was never sent if Discord was closed at launch, and was lost for good when Discord restarted.
- Music and IDE status did nothing without a client ID; new IDs were ignored until the feature was switched off and on.
- VS Code and current JetBrains window titles were not recognised on Windows.
- Overnight schedules checked the wrong day after midnight, and changing a schedule's profile was not saved.
- Search, filters and scroll position were lost when switching tabs.
- Number fields in Settings could not be cleared or typed into freely.
- Enter on a discovery card's Play button opened the details instead of starting the game.
- One failed download could leave the discovery section empty for a day.

### Changed

- The game list opens faster and uses less memory: the cached catalogue is about 30% smaller, and an outdated list is shown at once while a new one downloads.
- The page no longer re-renders every second while a game runs, and the mini window loads only its own code.
- Lists scroll with the page instead of inside a box.
- The phone page searches the whole catalogue, shows names instead of IDs, updates live and is available in Spanish.
- Schedules have an on/off switch and time pickers. Custom games can be starred, and deleting one can be undone.
- The app says so when Discord is closed or the game list cannot be downloaded.

### Security

- Other websites can no longer reach the remote control through the browser, and wrong PINs are limited to ten per minute.
- API keys are no longer also written to a plain-text file when the system's credential store works.

## [0.1.0-1] - 2026-04-25

### In this fork (high level)

- Independent maintenance line with fork-specific [Releases](https://github.com/heza-ru/Disactivity/releases) and tooling (signing, build script, i18n, performance refactors) — see repository README and compare against [holasoyender/disactivity](https://github.com/holasoyender/disactivity) for the original app.
- Tauri 2 app with React, virtualized game lists, batched startup settings IPC, and extended settings surface as shipped in this tree.
- In-app **updater** checks **`latest.json` on this repo’s Releases** (not the parent) when you ship builds signed with the key that matches `plugins.updater.pubkey` in `src-tauri/tauri.conf.json`.

[0.2.0]: https://github.com/heza-ru/Disactivity/releases/tag/0.2.0
[0.1.0-1]: https://github.com/heza-ru/Disactivity/releases/tag/v0.1.0-1
