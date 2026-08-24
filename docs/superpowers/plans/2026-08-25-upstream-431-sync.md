# Sincronización con upstream v4.3.1 — Plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fusionar los 31 commits de upstream (4.1.0 → 4.3.1) adoptando su nueva arquitectura de actividades, re-portando encima las features del fork sin perder ninguna, y dejarlo desplegado en la VM.

**Architecture:** Upstream eliminó `Workers.ts`/`PunchcardManager.ts` y los partió en `activities/rewards/{DailySet,MorePromotions,PunchCards,PromotionActivityRunner}` sobre una base `BaseActivity`. La estrategia es: merge con detección de renombres, adoptar la versión upstream como base en los ficheros que reescribió (Login, BrowserFunc, entrypoint, proxy), y re-portar nuestras piezas (QUIZ, LINK-OFFERS, EARN-SWEEP, WELCOME-TOUR, scheduler, resumen, emails, FatalErrorGuard, rerun-chain) como ficheros propios que encajan en su estructura nueva.

**Tech Stack:** TypeScript + node:test/ts-node (src), node:test (scripts/api), Docker en VM Oracle A1 (ARM).

## Global Constraints

- Rama de trabajo: `sync/upstream-431` desde `main`. Nada se fusiona a `main` hasta la Tarea 17.
- Cada tarea termina con `npm run build` + los tests que indique en verde, y un commit. Nunca commitear con la build rota.
- La clave upstream `contintueOnBotWarning` está **mal escrita a propósito** (typo de upstream en todas las capas). Copiarla literal; corregirla rompería el schema Zod y el override de entorno.
- Los tests unitarios de `src` solo se descubren en `src/util/`, `src/functions/` y `src/browser/` a profundidad 1 (glob de `test:unit`). Tests de código bajo `activities/**` van en `src/functions/*.test.ts`.
- `bot.isMobile` es un getter derivado de `AsyncLocalStorage`; jamás asignarlo.
- Convención de config del fork **cambia con este merge**: los flags nuevos ya no llevan línea `_cfg` en `entrypoint.sh` (mecanismo eliminado por upstream); ahora cada flag necesita: entrada en `ENV_OVERRIDES` (`src/util/ConfigEnvOverrides.ts`) + `config.example.json` + `Validator.ts` + `Config.ts` + fila README.
- Mensajes de log que consume `scripts/api/logParser.js` son contrato (RUN-START/ACCOUNT-START/ACCOUNT-END/ACCOUNT-ERROR/RUN-END y el sufijo de pass al final de RUN-START). No cambiar su forma sin tocar el parser y sus tests en la misma tarea.

## Mapa de decisiones (referencia rápida)

| Área | Decisión |
|---|---|
| `Workers.ts` (borrado upstream) | Repartir: routing quiz/welcometour → `PromotionActivityRunner`; LINK-OFFERS → `rewards/LinkOffers.ts` (nuevo); EARN-SWEEP → `rewards/EarnSweep.ts` (nuevo); gaps → `rewards/ActivityGaps.ts` (nuevo); punchcard-fallback → editar `rewards/PunchCards.ts` |
| Locale | Adoptar `src/util/Locale.ts` de upstream; borrar `resolveAccountLocale`/`fingerprintMatchesLocale` nuestros de `Browser.ts`; portar tests |
| `Login.ts` | Versión upstream íntegra (+617, passwordless/picker/OTP); re-aplicar solo nuestro fix log-then-rethrow si sigue el patrón `throw logger.error` |
| `BrowserFunc.ts` | Versión upstream (parser Turbopack) + re-aplicar nuestros añadidos: `reportQuizActivity`, `retryOnNavigation` en bootstrap, `ensureOffer`/`getRewardsPageHtml`/`refreshEarnSnapshot` si upstream no los trae, log-then-rethrow |
| `index.ts` | Base upstream + re-aplicar: scheduler, RunSummary, emails+repesca, FatalErrorGuard, TlsGuard, creditPoints/EarningsHistory, llamadas a sweep/linkOffers/quiz/welcometour, contrato ACCOUNT-ERROR. Nuestro `accountStartDelay`+scheduler sustituye a `waitBeforeNextAccount`/`accountDelay` (borrar el método; la clave de config queda inerte) |
| Bot fraud detection | Adoptar. Un skip por bot-warning NO debe repescarse: `logParser` aprende `ACCOUNT-SKIP` y `decideNextPass` lo excluye (Tarea 12) |
| entrypoint.sh | Versión upstream (ConfigSync + ConfigEnvOverrides). Borrar `_cfg`/`_find_default_drift` nuestros; añadir nuestras claves a `ENV_OVERRIDES` |
| Proxy | Upstream (`src/util/Proxy.ts` + impit); desaparecen http(s)-proxy-agent/socks del package.json |
| Edge browsing / blockMedia / apiSearch | Adoptar tal cual, **desactivados por defecto** (experimental.*) |
| scripts/api | Base nuestra + añadir de upstream: rutas `/config/diff` y `/config/sync`, campo `edgeBrowsing` (toHistoryRecord/mergeAccountStats/processManager), `normalize*` en accounts.js, `logParser.js` + `logParser.test.js` nuevos |

---

### Task 1: Arrancar el merge y resolver lo mecánico

**Files:**
- Branch: `sync/upstream-431`
- Modify: todos los ficheros de conflicto mecánico (lista abajo)

**Interfaces:**
- Produces: árbol con conflictos reducidos a los ficheros que las tareas 2-13 resuelven a mano. El merge queda **abierto** (sin commitear) hasta la Tarea 13.

- [ ] **Step 1: Rama y merge con detección de renombres**

```powershell
git checkout -b sync/upstream-431 main
git fetch upstream
git merge upstream/v4 --no-edit -X find-renames
```
Expected: `Automatic merge failed` con ~20+ conflictos, incluidos delete/modify en `src/functions/Workers.ts` y `src/functions/PunchcardManager.ts`.

