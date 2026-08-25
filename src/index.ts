import { AsyncLocalStorage } from 'node:async_hooks'
import cluster from 'cluster'
import path from 'path'
import type { BrowserContext, Cookie, Page } from 'patchright'
import pkg from '../package.json'

import type { BrowserFingerprintWithHeaders } from 'fingerprint-generator'

import Browser from './browser/Browser'
import BrowserFunc from './browser/BrowserFunc'
import BrowserUtils from './browser/BrowserUtils'
import ReactFunc from './browser/ReactFunc'
import type { PageSnapshot } from './browser/ReactFunc'

import { IpcLog, Logger } from './logging/Logger'
import Utils, { isBrowserClosedError } from './util/Utils'
import { loadAccounts, loadConfig } from './util/Load'
import { closeSessionStore, loadResolvedRegion, saveResolvedRegion } from './util/SessionStore'
import { checkNodeVersion } from './util/Validator'
import { runScheduled } from './util/Scheduler'
import { formatRunSummary, formatPointsBySource } from './util/RunSummary'
import { EarningsHistory, ZERO_STREAK_ALERT_THRESHOLD } from './util/EarningsHistory'
import { reconcileCollectedPoints } from './util/PointsReconciliation'
import { installTlsPeerCertificateGuard } from './util/TlsGuard'
import { fatalErrorGuard } from './util/FatalErrorGuard'
import { ActivityGaps } from './functions/activities/rewards/ActivityGaps'
import { normalizeCountry, resolveAccountLocale } from './util/Locale'
import type { AccountLocale } from './util/Locale'

import { Login } from './browser/auth/Login'
import Activities from './functions/Activities'
import { SearchManager } from './functions/activities/search/SearchManager'

import type { Account } from './interface/Account'
import HttpClient from './util/Http'
import { sendDiscord, flushDiscordQueue } from './logging/Discord'
import { sendNtfy, flushNtfyQueue } from './logging/Ntfy'
import { sendTelegram, flushTelegramQueue } from './logging/Telegram'
import { sendEmail, emailEnabled } from './logging/Email'
import type { DashboardData } from './interface/DashboardData'
import type { AppDashboardData } from './interface/AppDashBoardData'
import type { AppEarnablePoints } from './interface/Points'

// At module scope, not inside main(): cluster.fork() re-runs this file, and the guard must
// be in place before the first page.request.* call in either the primary or a worker.
installTlsPeerCertificateGuard()

interface ExecutionContext {
    isMobile: boolean
    account: Account
}

interface BrowserSession {
    context: BrowserContext
    fingerprint: BrowserFingerprintWithHeaders
}

interface AccountStats {
    email: string
    initialPoints: number
    finalPoints: number
    collectedPoints: number
    duration: number
    success: boolean
    error?: string
}

interface AccountRunResult {
    initialPoints: number
    collectedPoints: number
    /** Real end-of-run balance. Not initial+collected: a redemption mid-run breaks that identity. */
    finalPoints?: number
    skippedForBotWarning?: boolean
}

const executionContext = new AsyncLocalStorage<ExecutionContext>()

export function getCurrentContext(): ExecutionContext {
    const context = executionContext.getStore()
    if (!context) {
        return { isMobile: false, account: {} as Account }
    }
    return context
}

async function flushAllWebhooks(timeoutMs = 5000): Promise<void> {
    await Promise.allSettled([flushDiscordQueue(timeoutMs), flushNtfyQueue(timeoutMs), flushTelegramQueue(timeoutMs)])
    closeSessionStore()
}

interface UserData {
    userName: string
    geoLocale: string
    langCode: string
    timezoneOffset: string
    initialPoints: number
    currentPoints: number
    gainedPoints: number
}

export class MicrosoftRewardsBot {
    public logger: Logger
    public config
    public utils: Utils
    public activities: Activities = new Activities(this)
    public browser: { func: BrowserFunc; utils: BrowserUtils; react: ReactFunc }

    public mainMobilePage!: Page
    public mainDesktopPage!: Page

    public userData: UserData
    public pointsBySource: Record<string, number> = {}
    public activityGaps = new ActivityGaps()
    public accountLocale: AccountLocale

    /**
     * Records a credit and attributes it to the mechanism that earned it, so a
     * run summary can show which channel is (or is no longer) producing points.
     */
    public creditPoints(source: string, amount: number, newBalance?: number): void {
        if (!Number.isFinite(amount) || amount <= 0) return
        if (typeof newBalance === 'number') this.userData.currentPoints = newBalance
        this.userData.gainedPoints = (this.userData.gainedPoints ?? 0) + amount
        this.pointsBySource[source] = (this.pointsBySource[source] ?? 0) + amount
    }

    public nextActions: Record<string, string> = {}
    public nextRouterStateTree = ''
    public reactSnapshot: PageSnapshot | null = null
    public reactSnapshots: { mobile: PageSnapshot | null; desktop: PageSnapshot | null } = {
        mobile: null,
        desktop: null
    }
    public searchTopicsCache: { key: string; topics: Promise<string[]> } | null = null

    public accessToken = ''
    public cookies: { mobile: Cookie[]; desktop: Cookie[] }
    private fingerprintMobile?: BrowserFingerprintWithHeaders
    private fingerprintDesktop?: BrowserFingerprintWithHeaders

    get fingerprint(): BrowserFingerprintWithHeaders {
        const ctx = this.isMobile ? this.fingerprintMobile : this.fingerprintDesktop
        return (ctx ?? this.fingerprintMobile ?? this.fingerprintDesktop) as BrowserFingerprintWithHeaders
    }

    private browserFactory: Browser = new Browser(this)
    private accounts: Account[]
    private searchManager: SearchManager
    private login = new Login(this)

