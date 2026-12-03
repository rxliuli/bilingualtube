import type { SubtitleEntry } from '../store'
import {
  EN_PUNCT_MODEL_VERSION,
  isCensorToken,
  type PunctLabelId,
  type TimedToken,
} from './PunctuationRestorationModel'
import { isStageTagToken } from './subtitle-utils'

export const REPORT_SCHEMA_VERSION = 1
export const GITHUB_ISSUES_NEW_URL =
  'https://github.com/rxliuli/bilingualtube/issues/new'

export interface ReportToken {
  t: number
  text: string
}

export interface SubtitleReportContext {
  videoId: string
  lang: string
  mode: string
  modelVersion: string
  currentTime: number
  windowStartSec: number
  cues: string[]
  tokens: ReportToken[]
  predictedLabels: PunctLabelId[]
}

export interface SubtitleErrorReport {
  schemaVersion: typeof REPORT_SCHEMA_VERSION
  modelVersion: string
  videoId: string
  lang: string
  windowStartSec: number
  tokens: ReportToken[]
  predictedLabels: PunctLabelId[]
  correctedLabels: PunctLabelId[]
  beforeCues: string[]
  afterText: string
  note?: string
}

const SPEAKER_PREFIX_RE = /^(>>\s*)/
const TOKEN_SCAN_RE = /\[\s*_+\s*\]|\S+/gu

function inferLabelFromText(text: string): PunctLabelId {
  const trimmed = text.trim()
  const m = /([.,!?;:]+)$/.exec(trimmed)
  if (!m) return 0
  const trail = m[1]!
  if (trail.includes('?')) return 3
  if (trail.includes('.') || trail.includes('!')) return 2
  if (trail.includes(',') || trail.includes(';') || trail.includes(':')) return 1
  return 0
}

