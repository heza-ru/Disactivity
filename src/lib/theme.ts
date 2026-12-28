export type ThemeMode = "system" | "light" | "dark"

const KEY = "disactivity_theme"
const media = () => window.matchMedia("(prefers-color-scheme: dark)")

export function loadTheme(): ThemeMode {
    const stored = localStorage.getItem(KEY)
    return stored === "light" || stored === "dark" ? stored : "system"
}

export function isDarkTheme(mode: ThemeMode): boolean {
    return mode === "dark" || (mode === "system" && media().matches)
}

export function applyTheme(mode: ThemeMode): void {
    document.documentElement.classList.toggle("dark", isDarkTheme(mode))
}

export function saveTheme(mode: ThemeMode): void {
    localStorage.setItem(KEY, mode)
    applyTheme(mode)
}

/** Apply before first paint and follow OS / other-window changes. */
export function initTheme(): void {
    applyTheme(loadTheme())
    media().addEventListener("change", () => applyTheme(loadTheme()))
    window.addEventListener("storage", (e) => {
        if (e.key === KEY) applyTheme(loadTheme())
    })
}
