import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { useVirtualizer } from "@tanstack/react-virtual"
import type { Game } from "@/components/game-card"

interface VirtualGameListProps {
    games: readonly Game[]
    /** The page's scrolling element; the list has no scrollbar of its own. */
    viewport: HTMLElement | null
    renderItem: (game: Game) => ReactNode
}

/** Height of a card that is not running, including the gap below it. */
const ROW_HEIGHT = 86

export function VirtualGameList({ games, viewport, renderItem }: VirtualGameListProps) {
    "use no memo" // the virtualizer returns new values from the same object
    const listRef = useRef<HTMLDivElement>(null)
    /** Distance from the top of the page, which moves as sections above load or close. */
    const [offset, setOffset] = useState(0)

    useLayoutEffect(() => {
        const content = viewport?.firstElementChild
        if (!viewport || !content) return
        const measure = () => {
            const list = listRef.current
            if (!list) return
            setOffset(Math.round(list.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop))
        }
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(content)
        return () => observer.disconnect()
    }, [viewport])

    const virtualizer = useVirtualizer({
        count: games.length,
        getScrollElement: () => viewport,
        getItemKey: (i) => games[i].id,
        estimateSize: () => ROW_HEIGHT,
        scrollMargin: offset,
        overscan: 4,
    })

    return (
        <div ref={listRef} className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((v) => (
                <div
                    key={v.key}
                    data-index={v.index}
                    ref={virtualizer.measureElement}
                    className="absolute top-0 left-0 w-full pb-1"
                    style={{ transform: `translateY(${v.start - offset}px)` }}
                >
                    {renderItem(games[v.index])}
                </div>
            ))}
        </div>
    )
}
