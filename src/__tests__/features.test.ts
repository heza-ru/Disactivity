import { describe, it, expect, beforeEach } from "vitest"
import type { Game } from "@/components/game-card"
import { buildSearchIndex, filterGames, searchGames, sortGames } from "@/lib/game-search"
import { resolveRunTarget, STEAM_TARGET, withExeSuffix } from "@/lib/run-target"
import { getStopAt } from "@/lib/auto-stop"
import { createLineup, loadLineups, saveLineups } from "@/lib/lineups"
import { computeStats, formatDuration, getMilestones, type SessionRecord } from "@/lib/stats"
import { formatRelativeTime, formatTimeOfDay, parseTimeOfDay } from "@/lib/format-time"
import en from "@/i18n/locales/en-US.json"
import es from "@/i18n/locales/es-ES.json"

const game = (id: string, name: string, extra: Partial<Game> = {}): Game => ({ id, name, icon_hash: "", ...extra })
const exe = { executables: [{ name: "a.exe", os: "win32" }] }
const steam = { steam_app_id: 730 }

describe("search", () => {
    const index = buildSearchIndex([
        game("1", "The Doomed"),
        game("2", "Doom Eternal"),
        game("3", "DOOM"),
        game("4", "Counter-Strike 2", { aliases: ["CS2"] }),
        game("5", "Quake"),
    ])
    const ids = (q: string) => searchGames(index, q).map((g) => g.id)

    it("ranks exact, then prefix, then other matches", () => expect(ids("doom")).toEqual(["3", "2", "1"]))
    it("ignores punctuation and matches aliases", () => {
        expect(ids("counter strike")).toEqual(["4"])
        expect(ids("cs2")).toEqual(["4"])
    })
    it("treats commas as alternatives", () => expect(ids("quake, cs2")).toEqual(["5", "4"]))
    it("returns everything for blank queries and nothing for no match", () => {
        expect(ids(" , ")).toHaveLength(5)
        expect(ids("zzz")).toEqual([])
        expect(ids("???")).toEqual([])
    })
    it("filters and sorts", () => {
        const games = [game("b", "B", exe), game("a", "A", steam)]
        const none = new Set<string>()
        expect(filterGames(games, "steam", { running: none, favorites: none, custom: none }).map((g) => g.id)).toEqual(["a"])
        expect(filterGames(games, "running", { running: new Set(["b"]), favorites: none, custom: none })).toHaveLength(1)
        expect(sortGames(games, "name", new Map())[0].id).toBe("a")
        expect(sortGames(games, "mostPlayed", new Map([["a", 5]]))[0].id).toBe("a")
    })
})

describe("run target", () => {
    it("prefers an executable, falls back to Steam", () => {
        expect(resolveRunTarget(game("1", "x", { ...exe, ...steam }))).toEqual({ kind: "executable", name: null })
        expect(resolveRunTarget(game("1", "x", { ...exe, ...steam }), STEAM_TARGET)).toEqual({ kind: "steam", appId: 730 })
        expect(resolveRunTarget(game("1", "x", steam))).toEqual({ kind: "steam", appId: 730 })
        expect(resolveRunTarget(game("1", "x"))).toEqual({ kind: "none" })
    })
    it("completes the .exe extension", () => {
        expect(["game", " Game.EXE ", "bin/game.exe", " "].map(withExeSuffix)).toEqual(["game.exe", "Game.EXE", "bin/game.exe", ""])
    })
})

describe("auto-stop", () => {
    const on = { autoStopEnabled: true, autoStopMinutes: 15 }
    it("honours settings and per-session overrides", () => {
        expect(getStopAt(0, on)).toBe(15 * 60_000)
        expect(getStopAt(0, on, { extraMinutes: 15 })).toBe(30 * 60_000)
        expect(getStopAt(0, on, "never")).toBeNull()
        expect(getStopAt(0, { ...on, autoStopEnabled: false })).toBeNull()
    })
})

describe("lineups", () => {
    beforeEach(() => localStorage.clear())
    it("round-trips, de-duplicates and ignores corrupt data", () => {
        const l = createLineup("  Evening ", ["1", "2", "1"])
        expect(l).toMatchObject({ name: "Evening", gameIds: ["1", "2"] })
        saveLineups([l])
        expect(loadLineups()).toEqual([l])
        localStorage.setItem("disactivity_lineups", '[{"id":1},null]')
        expect(loadLineups()).toEqual([])
        localStorage.setItem("disactivity_lineups", "{oops")
        expect(loadLineups()).toEqual([])
    })
})

describe("stats", () => {
    const at = (d: number, h = 12) => new Date(2026, 5, d, h).getTime()
    const rec = (id: string, start: number, ms: number): SessionRecord =>
        ({ game_id: id, name: id, icon_hash: null, started_at: start, ended_at: start + ms })
    const H = 3_600_000

    it("is all zeros without history", () => {
        const s = computeStats([], at(10))
        expect(s).toMatchObject({ totalMs: 0, currentStreak: 0, bestStreak: 0, topGames: [] })
        expect(s.days).toHaveLength(14)
    })
    it("totals games, splits midnight and keeps yesterday's streak alive", () => {
        const s = computeStats([rec("a", at(7), H), rec("b", at(8, 23), 2 * H), rec("a", at(2), 3 * H)], at(10))
        expect(s.totalMs).toBe(6 * H)
        expect(s.topGames[0]).toMatchObject({ id: "a", ms: 4 * H, sessions: 2 })
        expect(s.days[12].ms).toBe(H)
        expect(s.days[11].ms).toBe(H)
        expect(s.currentStreak).toBe(3)
        expect(s.bestStreak).toBe(3)
        expect(computeStats([rec("a", at(7), H)], at(10)).currentStreak).toBe(0)
        expect(getMilestones(s).find((m) => m.id === "regular")).toMatchObject({ value: 3, goal: 3 })
    })
    it("formats durations", () => {
        expect([40_000, 12 * 60_000, 125 * 60_000].map(formatDuration)).toEqual(["40s", "12m", "2h 05m"])
    })
})

describe("time fields", () => {
    it("round-trips and ignores incomplete input", () => {
        expect(parseTimeOfDay(formatTimeOfDay(9, 5))).toEqual({ hour: 9, minute: 5 })
        expect(parseTimeOfDay("")).toBeNull()
    })
    it("describes ages in the chosen language", () => {
        expect(formatRelativeTime(0, "en-US", 5 * 60_000)).toBe("5 minutes ago")
        expect(formatRelativeTime(0, "es-ES", 3 * 3_600_000)).toBe("hace 3 horas")
        expect(formatRelativeTime(10, "en-US", 0)).toBe("now")
    })
})

describe("translations", () => {
    const keys = (o: object, p = ""): string[] =>
        Object.entries(o).flatMap(([k, v]) => (typeof v === "object" ? keys(v, `${p}${k}.`) : [p + k]))
    it("English and Spanish have the same keys", () => expect(keys(es).sort()).toEqual(keys(en).sort()))
})