- [ ] **Step 2: Inventario exacto**

```powershell
git status --porcelain | Select-String '^(UU|AA|DU|UD|DD)'
```
Guardar la lista en el mensaje de avance. Cotejar contra la lista de este plan; cualquier conflicto no previsto se anota y se resuelve en la tarea del área correspondiente.

- [ ] **Step 3: Resoluciones "take theirs" (upstream ganó el área completa)**

```powershell
git checkout --theirs -- src/browser/auth/Login.ts src/util/Http.ts scripts/api/logParser.js scripts/main/browserSession.js scripts/utils.js scripts/env.js package.json package-lock.json
git add src/browser/auth/Login.ts src/util/Http.ts scripts/api/logParser.js scripts/main/browserSession.js scripts/utils.js scripts/env.js package.json package-lock.json
```
Nota: `package.json` perderá nuestras entradas (`nodemailer`, scripts de test, versión); la Tarea 2 las re-añade. Anotar antes nuestras diferencias: `git diff main upstream/v4 -- package.json`.

- [ ] **Step 4: Resoluciones "take ours" (fork ganó el área completa)**

```powershell
git checkout --ours -- scripts/api/server.js scripts/api/accounts.js scripts/api/trigger.js scripts/api/scheduleStore.js scripts/api/processManager.js scripts/api/README.md scripts/docker/run_daily.sh CLAUDE.md README.md
git add scripts/api/server.js scripts/api/accounts.js scripts/api/trigger.js scripts/api/scheduleStore.js scripts/api/processManager.js scripts/api/README.md scripts/docker/run_daily.sh CLAUDE.md README.md
```
Los añadidos upstream a estos ficheros se re-aplican a mano en las Tareas 13-14 (son pequeños y conocidos).

- [ ] **Step 5: Borrados/renombres de upstream — aceptar su estructura**

```powershell
git rm -f src/functions/PunchcardManager.ts
# Workers.ts NO se borra todavía: las tareas 5-10 van vaciándolo; se elimina en la Tarea 10.
git checkout --theirs -- src/functions/activities/
git add src/functions/activities/
git checkout --ours -- src/functions/activities/api/UrlRewardOptions.ts src/functions/activities/api/ReportPromotion.ts
git add src/functions/activities/api/UrlRewardOptions.ts src/functions/activities/api/ReportPromotion.ts
```
Con esto los ficheros fork-only de `activities/` (Quiz.ts, browser/WelcomeTour.ts, UrlRewardOptions, ReportPromotion) permanecen, y el resto adopta el layout upstream (`rewards/`, `search/`, `experimental/`, `visualSearch/`).

- [ ] **Step 6: Marcar el estado**

No commitear. `git status` debe dejar como conflictos pendientes (aprox.): `Dockerfile`, `env.example`, `config.example.json`, `compose.yaml`, `eslint.config.mjs`, `scripts/docker/entrypoint.sh`, `src/index.ts`, `src/browser/Browser.ts`, `src/browser/BrowserFunc.ts`, `src/browser/BrowserUtils.ts`, `src/functions/Workers.ts` (delete/modify), `src/functions/Activities.ts`, `src/functions/SearchQueryQueue.ts`, `src/interface/Config.ts`, `src/util/Validator.ts`, `src/util/Load.ts`, `src/logging/Logger.ts`. Es la cola de trabajo de las tareas siguientes.

---

### Task 2: Superficie de configuración y package.json

**Files:**
- Modify: `src/interface/Config.ts`, `src/util/Validator.ts`, `config.example.json`, `src/util/ConfigEnvOverrides.ts`, `package.json`, `env.example`, `compose.yaml`, `eslint.config.mjs`, `src/util/Load.ts`, `src/logging/Logger.ts`
- Test: `src/util/Validator.test.ts` (existente, se amplía)

**Interfaces:**
- Produces: `Config` con la unión de claves fork + upstream. `ENV_OVERRIDES` cubre las claves del fork. `package.json` con `nodemailer@^9.0.3`, `@types/nodemailer@^8.0.1`, scripts `test`/`test:unit`/`test:api` del fork + `test:log-parser` de upstream.

- [ ] **Step 1: Resolver `Config.ts` y `Validator.ts` como unión**

Conservar del fork: `shuffleAccounts`, `accountStartDelay` (DelaySchema, default `{min:'20sec',max:'90sec'}`), `activities.quiz`, `activities.linkOffers`, `activities.welcomeTour`, `searchSettings.crossAccountQueryDedup` (default true). Adoptar de upstream: `contintueOnBotWarning` (default false, typo literal), `experimental.blockMedia`, `experimental.edgeBrowsing`, `proxy.ignoreCertificateErrors`, `accountDelay` (queda inerte pero el schema lo valida), y los schemas de cuenta basados en `normalizeLanguageTag`/`normalizeCountry` de `Locale.ts`.

- [ ] **Step 2: Test primero — ampliar `src/util/Validator.test.ts`**

```ts
test('los defaults del fork sobreviven al merge 4.3.1', () => {
    const cfg = ConfigSchema.parse({})
    assert.equal(cfg.activities.quiz, true)
    assert.equal(cfg.activities.linkOffers, true)
    assert.equal(cfg.activities.welcomeTour, true)
    assert.equal(cfg.searchSettings.crossAccountQueryDedup, true)
    assert.equal(cfg.shuffleAccounts, true)
    assert.equal(cfg.contintueOnBotWarning, false)
    assert.equal(cfg.experimental.edgeBrowsing, false)
    assert.equal(cfg.experimental.blockMedia, false)
})
```
Run: `npm run test:unit` → FAIL mientras Validator no esté resuelto; iterar el Step 1 hasta PASS.

