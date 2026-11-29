import type { TimedToken } from './PunctuationRestorationModel'
import type { GetTimedtextResp } from './youtube-types'
import { normalizeLanguageCode } from '@/lib/translate/lang'

/**
 * Convert YouTube subtitle format to standard timed token format
 */
export function convertYoutubeToStandardFormat(
  youtubeSubtitles: GetTimedtextResp,
): TimedToken[] {
  const events = youtubeSubtitles.events
    .map((event) => ({
      ...event,
      segs: event.segs?.filter((seg) => seg.utf8.trim() !== '') ?? [],
    }))
    .filter((event) => event.segs.length > 0)
  return events
    .flatMap((event, i) => {
      const segs = event.segs ?? []
      return segs.map((seg, k) => {
        const start = event.tStartMs + (seg.tOffsetMs ?? 0)
        const nextSeg = segs[k + 1]
        const nextEvent = events[i + 1]
        let end: number
        if (nextSeg) {
          end = event.tStartMs + (nextSeg.tOffsetMs ?? 0)
        } else if (nextEvent) {
          end = Math.min(
            event.tStartMs + (event.dDurationMs ?? 0),
            nextEvent.tStartMs,
          )
        } else {
          end = event.tStartMs + (event.dDurationMs ?? 0)
        }
        return {
          start: start / 1000,
          end: end / 1000,
          text: seg.utf8.replaceAll('\n', ' ').trim(),
        } satisfies TimedToken
      })
    })
    .filter((t) => t.text !== '')
}

const CJK_LANGS = new Set(['zh-Hans', 'zh-Hant', 'ja', 'ko'])
const CJK_PUNCT_RE = /[。？！，、.,?!]/
const CJK_PUNCT_RATIO_THRESHOLD = 0.05

/**
 * Longest acceptable run of consecutive word tokens without any punctuation.
 * Fully punctuated ASR tracks top out around 28 words between punctuation
 * marks; partially punctuated ones (e.g. interviews where only the anchor's
 * speech is punctuated) contain runs of 99+ words, so 50 separates them
 * cleanly.
 */
const MAX_UNPUNCTUATED_RUN = 50

/**
 * Minimum word count for an unpunctuated span inside a partially punctuated
 * track to be sent through `sherpa-en`. Slightly above the ~28-word ceiling of
 * fully punctuated tracks so casual 30–49 word unpunctuated stretches inside
 * an otherwise punctuated video are also restored without touching clean
 * sentences.
 */
export const MIN_UNPUNCTUATED_SPAN_WORDS = 30

/**
 * Match bracketed stage/sound-effect tokens like `[Music]`, `[music]`,
 * `[Applause]`, `[singing]`, `[music and singing]`, or `>> [music]`.
 */
const STAGE_TAG_TOKEN_RE = /^(?:>>\s*)?\[[^\]]+\]$/

export function isStageTagToken(text: string): boolean {
  return STAGE_TAG_TOKEN_RE.test(text.trim())
}

export interface TokenSpan {
  /** Inclusive start index into the `tokens` array. */
  start: number
  /** Exclusive end index into the `tokens` array. */
  end: number
}

/**
 * Identify contiguous `[start, end)` token spans that need English punctuation
 * restoration.
 *
 * - If the track has no non-number `[,?!]` at all (pure unpunctuated ASR),
 *   returns a single span covering the entire track `[0, tokens.length)`.
 * - If the track is partially punctuated (e.g. YouTube Gemini ASR or
 *   interviews with punctuated host + unpunctuated guest sections), returns
 *   only the unpunctuated runs with at least `minSpanWords` real words so
 *   already-punctuated sentences stay 100% verbatim.
 */
