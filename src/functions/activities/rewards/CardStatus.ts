import type { Page } from 'patchright'

// Structural status of an /earn card, read from markers rather than text: accounts render in
// the account locale, so a status vocabulary would be per-language guesswork. The selectors
// mirror upstream v5's RewardCardParser.
export interface LinkCardStatus {
    url: string
    complete: boolean
    locked: boolean
    section: string
    points: number
}

export type SkipReason = 'complete' | 'locked'

// A card with no recognised marker stays pending: a missed visit costs points, an extra one
// costs nothing. The same offer can render twice, so a URL is pending if any instance is.
export function splitLinkCardsByStatus(cards: LinkCardStatus[]): {
    pendingUrls: string[]
    skipped: Array<LinkCardStatus & { reason: SkipReason }>
} {
    const pending = new Set<string>()
    for (const card of cards) {
        if (!card.complete && !card.locked) pending.add(card.url)
    }

    const skipped = new Map<string, LinkCardStatus & { reason: SkipReason }>()
    for (const card of cards) {
        if (pending.has(card.url) || skipped.has(card.url)) continue
        skipped.set(card.url, { ...card, reason: card.complete ? 'complete' : 'locked' })
    }

    return { pendingUrls: [...pending], skipped: [...skipped.values()] }
}

export async function readLinkCardStatuses(page: Page): Promise<LinkCardStatus[]> {
    return page.$$eval('a[href*="PROGRAMNAME="]', anchors =>
        anchors.map(anchor => {
            const card = anchor.closest('.promo_cont') ?? anchor
            const badge = card.querySelector('.rounded-cornerCircular p.text-metadata, .point_cont .point')
            // Only a disabled marker inside the card counts: an open modal can make the whole
            // page inert, which would otherwise read every card as locked
            const disabled = anchor.closest('[aria-disabled="true"], [data-disabled], [disabled], [inert]')
            return {
                url: (anchor as HTMLAnchorElement).href,
                complete: Boolean(card.querySelector('.bg-statusSuccessRewardsBg')),
                locked: Boolean(
                    (disabled && card.contains(disabled)) ||
                    card.querySelector('.locked_point, .locked_level_required_text, #locked_level_required_text')
                ),
                section: anchor.closest('section[id]')?.id ?? '',
                points: Number((badge?.textContent ?? '').replace(/[^0-9]/g, '')) || 0
            }
        })
    )
}
