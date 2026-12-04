import { createI18n } from '@wxt-dev/i18n'
import type { GeneratedI18nStructure } from '#i18n'
import en from '@/locales/en.json'
import ja from '@/locales/ja.json'
import ko from '@/locales/ko.json'
import ptBR from '@/locales/pt_BR.json'
import ru from '@/locales/ru.json'
import vi from '@/locales/vi.json'
import zhCN from '@/locales/zh_CN.json'
import zhTW from '@/locales/zh_TW.json'
import { getUILanguage } from '@/lib/translate/lang'

export const UI_LANGUAGES = [
  'en',
  'ja',
  'ko',
  'pt_BR',
  'ru',
  'vi',
  'zh_CN',
  'zh_TW',
] as const

export type UiLanguage = (typeof UI_LANGUAGES)[number]

// 'auto' delegates to browser.i18n, which follows the browser UI language and
// cannot be switched at runtime. Choosing a locale overrides t() synchronously.
export type UiLanguageSetting = 'auto' | UiLanguage

// Each language is named in itself (endonym) so a user can always find their
// own language regardless of which locale the UI is currently showing.
// Sorted alphabetically by ISO locale code.
export const UI_LANGUAGE_OPTIONS: readonly {
  value: UiLanguage
  label: string
  lang: string
}[] = [
  { value: 'en', label: 'English', lang: 'en' },
  { value: 'ja', label: '日本語', lang: 'ja' },
  { value: 'ko', label: '한국어', lang: 'ko' },
  { value: 'pt_BR', label: 'Português (Brasil)', lang: 'pt-BR' },
  { value: 'ru', label: 'Русский', lang: 'ru' },
  { value: 'vi', label: 'Tiếng Việt', lang: 'vi' },
  { value: 'zh_CN', label: '简体中文', lang: 'zh-CN' },
  { value: 'zh_TW', label: '繁體中文', lang: 'zh-TW' },
]

type NestedMessages = {
  [key: string]: string | NestedMessages
}

function flattenMessages(
  obj: NestedMessages,
  prefix = '',
  out: Record<string, string> = {},
): Record<string, string> {
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key
    if (typeof value === 'string') {
      out[fullKey] = value
    } else if (value && typeof value === 'object') {
      flattenMessages(value, fullKey, out)
    }
  }
  return out
}

// Flattened copies of locales/*.json (the same source files @wxt-dev/i18n
// compiles into _locales/*/messages.json), enabling instant runtime switching.
const CATALOGS: Record<UiLanguage, Record<string, string>> = {
  en: flattenMessages(en),
  ja: flattenMessages(ja),
  zh_CN: flattenMessages(zhCN),
  ko: flattenMessages(ko),
  zh_TW: flattenMessages(zhTW),
  ru: flattenMessages(ru),
  vi: flattenMessages(vi),
  pt_BR: flattenMessages(ptBR),
}

const UI_LANGUAGE_SET = new Set<string>(UI_LANGUAGES)

export function isUiLanguageSetting(value: unknown): value is UiLanguageSetting {
  return value === 'auto' || (typeof value === 'string' && UI_LANGUAGE_SET.has(value))
}

const NAMED_SUBSTITUTION_RE = /\\(\{)|\{([A-Za-z0-9_]+)\}/g

function applyNamedSubstitutions(
  message: string,
  substitutions: Record<string, string | number>,
): string {
  return message.replace(NAMED_SUBSTITUTION_RE, (match, escaped, key) => {
    if (escaped != null) return escaped
    return Object.prototype.hasOwnProperty.call(substitutions, key)
      ? String(substitutions[key])
      : match
  })
}

const i18n = createI18n<GeneratedI18nStructure>()

let override: UiLanguage | undefined
const listeners = new Set<() => void>()

export const t: typeof i18n.t = ((key: string, ...args: unknown[]): string => {
  if (override) {
    const raw = CATALOGS[override][key]
    if (raw !== undefined) {
      let message = raw
      for (const arg of args) {
        if (Array.isArray(arg)) {
          message = message.replace(/\$([1-9])/g, (m, idx: string) => {
            const val = arg[Number(idx) - 1]
            return val !== undefined ? String(val) : m
          })
        } else if (typeof arg === 'object' && arg !== null) {
          message = applyNamedSubstitutions(
            message,
            arg as Record<string, string | number>,
          )
        }
      }
      return message
    }
  }
  return (i18n.t as (k: string, ...rest: unknown[]) => string)(key, ...args)
}) as typeof i18n.t

export function setUiLanguage(setting: UiLanguageSetting | undefined) {
  const next =
    !setting || setting === 'auto' || !UI_LANGUAGE_SET.has(setting)
      ? undefined
      : (setting as UiLanguage)
  if (next === override) return
  override = next
  for (const listener of listeners) listener()
}

export function getUiLanguage(): UiLanguageSetting {
  return override ?? 'auto'
}

export function subscribeUiLanguage(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** BCP 47 tag of the language currently rendered by `t()`, e.g. `zh_TW` -> `zh-TW`. */
export function documentLanguage(): string {
  return (override ?? getUILanguage()).replaceAll('_', '-')
}

/** Syncs `<html lang>` so CJK glyphs and hyphenation match the rendered UI language. */
export function applyDocumentLanguage() {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = documentLanguage()
  }
}