export function findUnpunctuatedSpans(
  tokens: TimedToken[],
  minSpanWords: number = MIN_UNPUNCTUATED_SPAN_WORDS,
): TokenSpan[] {
  if (tokens.length === 0) return []

  let hasAnyPunct = false
  const spans: TokenSpan[] = []
  let runStart = -1
  let runWords = 0

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token) continue
    if (isStageTagToken(token.text)) {
      continue
    }

    let tokenHasPunct = false
    let tokenWords = 0
    for (const rawWord of token.text.trim().split(/\s+/)) {
      if (!rawWord || rawWord === '>>') continue
      const text = rawWord.replace(/\d[.,]\d/g, '')
      if (/[,?!]/.test(text)) {
        hasAnyPunct = true
      }
      if (/[.,!?;]/.test(text)) {
        tokenHasPunct = true
      } else {
        tokenWords++
      }
    }

    if (tokenHasPunct) {
      if (runStart >= 0 && runWords >= minSpanWords) {
        spans.push({ start: runStart, end: i })
      }
      runStart = -1
      runWords = 0
    } else if (tokenWords > 0) {
      if (runStart < 0) {
        runStart = i
      }
      runWords += tokenWords
    }
  }

  if (runStart >= 0 && runWords >= minSpanWords) {
    spans.push({ start: runStart, end: tokens.length })
  }

  if (!hasAnyPunct) {
    return [{ start: 0, end: tokens.length }]
  }
  return spans
}

// High-frequency English function words used to distinguish English from other
// pure-ASCII Latin-script languages (e.g. Indonesian, Dutch, Malay) when
// YouTube mislabels an English ASR track under another language code.
const ENGLISH_STOPWORDS = new Set([
  'the',
  'to',
  'and',
  'of',
  'in',
  'is',
  'it',
  'you',
  'that',
  'for',
  'on',
  'with',
  'we',
  'are',
  'this',
  'be',
  'have',
  'from',
  'not',
  'but',
  'what',
  'all',
  'can',
  'your',
  'our',
  'my',
  'so',
  'just',
  'like',
  'know',
  'one',
  'now',
  'out',
  'up',
  'will',
  'they',
  'there',
  'here',
  'was',
  'were',
  'do',
  'dont',
  'its',
])

const ENGLISH_MIN_LETTERS = 20
const ENGLISH_MIN_WORDS = 10
const ENGLISH_ASCII_LETTER_RATIO = 0.95
const ENGLISH_STOPWORD_RATIO = 0.15

/**
 * Heuristic check for English subtitle text, used to recover when YouTube
 * mislabels an English ASR track as another language (e.g. `lang=th` on music
 * videos). Requires both >=95% ASCII letters (excluding non-English scripts and
 * heavily accented Latin scripts) and >=15% common English function words
 * (excluding pure-ASCII non-English languages like Indonesian or Dutch).
 */
export function looksLikeEnglish(tokens: TimedToken[]): boolean {
  let totalLetters = 0
  let asciiLetters = 0
  let totalWords = 0
  let stopwordHits = 0

  for (const t of tokens) {
    // Strip bracketed stage tags like [Music] / [Applause]
    const cleaned = t.text.replace(/\[[^\]]*\]/g, ' ')
    for (const ch of cleaned) {
      if (/\p{L}/u.test(ch)) {
        totalLetters++
        if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
          asciiLetters++
        }
      }
    }
    for (const raw of cleaned.split(/\s+/)) {
      const word = raw.toLowerCase().replace(/[^a-z]/g, '')
      if (!word) continue
      totalWords++
      if (ENGLISH_STOPWORDS.has(word)) {
        stopwordHits++
      }
    }
  }

  if (totalLetters < ENGLISH_MIN_LETTERS || totalWords < ENGLISH_MIN_WORDS) {
    return false
  }
  return (
    asciiLetters / totalLetters >= ENGLISH_ASCII_LETTER_RATIO &&
    stopwordHits / totalWords >= ENGLISH_STOPWORD_RATIO
  )
}

/**
 * Determine if subtitles are missing punctuation.
 *
 * For English (and other Latin scripts), a track is considered missing
 * punctuation when it has no non-number `[,?!]` at all, or when it is only
 * partially punctuated: some ASR tracks (typically interviews) punctuate the
 * anchor's speech but leave guest segments as runs of 50+ words with no
 * punctuation. For CJK languages, the check is ratio-based: at least
 * `CJK_PUNCT_RATIO_THRESHOLD` of cues must contain sentence-ending
 * punctuation. This avoids stray `[音楽]?` etc. flipping a whole video into
 * "has punctuation" mode.
 */