- [ ] **Step 3: `config.example.json`** — unión con los defaults del fork intactos (queryEngines en español, `shuffleAccounts`, `accountStartDelay`, bloque `activities` con quiz/linkOffers/welcomeTour) + claves upstream nuevas del Step 1 + `"Fraud_UserWarning_BotScore_UX"` en ambos `keywords`.

- [ ] **Step 4: `ENV_OVERRIDES` (src/util/ConfigEnvOverrides.ts)** — añadir al final de la tabla:

```ts
{ env: 'CONFIG_ACTIVITY_QUIZ', path: 'activities.quiz', type: 'bool' },
{ env: 'CONFIG_ACTIVITY_LINK_OFFERS', path: 'activities.linkOffers', type: 'bool' },
{ env: 'CONFIG_ACTIVITY_WELCOME_TOUR', path: 'activities.welcomeTour', type: 'bool' },
{ env: 'CONFIG_SEARCH_CROSS_ACCOUNT_DEDUP', path: 'searchSettings.crossAccountQueryDedup', type: 'bool' },
{ env: 'CONFIG_SHUFFLE_ACCOUNTS', path: 'shuffleAccounts', type: 'bool' },
{ env: 'CONFIG_ACCOUNT_START_DELAY_MIN', path: 'accountStartDelay.min', type: 'string' },
{ env: 'CONFIG_ACCOUNT_START_DELAY_MAX', path: 'accountStartDelay.max', type: 'string' },
```

- [ ] **Step 5: `package.json`** — sobre la base upstream (4.3.1, sin proxy-agents, con `test:log-parser`), re-añadir: `"nodemailer": "^9.0.3"`, `"@types/nodemailer": "^8.0.1"`, y los scripts del fork:

```json
"test:unit": "node --require ts-node/register --test \"src/util/*.test.ts\" \"src/functions/*.test.ts\" \"src/browser/*.test.ts\"",
"test:api": "node --test \"scripts/api/**/*.test.js\"",
"test": "npm run test:unit && npm run test:api"
```

- [ ] **Step 6: Menores** — `env.example`: unión (password opcional de upstream + nuestro bloque `API_ALLOW_ACCOUNT_WRITE` + **añadir bloque `EMAIL_*` documentado**, hueco detectado en el fork: `EMAIL_ENABLED/USER/PASS/TO/FROM/SMTP_HOST/SMTP_PORT/SMTP_SECURE`). `compose.yaml`: ours + comentadas `CONFIG_CONTINTUE_ON_BOT_WARNING`, `CONFIG_EXPERIMENTAL_EDGE_BROWSING`, `CONFIG_AUTO_SYNC`. `eslint.config.mjs`: ours (ignores con `!scripts/api/ui/**`). `Load.ts`: ours (SAVE_FINGERPRINT default true) + cambios upstream si el diff los trae. `Logger.ts`: ours (skipWebhook) + cualquier añadido upstream.

- [ ] **Step 7: `npm install`, build parcial y commit**

```powershell
npm install
npx tsc --noEmit 2>&1 | Select-Object -First 30   # habrá errores de tareas pendientes; anotar que ninguno es de config
npm run test:unit
git add -A; git commit -m "sync(4.3.1): superficie de config unificada fork+upstream"
```
(El merge sigue abierto: este commit es intermedio dentro de la rama, con `git commit` normal — git lo permite tras `git add` de todos los conflictos de estos ficheros.)

---

### Task 3: Locale — adoptar `src/util/Locale.ts` y limpiar `Browser.ts`

**Files:**
- Modify: `src/browser/Browser.ts` (resolver conflicto), `src/browser/Browser.test.ts`
- Delete (código, no fichero): nuestros `resolveAccountLocale` privado y `fingerprintMatchesLocale` exportado de `Browser.ts`

**Interfaces:**
- Consumes: `resolveAccountLocale(account, resolvedCountry?): AccountLocale` y `fingerprintMatchesLocale(fingerprint, expected: AccountLocale): boolean` de `src/util/Locale.ts` (upstream).
- Produces: `Browser.createBrowser` usa `this.bot.accountLocale` (campo upstream en el bot) para `locale` del contexto y validación de fingerprint guardada.

- [ ] **Step 1: Test primero — reescribir `src/browser/Browser.test.ts`** contra la API upstream:

```ts
import { fingerprintMatchesLocale, resolveAccountLocale } from '../util/Locale'

test('es-419 satisface un locale es', () => {
    const expected = resolveAccountLocale({ langCode: 'es', geoLocale: 'ES' })
    const fp = { fingerprint: { navigator: { language: 'es-419', languages: ['es-419'] } }, headers: { 'accept-language': 'es-419' } }
    assert.equal(fingerprintMatchesLocale(fp as never, expected), true)
})
test('una fingerprint en-US no vale para es-ES', () => {
    const expected = resolveAccountLocale({ langCode: 'es', geoLocale: 'ES' })
    const fp = { fingerprint: { navigator: { language: 'en-US', languages: ['en-US'] } }, headers: { 'accept-language': 'en-US' } }
    assert.equal(fingerprintMatchesLocale(fp as never, expected), false)
})
```
(Ajustar la forma del objeto al tipo real de `BrowserFingerprintWithHeaders`; si la firma upstream difiere, el test manda.) Run → FAIL hasta resolver Browser.ts.

- [ ] **Step 2: Resolver `Browser.ts`** tomando la estructura upstream (usa `this.bot.accountLocale` + `fingerprintMatchesLocale` importado de `../util/Locale`) y conservando cualquier detalle nuestro que upstream no tenga (revisar el diff tres-vías con `git diff :1:src/browser/Browser.ts :2:... :3:...` o `git mergetool`-manual). Eliminar por completo nuestras dos funciones locales.

- [ ] **Step 3: Verificar y commitear** — `npm run test:unit` PASS; `git add`, commit `sync(4.3.1): locale unificado en util/Locale`.

