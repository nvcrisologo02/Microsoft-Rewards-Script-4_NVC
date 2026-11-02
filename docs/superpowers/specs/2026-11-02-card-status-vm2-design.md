# Estado por tarjeta en LINK-OFFERS + resultados de búsqueda (prueba en VM2)

Fecha: 2026-11-02 · Tamaño: cambio pequeño · Rama: `exp/card-status`

## Intención

Probar en paralelo, solo en VM2, dos mejoras sacadas de revisar Cairn y `upstream/v5.0.0`, sin
arriesgar VM1, que sigue en `main` como grupo de control. Si en unos días VM2 rinde igual o mejor
y los logs confirman que las tarjetas se detectan bien, se fusiona en `main` y se despliega en
las dos VMs.

## Objetivos

1. **LINK-OFFERS deja de visitar tarjetas que no dan nada**: las ya completadas y las bloqueadas
   (nivel, solo app). Para detectarlas se usa la estructura del DOM, no el texto, porque las
   cuentas renderizan en es-ES y el vocabulario es desconocido.
2. **Atribución por tarjeta en el log**: tras la pausa de asentamiento, se vuelve a leer el
   estado de las tarjetas visitadas y se registra cuáles pasaron a completadas. Así sabemos qué
   tarjeta pagó aunque el balance llegue con retraso.
3. **Búsquedas más humanas en VM2**: activar `clickRandomResults` y `scrollRandomResults` en el
   `config/config.json` de VM2. Es solo configuración, no hay código.

## Fuera de alcance

- Cambiar las fuentes de búsqueda: la diversidad ya está cubierta (10 fuentes, barajado por
  cuenta, cluster con sugerencias de Bing y `crossAccountQueryDedup`).
- EARN-SWEEP: ya filtra con el `isCompleted` del snapshot.
- Migrar a v5, Xvfb y subida gradual: son experimentos aparte.
- Que los créditos (`creditPoints`) pasen a basarse en el estado de la tarjeta: siguen saliendo
  del delta de balance. La atribución es solo diagnóstica.

## Anti-objetivos

- Que LINK-OFFERS **visite menos** tarjetas pendientes que hoy. Una tarjeta sin marcas
  reconocibles se visita como siempre: ante la duda, se visita.
- Romper la comparabilidad con VM1, cambiando otras cosas en la misma rama.

## Enfoques considerados

1. **Fork v4 + detector estructural de v5** (elegido). Es pequeño, se compara bien con VM1 y
   conserva todo lo propio del fork.
2. v5 tal cual en VM2: mide upstream, pero pierde lo propio del fork. Queda como experimento
   aparte.
3. Portar el fork a v5: es una migración de días; solo tendría sentido si la opción 2 lo
   justificara.

Antes de v5 se descartó leer el texto del estado (como hace Cairn), porque depende del idioma.

## Diseño

**Detector** (nuevo helper puro + evaluación en página, en `LinkOffers.ts` o en un módulo
`CardStatus.ts` al lado). Para cada `a[href*="PROGRAMNAME="]` del `/earn` hidratado:
- `card = anchor.closest('.promo_cont') ?? anchor`
- `complete` = `card` contiene `.bg-statusSuccessRewardsBg`
- `locked` = el anchor o un ancestro tiene `[aria-disabled="true"], [data-disabled], [disabled],
  [inert]`, o `card` contiene `.locked_point, .locked_level_required_text,
  #locked_level_required_text`
- además: `section` (`closest('section[id]')?.id`) y los puntos del badge, solo para el log.

Los selectores son los de `upstream/v5` (`src/rewards/browser/parsers/RewardCardParser.ts`).

**Recogida**: el scraping del DOM pasa a ser la vía principal, porque es la única que da el
estado. El regex sobre el HTML se queda como respaldo si el DOM no da anchors, y en ese caso sin
estado, como hoy. `filterLinkOfferUrls` recibe el estado y descarta `complete || locked`.

**Log**: una línea `LINK-OFFERS` `Card status | total=… complete=… locked=… pending=…`, más una
línea por tarjeta descartada con sección, puntos y motivo. Tras el asentamiento:
`Card status after | url=… complete=true|false`.

**Ledger**: sin cambios. El registro de visitas del día sigue mandando sobre el estado: una
tarjeta visitada hoy no se repite aunque no aparezca como completada.

## Restricciones

- Verificación: `npm run lint`, `npm run build`, `npm test`, con tests unitarios del filtrado.
- Despliegue solo en VM2 (excepción deliberada a la regla de las dos VMs) desde la rama, con
  `git archive exp/card-status`. VM1 no se toca.
- Para volver atrás en VM2: desplegar `main`.

## Qué decide el implementador

Si el detector va en un módulo aparte o dentro de `LinkOffers.ts`, el formato exacto de las
líneas de log y cuántas tarjetas se registran por run.

## Qué se mira en VM2

Durante 2–3 días, en los logs de VM2: cuántas tarjetas salen `complete` o `locked`, si alguna
descartada habría pagado (contrastando con VM1) y si `Card status after` marca completadas las
que subieron el balance. Si `complete` sale siempre 0 en es-ES, la clase no aplica a este
mercado y se revisa.
