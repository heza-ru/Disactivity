import { useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { BarChart3, Check, Lock, Play, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { Game } from "@/components/game-card"
import { DEFAULT_GAME_ICON, getGameIconUrl } from "@/lib/game-assets"
import { computeStats, formatDuration, getMilestones, type DayTotal, type SessionRecord } from "@/lib/stats"

interface ActivityPageProps {
    history: SessionRecord[]
    gamesById: Map<string, Game>
    runningGames: Set<string>
    onStartGame: (game: Game) => void
    onClear: () => void
    onBrowse: () => void
}

function DayChart({ days }: { days: DayTotal[] }) {
    const { t, i18n } = useTranslation()
    const max = Math.max(...days.map((d) => d.ms), 60_000)
    const full = new Intl.DateTimeFormat(i18n.language, { weekday: "long", day: "numeric", month: "long" })
    const short = new Intl.DateTimeFormat(i18n.language, { day: "numeric" })
    return (
        <figure>
            <figcaption className="mb-3 flex items-baseline justify-between text-sm">
                <span className="font-semibold">{t("activity.lastDays", { count: days.length })}</span>
                <span className="text-xs text-muted-foreground">{t("activity.busiest", { time: formatDuration(Math.max(...days.map((d) => d.ms))) })}</span>
            </figcaption>
            <div className="flex h-32 items-stretch border-b border-border" aria-hidden="true">
                {days.map((d) => (
                    <Tooltip key={d.day}>
                        <TooltipTrigger asChild>
                            {/* The whole column is the hover target, not just the bar */}
                            <div className="flex flex-1 items-end justify-center rounded-t-sm hover:bg-accent">
                                <div
                                    className="w-full max-w-6 mx-0.5 rounded-t-[4px] bg-primary"
                                    style={{ height: d.ms > 0 ? `max(3px, ${(d.ms / max) * 100}%)` : 0 }}
                                />
                            </div>
                        </TooltipTrigger>
                        <TooltipContent>{full.format(d.day)}: {formatDuration(d.ms)}</TooltipContent>
                    </Tooltip>
                ))}
            </div>
            <div className="mt-1 flex text-xs text-muted-foreground tabular-nums" aria-hidden="true">
                {days.map((d) => <span key={d.day} className="flex-1 text-center">{short.format(d.day)}</span>)}
            </div>
            <table className="sr-only">
                <tbody>
                    {days.map((d) => <tr key={d.day}><th scope="row">{full.format(d.day)}</th><td>{formatDuration(d.ms)}</td></tr>)}
                </tbody>
            </table>
        </figure>
    )
}

export function ActivityPage({ history, gamesById, runningGames, onStartGame, onClear, onBrowse }: ActivityPageProps) {
    const { t } = useTranslation()
    const [confirmClear, setConfirmClear] = useState(false)
    const stats = useMemo(() => computeStats(history, Date.now()), [history])
    const milestones = useMemo(() => getMilestones(stats), [stats])

    if (history.length === 0) {
        return (
            <div className="flex-1 mt-20 flex flex-col items-center justify-center gap-3 px-8 text-center">
                <BarChart3 className="h-10 w-10 text-muted-foreground" />
                <h1 className="text-lg font-semibold">{t("activity.emptyTitle")}</h1>
                <p className="max-w-sm text-sm text-muted-foreground">{t("activity.emptyDesc")}</p>
                <Button onClick={onBrowse}>{t("activity.browse")}</Button>
            </div>
        )
    }

    const figures = [
        [t("activity.total"), formatDuration(stats.totalMs)],
        [t("activity.streak"), t("activity.days", { count: stats.currentStreak })],
        [t("activity.sessions"), String(stats.sessions)],
        [t("activity.games"), String(stats.uniqueGames)],
    ]
    const top = stats.topGames.slice(0, 5)

    return (
        <ScrollArea className="flex-1 mt-20">
            <main className="mx-auto max-w-2xl space-y-8 px-6 py-8">
                <div className="flex items-start justify-between gap-4">
                    <div>
                        <h1 className="text-xl font-bold">{t("nav.activity")}</h1>
                        <p className="mt-1 text-sm text-muted-foreground">{t("activity.description")}</p>
                    </div>
                    <Button variant="ghost" size="sm" onClick={() => setConfirmClear(true)}>
                        <Trash2 className="h-3.5 w-3.5 mr-1.5" />
                        {t("activity.clear")}
                    </Button>
                </div>

                <dl className="grid grid-cols-4 gap-4">
                    {figures.map(([label, value]) => (
                        <div key={label} className="flex flex-col-reverse justify-end">
                            <dt className="text-xs text-muted-foreground">{label}</dt>
                            <dd className="text-2xl font-semibold">{value}</dd>
                        </div>
                    ))}
                </dl>

                <DayChart days={stats.days} />

                <section>
                    <h2 className="mb-2 text-sm font-semibold">{t("activity.topGames")}</h2>
                    <ol className="space-y-1">
                        {top.map((g) => {
                            const game = gamesById.get(g.id)
                            return (
                                <li key={g.id} className="flex items-center gap-3 py-1.5">
                                    <img
                                        src={getGameIconUrl(g, 64)}
                                        alt=""
                                        className="h-9 w-9 rounded-md bg-muted object-cover"
                                        onError={(e) => { e.currentTarget.src = DEFAULT_GAME_ICON }}
                                    />
                                    <div className="min-w-0 flex-1">
                                        <div className="flex justify-between gap-3 text-sm">
                                            <span className="truncate font-medium">{g.name}</span>
                                            <span className="shrink-0 text-muted-foreground tabular-nums">{formatDuration(g.ms)}</span>
                                        </div>
                                        <div className="mt-1.5 h-1.5 rounded-full bg-primary" style={{ width: `${Math.max(1, (g.ms / top[0].ms) * 100)}%` }} />
                                    </div>
                                    <Button
                                        size="icon"
                                        variant="ghost"
                                        className="h-8 w-8"
                                        disabled={!game || runningGames.has(g.id)}
                                        onClick={() => game && onStartGame(game)}
                                        aria-label={`${t("actions.run")} ${g.name}`}
                                    >
                                        <Play className="h-4 w-4" />
                                    </Button>
                                </li>
                            )
                        })}
                    </ol>
                </section>

                <section>
                    <h2 className="mb-3 text-sm font-semibold">
                        {t("activity.milestones", { done: milestones.filter((m) => m.value >= m.goal).length, total: milestones.length })}
                    </h2>
                    <ul className="grid grid-cols-2 gap-x-6 gap-y-3">
                        {milestones.map((m) => {
                            const done = m.value >= m.goal
                            return (
                                <li key={m.id} className="flex items-center gap-3">
                                    <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${done ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"}`}>
                                        {done ? <Check className="h-4 w-4" /> : <Lock className="h-3.5 w-3.5" />}
                                    </span>
                                    <div className="min-w-0">
                                        <p className={`text-sm font-medium ${done ? "" : "text-muted-foreground"}`}>{t(`milestones.${m.id}.name`)}</p>
                                        <p className="text-xs text-muted-foreground">
                                            {t(`milestones.${m.id}.desc`)}
                                            {!done && m.goal > 1 && ` (${Math.floor(m.value)}/${m.goal})`}
                                        </p>
                                    </div>
                                </li>
                            )
                        })}
                    </ul>
                </section>
            </main>
            <Dialog open={confirmClear} onOpenChange={setConfirmClear}>
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle>{t("activity.clearTitle")}</DialogTitle>
                        <DialogDescription>{t("activity.clearDesc")}</DialogDescription>
                    </DialogHeader>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setConfirmClear(false)}>{t("settings.cancel")}</Button>
                        <Button variant="destructive" onClick={() => { setConfirmClear(false); onClear() }}>{t("activity.clear")}</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </ScrollArea>
    )
}