---

### Task 4: `BrowserFunc.ts` — base upstream + añadidos del fork

**Files:**
- Modify: `src/browser/BrowserFunc.ts`, `src/browser/BrowserUtils.ts`

**Interfaces:**
- Produces (deben existir tras la tarea, con estas firmas, porque Quiz/LinkOffers/EarnSweep los consumen):
  - `async reportQuizActivity(offerId: string, opts?: { ig?: string | null; questionIndex?: number }): Promise<{ ig: string | null; status: number; data: unknown }>`
  - `async ensureOffer(offerId: string)` (como en main)
  - `async getRewardsPageHtml(url: string, route: string)` (como en main)
  - `async refreshEarnSnapshot()` (como en main)
  - bootstrap con `const earnDom = await retryOnNavigation(() => page.content())`

- [ ] **Step 1: Resolver a base upstream** — `git checkout --theirs -- src/browser/BrowserFunc.ts` (nos quedamos su parser Turbopack integral).

- [ ] **Step 2: Re-aplicar los añadidos del fork** extrayéndolos de main: `git show main:src/browser/BrowserFunc.ts` y copiar los bloques de `reportQuizActivity` (+ helpers de cookie jar de bing si upstream no los trae: `getBingJar`/`jarToHeader`/`mergeSetCookies`), `ensureOffer`, `getRewardsPageHtml`, `refreshEarnSnapshot` — **solo si upstream no incluye un equivalente**; comprobar primero con Grep sobre el fichero resuelto. Añadir el import y el uso de `retryOnNavigation` en el bootstrap, y convertir cualquier `throw this.bot.logger.error(...)` restante en log + `throw error` (también en `BrowserUtils.ts`).

- [ ] **Step 3: Compilar y commitear** — `npx tsc --noEmit` sin errores en `src/browser/**`; `npm run test:unit` PASS (PageStability sigue verde); commit `sync(4.3.1): BrowserFunc upstream + quiz/report y retry del fork`.

---

### Task 5: `ActivityGaps` — rastreador de tipos no soportados (TDD)

**Files:**
- Create: `src/functions/activities/rewards/ActivityGaps.ts`
- Test: `src/functions/ActivityGaps.test.ts`

**Interfaces:**
- Produces:

```ts
export interface SkippedActivity { type: string; title: string; points: number }
export class ActivityGaps {
    add(entry: SkippedActivity): void
    summarize(): { type: string; count: number; points: number }[]   // agrupado por type
    clear(): void
    get size(): number
}
```
El bot la expone como `public activityGaps = new ActivityGaps()` (se cablea en la Tarea 11).

- [ ] **Step 1: Test primero** (`src/functions/ActivityGaps.test.ts`):

```ts
import test from 'node:test'
import assert from 'node:assert/strict'
import { ActivityGaps } from './activities/rewards/ActivityGaps'

test('agrupa por tipo sumando puntos y ocurrencias', () => {
    const gaps = new ActivityGaps()
    gaps.add({ type: 'quiz2', title: 'a', points: 10 })
    gaps.add({ type: 'quiz2', title: 'b', points: 5 })
    gaps.add({ type: 'poll2', title: 'c', points: 0 })
    assert.deepEqual(gaps.summarize(), [
        { type: 'quiz2', count: 2, points: 15 },
        { type: 'poll2', count: 1, points: 0 }
    ])
})
test('clear vacía y size refleja el estado', () => {
    const gaps = new ActivityGaps()
    gaps.add({ type: 'x', title: 't', points: 1 })
    assert.equal(gaps.size, 1)
    gaps.clear()
    assert.equal(gaps.size, 0)
    assert.deepEqual(gaps.summarize(), [])
})
```

- [ ] **Step 2: Verificar FAIL** — `npm run test:unit` → Cannot find module.
- [ ] **Step 3: Implementar mínimo** (Map interno por type, orden de inserción).
- [ ] **Step 4: Verificar PASS y commitear** — `sync(4.3.1): ActivityGaps para tipos de actividad no soportados`.

---

### Task 6: `PromotionActivityRunner` — routing de quiz, welcometour y gaps

**Files:**
- Modify: `src/functions/activities/rewards/PromotionActivityRunner.ts`

**Interfaces:**
- Consumes: `this.bot.activities.doQuiz(promotion, page)`, `this.bot.activities.doWelcomeTour(promotion, page)` (Tareas 7 y 9 los proveen vía `Activities.ts`), `this.bot.activityGaps.add(...)` (Tarea 5), `this.bot.config.activities.{quiz,welcomeTour,urlReward,searchOnBing}`.
- Produces: `runPromotion` enruta `urlreward` (upstream, intacto), `quiz`, `welcometour`; el `default` alimenta `activityGaps` en lugar de solo loguear.

- [ ] **Step 1: Editar `runPromotion`** — sobre la versión upstream, sustituir la rama "unsupported" por:

```ts
const page = this.bot.isMobile ? this.bot.mainMobilePage : this.bot.mainDesktopPage

switch (type) {
    case 'urlreward': {
        /* rama upstream intacta (searchOnBing / urlReward) */
        break
    }
    case 'quiz': {
        if (!this.bot.config.activities.quiz) { this.logDisabled('quiz', offerId); break }
        await this.bot.activities.doQuiz(promotion, page)
        break
    }
    case 'welcometour': {
        if (!this.bot.config.activities.welcomeTour) { this.logDisabled('welcometour', offerId); break }
        await this.bot.activities.doWelcomeTour(promotion, page)
        break
    }
    default: {
        this.bot.logger.warn(this.bot.isMobile, 'ACTIVITY',
            `Skipped activity | offerId=${offerId} | reason=unsupported type | type=${type}`)
        this.bot.activityGaps.add({ type, title: promotion.title ?? '', points: promotion.pointProgressMax ?? 0 })
    }
}
```
Mantener el delay inter-actividad de upstream tal cual.

