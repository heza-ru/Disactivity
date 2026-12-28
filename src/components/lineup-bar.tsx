import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Layers, Play, Plus, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import type { Lineup } from "@/lib/lineups"

interface LineupBarProps {
    lineups: Lineup[]
    runningNames: string[]
    onLaunch: (lineup: Lineup) => void
    onSave: (name: string) => void
    onDelete: (id: string) => void
}

/** Saved sets of games. Appears once there is something to save or launch. */
export function LineupBar({ lineups, runningNames, onLaunch, onSave, onDelete }: LineupBarProps) {
    const { t } = useTranslation()
    const [open, setOpen] = useState(false)
    const [name, setName] = useState("")
    const canSave = runningNames.length > 0
    if (lineups.length === 0 && !canSave) return null

    const save = () => {
        if (!name.trim()) return
        onSave(name)
        setName("")
        setOpen(false)
    }

    return (
        <section className="mb-5" aria-label={t("lineups.title")}>
            <div className="flex flex-wrap items-center gap-2">
                <span className="flex items-center gap-1.5 text-sm font-semibold">
                    <Layers className="h-4 w-4 text-muted-foreground" />
                    {t("lineups.title")}
                </span>
                {lineups.map((l) => (
                    <span key={l.id} className="group flex items-center rounded-md border border-border bg-card">
                        <button
                            onClick={() => onLaunch(l)}
                            className="flex h-8 items-center gap-1.5 rounded-l-md pl-2.5 pr-2 text-sm hover:bg-accent focus-visible:outline-2 focus-visible:outline-primary"
                            aria-label={t("lineups.launch", { name: l.name })}
                        >
                            <Play className="h-3.5 w-3.5 text-primary" />
                            <span className="max-w-40 truncate">{l.name}</span>
                            <span className="text-xs text-muted-foreground">{l.gameIds.length}</span>
                        </button>
                        <button
                            onClick={() => onDelete(l.id)}
                            className="flex h-8 w-7 items-center justify-center rounded-r-md text-muted-foreground hover:bg-accent hover:text-destructive focus-visible:outline-2 focus-visible:outline-primary"
                            aria-label={t("lineups.delete", { name: l.name })}
                        >
                            <Trash2 className="h-3.5 w-3.5" />
                        </button>
                    </span>
                ))}
                {canSave && (
                    <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
                        <Plus className="h-3.5 w-3.5 mr-1" />
                        {t("lineups.saveRunning")}
                    </Button>
                )}
            </div>
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle>{t("lineups.saveRunning")}</DialogTitle>
                        <DialogDescription>{t("lineups.saveDesc", { games: runningNames.join(", ") })}</DialogDescription>
                    </DialogHeader>
                    <Input
                        autoFocus
                        value={name}
                        maxLength={40}
                        onChange={(e) => setName(e.target.value)}
                        onKeyDown={(e) => e.key === "Enter" && save()}
                        placeholder={t("lineups.namePlaceholder")}
                        aria-label={t("lineups.namePlaceholder")}
                    />
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setOpen(false)}>{t("settings.cancel")}</Button>
                        <Button onClick={save} disabled={!name.trim()}>{t("lineups.save")}</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </section>
    )
}
