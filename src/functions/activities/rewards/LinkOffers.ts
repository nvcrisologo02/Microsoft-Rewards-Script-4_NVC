import type { Page } from 'patchright'

import { URLs } from '../../../constants/urls'
import { BaseActivity } from '../BaseActivity'
import { SearchQueryLedger } from '../../SearchQueryLedger'

const MAX_LINK_OFFERS = 6

// "Seguir ganando" cards are plain links to Bing daily offers (PROGRAMNAME=BingDailyOfferIN,
// QuoteOfTheDay...). They carry no offerId/hash - Bing credits them on visiting the URL with
// the form code while logged in. Completed ones are marked with rnoreward=1 in the href.
const LINK_OFFER_PATTERN = /https:\/\/(?:www\.)?bing\.com\/[^"'\s\\<>]*PROGRAMNAME=[^"'\s\\<>]*/g

export function linkOfferVisitKey(email: string, url: string): string {
    const form = /[?&]form=([A-Za-z0-9]+)/i.exec(url)?.[1] ?? url
    return `${email}|${form}`.toLowerCase()
}

export function filterLinkOfferUrls(rawUrls: string[]): string[] {
    const seen = new Set<string>()
    const out: string[] = []

    for (const raw of rawUrls) {
        const url = raw.trim()
        if (!/PROGRAMNAME=/i.test(url)) continue
        if (/rnoreward=1/i.test(url)) continue

        // Cards can share the same offer (e.g. both puzzles use form=ML2BF0) - dedupe by form code
        const key = /[?&]form=([A-Za-z0-9]+)/i.exec(url)?.[1]?.toUpperCase() ?? url
        if (seen.has(key)) continue
        seen.add(key)
        out.push(url)
    }

    return out.slice(0, MAX_LINK_OFFERS)
}

export class LinkOffers extends BaseActivity {
    public async doBingLinkOffers() {
        if (this.bot.isMobile) return
        if (!this.bot.config.activities.linkOffers) {
            this.bot.logger.info(
                this.bot.isMobile,
                'LINK-OFFERS',
                'Skipping Bing link offers (activities.linkOffers=false)'
            )
            return
        }

        const page = this.bot.mainDesktopPage
        if (!page || page.isClosed()) {
            this.bot.logger.debug(this.bot.isMobile, 'LINK-OFFERS', 'No desktop page available, skipping')
            return
        }

        try {
            // Completed cards keep rendering without their rnoreward=1 marker for a while,
            // so remember which offers each account already visited today
            const path = await import('path')
            const visitedLedger = new SearchQueryLedger(
                path.join(path.resolve(process.cwd(), this.bot.config.sessionPath), 'link-offers-history')
            )
            visitedLedger.cleanup()
            const visitedToday = visitedLedger.load()
            const accountEmail = (this.bot.currentAccountEmail ?? '').toLowerCase()

            const discovered = [...visitedToday].filter(key => key.startsWith('discovered|'))
            if (discovered.length) {
                const pendingKnown = discovered.filter(
                    key => !visitedToday.has(`${accountEmail}|${key.slice('discovered|'.length)}`)
                )
                if (!pendingKnown.length) {
                    this.bot.logger.info(
                        this.bot.isMobile,
                        'LINK-OFFERS',
                        `All ${discovered.length} link offer(s) discovered today were already visited by this account, skipping the /earn render`
                    )
                    return
                }
            }

            const collected = await this.collectLinkOfferUrls(page)
            for (const url of collected) visitedLedger.record(this.linkOfferDiscoveryKey(url))
            const urls = collected.filter(url => !visitedToday.has(linkOfferVisitKey(accountEmail, url)))

            if (!urls.length) {
                this.bot.logger.info(
                    this.bot.isMobile,
                    'LINK-OFFERS',
                    collected.length
                        ? `All ${collected.length} link offer(s) already visited today, skipping`
                        : 'No pending Bing link offers found on /earn'
                )
                return
            }

            this.bot.logger.info(
                this.bot.isMobile,
                'LINK-OFFERS',
                `Found ${urls.length} pending link offer(s) | ${urls.join(' | ')}`
            )

            let oldBalance = await this.bot.browser.func.getCurrentPoints()
            const startBalance = oldBalance

            for (const url of urls) {
                try {
                    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
                    visitedLedger.record(linkOfferVisitKey(accountEmail, url))
                    await this.bot.utils.wait(this.bot.utils.randomDelay(8000, 12000))

                    const newBalance = await this.bot.browser.func.getCurrentPoints()
                    const gained = newBalance - oldBalance

                    if (gained > 0) {
                        this.bot.creditPoints('linkOffers', gained, newBalance)
                        oldBalance = newBalance
                        this.bot.logger.info(
                            this.bot.isMobile,
                            'LINK-OFFERS',
                            `Link offer credited | pointsGained=${gained} | currentBalance=${newBalance} | url=${url}`,
                            'green'
                        )
                    } else {
                        this.bot.logger.info(
                            this.bot.isMobile,
                            'LINK-OFFERS',
                            `Link offer visited, credit not reflected yet (offers credit with delay) | url=${url}`
                        )
                    }
                } catch (error) {
                    this.bot.logger.warn(
                        this.bot.isMobile,
                        'LINK-OFFERS',
                        `Error visiting link offer | url=${url} | ${error instanceof Error ? error.message : String(error)}`
                    )
                }

                await this.bot.utils.wait(this.bot.utils.randomDelay(3000, 8000))
            }

            await page.goto(URLs.bing.origin).catch(() => {})

            // Bing daily offers credit asynchronously - settle, then report the batch outcome
            await this.bot.utils.wait(this.bot.utils.randomDelay(20000, 30000))
            const settledBalance = await this.bot.browser.func.getCurrentPoints()
            const batchGained = settledBalance - startBalance
            if (batchGained > 0) {
                // Keep the balance in sync even if the settle read came back lower than the
                // last per-offer read: later activities seed their old balance from it
                this.bot.userData.currentPoints = settledBalance
                this.bot.creditPoints('linkOffers', settledBalance - oldBalance)
                this.bot.logger.info(
                    this.bot.isMobile,
                    'LINK-OFFERS',
                    `Link offers batch complete | offersVisited=${urls.length} | pointsGained=${batchGained} | currentBalance=${settledBalance}`,
                    'green'
                )
            } else {
                this.bot.logger.warn(
                    this.bot.isMobile,
                    'LINK-OFFERS',
                    `Link offers batch did not credit | offersVisited=${urls.length} | currentBalance=${settledBalance}`
                )
            }
        } catch (error) {
            this.bot.logger.warn(
                this.bot.isMobile,
                'LINK-OFFERS',
                `Link offer sweep failed | ${error instanceof Error ? error.message : String(error)}`
            )
        }
    }

    private async collectLinkOfferUrls(page: Page): Promise<string[]> {
        const html = await this.bot.browser.func.getRewardsPageHtml(URLs.rewards.earn, '/earn')
        let urls = filterLinkOfferUrls(
            (html ?? '').replace(/&amp;/g, '&').replace(/\\u0026/gi, '&').match(LINK_OFFER_PATTERN) ?? []
        )
        if (urls.length) return urls

        // Section only exists in the hydrated DOM, below the fold and lazily rendered -
        // render /earn, scroll through the page to trigger it, then scrape hrefs
        try {
            await page.goto(URLs.rewards.earn, { waitUntil: 'domcontentloaded', timeout: 30000 })
            await this.bot.utils.wait(3000)

            for (let step = 0; step < 8; step++) {
                await page.mouse.wheel(0, 1200).catch(() => {})
                await page.evaluate(() => window.scrollBy(0, window.innerHeight)).catch(() => {})
                await this.bot.utils.wait(800)
                const found = await page
                    .locator('a[href*="PROGRAMNAME="]')
                    .count()
                    .catch(() => 0)
                if (found > 0) break
            }
            await page.waitForSelector('a[href*="PROGRAMNAME="]', { timeout: 10000 }).catch(() => {})

            const hrefs = await page.$$eval('a[href*="PROGRAMNAME="]', links =>
                links.map(link => (link as HTMLAnchorElement).href)
            )
            urls = filterLinkOfferUrls(hrefs)

            const totalAnchors = await page
                .locator('a')
                .count()
                .catch(() => -1)
            this.bot.logger.info(
                this.bot.isMobile,
                'LINK-OFFERS',
                `DOM scrape | url=${page.url()} | totalAnchors=${totalAnchors} | programAnchors=${hrefs.length} | pending=${urls.length}`
            )
            if (!urls.length) {
                const path = await import('path')
                const shotPath = path.join(
                    path.resolve(process.cwd(), this.bot.config.sessionPath),
                    'link-offers-debug.png'
                )
                await page.screenshot({ path: shotPath, fullPage: true }).catch(() => {})
                this.bot.logger.info(this.bot.isMobile, 'LINK-OFFERS', `Debug screenshot saved | ${shotPath}`)
            }
        } catch (error) {
            this.bot.logger.debug(
                this.bot.isMobile,
                'LINK-OFFERS',
                `DOM scrape failed | ${error instanceof Error ? error.message : String(error)}`
            )
        }
        return urls
    }

    private linkOfferDiscoveryKey(url: string): string {
        const form = /[?&]form=([A-Za-z0-9]+)/i.exec(url)?.[1] ?? url
        return `discovered|${form}`.toLowerCase()
    }
}