- [ ] **Step 2: Compilar** — `npx tsc --noEmit`: los errores restantes deben ser solo de `doQuiz`/`doWelcomeTour`/`activityGaps` aún no cableados (tareas 7-11). Commit `sync(4.3.1): runner de promociones enruta quiz y welcometour`.

---

### Task 7: `Quiz.ts` sobre `BaseActivity`

**Files:**
- Modify: `src/functions/activities/Quiz.ts`, `src/functions/Activities.ts`

**Interfaces:**
- Consumes: `BaseActivity` (upstream), `reportOfferActivity` (`api/ReportPromotion.ts`, fork, ya conservado en Tarea 1), `bot.browser.func.{ensureOffer,reportQuizActivity,getCurrentPoints}` (Tarea 4).
- Produces: `Activities.doQuiz = async (promotion: BasePromotion, page: Page): Promise<void>` (los consume la Tarea 6).

- [ ] **Step 1:** En `Quiz.ts` cambiar `export class Quiz extends Workers` → `extends BaseActivity` (import desde `./BaseActivity` relativo correcto) y eliminar cualquier resto de dependencia de Workers. El resto del fichero (3 fases, settle, session-repair) no se toca.
- [ ] **Step 2:** En `Activities.ts` (resolver conflicto: base upstream con su lista nueva de métodos) re-añadir `doQuiz` y el import de `Quiz`.
- [ ] **Step 3:** `npx tsc --noEmit` limpio en `Quiz.ts`; commit `sync(4.3.1): quiz sobre BaseActivity`.

---

### Task 8: `UrlReward` — re-parametrizar tag/source sobre la versión upstream

**Files:**
- Modify: `src/functions/activities/api/UrlReward.ts`, `src/functions/Activities.ts`
- Keep: `src/functions/activities/api/UrlRewardOptions.ts` (sin cambios)

**Interfaces:**
- Produces: `doUrlReward(promotion: BasePromotion, options: UrlRewardOptions = {})` con `tag = options.tag ?? 'URL-REWARD'`, `source = options.source ?? 'activity'`; la recursión de session-repair (o `retryAfterRequestFailure` si upstream la renombró) reenvía `options`. `Activities.doUrlReward` acepta y reenvía `options`.

- [ ] **Step 1:** Partir de la versión upstream del fichero (`git checkout --theirs` ya aplicado en Tarea 1 dentro de `activities/`). Con `git show main:src/functions/activities/api/UrlReward.ts` delante, re-aplicar: parámetro `options`, sustitución de títulos de log hardcodeados por `tag`, `source` en la llamada a `reportOfferActivity`, y `isNonCrediting` si upstream no trae equivalente.
- [ ] **Step 2:** `Activities.ts`: `doUrlReward = async (promotion: BasePromotion, options?: UrlRewardOptions)` reenviando.
- [ ] **Step 3:** `npx tsc --noEmit`; commit `sync(4.3.1): UrlReward parametrizado (tag/source) sobre base upstream`.

---

### Task 9: `WelcomeTour` reubicado en `rewards/`

**Files:**
- Move: `src/functions/activities/browser/WelcomeTour.ts` → `src/functions/activities/rewards/WelcomeTour.ts`
- Modify: la clase (`extends BaseActivity`), `src/functions/Activities.ts`
- Test: `src/functions/WelcomeTour.test.ts` (existente; solo cambia el import)

- [ ] **Step 1:** `git mv src/functions/activities/browser/WelcomeTour.ts src/functions/activities/rewards/WelcomeTour.ts`; dentro: `extends Workers` → `extends BaseActivity`; ajustar imports relativos (`UrlReward`, `welcomeTourOptions`, `URLs`). La lógica settle-and-measure (delta contra `afterReport`, no contra `startBalance`) no se toca.
- [ ] **Step 2:** `Activities.ts`: re-añadir `doWelcomeTour = async (promotion: BasePromotion, page: Page): Promise<void>`.
- [ ] **Step 3:** Actualizar import en `src/functions/WelcomeTour.test.ts`; `npm run test:unit` PASS (8 tests del tour incluidos); commit `sync(4.3.1): welcome tour sobre BaseActivity en rewards/`.

---

### Task 10: LINK-OFFERS y EARN-SWEEP como actividades propias; adiós `Workers.ts`

**Files:**
- Create: `src/functions/activities/rewards/LinkOffers.ts`, `src/functions/activities/rewards/EarnSweep.ts`
- Modify: `src/functions/Activities.ts`, `src/functions/LinkOffers.test.ts` (import), `src/functions/SearchQueryQueue.ts` (resolver conflicto del ledger)
- Delete: `src/functions/Workers.ts`

**Interfaces:**
- Produces:
  - `LinkOffers.ts`: `export function linkOfferVisitKey(email: string, url: string): string`, `export function filterLinkOfferUrls(rawUrls: string[]): string[]`, `export class LinkOffers extends BaseActivity { public async doBingLinkOffers(): Promise<void> }`
  - `EarnSweep.ts`: `export class EarnSweep extends BaseActivity { public async sweepEarnSnapshotOffers(data: DashboardData): Promise<void> }`
  - `Activities.ts`: `doBingLinkOffers = async (): Promise<void>` y `doEarnSweep = async (data: DashboardData): Promise<void>` (los consume la Tarea 11 desde index.ts).

