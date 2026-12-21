## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:

- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).

## Fork-specific notes

This fork tracks `upstream/v4` (TheNetsky/Microsoft-Rewards-Script). Upstream sync runs through `scripts/sync-upstream.ps1`. Upstream moved to `upstream/v5` on 2026-10-31 (full rewrite: `src/functions` -> `src/rewards`, `scripts/api` -> `src/control-api`, new `rewardsMode: browser|api`), and `v4` has had no commits since 2026-09-02. Decision (2026-12-21): stay on v4 + fork. A `git merge upstream/v5` is not viable (it deletes the fork's `scripts/api/` and `src/functions/`), so the sync script only lists v5 commits and fixes worth having are ported by hand; re-check every month or two.

### Claiming paths beyond upstream

`README.md` → "How activities are claimed" is the reference. Since the 4.3.1 sync the fork rides upstream's activities architecture (`Workers.ts` no existe: `BaseActivity` + `rewards/{DailySet,MorePromotions,PunchCards,PromotionActivityRunner}`). Each mechanism has its own log tag:

- `ACTIVITY` / `QUIZ` — dashboard promotions dispatched by `promotionType` in `rewards/PromotionActivityRunner.runPromotion` (upstream only routes `urlreward`; the fork adds `quiz` and `welcometour` there, and unknown types feed `bot.activityGaps` → `ACTIVITY-GAPS`). Quizzes use a three-phase solver (`src/functions/activities/Quiz.ts`): server action → legacy `bingqa/ReportActivity` (via `BrowserFunc.reportQuizActivity`, kept fork-side with its bing cookie jar) → browser click-through.
- `LINK-OFFERS` — `rewards/LinkOffers.ts` scrapes the hydrated `/earn` DOM for Bing daily-offer links (`PROGRAMNAME=`) and visits the pending ones. **These cards are market-gated**: the browser context locale must match the account market — upstream's `util/Locale.ts` (`resolveAccountLocale` → `bot.accountLocale`) feeds it, and the fork passes `accountLocale.locale` as the Playwright context `locale` (upstream only sets the fingerprint).
- `EARN-SWEEP` — `rewards/EarnSweep.ts` reports `/earn` snapshot offers that no dashboard flow owns.
- `PUNCHCARD` — `rewards/PunchCards.ts` (upstream) + fork deltas: falls back to API `childPromotions` via `PromotionActivityRunner` when the quest page renders none, and credits through `bot.creditPoints('punchcard', …)`.
- `WELCOME-TOUR` — offer único de gamificación (`welcometour`, 50 pts), en `rewards/WelcomeTour.ts`. **No está en el snapshot de `/earn`**: intenta la acción de servidor vía `UrlReward` (parametrizado con `welcomeTourOptions()` de `UrlRewardOptions.ts`) y si no suma navega al `destinationUrl`, asienta y mide el delta **contra el balance post-report**, no el inicial.

Credits from link offers and from the server action arrive asynchronously — code that checks a points delta must settle first, or it will misreport which phase earned the points.

### Repesca automática y pausa de cuentas

`scripts/api/rerunController.js` encadena pasadas tras cada run (solo en `API_MODE=true`): repite las cuentas que ganaron puntos o fallaron, hasta `autoRerun.maxPasses` pasadas **totales** (por defecto 3 = run inicial + 2 repescas). `decideNextPass` es puro y concentra todas las reglas; `RerunController` sólo orquesta. `ProcessManager` no se toca — su máquina de estados describe un proceso hijo, y el estado `cooldown` lo compone `server.js` al publicar el estado.

**La repesca sólo ve lo que el padre parsea del log**, no un resumen que el hijo emita al final: `logParser` marca `success` a `true` con `ACCOUNT-END` y a `false` con `ACCOUNT-ERROR`, y una cuenta sin ninguna de las dos se queda en `success: null`, que `decideNextPass` no reintentaba. Por eso todo camino de fallo de cuenta **debe** loguear `ACCOUNT-ERROR` (el fallo de flujo lo logueaba como `FLOW` y la cuenta se perdía en silencio). Como red final, `decideNextPass` recibe `runFinished` (`entry.run.finished`) y trata la ausencia de resultado como fallo **sólo** si el run no llegó a `RUN-END`, es decir, si el hijo murió a medias.

Excepción deliberada: un salto por detección anti-bot (`ACCOUNT-SKIP` con `Fraud_UserWarning_BotScore_UX`, feature upstream 4.3.1) marca `success: false` + `skipReason: 'bot-warning'`, y `decideNextPass` lo **excluye** de la repesca — reintentar una cuenta que Microsoft acaba de señalar es contraproducente. La clave de config para continuar pese al aviso es `contintueOnBotWarning` (**typo literal de upstream en todas las capas**; no corregirlo).

Un error que se escapa al event loop (throw dentro de un callback de EventEmitter, promesa rechazada sin await) esquiva el try/catch por cuenta de `runTasks`. `src/util/FatalErrorGuard.ts` lo reconvierte en rechazo de la cuenta en vuelo, así que el run sigue con la siguiente en lugar de morir entero. Absorbe como mucho 3 por run: Node no garantiza el estado del proceso tras un `uncaughtException`, y el trabajo abandonado se deja el navegador abierto hasta el final.

`excludedAccountIndexes` de `config/schedule.json` es la única fuente de verdad de "cuenta pausada", y la aplican `POST /start` y `POST /restart` cuando la petición no trae selección explícita (`scripts/api/startSelection.js`). Un `accountIndex` explícito la ignora a propósito.

**El proceso hijo renumera los slots a `ACCOUNT_1..N`**, así que el índice que aparece en sus logs no es el real: la única clave de unión válida entre un run y la configuración es el email.

Cada registro del historial lleva `chainId` (compartido por las pasadas de una cadena) y `pass`. `mergeAccountStats` agrupa por cadena antes de calcular, porque leer la última pasada es leer justo la que ya no encontró nada — sin eso «Último run» sale 0 casi todos los días. Los registros anteriores a `chainId` no lo llevan y cuentan como cadena de uno, así que no hay migración.

**«Collected» significa ganado, no delta de balance.** Un canje automático a mitad de run hunde el balance final (17/08: 14338 → 50) y el delta puro registraría una «ganancia» de -14288 que descuadra acumulados y gráficos. El hijo reconcilia en `src/util/PointsReconciliation.ts`: con delta negativo reporta la suma de `pointsBySource` como ganado, loguea el canje aparte (`REDEMPTION`, con `redeemedPoints` inferido) y `ACCOUNT-END` lleva el balance **real** (ya no cumple `currentBalance = previousBalance + pointsGained`). Los registros legados con collected negativo se reinterpretan en lectura — `normalizeRunRecord` en `historyStore.js` (aplicado en `readRuns` y al servir los runs en memoria) más un clamp de defensa en `groupIntoChains` — sin tocar el NDJSON en disco.

En `mergeAccountStats`, `streakProtection` y `streakCounter` se buscan **por separado**: un registro puede traer el objeto de protección con el contador a `null` dentro, y una sola búsqueda dejaría oculto un contador que sigue estando unos registros más atrás.

Las pruebas de `scripts/api/**` ya no están huérfanas: `npm test` = `test:unit` (src) + `test:api`.

### Conventions

- `config.json` is gitignored user-local state. Config changes go to `config.example.json` (tracked) **and** the local `config.json`; never commit the latter. Since 4.3.1 the entrypoint's `_cfg`/jq mechanism is gone: new flags need an `ENV_OVERRIDES` entry in `src/util/ConfigEnvOverrides.ts` + `Config.ts` + `Validator.ts` + `config.example.json` + a README table row. `ConfigSync` (entrypoint) seeds/patches missing keys (`CONFIG_AUTO_SYNC=true` to auto-patch).
- El scheduler de IP única del fork manda: `shuffleAccounts` + `accountStartDelay` (+ `runScheduled`) controlan el espaciado entre cuentas; la clave upstream `accountDelay` queda **inerte** (solo schema).
- **Una sola pasada al día deja puntos sin coger.** `CRON_SCHEDULE` dispara a varias horas y el gate de `scripts/docker/run_daily.sh` (`RUN_WEEKDAY_HOUR` / `RUN_WEEKEND_HOUR`, `_dow >= 6` = fin de semana) decide cuáles corren de verdad. Microsoft publica parte de las ofertas **después** de la mañana: los `WW_Bing_MonthlyFeaturedTopic_<fecha>_*` y los `WW_Rewards_locked_level2_*` del bloque «Seguir ganando» no están en `/earn` a las 07h y sí a media tarde (medido 14/09/2026: `morePromotions remaining=1` a las 07:39 y `remaining=4` a las 16:24, +50 pts en 89 s). Por eso ambas variables aceptan **lista separada por comas** (`'07,18'`): es la forma de tener una segunda pasada. La cadena de repesca de `autoRerun` NO sirve para esto — se agota en ~1 h.
- Daily NDJSON ledgers under `<sessionPath>` (`search-history/`, `link-offers-history/`) both use `SearchQueryLedger`; all filesystem errors degrade silently by design.
- Verification before committing: `npm run lint`, `npm run build`, `npm test`.

### Deployment

Runs 24/7 in Docker on **two** Oracle VMs, each with its own accounts, schedule and machine-local config. Hosts, SSH keys, dashboards and the account list per VM live in `CLAUDE.local.md` (gitignored — `origin` is a public repo, so none of that goes in tracked files). **Every code change must be deployed to both VMs.** Deploy flow, per VM: `git archive main` → `scp` → `tar -xzf --exclude=compose.yaml` in `~/rewards` → `docker compose build && up -d`. The VM's `compose.yaml`, `.env` and `config/config.json` are machine-local and preserved. Since 4.3.1 the entrypoint runs ConfigSync (`CONFIG_AUTO_SYNC: 'true'` is set in the VM compose), so new `config.example.json` keys reach the VM config automatically.

**Tar extraction does not delete removed files.** When a release deletes/renames source files, stale copies stay in `~/rewards/src` and break the in-image `npm run build` (tsc compiles everything under `src/`). Before `docker compose build`, remove them: `git diff --name-only --diff-filter=D --no-renames <deployed>..<new> ` gives the exact list. A failed build is harmless — `up -d` just restarts the previous image.
