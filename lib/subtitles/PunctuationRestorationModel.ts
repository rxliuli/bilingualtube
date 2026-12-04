import * as ort from 'onnxruntime-web/wasm'
import { CENSOR_PIECE, WordPieceTokenizer } from './wordPieceTokenizer'

export const EN_PUNCT_MODEL_VERSION = 'en-punct-v1'
export const JA_PUNCT_MODEL_VERSION = 'ja-punct-v1'

export type PunctLabelId = 0 | 1 | 2 | 3
export type PunctProbs = [number, number, number, number]

export interface TimedToken {
  start: number
  end: number
  text: string
  /** Calibrated [NONE, COMMA, PERIOD, QUESTION] probabilities from en-punct. */
  punctProbs?: PunctProbs
  /** Argmax label id (0=NONE, 1=COMMA, 2=PERIOD, 3=QUESTION) from en-punct. */
  predictedLabel?: PunctLabelId
  /** Original raw text before punctuation restoration (for feedback diffing). */
  rawText?: string
  /** Leading speaker marker (`>> `) if present on the raw token. */
  speakerPrefix?: string
  /** Whether the token is YouTube's censored profanity placeholder (`[ __ ]`). */
  isCensor?: boolean
  /**
   * Suspected YouTube ASR tail-word hangover length (`1` or `2` tokens pushed
   * across a silence onto `seg[0]` of the next event with `tOffsetMs ≈ 1000ms`
   * or as a 1-seg standalone hangover event).
   */
  hangoverLen?: 0 | 1 | 2
}

export interface AnnotatedToken extends TimedToken {
  punctuation: '' | ',' | '.' | '?'
  punctType: 'NONE' | 'COMMA' | 'PERIOD' | 'QUESTION'
  punctProbs: PunctProbs
  predictedLabel: PunctLabelId
}

export interface PauseInputToken extends TimedToken {
  /** True when immediately followed by a stage tag (`[Music]`, `[Applause]`, etc.). */
  followedByStage?: boolean
}

const PUNCT_MAP = ['', ',', '.', '?'] as const
const PUNCT_TYPE_MAP = ['NONE', 'COMMA', 'PERIOD', 'QUESTION'] as const

// Pause bucket constants — 100% aligned with `en-punct/model/pause.py`.
export const PAUSE_MASK = 0
export const PAUSE_FLUENT = 1
export const PAUSE_SILENCE = 6
export const PAUSE_STAGE_BOUNDARY = 7

const PAUSE_EDGES_SEC = [0.12, 0.28, 0.55, 0.95, 1.6] as const
const EST_SECONDS_PER_CHAR = 0.05
const MAX_EST_CHARS = 12
const CENSOR_EST_CHARS = 4
export const HANGOVER_PAUSE_MASK_MIN_SEC = 0.95

const SPEAKER_PREFIX_RE = /^(?:(?:>>|＞＞)\s*)/
const CENSOR_TOKEN_RE = /^\[\s*_+\s*\]$/u
const ALNUM_RE = /[\p{L}\p{N}]/gu

/**
 * Match YouTube's censored profanity placeholder (`[ __ ]`, often using NBSP `\u00a0`).
 * Unlike stage tags (`[Music]`), censor tokens are real spoken words and must flow
 * through the English punctuation model as `[CENSOR]`.
 */
export function isCensorToken(text: string): boolean {
  let s = text.trim()
  const prefix = SPEAKER_PREFIX_RE.exec(s)
  if (prefix) {
    s = s.slice(prefix[0].length).trim()
  }
  s = s.replace(/[.,!?;:。、？！]+$/, '')
  return CENSOR_TOKEN_RE.test(s)
}

function countSpokenChars(word: string, isCensor: boolean): number {
  if (isCensor || word === CENSOR_PIECE) {
    return CENSOR_EST_CHARS
  }
  const matches = word.match(ALNUM_RE)
  const n = matches ? matches.length : 0
  return Math.min(Math.max(n, 1), MAX_EST_CHARS)
}

