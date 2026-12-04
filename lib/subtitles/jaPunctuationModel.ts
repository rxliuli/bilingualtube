/**
 * Decoupled-fusion Japanese punctuation restoration model (`ja-punct-v1`).
 *
 * Runs `modernbert_ja_4l.int8.onnx` (`sbintuitions/modernbert-ja-30m` 4L G-L-L-G,
 * V=16k Unigram, E=128 SVD) in-browser via `onnxruntime-web/wasm` (1-thread SIMD),
 * reusing the bundled `ort-wasm-simd-threaded.wasm` runtime.
 *
 * Script-aware pause bucketing stays 100% aligned with
 * `bilingualtube-punct/langs/ja/model/pause.py`.
 */

import * as ort from 'onnxruntime-web/wasm'
import {
  isCensorToken,
  JA_PUNCT_MODEL_VERSION,
  PAUSE_FLUENT,
  PAUSE_MASK,
  PAUSE_STAGE_BOUNDARY,
  pauseSecondsToBucket,
  type PauseInputToken,
  type PunctLabelId,
  type PunctProbs,
} from './PunctuationRestorationModel'
import { isStageTagToken } from './subtitle-utils'
import { UnigramTokenizer } from './unigramTokenizer'
import { CENSOR_PIECE } from './wordPieceTokenizer'

export { JA_PUNCT_MODEL_VERSION }

export interface JaAnnotatedToken extends PauseInputToken {
  punctuation: '' | '、' | '。' | '？'
  punctType: 'NONE' | 'COMMA' | 'PERIOD' | 'QUESTION'
  punctProbs: PunctProbs
  predictedLabel: PunctLabelId
}

const JA_PUNCT_MAP = ['', '、', '。', '？'] as const
const PUNCT_TYPE_MAP = ['NONE', 'COMMA', 'PERIOD', 'QUESTION'] as const

// Script-aware Japanese spoken duration constants — 100% aligned with `langs/ja/model/pause.py`.
const EST_KANJI_SEC = 0.18
const EST_OTHER_SEC = 0.11
const MAX_PAUSE_SEG_CHARS = 10
const MAX_SPOKEN_EST_SEC = 1.4
const CENSOR_EST_SEC = 0.45

const SPEAKER_PREFIX_RE = /^((?:>>|＞＞)\s*)/
const UNBREAKABLE_CJK_END_RE = /[っッ「（(『【]$/
const IGNORED_SPOKEN_CHARS = new Set(
  Array.from('。、，？！.,?!;；：:…・「」『』（）()【】[]"\''),
)

function isKanjiChar(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    ch === '々'
  )
}

function stripSpeakerPrefix(text: string): [string, string] {
  const s = text.trim()
  const m = SPEAKER_PREFIX_RE.exec(s)
  if (m) {
    return [m[1]!, s.slice(m[0].length).trim()]
  }
  return ['', s]
}

/**
 * Estimate spoken duration (seconds) of a Japanese morpheme seg using
 * kanji (`0.18s`) vs kana/other (`0.11s`) rates.
 */
export function estimateJaSpokenDuration(
  segText: string,
  isCensor = false,
): number {
  if (isCensor || segText === CENSOR_PIECE) {
    return CENSOR_EST_SEC
  }
  let nKanji = 0
  let nOther = 0
  for (const ch of segText) {
    if (/\s/.test(ch) || IGNORED_SPOKEN_CHARS.has(ch)) {
      continue
    }
    if (isKanjiChar(ch)) {
      nKanji++
    } else {
      nOther++
    }
  }
  if (nKanji + nOther === 0) {
    return 0
  }
  return Math.min(
    nKanji * EST_KANJI_SEC + nOther * EST_OTHER_SEC,
    MAX_SPOKEN_EST_SEC,
  )
}

/**
 * Estimate trailing silence (seconds) after a Japanese ASR seg from onset-to-onset span.
 *
 * Returns `0` for unbreakable tails (`っッ「（(『【`), multi-word blocks (`>10` chars),
 * stage tags, or missing next timestamp.
 */
export function estimateJaTrailingPause(
  startSec: number,
  nextStartSec: number | undefined,
  segText: string,
  isCensor = false,
): number {
  if (nextStartSec === undefined) {
    return 0
  }
  const [, body] = stripSpeakerPrefix(segText)
  if (!body) {
    return 0
  }
  const isC = isCensor || body === CENSOR_PIECE || isCensorToken(body)
  if (!isC) {
    if (isStageTagToken(body) || UNBREAKABLE_CJK_END_RE.test(body)) {
      return 0
    }
    if (Array.from(body).length > MAX_PAUSE_SEG_CHARS) {
      return 0
    }
  }
  const onsetSpan = Math.max(0, nextStartSec - startSec)
  const spoken = estimateJaSpokenDuration(body, isC)
  return Math.max(0, onsetSpan - spoken)
}

