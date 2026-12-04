/**
 * Decoupled 1D Dynamic Programming subtitle cue segmenter for English ASR.
 *
 * Mirrors `en-punct/eval/dp_decoder.py` exactly: combines calibrated 4-class
 * neural boundary probabilities `[NONE, COMMA, PERIOD, QUESTION]` with
 * onset-to-onset speech pauses and reading-comfort penalties (length & duration).
 */

import {
  estimateWordSpokenDuration,
  estimateWordTrailingPause,
  formatEnglishWordCase,
  HANGOVER_PAUSE_MASK_MIN_SEC,
  isCensorToken,
  type PunctProbs,
  type TimedToken,
} from './PunctuationRestorationModel'
import { isJaSkippedPunctToken, segmentJapaneseWithDP } from './dpSegmenterJa'
import { isStageTagToken, sentencesInSubtitles } from './subtitle-utils'

// Words that almost never end a complete English sentence — penalize splitting
// after them unless the model is highly confident (`pTerm >= 0.85`).
const STRICT_NO_SPLIT_END_WORDS = new Set([
  'a',
  'an',
  'the',
  'my',
  'your',
  'our',
  'his',
  'their',
  'its',
  'into',
  'onto',
  'and',
  'but',
  'or',
  'nor',
  'if',
  'when',
  'because',
  'although',
  'very',
  'quite',
])

// Pronouns/prepositions/nouns that can validly end a sentence ("born with.",
// "say hi to her.", "got this.", "don't have to.", "once in a while?") — guard
// against mid-phrase splits (`pTerm < 0.45`) without blocking true sentence ends.
const SOFT_NO_SPLIT_END_WORDS = new Set([
  'her',
  'this',
  'these',
  'those',
  'to',
  'of',
  'from',
  'with',
  'while',
])

const REANCHOR_PNONE_MIN = 0.8
const REANCHOR_PTERM_MAX = 0.25
const SILENCE_PNONE_GATE = 0.85

const SPEAKER_PREFIX_RE = /^(>>\s*)/

export interface DPDecoderConfig {
  maxWordsPerCue: number
  targetMaxChars: number
  hardMaxChars: number
  targetMaxDur: number
  cueOverhead: number
  internalTermWeight: number
  internalTermThreshold: number
  commaBaseCost: number
  danglingWordPenalty: number
  hardSilenceSec: number
  softSilenceSec: number
  internalSilenceWeight: number
  pauseBonusMediumSec: number
  pauseBonusLongSec: number
  termProbThreshold: number
  commaProbThreshold: number
  questionRatioThreshold: number
}

export const DEFAULT_DP_CONFIG: DPDecoderConfig = {
  maxWordsPerCue: 34,
  targetMaxChars: 88,
  hardMaxChars: 128,
  targetMaxDur: 6.5,
  cueOverhead: 0.25,
  internalTermWeight: 4.2,
  internalTermThreshold: 0.45,
  commaBaseCost: 1.9,
  danglingWordPenalty: 2.8,
  hardSilenceSec: 2.0,
  softSilenceSec: 1.25,
  internalSilenceWeight: 4.0,
  pauseBonusMediumSec: 0.65,
  pauseBonusLongSec: 1.85,
  termProbThreshold: 0.45,
  commaProbThreshold: 0.48,
  questionRatioThreshold: 0.45,
}

interface SpeechWordEntry {
  start: number
  end: number
  rawClean: string
  word: string
  speakerPrefix: string
  isCensor: boolean
  hangoverLen: number
  probs: PunctProbs
}

