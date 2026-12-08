import { isCensorToken, type TimedToken } from './PunctuationRestorationModel'
import type { GetTimedtextResp, TimedtextEvent } from './youtube-types'
import { normalizeLanguageCode } from '@/lib/translate/lang'

const DEFAULT_MISSING_DURATION_MS = 3000
const SIMULTANEOUS_MANUAL_EVENT_WINDOW_MS = 150

interface TimedSegGroup {
  offsetMs: number
  text: string
}

interface NormalizedEvent {
  tStartMs: number
  dDurationMs?: number
  groups: TimedSegGroup[]
}

function normalizeCaptionText(raw: string): string {
  return raw.replace(/[ \t]*\n[ \t]*/g, ' ').trim()
}

/**
 * Group consecutive `segs` inside a single YouTube `json3` event by monotonic
 * effective `tOffsetMs` BEFORE stripping whitespace.
 *
 * - Rich-formatted manual captions (italics, bold, `pPenId` colors) emit
 *   multiple simultaneous `segs` with no `tOffsetMs` (and sometimes
 *   whitespace-only separator segs). Joining raw `utf8` verbatim keeps the
 *   complete sentence intact with proper spacing instead of shattering earlier
 *   runs into 0ms skipped fragments.
 * - Word-timed ASR events occasionally omit `tOffsetMs` on a mid-event seg
 *   (inheriting the previous seg's offset rather than jumping back to 0ms).
 *   Tracking a monotonic offset prevents backward time jumps and negative
 *   token durations.
 */
function groupEventSegments(
  rawSegs: NonNullable<TimedtextEvent['segs']>,
  mergeAllSegs: boolean,
): TimedSegGroup[] {
  if (mergeAllSegs) {
    const text = normalizeCaptionText(rawSegs.map((s) => s.utf8).join(''))
    return text ? [{ offsetMs: 0, text }] : []
  }

  const rawGroups: Array<{ offsetMs: number; rawText: string }> = []
  let currentOffsetMs = 0
  for (const seg of rawSegs) {
    const offsetMs =
      typeof seg.tOffsetMs === 'number' && Number.isFinite(seg.tOffsetMs)
        ? Math.max(currentOffsetMs, seg.tOffsetMs)
        : currentOffsetMs
    currentOffsetMs = offsetMs

    const last = rawGroups[rawGroups.length - 1]
    if (last && last.offsetMs === offsetMs) {
      last.rawText += seg.utf8
    } else {
      rawGroups.push({ offsetMs, rawText: seg.utf8 })
    }
  }

  return rawGroups
    .map((group) => ({
      offsetMs: group.offsetMs,
      text: normalizeCaptionText(group.rawText),
    }))
    .filter((group) => group.text !== '')
}

function normalizeTimedtextEvents(
  youtubeSubtitles: GetTimedtextResp,
  mergeAllSegs: boolean,
): NormalizedEvent[] {
  const normalized: NormalizedEvent[] = []
  let needsSort = false
  let prevStartMs = -Infinity

  for (const event of youtubeSubtitles.events ?? []) {
    if (!event?.segs || event.segs.length === 0) continue
    if (typeof event.tStartMs !== 'number' || !Number.isFinite(event.tStartMs)) {
      continue
    }
    const groups = groupEventSegments(event.segs, mergeAllSegs)
    if (groups.length === 0) continue
    if (event.tStartMs < prevStartMs) {
      needsSort = true
    }
    prevStartMs = event.tStartMs
    normalized.push({
      tStartMs: event.tStartMs,
      dDurationMs: event.dDurationMs,
      groups,
    })
  }

  if (needsSort) {
    normalized.sort((a, b) => a.tStartMs - b.tStartMs)
  }
  return normalized
}

/**
 * Convert YouTube subtitle format to standard timed token format
 */
