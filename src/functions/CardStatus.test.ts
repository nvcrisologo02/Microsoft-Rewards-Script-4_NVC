import { test } from 'node:test'
import assert from 'node:assert/strict'
import { splitLinkCardsByStatus, type LinkCardStatus } from './activities/rewards/CardStatus'

const A = 'https://www.bing.com/search?q=Bing%20news%20quiz&form=ML2BF3&PROGRAMNAME=BingDailyOfferIN'
const B = 'https://www.bing.com/spotlight/imagepuzzle?form=ML2BF0&PROGRAMNAME=BingDailyOfferIN'

const card = (url: string, over: Partial<LinkCardStatus> = {}): LinkCardStatus => ({
    url,
    complete: false,
    locked: false,
    section: 'moreactivities',
    points: 10,
    ...over
})

test('una tarjeta sin marcas queda pendiente', () => {
    assert.deepEqual(splitLinkCardsByStatus([card(A)]).pendingUrls, [A])
})

test('descarta completadas y bloqueadas con su motivo', () => {
    const result = splitLinkCardsByStatus([card(A, { complete: true }), card(B, { locked: true })])
    assert.deepEqual(result.pendingUrls, [])
    assert.deepEqual(
        result.skipped.map(skipped => [skipped.url, skipped.reason]),
        [
            [A, 'complete'],
            [B, 'locked']
        ]
    )
})

test('completa y bloqueada a la vez cuenta como completa', () => {
    assert.equal(splitLinkCardsByStatus([card(A, { complete: true, locked: true })]).skipped[0]!.reason, 'complete')
})

test('si una instancia de la URL está pendiente, la URL queda pendiente', () => {
    const result = splitLinkCardsByStatus([card(A, { complete: true }), card(A)])
    assert.deepEqual(result.pendingUrls, [A])
    assert.deepEqual(result.skipped, [])
})

test('skipped no repite URL', () => {
    assert.equal(
        splitLinkCardsByStatus([card(A, { complete: true }), card(A, { complete: true })]).skipped.length,
        1
    )
})

test('pendingUrls conserva el orden del DOM y no repite URL', () => {
    assert.deepEqual(splitLinkCardsByStatus([card(B), card(A), card(B)]).pendingUrls, [B, A])
})
