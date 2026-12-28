import React, { useEffect, useState, useRef } from "react"
import { useTranslation } from "react-i18next"
import {
    Minus,
    Square,
    X,
    Sun,
    Moon,
    ArrowDownToLine,
    RotateCw,
    Loader2,
    Activity,
    Search,
    StopCircle, SquareActivity
} from "lucide-react"

import { getCurrentWindow } from "@tauri-apps/api/window"
import { relaunch } from "@tauri-apps/plugin-process"
import { check, Update } from "@tauri-apps/plugin-updater"
import { Button } from "@/components/ui/button"
import { toast } from "sonner"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { getGameIconUrl, DEFAULT_GAME_ICON } from "@/lib/game-assets"
import { formatElapsedTime } from "@/lib/format-time"
import { useNow } from "@/lib/use-now"
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { Game } from "@/components/game-card"
import { isDarkTheme, type ThemeMode } from "@/lib/theme"

type UpdateState = "idle" | "available" | "downloading" | "ready" | "error"

interface RunningGameInfo {
    game: Game
    isLoading: boolean
    startTime: number
    /** null = runs until stopped */
    stopAt: number | null
}

interface TitleBarProps {
    runningGames?: Map<string, RunningGameInfo>
    onStopGame?: (gameId: string) => void
    onStopAll?: () => void
    onOpenPalette?: () => void
    themeMode: ThemeMode
    onThemeChange: (mode: ThemeMode) => void
}

/** Ticks only while the menu is open. */
function SessionTime({ startTime, stopAt }: { startTime: number; stopAt: number | null }) {
    const elapsed = Math.max(0, useNow() - startTime)
    const limit = stopAt != null ? stopAt - startTime : null
    return (
        <>
            <p className="text-xs tabular-nums">
                <span className="text-green-500 font-medium">{formatElapsedTime(elapsed)}</span>
                {limit != null && <span className="text-muted-foreground"> / {formatElapsedTime(limit)}</span>}
            </p>
            {limit != null && (
                <div className="mt-1 h-1 rounded-full bg-muted/50 overflow-hidden">
                    <div className="h-full origin-left rounded-full bg-primary" style={{ transform: `scaleX(${Math.min(1, elapsed / limit)})` }} />
                </div>
            )}
        </>
    )
}

