import { useEffect, useMemo, useState } from 'react'
import { browser } from 'wxt/browser'
import { useUiLanguage } from '@/hooks/use-ui-language'
import { documentLanguage, t } from '@/lib/i18n'
import {
  ArrowLeft,
  Check,
  Copy,
  ExternalLink,
  Flag,
  Settings as SettingsIcon,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select'
import { Switch } from '@/components/ui/switch'
import {
  getMergedSettings,
  setEnabled,
  setTargetLanguage,
} from '@/lib/settings'
import {
  buildGitHubIssueUrl,
  buildSubtitleErrorReport,
  formatTimestamp,
  serializeReportJsonl,
  type SubtitleReportContext,
} from '@/lib/subtitles/errorReport'
import {
  getDefaultTargetLanguage,
  getLocalizedLanguageOptions,
  type ToLang,
} from '@/lib/translate/lang'

async function fetchActiveTabReportContext(): Promise<SubtitleReportContext | null> {
  try {
    const tabs = await browser.tabs.query({ active: true, currentWindow: true })
    const tabId = tabs[0]?.id
    if (tabId === undefined) return null
    const resp = (await browser.tabs.sendMessage(tabId, {
      type: 'bilingualtube:getSubtitleReportContext',
    })) as SubtitleReportContext | null | undefined
    return resp && resp.tokens?.length ? resp : null
  } catch {
    return null
  }
}

export function App() {
  const uiLanguage = useUiLanguage()
  const [enabled, setEnabledState] = useState(true)
  const [targetLanguage, setTargetLanguageState] = useState<ToLang>(() =>
    getDefaultTargetLanguage(),
  )
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const [reportContext, setReportContext] =
    useState<SubtitleReportContext | null>(null)
  const [reportOpen, setReportOpen] = useState(false)
  const [editedText, setEditedText] = useState('')
  const [note, setNote] = useState('')
  const [copied, setCopied] = useState(false)
  const languageOptions = useMemo(
    () => getLocalizedLanguageOptions(documentLanguage()),
    [uiLanguage],
  )

  useEffect(() => {
    let active = true

    async function loadInitialState() {
      try {
        const [settings, ctx] = await Promise.all([
          getMergedSettings(),
          fetchActiveTabReportContext(),
        ])
        if (active) {
          setEnabledState(settings.enabled ?? true)
          setTargetLanguageState(settings.to ?? getDefaultTargetLanguage())
          setReportContext(ctx)
          if (ctx) {
            setEditedText(ctx.cues.join('\n'))
          }
          setLoading(false)
        }
      } catch {
        if (active) {
          setError(t('popup.errors.loadSettings'))
        }
      }
    }

    void loadInitialState()

    return () => {
      active = false
    }
  }, [])

  const reportResult = useMemo(() => {
    if (!reportContext || !reportOpen) return null
    return buildSubtitleErrorReport(reportContext, editedText, note)
  }, [reportContext, reportOpen, editedText, note])

  async function handleToggle(nextEnabled: boolean) {
    setSaving(true)
    setError('')
    try {
      await setEnabled(nextEnabled)
      setEnabledState(nextEnabled)
    } catch {
      setError(t('popup.errors.saveChange'))
    } finally {
      setSaving(false)
    }
  }

  async function handleLanguageChange(nextLanguage: ToLang) {
    setSaving(true)
    setError('')
    try {
      await setTargetLanguage(nextLanguage)
      setTargetLanguageState(nextLanguage)
    } catch {
      setError(t('popup.errors.saveLanguage'))
    } finally {
      setSaving(false)
    }
  }

  async function openSettings() {
    try {
      await browser.runtime.openOptionsPage()
      window.close()
    } catch {
      setError(t('popup.errors.openSettings'))
    }
  }

  function handleOpenReport() {
    if (!reportContext) return
    setEditedText(reportContext.cues.join('\n'))
    setNote('')
    setCopied(false)
    setReportOpen(true)
  }

  async function handleCopyJsonl() {
    if (!reportResult) return
    try {
      await navigator.clipboard.writeText(
        serializeReportJsonl(reportResult.report),
      )
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setError(t('popup.errors.copyClipboard'))
    }
  }

  async function handleSubmitGitHub() {
    if (!reportResult) return
    try {
      const url = buildGitHubIssueUrl(reportResult.report)
      await browser.tabs.create({ url })
      window.close()
    } catch {
      setError(t('popup.errors.openGitHub'))
    }
  }

  if (reportOpen && reportContext) {
    return (
      <main key="report-view" className="w-96 space-y-3 p-4">
        <header className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="icon-sm"
              type="button"
              aria-label={t('popup.report.back')}
              onClick={() => setReportOpen(false)}
            >
              <ArrowLeft className="size-4" aria-hidden="true" />
            </Button>
            <div>
              <h1 className="text-sm font-semibold tracking-tight">
                {t('popup.report.title')}
              </h1>
              <p className="text-xs text-muted-foreground">
                {reportContext.videoId} @{' '}
                {formatTimestamp(reportContext.windowStartSec)} ·{' '}
                {reportContext.lang} · {reportContext.modelVersion}
              </p>
            </div>
          </div>
        </header>

        <div className="space-y-2.5 border-t pt-3">
          <div className="space-y-1.5">
            <Label
              htmlFor="report-edited-text"
              className="block text-xs leading-relaxed font-normal text-muted-foreground"
            >
              {t('popup.report.capturedLabel')}
            </Label>
            <textarea
              id="report-edited-text"
              rows={5}
              value={editedText}
              onChange={(e) => setEditedText(e.currentTarget.value)}
              className="w-full rounded-md border bg-background px-2.5 py-2 text-xs leading-relaxed shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </div>

          <div className="space-y-1.5">
            <Label
              htmlFor="report-note"
              className="block text-xs font-normal text-muted-foreground"
            >
              {t('popup.report.noteLabel')}
            </Label>
            <Input
              id="report-note"
              type="text"
              placeholder={t('popup.report.notePlaceholder')}
              value={note}
              onChange={(e) => setNote(e.currentTarget.value)}
              className="h-8 text-xs"
            />
          </div>

          <div className="flex items-center gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              className="flex-1"
              disabled={!reportResult}
              onClick={() => {
                void handleSubmitGitHub()
              }}
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
              {t('popup.report.submitGitHub')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!reportResult}
              onClick={() => {
                void handleCopyJsonl()
              }}
            >
              {copied ? (
                <>
                  <Check className="size-3.5" aria-hidden="true" />
                  {t('popup.report.copied')}
                </>
              ) : (
                <>
                  <Copy className="size-3.5" aria-hidden="true" />
                  {t('popup.report.copyJsonl')}
                </>
              )}
            </Button>
          </div>
        </div>

        {error && (
          <p className="text-xs text-destructive" role="alert">
            {error}
          </p>
        )}
      </main>
    )
  }

  return (
    <main key="main-view" className="w-80 space-y-4 p-4">
      <header className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <img
            src={browser.runtime.getURL('/icon/48.png')}
            alt=""
            width={24}
            height={24}
            className="shrink-0"
          />
          <h1 className="text-base font-semibold tracking-tight">
            BilingualTube
          </h1>
        </div>

        <Button
          variant="ghost"
          size="icon-sm"
          type="button"
          aria-label={t('common.settings')}
          title={t('common.settings')}
          onClick={() => {
            void openSettings()
          }}
        >
          <SettingsIcon className="size-4" aria-hidden="true" />
        </Button>
      </header>

      <div className="space-y-4 border-t pt-4">
        <div className="flex items-center justify-between gap-4">
          <Label htmlFor="bilingual-enabled" className="cursor-pointer">
            {t('popup.enableSubtitles')}
          </Label>
          <Switch
            id="bilingual-enabled"
            checked={enabled}
            disabled={loading || saving}
            onCheckedChange={(checked) => {
              void handleToggle(checked)
            }}
          />
        </div>

        <div className="space-y-2 [&_[data-slot=native-select-wrapper]]:w-full">
          <Label htmlFor="target-language">
            {t('common.targetLanguage')}
          </Label>
          <NativeSelect
            id="target-language"
            value={targetLanguage}
            disabled={loading || saving}
            onChange={(event) => {
              void handleLanguageChange(event.currentTarget.value as ToLang)
            }}
          >
            {languageOptions.map(({ code, label }) => (
              <NativeSelectOption key={code} value={code}>
                {label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        {reportContext && (
          <div className="border-t pt-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="w-full justify-between gap-2 text-xs"
              onClick={handleOpenReport}
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <Flag className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{t('popup.reportIssueButton')}</span>
              </span>
              <span className="shrink-0 text-muted-foreground">
                {formatTimestamp(reportContext.windowStartSec)}
              </span>
            </Button>
          </div>
        )}
      </div>

      {error && (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      )}
    </main>
  )
}
