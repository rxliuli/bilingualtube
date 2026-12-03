/**
 * Language code standard: BCP 47 (IETF)
 * Reference: https://www.rfc-editor.org/rfc/bcp/bcp47.txt
 *
 * Chinese variants:
 * - zh-Hans: Simplified Chinese (Hans = Han Simplified)
 * - zh-Hant: Traditional Chinese (Hant = Han Traditional)
 */
export const langs = {
  af: 'Afrikaans',
  sq: 'Albanian',
  am: 'Amharic',
  ar: 'Arabic',
  hy: 'Armenian',
  az: 'Azerbaijani',
  eu: 'Basque',
  be: 'Belarusian',
  bn: 'Bengali',
  bs: 'Bosnian',
  bg: 'Bulgarian',
  ca: 'Catalan',
  ceb: 'Cebuano',
  ny: 'Chichewa',
  'zh-Hans': 'Chinese Simplified',
  'zh-Hant': 'Chinese Traditional',
  co: 'Corsican',
  hr: 'Croatian',
  cs: 'Czech',
  da: 'Danish',
  nl: 'Dutch',
  en: 'English',
  eo: 'Esperanto',
  et: 'Estonian',
  tl: 'Filipino',
  fi: 'Finnish',
  fr: 'French',
  fy: 'Frisian',
  gl: 'Galician',
  ka: 'Georgian',
  de: 'German',
  el: 'Greek',
  gu: 'Gujarati',
  ht: 'Haitian Creole',
  ha: 'Hausa',
  haw: 'Hawaiian',
  he: 'Hebrew',
  hi: 'Hindi',
  hmn: 'Hmong',
  hu: 'Hungarian',
  is: 'Icelandic',
  ig: 'Igbo',
  id: 'Indonesian',
  ga: 'Irish',
  it: 'Italian',
  ja: 'Japanese',
  jw: 'Javanese',
  kn: 'Kannada',
  kk: 'Kazakh',
  km: 'Khmer',
  ko: 'Korean',
  ku: 'Kurdish (Kurmanji)',
  ky: 'Kyrgyz',
  lo: 'Lao',
  la: 'Latin',
  lv: 'Latvian',
  lt: 'Lithuanian',
  lb: 'Luxembourgish',
  mk: 'Macedonian',
  mg: 'Malagasy',
  ms: 'Malay',
  ml: 'Malayalam',
  mt: 'Maltese',
  mi: 'Maori',
  mr: 'Marathi',
  mn: 'Mongolian',
  my: 'Myanmar (Burmese)',
  ne: 'Nepali',
  no: 'Norwegian',
  ps: 'Pashto',
  fa: 'Persian',
  pl: 'Polish',
  pt: 'Portuguese',
  pa: 'Punjabi',
  ro: 'Romanian',
  ru: 'Russian',
  sm: 'Samoan',
  gd: 'Scots Gaelic',
  sr: 'Serbian',
  st: 'Sesotho',
  sn: 'Shona',
  sd: 'Sindhi',
  si: 'Sinhala',
  sk: 'Slovak',
  sl: 'Slovenian',
  so: 'Somali',
  es: 'Spanish',
  su: 'Sundanese',
  sw: 'Swahili',
  sv: 'Swedish',
  tg: 'Tajik',
  ta: 'Tamil',
  te: 'Telugu',
  th: 'Thai',
  tr: 'Turkish',
  uk: 'Ukrainian',
  ur: 'Urdu',
  uz: 'Uzbek',
  vi: 'Vietnamese',
  cy: 'Welsh',
  xh: 'Xhosa',
  yi: 'Yiddish',
  yo: 'Yoruba',
  zu: 'Zulu',
} as const

export type ToLang = keyof typeof langs

/**
 * Normalize language code to BCP 47 standard format
 * Handles various legacy formats and variants
 */
export function normalizeLanguageCode(lang: string): string {
  const normalized = lang.toLowerCase().trim().replaceAll('_', '-')

  // Handle Simplified Chinese variants
  if (
    normalized === 'zh' ||
    normalized === 'zh-cn' ||
    normalized === 'zh-hans' ||
    normalized === 'zh-sg' ||
    normalized.startsWith('zh-hans')
  ) {
    return 'zh-Hans'
  }

  // Handle Traditional Chinese variants
  if (
    normalized === 'zh-tw' ||
    normalized === 'zh-hant' ||
    normalized === 'zh-hk' ||
    normalized === 'zh-mo' ||
    normalized.startsWith('zh-hant')
  ) {
    return 'zh-Hant'
  }

  // Handle Hebrew legacy code (iw -> he)
  if (normalized === 'iw') {
    return 'he'
  }

  // For other languages, extract the primary language code (e.g., en-US → en)
  const [primary = normalized] = normalized.split('-')
  return primary
}

const UI_TO_TARGET_LANG_ALIASES: Record<string, ToLang> = {
  fil: 'tl',
  in: 'id',
  jv: 'jw',
  nb: 'no',
  nn: 'no',
}

/**
 * Returns the active browser UI language (BCP 47 / WebExtension format),
 * falling back to `navigator.language` and then `'en'`.
 */
export function getUILanguage(): string {
  const g = globalThis as {
    browser?: { i18n?: { getUILanguage?: () => string } }
    chrome?: { i18n?: { getUILanguage?: () => string } }
  }
  const extLang =
    g.browser?.i18n?.getUILanguage?.() ?? g.chrome?.i18n?.getUILanguage?.()
  if (extLang) return extLang
  if (typeof navigator !== 'undefined' && navigator.language) {
    return navigator.language
  }
  return 'en'
}

/**
 * Derives a sensible default target translation language from the browser UI
 * language, falling back to `'en'` when unsupported.
 */
export function getDefaultTargetLanguage(
  uiLanguage: string = getUILanguage(),
): ToLang {
  const normalized = normalizeLanguageCode(uiLanguage)
  if (normalized in langs) {
    return normalized as ToLang
  }
  return UI_TO_TARGET_LANG_ALIASES[normalized] ?? 'en'
}

export interface LanguageOption {
  code: ToLang
  label: string
}

/**
 * Returns all supported target languages with names localized for `uiLanguage`
 * via `Intl.DisplayNames`, sorted according to `uiLanguage` collation rules.
 */
export function getLocalizedLanguageOptions(
  uiLanguage: string = getUILanguage(),
): LanguageOption[] {
  const bcp47Locale = uiLanguage.trim().replaceAll('_', '-') || 'en'
  let displayNames: Intl.DisplayNames | null = null
  let safeLocale = 'en'
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
      displayNames = new Intl.DisplayNames([bcp47Locale], {
        type: 'language',
      })
      safeLocale = bcp47Locale
    }
  } catch {
    displayNames = null
  }

  return (Object.entries(langs) as [ToLang, string][])
    .map(([code, fallbackName]) => {
      let label = fallbackName
      if (displayNames) {
        try {
          const localized = displayNames.of(code)
          if (localized && localized.toLowerCase() !== code.toLowerCase()) {
            // Capitalize a leading lowercase letter for locales whose ICU names
            // are lowercase (e.g. Russian "японский", Portuguese "japonês") so
            // standalone dropdown entries look consistent.
            label = localized.replace(/^\p{Ll}/u, (ch) =>
              ch.toLocaleUpperCase(safeLocale),
            )
          }
        } catch {
          label = fallbackName
        }
      }
      return { code, label }
    })
    .sort((a, b) => a.label.localeCompare(b.label, safeLocale))
}
