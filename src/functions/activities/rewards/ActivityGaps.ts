// Run-level accumulator for promotion types PromotionActivityRunner cannot
// solve. Surfacing them as an ACTIVITY-GAPS summary is what tells us when
// Microsoft ships a new promotionType worth implementing (fork).

export interface SkippedActivity {
    type: string
    title: string
    points: number
}

export class ActivityGaps {
    private readonly entries: SkippedActivity[] = []

    add(entry: SkippedActivity): void {
        this.entries.push(entry)
    }

    summarize(): { type: string; count: number; points: number }[] {
        const byType = new Map<string, { type: string; count: number; points: number }>()
        for (const entry of this.entries) {
            const group = byType.get(entry.type) ?? { type: entry.type, count: 0, points: 0 }
            group.count++
            group.points += entry.points
            byType.set(entry.type, group)
        }
        return [...byType.values()]
    }

    clear(): void {
        this.entries.length = 0
    }

    get size(): number {
        return this.entries.length
    }
}
