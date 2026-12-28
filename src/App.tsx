import { Activity, useState, useEffect, useMemo, useCallback, useRef, lazy, Suspense } from "react"
import { useTranslation } from "react-i18next"
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { WebviewWindow } from "@tauri-apps/api/webviewWindow"
import { currentMonitor } from "@tauri-apps/api/window"
import { toast } from "sonner"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { Game } from "@/components/game-card"
import { TitleBar } from "@/components/title-bar"
import { NavBar, TABS, type AppPage } from "@/components/nav-bar"
import { ErrorBoundary } from "@/components/error-boundary"
import { loadSettings, saveSettings, type AppSettings } from "@/lib/settings"
import type { RecentGame } from "@/pages/home-page"
import { CommandPalette, type PaletteItem } from "@/components/command-palette"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { getStopAt, overrideKey, type StopOverride } from "@/lib/auto-stop"
import { getSearchIndex, searchGames } from "@/lib/game-search"
import { getGameIconUrl, DEFAULT_GAME_ICON } from "@/lib/game-assets"
import { createLineup, loadLineups, saveLineups, type Lineup } from "@/lib/lineups"
import { resolveRunTarget } from "@/lib/run-target"
import { formatDuration, type SessionRecord } from "@/lib/stats"
import { isDarkTheme, loadTheme, saveTheme, type ThemeMode } from "@/lib/theme"
import type { RunningSession } from "@/types/sessions"
import { Layers, Moon, Play, RefreshCw, StopCircle, Sun } from "lucide-react"

const HomePage = lazy(() => import("@/pages/home-page").then((m) => ({ default: m.HomePage })))
const ActivityPage = lazy(() => import("@/pages/activity-page").then((m) => ({ default: m.ActivityPage })))
const SettingsPage = lazy(() => import("@/pages/settings-page").then((m) => ({ default: m.SettingsPage })))
const AboutPage = lazy(() => import("@/pages/about-page").then((m) => ({ default: m.AboutPage })))
const RemotePage = lazy(() => import("@/pages/remote-page").then((m) => ({ default: m.RemotePage })))
import type { ApiKeys, DiscoveryData } from "@/types/discovery"
import { scheduleWhenIdle } from "@/lib/schedule-idle"

interface FetchGamesResponse {
    games: Game[]
    from_cache: boolean
}

const RECENTLY_PLAYED_KEY = "disactivity_recently_played"
const MAX_RECENTLY_PLAYED = 10

function loadRecentlyPlayed(): RecentGame[] {
    try {
        const stored = localStorage.getItem(RECENTLY_PLAYED_KEY)
        return stored ? JSON.parse(stored) : []
    } catch {
        return []
    }
}

function addRecentlyPlayed(gameId: string, current: RecentGame[]): RecentGame[] {
    const filtered = current.filter((r) => r.id !== gameId)
    const updated = [{ id: gameId, playedAt: Date.now() }, ...filtered].slice(0, MAX_RECENTLY_PLAYED)
    localStorage.setItem(RECENTLY_PLAYED_KEY, JSON.stringify(updated))
    return updated
}

interface StartRequest {
    game: Game
    selected?: string
}

interface StartGameResponse {
    needs_discord_restart: boolean
    discord_running: boolean
}

function PaletteGameIcon({ game }: { game: Game }) {
    return (
        <img
            src={getGameIconUrl(game, 64)}
            alt=""
            className="h-6 w-6 rounded object-cover"
            onError={(e) => { e.currentTarget.src = DEFAULT_GAME_ICON }}
        />
    )
}