/**
 * Compute onset-to-onset pause bucket id (`0..7`) for every Japanese speech seg.
 */
export function computeJaPauseBuckets(tokens: PauseInputToken[]): number[] {
  const n = tokens.length
  const buckets: number[] = new Array(n)
  for (let i = 0; i < n; i++) {
    const cur = tokens[i]!
    if (i === n - 1 || cur.followedByStage) {
      buckets[i] = PAUSE_STAGE_BOUNDARY
      continue
    }
    const next = tokens[i + 1]!
    if (cur.start <= 0 && next.start <= 0) {
      buckets[i] = PAUSE_MASK
      continue
    }
    const isC = Boolean(cur.isCensor) || isCensorToken(cur.text)
    const p = estimateJaTrailingPause(cur.start, next.start, cur.text, isC)
    // P0-a: Mask fake silence at suspected YouTube ASR streaming-hangover boundaries
    // so the neural model is not poisoned by a drifted tail morpheme.
    if ((next.hangoverLen ?? 0) > 0 && p >= 0.95) {
      buckets[i] = PAUSE_MASK
      continue
    }
    buckets[i] = pauseSecondsToBucket(p)
  }
  return buckets
}

function softmax4(
  a: number,
  b: number,
  c: number,
  d: number,
): PunctProbs {
  const m = Math.max(a, b, c, d)
  const ea = Math.exp(a - m)
  const eb = Math.exp(b - m)
  const ec = Math.exp(c - m)
  const ed = Math.exp(d - m)
  const sum = ea + eb + ec + ed
  return [ea / sum, eb / sum, ec / sum, ed / sum]
}

function argmax4(p: PunctProbs): PunctLabelId {
  let bestIdx: PunctLabelId = 0
  let bestVal = p[0]
  if (p[1] > bestVal) {
    bestVal = p[1]
    bestIdx = 1
  }
  if (p[2] > bestVal) {
    bestVal = p[2]
    bestIdx = 2
  }
  if (p[3] > bestVal) {
    bestIdx = 3
  }
  return bestIdx
}

export class JaPunctuationModel {
  private session: ort.InferenceSession | null = null
  private maxSeqLength = 256
  private maxInnerSubwords = 254 // Leave room for <s> and </s>
  private overlapSegs = 32

  private tokenizer: UnigramTokenizer
  constructor(tokenizer: UnigramTokenizer) {
    this.tokenizer = tokenizer
  }

  async load(modelPath: string, wasmUrl?: string): Promise<void> {
    if (wasmUrl) {
      ort.env.wasm.wasmPaths = {
        wasm: wasmUrl,
      }
    }
    ort.env.wasm.numThreads = 1
    ort.env.logLevel = 'error'
    this.session = await ort.InferenceSession.create(modelPath)
  }

  setWindowConfig(maxSeqLength: number, overlapSegs: number): void {
    this.maxSeqLength = Math.max(16, Math.min(512, maxSeqLength))
    this.maxInnerSubwords = Math.max(4, this.maxSeqLength - 2)
    this.overlapSegs = Math.max(
      1,
      Math.min(overlapSegs, Math.floor(this.maxInnerSubwords / 3)),
    )
  }

  private encodeTokenToSubwords(token: PauseInputToken): number[] {
    if (token.isCensor || isCensorToken(token.text)) {
      return [this.tokenizer.censorId]
    }
    const text = token.text.trim()
    if (!text) {
      return [this.tokenizer.unkId]
    }
    return this.tokenizer.encodeSeg(text)
  }

