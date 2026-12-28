import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { getCurrentWindow } from "@tauri-apps/api/window"
import { Button } from "@/components/ui/button"
import { getGameIconUrl, DEFAULT_GAME_ICON } from "@/lib/game-assets"
import { formatElapsedTime } from "@/lib/format-time"
import { useNow } from "@/lib/use-now"
import type { RunningSession } from "@/types/sessions"

function Elapsed({ since }: { since: number }) {
    return <>{formatElapsedTime(Math.max(0, useNow() - since))}</>
}

/** Mini always-on-top window shown while games run. */
export function SlavePopupPage() {
    const { t } = useTranslation()
    const [sessions, setSessions] = useState<RunningSession[]>([])

    useEffect(() => {
        const unlisten = listen<RunningSession[]>("sessions-changed", (e) => setSessions(e.payload))
        invoke<RunningSession[]>("get_running_sessions").then(setSessions).catch(console.error)
        return () => {
            unlisten.then((fn) => fn()).catch(console.error)
        }
    }, [])

    // Newest first: the game you just started is the one you want to see
    const active: RunningSession | undefined = sessions[sessions.length - 1]
    const others = sessions.length - 1

    return (
        <div className="h-screen w-screen bg-background/95 border border-border/60 rounded-2xl p-3 text-foreground select-none">
            <div className="flex items-center justify-between mb-2" data-tauri-drag-region>
                <p className="text-xs font-semibold text-muted-foreground pointer-events-none">{t("popup.title")}</p>
                {others > 0 && <span className="text-xs text-muted-foreground pointer-events-none">{t("popup.more", { count: others })}</span>}
            </div>

            <div className="flex items-center gap-3 rounded-2xl border border-border/60 bg-card/70 p-2.5 mb-3">
                <img
                    src={active ? getGameIconUrl({ id: active.game_id, icon_hash: active.icon_hash }, 64) : DEFAULT_GAME_ICON}
                    alt=""
                    className="h-10 w-10 rounded-xl object-cover bg-muted"
                    onError={(e) => { e.currentTarget.src = DEFAULT_GAME_ICON }}
                />
                <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold truncate">{active?.name ?? t("taskManager.noGames")}</p>
                    {active && (
                        <p className="text-xs text-muted-foreground tabular-nums">
                            <Elapsed since={active.started_at} />
                        </p>
                    )}
                </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
                <Button size="sm" variant="secondary" onClick={() => getCurrentWindow().minimize().catch(console.error)}>
                    {t("popup.minimize")}
                </Button>
                <Button
                    size="sm"
                    variant="destructive"
                    disabled={!active}
                    onClick={() => active && invoke("stop_game", { gameId: active.game_id }).catch(console.error)}
                >
                    {t("actions.stop")}
                </Button>
            </div>
        </div>
    )
}
