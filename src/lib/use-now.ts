import { useSyncExternalStore } from "react"

const subscribers = new Set<() => void>()
let timer: ReturnType<typeof setInterval> | undefined
let now = Date.now()

function tick() {
    if (document.hidden) return
    now = Date.now()
    subscribers.forEach((notify) => notify())
}

function subscribe(notify: () => void) {
    if (subscribers.size === 0) {
        now = Date.now()
        timer = setInterval(tick, 1000)
        document.addEventListener("visibilitychange", tick)
    }
    subscribers.add(notify)
    return () => {
        subscribers.delete(notify)
        if (subscribers.size > 0) return
        clearInterval(timer)
        document.removeEventListener("visibilitychange", tick)
    }
}

/**
 * Current time, updated every second. One timer serves the whole app and only runs while
 * something shows it, so call this in the smallest component that displays the time.
 */
export function useNow(): number {
    return useSyncExternalStore(subscribe, () => now)
}