export function hasMissingPunctuation(
  tokens: TimedToken[],
  lang: string = 'en',
): boolean {
  if (tokens.length === 0) return true

  if (CJK_LANGS.has(lang)) {
    const withPunct = tokens.filter((t) => CJK_PUNCT_RE.test(t.text)).length
    return withPunct / tokens.length < CJK_PUNCT_RATIO_THRESHOLD
  }

  let hasAnyPunct = false
  let run = 0
  for (const t of tokens) {
    // Split multi-word (block-level) tokens into words so MAX_UNPUNCTUATED_RUN
    // counts words consistently across both word-level and block-level ASR.
    for (const rawWord of t.text.trim().split(/\s+/)) {
      if (!rawWord) continue
      // Strip number-group commas ("20,000") and decimal points ("3.5")
      // before checking
      const text = rawWord.replace(/\d[.,]\d/g, '')
      if (/[,?!]/.test(text)) {
        hasAnyPunct = true
      }
      if (/[.,!?;]/.test(text)) {
        run = 0
      } else if (++run >= MAX_UNPUNCTUATED_RUN) {
        return true
      }
    }
  }
  return !hasAnyPunct
}

/**
 * How a subtitle track should be processed before display.
 * - `sherpa-en` / `cjk-punct-ja`: run the matching punctuation-restoration model
 * - `sentences`: word-level segments, group into sentences (no model)
 * - `raw`: already line-level cues (manual captions), use as-is
 */
export type SubtitleTrackMode =
  | 'sherpa-en'
  | 'cjk-punct-ja'
  | 'sentences'
  | 'raw'

export interface ResolvedSubtitleTrack {
  /** Effective BCP-47 language of the bytes we received. */
  lang: string
  mode: SubtitleTrackMode
}

/**
 * Decide the language and processing mode of a timedtext response from its
 * request params.
 *
 * The key subtlety is `tlang`: when YouTube auto-translates a track it appends
 * `tlang` and returns text already in that language, while the URL still
 * carries the source `lang` (and often `kind=asr`). That text is clean,
 * human-readable translation — NOT raw ASR — so it must be labelled with
 * `tlang` and must never be fed to the source-language punctuation models.
 */
export function resolveSubtitleTrack(params: {
  rawLang: string
  tlang: string | null
  kind: string | null
  data: TimedToken[]
}): ResolvedSubtitleTrack {
  const { rawLang, tlang, kind, data } = params
  const lang = normalizeLanguageCode(tlang ?? rawLang)

  // Auto-translated track: clean text already in `tlang`. Group word-level
  // segments into sentences; never run the ASR punctuation models.
  if (tlang) {
    return { lang, mode: 'sentences' }
  }

  if (kind === 'asr') {
    // YouTube occasionally mislabels English ASR tracks under another language
    // code (e.g. `lang=th` on music videos), returning unpunctuated English
    // words. Detect that from the actual text so it still gets punctuated.
    const effectiveLang =
      lang !== 'en' && looksLikeEnglish(data) ? 'en' : lang
    if (effectiveLang === 'en') {
      return hasMissingPunctuation(data, 'en')
        ? { lang: 'en', mode: 'sherpa-en' }
        : { lang: 'en', mode: 'sentences' }
    }
    // YouTube ASR for Japanese is only ~50% punctuated; the model is a no-op on
    // already-punctuated cues, so always route Japanese ASR through it.
    if (effectiveLang === 'ja') {
      return { lang: 'ja', mode: 'cjk-punct-ja' }
    }
    // Better auto-generated subtitles: already punctuated, just group.
    return { lang: effectiveLang, mode: 'sentences' }
  }

  // Manual captions: events are already line-level cues.
  return { lang, mode: 'raw' }
}


