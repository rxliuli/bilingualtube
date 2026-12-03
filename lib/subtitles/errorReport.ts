import type { SubtitleEntry } from '../store'
import {
  EN_PUNCT_MODEL_VERSION,
  JA_PUNCT_MODEL_VERSION,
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
  /**
   * Present when the user edited punctuation or line breaks while keeping words
   * aligned 1:1 with `tokens` (directly consumable for incremental fine-tuning).
   * Omitted for description-only reports or free-form edits.
   */
  correctedLabels?: PunctLabelId[]
  beforeCues: string[]
  afterText?: string
  note?: string
}

const SPEAKER_PREFIX_RE = /^((?:>>|＞＞)\s*)/
// Match bracketed stage tags or censor placeholders together with any trailing
// punctuation (`[clears throat],`, `[ __ ]?`) as a single unit, or any
// non-whitespace word token.
const TOKEN_SCAN_RE = /\[[^\]]+\][.,!?;:。、，！？；：]*|\S+/gu
const TRAILING_PUNCT_RE = /[.,!?;:。、，！？；：]+$/u

function isStageTagRaw(raw: string): boolean {
  const withoutTrail = raw.trim().replace(TRAILING_PUNCT_RE, '')
  return isStageTagToken(withoutTrail)
}

function inferLabelFromText(text: string): PunctLabelId {
  const trimmed = text.trim()
  const m = /([.,!?;:。、，！？；：]+)$/u.exec(trimmed)
  if (!m) return 0
  const trail = m[1]!
  if (trail.includes('?') || trail.includes('？')) return 3
  if (
    trail.includes('.') ||
    trail.includes('!') ||
    trail.includes('。') ||
    trail.includes('！')
  ) {
    return 2
  }
  if (
    trail.includes(',') ||
    trail.includes(';') ||
    trail.includes(':') ||
    trail.includes('、') ||
    trail.includes('，') ||
    trail.includes('；') ||
    trail.includes('：')
  ) {
    return 1
  }
  return 0
}