  /**
   * Streaming window-by-window Japanese annotation with script-aware pause fusion.
   *
   * Invariant: every input token `0..tokens.length - 1` is emitted exactly once
   * in exact order (`results.length === tokens.length` on completion).
   */
  async *annotate(
    tokens: PauseInputToken[],
  ): AsyncGenerator<JaAnnotatedToken[], JaAnnotatedToken[]> {
    if (!this.session) {
      throw new Error('JaPunctuationModel not loaded. Call load() first.')
    }
    if (tokens.length === 0) {
      yield []
      return []
    }

    const pauseBuckets = computeJaPauseBuckets(tokens)
    const tokenSubwords = tokens.map((t) => this.encodeTokenToSubwords(t))
    const totalSubwords = tokenSubwords.reduce((sum, ids) => sum + ids.length, 0)

    if (totalSubwords <= this.maxInnerSubwords) {
      const results = await this.processWindow(tokens, tokenSubwords, pauseBuckets)
      yield results
      return results
    }

    const findWindowEnd = (startIdx: number): number => {
      let endIdx = startIdx
      let subCount = 0
      while (endIdx < tokens.length) {
        const nextLen = tokenSubwords[endIdx]!.length
        if (subCount + nextLen > this.maxInnerSubwords) {
          break
        }
        subCount += nextLen
        endIdx++
      }
      return endIdx
    }

    const results: JaAnnotatedToken[] = []
    let nextEmitIdx = 0

    while (nextEmitIdx < tokens.length) {
      let segStart = Math.max(0, nextEmitIdx - this.overlapSegs)
      let segEnd = findWindowEnd(segStart)

      while (segEnd <= nextEmitIdx && segStart < nextEmitIdx) {
        segStart = Math.min(
          nextEmitIdx,
          segStart + Math.max(1, Math.ceil((nextEmitIdx - segStart) / 2)),
        )
        segEnd = findWindowEnd(segStart)
      }
      if (segEnd <= nextEmitIdx) {
        segStart = nextEmitIdx
        segEnd = nextEmitIdx + 1
      }

      const windowResults = await this.processWindow(
        tokens.slice(segStart, segEnd),
        tokenSubwords.slice(segStart, segEnd),
        pauseBuckets.slice(segStart, segEnd),
      )

      const keepStart = nextEmitIdx - segStart
      const available = windowResults.length - keepStart
      let keepEnd: number
      if (segEnd >= tokens.length) {
        keepEnd = windowResults.length
      } else {
        const rightOverlap =
          available > this.overlapSegs
            ? this.overlapSegs
            : Math.floor((available - 1) / 2)
        keepEnd = windowResults.length - rightOverlap
      }

      for (let i = keepStart; i < keepEnd; i++) {
        const item = windowResults[i]
        if (item) {
          results.push(item)
        }
      }
      nextEmitIdx += keepEnd - keepStart

      yield [...results]

      if (nextEmitIdx < tokens.length) {
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
    }

    return results
  }

  private async processWindow(
    tokens: PauseInputToken[],
    tokenSubwords: number[][],
    pauseBuckets: number[],
  ): Promise<JaAnnotatedToken[]> {
    if (!this.session) {
      throw new Error('JaPunctuationModel not loaded. Call load() first.')
    }

    // ModernBERT-Ja wraps sequences in <s> (bosId=1) ... </s> (eosId=2)
    const inputIds: number[] = [this.tokenizer.bosId]
    const pauseIds: number[] = [PAUSE_MASK]
    const segEndIdx: number[] = []

    for (let i = 0; i < tokens.length; i++) {
      const subIds = tokenSubwords[i]!
      const pBucket = pauseBuckets[i] ?? PAUSE_MASK
      for (let j = 0; j < subIds.length; j++) {
        if (inputIds.length >= this.maxSeqLength - 1) {
          break
        }
        inputIds.push(subIds[j]!)
        pauseIds.push(j === subIds.length - 1 ? pBucket : PAUSE_FLUENT)
      }
      segEndIdx.push(inputIds.length - 1)
    }

    inputIds.push(this.tokenizer.eosId)
    pauseIds.push(PAUSE_MASK)

    const seqLen = inputIds.length
    const inputBig = new BigInt64Array(seqLen)
    const pauseBig = new BigInt64Array(seqLen)
    const maskBig = new BigInt64Array(seqLen)
    for (let i = 0; i < seqLen; i++) {
      inputBig[i] = BigInt(inputIds[i]!)
      pauseBig[i] = BigInt(pauseIds[i]!)
      maskBig[i] = 1n
    }

    const feeds: Record<string, ort.Tensor> = {
      input_ids: new ort.Tensor('int64', inputBig, [1, seqLen]),
      pause_ids: new ort.Tensor('int64', pauseBig, [1, seqLen]),
      attention_mask: new ort.Tensor('int64', maskBig, [1, seqLen]),
    }

    const outputs = await this.session.run(feeds)
    const logitsTensor = outputs['logits'] ?? outputs[this.session.outputNames[0]!]
    if (!logitsTensor) {
      throw new Error('JaPunctuationModel returned no logits output')
    }
    const logits = logitsTensor.data as Float32Array

    return tokens.map((token, i) => {
      const pos = segEndIdx[i]!
      const base = pos * 4
      const probs: PunctProbs =
        pos > 0 && base + 3 < logits.length
          ? softmax4(
              logits[base]!,
              logits[base + 1]!,
              logits[base + 2]!,
              logits[base + 3]!,
            )
          : [1, 0, 0, 0]
      const labelId = argmax4(probs)
      return {
        ...token,
        punctProbs: probs,
        predictedLabel: labelId,
        punctuation: JA_PUNCT_MAP[labelId],
        punctType: PUNCT_TYPE_MAP[labelId],
      }
    })
  }
}