interface SentenceSplitRule {
  maxLength: number
  // Force split when buffer exceeds this length even without a comma.
  // CJK needs this because the punct model may miss commas in long runs.
  hardMaxLength: number
  separator: string
  sentenceStartRegex: RegExp
  sentenceEndRegex: RegExp
  commaRegex: RegExp
  specialTags: string[]
  /**
   * Minimum estimated trailing silence (seconds) after a single-word token to
   * treat it as a clause/sentence boundary when a comma-less buffer exceeds
   * `maxLength`. Only set for space-delimited word-level tracks; CJK already
   * uses a tight `hardMaxLength` (60) over multi-character tokens.
   */
  pauseSplitThresholdSeconds?: number
  /**
   * Minimum character count required on both sides of a pause split so neither
   * half collapses into a tiny fragment (e.g. a leading "So" or trailing
   * "highlights?").
   */
  minPauseSplitLength?: number
}

function getDefaultSentenceSplitRule(): SentenceSplitRule {
  return {
    maxLength: 100,
    // Safety net for partially-punctuated ASR tracks (e.g. interviews where
    // guest speech has no punctuation at all): force a word-boundary split
    // rather than letting one cue grow to hundreds of characters. Must stay
    // above the longest legitimate comma-less sentence in real tracks
    // (~240 chars, see the Apple Design Resources fixture).
    hardMaxLength: 250,
    separator: ' ',
    sentenceStartRegex: /^(>>)/,
    sentenceEndRegex: /[.!?]$/,
    commaRegex: /[,;]$/,
    specialTags: ['[Music]', '[Applause]'],
    pauseSplitThresholdSeconds: 0.45,
    minPauseSplitLength: 25,
  }
}

function getCJKSentenceSplitRule(lang: string): SentenceSplitRule {
  const specialTagsMap: Record<string, string[]> = {
    'zh-Hans': ['[音乐]'],
    'zh-Hant': ['[音樂]'],
    ja: ['[音楽]'],
    ko: ['[음악]'],
  }
  return {
    maxLength: 40,
    hardMaxLength: 60,
    separator: '',
    sentenceStartRegex: /^(>>)/,
    sentenceEndRegex: /[。！？.!?]$/,
    commaRegex: /[、，,;]$/,
    specialTags: specialTagsMap[lang] || [],
  }
}

function getSentenceSplitRule(lang: string): SentenceSplitRule {
  if (
    lang === 'zh-Hans' ||
    lang === 'zh-Hant' ||
    lang === 'ja' ||
    lang === 'ko'
  ) {
    return getCJKSentenceSplitRule(lang)
  }
  return getDefaultSentenceSplitRule()
}

const TIME_GAP_THRESHOLD = 2

// Approximate speaking time per letter for single-word ASR tokens (~20 chars/s).
// Subtracting this from a word's onset-to-onset span isolates the trailing
// pause even though `convertYoutubeToStandardFormat` stretches each word's
// `end` to the next word's `start`.
const ESTIMATED_SECONDS_PER_LETTER = 0.05
const HARD_MAX_FALLBACK_PAUSE_SECONDS = 0.2

// Common abbreviations whose trailing period does not terminate a sentence.
const ABBREVIATION_END_RE = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e)\.$/i

/**
 * Estimate the trailing silence after a single-word ASR token by subtracting
 * its approximate spoken duration from its onset-to-onset span.
 *
 * Returns `0` for multi-word block captions, stage tags (`[music]`), digit
 * tokens (`70%`, `2026`), and ALL-CAPS acronyms (`AI`, `USA`), whose spoken
 * duration does not scale linearly with character count.
 */
function estimateTrailingPause(
  token: TimedToken,
  nextToken?: TimedToken,
): number {
  if (/\s|\d|^\[/.test(token.text)) {
    return 0
  }
  const letters = token.text.replace(/[^\p{L}]/gu, '')
  if (letters.length === 0) {
    return 0
  }
  if (
    letters.length >= 2 &&
    letters === letters.toUpperCase() &&
    letters !== letters.toLowerCase()
  ) {
    return 0
  }
  const span = Math.max(
    0,
    (nextToken ? Math.max(token.end, nextToken.start) : token.end) -
      token.start,
  )
  return span - letters.length * ESTIMATED_SECONDS_PER_LETTER
}

/**
 * Interpolate timestamps across sub-segments of a single token proportionally
 * by character length, preserving exact outer `start` and `end` bounds.
 */
function interpolateTokenParts(
  token: TimedToken,
  parts: string[],
): TimedToken[] {
  if (parts.length <= 1) {
    return [token]
  }
  const duration = token.end - token.start
  const totalChars = parts.reduce((sum, p) => sum + p.length, 0)
  const out: TimedToken[] = []
  let offset = 0
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (!part) continue
    const start =
      i === 0 || totalChars === 0
        ? token.start
        : token.start + (duration * offset) / totalChars
    offset += part.length
    const end =
      i === parts.length - 1 || totalChars === 0
        ? token.end
        : token.start + (duration * offset) / totalChars
    out.push({ start, end, text: part })
  }
  return out
}

