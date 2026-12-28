import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Button } from "@/components/ui/button"
import { Play, Square, Loader2, Star, ChevronDown, ExternalLink, Copy, Check, Trash2, TimerReset, InfinityIcon } from "lucide-react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { getGameIconUrl, DEFAULT_GAME_ICON } from "@/lib/game-assets"
import { formatElapsedTime } from "@/lib/format-time"
import { formatDuration } from "@/lib/stats"
import { getWindowsExecutables, STEAM_TARGET } from "@/lib/run-target"
import { useNow } from "@/lib/use-now"

export interface Executable {
    name: string
    os?: string
}

export interface Game {
    id: string
    name: string
    icon_hash?: string | null
    executables?: Executable[] | null
    aliases?: string[] | null
    steam_app_id?: number | null
}

interface GameCardProps {
    game: Game
    isRunning: boolean
    isLoading: boolean
    isFavorite: boolean
    startTime?: number
    /** When auto-stop ends this session; null keeps it running. */
    stopAt?: number | null
    /** Total recorded playtime in ms */
    playtime?: number
    isCustom?: boolean
    onStart: (game: Game, selectedExecutable?: string) => void
    onStop: (gameId: string) => void
    onToggleFavorite: (gameId: string) => void
    onDelete?: (gameId: string) => void
    /** Add minutes to the timer, or null to remove it. */
    onExtend: (gameId: string, minutes: number | null) => void
    onOpenDetails: (game: Game) => void
}

// Only these two read the clock; the rest of the card stays still while a game runs.
function Elapsed({ since }: { since: number }) {
    return <>{formatElapsedTime(Math.max(0, useNow() - since))}</>
}

function Countdown({ startTime, stopAt }: { startTime: number; stopAt: number }) {
    const { t } = useTranslation()
    const now = useNow()
    const progress = Math.min(1, Math.max(0, (now - startTime) / (stopAt - startTime)))
    return (
        <>
            <div className="flex-1 h-1.5 rounded-full bg-muted overflow-hidden">
                <div className="h-full origin-left rounded-full bg-primary" style={{ transform: `scaleX(${progress})` }} />
            </div>
            <span className="text-xs text-muted-foreground whitespace-nowrap tabular-nums">
                {t("timer.left", { time: formatElapsedTime(Math.max(0, stopAt - now)) })}
            </span>
        </>
    )
}