    public http!: HttpClient

    constructor() {
        this.userData = {
            userName: '',
            geoLocale: 'US',
            langCode: 'en',
            timezoneOffset: '60',
            initialPoints: 0,
            currentPoints: 0,
            gainedPoints: 0
        }
        this.accountLocale = resolveAccountLocale({ langCode: 'en', geoLocale: 'US' })
        this.logger = new Logger(this)
        this.accounts = []
        this.cookies = { mobile: [], desktop: [] }
        this.utils = new Utils()
        this.searchManager = new SearchManager(this)
        this.browser = {
            func: new BrowserFunc(this),
            utils: new BrowserUtils(this),
            react: new ReactFunc(this)
        }
        this.config = loadConfig()
    }

    get isMobile(): boolean {
        return getCurrentContext().isMobile
    }

    get currentAccountEmail(): string | null {
        return getCurrentContext().account?.email || null
    }

    async refreshCurrentRewardsContext(reason: string): Promise<boolean> {
        const context = getCurrentContext()
        const account = context.account
        let page = context.isMobile ? this.mainMobilePage : this.mainDesktopPage
        let recoverySession: BrowserSession | null = null
        let refreshSucceeded = false

        if (!account?.email) {
            this.logger.debug(
                this.isMobile,
                'CONTEXT-REFRESH',
                `Cannot refresh rewards context | reason=${reason} | account=unavailable`
            )
            return false
        }

        try {
            this.logger.warn(
                this.isMobile,
                'CONTEXT-REFRESH',
                `Refreshing rewards browser context after request failure | reason=${reason}`
            )

            if (!page || page.isClosed()) {
                recoverySession = await this.browserFactory.createBrowser(account)
                page = await recoverySession.context.newPage()
                if (context.isMobile) {
                    this.mainMobilePage = page
                    this.fingerprintMobile = recoverySession.fingerprint
                } else {
                    this.mainDesktopPage = page
                    this.fingerprintDesktop = recoverySession.fingerprint
                }

                await this.login.login(page, account)
            } else {
                this.nextActions = {}
                this.nextRouterStateTree = ''
                this.reactSnapshot = null
                await this.browser.func.synchronizeActiveBrowserCookies('CONTEXT-REFRESH-COOKIE-SEED', true)
                try {
                    await this.browser.func.bootstrap(page)
                } catch {
                    await this.login.login(page, account)
                }
            }

            await this.browser.func.checkpointActiveSession('CONTEXT-REFRESH')

            const refreshedCookies = await page.context().cookies()
            this.logger.info(
                this.isMobile,
                'CONTEXT-REFRESH',
                `Rewards context refreshed successfully | cookies=${refreshedCookies.length}`,
                'green'
            )
            refreshSucceeded = true
            return true
        } catch (error) {
            this.logger.error(
                this.isMobile,
                'CONTEXT-REFRESH',
                `Rewards context refresh failed | reason=${reason} | message=${error instanceof Error ? error.message : String(error)}`
            )
            return false
        } finally {
            if (recoverySession) {
                await this.browser.func.closeBrowser(recoverySession.context, account.email, refreshSucceeded)
            }
        }
    }

    async initialize(): Promise<void> {
        this.accounts = loadAccounts()
        this.warnExperimental()
    }

    private warnExperimental(): void {
        const exp = this.config.experimental
        const searchFeatures = [exp.apiSearch && 'apiSearch', exp.apiSearchOnBing && 'apiSearchOnBing'].filter(
            Boolean
        ) as string[]

        if (searchFeatures.length) {
            this.logger.warn(
                'main',
                'EXPERIMENTAL',
                `${searchFeatures.join(' + ')} enabled - these perform searches over HTTP with no real browser. ` +
                    `This path is EXPERIMENTAL and UNSAFE and may get your account flagged or banned. ` +
                    `Disable it under config.experimental if you are unsure.`,
                'redBright'
            )
        }

        if (exp.edgeBrowsing) {
            this.logger.warn(
                'main',
                'EXPERIMENTAL',
                'edgeBrowsing enabled - the Edge browsing activity will be reported over HTTP in the background. ' +
                    'This integration is experimental; disable it under config.experimental if it behaves unexpectedly.'
            )
        }
    }

    /**
     * The API server chains extra passes after a run to pick up points that
     * credit late, and marks each one with RERUN_PASS. Surfacing it keeps the
     * log and the summary emails distinguishable.
     */
    private rerunPassLabel(): string {
        const pass = Number(process.env.RERUN_PASS)
        return Number.isSafeInteger(pass) && pass > 1 ? ` | Pass: ${pass}` : ''
    }

    /** The same marker, worded for an email subject line. */
    private rerunPassSubject(): string {
        return this.rerunPassLabel().replace(' | Pass:', ' · repesca')
    }

    async run(): Promise<void> {
        const totalAccounts = this.accounts.length
        const runStartTime = Date.now()

        this.logger.info(
            'main',
            'RUN-START',
            // The pass marker goes last on purpose: the dashboard's log parser
            // matches this line by prefix, so nothing may be inserted mid-string.
            `Starting Microsoft Rewards Script | v${pkg.version} | Accounts: ${totalAccounts} | Clusters: ${this.config.clusters}${this.rerunPassLabel()}`
        )

        if (emailEnabled()) {
            void sendEmail(
                `Rewards: run iniciado (${totalAccounts} cuentas)${this.rerunPassSubject()}`,
                `El bot de Microsoft Rewards ha arrancado.\n\n` +
                    `Cuentas: ${totalAccounts}\n` +
                    `Clusters: ${this.config.clusters}\n` +
                    `Hora de inicio: ${new Date().toLocaleString('es-ES')}`
            )
        }

        if (this.config.clusters > 1) {
            if (cluster.isPrimary) {
                await this.runMaster(runStartTime)
            } else {
                this.runWorker(runStartTime)
            }
        } else {
            await this.runTasks(this.accounts, runStartTime)
        }
    }

