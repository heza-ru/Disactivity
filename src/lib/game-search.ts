import type { Game } from "@/components/game-card"
import { getWindowsExecutables } from "@/lib/run-target"

export type GameFilter = "all" | "running" | "favorites" | "custom" | "steam"
export type GameSort = "default" | "name" | "mostPlayed"

export interface IndexedGame {
    game: Game
    name: string
    /** Name without punctuation, so "counter strike" finds "Counter-Strike". */
    plain: string
    aliases: string[]
}

const strip = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, " ").trim()

/** Lowercase everything once; the catalogue has 20k+ entries. */
export function buildSearchIndex(games: readonly Game[]): IndexedGame[] {
    return games.map((game) => {
        const name = game.name.toLowerCase()
        return { game, name, plain: strip(name), aliases: (game.aliases ?? []).map((a) => a.toLowerCase()) }
    })
}

const indexes = new WeakMap<readonly Game[], IndexedGame[]>()

/** The index for a list, built at the first search instead of at startup. */
export function getSearchIndex(games: readonly Game[]): IndexedGame[] {
    let index = indexes.get(games)
    if (!index) indexes.set(games, (index = buildSearchIndex(games)))
    return index
}

/** Comma separates alternatives: "doom, quake" finds both. */
export function parseSearchTerms(query: string): string[] {
    return query.toLowerCase().split(",").map((s) => s.trim()).filter(Boolean)
}

/** Lower is better; null means no match. */
function scoreTerm(entry: IndexedGame, term: string): number | null {
    const plainTerm = strip(term)
    if (entry.name === term || (plainTerm && entry.plain === plainTerm)) return 0
    if (entry.aliases.includes(term)) return 1
    if (entry.name.startsWith(term) || (plainTerm && entry.plain.startsWith(plainTerm))) return 2
    if (plainTerm && ` ${entry.plain}`.includes(` ${plainTerm}`)) return 3
    if (entry.name.includes(term) || (plainTerm && entry.plain.includes(plainTerm))) return 4
    if (entry.aliases.some((a) => a.includes(term))) return 5
    if (entry.game.id.toLowerCase().includes(term)) return 6
    return null
}

/** Matching games, best match first. Returns everything for an empty query. */
export function searchGames(index: readonly IndexedGame[], query: string, limit = Infinity): Game[] {
    const terms = parseSearchTerms(query)
    if (terms.length === 0) return index.slice(0, limit).map((e) => e.game)
    const hits: { game: Game; score: number; length: number }[] = []
    for (const entry of index) {
        let best: number | null = null
        for (const term of terms) {
            const score = scoreTerm(entry, term)
            if (score != null && (best == null || score < best)) best = score
        }
        if (best != null) hits.push({ game: entry.game, score: best, length: entry.name.length })
    }
    hits.sort((a, b) => a.score - b.score || a.length - b.length)
    return hits.slice(0, limit).map((h) => h.game)
}

export function filterGames(
    games: readonly Game[],
    filter: GameFilter,
    sets: { running: Set<string>; favorites: Set<string>; custom: Set<string> },
): readonly Game[] {
    switch (filter) {
        case "running": return games.filter((g) => sets.running.has(g.id))
        case "favorites": return games.filter((g) => sets.favorites.has(g.id))
        case "custom": return games.filter((g) => sets.custom.has(g.id))
        case "steam": return games.filter((g) => g.steam_app_id != null && getWindowsExecutables(g).length === 0)
        default: return games
    }
}

export function sortGames(games: readonly Game[], sort: GameSort, playtime: Map<string, number>): readonly Game[] {
    if (sort === "name") return [...games].sort((a, b) => a.name.localeCompare(b.name))
    if (sort === "mostPlayed") {
        return [...games].sort((a, b) => (playtime.get(b.id) ?? 0) - (playtime.get(a.id) ?? 0))
    }
    return games
}