export function GameCard({
    game,
    isRunning,
    isLoading,
    isFavorite,
    startTime,
    stopAt = null,
    playtime = 0,
    isCustom = false,
    onStart,
    onStop,
    onToggleFavorite,
    onDelete,
    onExtend,
    onOpenDetails,
}: GameCardProps) {
    const { t } = useTranslation()
    const [copied, setCopied] = useState(false)

    const win32Executables = getWindowsExecutables(game)
    const hasSteam = game.steam_app_id != null
    const steamOnly = hasSteam && win32Executables.length === 0
    const hasRunOptions = win32Executables.length > 1 || (hasSteam && win32Executables.length > 0)

    const handleCopyId = () => {
        navigator.clipboard.writeText(game.id).then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1500)
        })
    }

    return (
            <div
                className={`flex items-center gap-4 p-3 rounded-lg border transition-colors overflow-hidden max-sm:gap-2 max-sm:p-2 ${
                    isRunning
                        ? "border-green-500/50 bg-green-500/10 hover:bg-green-500/15"
                        : isFavorite
                            ? "border-yellow-500/50 bg-yellow-500/17 hover:bg-yellow-500/25"
                            : "border-border/50 bg-card/50 hover:bg-accent/30"
                }`}
            >
                {/* Game icon — click opens details */}
                <button
                    onClick={() => onOpenDetails(game)}
                    className="relative h-14 w-14 shrink-0 overflow-hidden rounded-md bg-muted/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring group max-sm:h-11 max-sm:w-11"
                    aria-label={t("gameDetails.open", { name: game.name })}
                >
                    <img
                        src={getGameIconUrl(game, 64)}
                        alt={game.name}
                        loading="lazy"
                        decoding="async"
                        className="object-cover w-full h-full"
                        onError={(e) => {
                            ;(e.target as HTMLImageElement).src = DEFAULT_GAME_ICON
                        }}
                    />
                    {isRunning ? (
                        <div className="absolute inset-0 flex items-center justify-center bg-green-500/20">
                            <div className="w-3 h-3 bg-green-500 rounded-full" />
                        </div>
                    ) : (
                        <div className="absolute inset-0 flex items-center justify-center bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity">
                            <ExternalLink className="h-4 w-4 text-white" />
                        </div>
                    )}
                </button>

                <div className="flex-1 min-w-0 overflow-hidden">
                    <div className="flex items-center gap-2 min-w-0">
                        {/* Game name — click opens details */}
                        <button
                            onClick={() => onOpenDetails(game)}
                            className="font-medium text-foreground truncate min-w-0 text-left hover:underline focus:outline-none focus-visible:underline max-sm:text-sm"
                            aria-label={t("gameDetails.open", { name: game.name })}
                        >
                            {game.name}
                        </button>
                        {isCustom && (
                            <span className="text-[10px] px-1.5 py-0.5 rounded border border-border text-muted-foreground font-medium whitespace-nowrap shrink-0">
                                {t("gameCard.custom")}
                            </span>
                        )}
                        {steamOnly && (
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <span className="text-[10px] px-1.5 py-0.5 rounded border border-border text-muted-foreground font-medium whitespace-nowrap shrink-0">
                                        Steam
                                    </span>
                                </TooltipTrigger>
                                <TooltipContent side="top">{t("gameCard.steamOnly")}</TooltipContent>
                            </Tooltip>
                        )}
                        {isRunning && startTime != null && (
                            <span className="tabular-nums text-xs px-1.5 py-0.5 rounded bg-green-500/20 text-green-500 font-medium whitespace-nowrap shrink-0 max-sm:text-[10px] max-sm:px-1">
                                <Elapsed since={startTime} />
                            </span>
                        )}
                    </div>

                    {/* ID row with copy button */}
                    <div className="flex items-center gap-1 group/id">
                        <span className="text-xs text-muted-foreground font-mono truncate">
                            {t("gameCard.id")}: {game.id}
                        </span>
                        <Tooltip>
                            <TooltipTrigger asChild>
                                <button
                                    onClick={handleCopyId}
                                    className="opacity-0 group-hover/id:opacity-100 transition-opacity p-0.5 rounded text-muted-foreground hover:text-foreground focus:outline-none focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-ring"
                                    aria-label={t("gameCard.copyId")}
                                >
                                    {copied
                                        ? <Check className="h-3 w-3 text-green-500" />
                                        : <Copy className="h-3 w-3" />
                                    }
                                </button>
                            </TooltipTrigger>
                            <TooltipContent side="top">
                                {copied ? t("gameCard.copied") : t("gameCard.copyId")}
                            </TooltipContent>
                        </Tooltip>
                        {playtime >= 60_000 && !isRunning && (
                            <span className="ml-1 text-xs text-muted-foreground whitespace-nowrap">
                                {t("gameCard.played", { time: formatDuration(playtime) })}
                            </span>
                        )}
                    </div>

                    {isRunning && (
                        <div className="mt-1.5 flex items-center gap-2">
                            {stopAt != null && startTime != null ? (
                                <>
                                    <Countdown startTime={startTime} stopAt={stopAt} />
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <button
                                                onClick={() => onExtend(game.id, 15)}
                                                className="flex h-6 items-center gap-1 rounded px-1.5 text-xs font-medium hover:bg-foreground/10 focus-visible:outline-2 focus-visible:outline-primary"
                                                aria-label={t("timer.extend")}
                                            >
                                                <TimerReset className="h-3.5 w-3.5" />+15
                                            </button>
                                        </TooltipTrigger>
                                        <TooltipContent side="top">{t("timer.extend")}</TooltipContent>
                                    </Tooltip>
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <button
                                                onClick={() => onExtend(game.id, null)}
                                                className="flex h-6 w-6 items-center justify-center rounded hover:bg-foreground/10 focus-visible:outline-2 focus-visible:outline-primary"
                                                aria-label={t("timer.keep")}
                                            >
                                                <InfinityIcon className="h-3.5 w-3.5" />
                                            </button>
                                        </TooltipTrigger>
                                        <TooltipContent side="top">{t("timer.keep")}</TooltipContent>
                                    </Tooltip>
                                </>
                            ) : (
                                <span className="text-xs text-muted-foreground">{t("timer.untilStopped")}</span>
                            )}
                        </div>
                    )}
                </div>

                <div className="flex shrink-0">
                    {isCustom && (
                        <Tooltip>
                            <TooltipTrigger asChild>
                                <Button
                                    size="icon"
                                    variant="ghost"
                                    className="h-8 w-8 text-muted-foreground hover:text-destructive"
                                    onClick={() => onDelete?.(game.id)}
                                    aria-label={`${t("gameCard.deleteCustom")}: ${game.name}`}
                                >
                                    <Trash2 className="h-4 w-4" />
                                </Button>
                            </TooltipTrigger>
                            <TooltipContent side="top">{t("gameCard.deleteCustom")}</TooltipContent>
                        </Tooltip>
                    )}
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <Button
                                size="icon"
                                variant="ghost"
                                className="h-8 w-8"
                                onClick={() => onToggleFavorite(game.id)}
                                aria-label={t(isFavorite ? "favorites.remove" : "favorites.add")}
                                aria-pressed={isFavorite}
                            >
                                <Star
                                    className={`h-4 w-4 transition-colors ${
                                        isFavorite
                                            ? "fill-yellow-500 text-yellow-500"
                                            : "text-muted-foreground hover:text-yellow-500"
                                    }`}
                                />
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent side="top">{t(isFavorite ? "favorites.remove" : "favorites.add")}</TooltipContent>
                    </Tooltip>
                </div>

                <div className="flex shrink-0">
                    <Button
                        size="sm"
                        onClick={() => isRunning ? onStop(game.id) : onStart(game)}
                        className={`shrink-0 ${!isRunning && hasRunOptions ? "rounded-r-none" : ""}`}
                        variant={isRunning ? "destructive" : "default"}
                        disabled={isLoading}
                        aria-label={isRunning ? `${t("actions.stop")} ${game.name}` : `${t("actions.run")} ${game.name}`}
                    >
                        {isLoading ? (
                            <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
                        ) : isRunning ? (
                            <Square className="h-4 w-4 mr-1.5" />
                        ) : (
                            <Play className="h-4 w-4 mr-1.5" />
                        )}
                        {isRunning ? t("actions.stop") : t("actions.run")}
                    </Button>
                    {!isRunning && hasRunOptions && (
                        <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                                <Button
                                    size="sm"
                                    variant="default"
                                    className="rounded-l-none border-l border-l-primary-foreground/20 px-1.5"
                                    disabled={isLoading}
                                    aria-label={t("gameCard.selectExecutable")}
                                >
                                    <ChevronDown className="h-4 w-4" />
                                </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="max-h-60 overflow-y-auto">
                                {win32Executables.map((exe, idx) => (
                                    <DropdownMenuItem
                                        key={idx}
                                        onClick={() => onStart(game, exe.name)}
                                        className="text-xs font-mono cursor-pointer"
                                    >
                                        {exe.name}
                                    </DropdownMenuItem>
                                ))}
                                {hasSteam && (
                                    <DropdownMenuItem
                                        onClick={() => onStart(game, STEAM_TARGET)}
                                        className="text-xs cursor-pointer"
                                    >
                                        {t("gameCard.runViaSteam")}
                                    </DropdownMenuItem>
                                )}
                            </DropdownMenuContent>
                        </DropdownMenu>
                    )}
                </div>
            </div>
    )
}
