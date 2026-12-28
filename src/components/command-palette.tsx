import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { Search } from "lucide-react"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"

export interface PaletteItem {
    id: string
    group: string
    label: string
    icon: ReactNode
    /** Right-aligned text: what Enter does, or a shortcut. */
    hint?: string
    run: () => void
}

interface CommandPaletteProps {
    open: boolean
    onOpenChange: (open: boolean) => void
    /** Items for a query, grouped and in display order. */
    getItems: (query: string) => PaletteItem[]
}

export function CommandPalette(props: CommandPaletteProps) {
    const { t } = useTranslation()
    return (
        <Dialog open={props.open} onOpenChange={props.onOpenChange}>
            <DialogContent
                className="top-[12%] translate-y-0 max-w-[min(34rem,calc(100vw-2rem))] p-0 gap-0 overflow-hidden [&>button:last-child]:hidden"
                aria-describedby={undefined}
            >
                <DialogTitle className="sr-only">{t("palette.title")}</DialogTitle>
                {/* Mounted per opening, so the query always starts empty. */}
                <PaletteBody {...props} />
            </DialogContent>
        </Dialog>
    )
}

function PaletteBody({ onOpenChange, getItems }: CommandPaletteProps) {
    const { t } = useTranslation()
    const [query, setQuery] = useState("")
    const [selected, setSelected] = useState(0)
    const listRef = useRef<HTMLDivElement>(null)
    const items = useMemo(() => getItems(query), [getItems, query])
    const active = Math.min(selected, items.length - 1)

    useEffect(() => {
        listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" })
    }, [active, items])

    const choose = (item: PaletteItem | undefined) => {
        if (!item) return
        onOpenChange(false)
        item.run()
    }

    const onKeyDown = (e: React.KeyboardEvent) => {
        if (e.nativeEvent.isComposing) return
        const last = items.length - 1
        const moves: Record<string, number> = {
            ArrowDown: active >= last ? 0 : active + 1,
            ArrowUp: active <= 0 ? last : active - 1,
        }
        if (e.key in moves) {
            e.preventDefault()
            setSelected(Math.max(0, moves[e.key]))
        } else if (e.key === "Enter") {
            e.preventDefault()
            choose(items[active])
        }
    }

    return (
        <div onKeyDown={onKeyDown}>
            <div className="flex items-center gap-3 border-b border-border px-4">
                <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
                <input
                    autoFocus
                    value={query}
                    onChange={(e) => {
                        setQuery(e.target.value)
                        setSelected(0)
                    }}
                    placeholder={t("palette.placeholder")}
                    className="h-12 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
                    role="combobox"
                    aria-expanded="true"
                    aria-controls="palette-list"
                    aria-activedescendant={items[active] ? `palette-${items[active].id}` : undefined}
                    aria-label={t("palette.placeholder")}
                />
            </div>
            <div ref={listRef} id="palette-list" role="listbox" aria-label={t("palette.title")} className="max-h-[min(24rem,55vh)] overflow-y-auto p-2">
                {items.length === 0 && (
                    <p className="py-8 text-center text-sm text-muted-foreground">{t("palette.empty")}</p>
                )}
                {items.map((item, i) => (
                    <div key={item.id} role="presentation">
                        {item.group !== items[i - 1]?.group && (
                            <p className="px-2 pb-1 pt-2 text-xs font-medium text-muted-foreground">{item.group}</p>
                        )}
                        <div
                            id={`palette-${item.id}`}
                            role="option"
                            aria-selected={i === active}
                            onMouseMove={() => i !== active && setSelected(i)}
                            onClick={() => choose(item)}
                            className={`flex cursor-pointer items-center gap-3 rounded-md px-2 py-1.5 text-sm ${i === active ? "bg-primary text-primary-foreground" : "text-foreground"}`}
                        >
                            <span className="flex h-6 w-6 shrink-0 items-center justify-center">{item.icon}</span>
                            <span className="flex-1 truncate">{item.label}</span>
                            {item.hint && <span className="shrink-0 text-xs opacity-70">{item.hint}</span>}
                        </div>
                    </div>
                ))}
            </div>
            <p className="border-t border-border px-4 py-2 text-xs text-muted-foreground">{t("palette.footer")}</p>
        </div>
    )
}
