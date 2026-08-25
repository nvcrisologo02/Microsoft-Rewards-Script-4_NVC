import { BaseActivity } from '../BaseActivity'
import { reportOfferActivity } from '../api/ReportPromotion'
import type { DashboardData } from '../../../interface/DashboardData'

const MAX_SWEEP_OFFERS = 10

export class EarnSweep extends BaseActivity {
    public async sweepEarnSnapshotOffers(data: DashboardData) {
        try {
            const refreshed = await this.bot.browser.func.refreshEarnSnapshot()
            if (refreshed && (!this.bot.reactSnapshot || refreshed.offers.length >= this.bot.reactSnapshot.offers.length)) {
                this.bot.reactSnapshot = refreshed
            }

            const knownIds = new Set<string>()
            const todayKey = this.bot.utils.getFormattedDate()
            for (const promo of data.dashboard.dailySetPromotions[todayKey] ?? []) knownIds.add(promo.offerId)
            for (const promo of data.dashboard.morePromotions ?? []) knownIds.add(promo.offerId)
            for (const promo of data.dashboard.morePromotionsWithoutPromotionalItems ?? []) knownIds.add(promo.offerId)
            for (const card of data.dashboard.punchCards ?? []) {
                for (const child of card.childPromotions ?? []) knownIds.add(child.offerId)
            }

            const offers = this.bot.reactSnapshot?.offers ?? []
            const reportableOffers = offers.filter(offer => offer.reportable && !offer.isCompleted)
            let skippedKnown = 0
            let skippedZeroPoints = 0
            const candidates = reportableOffers
                .filter(offer => {
                    if (knownIds.has(offer.offerId)) {
                        skippedKnown++
                        return false
                    }
                    if (this.bot.config.skipNonPointTasks && offer.points <= 0) {
                        skippedZeroPoints++
                        return false
                    }
                    return true
                })
                .slice(0, MAX_SWEEP_OFFERS)

            this.bot.logger.info(
                this.bot.isMobile,
                'EARN-SWEEP',
                `Sweep summary | snapshotOffers=${offers.length} | reportable=${reportableOffers.length} | candidates=${candidates.length} | skippedKnown=${skippedKnown} | skippedZeroPoints=${skippedZeroPoints}`
            )

            if (!candidates.length) {
                if (reportableOffers.length) {
                    this.bot.logger.info(
                        this.bot.isMobile,
                        'EARN-SWEEP',
                        `Reportable but excluded | ${reportableOffers
                            .map(
                                offer =>
                                    `${offer.offerId}[points=${offer.points} known=${knownIds.has(offer.offerId)}] "${offer.title}"`
                            )
                            .join(', ')}`
                    )
                }
                return
            }

            this.bot.logger.info(
                this.bot.isMobile,
                'EARN-SWEEP',
                `Found ${candidates.length} reportable offer(s) on /earn not covered by dashboard data | ${candidates
                    .map(offer => `${offer.offerId}[points=${offer.points}]`)
                    .join(', ')}`
            )

            for (const offer of candidates) {
                try {
                    const { status, acknowledged, gained, newBalance } = await reportOfferActivity(
                        this.bot,
                        offer,
                        { offerId: offer.offerId },
                        'earnSweep'
                    )

                    if (gained > 0) {
                        this.bot.logger.info(
                            this.bot.isMobile,
                            'EARN-SWEEP',
                            `Claimed "${offer.title}" | offerId=${offer.offerId} | pointsGained=${gained} | currentBalance=${newBalance}`,
                            'green'
                        )
                    } else {
                        this.bot.logger.warn(
                            this.bot.isMobile,
                            'EARN-SWEEP',
                            `Offer not credited | offerId=${offer.offerId} | title="${offer.title}" | status=${status} | acknowledged=${acknowledged}`
                        )
                    }
                } catch (error) {
                    this.bot.logger.error(
                        this.bot.isMobile,
                        'EARN-SWEEP',
                        `Error reporting offer | offerId=${offer.offerId} | message=${error instanceof Error ? error.message : String(error)}`
                    )
                }

                await this.bot.utils.wait(this.bot.utils.randomDelay(5000, 15000))
            }
        } catch (error) {
            this.bot.logger.warn(
                this.bot.isMobile,
                'EARN-SWEEP',
                `Sweep failed | ${error instanceof Error ? error.message : String(error)}`
            )
        }
    }
}
