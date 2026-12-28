/** Per-session change to the global auto-stop timer. */
export type StopOverride = { extraMinutes: number } | "never"

/** Overrides belong to one run, so key them by start time as well. */
export function overrideKey(gameId: string, startedAt: number): string {
    return `${gameId}@${startedAt}`
}

/** When the session should end (Unix ms), or null if it runs until stopped. */
export function getStopAt(
    startedAt: number,
    settings: { autoStopEnabled: boolean; autoStopMinutes: number },
    override?: StopOverride,
): number | null {
    if (override === "never" || !settings.autoStopEnabled) return null
    return startedAt + (settings.autoStopMinutes + (override?.extraMinutes ?? 0)) * 60_000
}