    /**
     * Logs the promotion types the runner could not solve this account, so a new
     * Microsoft promotionType shows up in the logs instead of dying silently.
     */
    private reportActivityGaps(): void {
        const groups = this.activityGaps.summarize()
        if (!groups.length) return
        const detail = groups.map(g => `${g.type} x${g.count}${g.points > 0 ? ` (${g.points} pts)` : ''}`).join(' | ')
        const message = `Unsupported activity types this run: ${detail}`
        if (groups.some(g => g.points > 0)) this.logger.warn('main', 'ACTIVITY-GAPS', message)
        else void this.logger.info('main', 'ACTIVITY-GAPS', message)
        this.activityGaps.clear()
    }

    private logRunSummary(stats: AccountStats[], runStartTime: number): void {
        this.logger.info(
            'main',
            'RUN-SUMMARY',
            '\n' +
                formatRunSummary(
                    stats.map(s => ({
                        email: s.email,
                        collectedPoints: s.collectedPoints,
                        finalPoints: s.finalPoints,
                        durationSeconds: s.duration,
                        success: s.success
                    })),
                    (Date.now() - runStartTime) / 1000
                ),
            undefined,
            { skipWebhook: true }
        )
    }

    private async sendSummaryEmail(stats: AccountStats[], runStartTime: number): Promise<void> {
        if (!emailEnabled()) return

        const totalCollected = stats.reduce((sum, s) => sum + s.collectedPoints, 0)
        const totalFinal = stats.reduce((sum, s) => sum + s.finalPoints, 0)
        const okCount = stats.filter(s => s.success).length
        const totalMinutes = ((Date.now() - runStartTime) / 1000 / 60).toFixed(1)

        const detail = stats
            .map(
                s =>
                    `${s.success ? '[OK]' : '[X]'} ${s.email} | +${s.collectedPoints} pts | balance ${s.finalPoints}${
                        s.error ? ` | ${s.error}` : ''
                    }`
            )
            .join('\n')

        const body =
            `Resumen de la ejecucion de Microsoft Rewards\n\n` +
            `Cuentas correctas: ${okCount}/${stats.length}\n` +
            `Puntos ganados: +${totalCollected}\n` +
            `Balance total: ${totalFinal}\n` +
            `Duracion: ${totalMinutes} min\n` +
            `Fin: ${new Date().toLocaleString('es-ES')}\n\n` +
            `Detalle por cuenta:\n${detail}\n`

        await sendEmail(
            `Rewards: resumen ${okCount}/${stats.length} (+${totalCollected} pts)${this.rerunPassSubject()}`,
            body
        )
    }

    private async runMaster(runStartTime: number): Promise<void> {
        void this.logger.info('main', 'CLUSTER-PRIMARY', `Primary process started | PID: ${process.pid}`)

        const accounts = [...this.accounts]
        const maxConcurrent = Math.max(1, Math.min(this.config.clusters, accounts.length))

        void this.logger.info(
            'main',
            'SCHEDULER',
            `Scheduler | accounts=${accounts.length} | maxConcurrent=${maxConcurrent} | shuffle=${this.config.shuffleAccounts ? 'on' : 'off'}`
        )

        const allAccountStats: AccountStats[] = []
        let hadWorkerFailure = false

        const runOne = (account: Account): Promise<void> =>
            new Promise<void>(resolve => {
                const worker = cluster.fork()
                worker.send?.({ chunk: [account], runStartTime })

                let settled = false

                worker.on('message', (msg: { __ipcLog?: IpcLog; __stats?: AccountStats[] }) => {
                    if (msg.__stats) {
                        allAccountStats.push(...msg.__stats)
                    }

                    const log = msg.__ipcLog
                    if (log && typeof log.content === 'string') {
                        const { webhook } = this.config
                        const { content, level } = log

                        if (webhook.discord?.enabled && webhook.discord.url) {
                            sendDiscord(webhook.discord.url, content, level)
                        }
                        if (webhook.ntfy?.enabled && webhook.ntfy.url) {
                            sendNtfy(webhook.ntfy, content, level)
                        }
                        if (webhook.telegram?.enabled && webhook.telegram.botToken && webhook.telegram.chatId) {
                            sendTelegram(webhook.telegram, content, level)
                        }
                    }
                })

                worker.on('exit', (code, signal) => {
                    if (settled) {
                        return
                    }
                    settled = true

                    const failed = (code ?? 0) !== 0 || Boolean(signal)
                    if (failed) {
                        hadWorkerFailure = true
                    }

                    this.logger.warn(
                        'main',
                        'CLUSTER-WORKER-EXIT',
                        `Worker ${worker.process.pid ?? '?'} exit | Code: ${code ?? 'n/a'} | Signal: ${signal ?? 'n/a'}`
                    )

                    resolve()
                })

                worker.on('error', error => {
                    if (settled) {
                        return
                    }
                    settled = true

                    hadWorkerFailure = true

                    this.logger.error(
                        'main',
                        'CLUSTER-WORKER-ERROR',
                        `Worker ${worker.process.pid ?? '?'} error | ${error instanceof Error ? error.message : String(error)}`
                    )

                    resolve()
                })
            })

        await runScheduled(accounts, account => runOne(account), {
            maxConcurrent,
            shuffle: this.config.shuffleAccounts,
            jitterMs: () =>
                this.utils.randomDelay(this.config.accountStartDelay.min, this.config.accountStartDelay.max),
            wait: (msDelay: number) => this.utils.wait(msDelay),
            shuffleArray: <T>(a: T[]): T[] => this.utils.shuffleArray(a),
            onError: (_item, error) => {
                hadWorkerFailure = true
                void this.logger.error(
                    'main',
                    'SCHEDULER-ERROR',
                    `Account task error: ${error instanceof Error ? error.message : String(error)}`
                )
            }
        })

        const totalCollectedPoints = allAccountStats.reduce((sum, s) => sum + s.collectedPoints, 0)
        const totalInitialPoints = allAccountStats.reduce((sum, s) => sum + s.initialPoints, 0)
        const totalFinalPoints = allAccountStats.reduce((sum, s) => sum + s.finalPoints, 0)
        const totalDurationMinutes = ((Date.now() - runStartTime) / 1000 / 60).toFixed(1)

        this.logRunSummary(allAccountStats, runStartTime)

        this.logger.info(
            'main',
            'RUN-END',
            `Completed all accounts | accountsProcessed=${allAccountStats.length} | pointsGained=${totalCollectedPoints} | previousBalance=${totalInitialPoints} | currentBalance=${totalFinalPoints} | runtimeMinutes=${totalDurationMinutes}`,
            'green'
        )

        await this.sendSummaryEmail(allAccountStats, runStartTime)
        await flushAllWebhooks()
        process.exit(hadWorkerFailure ? 1 : 0)
    }