export function convertYoutubeToStandardFormat(
  youtubeSubtitles: GetTimedtextResp,
): TimedToken[] {
  const events = normalizeTimedtextEvents(youtubeSubtitles, false)
  return events
    .flatMap((event, i) => {
      const groups = event.groups
      const prevGroups = i > 0 ? (events[i - 1]?.groups ?? []) : []
      let seg0HangoverLen: 0 | 1 | 2 = 0
      if (i > 0 && groups.length > 0) {
        const seg0Text = groups[0]!.text
        if (!isStageTagToken(seg0Text)) {
          const off0 = groups[0]!.offsetMs
          if (groups.length >= 2) {
            const off1 = groups[1]!.offsetMs
            const dt1 = off1 - off0
            if (dt1 >= 990 && dt1 <= 1085) {
              seg0HangoverLen = 1
            } else if (groups.length >= 3 && dt1 <= 600) {
              const off2 = groups[2]!.offsetMs
              const dt2 = off2 - off1
              if (dt2 >= 990 && dt2 <= 1085) {
                seg0HangoverLen = 2
              }
            }
          } else if (
            groups.length === 1 &&
            prevGroups.length >= 2 &&
            (!/\s/.test(seg0Text) || isCensorToken(seg0Text))
          ) {
            seg0HangoverLen = 1
          }
        }
      }
      const rawEventEnd =
        typeof event.dDurationMs === 'number' && event.dDurationMs > 0
          ? event.tStartMs + event.dDurationMs
          : null
      const nextEvent = events[i + 1]

      return groups.map((group, k) => {
        const start = event.tStartMs + group.offsetMs
        const nextGroup = groups[k + 1]
        let end: number
        if (nextGroup) {
          end = Math.max(start, event.tStartMs + nextGroup.offsetMs)
        } else if (rawEventEnd !== null && nextEvent) {
          end = Math.max(start, Math.min(rawEventEnd, nextEvent.tStartMs))
        } else if (rawEventEnd !== null) {
          end = Math.max(start, rawEventEnd)
        } else {
          end =
            nextEvent && nextEvent.tStartMs > start
              ? nextEvent.tStartMs
              : start + DEFAULT_MISSING_DURATION_MS
        }
        return {
          start: start / 1000,
          end: end / 1000,
          text: group.text,
          ...(k === 0 && seg0HangoverLen > 0
            ? { hangoverLen: seg0HangoverLen }
            : {}),
        } satisfies TimedToken
      })
    })
    .filter((t) => t.text !== '')
}

/**
 * Convert a manual (non-ASR) YouTube `json3` caption track into clean,
 * positive-duration display cues:
 * - Joins all styled/karaoke `segs` inside each event into one line
 * - Merges simultaneous events starting within `150ms` of each other (e.g.
 *   dual speakers or on-screen sign + dialogue) so neither is crushed to 0ms
 * - Safely handles missing `dDurationMs` and out-of-order events
 */
export function convertYoutubeManualSubtitles(
  youtubeSubtitles: GetTimedtextResp,
): TimedToken[] {
  const events = normalizeTimedtextEvents(youtubeSubtitles, true)
  const merged: Array<{
    tStartMs: number
    rawEndMs: number | null
    lines: string[]
  }> = []

  for (const event of events) {
    const text = event.groups[0]?.text
    if (!text) continue
    const rawEndMs =
      typeof event.dDurationMs === 'number' && event.dDurationMs > 0
        ? event.tStartMs + event.dDurationMs
        : null
    const prev = merged[merged.length - 1]
    if (
      prev &&
      event.tStartMs - prev.tStartMs <= SIMULTANEOUS_MANUAL_EVENT_WINDOW_MS
    ) {
      if (!prev.lines.includes(text)) {
        prev.lines.push(text)
      }
      if (rawEndMs !== null) {
        prev.rawEndMs =
          prev.rawEndMs !== null ? Math.max(prev.rawEndMs, rawEndMs) : rawEndMs
      }
    } else {
      merged.push({
        tStartMs: event.tStartMs,
        rawEndMs,
        lines: [text],
      })
    }
  }

  return merged.map((entry, i) => {
    const next = merged[i + 1]
    const startMs = entry.tStartMs
    let endMs: number
    if (entry.rawEndMs !== null && next) {
      endMs = Math.max(
        startMs + 1,
        Math.min(entry.rawEndMs, next.tStartMs),
      )
    } else if (entry.rawEndMs !== null) {
      endMs = Math.max(startMs + 1, entry.rawEndMs)
    } else {
      endMs =
        next && next.tStartMs > startMs
          ? next.tStartMs
          : startMs + DEFAULT_MISSING_DURATION_MS
    }
    return {
      start: startMs / 1000,
      end: endMs / 1000,
      // Single-line separator keeps line-numbered LLM/Bing translators aligned 1:1.
      text: entry.lines.join(' / '),
    }
  })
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
 *
 * Excludes YouTube's censored profanity placeholders (`[ __ ]`, often using
 * NBSP `\u00a0`), which are real spoken words rather than stage directions.
 */
const STAGE_TAG_TOKEN_RE = /^(?:(?:>>|＞＞)\s*)?\[[^\]]+\]$/

