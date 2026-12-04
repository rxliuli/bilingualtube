import { useEffect, useMemo, useState } from 'react'
import { useUiLanguage } from '@/hooks/use-ui-language'
import {
  applyDocumentLanguage,
  documentLanguage,
  setUiLanguage,
  t,
  UI_LANGUAGE_OPTIONS,
  type UiLanguageSetting,
} from '@/lib/i18n'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Button } from '@/components/ui/button'

import {
  type DisplayMode,
  getMergedSettings,
  getSyncSettings,
  setSyncSettings,
  type Settings,
} from '@/lib/settings'
import { toast } from 'sonner'
import { FaDiscord } from 'react-icons/fa'
import { ExternalLink } from 'lucide-react'
import {
  getDefaultTargetLanguage,
  getLocalizedLanguageOptions,
  type ToLang,
} from '@/lib/translate/lang'
import { OpenAIConfigError, testOpenAIConnection } from '@/lib/translate/openai'
import { messager } from '@/lib/message'
import { IMP_CONNECT_URL } from '@/lib/imp'
import { cn } from '@/lib/utils'

export function OptionsForm() {
  const uiLanguage = useUiLanguage()
  const [settings, setSettings] = useState<Settings | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const languageOptions = useMemo(
    () => getLocalizedLanguageOptions(documentLanguage()),
    [uiLanguage],
  )

  // Reload settings whenever storage changes so the options page picks up a
  // new Imp key the connect flow writes in the background (engine + imp.apiKey)
  // without a manual refresh — the Connected badge re-renders and re-checks.
  useEffect(() => {
    const listener = () =>
      getMergedSettings().then(setSettings).catch(setError)
    browser.storage.onChanged.addListener(listener)
    return () => browser.storage.onChanged.removeListener(listener)
  }, [])

  if (!settings && !error) {
    getMergedSettings().then(setSettings).catch(setError)
  }

  const updateSetting = (updates: Partial<Settings>) => {
    setSettings((prev) => (prev ? { ...prev, ...updates } : prev))
    getSyncSettings().then((syncSettings) => {
      setSyncSettings({ ...syncSettings, ...updates }).catch((error) => {
        toast.error(t('options.failedToSaveSettings'))
        console.error(error)
      })
    })
  }

  if (error) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="text-destructive">
          {t('options.errorLoadingSettings', { message: error.message })}
        </div>
      </div>
    )
  }

  if (!settings) {
    return (
      <div className="flex items-center justify-center min-h-screen">
        <div className="text-muted-foreground">
          {t('options.loadingSettings')}
        </div>
      </div>
    )
  }

  const currentEngine = settings.engine ?? 'google'

  return (
    <div className="mx-auto max-w-2xl space-y-6 p-4 sm:p-6">
      <header className="flex items-center justify-between">
        <div className="space-y-1">
          <h1 className="text-3xl font-bold tracking-tight">BilingualTube</h1>
          <a
            href="https://store.rxliuli.com/"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-primary transition-colors"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            {t('options.exploreExtensions')}
          </a>
        </div>
        <a
          href="https://discord.gg/gFhKUthc88"
          target="_blank"
          rel="noopener noreferrer"
        >
          <Button
            variant="secondary"
            className="px-2.5 sm:px-4"
            aria-label={t('options.joinGroup')}
          >
            <FaDiscord className="h-4 w-4 text-indigo-500" />
            <span className="hidden sm:inline">
              {t('options.joinGroup')}
            </span>
          </Button>
        </a>
      </header>

      <form
        className="grid gap-6 [&_[data-slot=native-select-wrapper]]:w-full"
        onSubmit={(e) => e.preventDefault()}
      >
        {/* Target Language - Always visible */}
        <div className="space-y-2">
          <Label htmlFor="to">{t('common.targetLanguage')}</Label>
          <NativeSelect
            id="to"
            value={settings.to || getDefaultTargetLanguage()}
            onChange={(e) => updateSetting({ to: e.target.value as ToLang })}
          >
            {languageOptions.map(({ code, label }) => (
              <NativeSelectOption key={code} value={code}>
                {label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        {/* Subtitle Display - Always visible */}
        <div className="space-y-2">
          <Label htmlFor="displayMode">
            {t('options.subtitleDisplay')}
          </Label>
          <NativeSelect
            id="displayMode"
            value={settings.displayMode ?? 'bilingual'}
            onChange={(e) =>
              updateSetting({ displayMode: e.target.value as DisplayMode })
            }
          >
            <NativeSelectOption value="bilingual">
              {t('options.displayModes.bilingual')}
            </NativeSelectOption>
            <NativeSelectOption value="translation-only">
              {t('options.displayModes.translationOnly')}
            </NativeSelectOption>
          </NativeSelect>
        </div>

        {/* Engine - Always visible */}
        <div className="space-y-2">
          <Label htmlFor="engine">{t('options.engine')}</Label>
          <NativeSelect
            id="engine"
            value={currentEngine}
            onChange={(e) =>
              updateSetting({
                engine: e.target.value as Settings['engine'],
              })
            }
          >
            <NativeSelectOption value="google">Google</NativeSelectOption>
            <NativeSelectOption value="microsoft">Microsoft</NativeSelectOption>
            <NativeSelectOption value="imp">Imp Credits</NativeSelectOption>
            <NativeSelectOption value="openai">OpenAI</NativeSelectOption>
          </NativeSelect>
        </div>

        {/* OpenAI-specific fields - Only visible when engine is 'openai' */}
        {currentEngine === 'openai' && (
          <>
            <div className="space-y-2">
              <Label htmlFor="openai-api-key">
                {t('options.openai.apiKey')}
              </Label>
              <Input
                id="openai-api-key"
                type="password"
                placeholder="sk-..."
                value={settings['openai.apiKey'] || ''}
                onChange={(e) =>
                  updateSetting({ 'openai.apiKey': e.target.value })
                }
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="openai-model">
                {t('options.openai.model')}
              </Label>
              <Input
                id="openai-model"
                type="text"
                placeholder="gpt-4o-mini"
                value={settings['openai.model'] || ''}
                onChange={(e) =>
                  updateSetting({ 'openai.model': e.target.value })
                }
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="openai-base-url">
                {t('options.openai.baseUrl')}
              </Label>
              <Input
                id="openai-base-url"
                type="url"
                placeholder="https://api.openai.com/v1"
                value={settings['openai.baseUrl'] || ''}
                onChange={(e) =>
                  updateSetting({ 'openai.baseUrl': e.target.value })
                }
              />
            </div>

            <TestConnectionButton settings={settings} />
          </>
        )}

        {currentEngine === 'imp' && (
          <ImpCreditsSection settings={settings} />
        )}

        {/* Interface Language - Separated from translation settings */}
        <div className="space-y-2 border-t pt-6">
          <Label htmlFor="uiLanguage">{t('options.uiLanguage')}</Label>
          <NativeSelect
            id="uiLanguage"
            value={settings.uiLanguage ?? 'auto'}
            onChange={(e) => {
              const next = e.target.value as UiLanguageSetting
              setUiLanguage(next)
              applyDocumentLanguage()
              updateSetting({ uiLanguage: next })
            }}
          >
            <NativeSelectOption value="auto">
              {t('options.uiLanguageAuto')}
            </NativeSelectOption>
            {UI_LANGUAGE_OPTIONS.map((option) => (
              <NativeSelectOption
                key={option.value}
                value={option.value}
                lang={option.lang}
              >
                {option.label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </form>
    </div>
  )
}

function TestConnectionButton({ settings }: { settings: Settings }) {
  const [testing, setTesting] = useState(false)

  async function handleTest() {
    setTesting(true)
    try {
      await testOpenAIConnection({
        apiKey: settings['openai.apiKey'],
        baseUrl: settings['openai.baseUrl'],
        model: settings['openai.model'],
      })
      toast.success(t('options.openai.connectionSuccess'))
    } catch (e) {
      let message: string
      if (e instanceof OpenAIConfigError) {
        message =
          e.code === 'api-key-not-set'
            ? t('options.openai.apiKeyRequired')
            : t('options.openai.baseUrlRequired')
      } else {
        message = e instanceof Error ? e.message : String(e)
      }
      toast.error(t('options.openai.connectionFailed', { message }))
    } finally {
      setTesting(false)
    }
  }

  return (
    <Button type="button" variant="outline" onClick={handleTest} disabled={testing}>
      {testing
        ? t('options.openai.testing')
        : t('options.openai.testConnection')}
    </Button>
  )
}

function ImpCreditsSection({ settings }: { settings: Settings }) {
  const apiKey = settings['imp.apiKey']
  const connected = !!apiKey
  const [connStatus, setConnStatus] = useState<
    'idle' | 'checking' | 'connected' | 'disconnected' | 'unknown'
  >('idle')

  // Auto-verify the stored Imp key when this section shows (and whenever the
  // key changes), so the Connected badge reflects whether the key is still
  // valid rather than just "we have a stored key". Never calls the model —
  // see background.ts's checkConnection handler.
  useEffect(() => {
    if (!apiKey) {
      setConnStatus('idle')
      return
    }
    let cancelled = false
    setConnStatus('checking')
    ;(async () => {
      let next: 'connected' | 'disconnected' | 'unknown'
      try {
        const result = await messager.sendMessage('checkConnection')
        next = result.ok ? 'connected' : 'disconnected'
      } catch {
        next = 'unknown'
      }
      if (!cancelled) setConnStatus(next)
    })()
    return () => {
      cancelled = true
    }
  }, [apiKey])

  function connect() {
    browser.tabs.create({ url: IMP_CONNECT_URL })
  }

  const statusInfo = {
    idle: { dot: 'bg-muted', label: t('options.imp.notConnected') },
    checking: {
      dot: 'bg-muted animate-pulse',
      label: t('options.imp.checking'),
    },
    connected: {
      dot: 'bg-green-500',
      label: t('options.imp.connected'),
    },
    disconnected: {
      dot: 'bg-red-500',
      label: t('options.imp.disconnected'),
    },
    unknown: { dot: 'bg-amber-500', label: t('options.imp.unknown') },
  }[connStatus]

  return (
    <div className="grid gap-4">
      {connected ? (
        <div className="flex flex-col gap-3 rounded-lg border p-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-2 text-sm">
            <span
              className={cn('size-2 shrink-0 rounded-full', statusInfo.dot)}
            />
            <span className="truncate">{statusInfo.label}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" onClick={connect}>
              {t('options.imp.reconnect')}
            </Button>
          </div>
        </div>
      ) : (
        <Button className="w-full" onClick={connect}>
          {t('options.imp.connect')}
        </Button>
      )}
    </div>
  )
}
