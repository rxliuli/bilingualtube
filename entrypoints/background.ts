import { checkConnection, exchangeCode, humanizeError } from '@rxliuli/imp-credits-sdk'
import { setUiLanguage, t } from '@/lib/i18n'
import {
  messager,
  type ConnectionCheckResult,
  type TranslateResponse,
} from '@/lib/message'
import {
  getMergedSettings,
  getSyncSettings,
  setSyncSettings,
  type Settings,
} from '@/lib/settings'
import { microsoft } from '@/lib/translate/microsoft'
import { google } from '@/lib/translate/google'
import { openai, OpenAIConfigError } from '@/lib/translate/openai'
import {
  ApiError,
  humanizeImpError,
  imp,
  ImpNotConnectedError,
} from '@/lib/translate/imp'
import { createTranslationGate, TranslateError } from '@/lib/translate/backoff'
import { IMP_API_BASE, IMP_ORIGIN } from '@/lib/imp'
import { getCached, setCached, evictOldEntries } from '@/lib/cache'

class UnsupportedEngineError extends TranslateError {
  engine: string
  constructor(engine: string) {
    super('auth', `Translator engine "${engine}" is not supported.`)
    this.name = 'UnsupportedEngineError'
    this.engine = engine
  }
}

function formatTranslateError(error: unknown): string {
  if (error instanceof UnsupportedEngineError) {
    return t('errors.unsupportedEngine', { engine: error.engine })
  }
  if (error instanceof ImpNotConnectedError) {
    return t('errors.impNotConnected')
  }
  if (error instanceof OpenAIConfigError) {
    return error.code === 'api-key-not-set'
      ? t('errors.openaiApiKeyNotSet')
      : t('errors.openaiBaseUrlNotSet')
  }
  if (error instanceof ApiError) {
    const status = error.status
    if (status === 401) return t('errors.impSessionExpired')
    if (status === 402) return t('errors.impBalanceLow')
    if (status === 413) return t('errors.impPayloadTooLarge')
    if (status === 429) return t('errors.impRateLimited')
    if (status >= 500) return t('errors.impServerError')
    return t('errors.impRequestFailed', { status })
  }
  return humanizeImpError(error)
}

// Shared across all YouTube tabs so a 401/402/429 in one tab never lets other
// tabs (or rapid video switches) keep hammering the backend.
const translationGate = createTranslationGate({ balanceMode: 'cooldown' })

function settingsGateKey(settings: Settings): string {
  return [
    settings.engine ?? '',
    settings['imp.apiKey'] ?? '',
    settings['openai.apiKey'] ?? '',
    settings['openai.baseUrl'] ?? '',
  ].join('\0')
}

function getTranslator(settings: Settings) {
  const list = [
    microsoft(),
    google(),
    openai({
      apiKey: settings['openai.apiKey'],
      baseUrl: settings['openai.baseUrl'],
      model: settings['openai.model'],
      prompt: settings['openai.prompt'],
    }),
    imp({ apiKey: settings['imp.apiKey'] }),
  ]
  const translator = list.find(
    (translator) => translator.name === settings.engine,
  )
  if (!translator) {
    throw new UnsupportedEngineError(String(settings.engine ?? ''))
  }
  return translator
}