function normalizeTokenKey(raw: string): string {
  let s = raw.trim()
  const prefix = SPEAKER_PREFIX_RE.exec(s)
  if (prefix) {
    s = s.slice(prefix[0].length).trim()
  }
  s = s.replace(TRAILING_PUNCT_RE, '').trim()
  if (isCensorToken(s)) {
    return '[censor]'
  }
  return s
    .toLowerCase()
    .replaceAll('’', "'")
    .replace(/^["'“”‘’()—–\-♪♫]+|["'“”‘’()—–\-♪♫]+$/gu, '')
}

function cleanRawTokenText(raw: string): string {
  let s = raw.trim()
  const prefix = SPEAKER_PREFIX_RE.exec(s)
  if (prefix) {
    s = s.slice(prefix[0].length).trim()
  }
  return s.replace(TRAILING_PUNCT_RE, '').trim()
}

interface ScannedWord {
  key: string
  cleaned: string
  label: PunctLabelId
}

function scanLineWords(line: string): ScannedWord[] {
  const matches = line.match(TOKEN_SCAN_RE) ?? []
  const words: ScannedWord[] = []
  for (const raw of matches) {
    if (raw === '>>' || raw === '＞＞' || isStageTagRaw(raw)) continue
    const key = normalizeTokenKey(raw)
    if (!key) continue
    const cleaned = cleanRawTokenText(raw)
    if (!cleaned) continue
    words.push({
      key,
      cleaned,
      label: inferLabelFromText(raw),
    })
  }
  return words
}

function scanLinesWithBreaks(lines: string[]): {
  words: ScannedWord[]
  lineEnds: boolean[]
} {
  const words: ScannedWord[] = []
  const lineEnds: boolean[] = []
  for (const line of lines) {
    const lineWords = scanLineWords(line)
    for (let i = 0; i < lineWords.length; i++) {
      words.push(lineWords[i]!)
      lineEnds.push(i === lineWords.length - 1)
    }
  }
  // The final word of the whole window is never an internal line-split boundary.
  if (lineEnds.length > 0) {
    lineEnds[lineEnds.length - 1] = false
  }
  return { words, lineEnds }
}

interface SourceWord {
  key: string
  text: string
  t: number
  predictedLabel?: PunctLabelId
}

function expandSourceTokens(tokens: TimedToken[]): SourceWord[] {
  const out: SourceWord[] = []
  for (const tok of tokens) {
    if (isStageTagRaw(tok.text)) continue
    const raw = tok.rawText ?? tok.text
    if (isCensorToken(raw)) {
      const cleaned = cleanRawTokenText(raw)
      if (!cleaned) continue
      out.push({
        key: '[censor]',
        text: cleaned,
        t: Math.round(tok.start * 1000) / 1000,
        predictedLabel: tok.predictedLabel ?? inferLabelFromText(tok.text),
      })
      continue
    }
    const parts = scanLineWords(tok.text)
    if (parts.length === 0) continue
    if (parts.length === 1) {
      const cleaned = cleanRawTokenText(raw) || parts[0]!.cleaned
      const key = normalizeTokenKey(cleaned) || parts[0]!.key
      out.push({
        key,
        text: cleaned,
        t: Math.round(tok.start * 1000) / 1000,
        predictedLabel: tok.predictedLabel ?? parts[0]!.label,
      })
    } else {
      const dur = Math.max(0, tok.end - tok.start)
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!
        const t = tok.start + (dur * i) / parts.length
        out.push({
          key: part.key,
          text: part.cleaned,
          t: Math.round(t * 1000) / 1000,
          predictedLabel: part.label,
        })
      }
    }
  }
  return out
}

/**
 * Extract a compact, self-contained context window (active cue +/- 2 surrounding
 * cues) from `store.subtitle` so a user report carries exact word timestamps and
 * model predictions for direct incremental fine-tuning.
 *
 * `context.tokens` is built 1:1 from the exact editable words in `context.cues`
 * and monotonically aligned onto `subtitle.tokens` for word-level timestamps and
 * model predictions. This guarantees the unmodified textarea always passes
 * alignment with zero spurious word-count mismatches, even when cues contain
 * inline stage tags like `[clears throat]`, standalone dashes, or split blocks.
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

  const cueLines: string[] = []
  const cueSlots: Array<{
    key: string
    cleaned: string
    labelFromCue: PunctLabelId
    fallbackStart: number
  }> = []

  let firstVisibleStart: number | null = null
  let lastVisibleEnd = 0
  for (const cue of selectedCues) {
    if (isStageTagRaw(cue.text)) continue
    const trimmed = cue.text.trim()
    if (!trimmed) continue
    const words = scanLineWords(trimmed)
    if (words.length === 0) continue
    cueLines.push(trimmed)
    if (firstVisibleStart === null) {
      firstVisibleStart = cue.start
    }
    lastVisibleEnd = Math.max(lastVisibleEnd, cue.end)
    const dur = Math.max(0, cue.end - cue.start)
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!
      cueSlots.push({
        key: w.key,
        cleaned: w.cleaned,
        labelFromCue: w.label,
        fallbackStart: cue.start + (dur * i) / words.length,
      })
    }
  }

  if (cueSlots.length === 0 || firstVisibleStart === null) {
    return null
  }

  const winStart = firstVisibleStart
  const winEnd = lastVisibleEnd
  const nextCueStart = cues[endCueIdx + 1]?.start

  // Gather candidate source tokens overlapping the cue window (including any
  // multi-word block tokens that began slightly before `winStart` and span into
  // the window) so we can recover exact word timestamps and predictedLabels.
  const sourceTokens = subtitle.tokens ?? []
  const candidateTokens = sourceTokens.filter(
    (t) =>
      t.end >= winStart - 0.1 &&
      (nextCueStart !== undefined
        ? t.start < nextCueStart - 1e-3
        : t.start <= winEnd + 0.1) &&
      !isStageTagRaw(t.text),
  )
  const sourcePool = expandSourceTokens(candidateTokens)

  // Find the best starting index in `sourcePool` matching the opening words of
  // `cueSlots` (handles block tokens that started before `winStart`).
  let srcCursor = 0
  if (sourcePool.length > 0) {
    let bestStart = 0
    let bestScore = -1
    let bestTimeDiff = Infinity
    for (let i = 0; i < sourcePool.length; i++) {
      if (sourcePool[i]!.key !== cueSlots[0]!.key) continue
      let score = 0
      const checkLen = Math.min(4, cueSlots.length, sourcePool.length - i)
      for (let k = 0; k < checkLen; k++) {
        if (sourcePool[i + k]!.key === cueSlots[k]!.key) score++
      }
      const timeDiff = Math.abs(sourcePool[i]!.t - cueSlots[0]!.fallbackStart)
      if (
        score > bestScore ||
        (score === bestScore && timeDiff < bestTimeDiff)
      ) {
        bestScore = score
        bestTimeDiff = timeDiff
        bestStart = i
      }
    }
    if (bestScore > 0) {
      srcCursor = bestStart
    }
  }

  const reportTokens: ReportToken[] = []
  const predictedLabels: PunctLabelId[] = []

  for (const slot of cueSlots) {
    let matchedIdx = -1
    const maxLookahead = Math.min(sourcePool.length, srcCursor + 6)
    for (let k = srcCursor; k < maxLookahead; k++) {
      if (sourcePool[k]!.key === slot.key) {
        matchedIdx = k
        break
      }
    }
    if (matchedIdx >= 0) {
      const src = sourcePool[matchedIdx]!
      reportTokens.push({ t: src.t, text: src.text })
      predictedLabels.push(src.predictedLabel ?? slot.labelFromCue)
      srcCursor = matchedIdx + 1
    } else {
      reportTokens.push({
        t: Math.round(slot.fallbackStart * 1000) / 1000,
        text: slot.cleaned,
      })
      predictedLabels.push(slot.labelFromCue)
    }
  }

  const mode = subtitle.mode ?? 'unknown'
  const modelVersion =
    subtitle.modelVersion ??
    (mode === 'en-punct'
      ? EN_PUNCT_MODEL_VERSION
      : mode === 'ja-punct'
        ? JA_PUNCT_MODEL_VERSION
        : mode)

  return {
    videoId: subtitle.videoId,
    lang: subtitle.lang,
    mode,
    modelVersion,
    currentTime: Math.round(currentTime * 1000) / 1000,
    windowStartSec: Math.round(winStart * 1000) / 1000,
    cues: cueLines,
    tokens: reportTokens,
    predictedLabels,
  }
}

export interface BuildReportResult {
  report: SubtitleErrorReport
  /** True when `editedText` aligned 1:1 with `context.tokens`. */
  aligned: boolean
  /** Number of punctuation/line-break changes captured when aligned. */
  changedCount: number
  /** True when the user modified the subtitle snippet text. */
  textEdited: boolean
}

