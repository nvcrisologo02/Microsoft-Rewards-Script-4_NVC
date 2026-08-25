import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reconcileCollectedPoints } from './PointsReconciliation'

test('sin canje, lo ganado es el delta de balance (los créditos asíncronos cuentan)', () => {
    const result = reconcileCollectedPoints({
        initialPoints: 1000,
        finalPoints: 1150,
        pointsBySource: { search: 90, quiz: 30 } // el delta 150 incluye créditos que bySource no vio
    })
    assert.equal(result.collectedPoints, 150)
    assert.equal(result.redeemedPoints, 0)
})

test('con canje a mitad de run (delta negativo), lo ganado son los créditos observados', () => {
    // Caso real 17/08: balance 14338 -> 50 con ~150 pts ganados; el canje no es "ganancia negativa"
    const result = reconcileCollectedPoints({
        initialPoints: 14338,
        finalPoints: 50,
        pointsBySource: { search: 102, linkOffers: 30, quiz: 18 }
    })
    assert.equal(result.collectedPoints, 150)
    assert.equal(result.redeemedPoints, 14438) // 150 ganados - (-14288 de delta)
})

test('canje sin créditos rastreados: ganado 0, canjeado el delta completo', () => {
    const result = reconcileCollectedPoints({
        initialPoints: 5250,
        finalPoints: 0,
        pointsBySource: {}
    })
    assert.equal(result.collectedPoints, 0)
    assert.equal(result.redeemedPoints, 5250)
})

test('delta cero se reporta tal cual', () => {
    const result = reconcileCollectedPoints({
        initialPoints: 500,
        finalPoints: 500,
        pointsBySource: {}
    })
    assert.equal(result.collectedPoints, 0)
    assert.equal(result.redeemedPoints, 0)
})