async function translate(texts: string[]): Promise<TranslateResponse> {
  const settings = await getMergedSettings()
  setUiLanguage(settings.uiLanguage)

  if (settings.enabled === false) {
    return { ok: true, texts: [] }
  }

  const targetLang = settings.to!
  const engine = settings.engine!

  const results: string[] = []
  const uncachedIndices: number[] = []
  const uncachedTexts: string[] = []

  for (let i = 0; i < texts.length; i++) {
    const text = texts[i]
    if (!text) continue

    const cached = await getCached(engine, targetLang, text)
    if (cached !== undefined) {
      results[i] = cached
    } else {
      uncachedIndices.push(i)
      uncachedTexts.push(text)
    }
  }

  if (uncachedTexts.length === 0) {
    return { ok: true, texts: results }
  }

  const gateKey = settingsGateKey(settings)
  if (!translationGate.canAttempt(gateKey)) {
    const failure = translationGate.lastFailure()
    return {
      ok: false,
      kind: failure?.kind ?? 'transient',
      message: failure?.message ?? t('errors.translationPaused'),
      retryAfterMs: failure?.retryAfterMs,
    }
  }

  let translated: string[]
  try {
    const translator = getTranslator(settings)
    translated = await translator.translate(uncachedTexts, targetLang)
    translationGate.recordSuccess()
  } catch (error) {
    // Classify the raw error before localizing so retry/halt semantics never
    // depend on English regexes in downstream content scripts.
    const message = formatTranslateError(error)
    const recorded = translationGate.recordFailure(error, gateKey, message)
    return {
      ok: false,
      kind: recorded.kind,
      message: recorded.message,
      retryAfterMs: recorded.retryAfterMs,
    }
  }

  for (const [i, originalIndex] of uncachedIndices.entries()) {
    const translatedText = translated[i]
    const originalText = uncachedTexts[i]
    // A short translator result leaves its slot unset (readable as undefined by
    // the caller) instead of caching a missing translation.
    if (translatedText === undefined) continue
    results[originalIndex] = translatedText

    if (originalText) {
      await setCached(engine, targetLang, originalText, translatedText)
    }
  }

  evictOldEntries()

  return { ok: true, texts: results }
}

async function updateEnabledBadge(enabled?: boolean) {
  const isEnabled = enabled ?? (await getMergedSettings()).enabled !== false
  await browser.action.setBadgeText({
    text: isEnabled ? '' : 'OFF',
  })
  if (!isEnabled) {
    await browser.action.setBadgeBackgroundColor({ color: '#71717a' })
    // Safari doesn't implement action.setBadgeTextColor; guard with optional chaining.
    await browser.action.setBadgeTextColor?.({ color: '#FFFFFF' })
  }
}

export default defineBackground(() => {
  const refreshBadge = (enabled?: boolean) => {
    void updateEnabledBadge(enabled).catch((error) => {
      console.error('[BilingualTube] Failed to update badge:', error)
    })
  }

  browser.runtime.onStartup.addListener(() => refreshBadge())
  browser.runtime.onInstalled.addListener(() => refreshBadge())

  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'sync' || !('settings' in changes)) return

    translationGate.reset()
    const nextSettings = changes.settings.newValue as Settings | undefined
    setUiLanguage(nextSettings?.uiLanguage)
    refreshBadge(nextSettings?.enabled !== false)
  })

  messager.onMessage('translate', (ev) => translate(ev.data))
  messager.onMessage('getSettings', getMergedSettings)

  messager.onMessage('impConnect', async (ev) => {
    try {
      // The SDK exchanges the one-time code for { apiKey, baseUrl, model };
      // only the api key is persisted (base/model derive from IMP_ORIGIN).
      const { apiKey } = await exchangeCode({ code: ev.data, origin: IMP_ORIGIN })
      // Persist the key and auto-select the Imp engine. Spread the current
      // stored settings (never persist the runtime defaults) so existing
      // OpenAI/provider settings are untouched.
      const settings = await getSyncSettings()
      await setSyncSettings({
        ...settings,
        engine: 'imp',
        'imp.apiKey': apiKey,
      })
      return { ok: true }
    } catch (error) {
      // Humanize in `imp` mode so a 400 (invalid/already-used code) and a
      // network error both become something the banner can say.
      return { ok: false, error: humanizeError(error, 'imp') }
    }
  })

  // Zero-cost status check for the options page: the stored Imp key is valid
  // iff GET {baseUrl}/me accepts it. The session cookie is excluded via
  // credentials: 'omit' — the check must reflect the KEY only, and /me
  // accepts session-OR-key, so a logged-in user's cookie would otherwise
  // make a revoked key still return 200 while real requests 401.
  messager.onMessage('checkConnection', async (): Promise<ConnectionCheckResult> => {
    const settings = await getMergedSettings()
    const apiKey = settings['imp.apiKey']
    if (!apiKey) {
      return { ok: false, error: 'not connected' }
    }
    try {
      // The SDK GETs {baseUrl}/me with credentials:'omit' — the status check
      // must reflect the KEY only, not a logged-in session cookie (which
      // would make a revoked key still return 200).
      return await checkConnection({ baseUrl: IMP_API_BASE, apiKey })
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  })

})
