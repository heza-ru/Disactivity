import type { Executable, Game } from "@/components/game-card"

/** Menu choice that forces Steam library mode for games that also have an executable. */
export const STEAM_TARGET = "__steam__"

export function getWindowsExecutables(game: Game): Executable[] {
    return (game.executables ?? []).filter((e) => e.os === "win32" && !e.name.startsWith(">"))
}

/** What Windows would run: "mygame" and " mygame.exe " both mean mygame.exe. */
export function withExeSuffix(executable: string): string {
    const name = executable.trim()
    return !name || /\.exe$/i.test(name) ? name : `${name}.exe`
}

export type RunTarget =
    | { kind: "executable"; name: string | null }
    | { kind: "steam"; appId: number }
    | { kind: "none" }

/** Prefer a plain executable: it needs no changes to Steam and no Discord restart. */
export function resolveRunTarget(game: Game, selected?: string): RunTarget {
    const appId = game.steam_app_id
    if (selected === STEAM_TARGET) return appId ? { kind: "steam", appId } : { kind: "none" }
    if (selected) return { kind: "executable", name: selected }
    if (getWindowsExecutables(game).length > 0) return { kind: "executable", name: null }
    return appId ? { kind: "steam", appId } : { kind: "none" }
}