- [ ] **Step 1:** Crear `LinkOffers.ts` moviendo **sin cambios de lógica** desde `git show main:src/functions/Workers.ts`: constantes `MAX_SWEEP_OFFERS` no (esa va a EarnSweep), `MAX_LINK_OFFERS`, `LINK_OFFER_PATTERN`, funciones `linkOfferVisitKey`/`filterLinkOfferUrls`, y los métodos `doBingLinkOffers`, `collectLinkOfferUrls`, `linkOfferDiscoveryKey`. Imports: `SearchQueryLedger` (`../../SearchQueryLedger`), `URLs`, `BaseActivity`.
- [ ] **Step 2:** Crear `EarnSweep.ts` moviendo `sweepEarnSnapshotOffers` + `MAX_SWEEP_OFFERS` (import de `reportOfferActivity` desde `../api/ReportPromotion`).
- [ ] **Step 3:** `SearchQueryQueue.ts`: resolver el conflicto conservando el ledger del fork (`crossAccountQueryDedup`, `syncLedger`, `markSucceeded`) sobre la base upstream del fichero.
- [ ] **Step 4:** Actualizar `src/functions/LinkOffers.test.ts` para importar de `./activities/rewards/LinkOffers`. Run `npm run test:unit` → PASS (6 tests de link offers + 8 de ledger).
- [ ] **Step 5:** `git rm src/functions/Workers.ts` — antes, `git show main:src/functions/Workers.ts | Select-String 'private|public'` y confirmar que cada miembro tiene nuevo hogar (checklist: doDailySet→upstream DailySet, doMorePromotions→upstream MorePromotions, sweep→EarnSweep, linkOffers→LinkOffers, doAppPromotions→upstream AppPromotions, doPunchCards/solvePunchCard/reportQuestChild→Tarea 11, doClaimBonusPoints→upstream, solveActivities→Tarea 6, skippedTypes→ActivityGaps).
- [ ] **Step 6:** Commit `sync(4.3.1): link-offers y earn-sweep como actividades; Workers.ts eliminado`.

---

### Task 11: `PunchCards` (deltas del fork) + `index.ts` reconstruido

**Files:**
- Modify: `src/functions/activities/rewards/PunchCards.ts`, `src/index.ts`

**Interfaces:**
- Consumes: todo lo producido en 2-10.
- Produces: `MicrosoftRewardsBot` con `public activityGaps: ActivityGaps`, `public pointsBySource: Record<string, number>`, `public creditPoints(source: string, amount: number, newBalance?: number): void`, y el flujo `Main` completo.

- [ ] **Step 1: PunchCards** — diff dirigido: `git diff upstream/v4:src/functions/activities/rewards/PunchCards.ts` contra nuestro `git show main:src/functions/Workers.ts` (sección punchcards). Re-aplicar solo lo que falte: fallback `apiChildren` (`apiCard?.childPromotions` filtrados) enviado a `new PromotionActivityRunner(this.bot).run(apiChildren)`, orden por `priority` del API, y `this.bot.creditPoints('punchcard', …)` en `reportQuestChild`. Si upstream ya trae `mergeApiParents`, no duplicar.
- [ ] **Step 2: index.ts — base upstream.** `git checkout --theirs -- src/index.ts`. Con `git show main:src/index.ts` como referencia, re-aplicar en este orden (cada bloque compila antes de pasar al siguiente):
  1. Imports fork: `runScheduled`, `formatRunSummary`/`formatPointsBySource`, `sendEmail`/`emailEnabled`, `fatalErrorGuard`, `installTlsPeerCertificateGuard()` (a nivel de módulo, antes de cualquier fork del cluster), `EarningsHistory`, `ActivityGaps`.
  2. Campos: `pointsBySource`, `creditPoints`, `activityGaps`, `restoredSession`/`repairCurrentBrowserSession`/`setCurrentSessionRestored`/`currentSessionWasRestored` (si upstream no los trae ya).
  3. `runMaster`: sustituir el bucle `accountChunks` + `waitBeforeNextAccount` de upstream por nuestro `runOne` de un-account-por-worker + `runScheduled` (copiar de main); conservar de upstream el relay de webhooks del handler de mensajes (incluido Telegram). Borrar `waitBeforeNextAccount` y toda referencia a `config.accountDelay` en el flujo (la clave queda solo en schema).
  4. `runTasks`: nuestro shuffle+`accountStartDelay`, el guard de `fatalErrorGuard.guard(this.Main(account).catch(...))` con su log `ACCOUNT-ERROR` en ambas ramas de fallo, y **conservar de upstream** el manejo de `AccountRunResult.skippedForBotWarning` (log `ACCOUNT-SKIP`; no emitir `ACCOUNT-ERROR` para ese caso — ver Tarea 12), el locale (`resolveAccountLocale` + región cacheada) y el `HttpClient` con `Accept-Language`.
  5. `run()`: email de arranque + `rerunPassLabel/rerunPassSubject` (el sufijo de pass sigue siendo lo último de la línea RUN-START).
  6. `logRunSummary` + `sendSummaryEmail` antes/después de RUN-END en ambos caminos.
  7. `Main`: sobre la estructura upstream (fullApi / edge-browsing / bot-warning), insertar nuestras llamadas en el bloque desktop: `activityGaps.clear()` al inicio de cuenta; tras `doMorePromotions`: `if (this.config.workers.doMorePromotions) { await this.activities.doEarnSweep(data); await this.activities.doBingLinkOffers() }`; `EarningsHistory.record` donde estaba; reporte de gaps (`ACTIVITY-GAPS` desde `activityGaps.summarize()`) donde estaba `reportSkippedTypes()`.
  8. Hooks `uncaughtException`/`unhandledRejection` con `fatalErrorGuard.report` + `isBrowserClosedError` (copiar de main).
- [ ] **Step 3: Compila todo el árbol** — `npm run build` sin errores. `npm run test:unit` PASS completo.
- [ ] **Step 4:** Commit `sync(4.3.1): index.ts reconstruido sobre base upstream con features del fork`.

---

### Task 12: Bot-warning × cadena de repesca (TDD)

