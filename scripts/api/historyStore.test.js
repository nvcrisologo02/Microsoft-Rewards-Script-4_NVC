import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { appendRun, historyFilePath, normalizeRunRecord, readRuns } from './historyStore.js'

function makeRoot() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'rc-hist-'))
}

function record(startedAt, collected) {
    return {
        startedAt,
        endedAt: startedAt,
        exit: { code: 0, signal: null, at: startedAt },
        version: '4.0.3',
        collected,
        accounts: [{ email: 'a@x.com', collected, success: true, error: null, streakProtection: null }]
    }
}

test('append creates data dir and file, read returns newest first', () => {
    const root = makeRoot()
    try {
        assert.equal(appendRun(root, record('2026-07-01T07:00:00.000Z', 100)), true)
        assert.equal(appendRun(root, record('2026-07-02T07:00:00.000Z', 200)), true)
        const { runs, total } = readRuns(root)
        assert.equal(total, 2)
        assert.equal(runs[0].collected, 200)
        assert.equal(runs[1].collected, 100)
        assert.equal(fs.existsSync(historyFilePath(root)), true)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('duplicate startedAt against the last line is skipped', () => {
    const root = makeRoot()
    try {
        appendRun(root, record('2026-07-01T07:00:00.000Z', 100))
        assert.equal(appendRun(root, record('2026-07-01T07:00:00.000Z', 100)), false)
        assert.equal(readRuns(root).total, 1)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('corrupt lines are skipped without crashing', () => {
    const root = makeRoot()
    try {
        appendRun(root, record('2026-07-01T07:00:00.000Z', 100))
        fs.appendFileSync(historyFilePath(root), 'NOT-JSON{{{\n')
        appendRun(root, record('2026-07-02T07:00:00.000Z', 200))
        const { runs, total } = readRuns(root)
        assert.equal(total, 2)
        assert.equal(runs[0].collected, 200)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('limit and offset paginate newest-first', () => {
    const root = makeRoot()
    try {
        for (let i = 1; i <= 5; i++) appendRun(root, record(`2026-07-0${i}T07:00:00.000Z`, i * 10))
        const page = readRuns(root, { limit: 2, offset: 1 })
        assert.equal(page.total, 5)
        assert.deepEqual(page.runs.map(r => r.collected), [40, 30])
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('limit: Infinity devuelve el historial completo (lo usa /accounts para el acumulado)', () => {
    const root = makeRoot()
    try {
        for (let i = 1; i <= 5; i++) appendRun(root, record(`2026-07-0${i}T07:00:00.000Z`, i * 10))
        const { runs, total } = readRuns(root, { limit: Infinity })
        assert.equal(total, 5)
        assert.equal(runs.length, 5)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('missing file reads empty', () => {
    const root = makeRoot()
    try {
        assert.deepEqual(readRuns(root), { runs: [], total: 0 })
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('normalizeRunRecord recorta a 0 el collected negativo de un canje y recalcula el total del run', () => {
    // Registro real del 17/08: el canje automático dejó collected=-14288 en una cuenta
    const raw = {
        startedAt: '2026-08-17T05:18:52.517Z',
        collected: -14136,
        accounts: [
            { email: 'nvcrisologo02@gmail.com', collected: -14288, balance: 50, success: true },
            { email: 'otro@x.com', collected: 152, balance: 9000, success: true }
        ]
    }
    const normalized = normalizeRunRecord(raw)
    assert.equal(normalized.accounts[0].collected, 0)
    assert.equal(normalized.accounts[1].collected, 152)
    assert.equal(normalized.collected, 152)
    // El registro original no se muta: el NDJSON en disco conserva el dato crudo
    assert.equal(raw.accounts[0].collected, -14288)
    assert.equal(raw.collected, -14136)
})

test('normalizeRunRecord deja intacto un registro sin negativos', () => {
    const raw = {
        startedAt: '2026-08-18T05:07:19.845Z',
        collected: 500,
        accounts: [{ email: 'a@x.com', collected: 172, balance: 222, success: true }]
    }
    const normalized = normalizeRunRecord(raw)
    // collected del run se conserva tal cual: puede incluir puntos no atribuidos por cuenta
    assert.equal(normalized.collected, 500)
    assert.equal(normalized.accounts[0].collected, 172)
})

test('normalizeRunRecord recorta un collected de run negativo aunque no haya cuentas', () => {
    const normalized = normalizeRunRecord({ startedAt: '2026-08-17T05:18:52.517Z', collected: -100 })
    assert.equal(normalized.collected, 0)
})

test('readRuns devuelve los registros ya normalizados', () => {
    const root = makeRoot()
    try {
        const raw = record('2026-08-17T05:18:52.517Z', -14288)
        appendRun(root, raw)
        const { runs } = readRuns(root)
        assert.equal(runs[0].collected, 0)
        assert.equal(runs[0].accounts[0].collected, 0)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test('HISTORY_FILE env override redirects all operations', () => {
    const root = makeRoot()
    const override = path.join(root, 'elsewhere', 'runs.ndjson')
    process.env.HISTORY_FILE = override
    try {
        assert.equal(historyFilePath(root), path.resolve(override))
        appendRun(root, record('2026-07-01T07:00:00.000Z', 100))
        assert.equal(fs.existsSync(override), true)
        assert.equal(fs.existsSync(path.join(root, 'data', 'history.ndjson')), false)
        assert.equal(readRuns(root).total, 1)
    } finally {
        delete process.env.HISTORY_FILE
        fs.rmSync(root, { recursive: true, force: true })
    }
})