function normalizeTokenKey(raw: string): string {
  let s = raw.trim()
  const prefix = SPEAKER_PREFIX_RE.exec(s)
  if (prefix) {
    s = s.slice(prefix[0].length).trim()
  }
  s = s.replace(/[.,!?;:]+$/, '').trim()
  if (isCensorToken(s)) {
    return '[censor]'
  }
  return s.toLowerCase().replace(/^["'“”‘’()—–-]+|["'“”‘’()—–-]+$/g, '')
}

function cleanRawTokenText(raw: string): string {
  let s = raw.trim()
  const prefix = SPEAKER_PREFIX_RE.exec(s)
  if (prefix) {
    s = s.slice(prefix[0].length).trim()
  }
  return s.replace(/[.,!?;:]+$/, '').trim()
}

/**
 * Extract a compact, self-contained context window (active cue +/- 2 surrounding
 * cues) from `store.subtitle` so a user report carries exact word timestamps and
 * model predictions for direct incremental fine-tuning.
 */
export function extractSubtitleReportContext(
  subtitle: SubtitleEntry | null,
  currentTime: number,
  contextCuesRadius = 2,
): SubtitleReportContext | null {
  if (!subtitle || subtitle.cues.length === 0) {
    return null
  }

  const cues = subtitle.cues
  // Find active cue or nearest cue before/at currentTime
  let activeIdx = cues.findIndex(
    (c) => currentTime >= c.start && currentTime <= c.end,
  )
  if (activeIdx < 0) {
    let bestIdx = 0
    let bestDist = Infinity
    for (let i = 0; i < cues.length; i++) {
      const dist = Math.min(
        Math.abs(currentTime - cues[i]!.start),
        Math.abs(currentTime - cues[i]!.end),
      )
      if (dist < bestDist) {
        bestDist = dist
        bestIdx = i
      }
    }
    activeIdx = bestIdx
  }

  const startCueIdx = Math.max(0, activeIdx - contextCuesRadius)
  const endCueIdx = Math.min(cues.length - 1, activeIdx + contextCuesRadius)
  const selectedCues = cues.slice(startCueIdx, endCueIdx + 1)
  const winStart = selectedCues[0]!.start
  const winEnd = selectedCues[selectedCues.length - 1]!.end
  // Use the next cue's start as a strict exclusive upper bound so flush cues
  // (`cue[i].end === cue[i + 1].start`) never pull in the next cue's first word.
  const nextCueStart = cues[endCueIdx + 1]?.start

  const sourceTokens: TimedToken[] = subtitle.tokens ?? subtitle.cues
  const windowTokens = sourceTokens.filter(
    (t) =>
      t.start >= winStart - 1e-3 &&
      (nextCueStart !== undefined
        ? t.start < nextCueStart - 1e-3
        : t.start <= winEnd + 0.05) &&
      !isStageTagToken(t.text),
  )

  const reportTokens: ReportToken[] = []
  const predictedLabels: PunctLabelId[] = []

  for (const tok of windowTokens) {
    const raw = tok.rawText ?? tok.text
    if (isCensorToken(raw)) {
      reportTokens.push({
        t: Math.round(tok.start * 1000) / 1000,
        text: cleanRawTokenText(raw),
      })
      predictedLabels.push(tok.predictedLabel ?? inferLabelFromText(tok.text))
      continue
    }
    // Expand any multi-word cue tokens (e.g. non-restored or manual tracks)
    const parts = tok.text.match(TOKEN_SCAN_RE) ?? []
    if (parts.length <= 1) {
      const cleaned = cleanRawTokenText(raw)
      if (!cleaned) continue
      reportTokens.push({
        t: Math.round(tok.start * 1000) / 1000,
        text: cleaned,
      })
      predictedLabels.push(tok.predictedLabel ?? inferLabelFromText(tok.text))
    } else {
      const dur = Math.max(0, tok.end - tok.start)
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!
        if (isStageTagToken(part)) continue
        const cleaned = cleanRawTokenText(part)
        if (!cleaned) continue
        const t = tok.start + (dur * i) / parts.length
        reportTokens.push({
          t: Math.round(t * 1000) / 1000,
          text: cleaned,
        })
        predictedLabels.push(inferLabelFromText(part))
      }
    }
  }

  if (reportTokens.length === 0) {
    return null
  }

  const cueLines = selectedCues
    .filter((c) => !isStageTagToken(c.text))
    .map((c) => c.text.trim())
    .filter((t) => t.length > 0)

  return {
    videoId: subtitle.videoId,
    lang: subtitle.lang,
    mode: subtitle.mode ?? 'unknown',
    modelVersion: subtitle.modelVersion ?? EN_PUNCT_MODEL_VERSION,
    currentTime: Math.round(currentTime * 1000) / 1000,
    windowStartSec: Math.round(winStart * 1000) / 1000,
    cues: cueLines,
    tokens: reportTokens,
    predictedLabels,
  }
}

export type AlignEditedResult =
  | {
      ok: true
      report: SubtitleErrorReport
      changedCount: number
    }
  | {
      ok: false
      error: string
    }

/**
 * Align the user's edited cue text (punctuation & line breaks modified,
 * underlying words kept intact) back onto `context.tokens` to produce a
 * training-ready `SubtitleErrorReport`.
 *
 * Line breaks without explicit punctuation are treated as a terminal period
 * break (`2`) unless the word ends with `,` (`1`) or `?` (`3`), so users can
 * fix missing splits either by typing punctuation or simply pressing Enter.
 */
export function buildSubtitleErrorReport(
  context: SubtitleReportContext,
  editedText: string,
  note?: string,
): AlignEditedResult {
  const lines = editedText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)

  const editedWords: Array<{ key: string; label: PunctLabelId }> = []
  for (const line of lines) {
    const matches = line.match(TOKEN_SCAN_RE) ?? []
    const lineWords: Array<{ key: string; label: PunctLabelId }> = []
    for (const raw of matches) {
      if (raw === '>>' || isStageTagToken(raw)) continue
      const key = normalizeTokenKey(raw)
      if (!key) continue
      lineWords.push({ key, label: inferLabelFromText(raw) })
    }
    if (lineWords.length > 0) {
      const last = lineWords[lineWords.length - 1]!
      // Pressing Enter to break a cue implies at least a terminal break if no
      // explicit punctuation was typed on the cue's final word.
      if (last.label === 0 && lines.length > 1) {
        last.label = 2
      }
      editedWords.push(...lineWords)
    }
  }

  const expectedKeys = context.tokens.map((t) => normalizeTokenKey(t.text))
  if (editedWords.length !== expectedKeys.length) {
    return {
      ok: false,
      error: `Keep the original words unchanged (expected ${expectedKeys.length} words, got ${editedWords.length}). Only edit punctuation or line breaks.`,
    }
  }

  for (let i = 0; i < expectedKeys.length; i++) {
    if (editedWords[i]!.key !== expectedKeys[i]!) {
      return {
        ok: false,
        error: `Word #${i + 1} changed ("${context.tokens[i]!.text}"). Only edit punctuation or line breaks.`,
      }
    }
  }

  const correctedLabels = editedWords.map((w) => w.label)
  let changedCount = 0
  for (let i = 0; i < correctedLabels.length; i++) {
    if (correctedLabels[i] !== context.predictedLabels[i]) {
      changedCount++
    }
  }

  const trimmedNote = note?.trim()
  return {
    ok: true,
    changedCount,
    report: {
      schemaVersion: REPORT_SCHEMA_VERSION,
      modelVersion: context.modelVersion,
      videoId: context.videoId,
      lang: context.lang,
      windowStartSec: context.windowStartSec,
      tokens: context.tokens,
      predictedLabels: context.predictedLabels,
      correctedLabels,
      beforeCues: context.cues,
      afterText: lines.join('\n'),
      ...(trimmedNote ? { note: trimmedNote } : {}),
    },
  }
}

export function formatTimestamp(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const rem = s % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(rem).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

export function serializeReportJsonl(report: SubtitleErrorReport): string {
  return JSON.stringify(report)
}

export function buildGitHubIssueUrl(report: SubtitleErrorReport): string {
  const ts = formatTimestamp(report.windowStartSec)
  const title = `[Subtitle Split] ${report.videoId} @ ${ts} (${report.lang})`
  const body = [
    `Video: https://www.youtube.com/watch?v=${report.videoId}&t=${Math.floor(report.windowStartSec)}s`,
    `Model: \`${report.modelVersion}\` | Language: \`${report.lang}\``,
    report.note ? `\nNote: ${report.note}` : '',
    '\n### Before',
    '```text',
    report.beforeCues.join('\n'),
    '```',
    '\n### Corrected',
    '```text',
    report.afterText,
    '```',
    '\n### Training Sample (`feedback_gold.jsonl`)',
    '```json',
    serializeReportJsonl(report),
    '```',
  ]
    .filter((line) => line !== '')
    .join('\n')

  const params = new URLSearchParams({
    title,
    labels: 'subtitle-feedback',
    body,
  })
  return `${GITHUB_ISSUES_NEW_URL}?${params.toString()}`
}
