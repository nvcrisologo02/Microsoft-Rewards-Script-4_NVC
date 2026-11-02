# Card status in LINK-OFFERS (VM2 trial) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** LINK-OFFERS skips `/earn` cards that are already complete or locked, detected structurally (upstream v5 selectors), and logs per-card status after settling; deployed only to VM2.

**Architecture:** A new `CardStatus.ts` module beside `LinkOffers.ts` holds a pure classifier (unit-tested) and a page reader (browser-side `$$eval`). `LinkOffers.collectLinkOfferUrls` makes the hydrated-DOM scrape the primary path so it can read status, keeps the HTML regex as fallback, and re-reads status after the settle wait. Search-result clicking is a VM2 config change only.

**Tech Stack:** TypeScript, patchright `Page`, `node:test` via `ts-node`.

**Spec:** `docs/superpowers/specs/2026-11-02-card-status-vm2-design.md`

## Global Constraints

- Branch `exp/card-status` from `main`; never merged or deployed to VM1 during the trial.
- Selectors copied verbatim from upstream v5 `RewardCardParser.ts`: card = `anchor.closest('.promo_cont') ?? anchor`; complete = card contains `.bg-statusSuccessRewardsBg`; locked = anchor `.closest('[aria-disabled="true"], [data-disabled], [disabled], [inert]')` or card contains `.locked_point, .locked_level_required_text, #locked_level_required_text`.
- Ante la duda, se visita: a card with no recognised marker is pending; a URL that appears both pending and skipped is pending.
- `creditPoints` keeps using the balance delta; status is diagnostic only. The visited-today ledger keeps priority over status.
- Log tag `LINK-OFFERS`. Commits in English, conventional prefix, **no Claude co-author/attribution lines** (user rule overrides harness).
- Verification before commit: `npm run lint`, `npm run build`, `npm test`.

## Review Focus

- Same offer rendered twice (two anchors, same `form`), one complete and one not → must stay pending. Test in Task 1.
- Card both complete and locked → reported once, reason `complete`. Test in Task 1.
- DOM scrape finds zero `PROGRAMNAME` anchors but HTML regex finds URLs → fallback still visits them (no status), as today. Covered by Task 2 code path; verify in VM2 logs.
- All discovered cards skipped → no visits, no balance reads, clear log line (not the "batch did not credit" warning). Task 2.
- Status re-read after settle fails (page error) → only a debug log; never throws out of `doBingLinkOffers`. Task 2.

---

### Task 1: Pure classifier + page reader (`CardStatus.ts`)

**Files:**
- Create: `src/functions/activities/rewards/CardStatus.ts`
- Test: `src/functions/CardStatus.test.ts` (picked up by the existing `src/functions/*.test.ts` glob)

**Interfaces:**
- Produces:
  - `export interface LinkCardStatus { url: string; complete: boolean; locked: boolean; section: string; points: number }`
  - `export type SkipReason = 'complete' | 'locked'`
  - `export function splitLinkCardsByStatus(cards: LinkCardStatus[]): { pendingUrls: string[]; skipped: Array<LinkCardStatus & { reason: SkipReason }> }` — `pendingUrls` keeps DOM order, unfiltered (dedupe/`rnoreward` stays in `filterLinkOfferUrls`); a URL is pending if **any** instance is neither complete nor locked, and then none of its instances appear in `skipped`; `skipped` is deduped by URL.
  - `export async function readLinkCardStatuses(page: Page): Promise<LinkCardStatus[]>` — one `page.$$eval('a[href*="PROGRAMNAME="]', ...)` using the Global Constraints selectors; `url` = `(anchor as HTMLAnchorElement).href`; `section` = `anchor.closest('section[id]')?.id ?? ''`; `points` = digits of `card.querySelector('.rounded-cornerCircular p.text-metadata, .point_cont .point')` text, else 0.

- [ ] **Step 1: Write failing tests** in `src/functions/CardStatus.test.ts`:

