export interface PointsReconciliation {
    collectedPoints: number
    redeemedPoints: number
}

/**
 * Separates "points earned" from the raw balance delta of a run.
 *
 * An auto-redemption that fires mid-run drags the final balance below the
 * starting one, so the delta alone would report a huge negative "gain"
 * (17/08: 14338 -> 50 read as -14288 collected). Earning is never negative:
 * when the delta drops below zero a redemption certainly happened, and the
 * per-activity credits in pointsBySource are the best available measure of
 * what the run actually earned. A positive delta stays authoritative because
 * it also captures async credits that bySource missed.
 */
export function reconcileCollectedPoints(input: {
    initialPoints: number
    finalPoints: number
    pointsBySource: Record<string, number>
}): PointsReconciliation {
    const balanceDelta = input.finalPoints - input.initialPoints
    if (balanceDelta >= 0) {
        return { collectedPoints: balanceDelta, redeemedPoints: 0 }
    }

    const earnedBySource = Object.values(input.pointsBySource).reduce((sum, gained) => sum + gained, 0)
    return {
        collectedPoints: earnedBySource,
        redeemedPoints: earnedBySource - balanceDelta
    }
}