/**
 * Split multi-sentence / multi-speaker block-level tokens (newer YouTube ASR
 * tracks emit whole lines per `seg` with embedded `.!?` and `>>`) at internal
 * sentence and speaker-change boundaries while leaving single-clause tokens
 * untouched.
 */
export function splitBlockTokensAtSentenceBoundaries(
  tokens: TimedToken[],
  lang: string,
): TimedToken[] {
  if (CJK_LANGS.has(lang)) {
    return tokens
  }
  const out: TimedToken[] = []
  for (const token of tokens) {
    if (!/\s/.test(token.text)) {
      out.push(token)
      continue
    }
    const rawParts = token.text
      .split(/(?<=[.!?])\s+|\s+(?=>>)/)
      .map((p) => p.trim())
      .filter((p) => p !== '')
    if (rawParts.length <= 1) {
      out.push(token)
      continue
    }
    // Re-attach segments falsely split after common abbreviations (e.g. "Dr. Bill")
    // unless the following segment explicitly starts a new speaker (`>>`).
    const parts: string[] = []
    for (const part of rawParts) {
      const prev = parts.at(-1)
      if (prev && ABBREVIATION_END_RE.test(prev) && !part.startsWith('>>')) {
        parts[parts.length - 1] = `${prev} ${part}`
      } else {
        parts.push(part)
      }
    }
    out.push(...interpolateTokenParts(token, parts))
  }
  return out
}

/**
 * Expand multi-word tokens into word-level tokens (keeping `>> word` and
 * `[tag]` intact) with proportional timestamp interpolation. Required before
 * feeding block-level ASR tracks to `sherpa-en`, which aligns predictions 1:1
 * with input tokens.
 */
export function splitBlockTokensToWords(tokens: TimedToken[]): TimedToken[] {
  const out: TimedToken[] = []
  for (const token of tokens) {
    if (!/\s/.test(token.text)) {
      out.push(token)
      continue
    }
    const parts = token.text.match(/(?:>>\s+)?(?:\[[^\]]+\]|\S+)/g)
    if (!parts || parts.length <= 1) {
      out.push(token)
      continue
    }
    out.push(...interpolateTokenParts(token, parts))
  }
  return out
}

