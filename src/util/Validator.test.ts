import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import path from 'path'
import { validateConfig } from './Validator'

function loadRawConfig(): Record<string, unknown> {
    const file = path.join(__dirname, '../../config.example.json')
    return JSON.parse(fs.readFileSync(file, 'utf-8'))
}

test('activities.quiz defaults to true when absent', () => {
    const raw = loadRawConfig()
    delete (raw.activities as Record<string, unknown>).quiz
    const config = validateConfig(raw)
    assert.strictEqual(config.activities.quiz, true)
})

test('activities.quiz=false is respected', () => {
    const raw = loadRawConfig()
    ;(raw.activities as Record<string, unknown>).quiz = false
    const config = validateConfig(raw)
    assert.strictEqual(config.activities.quiz, false)
})

test('searchSettings.crossAccountQueryDedup defaults to true when absent', () => {
    const raw = loadRawConfig()
    delete (raw.searchSettings as Record<string, unknown>).crossAccountQueryDedup
    const config = validateConfig(raw)
    assert.strictEqual(config.searchSettings.crossAccountQueryDedup, true)
})

test('los defaults del fork sobreviven al merge 4.3.1', () => {
    const config = validateConfig(loadRawConfig())
    assert.equal(config.activities.quiz, true)
    assert.equal(config.activities.linkOffers, true)
    assert.equal(config.activities.welcomeTour, true)
    assert.equal(config.searchSettings.crossAccountQueryDedup, true)
    assert.equal(config.shuffleAccounts, true)
    assert.equal(config.contintueOnBotWarning, false)
    assert.equal(config.experimental.edgeBrowsing, false)
    assert.equal(config.experimental.blockMedia, false)
})