**Files:**
- Modify: `scripts/api/logParser.js` (versión upstream adoptada en Tarea 1), `scripts/api/rerunController.js`
- Test: `scripts/api/rerunController.test.js` (ampliar), `scripts/api/logParser.test.js` (ampliar el de upstream)

**Interfaces:**
- Produces: una cuenta saltada por `Fraud_UserWarning_BotScore_UX` queda `success: false, skipReason: 'bot-warning'` en el run-state, y `decideNextPass` **no** la repesca.

- [ ] **Step 1: Tests primero.** En `logParser.test.js` (estilo upstream, `node:test`):

```js
test('ACCOUNT-SKIP por bot-warning marca skipReason y no cuenta como error normal', () => {
    const state = createRunState()
    applyLogToRunState(state, parseLogLine('[8/25/2026, 10:00:00 AM] [x] [INFO] MAIN [ACCOUNT-START] Starting account: a@b.com | geoLocale: ES'))
    applyLogToRunState(state, parseLogLine('[8/25/2026, 10:00:05 AM] [x] [WARN] MAIN [ACCOUNT-SKIP] Skipping account a@b.com | reason=Fraud_UserWarning_BotScore_UX'))
    const acc = state.accounts.get('a@b.com')
    assert.equal(acc.success, false)
    assert.equal(acc.skipReason, 'bot-warning')
})
```
En `rerunController.test.js`:

```js
test('una cuenta con skipReason bot-warning no entra en la repesca', () => {
    const decision = decideNextPass({
        runAccounts: [{ email: 'a@b.com', success: false, skipReason: 'bot-warning', collectedPoints: 0 }],
        knownAccounts: [{ index: 1, email: 'a@b.com' }],
        autoRerun: { enabled: true, maxPasses: 3, delayMinutes: 5 },
        pass: 1, runFinished: true
    })
    assert.equal(decision.shouldRerun, false)
    assert.equal(decision.reason, 'nothing-pending')
})
```
Run `npm run test:api` → FAIL (feature ausente). Ajustar el texto exacto de la línea `ACCOUNT-SKIP` al que emita `index.ts` tras la Tarea 11 (el test manda sobre este plan si difieren).

- [ ] **Step 2: Implementar** — en `logParser.js`, caso `'ACCOUNT-SKIP'`: `acc.success = false; acc.skipReason = message.includes('Fraud_UserWarning_BotScore_UX') ? 'bot-warning' : 'skipped'`. En `decideNextPass`, el predicado de retry excluye `account?.skipReason === 'bot-warning'`.
- [ ] **Step 3:** `npm run test:api` PASS completo (incluye los 26 previos de rerunController y el `runStartSuffix.test.js`). Commit `sync(4.3.1): bot-warning no se repesca`.

---

### Task 13: `scripts/api` — re-aplicar los añadidos upstream sobre nuestra base

**Files:**
- Modify: `scripts/api/server.js`, `scripts/api/accounts.js`, `scripts/api/configEditor.js`, `scripts/api/processManager.js`, `scripts/api/sessionStore.js`
- Test: `scripts/api/accounts.test.js` (ampliar)

- [ ] **Step 1:** `configEditor.js`: quedó resuelto a upstream en Tarea 1 (no lo tocábamos) — verificar que exporta `diffConfig`/`syncMissingDefaults` y compila con `node --check`.
- [ ] **Step 2:** `server.js` (nuestra base): añadir de upstream las rutas `GET /config/diff` y `POST /config/sync` (gated por `ALLOW_CONFIG_WRITE`), copiando los handlers de `git show upstream/v4:scripts/api/server.js` y registrándolas en el índice de rutas; añadir `edgeBrowsing: a.edgeBrowsing ?? null` en `toHistoryRecord`.
- [ ] **Step 3:** `accounts.js` (nuestra base): imports `normalizeGeoLocale`/`normalizeLanguageCode` de `../env.js` aplicados a los campos de cuenta; `mergeAccountStats` añade `edgeBrowsing` (primer no-null por cadena, mismo patrón que `streakProtection`). Test primero en `accounts.test.js`:

```js
test('edgeBrowsing toma el valor más reciente no nulo', () => {
    const [acc] = mergeAccountStats(
        [{ index: 1, email: 'a@b.com', emailKey: 'a@b.com' }],
        [
            { startedAt: '2', chainId: '2', accounts: [{ email: 'a@b.com', edgeBrowsing: null }] },
            { startedAt: '1', chainId: '1', accounts: [{ email: 'a@b.com', edgeBrowsing: { status: 'completed' } }] }
        ]
    )
    assert.deepEqual(acc.edgeBrowsing, { status: 'completed' })
})
```
- [ ] **Step 4:** `processManager.js`: exponer `edgeBrowsing` en el snapshot de cuenta (línea única upstream). `sessionStore.js`: ya es upstream (borrado de `account_metadata`) — verificar.
- [ ] **Step 5:** `npm run test:api` PASS; commit `sync(4.3.1): API con config/diff+sync y edgeBrowsing`.

---

### Task 14: Capa Docker

**Files:**
- Modify: `scripts/docker/entrypoint.sh`, `scripts/docker/run_daily.sh`, `Dockerfile`, `src/crontab.template`

- [ ] **Step 1:** `entrypoint.sh`: adoptar la versión upstream (ConfigSync + ConfigEnvOverrides; sin `_cfg`, sin `_find_default_drift`, sin check de password). Conservar de la nuestra únicamente lo que upstream no cubra tras revisión del diff (a fecha del mapa: nada — nuestras claves ya viajan por `ENV_OVERRIDES` desde la Tarea 2).
- [ ] **Step 2:** `run_daily.sh`: base upstream + re-aplicar nuestro gating (`SCHEDULED_TRIGGER`/`RUN_WEEKDAY_HOUR`/`RUN_WEEKEND_HOUR`, `_dow`/`_hour`, weekend=`_dow -ge 6`). `src/crontab.template`: conservar el prefijo `SCHEDULED_TRIGGER=1`.
- [ ] **Step 3:** `Dockerfile`: resolver como unión — upstream ya copia `scripts/env.js`; asegurar también `scripts/utils.js` (nuestro fix previo).
- [ ] **Step 4:** Smoke local del contenedor **antes** de tocar la VM:

