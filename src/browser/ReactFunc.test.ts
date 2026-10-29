import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { MicrosoftRewardsBot } from '../index'
import ReactFunc from './ReactFunc'

const noop = () => {}
const bot = {
    isMobile: false,
    logger: { info: noop, debug: noop, warn: noop, error: noop }
} as unknown as MicrosoftRewardsBot

const react = new ReactFunc(bot)

// Wraps an RSC payload the way Next.js streams it into the HTML
function page(...rows: string[]): string {
    return rows.map(r => `<script>self.__next_f.push([1,${JSON.stringify(r)}])</script>`).join('')
}

const PARENT = 'WW_Halloween_pcparent_quest_punchcard'
const padding = `9:${JSON.stringify({ filler: 'x'.repeat(6000) })}\n`

test('resuelve los chunks $L referenciados lejos de la tarjeta (Halloween Quest)', () => {
    const html = page(
        `1:["$","a",null,{"href":"/earn/quest/${PARENT}","children":["$L82","$L83"]}]\n`,
        padding,
        `82:["$","img",null,{"alt":"Halloween Quest"}]\n`,
        `83:["$","div",null,{"children":[["+","50"],"0 de 6"]}]\n`
    )

    const [quest] = react.snapshotQuestList(html)
    assert.equal(quest?.offerId, PARENT)
    assert.equal(quest?.title, 'Halloween Quest')
    assert.equal(quest?.pointProgressMax, 50)
    assert.equal(quest?.complete, false)
})

test('un progreso localizado completo marca la quest como hecha', () => {
    const html = page(
        `1:["$","a",null,{"href":"/earn/quest/${PARENT}","children":["$L82"]}]\n`,
        `82:["$","div",null,{"children":[["","150"],"6 von 6"]}]\n`
    )

    const [quest] = react.snapshotQuestList(html)
    assert.equal(quest?.pointProgressMax, 150)
    assert.equal(quest?.complete, true)
})

test('una fecha cerca de la tarjeta no se confunde con el progreso', () => {
    const html = page(
        `1:["$","a",null,{"href":"/earn/quest/${PARENT}","children":[["+","50"],"Ends 29/10/2026"]}]\n`
    )

    const [quest] = react.snapshotQuestList(html)
    assert.equal(quest?.complete, false)
})

test('los ids de chunk de una pagina no se resuelven con los de otra', () => {
    const earn = page(
        `1:["$","a",null,{"href":"/earn/quest/${PARENT}","children":["$L82"]}]\n`,
        `82:["$","div",null,{"children":[["+","50"],"0/6"]}]\n`
    )
    const dashboard = page(`82:["$","div",null,{"children":[["+","999"],"6/6"]}]\n`)

    const [quest] = react.snapshotQuestList(earn, dashboard)
    assert.equal(quest?.pointProgressMax, 50)
    assert.equal(quest?.complete, false)
})

test('sigue leyendo el formato inline anterior', () => {
    const html = page(
        `1:["$","a",null,{"href":"/earn/quest/${PARENT}","title":"Old card","children":[["+","1,200"],"5/5 tasks"]}]\n`
    )

    const [quest] = react.snapshotQuestList(html)
    assert.equal(quest?.title, 'Old card')
    assert.equal(quest?.pointProgressMax, 1200)
    assert.equal(quest?.complete, true)
})