function segmentSpeechChunkDP(
  chunk: SpeechWordEntry[],
  cfg: DPDecoderConfig,
): TimedToken[] {
  const n = chunk.length
  if (n === 0) return []

  // P0-a post-ONNX re-anchoring: pull YouTube ASR tail-word hangovers back
  // right after their syntactic predecessor when the model predicts continuous
  // speech (pNone >= 0.80, pTerm < 0.25), restoring the real silence AFTER
  // the drifted tail without crushing display duration.
  for (let i = 0; i < n - 1; i++) {
    const cur = chunk[i]!
    const next = chunk[i + 1]!
    const hLen = next.hangoverLen
    if (hLen <= 0) continue
    const gap = estimateWordTrailingPause(
      cur.start,
      next.start,
      cur.word,
      cur.isCensor,
    )
    const pNone = cur.probs[0]
    const pTerm = cur.probs[2] + cur.probs[3]
    if (
      gap < HANGOVER_PAUSE_MASK_MIN_SEC ||
      pNone < REANCHOR_PNONE_MIN ||
      pTerm >= REANCHOR_PTERM_MAX
    ) {
      continue
    }
    const spokenCur = estimateWordSpokenDuration(cur.word, cur.isCensor)
    const newStart1 = cur.start + spokenCur + 0.08

    if (hLen === 2 && i + 2 < n) {
      const next2 = chunk[i + 2]!
      const pTermMid = next.probs[2] + next.probs[3]
      if (pTermMid < 0.45) {
        const relDt = Math.max(0.05, next2.start - next.start)
        const nextBound = i + 3 < n ? chunk[i + 3]!.start : next2.end
        const newStart2 = newStart1 + relDt
        if (newStart1 < next.start && newStart2 + 0.05 < nextBound) {
          const origEnd2 = next2.end
          cur.end = Math.min(cur.end, newStart1)
          next.start = newStart1
          next.end = newStart2
          next2.start = newStart2
          if (i + 3 < n) {
            next2.end = Math.min(origEnd2, nextBound)
          } else {
            const tail = Math.max(0.55, 0.25 + next2.word.length * 0.06)
            next2.end = Math.min(origEnd2, newStart2 + tail)
          }
          i++
          continue
        }
      }
    }

    const nextBound = i + 2 < n ? chunk[i + 2]!.start : next.end
    if (newStart1 < next.start && newStart1 + 0.05 < nextBound) {
      const origEnd = next.end
      cur.end = Math.min(cur.end, newStart1)
      next.start = newStart1
      if (i + 2 < n) {
        next.end = Math.min(origEnd, nextBound)
      } else {
        const tail = Math.max(0.55, 0.25 + next.word.length * 0.06)
        next.end = Math.min(origEnd, newStart1 + tail)
      }
    }
  }

  const prefixChars = new Int32Array(n + 1)
  for (let i = 0; i < n; i++) {
    prefixChars[i + 1] =
      prefixChars[i]! + chunk[i]!.rawClean.length + (i > 0 ? 1 : 0)
  }

  const estPauses = new Float64Array(n)
  for (let i = 0; i < n - 1; i++) {
    const cur = chunk[i]!
    const next = chunk[i + 1]!
    estPauses[i] = estimateWordTrailingPause(
      cur.start,
      next.start,
      cur.word,
      cur.isCensor,
    )
  }

  // Prefix sums of internal violations over [a .. b-1] for O(1) range queries
  const prefixInternal = new Float64Array(n + 1)
  for (let i = 0; i < n - 1; i++) {
    const [pNone, pComma, pPeriod, pQuest] = chunk[i]!.probs
    const pTerm = pPeriod + pQuest
    let pen = 0
    if (pTerm >= cfg.internalTermThreshold) {
      pen += cfg.internalTermWeight * pTerm
    }
    const gap = estPauses[i]!
    if (gap >= cfg.hardSilenceSec) {
      if (pNone < SILENCE_PNONE_GATE) {
        pen += cfg.internalSilenceWeight * (gap - cfg.hardSilenceSec + 0.6)
      }
    } else if (
      gap >= cfg.softSilenceSec &&
      (pNone < SILENCE_PNONE_GATE || pTerm >= 0.15 || pComma >= 0.15)
    ) {
      pen += 2.6 * (gap - cfg.softSilenceSec + 0.3)
    }
    if (chunk[i + 1]!.speakerPrefix) {
      pen += 4.5
    }
    prefixInternal[i + 1] = prefixInternal[i]! + pen
  }
  prefixInternal[n] = prefixInternal[n - 1]!

  // Boundary split cost for breaking immediately AFTER word b (for b < n - 1)
  const boundaryCost = new Float64Array(n)
  for (let b = 0; b < n - 1; b++) {
    const [pNone, pComma, pPeriod, pQuest] = chunk[b]!.probs
    const pTerm = pPeriod + pQuest
    const costTerm = -Math.log(Math.max(pTerm, 1e-4))
    const costComma = cfg.commaBaseCost - Math.log(Math.max(pComma, 1e-4))
    let synCost = Math.min(costTerm, costComma)

    const wLow = chunk[b]!.word.toLowerCase()
    if (
      (STRICT_NO_SPLIT_END_WORDS.has(wLow) && pTerm < 0.85) ||
      (SOFT_NO_SPLIT_END_WORDS.has(wLow) && pTerm < 0.45)
    ) {
      synCost += cfg.danglingWordPenalty
    }

    const gap = estPauses[b]!
    let pauseAdj = 0
    if (gap >= cfg.pauseBonusLongSec) {
      if (pNone < SILENCE_PNONE_GATE) {
        pauseAdj = -2.2 - 1.2 * Math.min(gap - cfg.pauseBonusLongSec, 3.0)
      }
    } else if (gap >= cfg.pauseBonusMediumSec && pNone < 0.9) {
      pauseAdj = -1.0 * (gap - cfg.pauseBonusMediumSec)
    } else if (gap < 0.1 && pTerm < 0.5) {
      pauseAdj = 0.65
    }

    if (chunk[b + 1]!.speakerPrefix) {
      pauseAdj -= 2.5
    }
    boundaryCost[b] = synCost + pauseAdj
  }

  const INF = 1e18
  const dp = new Float64Array(n + 1).fill(INF)
  const back = new Int32Array(n + 1).fill(-1)
  dp[0] = 0

  for (let endIdx = 1; endIdx <= n; endIdx++) {
    const b = endIdx - 1
    const aMin = Math.max(0, endIdx - cfg.maxWordsPerCue)
    const pTermB = chunk[b]!.probs[2] + chunk[b]!.probs[3]

    for (let a = endIdx - 1; a >= aMin; a--) {
      const chars =
        prefixChars[endIdx]! - prefixChars[a]! - (a > 0 ? 1 : 0)
      if (chars > cfg.hardMaxChars && a < b) {
        break
      }

      let lenPen = cfg.cueOverhead
      if (chars > cfg.targetMaxChars) {
        const over = chars - cfg.targetMaxChars
        lenPen += 0.005 * over * over
        if (chars > 110) {
          const over2 = chars - 110
          lenPen += 0.03 * over2 * over2
        }
      } else if (
        chars < 14 &&
        endIdx < n &&
        pTermB < 0.5 &&
        estPauses[b]! < 0.8
      ) {
        lenPen += 0.18 * (14 - chars)
      }

      let tailEnd = chunk[b]!.end
      if (b + 1 < n) {
        const spokenTail = 0.25 + chunk[b]!.word.length * 0.05
        tailEnd = Math.min(
          tailEnd,
          chunk[b + 1]!.start,
          chunk[b]!.start + Math.max(spokenTail, 0.45),
        )
      }
      const dur = Math.max(0, tailEnd - chunk[a]!.start)
      if (dur > cfg.targetMaxDur) {
        const dOver = dur - cfg.targetMaxDur
        lenPen += 0.8 * dOver * dOver
      }

      const intPen = prefixInternal[b]! - prefixInternal[a]!
      const bCost = endIdx === n ? 0 : boundaryCost[b]!
      const cand = dp[a]! + lenPen + intPen + bCost
      if (cand < dp[endIdx]!) {
        dp[endIdx] = cand
        back[endIdx] = a
      }
    }
  }

  const spans: Array<[number, number]> = []
  let cur = n
  while (cur > 0) {
    let prev = back[cur]!
    if (prev < 0) prev = cur - 1
    spans.push([prev, cur])
    cur = prev
  }
  spans.reverse()

  const cues: TimedToken[] = []
  let nextSentenceStart = true

  for (let sIdx = 0; sIdx < spans.length; sIdx++) {
    const [a, bExcl] = spans[sIdx]!
    const renderedWords: string[] = []
    for (let i = a; i < bExcl; i++) {
      const entry = chunk[i]!
      const [, pComma, pPeriod, pQuest] = entry.probs
      const pTerm = pPeriod + pQuest
      const isLastInCue = i === bExcl - 1

      const formatted = formatEnglishWordCase(
        entry.rawClean,
        nextSentenceStart,
        entry.isCensor,
      )
      let punct = ''
      if (isLastInCue) {
        if (
          pTerm >= cfg.termProbThreshold ||
          (sIdx === spans.length - 1 && pTerm >= 0.3)
        ) {
          punct =
            pQuest >= pTerm * cfg.questionRatioThreshold ? '?' : '.'
          nextSentenceStart = true
        } else if (estPauses[i]! >= cfg.hardSilenceSec && pTerm >= 0.22) {
          punct = pQuest > pPeriod ? '?' : '.'
          nextSentenceStart = true
        } else if (pComma >= cfg.commaProbThreshold) {
          punct = ','
          nextSentenceStart = false
        } else {
          nextSentenceStart = false
        }
      } else {
        if (pTerm >= 0.82) {
          punct =
            pQuest >= pTerm * cfg.questionRatioThreshold ? '?' : '.'
          nextSentenceStart = true
        } else if (pComma >= cfg.commaProbThreshold) {
          punct = ','
          nextSentenceStart = false
        } else {
          nextSentenceStart = false
        }
      }
      renderedWords.push(entry.speakerPrefix + formatted + punct)
    }

    const cueStart = chunk[a]!.start
    let cueEnd = chunk[bExcl - 1]!.end
    if (bExcl < n) {
      const nextStart = chunk[bExcl]!.start
      const gapAfter = nextStart - chunk[bExcl - 1]!.start
      if (gapAfter > 1.5) {
        const spokenTail = Math.max(
          0.55,
          0.25 + chunk[bExcl - 1]!.word.length * 0.06,
        )
        cueEnd = Math.min(
          cueEnd,
          nextStart,
          chunk[bExcl - 1]!.start + spokenTail,
        )
      } else {
        cueEnd = Math.min(cueEnd, nextStart)
      }
    }

    cues.push({
      start: cueStart,
      end: Math.max(cueEnd, cueStart + 0.05),
      text: renderedWords.join(' '),
    })
  }

  return cues
}