/**
 * Build a `SubtitleErrorReport` from optional user edits and/or a free-text
 * description. Always succeeds so users are never blocked from submitting a
 * report — when edits only change punctuation or line breaks and stay aligned
 * 1:1 with `context.tokens`, `correctedLabels` is attached automatically for
 * direct incremental fine-tuning; otherwise the report falls back cleanly to
 * the raw token context plus any edited text / description.
 */
export function buildSubtitleErrorReport(
  context: SubtitleReportContext,
  editedText: string,
  note?: string,
): BuildReportResult {
  const lines = editedText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)

  const beforeText = context.cues.join('\n')
  const afterText = lines.join('\n')
  const textEdited = afterText !== beforeText
  const trimmedNote = note?.trim()

  const baseReport: SubtitleErrorReport = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    modelVersion: context.modelVersion,
    videoId: context.videoId,
    lang: context.lang,
    windowStartSec: context.windowStartSec,
    tokens: context.tokens,
    predictedLabels: context.predictedLabels,
    beforeCues: context.cues,
    ...(textEdited && afterText ? { afterText } : {}),
    ...(trimmedNote ? { note: trimmedNote } : {}),
  }

  if (!textEdited) {
    return {
      report: baseReport,
      aligned: true,
      changedCount: 0,
      textEdited: false,
    }
  }

  const { words: editedWords, lineEnds: editedLineEnds } =
    scanLinesWithBreaks(lines)
  const expectedKeys = context.tokens.map((t) => normalizeTokenKey(t.text))

  const isAligned =
    editedWords.length === expectedKeys.length &&
    editedWords.every((w, i) => w.key === expectedKeys[i])

  if (!isAligned) {
    return {
      report: baseReport,
      aligned: false,
      changedCount: 0,
      textEdited: true,
    }
  }

  const initial = scanLinesWithBreaks(context.cues)
  const hasAlignedInitial = initial.words.length === expectedKeys.length

  const correctedLabels: PunctLabelId[] = []
  let changedCount = 0
  for (let i = 0; i < editedWords.length; i++) {
    let label = editedWords[i]!.label
    const wasLineEnd = hasAlignedInitial ? initial.lineEnds[i]! : false
    const isLineEnd = editedLineEnds[i]!
    // Pressing Enter to create a new split implies a terminal period break when
    // no explicit punctuation was typed on that word.
    if (isLineEnd && !wasLineEnd && label === 0) {
      label = 2
    }
    correctedLabels.push(label)

    const baseLabel = hasAlignedInitial
      ? initial.words[i]!.label
      : context.predictedLabels[i]!
    if (label !== baseLabel || isLineEnd !== wasLineEnd) {
      changedCount++
    }
  }

  return {
    report: {
      ...baseReport,
      ...(changedCount > 0 ? { correctedLabels } : {}),
    },
    aligned: true,
    changedCount,
    textEdited: true,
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
  const sections: string[] = [
    `Video: https://www.youtube.com/watch?v=${report.videoId}&t=${Math.floor(report.windowStartSec)}s`,
    `Model: \`${report.modelVersion}\` | Language: \`${report.lang}\``,
  ]

  if (report.note) {
    sections.push(`\n### Description\n${report.note}`)
  }

  if (report.afterText) {
    sections.push(
      '\n### Before',
      '```text',
      report.beforeCues.join('\n'),
      '```',
      report.correctedLabels ? '\n### Corrected' : '\n### Suggested',
      '```text',
      report.afterText,
      '```',
    )
  } else {
    sections.push(
      '\n### Subtitles',
      '```text',
      report.beforeCues.join('\n'),
      '```',
    )
  }

  sections.push(
    report.correctedLabels
      ? '\n### Training Sample (`feedback_gold.jsonl`)'
      : '\n### Context Data (`feedback_gold.jsonl`)',
    '```json',
    serializeReportJsonl(report),
    '```',
  )

  const params = new URLSearchParams({
    title,
    labels: 'subtitle-feedback',
    body: sections.join('\n'),
  })
  return `${GITHUB_ISSUES_NEW_URL}?${params.toString()}`
}