    private runWorker(runStartTimeFromMaster?: number): void {
        void this.logger.info('main', 'CLUSTER-WORKER-START', `Worker spawned | PID: ${process.pid}`)

        process.on('message', async ({ chunk, runStartTime }: { chunk: Account[]; runStartTime: number }) => {
            void this.logger.info(
                'main',
                'CLUSTER-WORKER-TASK',
                `Worker ${process.pid} received ${chunk.length} accounts.`
            )

            try {
                const stats = await this.runTasks(chunk, runStartTime ?? runStartTimeFromMaster ?? Date.now())

                if (process.send) {
                    process.send({ __stats: stats })
                }

                await flushAllWebhooks()
                process.exit(0)
            } catch (error) {
                this.logger.error(
                    'main',
                    'CLUSTER-WORKER-ERROR',
                    `Worker task crash: ${error instanceof Error ? error.message : String(error)}`
                )

                await flushAllWebhooks()
                process.exit(1)
            }
        })
    }

    private async runTasks(accounts: Account[], runStartTime: number): Promise<AccountStats[]> {
        const accountStats: AccountStats[] = []

        const ordered =
            accounts.length > 1 && this.config.shuffleAccounts ? this.utils.shuffleArray([...accounts]) : accounts

        for (let accountIndex = 0; accountIndex < ordered.length; accountIndex++) {
            const account = ordered[accountIndex]!

            if (accountIndex > 0) {
                await this.utils.wait(
                    this.utils.randomDelay(this.config.accountStartDelay.min, this.config.accountStartDelay.max)
                )
            }
            const accountStartTime = Date.now()
            const accountEmail = account.email
            this.userData.userName = this.utils.getEmailUsername(accountEmail)
            this.userData.timezoneOffset = String(new Date().getTimezoneOffset())

            try {
                const cachedRegion =
                    account.geoLocale === 'auto' ? loadResolvedRegion(this.config.sessionPath, accountEmail) : undefined
                this.accountLocale = resolveAccountLocale(account, cachedRegion)
                this.userData.langCode = this.accountLocale.language
                this.userData.geoLocale = this.accountLocale.country ?? 'US'

                this.logger.info(
                    'main',
                    'ACCOUNT-START',
                    `Starting account: ${accountEmail} | geoLocale: ${account.geoLocale} | locale: ${this.accountLocale.locale}${
                        cachedRegion ? ` | cachedRegion: ${cachedRegion}` : ''
                    }`
                )

                this.http = new HttpClient(account.proxy, {
                    'Accept-Language': this.accountLocale.acceptLanguage
                })

                // Guarded so that an error escaping into the event loop fails this account
                // instead of the whole run; the catch below only sees the flow's own errors.
                const result: AccountRunResult | undefined = await fatalErrorGuard.guard(
                    this.Main(account).catch(error => {
                        void this.logger.error(
                            true,
                            'FLOW',
                            `Mobile flow failed for ${accountEmail}: ${error instanceof Error ? error.message : String(error)}`
                        )
                        return undefined
                    })
                    )

                const durationSeconds = ((Date.now() - accountStartTime) / 1000).toFixed(1)

                if (result) {
                    const collectedPoints = result.collectedPoints ?? 0
                    const accountInitialPoints = result.initialPoints ?? 0
                    // The real balance when Main reports it: after a mid-run redemption
                    // initial+collected no longer equals what the account actually holds.
                    const accountFinalPoints = result.finalPoints ?? accountInitialPoints + collectedPoints

                    if (result.skippedForBotWarning) {
                        accountStats.push({
                            email: accountEmail,
                            initialPoints: accountInitialPoints,
                            finalPoints: accountInitialPoints,
                            collectedPoints: 0,
                            duration: parseFloat(durationSeconds),
                            success: false,
                            error: 'Microsoft bot-score warning detected'
                        })

                        this.logger.warn(
                            'main',
                            'ACCOUNT-SKIP',
                            `Skipped account: ${accountEmail} | reason=Fraud_UserWarning_BotScore_UX | durationSeconds=${durationSeconds}`
                        )
                    } else {
                        accountStats.push({
                            email: accountEmail,
                            initialPoints: accountInitialPoints,
                            finalPoints: accountFinalPoints,
                            collectedPoints: collectedPoints,
                            duration: parseFloat(durationSeconds),
                            success: true
                        })

                        this.logger.info(
                            'main',
                            'ACCOUNT-END',
                            `Completed account: ${accountEmail} | pointsGained=${collectedPoints} | previousBalance=${accountInitialPoints} | currentBalance=${accountFinalPoints} | durationSeconds=${durationSeconds}`,
                            'green'
                        )
                    }
                } else {
                    // The API only learns an account failed from ACCOUNT-ERROR. Without this
                    // line a failed flow reads as "no outcome recorded" and the rerun chain
                    // skips the account instead of retrying it.
                    this.logger.error('main', 'ACCOUNT-ERROR', `${accountEmail}: Flow failed`)

                    accountStats.push({
                        email: accountEmail,
                        initialPoints: 0,
                        finalPoints: 0,
                        collectedPoints: 0,
                        duration: parseFloat(durationSeconds),
                        success: false,
                        error: 'Flow failed'
                    })
                }
            } catch (error) {
                const durationSeconds = ((Date.now() - accountStartTime) / 1000).toFixed(1)
                this.logger.error(
                    'main',
                    'ACCOUNT-ERROR',
                    `${accountEmail}: ${error instanceof Error ? error.message : String(error)}`
                )

                accountStats.push({
                    email: accountEmail,
                    initialPoints: 0,
                    finalPoints: 0,
                    collectedPoints: 0,
                    duration: parseFloat(durationSeconds),
                    success: false,
                    error: error instanceof Error ? error.message : String(error)
                })
            }
        }

        if (this.config.clusters <= 1 && cluster.isPrimary) {
            const totalCollectedPoints = accountStats.reduce((sum, s) => sum + s.collectedPoints, 0)
            const totalInitialPoints = accountStats.reduce((sum, s) => sum + s.initialPoints, 0)
            const totalFinalPoints = accountStats.reduce((sum, s) => sum + s.finalPoints, 0)
            const totalDurationMinutes = ((Date.now() - runStartTime) / 1000 / 60).toFixed(1)

            this.logRunSummary(accountStats, runStartTime)

            this.logger.info(
                'main',
                'RUN-END',
                `Completed all accounts | accountsProcessed=${accountStats.length} | pointsGained=${totalCollectedPoints} | previousBalance=${totalInitialPoints} | currentBalance=${totalFinalPoints} | runtimeMinutes=${totalDurationMinutes}`,
                'green'
            )

            await this.sendSummaryEmail(accountStats, runStartTime)
            await flushAllWebhooks()
            process.exit(0)
        }

        return accountStats
    }