/**
 * Segment a span of model-annotated English tokens (may include interleaved stage
 * tags like `[Music]`) via decoupled 1D DP.
 */
export function segmentEnglishWithDP(
  tokens: TimedToken[],
  cfg: DPDecoderConfig = DEFAULT_DP_CONFIG,
): TimedToken[] {
  const out: TimedToken[] = []
  let chunk: SpeechWordEntry[] = []

  const flush = () => {
    if (chunk.length > 0) {
      out.push(...segmentSpeechChunkDP(chunk, cfg))
      chunk = []
    }
  }

  for (const tok of tokens) {
    if (isStageTagToken(tok.text)) {
      flush()
      out.push({ start: tok.start, end: tok.end, text: tok.text })
      continue
    }
    const baseText = tok.rawText ?? tok.text
    const isC = Boolean(tok.isCensor) || isCensorToken(baseText)
    let rawT = baseText.trim()
    let spPrefix = tok.speakerPrefix ?? ''
    if (!spPrefix) {
      const m = SPEAKER_PREFIX_RE.exec(rawT)
      if (m) {
        spPrefix = m[1]!
        rawT = rawT.slice(m[0].length).trim()
      }
    } else if (rawT.startsWith(spPrefix)) {
      rawT = rawT.slice(spPrefix.length).trim()
    }
    const rawClean = isC
      ? rawT.replace(/[.,!?;:]+$/, '').trim()
      : rawT.replace(/[.,!?;:]+$/, '').trim()
    if (!rawClean) continue

    const probs: PunctProbs = tok.punctProbs ?? [1, 0, 0, 0]
    chunk.push({
      start: tok.start,
      end: tok.end,
      rawClean,
      word: rawClean,
      speakerPrefix: spPrefix,
      isCensor: isC,
      hangoverLen: chunk.length === 0 ? 0 : (tok.hangoverLen ?? 0),
      probs,
    })
  }
  flush()
  return out
}