export default function App() {
    const { t } = useTranslation()
    const [activePage, setActivePage] = useState<AppPage>("home")
    const [games, setGames] = useState<Game[]>([])
    const [customGames, setCustomGames] = useState<Game[]>([])
    const [isLoading, setIsLoading] = useState(true)
    const [isRefreshing, setIsRefreshing] = useState(false)
    /** Mirrors the backend, which owns what is running and since when. */
    const [sessions, setSessions] = useState<RunningSession[]>([])
    const [loadingGames, setLoadingGames] = useState<Set<string>>(new Set())
    const [favorites, setFavorites] = useState<Set<string>>(new Set())
    const [history, setHistory] = useState<SessionRecord[]>([])
    const [overrides, setOverrides] = useState<Record<string, StopOverride>>({})
    const [lineups, setLineups] = useState<Lineup[]>(loadLineups)
    const [paletteOpen, setPaletteOpen] = useState(false)
    const [themeMode, setThemeMode] = useState<ThemeMode>(loadTheme)
    const [pendingSteam, setPendingSteam] = useState<StartRequest[] | null>(null)
    const [settings, setSettings] = useState<AppSettings>(loadSettings)
    const [recentlyPlayed, setRecentlyPlayed] = useState<RecentGame[]>(loadRecentlyPlayed)

    // Discovery state
    const [discoveryData, setDiscoveryData] = useState<DiscoveryData | null>(null)
    const [hasRawgKey, setHasRawgKey] = useState(false)
    const [loadFailed, setLoadFailed] = useState(false)

    // Merge API games with custom games
    const allGames = useMemo(() => [...customGames, ...games], [customGames, games])

    // O(1) game lookup
    const gamesById = useMemo(() => new Map(allGames.map((g) => [g.id, g])), [allGames])

    const runningGames = useMemo(() => new Set(sessions.map((s) => s.game_id)), [sessions])
    const gameStartTimes = useMemo(() => new Map(sessions.map((s) => [s.game_id, s.started_at])), [sessions])
    const playtime = useMemo(() => {
        const map = new Map<string, number>()
        for (const r of history) map.set(r.game_id, (map.get(r.game_id) ?? 0) + r.ended_at - r.started_at)
        return map
    }, [history])

    const stopAtFor = useCallback((gameId: string): number | null => {
        const startedAt = gameStartTimes.get(gameId)
        if (startedAt == null) return null
        return getStopAt(startedAt, settings, overrides[overrideKey(gameId, startedAt)])
    }, [gameStartTimes, settings, overrides])

    const handleThemeChange = useCallback((mode: ThemeMode) => {
        saveTheme(mode)
        setThemeMode(mode)
    }, [])

    // One batched sync to Rust (tray, idle, schedule, media, IDE) on mount and when any field changes
    useEffect(() => {
        invoke("apply_startup_ui_settings", {
            settings: {
                minimizeToTray: settings.minimizeToTray,
                idleStopEnabled: settings.idleStopEnabled,
                idleStopMinutes: settings.idleStopMinutes,
                scheduleEnabled: settings.scheduleEnabled,
                mediaEnabled: settings.mediaEnabled,
                ideEnabled: settings.ideEnabled,
            },
        }).catch(console.error)
    }, [
        settings.minimizeToTray,
        settings.idleStopEnabled,
        settings.idleStopMinutes,
        settings.scheduleEnabled,
        settings.mediaEnabled,
        settings.ideEnabled,
    ])

    useEffect(() => {
        const unlisten = listen("idle-games-stopped", () => {
            toast.info(t("toast.idleStopped.title"))
        })
        return () => { unlisten.then((fn) => fn()).catch(console.error) }
    }, [t])

    // The backend announces every change (desktop, popup, phone remote). The slow poll
    // only exists to notice helpers that were killed from Task Manager.
    useEffect(() => {
        const apply = (next: RunningSession[]) =>
            setSessions((prev) => JSON.stringify(prev) === JSON.stringify(next) ? prev : next)
        const refresh = () => invoke<RunningSession[]>("get_running_sessions").then(apply).catch(console.error)
        const unlisten = listen<RunningSession[]>("sessions-changed", (e) => apply(e.payload))
        refresh()
        const interval = setInterval(refresh, 7000)
        return () => {
            clearInterval(interval)
            unlisten.then((fn) => fn()).catch(console.error)
        }
    }, [])

    // A finished session is on disk by the time `sessions` changes
    useEffect(() => {
        invoke<SessionRecord[]>("get_history").then(setHistory).catch(console.error)
    }, [sessions])

    const handleSaveSettings = useCallback(
        (next: AppSettings) => {
            setSettings(next)
            saveSettings(next)
            toast.success(t("settings.saved"), { id: "settings-saved" })
        },
        [t]
    )

    const fetchGames = useCallback(
        async (forceRefresh = false) => {
            try {
                if (forceRefresh) {
                    setIsRefreshing(true)
                } else {
                    setIsLoading(true)
                }

                const response = await invoke<FetchGamesResponse>("fetch_games", { forceRefresh })
                setGames(response.games)
                setLoadFailed(false)
                if (forceRefresh) {
                    toast.success(t("toast.refreshed.title"), {
                        description: t("toast.refreshed.description", { count: response.games.length }),
                    })
                }
            } catch (error) {
                setLoadFailed(true)
                toast.error(t("toast.error.title"), {
                    description: t("toast.error.fetchFailed", { error }),
                })
            } finally {
                setIsLoading(false)
                setIsRefreshing(false)
            }
        },
        [t]
    )

    // An old list is shown at once while a new one is downloaded
    useEffect(() => {
        const unlisten = listen("games-updated", () => {
            invoke<FetchGamesResponse>("fetch_games", { forceRefresh: false })
                .then((r) => setGames(r.games))
                .catch(console.error)
        })
        return () => { unlisten.then((fn) => fn()).catch(console.error) }
    }, [])

    const fetchDiscovery = useCallback(async (forceRefresh = false) => {
        try {
            const data = await invoke<DiscoveryData>("fetch_discovery", { forceRefresh })
            setDiscoveryData(data)
        } catch (err) {
            console.error("Discovery fetch failed:", err)
        }
    }, [])

    const fetchFavorites = useCallback(async () => {
        try {
            const favs = await invoke<string[]>("get_favorites")
            setFavorites(new Set(favs))
        } catch (error) {
            console.error("Failed to load favorites:", error)
        }
    }, [])

    const fetchCustomGames = useCallback(async () => {
        try {
            const cgs = await invoke<Game[]>("get_custom_games")
            setCustomGames(cgs)
        } catch (error) {
            console.error("Failed to load custom games:", error)
        }
    }, [])

    // On startup: API keys for UI; discovery is deferred to idle time so the shell paints first
    useEffect(() => {
        invoke<ApiKeys>("get_api_keys")
            .then((keys) => setHasRawgKey(!!(keys.rawg_api_key?.trim())))
            .catch(console.error)
        scheduleWhenIdle(() => {
            fetchDiscovery(false).catch(console.error)
        })
    }, []) // eslint-disable-line react-hooks/exhaustive-deps

    const handleAddCustomGame = useCallback(async (name: string, executable: string) => {
        const game = await invoke<Game>("add_custom_game", { name, executable })
        setCustomGames((prev) => [...prev, game])
        toast.success(t("gameCard.customAdded"), { description: game.name })
    }, [t])

    const handleDeleteCustomGame = useCallback(async (gameId: string) => {
        const game = customGames.find((g) => g.id === gameId)
        const undo = async () => {
            const restored = await invoke<Game>("add_custom_game", {
                name: game?.name, executable: game?.executables?.[0]?.name, gameId,
            })
            setCustomGames((prev) => [...prev, restored])
        }
        try {
            await invoke("remove_custom_game", { gameId })
            setCustomGames((prev) => prev.filter((g) => g.id !== gameId))
            toast(t("gameCard.customDeleted"), {
                description: game?.name,
                action: { label: t("lineups.undo"), onClick: () => undo().catch((e) => toast.error(`${e}`)) },
            })
        } catch (error) {
            toast.error(`${error}`)
        }
    }, [customGames, t])

    useEffect(() => {
        fetchGames().catch(console.error)
        fetchFavorites().catch(console.error)
        fetchCustomGames().catch(console.error)
    }, [fetchGames, fetchFavorites, fetchCustomGames])

    /** Start games one after another. Returns the ones that started. */
    const runGames = useCallback(async (requests: StartRequest[]): Promise<Game[]> => {
        const started: Game[] = []
        const needRestart: Game[] = []
        let discordRunning = true
        for (const { game, selected } of requests) {
            const target = resolveRunTarget(game, selected)
            if (target.kind === "none") {
                toast.error(t("toast.cannotStartGame.title"), { description: t("toast.cannotStartGame.noExecutables") })
                continue
            }
            setLoadingGames((prev) => new Set(prev).add(game.id))
            try {
                const result = await invoke<StartGameResponse>("start_game", {
                    gameId: game.id,
                    gameName: game.name,
                    executables: game.executables ?? [],
                    selectedExecutable: target.kind === "executable" ? target.name : null,
                    iconHash: game.icon_hash || null,
                    steamAppId: target.kind === "steam" ? target.appId : null,
                })
                started.push(game)
                setRecentlyPlayed((prev) => addRecentlyPlayed(game.id, prev))
                if (result.needs_discord_restart) needRestart.push(game)
                discordRunning = result.discord_running
            } catch (error) {
                toast.error(t("toast.failedToStartGame.title"), { description: `${error}` })
            } finally {
                setLoadingGames((prev) => {
                    const next = new Set(prev)
                    next.delete(game.id)
                    return next
                })
            }
        }
        if (started.length === 1) {
            toast.success(t("toast.gameStarted.title"), {
                description: t("toast.gameStarted.description", { name: started[0].name }),
            })
        } else if (started.length > 1) {
            toast.success(t("lineups.launched", { count: started.length }))
        }
        if (started.length > 0 && !discordRunning) {
            toast.warning(t("toast.discordClosed.title"), { description: t("toast.discordClosed.description"), duration: 8_000 })
        }
        // Last, so the one message that needs action ends up on top
        if (needRestart.length > 0) {
            toast.info(t("steam.restartTitle"), {
                description: t("steam.restartDesc", { name: needRestart.map((g) => g.name).join(", ") }),
                duration: 12_000,
            })
        }
        return started
    }, [t])

    /** Ask once before the first change to Steam's files. */
    const requestStart = useCallback(async (requests: StartRequest[]) => {
        const needsSteam = requests.some((r) => resolveRunTarget(r.game, r.selected).kind === "steam")
        if (needsSteam && !settings.steamConsent) {
            setPendingSteam(requests)
            return
        }
        await runGames(requests)
    }, [runGames, settings.steamConsent])

    const handleStartGame = useCallback(
        (game: Game, selected?: string) => requestStart([{ game, selected }]),
        [requestStart]
    )

    const confirmSteam = () => {
        const requests = pendingSteam ?? []
        const next = { ...settings, steamConsent: true }
        setSettings(next)
        saveSettings(next)
        setPendingSteam(null)
        runGames(requests).catch(console.error)
    }

    const handleStopGame = useCallback(
        async (gameId: string) => {
            const session = sessions.find((s) => s.game_id === gameId)
            setLoadingGames((prev) => new Set(prev).add(gameId))
            try {
                await invoke("stop_game", { gameId })
                if (session) {
                    toast.success(t("toast.gameStopped.title"), {
                        description: t("toast.gameStopped.withTime", {
                            name: session.name,
                            time: formatDuration(Math.max(0, Date.now() - session.started_at)),
                        }),
                    })
                }
            } catch (error) {
                toast.error(t("toast.failedToStopGame.title"), { description: `${error}` })
            } finally {
                setLoadingGames((prev) => {
                    const next = new Set(prev)
                    next.delete(gameId)
                    return next
                })
            }
        },
        [sessions, t]
    )

    const handleStopAll = useCallback(async () => {
        try {
            await Promise.all(sessions.map((s) => invoke("stop_game", { gameId: s.game_id })))
            toast.success(t("toast.allStopped.title"))
        } catch (error) {
            toast.error(t("toast.failedToStopGame.title"), { description: `${error}` })
        }
    }, [sessions, t])

    // Auto-stop lives here so it fires whatever page or filter is on screen
    const autoStopped = useRef(new Set<string>())
    useEffect(() => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const check = () => {
            const now = Date.now()
            let next = Infinity
            for (const s of sessions) {
                const stopAt = stopAtFor(s.game_id)
                const key = overrideKey(s.game_id, s.started_at)
                if (stopAt == null || autoStopped.current.has(key)) continue
                if (now < stopAt) {
                    next = Math.min(next, stopAt - now)
                    continue
                }
                autoStopped.current.add(key)
                handleStopGame(s.game_id).catch(console.error)
            }
            // Look again at least every 30 s: long timeouts drift when the PC sleeps
            if (next < Infinity) timer = setTimeout(check, Math.min(next, 30_000))
        }
        check()
        return () => clearTimeout(timer)
    }, [sessions, stopAtFor, handleStopGame])

    const handleExtend = useCallback((gameId: string, minutes: number | null) => {
        const startedAt = gameStartTimes.get(gameId)
        if (startedAt == null) return
        const key = overrideKey(gameId, startedAt)
        setOverrides((prev) => {
            const current = prev[key]
            const extra = current && current !== "never" ? current.extraMinutes : 0
            return { ...prev, [key]: minutes == null ? "never" : { extraMinutes: extra + minutes } }
        })
    }, [gameStartTimes])

    const updateLineups = useCallback((next: Lineup[]) => {
        setLineups(next)
        saveLineups(next)
    }, [])

    const handleSaveLineup = useCallback((name: string) => {
        updateLineups([...lineups, createLineup(name, runningGames)])
        toast.success(t("lineups.saved"))
    }, [lineups, runningGames, t, updateLineups])

    const handleDeleteLineup = useCallback((id: string) => {
        const before = lineups
        updateLineups(lineups.filter((l) => l.id !== id))
        toast(t("lineups.deleted"), { action: { label: t("lineups.undo"), onClick: () => updateLineups(before) } })
    }, [lineups, t, updateLineups])

    const handleLaunchLineup = useCallback((lineup: Lineup) => {
        const found = lineup.gameIds.map((id) => gamesById.get(id)).filter((g): g is Game => !!g)
        const toStart = found.filter((g) => !runningGames.has(g.id))
        if (toStart.length === 0) {
            toast.info(t(found.length ? "lineups.alreadyRunning" : "lineups.missing"))
            return
        }
        requestStart(toStart.map((game) => ({ game }))).catch(console.error)
    }, [gamesById, runningGames, requestStart, t])

    const handleClearHistory = useCallback(async () => {
        try {
            await invoke("clear_history")
            setHistory([])
            toast.success(t("activity.cleared"))
        } catch (error) {
            toast.error(`${error}`)
        }
    }, [t])

    const handleToggleFavorite = useCallback(
        async (gameId: string) => {
            try {
                const isFavorite = await invoke<boolean>("toggle_favorite", { gameId })
                setFavorites((prev) => {
                    const next = new Set(prev)
                    if (isFavorite) {
                        next.add(gameId)
                    } else {
                        next.delete(gameId)
                    }
                    return next
                })
                const game = gamesById.get(gameId)
                toast.success(
                    isFavorite
                        ? t("toast.addedToFavorites.title")
                        : t("toast.removedFromFavorites.title"),
                    { description: game?.name || gameId }
                )
            } catch (error) {
                toast.error(t("toast.failedToUpdateFavorites.title"), {
                    description: `${error}`,
                })
            }
        },
        [gamesById, t]
    )

    const handleExportFavorites = useCallback(() => {
        const favArray = Array.from(favorites)
        const favGames = favArray
            .map((id) => gamesById.get(id))
            .filter(Boolean)
            .map((g) => ({ id: g!.id, name: g!.name }))
        const payload = { version: 1, favorites: favGames, ids: favArray }
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" })
        const url = URL.createObjectURL(blob)
        const a = document.createElement("a")
        a.href = url
        a.download = "disactivity-favorites.json"
        a.click()
        URL.revokeObjectURL(url)
        toast.success(t("favorites.exported"), {
            description: t("favorites.exportedDesc", { count: favArray.length }),
        })
    }, [favorites, gamesById, t])

    const handleImportFavorites = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0]
        if (!file) return
        const reader = new FileReader()
        reader.onload = async (ev) => {
            try {
                const data = JSON.parse(ev.target?.result as string)
                const ids: string[] =
                    data.ids ?? data.favorites?.map((f: { id: string }) => f.id) ?? []
                if (!Array.isArray(ids)) throw new Error("Invalid format")

                const toAdd = ids.filter((id) => !favorites.has(id))
                const added = toAdd.length === 0
                    ? 0
                    : await invoke<number>("add_favorites_if_missing", { gameIds: toAdd }).catch(() => 0)
                if (toAdd.length > 0) {
                    await fetchFavorites()
                }
                toast.success(t("favorites.imported"), {
                    description: t("favorites.importedDesc", { count: added }),
                })
            } catch {
                toast.error(t("favorites.importError"))
            }
        }
        reader.readAsText(file)
        e.target.value = ""
    }

    const runningGamesInfo = useMemo(() => new Map(sessions.map((s) => [s.game_id, {
        game: gamesById.get(s.game_id) ?? { id: s.game_id, name: s.name, icon_hash: s.icon_hash ?? "" },
        isLoading: loadingGames.has(s.game_id),
        startTime: s.started_at,
        stopAt: stopAtFor(s.game_id),
    }])), [sessions, loadingGames, gamesById, stopAtFor])

    const handleRefresh = useCallback(() => {
        fetchGames(true).catch(console.error)
    }, [fetchGames])

    const handleDiscoveryRefresh = useCallback(() => {
        fetchDiscovery(true).catch(console.error)
        // Re-read whether we now have a key
        invoke<ApiKeys>("get_api_keys")
            .then((keys) => setHasRawgKey(!!(keys.rawg_api_key?.trim())))
            .catch(console.error)
    }, [fetchDiscovery])

    const getPaletteItems = useCallback((query: string): PaletteItem[] => {
        const gameItem = (game: Game, group: string): PaletteItem => {
            const running = runningGames.has(game.id)
            return {
                id: `game-${game.id}`,
                group,
                label: game.name,
                icon: <PaletteGameIcon game={game} />,
                hint: running ? t("actions.stop") : t("actions.run"),
                run: () => void (running ? handleStopGame(game.id) : handleStartGame(game)),
            }
        }
        const dark = isDarkTheme(themeMode)
        const actions: PaletteItem[] = [
            ...lineups.map((l) => ({
                id: `lineup-${l.id}`, group: t("lineups.title"), label: l.name,
                icon: <Layers className="h-4 w-4" />, hint: t("actions.run"), run: () => handleLaunchLineup(l),
            })),
            ...(sessions.length > 0 ? [{
                id: "stop-all", group: t("palette.actions"), label: t("taskManager.stopAll"),
                icon: <StopCircle className="h-4 w-4" />, run: () => void handleStopAll(),
            }] : []),
            ...TABS.map(({ id, icon: Icon, labelKey }, i) => ({
                id: `page-${id}`, group: t("palette.actions"), label: t("palette.goTo", { page: t(labelKey) }),
                icon: <Icon className="h-4 w-4" />, hint: `Ctrl+${i + 1}`, run: () => setActivePage(id),
            })),
            {
                id: "theme", group: t("palette.actions"), label: t(dark ? "theme.toggleLight" : "theme.toggleDark"),
                icon: dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />,
                run: () => handleThemeChange(dark ? "light" : "dark"),
            },
            {
                id: "refresh", group: t("palette.actions"), label: t("settings.cacheRefresh"),
                icon: <RefreshCw className="h-4 w-4" />, run: handleRefresh,
            },
        ]
        const q = query.trim().toLowerCase()
        if (q) {
            const matching = actions.filter((a) => a.label.toLowerCase().includes(q))
            return [...searchGames(getSearchIndex(allGames), query, 8).map((g) => gameItem(g, t("palette.games"))), ...matching]
        }
        const running = sessions.map((s) => gamesById.get(s.game_id)).filter((g): g is Game => !!g)
        const recent = recentlyPlayed
            .map((r) => gamesById.get(r.id))
            .filter((g): g is Game => !!g && !runningGames.has(g.id))
            .slice(0, 5)
        return [
            ...running.map((g) => gameItem(g, t("palette.running"))),
            ...recent.map((g) => gameItem(g, t("palette.recent"))),
            ...actions,
        ]
    }, [t, runningGames, sessions, gamesById, recentlyPlayed, lineups, allGames, themeMode, handleStartGame,
        handleStopGame, handleStopAll, handleLaunchLineup, handleThemeChange, handleRefresh])

    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if (!e.ctrlKey || e.altKey || e.shiftKey) return
            const tab = TABS[Number(e.key) - 1]
            if (e.key.toLowerCase() === "k") {
                e.preventDefault()
                setPaletteOpen((open) => !open)
            } else if (tab) {
                e.preventDefault()
                setActivePage(tab.id)
            }
        }
        window.addEventListener("keydown", onKeyDown)
        return () => window.removeEventListener("keydown", onKeyDown)
    }, [])

    // Only whether the popup should exist matters here; it tracks its own content
    const wantsPopup = settings.miniPopup && sessions.length > 0
    useEffect(() => {
        const syncPopup = async () => {
            const existing = await WebviewWindow.getByLabel("slave-popup")

            if (!wantsPopup) {
                if (existing) await existing.close().catch((e) => console.error("Failed to close slave popup:", e))
                return
            }

            if (existing) return // already open

            // Calculate bottom-right position using the primary monitor
            const W = 360
            const H = 164
            const MARGIN = 12
            let x = 0
            let y = 0
            try {
                const mon = await currentMonitor()
                if (mon) {
                    const sf = mon.scaleFactor ?? 1
                    const mw = Math.round(mon.size.width / sf)
                    const mh = Math.round(mon.size.height / sf)
                    const ox = Math.round(mon.position.x / sf)
                    const oy = Math.round(mon.position.y / sf)
                    // Leave ~48 px for taskbar at bottom
                    x = ox + mw - W - MARGIN
                    y = oy + mh - H - 48 - MARGIN
                }
            } catch { /* use 0,0 as fallback */ }

            const win = new WebviewWindow("slave-popup", {
                url: "index.html",
                title: "Disactivity",
                width: W,
                height: H,
                x,
                y,
                decorations: false,
                transparent: true,
                resizable: false,
                alwaysOnTop: true,
                skipTaskbar: false,
                focus: false,
            })
            win.once("tauri://error", (e) => console.error("slave popup error", e))
        }

        syncPopup().catch(console.error)
    }, [wantsPopup])

    return (
        <ErrorBoundary>
            <TooltipProvider delayDuration={200}>
            <div className="h-screen flex flex-col bg-background/90 dark:bg-background/80 font-sans antialiased overflow-hidden">
                <TitleBar
                    runningGames={runningGamesInfo}
                    onStopGame={handleStopGame}
                    onStopAll={handleStopAll}
                    onOpenPalette={() => setPaletteOpen(true)}
                    themeMode={themeMode}
                    onThemeChange={handleThemeChange}
                />
                <NavBar currentPage={activePage} onNavigate={setActivePage} />

                <Suspense
                    fallback={(
                        <div className="flex-1 flex items-center justify-center text-sm text-muted-foreground mt-20">
                            {t("loading.shell")}
                        </div>
                    )}
                >
                {/* Hidden rather than removed, so search, filters and scroll position survive a visit to another tab */}
                <Activity mode={activePage === "home" ? "visible" : "hidden"}>
                    <HomePage
                        games={allGames}
                        customGameIds={customGames.map((g) => g.id)}
                        isLoading={isLoading}
                        isRefreshing={isRefreshing}
                        runningGames={runningGames}
                        loadingGames={loadingGames}
                        favorites={favorites}
                        gameStartTimes={gameStartTimes}
                        settings={settings}
                        recentlyPlayed={recentlyPlayed}
                        gamesById={gamesById}
                        discoveryData={discoveryData}
                        hasRawgKey={hasRawgKey}
                        loadFailed={loadFailed}
                        onRefresh={handleRefresh}
                        onStartGame={handleStartGame}
                        onStopGame={handleStopGame}
                        onToggleFavorite={handleToggleFavorite}
                        onImportFavorites={handleImportFavorites}
                        onExportFavorites={handleExportFavorites}
                        onAddCustomGame={handleAddCustomGame}
                        onDeleteCustomGame={handleDeleteCustomGame}
                        onNavigateToSettings={() => setActivePage("settings")}
                        playtime={playtime}
                        getStopAt={stopAtFor}
                        onExtend={handleExtend}
                        lineups={lineups}
                        onLaunchLineup={handleLaunchLineup}
                        onSaveLineup={handleSaveLineup}
                        onDeleteLineup={handleDeleteLineup}
                    />
                </Activity>

                {activePage === "activity" && (
                    <ActivityPage
                        history={history}
                        gamesById={gamesById}
                        runningGames={runningGames}
                        onStartGame={handleStartGame}
                        onClear={handleClearHistory}
                        onBrowse={() => setActivePage("home")}
                    />
                )}

                {activePage === "settings" && (
                    <SettingsPage
                        settings={settings}
                        onSaveSettings={handleSaveSettings}
                        onRefreshCache={handleRefresh}
                        isRefreshing={isRefreshing}
                        onDiscoveryRefresh={handleDiscoveryRefresh}
                        themeMode={themeMode}
                        onThemeChange={handleThemeChange}
                    />
                )}

                {activePage === "remote" && <RemotePage />}
                {activePage === "about" && <AboutPage />}
                </Suspense>

                <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} getItems={getPaletteItems} />

                <Dialog open={pendingSteam != null} onOpenChange={(open) => !open && setPendingSteam(null)}>
                    <DialogContent className="sm:max-w-md">
                        <DialogHeader>
                            <DialogTitle>{t("steam.title")}</DialogTitle>
                            <DialogDescription>
                                {t("steam.body", {
                                    name: pendingSteam?.find((r) => resolveRunTarget(r.game, r.selected).kind === "steam")?.game.name ?? "",
                                })}
                            </DialogDescription>
                            <DialogDescription>{t("steam.restart")}</DialogDescription>
                        </DialogHeader>
                        <DialogFooter>
                            <Button variant="outline" onClick={() => setPendingSteam(null)}>{t("settings.cancel")}</Button>
                            <Button onClick={confirmSteam}>
                                <Play className="h-4 w-4 mr-1.5" />
                                {t("steam.confirm")}
                            </Button>
                        </DialogFooter>
                    </DialogContent>
                </Dialog>

                <Toaster theme={themeMode} />
            </div>
            </TooltipProvider>
        </ErrorBoundary>
    )
}
