/**
 * Decoupled 1D Dynamic Programming subtitle cue segmenter for Japanese ASR.
 *
 * Mirrors `bilingualtube-punct/langs/ja/eval/dp_decoder_ja.py` 1:1: combines
 * calibrated 4-class neural boundary probabilities `[NONE, COMMA(、), PERIOD(。), QUESTION(？)]`
 * with script-aware onset-to-onset speech pauses and Japanese reading-comfort
 * & morphosyntactic penalties.
 */

import {
  isCensorToken,
  type PunctProbs,
  type TimedToken,
} from './PunctuationRestorationModel'
import {
  estimateJaSpokenDuration,
  estimateJaTrailingPause,
} from './jaPunctuationModel'
import { isStageTagToken } from './subtitle-utils'

const SPEAKER_PREFIX_RE = /^((?:>>|＞＞)\s*)/
const UNBREAKABLE_CJK_END_RE = /[っッ「（(『【]$/
const UNBREAKABLE_START_RE = /^[」』）)】ーっッ]/
const PURE_PUNCT_RE = /^[。、，？！.,?!;；：:…・]+$/
const TRAIL_JA_PUNCT_RE = /[。、，？！?!]+$/

/**
 * True when a non-stage Japanese token contains only whitespace, speaker
 * markers, or standalone punctuation and is therefore skipped by
 * `buildJaModelInputs` and dropped by `segmentJapaneseWithDP`.
 */
export function isJaSkippedPunctToken(text: string): boolean {
  if (isStageTagToken(text)) return false
  let rawT = text.trim()
  const m = SPEAKER_PREFIX_RE.exec(rawT)
  if (m) {
    rawT = rawT.slice(m[0].length).trim()
  }
  if (!rawT || PURE_PUNCT_RE.test(rawT)) return true
  if (isCensorToken(rawT)) return false
  const cleaned = rawT.replace(TRAIL_JA_PUNCT_RE, '').trim()
  return !cleaned || PURE_PUNCT_RE.test(cleaned)
}

const DANGLING_PARTICLE_SEGS = new Set(['の', 'を', 'が', 'に', 'は', 'と', 'へ'])
const DANGLING_PREFIX_SEGS = new Set([
  'この',
  'その',
  'あの',
  'どの',
  'こういう',
  'そういう',
  'ああいう',
  'お',
  'ご',
])
const BOUND_NEXT_SEGS = new Set([
  'よ',
  'ね',
  'か',
  'さ',
  'ん',
  'て',
  'た',
  'たい',
  'ない',
  'ます',
  'です',
  'たら',
  'てる',
  'んで',
  'んだ',
  'ちゃ',
  'ちゃう',
  'って',
  'じゃ',
  'だろ',
  'でしょ',
  'でしょう',
  'ました',
  'でした',
  'ません',
  'ないん',
])
const SHORT_FILLER_SEGS = new Set([
  'え',
  'えっと',
  'えー',
  'ま',
  'まあ',
  'いや',
  'あ',
  'あの',
  'その',
  'なんか',
])
const TIGHT_SEG_PAIRS = new Set([
  'ん\0だ',
  'ん\0で',
  'て\0る',
  'て\0た',
  'じゃ\0ない',
  'っ\0て',
  'で\0も',
  'だ\0けど',
  'ん\0です',
  'て\0ます',
  'て\0いる',
  'な\0い',
])

export interface JaDPConfig {
  maxSegsPerCue: number
  targetMaxChars: number
  hardMaxChars: number
  minCueChars: number
  targetMaxDur: number
  cueOverhead: number
  internalTermWeight: number
  internalTermThreshold: number
  commaBaseCost: number
  unbreakablePenalty: number
  morphemeCohesionPenalty: number
  fillerOrphanPenalty: number
  hardSilenceSec: number
  softSilenceSec: number
  internalSilenceWeight: number
  pauseBonusMediumSec: number
  pauseBonusLongSec: number
  termProbThreshold: number
  commaProbThreshold: number
  questionRatioThreshold: number
}