/**
 * Segment a full track that may mix model-restored spans (tokens carrying
 * `punctProbs`) with untouched already-punctuated regions (e.g. partially
 * punctuated Gemini ASR tracks like `L73XYmYTmL8`) or raw streaming tails.
 *
 * Restored spans use 1D DP (`segmentEnglishWithDP`); untouched spans preserve
 * their original text & grouping via `sentencesInSubtitles`.
 */
export function segmentRestoredTrack(
  tokens: TimedToken[],
  lang: string,
  cfg: DPDecoderConfig = DEFAULT_DP_CONFIG,
): TimedToken[] {
  if (lang !== 'en' && lang !== 'ja') {
    return sentencesInSubtitles(tokens, lang)
  }

  const hasAnyProbs = tokens.some((t) => t.punctProbs !== undefined)
  if (!hasAnyProbs) {
    return sentencesInSubtitles(tokens, lang)
  }

  // Partition into contiguous runs of model-restored tokens vs untouched tokens.
  // Stage tags stay attached to the active run so `[Music]` / `[音楽]` inside
  // a restored track splits cleanly within DP without breaking runs unnecessarily.
  // For Japanese, standalone pure-punctuation segs (e.g. `…`, `・`, `。`) skipped
  // by `buildJaModelInputs` are also bridged so they don't shatter a restored DP
  // run mid-sentence.
  const isBridgeable = (tok: TimedToken): boolean =>
    isStageTagToken(tok.text) ||
    (lang === 'ja' && isJaSkippedPunctToken(tok.text))

  const isJaLeadingPurePunctBeforeRestored = (idx: number): boolean => {
    if (lang !== 'ja') return false
    const tok = tokens[idx]
    if (
      !tok ||
      tok.punctProbs !== undefined ||
      !isJaSkippedPunctToken(tok.text)
    ) {
      return false
    }
    let look = idx + 1
    while (
      look < tokens.length &&
      tokens[look]!.punctProbs === undefined &&
      isJaSkippedPunctToken(tokens[look]!.text)
    ) {
      look++
    }
    return look < tokens.length && tokens[look]!.punctProbs !== undefined
  }

  const cues: TimedToken[] = []
  let i = 0
  while (i < tokens.length) {
    const startIsRestored =
      tokens[i]!.punctProbs !== undefined ||
      isJaLeadingPurePunctBeforeRestored(i)
    if (startIsRestored) {
      const runStart = i
      while (
        i < tokens.length &&
        (tokens[i]!.punctProbs !== undefined || isBridgeable(tokens[i]!))
      ) {
        // Stop before trailing stage tags / skipped pure-punct tokens if the
        // next non-bridgeable token is untouched (e.g. past streaming frontier).
        if (tokens[i]!.punctProbs === undefined && isBridgeable(tokens[i]!)) {
          let look = i + 1
          while (
            look < tokens.length &&
            tokens[look]!.punctProbs === undefined &&
            isBridgeable(tokens[look]!)
          ) {
            look++
          }
          if (look < tokens.length && tokens[look]!.punctProbs === undefined) {
            break
          }
        }
        i++
      }
      const run = tokens.slice(runStart, i)
      cues.push(
        ...(lang === 'ja'
          ? segmentJapaneseWithDP(run)
          : segmentEnglishWithDP(run, cfg)),
      )
    } else {
      const runStart = i
      while (
        i < tokens.length &&
        tokens[i]!.punctProbs === undefined &&
        !isJaLeadingPurePunctBeforeRestored(i)
      ) {
        i++
      }
      cues.push(...sentencesInSubtitles(tokens.slice(runStart, i), lang))
    }
  }
  return cues
}