export function estimateWordSpokenDuration(
  word: string,
  isCensor = false,
): number {
  return countSpokenChars(word, isCensor) * EST_SECONDS_PER_CHAR
}

export function estimateWordTrailingPause(
  startSec: number,
  nextStartSec: number | undefined,
  word: string,
  isCensor = false,
): number {
  if (nextStartSec === undefined) {
    return 0
  }
  const onsetSpan = Math.max(0, nextStartSec - startSec)
  const spoken = estimateWordSpokenDuration(word, isCensor)
  return Math.max(0, onsetSpan - spoken)
}

export function pauseSecondsToBucket(estPause: number): number {
  for (let i = 0; i < PAUSE_EDGES_SEC.length; i++) {
    if (estPause < PAUSE_EDGES_SEC[i]!) {
      return PAUSE_FLUENT + i
    }
  }
  return PAUSE_SILENCE
}

export function computeWordPauseBuckets(tokens: PauseInputToken[]): number[] {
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
    const p = estimateWordTrailingPause(cur.start, next.start, cur.text, isC)
    if ((next.hangoverLen ?? 0) > 0 && p >= HANGOVER_PAUSE_MASK_MIN_SEC) {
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

export class PunctuationRestorationModel {
  private session: ort.InferenceSession | null = null
  private maxSeqLength = 256
  private maxInnerSubwords = 254 // Leave room for [CLS] and [SEP]
  private overlapWords = 32

  private tokenizer: WordPieceTokenizer
  constructor(tokenizer: WordPieceTokenizer) {
    this.tokenizer = tokenizer
  }

  async load(modelPath: string, wasmUrl?: string): Promise<void> {
    if (wasmUrl) {
      ort.env.wasm.wasmPaths = {
        wasm: wasmUrl,
      }
    }
    // Content scripts are never crossOriginIsolated, and YouTube's CSP blocks
    // blob: workers the threaded runtime tries to spawn before falling back.
    // Pin to 1 thread to skip that slow path.
    ort.env.wasm.numThreads = 1
    ort.env.logLevel = 'error'
    this.session = await ort.InferenceSession.create(modelPath)
  }

  setWindowConfig(maxSeqLength: number, overlapWords: number): void {
    this.maxSeqLength = Math.max(16, Math.min(512, maxSeqLength))
    this.maxInnerSubwords = Math.max(4, this.maxSeqLength - 2)
    this.overlapWords = Math.max(1, Math.min(overlapWords, Math.floor(this.maxInnerSubwords / 3)))
  }

  private encodeTokenToSubwords(token: PauseInputToken): number[] {
    if (token.isCensor || isCensorToken(token.text)) {
      return [this.tokenizer.censorId]
    }
    const words = token.text
      .trim()
      .split(/\s+/)
      .filter((w) => w.length > 0)
    if (words.length === 0) {
      return [this.tokenizer.unkId]
    }
    const ids: number[] = []
    for (const w of words) {
      const subIds = this.tokenizer.encodeWord(w)
      for (const id of subIds) {
        ids.push(id)
      }
    }
    return ids.length > 0 ? ids : [this.tokenizer.unkId]
  }

  /**
   * Streaming window-by-window annotation with onset-to-onset pause fusion.
   *
   * Invariant: every input token `0..tokens.length - 1` is emitted exactly once
   * in exact order (`results.length === tokens.length` on completion).
   */
  async *annotate(
    tokens: PauseInputToken[],
  ): AsyncGenerator<AnnotatedToken[], AnnotatedToken[]> {
    if (!this.session) {
      throw new Error('Model not loaded. Call load() first.')
    }
    if (tokens.length === 0) {
      yield []
      return []
    }

    const pauseBuckets = computeWordPauseBuckets(tokens)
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

    const results: AnnotatedToken[] = []
    let nextEmitIdx = 0

    while (nextEmitIdx < tokens.length) {
      let wordStart = Math.max(0, nextEmitIdx - this.overlapWords)
      let wordEnd = findWindowEnd(wordStart)

      while (wordEnd <= nextEmitIdx && wordStart < nextEmitIdx) {
        wordStart = Math.min(
          nextEmitIdx,
          wordStart + Math.max(1, Math.ceil((nextEmitIdx - wordStart) / 2)),
        )
        wordEnd = findWindowEnd(wordStart)
      }
      if (wordEnd <= nextEmitIdx) {
        wordStart = nextEmitIdx
        wordEnd = nextEmitIdx + 1
      }

      const windowResults = await this.processWindow(
        tokens.slice(wordStart, wordEnd),
        tokenSubwords.slice(wordStart, wordEnd),
        pauseBuckets.slice(wordStart, wordEnd),
      )

      const keepStart = nextEmitIdx - wordStart
      const available = windowResults.length - keepStart
      let keepEnd: number
      if (wordEnd >= tokens.length) {
        keepEnd = windowResults.length
      } else {
        const rightOverlap =
          available > this.overlapWords
            ? this.overlapWords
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
  ): Promise<AnnotatedToken[]> {
    if (!this.session) {
      throw new Error('Model not loaded. Call load() first.')
    }

    const inputIds: number[] = [this.tokenizer.clsId]
    const pauseIds: number[] = [PAUSE_MASK]
    const wordEndIdx: number[] = []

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
      wordEndIdx.push(inputIds.length - 1)
    }

    inputIds.push(this.tokenizer.sepId)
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
      throw new Error('EnPunctModel returned no logits output')
    }
    const logits = logitsTensor.data as Float32Array

    return tokens.map((token, i) => {
      const pos = wordEndIdx[i]!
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
        punctuation: PUNCT_MAP[labelId],
        punctType: PUNCT_TYPE_MAP[labelId],
      }
    })
  }

  renderAnnotatedTokens(tokens: AnnotatedToken[]): string {
    let sentenceStart = true
    return tokens
      .map((t) => {
        const formatted = formatEnglishWordCase(
          t.text,
          sentenceStart,
          Boolean(t.isCensor) || isCensorToken(t.text),
        )
        sentenceStart = t.punctuation === '.' || t.punctuation === '?'
        return formatted + t.punctuation
      })
      .join(' ')
  }
}

const STANDALONE_I_RE = /^(['"“‘(\[]*)i(?:'(?:m|ll|ve|d|ma|mma))?(['"”’)\]]*)$/
const LEADING_QUOTE_RE = /^["'“”‘’(\[{—–-]*/
const UNICODE_LETTER_RE = /\p{L}/u

export function formatEnglishWordCase(
  rawWord: string,
  sentenceStart: boolean,
  isCensor: boolean,
): string {
  if (isCensor || !rawWord) {
    return rawWord
  }
  const standaloneI = STANDALONE_I_RE.exec(rawWord)
  if (standaloneI) {
    const preLen = standaloneI[1]!.length
    return rawWord.slice(0, preLen) + 'I' + rawWord.slice(preLen + 1)
  }
  if (sentenceStart) {
    const leadLen = LEADING_QUOTE_RE.exec(rawWord)?.[0].length ?? 0
    if (leadLen < rawWord.length) {
      const ch = rawWord[leadLen]!
      if (UNICODE_LETTER_RE.test(ch)) {
        // Preserve camelCase brands like `iPhone` / `eBay` at sentence start
        const nextCh = rawWord[leadLen + 1]
        if (
          nextCh &&
          ch === ch.toLowerCase() &&
          ch !== ch.toUpperCase() &&
          nextCh === nextCh.toUpperCase() &&
          nextCh !== nextCh.toLowerCase()
        ) {
          return rawWord
        }
        return (
          rawWord.slice(0, leadLen) +
          ch.toUpperCase() +
          rawWord.slice(leadLen + 1)
        )
      }
    }
  }
  return rawWord
}
