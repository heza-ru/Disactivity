import { useState } from "react"
import { Input } from "@/components/ui/input"

interface NumberInputProps {
    id?: string
    value: number
    min: number
    max: number
    onCommit: (value: number) => void
    disabled?: boolean
    className?: string
}

/** Applies on Enter or when leaving the field, so half-typed numbers never take effect. */
export function NumberInput({ value, min, max, onCommit, ...props }: NumberInputProps) {
    const [draft, setDraft] = useState<string | null>(null)

    const commit = () => {
        const n = Math.round(Number(draft))
        if (draft?.trim() && Number.isFinite(n)) {
            const next = Math.min(max, Math.max(min, n))
            if (next !== value) onCommit(next)
        }
        setDraft(null)
    }

    return (
        <Input
            {...props}
            type="number"
            min={min}
            max={max}
            value={draft ?? value}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
                if (e.key === "Enter") commit()
                if (e.key === "Escape") setDraft(null)
            }}
        />
    )
}