export const DEFAULT_JA_DP_CONFIG: JaDPConfig = {
  maxSegsPerCue: 38,
  targetMaxChars: 36,
  hardMaxChars: 55,
  minCueChars: 7,
  targetMaxDur: 6.0,
  cueOverhead: 0.25,
  internalTermWeight: 4.5,
  internalTermThreshold: 0.45,
  commaBaseCost: 1.85,
  unbreakablePenalty: 9.0,
  morphemeCohesionPenalty: 3.6,
  fillerOrphanPenalty: 2.8,
  hardSilenceSec: 1.6,
  softSilenceSec: 0.95,
  internalSilenceWeight: 4.0,
  pauseBonusMediumSec: 0.5,
  pauseBonusLongSec: 1.4,
  termProbThreshold: 0.45,
  commaProbThreshold: 0.48,
  questionRatioThreshold: 0.35,
}

interface JaSpeechEntry {
  start: number
  end: number
  rawClean: string
  seg: string
  speakerPrefix: string
  isCensor: boolean
  hangoverLen: number
  probs: PunctProbs
}

function segmentJaSpeechChunkDP(
  chunk: JaSpeechEntry[],
  cfg: JaDPConfig,
): TimedToken[] {
  const n = chunk.length
  if (n === 0) return []

  // P0-a: Post-ONNX / pre-DP timestamp re-anchoring for YouTube ASR streaming-hangover tails.
  // Pulls 1- or 2-seg drifted tails back right after `chunk[i]` when the model is confident
  // no sentence break occurred (`pNone >= 0.80` and `pTerm < 0.25`), moving the real silence
  // after the drifted tail while preserving comfortable cue-end display duration.
  let idx = 0
  while (idx < n - 1) {
    const cur = chunk[idx]!
    const nxt = chunk[idx + 1]!
    const hlen = nxt.hangoverLen
    if (hlen > 0) {
      const spokenCur = estimateJaSpokenDuration(cur.seg, cur.isCensor)
      let estP = estimateJaTrailingPause(
        cur.start,
        nxt.start,
        cur.seg,
        cur.isCensor,
      )
      if (estP < 0.95 && UNBREAKABLE_CJK_END_RE.test(cur.rawClean)) {
        estP = Math.max(0, nxt.start - cur.start - spokenCur)
      }
      const pNone = cur.probs[0]
      const pTerm = cur.probs[2] + cur.probs[3]
      if (estP >= 0.95 && pNone >= 0.8 && pTerm < 0.25) {
        let reanchored2 = false
        if (hlen === 2 && idx + 2 < n) {
          const mid = chunk[idx + 2]!
          const pTermMid = nxt.probs[2] + nxt.probs[3]
          if (pTermMid < 0.45) {
            const relDt = Math.max(0.05, mid.start - nxt.start)
            const hasAfter = idx + 3 < n
            const nextBound = hasAfter ? chunk[idx + 3]!.start : mid.end
            const newS1 = cur.start + spokenCur + 0.08
            if (newS1 < nxt.start && newS1 + relDt + 0.05 < nextBound) {
              const newS2 = newS1 + relDt
              const origEnd2 = mid.end
              cur.end = Math.min(cur.end, newS1)
              nxt.start = newS1
              nxt.end = newS2
              mid.start = newS2
              if (hasAfter) {
                mid.end = Math.min(origEnd2, nextBound)
              } else {
                const spoken2 = estimateJaSpokenDuration(mid.seg, mid.isCensor)
                mid.end = Math.min(
                  origEnd2,
                  newS2 + Math.max(0.45, spoken2 + 0.2),
                )
              }
              reanchored2 = true
              idx += 2
              continue
            }
          }
        }
        if (!reanchored2) {
          const hasAfter = idx + 2 < n
          const nextBound = hasAfter ? chunk[idx + 2]!.start : nxt.end
          const newS = cur.start + spokenCur + 0.08
          if (newS < nxt.start && newS + 0.05 < nextBound) {
            const origEnd = nxt.end
            cur.end = Math.min(cur.end, newS)
            nxt.start = newS
            if (hasAfter) {
              nxt.end = Math.min(origEnd, nextBound)
            } else {
              const spokenNxt = estimateJaSpokenDuration(nxt.seg, nxt.isCensor)
              nxt.end = Math.min(
                origEnd,
                newS + Math.max(0.45, spokenNxt + 0.2),
              )
            }
          }
        }
      }
    }
    idx++
  }

  const prefixChars = new Int32Array(n + 1)
  for (let i = 0; i < n; i++) {
    prefixChars[i + 1] = prefixChars[i]! + Array.from(chunk[i]!.rawClean).length
  }

  const estPauses = new Float64Array(n)
  for (let i = 0; i < n - 1; i++) {
    const cur = chunk[i]!
    const next = chunk[i + 1]!
    estPauses[i] = estimateJaTrailingPause(
      cur.start,
      next.start,
      cur.seg,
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
      if (pNone < 0.85) {
        pen += cfg.internalSilenceWeight * (gap - cfg.hardSilenceSec + 0.5)
      }
    } else if (
      gap >= cfg.softSilenceSec &&
      (pNone < 0.85 || pTerm >= 0.15 || pComma >= 0.15)
    ) {
      pen += 2.6 * (gap - cfg.softSilenceSec + 0.25)
    }
    if (chunk[i + 1]!.speakerPrefix) {
      pen += 4.5
    }
    prefixInternal[i + 1] = prefixInternal[i]! + pen
  }
  prefixInternal[n] = prefixInternal[n - 1]!

  // Boundary split cost for breaking immediately AFTER seg b (for b < n - 1)
  const boundaryCost = new Float64Array(n)
  for (let b = 0; b < n - 1; b++) {
    const [pNone, pComma, pPeriod, pQuest] = chunk[b]!.probs
    const pTerm = pPeriod + pQuest
    const costTerm = -Math.log(Math.max(pTerm, 1e-4))
    const costComma = cfg.commaBaseCost - Math.log(Math.max(pComma, 1e-4))
    let synCost = Math.min(costTerm, costComma)

    const curSeg = chunk[b]!.rawClean
    const nxtSeg = chunk[b + 1]!.rawClean

    // 1. Hard guard: never cut after sokuon/opening quote or before closing quote/sokuon/prolongation
    if (
      UNBREAKABLE_CJK_END_RE.test(curSeg) ||
      UNBREAKABLE_START_RE.test(nxtSeg)
    ) {
      synCost += cfg.unbreakablePenalty
    }

    // 2. Morpheme cohesion guard (bypassed only when model is highly confident of terminal break)
    if (pTerm < 0.85) {
      if (TIGHT_SEG_PAIRS.has(`${curSeg}\0${nxtSeg}`)) {
        synCost += cfg.morphemeCohesionPenalty
      } else if (DANGLING_PREFIX_SEGS.has(curSeg)) {
        synCost += cfg.morphemeCohesionPenalty
      } else if (DANGLING_PARTICLE_SEGS.has(curSeg) && pComma < 0.65) {
        synCost += cfg.morphemeCohesionPenalty
      } else if (BOUND_NEXT_SEGS.has(nxtSeg) && pTerm < 0.7) {
        synCost += cfg.morphemeCohesionPenalty
      }
    }

    // 3. Speech pause adjustment
    const gap = estPauses[b]!
    let pauseAdj = 0
    if (gap >= cfg.pauseBonusLongSec) {
      if (pNone < 0.85) {
        pauseAdj = -2.2 - 1.2 * Math.min(gap - cfg.pauseBonusLongSec, 3.0)
      }
    } else if (gap >= cfg.pauseBonusMediumSec && pNone < 0.9) {
      pauseAdj = -1.1 * (gap - cfg.pauseBonusMediumSec)
    } else if (gap < 0.08 && pTerm < 0.5) {
      pauseAdj = 0.6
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
    const aMin = Math.max(0, endIdx - cfg.maxSegsPerCue)
    const pTermB = chunk[b]!.probs[2] + chunk[b]!.probs[3]
    const bSeg = chunk[b]!.rawClean

    for (let a = endIdx - 1; a >= aMin; a--) {
      const chars = prefixChars[endIdx]! - prefixChars[a]!
      if (chars > cfg.hardMaxChars && a < b) {
        break
      }

      let lenPen = cfg.cueOverhead
      if (chars > cfg.targetMaxChars) {
        const over = chars - cfg.targetMaxChars
        lenPen += 0.015 * over * over
        if (chars > 46) {
          const over2 = chars - 46
          lenPen += 0.08 * over2 * over2
        }
      } else if (
        chars < cfg.minCueChars &&
        endIdx < n &&
        pTermB < 0.5 &&
        estPauses[b]! < 0.9
      ) {
        lenPen += 0.35 * (cfg.minCueChars - chars)
      }

      // Guard against stranding short leading spoken fillers (`え、`, `ま、`, `いや、`) as an orphan cue
      if (
        chars <= 4 &&
        endIdx < n &&
        SHORT_FILLER_SEGS.has(bSeg) &&
        pTermB < 0.7
      ) {
        lenPen += cfg.fillerOrphanPenalty
      }

      let tailEnd = chunk[b]!.end
      if (b + 1 < n) {
        const spokenTail = Math.max(
          0.3,
          estimateJaSpokenDuration(chunk[b]!.seg, chunk[b]!.isCensor) + 0.15,
        )
        tailEnd = Math.min(
          tailEnd,
          chunk[b + 1]!.start,
          chunk[b]!.start + spokenTail,
        )
      }
      const dur = Math.max(0, tailEnd - chunk[a]!.start)
      if (dur > cfg.targetMaxDur) {
        const dOver = dur - cfg.targetMaxDur
        lenPen += 0.9 * dOver * dOver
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
  for (let sIdx = 0; sIdx < spans.length; sIdx++) {
    const [a, bExcl] = spans[sIdx]!
    const renderedParts: string[] = []
    for (let i = a; i < bExcl; i++) {
      const entry = chunk[i]!
      const [, pComma, pPeriod, pQuest] = entry.probs
      const pTerm = pPeriod + pQuest
      const isLastInCue = i === bExcl - 1
      const segTxt = entry.rawClean
      let punct = ''

      if (!UNBREAKABLE_CJK_END_RE.test(segTxt)) {
        if (isLastInCue) {
          if (
            pTerm >= cfg.termProbThreshold ||
            (sIdx === spans.length - 1 && pTerm >= 0.3)
          ) {
            punct =
              pQuest >= pTerm * cfg.questionRatioThreshold ? '？' : '。'
          } else if (estPauses[i]! >= cfg.hardSilenceSec && pTerm >= 0.22) {
            punct = pQuest > pPeriod ? '？' : '。'
          } else if (pComma >= cfg.commaProbThreshold) {
            punct = '、'
          }
        } else {
          const nxtTxt = chunk[i + 1]!.rawClean
          if (pTerm >= 0.85 && !UNBREAKABLE_START_RE.test(nxtTxt)) {
            punct =
              pQuest >= pTerm * cfg.questionRatioThreshold ? '？' : '。'
          } else if (
            pComma >= cfg.commaProbThreshold &&
            !UNBREAKABLE_START_RE.test(nxtTxt)
          ) {
            punct = '、'
          }
        }
      }

      renderedParts.push(entry.speakerPrefix + segTxt + punct)
    }

    const cueStart = chunk[a]!.start
    let cueEnd = chunk[bExcl - 1]!.end
    if (bExcl < n) {
      const nextStart = chunk[bExcl]!.start
      const gapAfter = nextStart - chunk[bExcl - 1]!.start
      if (gapAfter > 1.4) {
        const spokenTail = Math.max(
          0.45,
          estimateJaSpokenDuration(
            chunk[bExcl - 1]!.seg,
            chunk[bExcl - 1]!.isCensor,
          ) + 0.2,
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
      end: Math.max(cueEnd, cueStart + 0.1),
      text: renderedParts.join(''),
    })
  }

  return cues
}

/**
 * Segment a span of model-annotated Japanese tokens (may include interleaved
 * stage tags like `[音楽]`, `[泣き声]`) via decoupled 1D DP.
 */
export function segmentJapaneseWithDP(
  tokens: TimedToken[],
  cfg: JaDPConfig = DEFAULT_JA_DP_CONFIG,
): TimedToken[] {
  const out: TimedToken[] = []
  let chunk: JaSpeechEntry[] = []

  const flush = () => {
    if (chunk.length > 0) {
      out.push(...segmentJaSpeechChunkDP(chunk, cfg))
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
      ? rawT
      : rawT.replace(TRAIL_JA_PUNCT_RE, '').trim()
    if (!rawClean || PURE_PUNCT_RE.test(rawClean)) continue

    const probs: PunctProbs = tok.punctProbs ?? [1, 0, 0, 0]
    chunk.push({
      start: tok.start,
      end: tok.end,
      rawClean,
      seg: rawClean,
      speakerPrefix: spPrefix,
      isCensor: isC,
      hangoverLen: tok.hangoverLen ?? 0,
      probs,
    })
  }
  flush()
  return out
}
