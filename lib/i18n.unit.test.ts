import { readdir } from 'node:fs/promises'
import { basename, extname, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  generateChromeMessages,
  parseMessagesFile,
} from '@wxt-dev/i18n/build'
import {
  documentLanguage,
  getUiLanguage,
  isUiLanguageSetting,
  setUiLanguage,
  subscribeUiLanguage,
  t,
  UI_LANGUAGE_OPTIONS,
  UI_LANGUAGES,
} from './i18n'
import {
  getDefaultTargetLanguage,
  getLocalizedLanguageOptions,
  langs,
  normalizeLanguageCode,
} from './translate/lang'

const LOCALES_DIR = resolve(__dirname, '../locales')
const EXPECTED_LOCALES = [
  'en',
  'ja',
  'ko',
  'pt_BR',
  'ru',
  'vi',
  'zh_CN',
  'zh_TW',
] as const

describe('locales completeness and parity', () => {
  it('contains exactly the expected 8 locale files', async () => {
    const files = (await readdir(LOCALES_DIR))
      .filter((f) => f.endsWith('.json'))
      .map((f) => basename(f, extname(f)))
      .sort()
    expect(files).toEqual([...EXPECTED_LOCALES])
  })

  it('keeps keys, placeholders, non-empty values, and description length valid across all locales', async () => {
    const baseMessages = await parseMessagesFile(resolve(LOCALES_DIR, 'en.json'))
    const baseMap = new Map(
      baseMessages
        .filter((m) => !m.key[0]?.startsWith('@@'))
        .map((m) => [m.key.join('.'), m]),
    )
    const baseKeys = [...baseMap.keys()].sort()

    for (const locale of EXPECTED_LOCALES) {
      const messages = await parseMessagesFile(
        resolve(LOCALES_DIR, `${locale}.json`),
      )
      const localeMap = new Map(
        messages
          .filter((m) => !m.key[0]?.startsWith('@@'))
          .map((m) => [m.key.join('.'), m]),
      )

      expect([...localeMap.keys()].sort(), `${locale} keys mismatch`).toEqual(
        baseKeys,
      )

      for (const key of baseKeys) {
        const expected = baseMap.get(key)!
        const actual = localeMap.get(key)!

        expect(
          actual.substitutions,
          `${locale}:${key} positional substitutions mismatch`,
        ).toBe(expected.substitutions)
        expect(
          [...actual.namedSubstitutions].sort(),
          `${locale}:${key} named substitutions mismatch`,
        ).toEqual([...expected.namedSubstitutions].sort())
      }

      const chromeMessages = generateChromeMessages(messages)
      for (const [chromeKey, entry] of Object.entries(chromeMessages)) {
        expect(
          entry.message.trim().length,
          `${locale}:${chromeKey} must not be empty`,
        ).toBeGreaterThan(0)
      }

      // Chrome Web Store enforces a 132-character limit on manifest.description.
      const extDescription = chromeMessages.extDescription?.message ?? ''
      expect(extDescription.length, `${locale}:extDescription missing`).toBeGreaterThan(0)
      expect(
        extDescription.length,
        `${locale}:extDescription exceeds Chrome Web Store 132-char limit`,
      ).toBeLessThanOrEqual(132)
    }
  })
})