```powershell
docker build -t rewards-sync-test .
docker run --rm -e ACCOUNT_1_EMAIL=smoke@test.local -e TZ=Europe/Madrid rewards-sync-test node dist/util/ConfigSync.js sync --config /tmp/c.json --example /usr/src/microsoft-rewards-script/config.example.json
```
Expected: crea el config desde el example y sale 0 (valida que ConfigSync está compilado y copiado).
- [ ] **Step 5:** Commit `sync(4.3.1): entrypoint sobre ConfigSync; gating weekday/weekend conservado`.

---

### Task 15: Verificación integral + documentación

**Files:**
- Modify: `CLAUDE.md`, `README.md`, `scripts/api/README.md`

- [ ] **Step 1:** `npm run lint` limpio (o solo warnings preexistentes); `npm run build`; `npm test` (unit + api) **todo verde**; anotar el recuento de tests como línea base.
- [ ] **Step 2:** Documentar en `CLAUDE.md`: la nueva convención de flags (ENV_OVERRIDES en lugar de `_cfg`), el nuevo hogar de cada claiming path (`rewards/LinkOffers.ts`, `rewards/EarnSweep.ts`, `rewards/WelcomeTour.ts`, routing en `PromotionActivityRunner`), la semántica bot-warning/no-repesca, y que `accountDelay` (upstream) es inerte frente a `accountStartDelay` (fork). README: filas nuevas de config (`contintueOnBotWarning`, `experimental.edgeBrowsing`, `experimental.blockMedia`, `CONFIG_AUTO_SYNC`) y sección "How activities are claimed" apuntando a los ficheros nuevos.
- [ ] **Step 3:** Commit `docs: convenciones y mapa de claiming tras sync 4.3.1`.

---

### Task 16: Despliegue en la VM con validación por fases

**Files:** ninguno local (operación remota). Requiere permiso SSH.

- [ ] **Step 1: Backup** — `ssh opc@82.70.87.42 "cd ~/rewards && tar czf ~/backup-rewards-$(date +%F-%H%M).tar.gz data sessions config .env compose.yaml"` y `docker tag rewards-microsoft-rewards-script rewards-backup-pre431` (rollback instantáneo).
- [ ] **Step 2: Envío** — `git archive` de la rama `sync/upstream-431` → scp → `tar xzf --exclude=compose.yaml` en `~/rewards` (¡nunca `rm -rf`!).
- [ ] **Step 3: Config del VM** — el entrypoint nuevo usa ConfigSync: primera ejecución avisará de claves nuevas. Decidir en el momento: añadir `CONFIG_AUTO_SYNC: 'true'` al compose del VM (recomendado; es justo el dolor que veníamos arrastrando).
- [ ] **Step 4: Rebuild + arranque** — `docker compose build && docker compose up -d`; verificar `healthy`, dashboard 200, `wc -l data/history.ndjson` intacto, `/accounts` con puntos y rachas (contrato de la sesión del 31-07).
- [ ] **Step 5: Run de validación de una sola cuenta** desde el dashboard (la de menos valor). Observar en logs: login OK con el flujo nuevo, `DAILY-SET`/`MORE-PROMOTIONS` reclamando, líneas `QUIZ`, `LINK-OFFERS`, `EARN-SWEEP` presentes, `RUN-SUMMARY` y email recibidos, y que la repesca (si aplica) sigue encadenando con `chainId`.
- [ ] **Step 6: Observación 48h** — los dos runs programados siguientes completos con todas las cuentas; comparar puntos/día contra la semana previa en el dashboard. **Rollback si algo va mal:** `docker compose down && docker tag rewards-backup-pre431 rewards-microsoft-rewards-script && docker compose up -d` + restaurar el tar si hiciera falta.

---

### Task 17: Cierre

- [ ] **Step 1:** `git checkout main && git merge sync/upstream-431 --no-edit && git branch -d sync/upstream-431`
- [ ] **Step 2:** `git branch -f feature/rewards-dashboard-fase2 main` y push de ambas a origin.
- [ ] **Step 3:** `graphify update .` (62+ ficheros cambiados; el grafo lo necesita).
- [ ] **Step 4:** Actualizar memorias: `upstream-v420-sync-backlog.md` → resuelto/borrar; `git-repos-and-sync.md` → nueva convención ENV_OVERRIDES y el patrón de conflicto actualizado (ya no es "index.ts runMaster" sino "runner + index.ts Main").

---

## Autochequeo del plan (hecho al escribirlo)

- Cobertura contra el mapa de drift: los 13 grupos de features del fork tienen tarea (Workers→5/6/10/11, Quiz→7, WelcomeTour/UrlReward→8/9, Locale→3, Scheduler/RunSummary/Email/FatalErrorGuard/TlsGuard/EarningsHistory→11, PageStability→4, Ledger→10, rerun/pausas→12, dashboard→13, Docker→14, docs→15). Los 6 riesgos del mapa upstream (renames, Workers borrado, isMobile getter, proxy-agents, typo `contintueOnBotWarning`, regexes Turbopack) están cubiertos en Global Constraints o en su tarea.
- Sin placeholders: donde el contenido depende del estado real del merge, el paso da el comando exacto de extracción (`git show main:...` / `git show upstream/v4:...`) y el criterio de resolución, no un "resolver apropiadamente".
- Consistencia de firmas: `doEarnSweep`/`doBingLinkOffers`/`doQuiz`/`doWelcomeTour` se definen en 7-10 y se consumen en 6 y 11 con las mismas firmas.
