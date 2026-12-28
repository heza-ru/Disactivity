export interface RunningSession {
    game_id: string
    name: string
    icon_hash: string | null
    /** Unix milliseconds */
    started_at: number
}
