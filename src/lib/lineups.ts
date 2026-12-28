/** A lineup is a named set of games that starts with one click. */
export interface Lineup {
    id: string
    name: string
    gameIds: string[]
}

const KEY = "disactivity_lineups"

function isLineup(v: unknown): v is Lineup {
    const l = v as Lineup
    return !!l && typeof l.id === "string" && typeof l.name === "string"
        && Array.isArray(l.gameIds) && l.gameIds.every((id) => typeof id === "string")
}

export function loadLineups(): Lineup[] {
    try {
        const data: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]")
        return Array.isArray(data) ? data.filter(isLineup) : []
    } catch {
        return []
    }
}

export function saveLineups(lineups: Lineup[]): void {
    localStorage.setItem(KEY, JSON.stringify(lineups))
}

export function createLineup(name: string, gameIds: Iterable<string>): Lineup {
    return { id: crypto.randomUUID(), name: name.trim(), gameIds: [...new Set(gameIds)] }
}
