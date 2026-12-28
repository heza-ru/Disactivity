import { useState, useEffect, useCallback } from "react"
import { useTranslation } from "react-i18next"
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NumberInput } from "@/components/number-input"
import type { RunningSession } from "@/types/sessions"
import { ScrollArea } from "@/components/ui/scroll-area"
import { toast } from "sonner"
import {
    Wifi, WifiOff, Square, User, Music2, Code2,
    RefreshCw, Copy, CheckCircle2, Loader2, Smartphone
} from "lucide-react"
import type { PresenceProfile } from "@/types/schedules"
import type { NowPlaying, IdeActivity } from "@/types/schedules"

interface RemoteServerInfo {
    port: number
    addresses: string[]
    pin_required: boolean
    pin: string | null
    running: boolean
}

interface RemoteStatus {
    sessions: RunningSession[]
    custom_presence_active: boolean
    schedule_active: boolean
    now_playing: NowPlaying | null
    ide_activity: IdeActivity | null
}

export function RemotePage() {
    const { t } = useTranslation()
    const [serverInfo, setServerInfo] = useState<RemoteServerInfo | null>(null)
    const [enabled, setEnabled] = useState(false)
    const [pin, setPin] = useState("")
    const [port, setPort] = useState(7523)
    const [loading, setLoading] = useState(false)
    const [copied, setCopied] = useState<string | null>(null)

    useEffect(() => {
        invoke<RemoteServerInfo>("get_remote_server_info")
            .then((info) => {
                setServerInfo(info)
                setEnabled(info.running)
                setPort(info.port)
                setPin(info.pin ?? "")
            })
            .catch(console.error)
    }, [])

    const handleToggle = async () => {
        setLoading(true)
        try {
            const info = await invoke<RemoteServerInfo>("set_remote_server", {
                enabled: !enabled,
                port,
                pin: pin.trim() || null,
            })
            setServerInfo(info)
            setEnabled(info.running)
            toast.success(info.running ? t("remote.started") : t("remote.stopped"))
        } catch (err) {
            toast.error(`${err}`)
        } finally {
            setLoading(false)
        }
    }

    const copyAddress = async (addr: string) => {
        // `?pin=` works in the phone browser; custom `x-pin` headers cannot be set from a link tap
        const query = serverInfo?.pin ? `?${new URLSearchParams({ pin: serverInfo.pin })}` : ""
        try {
            await navigator.clipboard.writeText(`http://${addr}/${query}`)
            setCopied(addr)
            setTimeout(() => setCopied(null), 2000)
        } catch (err) {
            toast.error(`${err}`)
        }
    }

    return (
        <ScrollArea className="flex-1 mt-20">
            <main className="mx-auto max-w-xl px-6 py-8 pb-12 space-y-6">
                <div>
                    <h1 className="text-xl font-bold text-foreground flex items-center gap-2">
                        <Smartphone className="h-5 w-5" />
                        {t("remote.title")}
                    </h1>
                    <p className="text-sm text-muted-foreground mt-1">{t("remote.description")}</p>
                </div>

                {/* Server toggle */}
                <section className="rounded-2xl border border-border/60 bg-card/60 p-4 space-y-4 shadow-sm">
                    <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                            {enabled
                                ? <Wifi className="h-4 w-4 text-green-500" />
                                : <WifiOff className="h-4 w-4 text-muted-foreground" />}
                            <span className="text-sm font-medium">
                                {enabled ? t("remote.running") : t("remote.stopped")}
                            </span>
                        </div>
                        <Button size="sm" onClick={handleToggle} disabled={loading} className="gap-1.5">
                            {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                            {enabled ? t("remote.disable") : t("remote.enable")}
                        </Button>
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                        <div>
                            <label htmlFor="remote-port" className="text-xs text-muted-foreground">{t("remote.port")}</label>
                            <NumberInput
                                id="remote-port"
                                value={port}
                                onCommit={setPort}
                                disabled={enabled}
                                className="h-9 text-xs mt-1 rounded-2xl"
                                min={1024}
                                max={65535}
                            />
                        </div>
                        <div>
                            <label htmlFor="remote-pin" className="text-xs text-muted-foreground">{t("remote.pin")}</label>
                            <Input
                                id="remote-pin"
                                type="password"
                                placeholder={t("remote.pinPlaceholder")}
                                value={pin}
                                onChange={(e) => setPin(e.target.value)}
                                disabled={enabled}
                                className="h-9 text-xs mt-1 rounded-2xl"
                                maxLength={8}
                            />
                        </div>
                    </div>
                    {!pin.trim() && <p className="text-xs text-muted-foreground">{t("remote.noPin")}</p>}
                </section>

                {/* Connection addresses */}
                {enabled && serverInfo && serverInfo.addresses.length > 0 && (
                    <section className="rounded-2xl border border-border/60 bg-card/60 p-4 space-y-3 shadow-sm">
                        <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                            {t("remote.connectFrom")}
                        </p>
                        {serverInfo.addresses.map((addr) => (
                            <div key={addr} className="flex items-center gap-2 rounded-2xl bg-muted/40 border border-border/50 px-3 py-2">
                                <code className="flex-1 text-sm font-mono">http://{addr}</code>
                                <Button
                                    variant="ghost"
                                    size="icon"
                                    className="h-8 w-8 shrink-0"
                                    onClick={() => copyAddress(addr)}
                                    aria-label={`${t("remote.copy")} http://${addr}`}
                                >
                                    {copied === addr ? <CheckCircle2 className="h-3.5 w-3.5 text-green-500" /> : <Copy className="h-3.5 w-3.5" />}
                                </Button>
                            </div>
                        ))}
                        <p className="text-xs text-muted-foreground">{t("remote.connectHint")}</p>
                    </section>
                )}

                {/* What the phone sees */}
                {enabled && <RemoteControlPanel />}
            </main>
        </ScrollArea>
    )
}

// Asks the app directly; the web server is only for other devices.
function RemoteControlPanel() {
    const { t } = useTranslation()
    const [status, setStatus] = useState<RemoteStatus | null>(null)
    const [profiles, setProfiles] = useState<PresenceProfile[]>([])

    const refresh = useCallback(() => {
        invoke<RemoteStatus>("get_remote_status").then(setStatus).catch(console.error)
        invoke<PresenceProfile[]>("get_profiles").then(setProfiles).catch(console.error)
    }, [])

    useEffect(() => {
        refresh()
        const unlisten = ["sessions-changed", "presence-changed"].map((event) => listen(event, refresh))
        return () => unlisten.forEach((u) => u.then((fn) => fn()).catch(console.error))
    }, [refresh])

    // The matching event refreshes the panel afterwards
    const run = (command: string, args?: Record<string, unknown>) =>
        invoke(command, args).catch((err) => toast.error(`${err}`))

    return (
        <section className="rounded-2xl border border-border/60 bg-card/60 divide-y divide-border/60 shadow-sm">
            {/* Running games */}
            <div className="px-4 py-3">
                <div className="flex items-center justify-between mb-2">
                    <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{t("taskManager.title")}</p>
                    <Button variant="ghost" size="icon" className="h-7 w-7" onClick={refresh} aria-label={t("actions.refresh")}>
                        <RefreshCw className="h-3 w-3" />
                    </Button>
                </div>
                {!status?.sessions.length
                    ? <p className="text-xs text-muted-foreground">{t("taskManager.noGames")}</p>
                    : <div className="space-y-1.5">
                        {status.sessions.map((s) => (
                            <div key={s.game_id} className="flex items-center justify-between rounded-2xl bg-muted/40 border border-border/50 px-3 py-2">
                                <div className="flex min-w-0 items-center gap-2">
                                    <span className="h-1.5 shrink-0 w-1.5 rounded-full bg-green-500" />
                                    <span className="text-sm truncate">{s.name}</span>
                                </div>
                                <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0 text-destructive" onClick={() => run("stop_game", { gameId: s.game_id })} aria-label={`${t("actions.stop")} ${s.name}`}>
                                    <Square className="h-3 w-3 fill-current" />
                                </Button>
                            </div>
                        ))}
                    </div>
                }
            </div>

            {/* Presence profiles */}
            <div className="px-4 py-3">
                <div className="flex items-center justify-between mb-2">
                    <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{t("schedules.title")}</p>
                    {status?.custom_presence_active && (
                        <Button variant="ghost" size="sm" className="h-6 text-xs text-destructive" onClick={() => run("clear_custom_presence")}>
                            {t("customPresence.deactivate")}
                        </Button>
                    )}
                </div>
                {profiles.length === 0
                    ? <p className="text-xs text-muted-foreground">{t("schedules.noProfiles")}</p>
                    : <div className="flex flex-wrap gap-1.5">
                        {profiles.map((p) => (
                            <Button
                                key={p.id}
                                variant="outline"
                                size="xs"
                                onClick={() => run("set_custom_presence", { clientId: p.client_id, details: p.details, stateText: p.state_text })}
                                className="rounded-4xl bg-input/20 border-border/70 hover:bg-primary/10"
                            >
                                <User className="h-3 w-3 mr-1 opacity-60" />
                                {p.name}
                            </Button>
                        ))}
                    </div>
                }
            </div>

            {/* Now playing / IDE */}
            {(status?.now_playing || status?.ide_activity) && (
                <div className="px-4 py-3 space-y-1.5">
                    {status.now_playing && (
                        <div className="flex items-center gap-2 text-xs text-muted-foreground">
                            <Music2 className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate">
                                {status.now_playing.artist ? `${status.now_playing.artist} — ` : ""}
                                {status.now_playing.title}
                            </span>
                            <span className="shrink-0 text-[10px] px-2 py-0.5 rounded-4xl bg-muted/70 border border-border/50">{status.now_playing.source}</span>
                        </div>
                    )}
                    {status.ide_activity && (
                        <div className="flex items-center gap-2 text-xs text-muted-foreground">
                            <Code2 className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate">
                                {status.ide_activity.file ?? status.ide_activity.editor}
                                {status.ide_activity.project ? ` · ${status.ide_activity.project}` : ""}
                            </span>
                        </div>
                    )}
                </div>
            )}
        </section>
    )
}
