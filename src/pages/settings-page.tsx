import React, { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NumberInput } from "@/components/number-input"
import { formatRelativeTime, formatTimeOfDay, parseTimeOfDay } from "@/lib/format-time"
import { Separator } from "@/components/ui/separator"
import { toast } from "sonner"
import { RefreshCw, Loader2, Database, Monitor, Shield, Eye, EyeOff, Activity, ChevronDown, ChevronRight, Clock, Music2, Code2, Plus, Trash2, Pencil } from "lucide-react"
import type { AppSettings } from "@/lib/settings"
import type { ThemeMode } from "@/lib/theme"
import { setLanguage } from "@/i18n"
import type { ApiKeys } from "@/types/discovery"
import type { PresenceProfile, ScheduleEntry } from "@/types/schedules"

const DISACTIVITY_CLIENT_ID = "1498099063659298948"

const SELECT_CLASS =
    "h-8 rounded-md border border-input bg-background px-2 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-primary"

interface SettingsPageProps {
    settings: AppSettings
    onSaveSettings: (settings: AppSettings) => void
    onRefreshCache: () => void
    isRefreshing: boolean
    onDiscoveryRefresh: () => void
    themeMode: ThemeMode
    onThemeChange: (mode: ThemeMode) => void
}

function ToggleSwitch({
    checked,
    onChange,
    id,
    label,
}: {
    checked: boolean
    onChange: (val: boolean) => void
    id: string
    /** Needed when no visible label points at `id` */
    label?: string
}) {
    return (
        <button
            id={id}
            aria-label={label}
            role="switch"
            aria-checked={checked}
            onClick={() => onChange(!checked)}
            className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ${
                checked ? "bg-primary" : "bg-input"
            }`}
        >
            <span
                className={`pointer-events-none block h-4 w-4 rounded-full bg-background shadow-lg ring-0 transition-transform ${
                    checked ? "translate-x-4" : "translate-x-0"
                }`}
            />
        </button>
    )
}

function SettingRow({
    label,
    description,
    htmlFor,
    children,
}: {
    label: string
    description?: string
    htmlFor?: string
    children: React.ReactNode
}) {
    return (
        <div className="flex items-start justify-between gap-6 py-3">
            <div className="flex-1 min-w-0">
                <label htmlFor={htmlFor} className="text-sm font-medium text-foreground cursor-pointer">
                    {label}
                </label>
                {description && (
                    <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">{description}</p>
                )}
            </div>
            <div className="shrink-0 flex items-center">{children}</div>
        </div>
    )
}

function SectionHeader({
    icon: Icon,
    title,
}: {
    icon: React.FC<{ className?: string }>
    title: string
}) {
    return (
        <div className="flex items-center gap-2 mb-1">
            <Icon className="h-4 w-4 text-muted-foreground" />
            <h2 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{title}</h2>
        </div>
    )
}

export function SettingsPage({
    settings,
    onSaveSettings,
    onRefreshCache,
    isRefreshing,
    onDiscoveryRefresh,
    themeMode,
    onThemeChange,
}: SettingsPageProps) {
    const { t, i18n } = useTranslation()
    const [cacheTimestamp, setCacheTimestamp] = useState<string | null>(null)

    // Custom presence state
    const [cpClientId, setCpClientId] = useState(DISACTIVITY_CLIENT_ID)
    const [cpDetails, setCpDetails] = useState("")
    const [cpStateText, setCpStateText] = useState("")
    const [cpActive, setCpActive] = useState(false)
    const [cpLoading, setCpLoading] = useState(false)

    // Advanced section collapse state
    const [advancedOpen, setAdvancedOpen] = useState(false)

    // API key state
    const [igdbClientId, setIgdbClientId] = useState("")
    const [igdbClientSecret, setIgdbClientSecret] = useState("")
    const [rawgApiKey, setRawgApiKey] = useState("")
    const [mediaClientId, setMediaClientId] = useState("")
    const [ideClientId, setIdeClientId] = useState("")
    const [showIgdbSecret, setShowIgdbSecret] = useState(false)
    const [showRawgKey, setShowRawgKey] = useState(false)
    const [savingKeys, setSavingKeys] = useState(false)

    // Schedules state
    const [profiles, setProfiles] = useState<PresenceProfile[]>([])
    const [schedules, setSchedules] = useState<ScheduleEntry[]>([])
    const [editingProfile, setEditingProfile] = useState<Partial<PresenceProfile> | null>(null)
    const [editingSchedule, setEditingSchedule] = useState<Partial<ScheduleEntry> | null>(null)

    useEffect(() => {
        invoke<string | null>("get_cache_info")
            .then(setCacheTimestamp)
            .catch(() => setCacheTimestamp(null))
    }, [isRefreshing])

    useEffect(() => {
        invoke<boolean>("get_custom_presence_active")
            .then(setCpActive)
            .catch(() => setCpActive(false))
        // The phone remote can change it too
        const unlisten = listen<boolean>("presence-changed", (e) => setCpActive(e.payload))
        return () => { unlisten.then((fn) => fn()).catch(console.error) }
    }, [])

    useEffect(() => {
        invoke<ApiKeys>("get_api_keys")
            .then((keys) => {
                setIgdbClientId(keys.igdb_client_id ?? "")
                setIgdbClientSecret(keys.igdb_client_secret ?? "")
                setRawgApiKey(keys.rawg_api_key ?? "")
                setMediaClientId(keys.media_client_id ?? "")
                setIdeClientId(keys.ide_client_id ?? "")
            })
            .catch(console.error)
        invoke<PresenceProfile[]>("get_profiles").then(setProfiles).catch(console.error)
        invoke<ScheduleEntry[]>("get_schedules").then(setSchedules).catch(console.error)
    }, [])

    const update = (partial: Partial<AppSettings>) => {
        const next = { ...settings, ...partial }
        onSaveSettings(next)
    }

    const handleSaveApiKeys = async () => {
        setSavingKeys(true)
        try {
            await invoke("set_api_keys", {
                igdbClientId: igdbClientId.trim() || null,
                igdbClientSecret: igdbClientSecret.trim() || null,
                rawgApiKey: rawgApiKey.trim() || null,
                mediaClientId: mediaClientId.trim() || null,
                ideClientId: ideClientId.trim() || null,
            })
            toast.success(t("apiKeys.saved"))
            onDiscoveryRefresh()
        } catch (err) {
            toast.error(`${err}`)
        } finally {
            setSavingKeys(false)
        }
    }

    const saveSchedule = async (s: ScheduleEntry) => {
        await invoke("update_schedule", {
            id: s.id, profileId: s.profile_id, enabled: s.enabled, label: s.label,
            startHour: s.start_hour, startMinute: s.start_minute, endHour: s.end_hour, endMinute: s.end_minute, days: s.days,
        })
        setSchedules((prev) => prev.map((x) => x.id === s.id ? s : x))
    }

    const removeProfile = async (id: string) => {
        try {
            await invoke("remove_profile", { id })
            setProfiles((prev) => prev.filter((p) => p.id !== id))
            setSchedules((prev) => prev.filter((s) => s.profile_id !== id))
        } catch (err) { toast.error(`${err}`) }
    }

    const removeSchedule = async (id: string) => {
        try {
            await invoke("remove_schedule", { id })
            setSchedules((prev) => prev.filter((s) => s.id !== id))
        } catch (err) { toast.error(`${err}`) }
    }

    return (
        <ScrollArea className="flex-1 mt-20">
            <main className="mx-auto max-w-xl px-6 py-8 pb-12 space-y-8">
                <div>
                    <h1 className="text-xl font-bold text-foreground">{t("nav.settings")}</h1>
                    <p className="text-sm text-muted-foreground mt-1">{t("settings.pageDescription")}</p>
                </div>

                {/* Behavior */}
                <section>
                    <SectionHeader icon={Shield} title={t("settings.behavior")} />
                    <div className="rounded-lg border border-border bg-card divide-y divide-border/60">
                        <div className="px-4">
                            <SettingRow
                                label={t("settings.minimizeToTray")}
                                description={t("settings.minimizeToTrayDesc")}
                                htmlFor="minimize-to-tray"
                            >
                                <ToggleSwitch
                                    id="minimize-to-tray"
                                    checked={settings.minimizeToTray}
                                    onChange={(val) => update({ minimizeToTray: val })}
                                />
                            </SettingRow>
                        </div>
                        <div className="px-4">
                            <SettingRow
                                label={t("settings.autoStop")}
                                description={t("settings.autoStopDesc")}
                                htmlFor="auto-stop"
                            >
                                <ToggleSwitch
                                    id="auto-stop"
                                    checked={settings.autoStopEnabled}
                                    onChange={(val) => update({ autoStopEnabled: val })}
                                />
                            </SettingRow>
                        </div>
                        {settings.autoStopEnabled && (
                            <div className="px-4">
                                <SettingRow
                                    label={t("settings.autoStopMinutes")}
                                    description={t("settings.autoStopMinutesDesc")}
                                    htmlFor="auto-stop-minutes"
                                >
                                    <div className="flex items-center gap-2">
                                        <NumberInput
                                            id="auto-stop-minutes"
                                            min={1}
                                            max={480}
                                            value={settings.autoStopMinutes}
                                            onCommit={(val) => update({ autoStopMinutes: val })}
                                            className="w-20 h-8 text-center"
                                        />
                                        <span className="text-sm text-muted-foreground">{t("settings.minutes")}</span>
                                    </div>
                                </SettingRow>
                            </div>
                        )}
                        <div className="px-4">
                            <SettingRow
                                label={t("settings.idleStop")}
                                description={t("settings.idleStopDesc")}
                                htmlFor="idle-stop"
                            >
                                <ToggleSwitch
                                    id="idle-stop"
                                    checked={settings.idleStopEnabled}
                                    onChange={(val) => update({ idleStopEnabled: val })}
                                />
                            </SettingRow>
                        </div>
                        {settings.idleStopEnabled && (
                            <div className="px-4">
                                <SettingRow
                                    label={t("settings.idleStopMinutes")}
                                    description={t("settings.idleStopMinutesDesc")}
                                    htmlFor="idle-stop-minutes"
                                >
                                    <div className="flex items-center gap-2">
                                        <NumberInput
                                            id="idle-stop-minutes"
                                            min={5}
                                            max={480}
                                            value={settings.idleStopMinutes}
                                            onCommit={(val) => update({ idleStopMinutes: val })}
                                            className="w-20 h-8 text-center"
                                        />
                                        <span className="text-sm text-muted-foreground">{t("settings.minutes")}</span>
                                    </div>
                                </SettingRow>
                            </div>
                        )}
                        <div className="px-4">
                            <SettingRow label={t("settings.scheduleWatcher")} description={t("settings.scheduleWatcherDesc")} htmlFor="schedule-watcher">
                                <ToggleSwitch id="schedule-watcher" checked={settings.scheduleEnabled} onChange={(val) => update({ scheduleEnabled: val })} />
                            </SettingRow>
                        </div>
                        <div className="px-4">
                            <SettingRow label={t("settings.mediaWatcher")} description={t("settings.mediaWatcherDesc")} htmlFor="media-watcher">
                                <ToggleSwitch id="media-watcher" checked={settings.mediaEnabled} onChange={(val) => update({ mediaEnabled: val })} />
                            </SettingRow>
                        </div>
                        <div className="px-4">
                            <SettingRow label={t("settings.ideWatcher")} description={t("settings.ideWatcherDesc")} htmlFor="ide-watcher">
                                <ToggleSwitch id="ide-watcher" checked={settings.ideEnabled} onChange={(val) => update({ ideEnabled: val })} />
                            </SettingRow>
                        </div>
                    </div>
                </section>

                {/* Display */}
                <section>
                    <SectionHeader icon={Monitor} title={t("settings.display")} />
                    <div className="rounded-lg border border-border bg-card divide-y divide-border/60">
                        <div className="px-4">
                            <SettingRow
                                label={t("settings.theme")}
                                htmlFor="theme-mode"
                            >
                                <select id="theme-mode" className={SELECT_CLASS} value={themeMode} onChange={(e) => onThemeChange(e.target.value as ThemeMode)}>
                                    <option value="system">{t("settings.themeSystem")}</option>
                                    <option value="light">{t("settings.themeLight")}</option>
                                    <option value="dark">{t("settings.themeDark")}</option>
                                </select>
                            </SettingRow>
                        </div>
                        <div className="px-4">
                            <SettingRow label={t("settings.language")} htmlFor="language">
                                <select id="language" className={SELECT_CLASS} value={i18n.language.startsWith("es") ? "es-ES" : "en-US"} onChange={(e) => setLanguage(e.target.value).catch(console.error)}>
                                    <option value="en-US">English</option>
                                    <option value="es-ES">Español</option>
                                </select>
                            </SettingRow>
                        </div>
                        <div className="px-4">
                            <SettingRow label={t("settings.miniPopup")} description={t("settings.miniPopupDesc")} htmlFor="mini-popup">
                                <ToggleSwitch id="mini-popup" checked={settings.miniPopup} onChange={(val) => update({ miniPopup: val })} />
                            </SettingRow>
                        </div>
                        <div className="px-4">
                            <SettingRow
                                label={t("settings.itemsPerPage")}
                                description={t("settings.itemsPerPageDesc")}
                                htmlFor="items-per-page"
                            >
                                <NumberInput
                                    id="items-per-page"
                                    min={10}
                                    max={200}
                                    value={settings.itemsPerPage}
                                    onCommit={(val) => update({ itemsPerPage: val })}
                                    className="w-20 h-8 text-center"
                                />
                            </SettingRow>
                        </div>
                    </div>
                </section>

                {/* Advanced / API & Discovery */}
                <section>
                    <button
                        type="button"
                        onClick={() => setAdvancedOpen((v) => !v)}
                        className="flex items-center gap-2 mb-1 w-full text-left group"
                    >
                        {advancedOpen
                            ? <ChevronDown className="h-4 w-4 text-muted-foreground" />
                            : <ChevronRight className="h-4 w-4 text-muted-foreground" />}
                        <h2 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider group-hover:text-foreground transition-colors">
                            {t("settings.advanced")}
                        </h2>
                    </button>
                    {advancedOpen && <>
                    <div className="rounded-lg border border-border bg-card divide-y divide-border/60">
                        {/* RAWG */}
                        <div className="px-4 py-3 space-y-2">
                            <div>
                                <p className="text-sm font-medium text-foreground">
                                    {t("apiKeys.rawgKey")}
                                </p>
                                <p className="text-xs text-muted-foreground mt-0.5">
                                    {t("apiKeys.rawgKeyDesc")}
                                </p>
                            </div>
                            <div className="relative">
                                <Input
                                    type={showRawgKey ? "text" : "password"}
                                    placeholder="••••••••••••••••"
                                    value={rawgApiKey}
                                    onChange={(e) => setRawgApiKey(e.target.value)}
                                    className="pr-9 font-mono text-xs"
                                />
                                <button
                                    type="button"
                                    onClick={() => setShowRawgKey((v) => !v)}
                                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                                    aria-label={t(showRawgKey ? "apiKeys.hide" : "apiKeys.show")}
                                >
                                    {showRawgKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                                </button>
                            </div>
                        </div>

                        {/* IGDB */}
                        <div className="px-4 py-3 space-y-2">
                            <div>
                                <p className="text-sm font-medium text-foreground">
                                    {t("apiKeys.igdbTitle")}
                                </p>
                                <p className="text-xs text-muted-foreground mt-0.5">
                                    {t("apiKeys.igdbDesc")}
                                </p>
                            </div>
                            <Input
                                type="text"
                                placeholder={t("apiKeys.igdbClientId")}
                                value={igdbClientId}
                                onChange={(e) => setIgdbClientId(e.target.value)}
                                className="font-mono text-xs"
                            />
                            <div className="relative">
                                <Input
                                    type={showIgdbSecret ? "text" : "password"}
                                    placeholder={t("apiKeys.igdbClientSecret")}
                                    value={igdbClientSecret}
                                    onChange={(e) => setIgdbClientSecret(e.target.value)}
                                    className="pr-9 font-mono text-xs"
                                />
                                <button
                                    type="button"
                                    onClick={() => setShowIgdbSecret((v) => !v)}
                                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                                    aria-label={t(showIgdbSecret ? "apiKeys.hide" : "apiKeys.show")}
                                >
                                    {showIgdbSecret ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                                </button>
                            </div>
                        </div>

                        {/* Music Discord App ID */}
                        <div className="px-4 py-3 space-y-2">
                            <div>
                                <p className="text-sm font-medium text-foreground flex items-center gap-1.5">
                                    <Music2 className="h-3.5 w-3.5" />{t("settings.mediaClientId")}
                                </p>
                                <p className="text-xs text-muted-foreground mt-0.5">{t("settings.mediaClientIdDesc")}</p>
                            </div>
                            <Input type="text" placeholder="e.g. 1234567890123456789" value={mediaClientId} onChange={(e) => setMediaClientId(e.target.value)} className="font-mono text-xs" />
                        </div>

                        {/* IDE Discord App ID */}
                        <div className="px-4 py-3 space-y-2">
                            <div>
                                <p className="text-sm font-medium text-foreground flex items-center gap-1.5">
                                    <Code2 className="h-3.5 w-3.5" />{t("settings.ideClientId")}
                                </p>
                                <p className="text-xs text-muted-foreground mt-0.5">{t("settings.ideClientIdDesc")}</p>
                            </div>
                            <Input type="text" placeholder="e.g. 1234567890123456789" value={ideClientId} onChange={(e) => setIdeClientId(e.target.value)} className="font-mono text-xs" />
                        </div>

                        {/* Save */}
                        <div className="px-4 py-3 flex justify-end">
                            <Button
                                size="sm"
                                onClick={handleSaveApiKeys}
                                disabled={savingKeys}
                                className="gap-1.5"
                            >
                                {savingKeys && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                                {t("apiKeys.save")}
                            </Button>
                        </div>
                    </div>
                    <p className="text-xs text-muted-foreground mt-2 px-1">
                        {t("apiKeys.storageNote")}
                    </p>
                    </>}
                </section>

                {/* Custom Rich Presence */}
                <section>
                    <SectionHeader icon={Activity} title={t("customPresence.title")} />
                    <div className="rounded-lg border border-border bg-card divide-y divide-border/60">
                        <div className="px-4 py-3 space-y-3">
                            <p className="text-xs text-muted-foreground">{t("customPresence.description")}</p>
                            <div className="space-y-2">
                                <Input
                                    placeholder={t("customPresence.clientIdPlaceholder")}
                                    value={cpClientId}
                                    onChange={(e) => setCpClientId(e.target.value)}
                                    className="font-mono text-xs"
                                    aria-label={t("customPresence.clientId")}
                                />
                                <p className="text-xs text-muted-foreground">{t("customPresence.clientIdHint")}</p>
                                <Input
                                    placeholder={t("customPresence.detailsPlaceholder")}
                                    value={cpDetails}
                                    onChange={(e) => setCpDetails(e.target.value)}
                                    className="text-xs"
                                    aria-label={t("customPresence.details")}
                                />
                                <Input
                                    placeholder={t("customPresence.stateTextPlaceholder")}
                                    value={cpStateText}
                                    onChange={(e) => setCpStateText(e.target.value)}
                                    className="text-xs"
                                    aria-label={t("customPresence.stateText")}
                                />
                            </div>
                        </div>
                        <div className="px-4 py-3 flex items-center justify-between">
                            <div className="flex items-center gap-2">
                                <span className={`h-2 w-2 rounded-full ${cpActive ? "bg-green-500" : "bg-muted-foreground/40"}`} />
                                <span className="text-xs text-muted-foreground">
                                    {cpActive ? t("customPresence.active") : t("customPresence.inactive")}
                                </span>
                            </div>
                            <div className="flex gap-2">
                                {cpActive && (
                                    <Button
                                        variant="outline"
                                        size="sm"
                                        onClick={async () => {
                                            await invoke("clear_custom_presence").catch(console.error)
                                            setCpActive(false)
                                        }}
                                    >
                                        {t("customPresence.deactivate")}
                                    </Button>
                                )}
                                <Button
                                    size="sm"
                                    disabled={cpLoading || !cpClientId.trim()}
                                    onClick={async () => {
                                        setCpLoading(true)
                                        try {
                                            await invoke("set_custom_presence", {
                                                clientId: cpClientId.trim(),
                                                details: cpDetails.trim() || null,
                                                stateText: cpStateText.trim() || null,
                                            })
                                            setCpActive(true)
                                            toast.success(t("customPresence.activate"))
                                        } catch (err) {
                                            toast.error(`${err}`)
                                        } finally {
                                            setCpLoading(false)
                                        }
                                    }}
                                >
                                    {cpLoading && <Loader2 className="h-3.5 w-3.5 mr-1.5 animate-spin" />}
                                    {t("customPresence.activate")}
                                </Button>
                            </div>
                        </div>
                    </div>
                </section>

                {/* Scheduled Profiles */}
                <section>
                    <SectionHeader icon={Clock} title={t("schedules.title")} />
                    <div className="rounded-lg border border-border bg-card divide-y divide-border/60">
                        {schedules.length > 0 && !settings.scheduleEnabled && (
                            <div className="flex items-center justify-between gap-4 px-4 py-3">
                                <p className="text-xs text-foreground">{t("schedules.off")}</p>
                                <Button size="sm" className="shrink-0" onClick={() => update({ scheduleEnabled: true })}>{t("schedules.turnOn")}</Button>
                            </div>
                        )}
                        {/* Profile list */}
                        <div className="px-4 py-3">
                            <div className="flex items-center justify-between mb-2">
                                <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">{t("schedules.profiles")}</p>
                            </div>
                            {profiles.length === 0 && (
                                <p className="text-xs text-muted-foreground">{t("schedules.noProfiles")}</p>
                            )}
                            <div className="space-y-1.5">
                                {profiles.map((p) => (
                                    <div key={p.id} className="flex items-center justify-between rounded-md border border-border/50 bg-muted/30 px-3 py-2">
                                        <div className="min-w-0">
                                            <p className="text-sm font-medium truncate">{p.name}</p>
                                            <p className="text-xs text-muted-foreground truncate font-mono">{p.client_id}</p>
                                        </div>
                                        <div className="flex gap-1 ml-2 shrink-0">
                                            <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => setEditingProfile(p)} aria-label={t("schedules.editItem", { name: p.name })}>
                                                <Pencil className="h-3 w-3" />
                                            </Button>
                                            <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive hover:text-destructive" onClick={() => removeProfile(p.id)} aria-label={t("schedules.deleteItem", { name: p.name })}>
                                                <Trash2 className="h-3 w-3" />
                                            </Button>
                                        </div>
                                    </div>
                                ))}
                            </div>
                            <Button variant="outline" size="sm" className="mt-2 gap-1.5 w-full" onClick={() => setEditingProfile({ name: "", client_id: DISACTIVITY_CLIENT_ID, details: null, state_text: null })}>
                                <Plus className="h-3.5 w-3.5" />{t("schedules.addProfile")}
                            </Button>
                        </div>

                        {/* Profile editor */}
                        {editingProfile !== null && (
                            <div className="px-4 py-3 space-y-2 bg-muted/20">
                                <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">
                                    {editingProfile.id ? t("schedules.editProfileTitle") : t("schedules.addProfileTitle")}
                                </p>
                                <Input placeholder={t("schedules.profileNamePlaceholder")} value={editingProfile.name ?? ""} onChange={(e) => setEditingProfile((p) => ({ ...p!, name: e.target.value }))} className="text-xs" />
                                <Input placeholder={t("schedules.clientIdPlaceholder")} value={editingProfile.client_id ?? ""} onChange={(e) => setEditingProfile((p) => ({ ...p!, client_id: e.target.value }))} className="font-mono text-xs" />
                                <Input placeholder={t("schedules.detailsPlaceholder")} value={editingProfile.details ?? ""} onChange={(e) => setEditingProfile((p) => ({ ...p!, details: e.target.value || null }))} className="text-xs" />
                                <Input placeholder={t("schedules.stateTextPlaceholder")} value={editingProfile.state_text ?? ""} onChange={(e) => setEditingProfile((p) => ({ ...p!, state_text: e.target.value || null }))} className="text-xs" />
                                <div className="flex gap-2 justify-end">
                                    <Button variant="outline" size="sm" onClick={() => setEditingProfile(null)}>{t("settings.cancel")}</Button>
                                    <Button size="sm" disabled={!editingProfile.name?.trim() || !editingProfile.client_id?.trim()} onClick={async () => {
                                        try {
                                            if (editingProfile.id) {
                                                await invoke("update_profile", { id: editingProfile.id, name: editingProfile.name, clientId: editingProfile.client_id, details: editingProfile.details ?? null, stateText: editingProfile.state_text ?? null })
                                                setProfiles((prev) => prev.map((p) => p.id === editingProfile.id ? { ...p, ...editingProfile } as PresenceProfile : p))
                                            } else {
                                                const p = await invoke<PresenceProfile>("add_profile", { name: editingProfile.name, clientId: editingProfile.client_id, details: editingProfile.details ?? null, stateText: editingProfile.state_text ?? null })
                                                setProfiles((prev) => [...prev, p])
                                            }
                                            setEditingProfile(null)
                                        } catch (err) { toast.error(`${err}`) }
                                    }}>{t("schedules.save")}</Button>
                                </div>
                            </div>
                        )}

                        {/* Schedule list */}
                        <div className="px-4 py-3">
                            <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide mb-2">{t("schedules.schedules")}</p>
                            {schedules.length === 0 && <p className="text-xs text-muted-foreground">{t("schedules.noSchedules")}</p>}
                            <div className="space-y-1.5">
                                {schedules.map((s) => {
                                    const prof = profiles.find((p) => p.id === s.profile_id)
                                    return (
                                        <div key={s.id} className="flex items-center justify-between rounded-md border border-border/50 bg-muted/30 px-3 py-2 gap-2">
                                            <div className="min-w-0 flex-1">
                                                <div className="flex items-center gap-1.5">
                                                    <p className="text-xs font-medium truncate">{s.label}</p>
                                                </div>
                                                <p className="text-xs text-muted-foreground">{formatTimeOfDay(s.start_hour, s.start_minute)} – {formatTimeOfDay(s.end_hour, s.end_minute)} · {prof?.name ?? "?"}</p>
                                            </div>
                                            <div className="flex items-center gap-1 shrink-0">
                                                <ToggleSwitch
                                                    id={`schedule-${s.id}`}
                                                    label={t("schedules.toggle", { name: s.label })}
                                                    checked={s.enabled}
                                                    onChange={(enabled) => saveSchedule({ ...s, enabled }).catch((err) => toast.error(`${err}`))}
                                                />
                                                <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => setEditingSchedule(s)} aria-label={t("schedules.editItem", { name: s.label })}><Pencil className="h-3 w-3" /></Button>
                                                <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive hover:text-destructive" onClick={() => removeSchedule(s.id)} aria-label={t("schedules.deleteItem", { name: s.label })}><Trash2 className="h-3 w-3" /></Button>
                                            </div>
                                        </div>
                                    )
                                })}
                            </div>
                            {profiles.length > 0 && (
                                <Button variant="outline" size="sm" className="mt-2 gap-1.5 w-full" onClick={() => setEditingSchedule({ profile_id: profiles[0]?.id ?? "", label: "", start_hour: 9, start_minute: 0, end_hour: 17, end_minute: 0, days: [], enabled: true })}>
                                    <Plus className="h-3.5 w-3.5" />{t("schedules.addSchedule")}
                                </Button>
                            )}
                        </div>

                        {/* Schedule editor */}
                        {editingSchedule !== null && (
                            <div className="px-4 py-3 space-y-2 bg-muted/20">
                                <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">{t("schedules.scheduleLabel")}</p>
                                <Input placeholder={t("schedules.scheduleLabelPlaceholder")} value={editingSchedule.label ?? ""} onChange={(e) => setEditingSchedule((s) => ({ ...s!, label: e.target.value }))} className="text-xs" />
                                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                                        {t("schedules.from")}
                                        <Input type="time" value={formatTimeOfDay(editingSchedule.start_hour ?? 9, editingSchedule.start_minute ?? 0)} onChange={(e) => {
                                            const time = parseTimeOfDay(e.target.value)
                                            if (time) setEditingSchedule((s) => ({ ...s!, start_hour: time.hour, start_minute: time.minute }))
                                        }} className="w-32 h-8 text-xs text-foreground" />
                                    </label>
                                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                                        {t("schedules.to")}
                                        <Input type="time" value={formatTimeOfDay(editingSchedule.end_hour ?? 17, editingSchedule.end_minute ?? 0)} onChange={(e) => {
                                            const time = parseTimeOfDay(e.target.value)
                                            if (time) setEditingSchedule((s) => ({ ...s!, end_hour: time.hour, end_minute: time.minute }))
                                        }} className="w-32 h-8 text-xs text-foreground" />
                                    </label>
                                </div>
                                <div className="flex gap-1 flex-wrap">
                                    {(["sun","mon","tue","wed","thu","fri","sat"] as const).map((d, i) => {
                                        const active = (editingSchedule.days ?? []).includes(i)
                                        return (
                                            <button key={d} type="button" aria-pressed={active} onClick={() => setEditingSchedule((s) => {
                                                const days = s?.days ?? []
                                                return { ...s!, days: active ? days.filter((x) => x !== i) : [...days, i] }
                                            })} className={`text-xs px-2 py-1 rounded border transition-colors ${active ? "bg-primary text-primary-foreground border-primary" : "border-border text-muted-foreground hover:border-foreground"}`}>
                                                {t(`schedules.${d}`)}
                                            </button>
                                        )
                                    })}
                                    {(editingSchedule.days ?? []).length === 0 && <span className="text-xs text-muted-foreground self-center ml-1">{t("schedules.allDays")}</span>}
                                </div>
                                <select aria-label={t("schedules.selectProfile")} value={editingSchedule.profile_id ?? ""} onChange={(e) => setEditingSchedule((s) => ({ ...s!, profile_id: e.target.value }))} className="w-full text-xs rounded-md border border-input bg-background px-3 py-1.5 h-8">
                                    <option value="">{t("schedules.selectProfile")}</option>
                                    {profiles.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                                </select>
                                <div className="flex gap-2 justify-end">
                                    <Button variant="outline" size="sm" onClick={() => setEditingSchedule(null)}>{t("settings.cancel")}</Button>
                                    <Button size="sm" disabled={!editingSchedule.label?.trim() || !editingSchedule.profile_id} onClick={async () => {
                                        try {
                                            const s = editingSchedule as ScheduleEntry
                                            if (s.id) {
                                                await saveSchedule(s)
                                            } else {
                                                const ns = await invoke<ScheduleEntry>("add_schedule", { profileId: s.profile_id, label: s.label, startHour: s.start_hour, startMinute: s.start_minute, endHour: s.end_hour, endMinute: s.end_minute, days: s.days })
                                                setSchedules((prev) => [...prev, ns])
                                            }
                                            setEditingSchedule(null)
                                        } catch (err) { toast.error(`${err}`) }
                                    }}>{t("schedules.save")}</Button>
                                </div>
                            </div>
                        )}
                    </div>
                </section>

                {/* Data & Cache */}
                <section>
                    <SectionHeader icon={Database} title={t("settings.data")} />
                    <div className="rounded-lg border border-border bg-card divide-y divide-border/60">
                        <div className="px-4">
                            <SettingRow
                                label={t("settings.cacheAge")}
                                description={
                                    cacheTimestamp
                                        ? formatRelativeTime(Date.parse(cacheTimestamp), i18n.language)
                                        : t("settings.noCacheData")
                                }
                            >
                                <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => {
                                        onRefreshCache()
                                        toast.info(t("settings.cacheRefreshing"))
                                    }}
                                    disabled={isRefreshing}
                                    className="h-8 gap-1.5"
                                >
                                    {isRefreshing ? (
                                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                    ) : (
                                        <RefreshCw className="h-3.5 w-3.5" />
                                    )}
                                    {t("settings.cacheRefresh")}
                                </Button>
                            </SettingRow>
                        </div>
                    </div>
                </section>

                <Separator />
                <p className="text-xs text-muted-foreground text-center">
                    {t("settings.changesApplied")}
                </p>
            </main>
        </ScrollArea>
    )
}