    async createDesktopSession(account: Account): Promise<BrowserSession> {
        const session = await this.browserFactory.createBrowser(account)
        this.mainDesktopPage = await session.context.newPage()
        this.fingerprintDesktop = session.fingerprint

        this.logger.info(this.isMobile, 'BROWSER', `Desktop Browser started | ${account.email}`)

        await this.login.login(this.mainDesktopPage, account)
        await this.browser.func.checkpointActiveSession('LOGIN-CHECKPOINT')
        this.cookies.desktop = await session.context.cookies()

        return session
    }

    async Main(account: Account): Promise<AccountRunResult> {
        const accountEmail = account.email
        this.logger.info('main', 'FLOW', `Starting session for ${accountEmail}`)

        this.accessToken = ''
        this.cookies = { mobile: [], desktop: [] }
        this.fingerprintMobile = undefined
        this.fingerprintDesktop = undefined
        this.reactSnapshot = null
        this.reactSnapshots = { mobile: null, desktop: null }
        this.searchTopicsCache = null

        const apiSearch = this.config.experimental.apiSearch
        const apiSearchOnBing = this.config.experimental.apiSearchOnBing
        const fullApi = apiSearch && (apiSearchOnBing || !this.config.activities.searchOnBing)
        const needsAppActivities =
            this.config.workers.doDailyCheckIn ||
            this.config.workers.doAppPromotions ||
            this.config.workers.doReadToEarn
        const needsAppAccessToken = this.config.experimental.edgeBrowsing || needsAppActivities

        let mobileSession: BrowserSession | null = null
        let desktopSession: BrowserSession | null = null
        const edgeBrowsingController = new AbortController()
        let edgeBrowsingTask: Promise<void> | null = null
        let edgeBrowsingFinished = false

        const closeMobileSession = async (): Promise<void> => {
            const session = mobileSession
            if (!session) return
            mobileSession = null

            await executionContext.run({ isMobile: true, account }, async () => {
                await this.browser.func.checkpointActiveSession('PRE-BROWSER-CLOSE')
                await this.browser.func.closeBrowser(session.context, accountEmail)
            })
        }

        const closeDesktopSession = async (): Promise<void> => {
            const session = desktopSession
            if (!session) return
            desktopSession = null

            await executionContext.run({ isMobile: false, account }, async () => {
                await this.browser.func.checkpointActiveSession('PRE-BROWSER-CLOSE')
                await this.browser.func.closeBrowser(session.context, accountEmail)
            })
        }

        try {
            return await executionContext.run({ isMobile: true, account }, async () => {
                mobileSession = await this.browserFactory.createBrowser(account)
                const initialContext: BrowserContext = mobileSession.context
                this.mainMobilePage = await initialContext.newPage()

                this.logger.info('main', 'BROWSER', `Mobile Browser started | ${accountEmail}`)

                await this.login.login(this.mainMobilePage, account)

                if (needsAppAccessToken) {
                    try {
                        this.accessToken = await this.login.getAppAccessToken(this.mainMobilePage, accountEmail)
                    } catch (error) {
                        this.logger.error(
                            'main',
                            'FLOW',
                            `Failed to get mobile access token: ${error instanceof Error ? error.message : String(error)}`
                        )
                        this.accessToken = ''
                    }
                }

                await this.browser.func.checkpointActiveSession('LOGIN-CHECKPOINT')
                this.cookies.mobile = await initialContext.cookies()
                this.fingerprintMobile = mobileSession.fingerprint

                if (fullApi) {
                    await closeMobileSession()
                    this.logger.info(
                        'main',
                        'FLOW',
                        'Mobile login browser closed; continuing with the saved session and HTTP requests'
                    )
                }

                const data: DashboardData = await this.browser.func.getDashboardData()
                const hasBotScoreWarning =
                    Array.isArray(data.dashboard.userWarnings) &&
                    data.dashboard.userWarnings.some(warning => warning?.name === 'Fraud_UserWarning_BotScore_UX')

                if (hasBotScoreWarning) {
                    const availablePoints = data.dashboard.userStatus.availablePoints ?? 0

                    if (!this.config.contintueOnBotWarning) {
                        this.logger.warn(
                            'main',
                            'BOT-WARNING',
                            `Microsoft Rewards reported Fraud_UserWarning_BotScore_UX for ${accountEmail}. ` +
                                'This account will be skipped for safety. The preferred action is to stop automation for this account and wait a few days. ' +
                                'To continue anyway (not recommended), set "contintueOnBotWarning": true.'
                        )

                        return {
                            initialPoints: availablePoints,
                            collectedPoints: 0,
                            skippedForBotWarning: true
                        }
                    }

                    this.logger.warn(
                        'main',
                        'BOT-WARNING',
                        `Microsoft Rewards reported Fraud_UserWarning_BotScore_UX for ${accountEmail}, but contintueOnBotWarning=true. ` +
                            'Continuing as configured is not recommended; waiting a few days is the preferred action.'
                    )
                }

                const profileCountry = normalizeCountry(data.dashboard.userProfile.attributes.country)

                if (account.geoLocale === 'auto') {
                    if (profileCountry) {
                        saveResolvedRegion(this.config.sessionPath, accountEmail, profileCountry)
                    } else {
                        this.logger.warn(
                            'main',
                            'GEO-LOCALE',
                            `Microsoft profile returned an invalid country; retaining ${
                                this.accountLocale.country ?? 'US fallback'
                            }`
                        )
                    }
                }

                this.accountLocale = resolveAccountLocale(account, profileCountry ?? this.accountLocale.country)
                this.userData.langCode = this.accountLocale.language
                this.userData.geoLocale = this.accountLocale.country ?? 'US'
                this.http.setDefaultHeaders({
                    'Accept-Language': this.accountLocale.acceptLanguage
                })

                let appData: AppDashboardData | null = null

                if (this.accessToken && needsAppActivities) {
                    try {
                        appData = await this.browser.func.getAppDashboardData()
                    } catch (error) {
                        this.logger.warn(
                            'main',
                            'LOGIN-APP',
                            `App dashboard unavailable - app activities will be skipped this run | message=${error instanceof Error ? error.message : String(error)}`
                        )
                        this.accessToken = ''
                    }
                }

                this.userData.initialPoints = data.dashboard.userStatus.availablePoints
                this.userData.currentPoints = data.dashboard.userStatus.availablePoints
                this.userData.gainedPoints = 0
                this.pointsBySource = {}
                this.activityGaps.clear()
                const initialPoints = this.userData.initialPoints ?? 0

                const browserEarnable = await this.browser.func.getBrowserEarnablePoints(data)
                let appEarnable: AppEarnablePoints | null = null

                if (this.accessToken && needsAppActivities) {
                    try {
                        appEarnable = await this.browser.func.getAppEarnablePoints()
                    } catch (error) {
                        this.logger.warn(
                            'main',
                            'LOGIN-APP',
                            `App earnable-points lookup failed - app activities will be skipped this run | message=${error instanceof Error ? error.message : String(error)}`
                        )
                        this.accessToken = ''
                        appData = null
                    }
                }

                const appAvailable = Boolean(this.accessToken && appData)

                this.logger.info(
                    'main',
                    'POINTS',
                    `Earnable today | Mobile: ${browserEarnable.mobileSearchPoints} | Browser: ${
                        browserEarnable.desktopSearchPoints
                    } | App: ${appEarnable?.totalEarnablePoints ?? 0} | ${accountEmail} | locale: ${this.accountLocale.locale}`
                )

                const parallel = this.config.searchSettings.parallelSearching
                const doBonus = this.config.workers.doBonusSearches
                const doVisualSearch = this.config.workers.doVisualSearch

                let mobilePoints = 0
                let desktopPoints = 0
                let bonusPoints = 0

                if (this.config.experimental.edgeBrowsing) {
                    edgeBrowsingTask = this.activities
                        .doEdgeBrowsing(data, edgeBrowsingController.signal)
                        .catch(error => {
                            this.logger.error(
                                this.isMobile,
                                'EDGE-BROWSING',
                                `Unexpected background task failure | message=${
                                    error instanceof Error ? error.message : String(error)
                                }`
                            )
                        })
                        .finally(() => {
                            edgeBrowsingFinished = true
                        })
                }

                if (fullApi) {
                    if (this.config.ensureStreakProtection) {
                        await this.activities.doEnsureStreakProtection()
                    }
                    if (this.config.workers.doPunchCards) await this.activities.doPunchCardsMobile(data)
                    if (this.config.workers.doActivateSearchPerk) await this.activities.doActivateSearchPerk(data)

                    const plan = await this.searchManager.getSearchPoints()
                    const doMobileSearch = plan.doMobile
                    const doDesktopSearch = plan.doDesktop
                    const desktopBrowserNeeded = this.config.workers.doPunchCards || doVisualSearch

                    if (doDesktopSearch && !desktopBrowserNeeded) {
                        this.cookies.desktop = [...this.cookies.mobile]
                        this.fingerprintDesktop = await this.browserFactory.generateFingerprint(false)
                    }

                    if (desktopBrowserNeeded) {
                        await executionContext.run({ isMobile: false, account }, async () => {
                            desktopSession = await this.createDesktopSession(account)
                            if (this.config.workers.doPunchCards) await this.activities.doPunchCardsDesktop()
                            if (doVisualSearch) await this.activities.doVisualSearch(data)
                            if (this.config.workers.doMorePromotions) await this.activities.doEarnSweep(data)
                            if (this.config.workers.doMorePromotions) await this.activities.doBingLinkOffers()
                        })
                        await closeDesktopSession()
                    }

                    if (this.config.workers.doDailySet) await this.activities.doDailySet(data)
                    if (this.config.workers.doMorePromotions) await this.activities.doMorePromotions(data)
                    if (appAvailable && this.config.workers.doDailyCheckIn) await this.activities.doDailyCheckIn()
                    if (appAvailable && this.config.workers.doAppPromotions && appData)
                        await this.activities.doAppPromotions(appData)
                    if (appAvailable && this.config.workers.doReadToEarn) await this.activities.doReadToEarn()

                    if (doMobileSearch) mobilePoints = await this.searchManager.searchMobile(account)
                    if (doBonus) bonusPoints = await this.searchManager.bonusMobile(account)
                    if (doDesktopSearch) desktopPoints = await this.searchManager.searchDesktop(account)
                } else {
                    if (this.config.ensureStreakProtection) {
                        await this.activities.doEnsureStreakProtection()
                    }
                    if (this.config.workers.doDailySet) await this.activities.doDailySet(data)
                    if (this.config.workers.doActivateSearchPerk) await this.activities.doActivateSearchPerk(data)
                    if (this.config.workers.doMorePromotions) await this.activities.doMorePromotions(data)
                    if (appAvailable && this.config.workers.doDailyCheckIn) await this.activities.doDailyCheckIn()
                    if (appAvailable && this.config.workers.doAppPromotions && appData)
                        await this.activities.doAppPromotions(appData)
                    if (appAvailable && this.config.workers.doReadToEarn) await this.activities.doReadToEarn()
                    if (this.config.workers.doPunchCards) await this.activities.doPunchCardsMobile(data)

                    const plan = await this.searchManager.getSearchPoints()
                    const doMobileSearch = plan.doMobile
                    const doDesktopSearch = plan.doDesktop

                    const desktopBrowserNeeded =
                        this.config.workers.doPunchCards || doVisualSearch || (doDesktopSearch && !apiSearch)

                    if (apiSearch && doDesktopSearch && !desktopBrowserNeeded) {
                        this.cookies.desktop = [...this.cookies.mobile]
                        this.fingerprintDesktop = await this.browserFactory.generateFingerprint(false)
                    }

                    if (parallel && !apiSearch && doMobileSearch && doDesktopSearch) {
                        await executionContext.run({ isMobile: false, account }, async () => {
                            desktopSession = await this.createDesktopSession(account)
                            if (this.config.workers.doPunchCards) await this.activities.doPunchCardsDesktop()
                            if (doVisualSearch) await this.activities.doVisualSearch(data)
                            if (this.config.workers.doMorePromotions) await this.activities.doEarnSweep(data)
                            if (this.config.workers.doMorePromotions) await this.activities.doBingLinkOffers()
                        })

                        const mobileWork = async (): Promise<[number, number]> => {
                            try {
                                const searchPoints = await this.searchManager.searchMobile(account)
                                const extraPoints = doBonus ? await this.searchManager.bonusMobile(account) : 0
                                return [searchPoints, extraPoints]
                            } finally {
                                await closeMobileSession()
                            }
                        }
                        const desktopWork = async (): Promise<number> => {
                            try {
                                return await this.searchManager.searchDesktop(account)
                            } finally {
                                await closeDesktopSession()
                            }
                        }

                        ;[[mobilePoints, bonusPoints], desktopPoints] = await Promise.all([mobileWork(), desktopWork()])
                    } else {
                        if (apiSearch) await closeMobileSession()

                        if (doMobileSearch) mobilePoints = await this.searchManager.searchMobile(account)
                        if (doBonus) bonusPoints = await this.searchManager.bonusMobile(account)

                        if (!apiSearch) await closeMobileSession()

                        if (desktopBrowserNeeded) {
                            await executionContext.run({ isMobile: false, account }, async () => {
                                desktopSession = await this.createDesktopSession(account)

                                if (this.config.workers.doPunchCards) await this.activities.doPunchCardsDesktop()
                                if (doVisualSearch) await this.activities.doVisualSearch(data)
                                if (this.config.workers.doMorePromotions)
                                    await this.activities.doEarnSweep(data)
                                if (this.config.workers.doMorePromotions) await this.activities.doBingLinkOffers()
                                if (doDesktopSearch && !apiSearch) {
                                    desktopPoints = await this.searchManager.searchDesktop(account)
                                }
                            })
                            await closeDesktopSession()
                        }

                        if (doDesktopSearch && apiSearch) {
                            desktopPoints = await this.searchManager.searchDesktop(account)
                        }
                    }
                }

                this.logger.info(
                    'main',
                    'SEARCH-MANAGER',
                    `Search summary | mobile=${mobilePoints} | desktop=${desktopPoints} | bonus=${bonusPoints} | total=${
                        mobilePoints + desktopPoints + bonusPoints
                    }`
                )

                if (this.config.workers.doClaimBonusPoints) await this.activities.doClaimBonusPoints()

                if (edgeBrowsingTask) {
                    if (!edgeBrowsingFinished) {
                        this.logger.info(
                            this.isMobile,
                            'EDGE-BROWSING',
                            'Foreground activities finished; waiting for the background Edge browsing activity'
                        )
                    }
                    await edgeBrowsingTask
                    edgeBrowsingTask = null
                }

                const finalPoints = await this.browser.func.getCurrentPoints()
                const { collectedPoints, redeemedPoints } = reconcileCollectedPoints({
                    initialPoints,
                    finalPoints,
                    pointsBySource: this.pointsBySource
                })

                if (redeemedPoints > 0) {
                    this.logger.warn(
                        'main',
                        'REDEMPTION',
                        `Points were redeemed during this run (auto-redeem) | redeemedPoints=${redeemedPoints} | previousBalance=${initialPoints} | currentBalance=${finalPoints} | earnedThisRun=${collectedPoints}`
                    )
                }

                this.logger.info(
                    'main',
                    'FLOW',
                    `Points collected | pointsGained=${collectedPoints} | currentBalance=${finalPoints} | account=${accountEmail} | bySource=${formatPointsBySource(this.pointsBySource)}`
                )

                try {
                    const earnings = new EarningsHistory(
                        path.join(path.resolve(process.cwd(), this.config.sessionPath), 'earnings-history')
                    )
                    earnings.record(accountEmail, collectedPoints)
                    const zeroStreak = earnings.zeroStreak(accountEmail)
                    if (zeroStreak >= ZERO_STREAK_ALERT_THRESHOLD) {
                        this.logger.warn(
                            'main',
                            'EARNINGS-ALERT',
                            `${accountEmail} has earned no points for ${zeroStreak} consecutive runs - a claiming mechanism may have broken (check QUIZ / LINK-OFFERS / SEARCH log lines)`
                        )
                    }
                } catch (error) {
                    this.logger.debug('main', 'EARNINGS-ALERT', `Failed to update earnings history: ${error}`)
                }

                try {
                    this.reportActivityGaps()
                } catch (error) {
                    this.logger.debug('main', 'ACTIVITY-GAPS', `Failed to report skipped activity types: ${error}`)
                }

                return {
                    initialPoints,
                    collectedPoints: collectedPoints || 0,
                    finalPoints
                }
            })
        } finally {
            if (edgeBrowsingTask) {
                edgeBrowsingController.abort()
                await edgeBrowsingTask
                edgeBrowsingTask = null
            }

            if (mobileSession) {
                try {
                    await closeMobileSession()
                } catch (error) {
                    this.logger.debug(
                        'main',
                        'CLEANUP',
                        `Mobile context close failed | ${error instanceof Error ? error.message : String(error)}`
                    )
                }
            }

            if (desktopSession) {
                try {
                    await closeDesktopSession()
                } catch (error) {
                    this.logger.debug(
                        'main',
                        'CLEANUP',
                        `Desktop context close failed | ${error instanceof Error ? error.message : String(error)}`
                    )
                }
            }
        }
    }
}