describe('default target language and localized language options', () => {
  it('normalizes underscore locale codes as well as hyphenated BCP 47', () => {
    expect(normalizeLanguageCode('zh_CN')).toBe('zh-Hans')
    expect(normalizeLanguageCode('zh_TW')).toBe('zh-Hant')
    expect(normalizeLanguageCode('pt_BR')).toBe('pt')
    expect(normalizeLanguageCode('en_US')).toBe('en')
  })

  it('derives default target language from UI locale with sensible fallbacks', () => {
    expect(getDefaultTargetLanguage('ja')).toBe('ja')
    expect(getDefaultTargetLanguage('ja-JP')).toBe('ja')
    expect(getDefaultTargetLanguage('zh-CN')).toBe('zh-Hans')
    expect(getDefaultTargetLanguage('zh_CN')).toBe('zh-Hans')
    expect(getDefaultTargetLanguage('zh-TW')).toBe('zh-Hant')
    expect(getDefaultTargetLanguage('zh_TW')).toBe('zh-Hant')
    expect(getDefaultTargetLanguage('zh-HK')).toBe('zh-Hant')
    expect(getDefaultTargetLanguage('ko')).toBe('ko')
    expect(getDefaultTargetLanguage('ko-KR')).toBe('ko')
    expect(getDefaultTargetLanguage('ru')).toBe('ru')
    expect(getDefaultTargetLanguage('vi')).toBe('vi')
    expect(getDefaultTargetLanguage('pt-BR')).toBe('pt')
    expect(getDefaultTargetLanguage('pt_BR')).toBe('pt')
    expect(getDefaultTargetLanguage('en-US')).toBe('en')
    expect(getDefaultTargetLanguage('fil')).toBe('tl')
    expect(getDefaultTargetLanguage('nb-NO')).toBe('no')
    expect(getDefaultTargetLanguage('unknown-XX')).toBe('en')
  })

  it('localizes and sorts all supported languages via Intl.DisplayNames', () => {
    const totalLangs = Object.keys(langs).length

    const jaOptions = getLocalizedLanguageOptions('ja')
    expect(jaOptions).toHaveLength(totalLangs)
    expect(jaOptions.find((o) => o.code === 'ja')?.label).toBe('日本語')
    expect(jaOptions.find((o) => o.code === 'en')?.label).toBe('英語')

    const zhOptions = getLocalizedLanguageOptions('zh_CN')
    expect(zhOptions).toHaveLength(totalLangs)
    expect(zhOptions.find((o) => o.code === 'zh-Hans')?.label).toBe('简体中文')
    expect(zhOptions.find((o) => o.code === 'ja')?.label).toBe('日语')

    const ruOptions = getLocalizedLanguageOptions('ru')
    expect(ruOptions).toHaveLength(totalLangs)
    expect(ruOptions.find((o) => o.code === 'ja')?.label).toBe('Японский')

    const ptOptions = getLocalizedLanguageOptions('pt_BR')
    expect(ptOptions).toHaveLength(totalLangs)
    expect(ptOptions.find((o) => o.code === 'pt')?.label).toBe('Português')

    // Invalid locale string should fall back gracefully without throwing.
    const fallbackOptions = getLocalizedLanguageOptions('invalid!!!locale')
    expect(fallbackOptions).toHaveLength(totalLangs)
  })
})

describe('runtime uiLanguage override', () => {
  afterEach(() => setUiLanguage('auto'))

  it('exposes options for every supported UI language in ISO code order', () => {
    expect(UI_LANGUAGE_OPTIONS.map((o) => o.value)).toEqual([...UI_LANGUAGES])
    expect([...UI_LANGUAGES]).toEqual([...EXPECTED_LOCALES])
    expect(isUiLanguageSetting('auto')).toBe(true)
    expect(isUiLanguageSetting('ja')).toBe(true)
    expect(isUiLanguageSetting('zh_CN')).toBe(true)
    expect(isUiLanguageSetting('fr')).toBe(false)
  })

  it('switches locale synchronously, formats named substitutions, and notifies subscribers', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeUiLanguage(listener)

    expect(getUiLanguage()).toBe('auto')

    setUiLanguage('ja')
    expect(getUiLanguage()).toBe('ja')
    expect(documentLanguage()).toBe('ja')
    expect(t('popup.enableSubtitles')).toBe('字幕を有効にする')
    expect(t('errors.impRequestFailed', { status: 503 })).toBe(
      'Imp Credits：リクエストに失敗しました（503）',
    )

    setUiLanguage('zh_TW')
    expect(documentLanguage()).toBe('zh-TW')
    expect(t('options.uiLanguage')).toBe('介面語言')
    expect(t('options.openai.connectionFailed', { message: '401' })).toBe(
      '連線失敗：401',
    )

    setUiLanguage('ru')
    expect(documentLanguage()).toBe('ru')
    expect(t('errors.unsupportedEngine', { engine: 'foo' })).toBe(
      'Движок перевода «foo» не поддерживается.',
    )

    setUiLanguage('pt_BR')
    expect(documentLanguage()).toBe('pt-BR')
    expect(t('impConnect.failed', { error: '400' })).toBe(
      'Falha na conexão: 400 — tente novamente nas configurações da extensão',
    )

    expect(listener).toHaveBeenCalledTimes(4)
    // Setting the same language again should be a no-op.
    setUiLanguage('pt_BR')
    expect(listener).toHaveBeenCalledTimes(4)

    setUiLanguage('auto')
    expect(getUiLanguage()).toBe('auto')
    expect(listener).toHaveBeenCalledTimes(5)

    unsubscribe()
  })
})
