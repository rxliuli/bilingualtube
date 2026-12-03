import { useEffect, useMemo, useState } from 'react'
import { browser } from 'wxt/browser'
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
import { langs, type ToLang } from '@/lib/translate/lang'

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
  const [enabled, setEnabledState] = useState(true)
  const [targetLanguage, setTargetLanguageState] = useState<ToLang>('en')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const [reportContext, setReportContext] =
    useState<SubtitleReportContext | null>(null)
  const [reportOpen, setReportOpen] = useState(false)
  const [editedText, setEditedText] = useState('')
  const [note, setNote] = useState('')
  const [copied, setCopied] = useState(false)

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
          setTargetLanguageState(settings.to ?? 'en')
          setReportContext(ctx)
          if (ctx) {
            setEditedText(ctx.cues.join('\n'))
          }
          setLoading(false)
        }
      } catch {
        if (active) {
          setError('Could not load settings. Please reopen this popup.')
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
      setError('Could not save the change. Please try again.')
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
      setError('Could not save the language. Please try again.')
    } finally {
      setSaving(false)
    }
  }

  async function openSettings() {
    try {
      await browser.runtime.openOptionsPage()
      window.close()
    } catch {
      setError('Could not open settings. Please try again.')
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
    if (!reportResult?.ok) return
    try {
      await navigator.clipboard.writeText(
        serializeReportJsonl(reportResult.report),
      )
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setError('Could not copy to clipboard.')
    }
  }

  async function handleSubmitGitHub() {
    if (!reportResult?.ok) return
    try {
      const url = buildGitHubIssueUrl(reportResult.report)
      await browser.tabs.create({ url })
      window.close()
    } catch {
      setError('Could not open GitHub issue page.')
    }
  }

  if (reportOpen && reportContext) {
    return (
      <main className="w-96 space-y-3 p-4">
        <header className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="icon-sm"
              type="button"
              aria-label="Back"
              onClick={() => setReportOpen(false)}
            >
              <ArrowLeft className="size-4" aria-hidden="true" />
            </Button>
            <div>
              <h1 className="text-sm font-semibold tracking-tight">
                Report Subtitle Split Issue
              </h1>
              <p className="text-xs text-muted-foreground">
                {reportContext.videoId} @{' '}
                {formatTimestamp(reportContext.windowStartSec)} ·{' '}
                {reportContext.lang} · {reportContext.modelVersion}
              </p>
            </div>
          </div>
        </header>

        <div className="space-y-2 border-t pt-3">
          <Label
            htmlFor="report-edited-text"
            className="block text-xs leading-relaxed font-normal text-muted-foreground"
          >
            Fix punctuation (, . ?) or press Enter to split lines (keep words
            unchanged)
          </Label>
          <textarea
            id="report-edited-text"
            rows={5}
            value={editedText}
            onChange={(e) => setEditedText(e.currentTarget.value)}
            className="w-full rounded-md border bg-background px-2.5 py-2 text-xs leading-relaxed shadow-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />

          {reportResult && !reportResult.ok ? (
            <p className="text-xs text-destructive" role="alert">
              {reportResult.error}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              {reportResult && reportResult.changedCount > 0
                ? `${reportResult.changedCount} boundary/punctuation fix${reportResult.changedCount > 1 ? 'es' : ''} captured (ready for model fine-tuning).`
                : 'No changes yet — edit punctuation or line breaks above.'}
            </p>
          )}

          <Input
            type="text"
            placeholder="Optional note (e.g. speaker switch)"
            value={note}
            onChange={(e) => setNote(e.currentTarget.value)}
            className="h-8 text-xs"
          />

          <div className="flex items-center gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              className="flex-1"
              disabled={!reportResult?.ok || reportResult.changedCount === 0}
              onClick={() => {
                void handleSubmitGitHub()
              }}
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
              Submit on GitHub
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!reportResult?.ok}
              onClick={() => {
                void handleCopyJsonl()
              }}
            >
              {copied ? (
                <>
                  <Check className="size-3.5" aria-hidden="true" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="size-3.5" aria-hidden="true" />
                  Copy JSONL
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
    <main className="w-80 space-y-4 p-4">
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
          aria-label="Settings"
          title="Settings"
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
            Enable subtitles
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
          <Label htmlFor="target-language">Target Language</Label>
          <NativeSelect
            id="target-language"
            value={targetLanguage}
            disabled={loading || saving}
            onChange={(event) => {
              void handleLanguageChange(event.currentTarget.value as ToLang)
            }}
          >
            {Object.entries(langs)
              .filter(([code]) => code !== 'auto')
              .sort(([, nameA], [, nameB]) => nameA.localeCompare(nameB))
              .map(([code, name]) => (
                <NativeSelectOption key={code} value={code}>
                  {name}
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
              className="w-full justify-between text-xs"
              onClick={handleOpenReport}
            >
              <span className="inline-flex items-center gap-1.5">
                <Flag className="size-3.5" aria-hidden="true" />
                Report subtitle split issue
              </span>
              <span className="text-muted-foreground">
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
