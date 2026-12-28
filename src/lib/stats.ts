export interface SessionRecord {
    game_id: string
    name: string
    icon_hash: string | null
    started_at: number
    ended_at: number
}

export interface GameTotal {
    id: string
    name: string
    icon_hash: string | null
    ms: number
    sessions: number
}

export interface DayTotal {
    /** Local midnight, Unix ms */
    day: number
    ms: number
}

export interface Stats {
    totalMs: number
    sessions: number
    uniqueGames: number
    longestMs: number
    currentStreak: number
    bestStreak: number
    topGames: GameTotal[]
    days: DayTotal[]
}

const startOfDay = (ts: number) => new Date(ts).setHours(0, 0, 0, 0)

/** Calendar arithmetic (not ±24h) so daylight-saving changes don't break days. */
function addDays(day: number, n: number): number {
    const d = new Date(day)
    d.setDate(d.getDate() + n)
    return d.setHours(0, 0, 0, 0)
}

export function computeStats(records: readonly SessionRecord[], now: number, dayCount = 14): Stats {
    const games = new Map<string, GameTotal>()
    const perDay = new Map<number, number>()
    let totalMs = 0
    let longestMs = 0

    for (const r of records) {
        const ms = Math.max(0, r.ended_at - r.started_at)
        totalMs += ms
        longestMs = Math.max(longestMs, ms)
        const total = games.get(r.game_id) ?? { id: r.game_id, name: r.name, icon_hash: r.icon_hash, ms: 0, sessions: 0 }
        total.ms += ms
        total.sessions += 1
        games.set(r.game_id, total)
        // A session past midnight counts towards both days.
        for (let day = startOfDay(r.started_at); day < r.ended_at; day = addDays(day, 1)) {
            const part = Math.min(r.ended_at, addDays(day, 1)) - Math.max(r.started_at, day)
            perDay.set(day, (perDay.get(day) ?? 0) + part)
        }
    }

    const today = startOfDay(now)
    const days = Array.from({ length: dayCount }, (_, i) => {
        const day = addDays(today, i - dayCount + 1)
        return { day, ms: perDay.get(day) ?? 0 }
    })

    // Today not being active yet does not end a streak.
    let currentStreak = 0
    for (let day = perDay.has(today) ? today : addDays(today, -1); perDay.has(day); day = addDays(day, -1)) currentStreak++

    let bestStreak = 0
    for (const day of perDay.keys()) {
        if (perDay.has(addDays(day, -1))) continue
        let length = 1
        while (perDay.has(addDays(day, length))) length++
        bestStreak = Math.max(bestStreak, length)
    }

    return {
        totalMs,
        sessions: records.length,
        uniqueGames: games.size,
        longestMs,
        currentStreak,
        bestStreak,
        topGames: [...games.values()].sort((a, b) => b.ms - a.ms),
        days,
    }
}

export type MilestoneId = "first" | "explorer" | "collector" | "regular" | "devoted" | "marathon" | "tenHours" | "hundredHours"

export interface Milestone {
    id: MilestoneId
    value: number
    goal: number
}

const HOUR = 3_600_000

export function getMilestones(s: Stats): Milestone[] {
    return [
        { id: "first", value: s.sessions, goal: 1 },
        { id: "explorer", value: s.uniqueGames, goal: 10 },
        { id: "collector", value: s.uniqueGames, goal: 50 },
        { id: "regular", value: s.bestStreak, goal: 3 },
        { id: "devoted", value: s.bestStreak, goal: 7 },
        { id: "marathon", value: s.longestMs / HOUR, goal: 4 },
        { id: "tenHours", value: s.totalMs / HOUR, goal: 10 },
        { id: "hundredHours", value: s.totalMs / HOUR, goal: 100 },
    ]
}

/** "2h 05m", "12m", "40s" */
export function formatDuration(ms: number): string {
    const minutes = Math.floor(ms / 60_000)
    if (minutes < 1) return `${Math.floor(ms / 1000)}s`
    const hours = Math.floor(minutes / 60)
    return hours > 0 ? `${hours}h ${String(minutes % 60).padStart(2, "0")}m` : `${minutes}m`
}
