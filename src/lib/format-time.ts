export function formatElapsedTime(ms: number): string {
    const totalSeconds = Math.floor(ms / 1000)
    const hours = Math.floor(totalSeconds / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    const seconds = totalSeconds % 60
    const pad = (n: number) => n.toString().padStart(2, "0")
    if (hours > 0) return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
    return `${pad(minutes)}:${pad(seconds)}`
}

export function formatTimeOfDay(hour: number, minute: number): string {
    return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`
}

/** Reads a time field; null while it is incomplete. */
export function parseTimeOfDay(value: string): { hour: number; minute: number } | null {
    const match = /^(\d{2}):(\d{2})/.exec(value)
    return match && { hour: Number(match[1]), minute: Number(match[2]) }
}

/** "5 minutes ago" in the given language */
export function formatRelativeTime(timestamp: number, language: string, now = Date.now()): string {
    const minutes = Math.max(0, Math.floor((now - timestamp) / 60_000))
    const format = new Intl.RelativeTimeFormat(language, { numeric: "auto" })
    if (minutes < 60) return minutes < 1 ? format.format(0, "second") : format.format(-minutes, "minute")
    if (minutes < 24 * 60) return format.format(-Math.floor(minutes / 60), "hour")
    return format.format(-Math.floor(minutes / 1440), "day")
}
