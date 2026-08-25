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