export function sentencesInSubtitles(
  tokens: TimedToken[],
  lang: string,
): TimedToken[] {
  const normalizedTokens = splitBlockTokensAtSentenceBoundaries(tokens, lang)
  const rule = getSentenceSplitRule(lang)
  const sentences: TimedToken[] = []
  let current: TimedToken[] = []
  let lastCommaIndex = -1

  function emitCurrent() {
    if (current.length > 0) {
      sentences.push(mergeTokens(current, rule.separator))
      current = []
    }
    lastCommaIndex = -1
  }

  function splitAtIndex(splitIdx: number) {
    sentences.push(
      mergeTokens(current.slice(0, splitIdx + 1), rule.separator),
    )
    current = current.slice(splitIdx + 1)
    lastCommaIndex = -1
    for (let j = 0; j < current.length; j++) {
      const tok = current[j]
      if (tok && rule.commaRegex.test(tok.text)) {
        lastCommaIndex = j
      }
    }
  }

  function hasEnoughTrailingChars(
    splitIdx: number,
    nextTokenIdx: number,
    minChars: number,
  ): boolean {
    let remaining = 0
    for (let k = splitIdx + 1; k < current.length; k++) {
      const tok = current[k]
      if (!tok) continue
      remaining += tok.text.length + (remaining > 0 ? rule.separator.length : 0)
      if (remaining >= minChars) return true
    }
    let prevTok = current[current.length - 1]
    for (let k = nextTokenIdx; k < normalizedTokens.length; k++) {
      const tok = normalizedTokens[k]
      if (!tok) continue
      if (prevTok && tok.start - prevTok.end > TIME_GAP_THRESHOLD) break
      if (rule.specialTags.includes(tok.text)) break
      if (rule.sentenceStartRegex.test(tok.text)) break
      remaining += tok.text.length + (remaining > 0 ? rule.separator.length : 0)
      if (remaining >= minChars) return true
      if (rule.sentenceEndRegex.test(tok.text)) break
      prevTok = tok
    }
    return remaining >= minChars
  }

  function findBestPauseIndex(
    nextTokenIdx: number,
    threshold: number,
    minSideChars: number,
  ): number {
    let bestIdx = -1
    let bestPause = -Infinity
    let prefixLen = 0
    for (let j = 0; j < current.length; j++) {
      const tok = current[j]
      if (!tok) continue
      prefixLen += tok.text.length + (j > 0 ? rule.separator.length : 0)
      if (prefixLen < minSideChars) continue
      const nextTok =
        j + 1 < current.length
          ? current[j + 1]
          : normalizedTokens[nextTokenIdx]
      const pause = estimateTrailingPause(tok, nextTok)
      if (
        pause >= threshold - 1e-9 &&
        pause >= bestPause - 1e-9 &&
        hasEnoughTrailingChars(j, nextTokenIdx, minSideChars)
      ) {
        bestPause = pause
        bestIdx = j
      }
    }
    return bestIdx
  }

  for (let i = 0; i < normalizedTokens.length; i++) {
    const t = normalizedTokens[i]
    if (!t) continue

    // Force split when there's a large time gap between tokens
    const prev = current[current.length - 1]
    if (prev && t.start - prev.end > TIME_GAP_THRESHOLD) {
      emitCurrent()
    }

    // [Music] and [Applause] tags become their own sentences
    if (rule.specialTags.includes(t.text)) {
      emitCurrent()
      sentences.push(t)
      continue
    }
    if (rule.sentenceStartRegex.test(t.text)) {
      emitCurrent()
      if (rule.sentenceEndRegex.test(t.text)) {
        sentences.push(t)
        continue
      }
      current.push(t)
      continue
    }
    // Split on terminal punctuation
    if (rule.sentenceEndRegex.test(t.text)) {
      current.push(t)
      emitCurrent()
      continue
    }

    current.push(t)

    if (rule.commaRegex.test(t.text)) {
      lastCommaIndex = current.length - 1
    }

    const currentLen = getCurrentLength(current)
    if (currentLen > rule.maxLength && lastCommaIndex >= 0) {
      splitAtIndex(lastCommaIndex)
    } else if (
      currentLen > rule.maxLength &&
      rule.pauseSplitThresholdSeconds !== undefined
    ) {
      const minSideChars = rule.minPauseSplitLength ?? 0
      const pauseIdx = findBestPauseIndex(
        i + 1,
        rule.pauseSplitThresholdSeconds,
        minSideChars,
      )
      if (pauseIdx >= 0) {
        splitAtIndex(pauseIdx)
      } else if (currentLen > rule.hardMaxLength) {
        const softPauseIdx = findBestPauseIndex(
          i + 1,
          HARD_MAX_FALLBACK_PAUSE_SECONDS,
          minSideChars,
        )
        if (softPauseIdx >= 0) {
          splitAtIndex(softPauseIdx)
        } else {
          emitCurrent()
        }
      }
    } else if (currentLen > rule.hardMaxLength) {
      emitCurrent()
    }
  }
  if (current.length > 0) {
    emitCurrent()
  }
  return sentences
}

function mergeTokens(tokens: TimedToken[], sep: string = ' '): TimedToken {
  const first = tokens[0]
  const last = tokens[tokens.length - 1]
  if (!first || !last) {
    throw new Error('Cannot merge empty tokens')
  }
  return {
    start: first.start,
    end: last.end,
    text: tokens.map((t) => t.text).join(sep),
  }
}
function getCurrentLength(current: TimedToken[]): number {
  return current.reduce((sum, t) => sum + t.text.length + 1, 0)
}