```ts
const card = (url: string, over: Partial<LinkCardStatus> = {}): LinkCardStatus =>
    ({ url, complete: false, locked: false, section: 'moreactivities', points: 10, ...over })

test('una tarjeta sin marcas queda pendiente', () => {
    assert.deepEqual(splitLinkCardsByStatus([card(A)]).pendingUrls, [A])
})
test('descarta completadas y bloqueadas con su motivo', () => {
    const r = splitLinkCardsByStatus([card(A, { complete: true }), card(B, { locked: true })])
    assert.deepEqual(r.pendingUrls, [])
    assert.deepEqual(r.skipped.map(s => [s.url, s.reason]), [[A, 'complete'], [B, 'locked']])
})
test('completa y bloqueada a la vez cuenta como completa', () => {
    assert.equal(splitLinkCardsByStatus([card(A, { complete: true, locked: true })]).skipped[0]!.reason, 'complete')
})
test('si una instancia de la URL está pendiente, la URL queda pendiente', () => {
    const r = splitLinkCardsByStatus([card(A, { complete: true }), card(A)])
    assert.deepEqual(r.pendingUrls, [A])
    assert.deepEqual(r.skipped, [])
})
test('skipped no repite URL', () => {
    assert.equal(splitLinkCardsByStatus([card(A, { complete: true }), card(A, { complete: true })]).skipped.length, 1)
})
```
(`A`, `B` = two distinct `https://www.bing.com/...&PROGRAMNAME=BingDailyOfferIN` URLs.)

- [ ] **Step 2: Run** `npm run test:unit` → FAIL (module not found).
- [ ] **Step 3: Implement** `CardStatus.ts` per Interfaces.
- [ ] **Step 4: Run** `npm run test:unit` → PASS; `npm run lint` clean.
- [ ] **Step 5: Commit** `feat(link-offers): classify /earn cards as complete or locked`

### Task 2: Wire status into `LinkOffers`

**Files:**
- Modify: `src/functions/activities/rewards/LinkOffers.ts` (`doBingLinkOffers`, `collectLinkOfferUrls`)
- Modify: `README.md` → "How activities are claimed", LINK-OFFERS paragraph (one or two sentences: skips complete/locked cards by DOM markers; regex fallback has no status)

**Interfaces:**
- Consumes: `readLinkCardStatuses`, `splitLinkCardsByStatus` from Task 1.
- Produces: `collectLinkOfferUrls(page: Page): Promise<string[]>` keeps its signature (callers unchanged).

- [ ] **Step 1: Reorder `collectLinkOfferUrls`**: render `/earn` and scroll exactly as the current fallback does, then `readLinkCardStatuses(page)`. If it returns ≥1 card: log `Card status | total=… complete=… locked=… pending=…`, one `Skipped card | section=… points=… reason=… url=…` line per skipped card, and return `filterLinkOfferUrls(pendingUrls)`. If it returns 0 cards: keep today's `DOM scrape` log + debug screenshot, then fall back to the HTML regex path (`getRewardsPageHtml` + `LINK_OFFER_PATTERN`), unchanged.
- [ ] **Step 2: All-skipped case**: when status found cards but `pendingUrls` is empty, `doBingLinkOffers` logs `All link offers on /earn are complete or locked, skipping` and returns before any balance read. (The existing `discovered|` ledger short-circuit stays first.)
- [ ] **Step 3: Post-settle re-read**: after the settle wait and before the batch outcome log, if `urls.length > 0`, navigate to `/earn`, `readLinkCardStatuses`, and for each visited URL log `Card status after | complete=<bool> | url=…` (`complete=unknown` if not found). Wrap in try/catch → `logger.debug` only.
- [ ] **Step 4: Verify** `npm run lint && npm run build && npm test` → all green.
- [ ] **Step 5: Commit** `feat(link-offers): skip complete and locked cards, log status after settle`

### Task 3: Deploy to VM2 only + config

**Files:** none in repo (VM2 `~/rewards`).

- [ ] **Step 1:** Check VM2 is idle: `docker logs --tail 50 microsoft-rewards-script` shows `Script finished` / `chain finished`, no run in progress.
- [ ] **Step 2:** Deploy per `CLAUDE.md` → Deployment using `git archive exp/card-status`, VM2 key/host from `CLAUDE.local.md`; compare `src/`+`scripts/` tree against `git ls-tree -r --name-only exp/card-status` and delete extras before build.
- [ ] **Step 3:** In VM2 `config/config.json` set `searchSettings.clickRandomResults` and `searchSettings.scrollRandomResults` to `true` (backup the file first as `config.json.bak-20261102`).
- [ ] **Step 4:** `docker compose build && docker compose up -d`; verify container `healthy`, `__API_READY__` present, `crontab -l` and `grep RUN_WEEK /etc/container_env` unchanged.
- [ ] **Step 5:** Record in memory that VM2 runs `exp/card-status` (start 2026-11-02) and VM1 runs `main`, plus rollback = deploy `main` + restore `config.json.bak-20261102`.