export function isStageTagToken(text: string): boolean {
  if (isCensorToken(text)) return false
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
    if (isCensorToken(token.text)) {
      if (/[.,!?;]/.test(token.text)) {
        tokenHasPunct = true
      } else {
        tokenWords = 1
      }
    } else {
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
    const withPunct = tokens.filter((t) =>
      CJK_PUNCT_RE.test(t.text.replace(/(?<=\d)[.,](?=\d)/g, '')),
    ).length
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
 * - `en-punct`: run English decoupled-fusion punctuation + 1D DP model on bare runs
 * - `ja-punct`: run Japanese decoupled-fusion punctuation + 1D DP model on bare ASR
 * - `sentences`: split block-level segs and group into sentences using built-in
 *   punctuation, speech pauses, and length bounds (no WASM model)
 * - `raw`: already line-level cues (manual captions), use as-is
 */
export type SubtitleTrackMode = 'en-punct' | 'ja-punct' | 'sentences' | 'raw'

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
        ? { lang: 'en', mode: 'en-punct' }
        : { lang: 'en', mode: 'sentences' }
    }
    if (effectiveLang === 'ja') {
      return hasMissingPunctuation(data, 'ja')
        ? { lang: 'ja', mode: 'ja-punct' }
        : { lang: 'ja', mode: 'sentences' }
    }
    // Other non-English ASR (Chinese, Korean, European, etc.): segment directly
    // via built-in punctuation, block-level splitting, speech pauses, and
    // length rules without a client-side WASM model.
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
   * Match any bracketed stage tag via `isStageTagToken` (excluding `[ __ ]`
   * profanity) instead of only the exact `specialTags` allowlist. Enabled for
   * CJK where YouTube emits a wide set of stage labels (`[叫び声]`, `[泣き声]`,
   * `[歌声]`, `[鼻息]`, etc.).
   */
  matchAnyStageTag?: boolean
  /**
   * Minimum character count required on both sides of a comma split so leading
   * spoken fillers (`え、`, `ま、`) are not stranded as orphan cues.
   */
  minCommaSplitLength?: number
  /**
   * Minimum estimated trailing silence (seconds) after a token to treat it as
   * a clause/sentence boundary when a comma-less buffer exceeds `maxLength`.
   */
  pauseSplitThresholdSeconds?: number
  /**
   * Minimum character count required on both sides of a pause split so neither
   * half collapses into a tiny fragment (e.g. a leading "So" or trailing
   * "highlights?").
   */
  minPauseSplitLength?: number
  /**
   * Estimated trailing silence (seconds) large enough to force a cue break
   * even before `maxLength` is reached. Recovers real multi-second pauses that
   * YouTube's `dDurationMs` stretches over the previous token's `end`.
   */
  hardPauseThresholdSeconds?: number
  /**
   * Minimum accumulated characters before `hardPauseThresholdSeconds` triggers.
   */
  minHardPauseLength?: number
  /**
   * Deeper silence threshold (seconds) that can also break shorter non-filler
   * cues (down to `minDeepPauseLength` chars) so 2–3 char reactions aren't
   * glued across 2–4s silences onto unrelated speech.
   */
  deepPauseThresholdSeconds?: number
  /**
   * Minimum accumulated characters before `deepPauseThresholdSeconds` triggers.
   */
  minDeepPauseLength?: number
  /**
   * Approximate spoken duration per character used when estimating trailing
   * silence from onset-to-onset span.
   */
  estimatedSecondsPerChar?: number
  /**
   * Use script-aware CJK spoken duration estimation (~0.18s/kanji,
   * ~0.11s/kana-or-other, generous digit/acronym durations, and standalone
   * comma silence recovery).
   */
  cjkScriptAwarePause?: boolean
  /**
   * Apply Japanese syntax-aware pause guards (defer splits across bound final
   * particles/auxiliaries like `よ`/`ね`/`か`/`てる`/`たら`, penalize cuts
   * after dangling case particles/demonstratives like `の`/`を`/`が`/`この`).
   */
  jaSyntaxAware?: boolean
  /**
   * Skip pause estimation on tokens longer than this many characters (e.g.
   * block-level CJK segs whose span covers multiple words rather than a single
   * morpheme + silence).
   */
  maxPauseTokenChars?: number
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
    'zh-Hans': ['[音乐]', '[掌声]', '[笑声]'],
    'zh-Hant': ['[音樂]', '[掌聲]', '[笑聲]'],
    ja: ['[音楽]', '[拍手]', '[笑い]', '[咳払い]'],
    ko: ['[음악]', '[박수]', '[웃음]'],
  }
  return {
    maxLength: 38,
    hardMaxLength: 55,
    separator: '',
    sentenceStartRegex: /^(>>|＞＞)/,
    sentenceEndRegex: /[。！？.!?][」』）】]*$/,
    commaRegex: /[、，,;]$/,
    specialTags: specialTagsMap[lang] || [],
    matchAnyStageTag: true,
    minCommaSplitLength: 8,
    pauseSplitThresholdSeconds: 0.35,
    minPauseSplitLength: 10,
    hardPauseThresholdSeconds: 1.1,
    minHardPauseLength: 4,
    deepPauseThresholdSeconds: 1.5,
    minDeepPauseLength: 2,
    estimatedSecondsPerChar: 0.12,
    cjkScriptAwarePause: true,
    jaSyntaxAware: lang === 'ja',
    maxPauseTokenChars: 10,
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
const CJK_KANJI_SECONDS_PER_CHAR = 0.18
const CJK_KANA_SECONDS_PER_CHAR = 0.11
const CJK_DIGIT_SECONDS_PER_CHAR = 0.3
const CJK_ACRONYM_SECONDS_PER_CHAR = 0.3
const CJK_STANDALONE_COMMA_BUFFER_SECONDS = 0.15
const CJK_KANJI_CHAR_RE = /[\p{Script=Han}々〆ヵヶ]/u
const HARD_MAX_FALLBACK_PAUSE_SECONDS = 0.2
const PURE_PUNCT_TOKEN_RE = /^[。、？！.,?!;」』）】]+$/
const PURE_COMMA_TOKEN_RE = /^[、，,;]+$/
const PURE_CLOSING_QUOTE_RE = /^[」』）】]+$/
const LEADING_CLOSING_QUOTE_RE = /^([」』）】]+)(.+)$/
const UNBREAKABLE_CJK_END_RE = /[っッ「（(『【]$/
const MAX_FILLER_COMMA_CHARS = 3
const CJK_BLOCK_COMMA_SPLIT_THRESHOLD = 38
const JA_DANGLING_PAUSE_PENALTY_SECONDS = 0.65
const JA_DANGLING_HARD_PAUSE_OVERRIDE_SECONDS = 2.0
const JA_MAX_BOUND_DEFER_STEPS = 3

// Japanese morphemes that grammatically attach to the preceding token and
// should not be stranded at the start of a new cue by a pause split.
const JA_STRICT_BOUND_START_TOKENS = new Set([
  'か',
  'よ',
  'ね',
  'な',
  'わ',
  'さ',
  'ぞ',
  'ぜ',
  'かな',
  'っけ',
  'て',
  'た',
  'たら',
  'たり',
  'たい',
  'たく',
  'ない',
  'なく',
  'なかっ',
  'ます',
  'まし',
  'ません',
  'ました',
  'です',
  'でし',
  'でした',
  'だっ',
  'ん',
  'んで',
  'んだ',
  'んです',
  'てる',
  'てた',
  'てます',
  'ちゃう',
  'ちゃっ',
  'れる',
  'られる',
  'せる',
  'させる',
  'を',
  'が',
  'に',
  'へ',
  'は',
  'も',
  'の',
  'と',
  'って',
  'しか',
  'だけ',
  'ほど',
  'くらい',
  'ぐらい',
])

// Japanese case/topic particles, demonstratives, and prefixes that demand a
// following head word and should resist terminating a cue on brief pauses.
const JA_DANGLING_END_TOKENS = new Set([
  'の',
  'を',
  'が',
  'に',
  'へ',
  'は',
  'も',
  'と',
  'って',
  'じゃ',
  'という',
  'っていう',
  'この',
  'その',
  'あの',
  'どの',
  'こんな',
  'そんな',
  'あんな',
  'どんな',
  'ご',
  'お',
  'ちょ',
])

const JA_TINY_FILLERS = new Set([
  'え',
  'えっ',
  'あ',
  'あっ',
  'ま',
  'まあ',
  'いや',
  'あの',
  'その',
  'えっと',
])

function isJaBoundStartToken(text: string): boolean {
  if (/^[」』）】]/.test(text)) return true
  const core = text.replace(/[。、？！.,?!;」』）】]+$/, '')
  return core !== '' && JA_STRICT_BOUND_START_TOKENS.has(core)
}

function isJaDanglingEndToken(text: string): boolean {
  return UNBREAKABLE_CJK_END_RE.test(text) || JA_DANGLING_END_TOKENS.has(text)
}

function isJaTinyFillerBuffer(tokens: TimedToken[]): boolean {
  const joined = tokens.map((t) => t.text).join('')
  const stripped = joined.replace(/[、，,;\s]+$/g, '')
  if (stripped === '') return true
  if (JA_TINY_FILLERS.has(stripped)) return true
  return /[、，,;]$/.test(joined) && [...stripped].length <= MAX_FILLER_COMMA_CHARS
}

// Common abbreviations whose trailing period does not terminate a sentence.
const ABBREVIATION_END_RE = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e)\.$/i

/**
 * Estimate the trailing silence after a single-word / morpheme ASR token by
 * subtracting its approximate spoken duration from its onset-to-onset span.
 *
 * In default (Latin) mode, returns `0` for multi-word block captions, stage
 * tags (`[music]`), digit tokens (`70%`, `2026`), ALL-CAPS acronyms (`AI`,
 * `USA`), and tokens ending in an unbreakable CJK tail (`こだわっ`, `「`).
 *
 * In CJK script-aware mode (`cjkScriptAware = true`), uses ~0.18s/kanji and
 * ~0.11s/kana-or-other, generous spoken durations for digits/ALL-CAPS acronyms
 * (so normal readings don't false-split while 1.5s–4s real silences still
 * recover), and recovers real silences carried by standalone `、` tokens.
 */
function estimateTrailingPause(
  token: TimedToken,
  nextToken?: TimedToken,
  secondsPerChar: number = ESTIMATED_SECONDS_PER_LETTER,
  maxTokenChars?: number,
  cjkScriptAware: boolean = false,
): number {
  if (/\s|^\[/.test(token.text) || UNBREAKABLE_CJK_END_RE.test(token.text)) {
    return 0
  }
  const span = Math.max(
    0,
    (nextToken ? Math.max(token.end, nextToken.start) : token.end) -
      token.start,
  )

  if (cjkScriptAware) {
    if (PURE_COMMA_TOKEN_RE.test(token.text)) {
      return span - CJK_STANDALONE_COMMA_BUFFER_SECONDS
    }
    const chars = [...token.text]
    if (maxTokenChars !== undefined && chars.length > maxTokenChars) {
      return 0
    }
    const lettersOnly = token.text.replace(/[^\p{L}]/gu, '')
    const isAllCapsAcronym =
      lettersOnly.length >= 2 &&
      lettersOnly === lettersOnly.toUpperCase() &&
      lettersOnly !== lettersOnly.toLowerCase()
    let spokenDuration = 0
    let countedChars = 0
    for (const ch of chars) {
      if (CJK_KANJI_CHAR_RE.test(ch)) {
        spokenDuration += CJK_KANJI_SECONDS_PER_CHAR
        countedChars++
      } else if (/[0-9０-９]/.test(ch)) {
        spokenDuration += CJK_DIGIT_SECONDS_PER_CHAR
        countedChars++
      } else if (/\p{L}/u.test(ch)) {
        spokenDuration += isAllCapsAcronym
          ? CJK_ACRONYM_SECONDS_PER_CHAR
          : CJK_KANA_SECONDS_PER_CHAR
        countedChars++
      } else if (/[%％$円]/.test(ch)) {
        spokenDuration += 0.25
        countedChars++
      }
    }
    if (countedChars === 0) {
      return 0
    }
    return span - spokenDuration
  }

  if (/\d/.test(token.text)) {
    return 0
  }
  const letters = token.text.replace(/[^\p{L}]/gu, '')
  const letterCount = [...letters].length
  if (letterCount === 0) {
    return 0
  }
  if (maxTokenChars !== undefined && letterCount > maxTokenChars) {
    return 0
  }
  if (
    letters.length >= 2 &&
    letters === letters.toUpperCase() &&
    letters !== letters.toLowerCase()
  ) {
    return 0
  }
  return span - letterCount * secondsPerChar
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
  const clampedEnd = Math.max(token.start, token.end)
  const duration = clampedEnd - token.start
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
        ? clampedEnd
        : token.start + (duration * offset) / totalChars
    out.push({ start, end, text: part })
  }
  return out
}

/**
 * Split multi-sentence / multi-speaker block-level tokens (newer YouTube ASR
 * tracks emit whole lines or 100+ char paragraphs in a single `seg` with
 * embedded sentence punctuation and `>>`) at internal boundaries while leaving
 * single-clause tokens untouched.
 *
 * For CJK tracks, also expands over-length comma-only block segs (>38 chars)
 * at internal `、`/`，` so downstream `sentencesInSubtitles` can break them at
 * natural clause boundaries instead of rendering a 100+ char wall of text.
 */
export function splitBlockTokensAtSentenceBoundaries(
  tokens: TimedToken[],
  lang: string,
): TimedToken[] {
  if (CJK_LANGS.has(lang)) {
    const out: TimedToken[] = []
    for (const token of tokens) {
      if (token.text.length <= 1 || isStageTagToken(token.text)) {
        out.push(token)
        continue
      }
      const sentenceParts = token.text
        .split(/(?<=[。！？!?][」』）】]*)(?![。！？!?」』）】])|(?<!^)(?=>>|＞＞)/)
        .map((p) => p.trim())
        .filter((p) => p !== '')
      const parts: string[] = []
      for (const part of sentenceParts) {
        if (
          [...part].length > CJK_BLOCK_COMMA_SPLIT_THRESHOLD &&
          /[、，]/.test(part)
        ) {
          const commaParts = part
            .split(/(?<=[、，])(?![、，])/)
            .map((p) => p.trim())
            .filter((p) => p !== '')
          parts.push(...commaParts)
        } else {
          parts.push(part)
        }
      }
      if (parts.length <= 1) {
        out.push(token)
        continue
      }
      out.push(...interpolateTokenParts(token, parts))
    }
    return out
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
  let pendingHardPauseSteps = 0

  function isSpecialTag(text: string): boolean {
    return rule.matchAnyStageTag
      ? isStageTagToken(text)
      : rule.specialTags.includes(text)
  }

  function emitCurrent() {
    if (current.length > 0) {
      sentences.push(mergeTokens(current, rule.separator))
      current = []
    }
    lastCommaIndex = -1
    pendingHardPauseSteps = 0
  }

  function splitAtIndex(splitIdx: number) {
    sentences.push(
      mergeTokens(current.slice(0, splitIdx + 1), rule.separator),
    )
    current = current.slice(splitIdx + 1)
    lastCommaIndex = -1
    pendingHardPauseSteps = 0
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
      if (isSpecialTag(tok.text)) break
      if (rule.sentenceStartRegex.test(tok.text)) break
      remaining += tok.text.length + (remaining > 0 ? rule.separator.length : 0)
      if (remaining >= minChars) return true
      if (rule.sentenceEndRegex.test(tok.text)) break
      prevTok = tok
    }
    return remaining >= minChars
  }

  function findBestCommaIndex(nextTokenIdx: number): number {
    if (lastCommaIndex < 0) return -1
    const minSideChars = rule.minCommaSplitLength ?? 0
    if (minSideChars <= 0) return lastCommaIndex

    let bestIdx = -1
    let prefixLen = 0
    let charsSinceBest = 0
    for (let j = 0; j < current.length; j++) {
      const tok = current[j]
      if (!tok) continue
      prefixLen += tok.text.length + (j > 0 ? rule.separator.length : 0)
      if (bestIdx >= 0) {
        charsSinceBest += tok.text.replace(/[。、？！.,?!;\s]/g, '').length
      }
      if (!rule.commaRegex.test(tok.text)) continue
      if (prefixLen < minSideChars) continue
      if (!hasEnoughTrailingChars(j, nextTokenIdx, minSideChars)) continue
      // Don't leave a short spoken filler (`え、` / `ま、` / `いや、`) dangling
      // at the end of the previous cue when a valid clause comma sits right
      // before it — let the filler open the next cue naturally instead.
      if (bestIdx >= 0 && charsSinceBest <= MAX_FILLER_COMMA_CHARS) {
        continue
      }
      bestIdx = j
      charsSinceBest = 0
    }
    return bestIdx
  }

  function findBestPauseIndex(
    nextTokenIdx: number,
    threshold: number,
    minSideChars: number,
    allowPenalizedFallback: boolean = false,
  ): number {
    const secondsPerChar =
      rule.estimatedSecondsPerChar ?? ESTIMATED_SECONDS_PER_LETTER
    let bestIdx = -1
    let bestScore = -Infinity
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
      if (rule.jaSyntaxAware && nextTok && isJaBoundStartToken(nextTok.text)) {
        continue
      }
      const pause = estimateTrailingPause(
        tok,
        nextTok,
        secondsPerChar,
        rule.maxPauseTokenChars,
        Boolean(rule.cjkScriptAwarePause),
      )
      if (pause < threshold - 1e-9) continue
      const danglingPenalty =
        rule.jaSyntaxAware && isJaDanglingEndToken(tok.text)
          ? JA_DANGLING_PAUSE_PENALTY_SECONDS
          : 0
      const score = pause - danglingPenalty
      if (!allowPenalizedFallback && score < threshold - 1e-9) {
        continue
      }
      if (
        score >= bestScore - 1e-9 &&
        hasEnoughTrailingChars(j, nextTokenIdx, minSideChars)
      ) {
        bestScore = score
        bestIdx = j
      }
    }
    return bestIdx
  }

  function emitHardFallback(nextTokenIdx: number) {
    if (rule.jaSyntaxAware && current.length > 1) {
      const minSideChars = rule.minPauseSplitLength ?? 0
      let prefixLen = getCurrentLength(current, rule.separator)
      for (let k = current.length - 1; k >= 1; k--) {
        const tok = current[k]
        if (!tok) continue
        const nextTok =
          k + 1 < current.length
            ? current[k + 1]
            : normalizedTokens[nextTokenIdx]
        const cleanBoundary =
          !isJaDanglingEndToken(tok.text) &&
          !(nextTok && isJaBoundStartToken(nextTok.text))
        if (cleanBoundary && prefixLen >= minSideChars) {
          if (k === current.length - 1) {
            emitCurrent()
          } else {
            splitAtIndex(k)
          }
          return
        }
        prefixLen -= tok.text.length + rule.separator.length
      }
    }
    // Avoid splitting immediately after an unbreakable CJK tail like `こだわっ`
    // or opening quote `「` when backing off by one token leaves a real cue.
    const last = current.at(-1)
    if (
      current.length > 1 &&
      last &&
      UNBREAKABLE_CJK_END_RE.test(last.text)
    ) {
      splitAtIndex(current.length - 2)
      return
    }
    emitCurrent()
  }

  for (let i = 0; i < normalizedTokens.length; i++) {
    const t = normalizedTokens[i]
    if (!t) continue

    // Force split when there's a large time gap between tokens
    const prev = current[current.length - 1]
    if (prev && t.start - prev.end > TIME_GAP_THRESHOLD) {
      emitCurrent()
    }

    // Never emit a standalone pure-punctuation or closing-quote cue (e.g. a
    // stray `。` or `」` after a silence split); fold it onto the preceding
    // emitted sentence instead.
    if (current.length === 0 && PURE_PUNCT_TOKEN_RE.test(t.text)) {
      const prevSentence = sentences.at(-1)
      if (prevSentence) {
        const lastChar = prevSentence.text[prevSentence.text.length - 1] ?? ''
        const isClosingQuote = PURE_CLOSING_QUOTE_RE.test(t.text)
        const nextText =
          !isClosingQuote && CJK_PUNCT_RE.test(lastChar)
            ? prevSentence.text
            : prevSentence.text + t.text
        sentences[sentences.length - 1] = {
          start: prevSentence.start,
          end: Math.max(prevSentence.end, t.end),
          text: nextText,
        }
      }
      continue
    }

    // Stage tags become their own cues
    if (isSpecialTag(t.text)) {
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
      // Keep trailing closing quotes/brackets (`」』）】`) attached to the
      // finished sentence instead of stranding them at the start of the next cue.
      while (i + 1 < normalizedTokens.length) {
        const peek = normalizedTokens[i + 1]
        if (!peek) break
        const lastTok = current[current.length - 1]
        if (lastTok && peek.start - lastTok.end > TIME_GAP_THRESHOLD) break
        if (PURE_CLOSING_QUOTE_RE.test(peek.text)) {
          const quoteEnd = Math.max(lastTok?.end ?? peek.end, peek.end)
          current.push({ ...peek, end: quoteEnd })
          i++
          continue
        }
        const leadQuoteMatch = LEADING_CLOSING_QUOTE_RE.exec(peek.text)
        if (leadQuoteMatch) {
          const [, closingQuotes = '', rest = ''] = leadQuoteMatch
          const quoteEnd = Math.max(lastTok?.end ?? peek.start, peek.start)
          current.push({ start: peek.start, end: quoteEnd, text: closingQuotes })
          normalizedTokens[i + 1] = {
            ...peek,
            start: quoteEnd,
            end: Math.max(peek.end, quoteEnd),
            text: rest,
          }
        }
        break
      }
      if (
        rule.minCommaSplitLength !== undefined &&
        getCurrentLength(current, rule.separator) > rule.maxLength
      ) {
        const commaIdx = findBestCommaIndex(i + 1)
        if (commaIdx >= 0) {
          splitAtIndex(commaIdx)
        }
      }
      emitCurrent()
      continue
    }

    current.push(t)

    if (rule.commaRegex.test(t.text)) {
      lastCommaIndex = current.length - 1
    }

    const currentLen = getCurrentLength(current, rule.separator)
    const nextTok = normalizedTokens[i + 1]

    // Complete a hard-pause split that was deferred across a Japanese bound
    // suffix (`よ`/`ね`/`か`/`てる`/`たら`) once the bound suffix finishes.
    if (pendingHardPauseSteps > 0) {
      const nextIsSentenceEnd =
        nextTok !== undefined && rule.sentenceEndRegex.test(nextTok.text)
      const nextStillBound =
        nextTok !== undefined &&
        (isJaBoundStartToken(nextTok.text) ||
          PURE_PUNCT_TOKEN_RE.test(nextTok.text))
      if (nextIsSentenceEnd) {
        // Let the immediately following terminal punctuation finish this cue.
        pendingHardPauseSteps = 0
      } else if (
        !nextStillBound ||
        pendingHardPauseSteps >= JA_MAX_BOUND_DEFER_STEPS
      ) {
        emitCurrent()
        continue
      } else {
        pendingHardPauseSteps++
      }
    }

    // Break on large onset-to-onset silences even before `maxLength` is
    // reached (recovers real 1s+ pauses masked by YouTube's `dDurationMs`).
    if (rule.hardPauseThresholdSeconds !== undefined) {
      const trailingPause = estimateTrailingPause(
        t,
        nextTok,
        rule.estimatedSecondsPerChar ?? ESTIMATED_SECONDS_PER_LETTER,
        rule.maxPauseTokenChars,
        Boolean(rule.cjkScriptAwarePause),
      )
      const isHeldTinyFiller =
        Boolean(rule.jaSyntaxAware) &&
        isJaTinyFillerBuffer(current) &&
        trailingPause < JA_DANGLING_HARD_PAUSE_OVERRIDE_SECONDS - 1e-9
      const hitsHardPause =
        !isHeldTinyFiller &&
        currentLen >= (rule.minHardPauseLength ?? 0) &&
        trailingPause >= rule.hardPauseThresholdSeconds - 1e-9
      const hitsDeepPause =
        !isHeldTinyFiller &&
        rule.deepPauseThresholdSeconds !== undefined &&
        currentLen >= (rule.minDeepPauseLength ?? 0) &&
        trailingPause >= rule.deepPauseThresholdSeconds - 1e-9
      if (hitsHardPause || hitsDeepPause) {
        if (
          rule.jaSyntaxAware &&
          nextTok &&
          (isJaBoundStartToken(nextTok.text) ||
            PURE_PUNCT_TOKEN_RE.test(nextTok.text))
        ) {
          if (!rule.sentenceEndRegex.test(nextTok.text)) {
            pendingHardPauseSteps = 1
          }
        } else if (
          rule.jaSyntaxAware &&
          isJaDanglingEndToken(t.text) &&
          trailingPause < JA_DANGLING_HARD_PAUSE_OVERRIDE_SECONDS - 1e-9
        ) {
          // Hold off cutting right after a dangling particle/demonstrative on a
          // moderate pause so the following head word stays attached.
        } else {
          emitCurrent()
          continue
        }
      }
    }

    const commaIdx =
      currentLen > rule.maxLength ? findBestCommaIndex(i + 1) : -1
    if (commaIdx >= 0) {
      splitAtIndex(commaIdx)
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
        const cleanSoftPauseIdx = findBestPauseIndex(
          i + 1,
          HARD_MAX_FALLBACK_PAUSE_SECONDS,
          minSideChars,
          false,
        )
        const softPauseIdx =
          cleanSoftPauseIdx >= 0
            ? cleanSoftPauseIdx
            : findBestPauseIndex(
                i + 1,
                HARD_MAX_FALLBACK_PAUSE_SECONDS,
                minSideChars,
                true,
              )
        if (softPauseIdx >= 0) {
          splitAtIndex(softPauseIdx)
        } else {
          emitHardFallback(i + 1)
        }
      }
    } else if (currentLen > rule.hardMaxLength) {
      emitHardFallback(i + 1)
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
function getCurrentLength(current: TimedToken[], separator: string): number {
  if (current.length === 0) return 0
  let total = separator.length * (current.length - 1)
  for (const t of current) {
    total += t.text.length
  }
  return total
}