export { executionContext }

async function main(): Promise<void> {
    checkNodeVersion()
    const rewardsBot = new MicrosoftRewardsBot()

    process.on('beforeExit', () => {
        void flushAllWebhooks()
    })
    process.on('SIGINT', async () => {
        rewardsBot.logger.warn('main', 'PROCESS', 'SIGINT received, flushing and exiting...')
        await flushAllWebhooks()
        process.exit(130)
    })
    process.on('SIGTERM', async () => {
        rewardsBot.logger.warn('main', 'PROCESS', 'SIGTERM received, flushing and exiting...')
        await flushAllWebhooks()
        process.exit(143)
    })
    process.on('uncaughtException', async error => {
        if (isBrowserClosedError(error)) {
            rewardsBot.logger.debug(
                'main',
                'UNCAUGHT-EXCEPTION',
                `Ignoring benign browser-closed error during teardown | ${error instanceof Error ? error.message : String(error)}`
            )
            return
        }
        const fatal = error instanceof Error ? error : new Error(String(error))
        if (fatalErrorGuard.report(fatal)) {
            rewardsBot.logger.warn(
                'main',
                'UNCAUGHT-EXCEPTION',
                `Failing the account in flight instead of the whole run | ${fatal.message}`
            )
            return
        }
        rewardsBot.logger.error('main', 'UNCAUGHT-EXCEPTION', fatal)
        await flushAllWebhooks()
        process.exit(1)
    })
    process.on('unhandledRejection', async reason => {
        if (isBrowserClosedError(reason)) {
            rewardsBot.logger.debug(
                'main',
                'UNHANDLED-REJECTION',
                `Ignoring benign browser-closed rejection during teardown | ${reason instanceof Error ? reason.message : String(reason)}`
            )
            return
        }
        const fatal = reason instanceof Error ? reason : new Error(String(reason))
        if (fatalErrorGuard.report(fatal)) {
            rewardsBot.logger.warn(
                'main',
                'UNHANDLED-REJECTION',
                `Failing the account in flight instead of the whole run | ${fatal.message}`
            )
            return
        }
        rewardsBot.logger.error('main', 'UNHANDLED-REJECTION', fatal)
        await flushAllWebhooks()
        process.exit(1)
    })

    try {
        await rewardsBot.initialize()
        await rewardsBot.run()
    } catch (error) {
        rewardsBot.logger.error('main', 'MAIN-ERROR', error as Error)
        await flushAllWebhooks()
        process.exitCode = 1
    }
}

main().catch(async error => {
    const tmpBot = new MicrosoftRewardsBot()
    tmpBot.logger.error('main', 'MAIN-ERROR', error as Error)
    await flushAllWebhooks()
    process.exit(1)
})