export function TitleBar({
    runningGames = new Map(),
    onStopGame,
    onStopAll,
    onOpenPalette,
    themeMode,
    onThemeChange,
}: TitleBarProps) {
    const { t } = useTranslation()
    const isDark = isDarkTheme(themeMode)

    const [updateState, setUpdateState] = useState<UpdateState>("idle")
    const [updateVersion, setUpdateVersion] = useState<string>("")
    const [downloadProgress, setDownloadProgress] = useState(0)
    const updateRef = useRef<Update | null>(null)

    const handleMinimize = async () => {
        const window = getCurrentWindow()
        await window.minimize()
    }

    const handleMaximize = async () => {
        const window = getCurrentWindow()
        const isMaximized = await window.isMaximized()
        if (isMaximized) {
            await window.unmaximize()
        } else {
            await window.maximize()
        }
    }

    const handleClose = async () => {
        // Rust intercepts CloseRequested and hides to tray.
        // To quit entirely, use the tray menu → Quit.
        const appWindow = getCurrentWindow()
        await appWindow.close()
    }

    useEffect(() => {
        checkForUpdates().catch(console.error)
    }, [])

    const toggleTheme = () => {
        onThemeChange(isDark ? "light" : "dark")
    }

    const checkForUpdates = async () => {
        try {
            const update = await check()

            if (update) {
                updateRef.current = update
                setUpdateVersion(update.version)
                setUpdateState("available")

                toast(t("toast.updateAvailable.title"), {
                    description: t("toast.updateAvailable.description", { version: update.version }),
                })
            } else {
                setUpdateState("idle")
            }
        } catch (error) {
            console.error("Update check failed:", error)
            setUpdateState("idle")
        }
    }

    const downloadAndInstallUpdate = async () => {
        if (!updateRef.current) return

        setUpdateState("downloading")
        setDownloadProgress(0)

        try {
            let downloaded = 0
            let contentLength = 0

            await updateRef.current.downloadAndInstall((event) => {
                switch (event.event) {
                    case "Started":
                        contentLength = event.data.contentLength || 0
                        break
                    case "Progress":
                        downloaded += event.data.chunkLength
                        if (contentLength > 0) {
                            const progress = Math.round((downloaded / contentLength) * 100)
                            setDownloadProgress(progress)
                        }
                        break
                    case "Finished":
                        setDownloadProgress(100)
                        break
                }
            })

            setUpdateState("ready")

            toast.success(t("toast.updateReady.title"), {
                description: t("toast.updateReady.description", { version: updateVersion }),
                action: {
                    label: t("updater.restart"),
                    onClick: () => restartApp(),
                },
                duration: 10000,
            })
        } catch (error) {
            console.error("Download failed:", error)
            setUpdateState("error")
            toast.error(t("toast.updateError.title"), {
                description: t("toast.updateError.description", { error: String(error) }),
            })
        }
    }

    const restartApp = async () => {
        try {
            await relaunch()
        } catch (error) {
            console.error("Relaunch failed:", error)
            toast.error(t("toast.updateError.title"), {
                description: t("toast.updateError.description", { error: String(error) }),
            })
        }
    }

    const handleUpdateButtonClick = () => {
        switch (updateState) {
            case "available":
                downloadAndInstallUpdate().catch(console.error)
                break
            case "ready":
                restartApp().catch(console.error)
                break
            case "error":
                checkForUpdates().catch(console.error)
                break
        }
    }

    const getUpdateButtonContent = () => {
        switch (updateState) {
            case "available":
                return <ArrowDownToLine className="h-5 w-5 text-green-400" />
            case "downloading":
                return (
                    <div className="relative h-5 w-5">
                        <Loader2 className="h-5 w-5 animate-spin text-blue-400" />
                        <span className="absolute inset-0 flex items-center justify-center text-[8px] font-bold">
                            {downloadProgress}
                        </span>
                    </div>
                )
            case "ready":
                return <RotateCw className="h-5 w-5 text-green-400" />
            case "error":
                return <ArrowDownToLine className="h-5 w-5 text-red-400" />
            default:
                return null
        }
    }

    const getUpdateTooltip = () => {
        switch (updateState) {
            case "available":
                return t("updater.tooltip")
            case "downloading":
                return `${t("updater.downloading")} ${downloadProgress}%`
            case "ready":
                return t("updater.restart")
            case "error":
                return t("toast.updateError.title")
            default:
                return ""
        }
    }

    const showUpdateButton = updateState !== "idle"
    const runningGamesArray = Array.from(runningGames.values())
    const runningCount = runningGamesArray.length

    return (
        <header
            data-tauri-drag-region
            className="fixed top-0 left-0 right-0 z-50 flex items-center justify-between h-10 px-4 bg-background/80 border-b border-border/50 select-none max-sm:px-2"
        >
            {/* Title */}
            <div className="flex items-center gap-2 flex-1 min-w-0" data-tauri-drag-region>
                <img
                    className="h-5 w-5 pointer-events-none"
                    src="./icon.png"
                    alt="App icon"
                    fetchPriority="high"
                    decoding="async"
                />
                <span className="font-semibold text-sm text-foreground pointer-events-none truncate max-sm:hidden">Disactivity</span>
            </div>

            <div
                className="flex items-center gap-2 relative z-10 max-sm:gap-1"
                style={{WebkitAppRegion: 'no-drag'} as React.CSSProperties}
            >
                <Button
                    variant="secondary"
                    size="sm"
                    onClick={onOpenPalette}
                    className="h-8 gap-2 px-2 text-xs text-muted-foreground"
                    aria-label={t("palette.title")}
                >
                    <Search className="h-3.5 w-3.5" />
                    <kbd className="font-sans">Ctrl K</kbd>
                </Button>

                {/* Running Games Task Manager */}
                {runningCount > 0 && (
                    <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                            <Button variant="secondary" size="sm" className="h-8 gap-1.5 px-2 max-sm:h-7 max-sm:px-1.5" aria-label={`${t("taskManager.title")}: ${runningCount}`}>
                                <SquareActivity className="h-4 w-4 text-green-500" />
                                <span className="text-xs font-medium">{runningCount}</span>
                            </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-72">
                            <DropdownMenuLabel className="flex items-center gap-2">
                                <Activity className="h-4 w-4 text-green-500" />
                                {t("taskManager.title")}
                            </DropdownMenuLabel>
                            <DropdownMenuSeparator />
                            {runningGamesArray.map(({ game, isLoading, startTime, stopAt }) => (
                                <DropdownMenuItem
                                    key={game.id}
                                    className="flex items-center gap-3 p-2 cursor-default"
                                    onSelect={(e) => e.preventDefault()}
                                >
                                    <img
                                        src={getGameIconUrl(game, 64)}
                                        alt={game.name}
                                        className="h-8 w-8 rounded-md object-cover bg-muted shrink-0"
                                        loading="lazy"
                                        decoding="async"
                                        onError={(e) => {
                                            (e.target as HTMLImageElement).src = DEFAULT_GAME_ICON
                                        }}
                                    />
                                    <div className="flex-1 min-w-0">
                                        <p className="text-sm font-medium truncate">{game.name}</p>
                                        <SessionTime startTime={startTime} stopAt={stopAt} />
                                    </div>
                                    <Button
                                        variant="ghost"
                                        size="icon"
                                        className="h-7 w-7 shrink-0 text-destructive hover:text-destructive hover:bg-destructive/10"
                                        onClick={() => onStopGame?.(game.id)}
                                        disabled={isLoading}
                                        aria-label={`${t("actions.stop")} ${game.name}`}
                                    >
                                        {isLoading ? (
                                            <Loader2 className="h-4 w-4 animate-spin" />
                                        ) : (
                                            <StopCircle className="h-4 w-4" />
                                        )}
                                    </Button>
                                </DropdownMenuItem>
                            ))}
                            {runningCount > 1 && (
                                <>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem
                                        className="text-destructive focus:text-destructive cursor-pointer"
                                        onClick={() => onStopAll?.()}
                                    >
                                        <StopCircle className="h-4 w-4 mr-2" />
                                        {t("taskManager.stopAll")}
                                    </DropdownMenuItem>
                                </>
                            )}
                        </DropdownMenuContent>
                    </DropdownMenu>
                )}

                {showUpdateButton && (
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <Button
                                variant="secondary"
                                size="icon"
                                onClick={handleUpdateButtonClick}
                                className="h-8 w-8"
                                disabled={updateState === "downloading"}
                                aria-label={getUpdateTooltip()}
                            >
                                {getUpdateButtonContent()}
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent side="bottom">
                            {getUpdateTooltip()}
                        </TooltipContent>
                    </Tooltip>
                )}

                <Button variant="secondary" size="icon" onClick={toggleTheme} className="h-8 w-8" aria-label={isDark ? t("theme.toggleLight") : t("theme.toggleDark")}>
                    {isDark ? <Sun className="h-5 w-5"/> : <Moon className="h-5 w-5"/>}
                </Button>

                {/* Windows-style caption buttons — flush to the right edge */}
                <div className="flex items-stretch -mr-4 ml-1">
                    <button
                        onClick={handleMinimize}
                        onPointerDown={(e) => e.stopPropagation()}
                        className="h-10 w-11 flex items-center justify-center text-foreground/60 hover:text-foreground hover:bg-foreground/10 transition-colors"
                        aria-label="Minimize"
                    >
                        <Minus className="h-3.5 w-3.5" />
                    </button>
                    <button
                        onClick={handleMaximize}
                        onPointerDown={(e) => e.stopPropagation()}
                        className="h-10 w-11 flex items-center justify-center text-foreground/60 hover:text-foreground hover:bg-foreground/10 transition-colors"
                        aria-label="Maximize"
                    >
                        <Square className="h-3 w-3" />
                    </button>
                    <button
                        onClick={handleClose}
                        onPointerDown={(e) => e.stopPropagation()}
                        className="h-10 w-11 flex items-center justify-center text-foreground/60 hover:text-white hover:bg-red-600 transition-colors"
                        aria-label="Close"
                    >
                        <X className="h-3.5 w-3.5" />
                    </button>
                </div>
            </div>
        </header>
    )
}
