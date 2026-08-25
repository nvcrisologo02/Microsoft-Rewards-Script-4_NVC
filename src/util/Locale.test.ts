import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fingerprintMatchesLocale, resolveAccountLocale } from './Locale'

const fpWith = (language: string, header: string) =>
    ({
        fingerprint: { navigator: { language, languages: [language] } },
        headers: { 'accept-language': header }
    }) as never

test('es + ES resuelve a es-ES con accept-language ponderado', () => {
    const locale = resolveAccountLocale({ langCode: 'es', geoLocale: 'ES' })
    assert.equal(locale.locale, 'es-ES')
    assert.equal(locale.language, 'es')
    assert.equal(locale.country, 'ES')
    assert.equal(locale.acceptLanguage, 'es-ES,es;q=0.9')
})

test('geoLocale auto usa el país resuelto del perfil', () => {
    const locale = resolveAccountLocale({ langCode: 'es', geoLocale: 'auto' }, 'ES')
    assert.equal(locale.locale, 'es-ES')
    assert.equal(locale.country, 'ES')
})

test('una fingerprint es-ES coincide con la cuenta es-ES', () => {
    const expected = resolveAccountLocale({ langCode: 'es', geoLocale: 'ES' })
    assert.equal(fingerprintMatchesLocale(fpWith('es-ES', 'es-ES,es;q=0.9'), expected), true)
})

test('una fingerprint en-US no vale para es-ES (se regenera)', () => {
    const expected = resolveAccountLocale({ langCode: 'es', geoLocale: 'ES' })
    assert.equal(fingerprintMatchesLocale(fpWith('en-US', 'en-US'), expected), false)
})

test('cabecera accept-language discrepante invalida la fingerprint', () => {
    const expected = resolveAccountLocale({ langCode: 'es', geoLocale: 'ES' })
    assert.equal(fingerprintMatchesLocale(fpWith('es-ES', 'en-US,en;q=0.9'), expected), false)
})
