import type { PublicPath } from 'wxt/browser'
import { WordPieceTokenizer } from './wordPieceTokenizer'
import { UnigramTokenizer } from './unigramTokenizer'
import {
  formatEnglishWordCase,
  isCensorToken,
  PunctuationRestorationModel,
  type AnnotatedToken,
  type PauseInputToken,
  type TimedToken,
} from './PunctuationRestorationModel'
import {
  JaPunctuationModel,
  type JaAnnotatedToken,
} from './jaPunctuationModel'
import {
  findUnpunctuatedSpans,
  hasMissingPunctuation,
  isStageTagToken,
} from './subtitle-utils'

const SPAN_CONTEXT_TOKENS = 12
const SPEAKER_PREFIX_RE = /^(>>\s*)/
const WRAP_QUOTE_RE = /^["'“”‘’()—–-]+|["'“”‘’()—–-]+$/g
const JA_SPEAKER_PREFIX_RE = /^((?:>>|＞＞)\s*)/
const JA_TRAIL_PUNCT_RE = /[。、，？！?!]+$/
const JA_PURE_PUNCT_RE = /^[。、，？！.,?!;；：:…・]+$/

interface ModelInputEntry {
  origIdx: number
  speakerPrefix: string
  isCensor: boolean
  rawClean: string
  token: PauseInputToken
}

/**
 * Merge a single model annotation back onto its exact original token.
 *
 * Preserves YouTube ASR's original proper-noun capitalization and `[ __ ]`
 * censor placeholders verbatim while applying sentence-start capitalization,
 * standalone `i` -> `I`, and trailing punctuation, plus attaching calibrated
 * `punctProbs` for the decoupled 1D DP cue decoder.
 */
function applyAnnotationToOriginal(
  annotated: AnnotatedToken,
  original: TimedToken,
  entry: ModelInputEntry,
  sentenceStart: boolean,
): TimedToken {
  if (isStageTagToken(original.text)) {
    return original
  }
  const cased = formatEnglishWordCase(
    entry.rawClean,
    sentenceStart,
    entry.isCensor,
  )
  return {
    ...original,
    text: entry.speakerPrefix + cased + annotated.punctuation,
    rawText: original.text,
    speakerPrefix: entry.speakerPrefix || undefined,
    isCensor: entry.isCensor || undefined,
    punctProbs: annotated.punctProbs,
    predictedLabel: annotated.predictedLabel,
  }
}

/**
 * Extract speech tokens for `en-punct` from `tokens[start..end)`.
 *
 * - Pure stage-tag tokens (`[Music]`, `[Applause]`, `>> [music]`, etc.) are
 *   omitted from model input and mark `followedByStage = true` on the
 *   preceding speech token so the pause encoder sees the real stage boundary.
 * - Censored profanity placeholders (`[ __ ]`, often using NBSP `\u00a0`) are
 *   kept as first-class speech tokens (`isCensor = true` -> `[CENSOR]`).
 * - Leading `>> ` speaker prefixes are stripped before inference and restored
 *   by `origIdx` afterwards.
 */
function buildModelInputs(
  tokens: TimedToken[],
  start: number,
  end: number,
): ModelInputEntry[] {
  const entries: ModelInputEntry[] = []
  for (let i = start; i < end; i++) {
    const original = tokens[i]
    if (!original) continue
    if (isStageTagToken(original.text)) {
      const prev = entries.at(-1)
      if (prev) {
        prev.token.followedByStage = true
      }
      continue
    }
    const prefixMatch = SPEAKER_PREFIX_RE.exec(original.text)
    const speakerPrefix = prefixMatch?.[1] ?? ''
    const withoutPrefix = speakerPrefix
      ? original.text.slice(speakerPrefix.length).trim()
      : original.text.trim()
    const isCensor = isCensorToken(withoutPrefix)
    const cleaned = withoutPrefix.replace(/[.,!?;:]+$/, '').trim()
    if (!cleaned) {
      continue
    }
    const modelText = isCensor
      ? cleaned
      : cleaned.replace(WRAP_QUOTE_RE, '').trim() || cleaned
    entries.push({
      origIdx: i,
      speakerPrefix,
      isCensor,
      rawClean: cleaned,
      token: {
        ...original,
        text: modelText,
        isCensor,
        followedByStage: false,
      },
    })
  }
  return entries
}

export interface PunctuationOptions {
  wasmUrl?: string
  enPunctModelPath?: string
  enPunctVocabPath?: string
  jaPunctModelPath?: string
  jaPunctVocabPath?: string
}

async function createModel(options?: PunctuationOptions) {
  const t0 = performance.now()
  const tokenizer = new WordPieceTokenizer()
  await tokenizer.load(
    options?.enPunctVocabPath ??
      ('/en-punct/vocab.txt' satisfies PublicPath),
  )
  const t1 = performance.now()
  const model = new PunctuationRestorationModel(tokenizer)
  await model.load(
    options?.enPunctModelPath ??
      ('/en-punct/model.int8.onnx' satisfies PublicPath),
    options?.wasmUrl,
  )
  console.log(
    `[BilingualTube] en-punct model loaded: tokenizer ${(t1 - t0).toFixed(0)}ms, session ${(performance.now() - t1).toFixed(0)}ms`,
  )
  return model
}

async function createJaModel(options?: PunctuationOptions) {
  const t0 = performance.now()
  const tokenizer = new UnigramTokenizer()
  await tokenizer.load(
    options?.jaPunctVocabPath ??
      ('/ja-punct/vocab.tsv' satisfies PublicPath),
  )
  const t1 = performance.now()
  const model = new JaPunctuationModel(tokenizer)
  await model.load(
    options?.jaPunctModelPath ??
      ('/ja-punct/model.int8.onnx' satisfies PublicPath),
    options?.wasmUrl,
  )
  console.log(
    `[BilingualTube] ja-punct model loaded: tokenizer ${(t1 - t0).toFixed(0)}ms, session ${(performance.now() - t1).toFixed(0)}ms`,
  )
  return model
}

// Loaded sessions are cached for the lifetime of the page: WASM compile +
// ONNX session init costs seconds on a busy YouTube tab and would otherwise
// be paid again for every video in the same SPA session.
let enPunctModelPromise: Promise<PunctuationRestorationModel> | null = null
let jaPunctModelPromise: Promise<JaPunctuationModel> | null = null

export function getEnPunctModel(options?: PunctuationOptions) {
  if (!enPunctModelPromise) {
    enPunctModelPromise = createModel(options)
    enPunctModelPromise.catch(() => {
      enPunctModelPromise = null
    })
  }
  return enPunctModelPromise
}

export function getJaPunctModel(options?: PunctuationOptions) {
  if (!jaPunctModelPromise) {
    jaPunctModelPromise = createJaModel(options)
    jaPunctModelPromise.catch(() => {
      jaPunctModelPromise = null
    })
  }
  return jaPunctModelPromise
}

function buildJaModelInputs(tokens: TimedToken[]): ModelInputEntry[] {
  const entries: ModelInputEntry[] = []
  for (let i = 0; i < tokens.length; i++) {
    const original = tokens[i]
    if (!original) continue
    if (isStageTagToken(original.text)) {
      const prev = entries.at(-1)
      if (prev) {
        prev.token.followedByStage = true
      }
      continue
    }
    const prefixMatch = JA_SPEAKER_PREFIX_RE.exec(original.text)
    const speakerPrefix = prefixMatch?.[1] ?? ''
    const withoutPrefix = speakerPrefix
      ? original.text.slice(speakerPrefix.length).trim()
      : original.text.trim()
    if (!withoutPrefix || JA_PURE_PUNCT_RE.test(withoutPrefix)) {
      continue
    }
    const isCensor = isCensorToken(withoutPrefix)
    // Strip trailing JA punct only (preserving ASCII decimals like `1.5`)
    const cleaned = isCensor
      ? withoutPrefix.replace(/[.,!?;:。、，？！]+$/, '').trim()
      : withoutPrefix.replace(JA_TRAIL_PUNCT_RE, '').trim()
    if (!cleaned || JA_PURE_PUNCT_RE.test(cleaned)) {
      continue
    }
    entries.push({
      origIdx: i,
      speakerPrefix,
      isCensor,
      rawClean: cleaned,
      token: {
        ...original,
        text: cleaned,
        isCensor,
        followedByStage: false,
      },
    })
  }
  return entries
}

function applyJaAnnotationToOriginal(
  annotated: JaAnnotatedToken,
  original: TimedToken,
  entry: ModelInputEntry,
): TimedToken {
  if (isStageTagToken(original.text)) {
    return original
  }
  return {
    ...original,
    text: entry.speakerPrefix + entry.rawClean + annotated.punctuation,
    rawText: original.text,
    speakerPrefix: entry.speakerPrefix || undefined,
    isCensor: entry.isCensor || undefined,
    punctProbs: annotated.punctProbs,
    predictedLabel: annotated.predictedLabel,
  }
}

async function* restoreJapanesePunctuation(
  tokens: TimedToken[],
  options?: PunctuationOptions,
): AsyncGenerator<TimedToken[], TimedToken[]> {
  if (!hasMissingPunctuation(tokens, 'ja')) {
    const copy = tokens.slice()
    yield copy
    return copy
  }

  const entries = buildJaModelInputs(tokens)
  if (entries.length === 0) {
    const copy = tokens.slice()
    yield copy
    return copy
  }

  const model = await getJaPunctModel(options)
  const output = tokens.slice()
  const modelInputs = entries.map((e) => e.token)
  let appliedCount = 0
  let lastYieldedFrontier = 0

  for await (const processed of model.annotate(modelInputs)) {
    let maxUpdatedOrigIdx = -1
    for (let k = appliedCount; k < processed.length; k++) {
      const entry = entries[k]
      const annotated = processed[k]
      if (!entry || !annotated) continue
      const original = tokens[entry.origIdx]
      if (original) {
        output[entry.origIdx] = applyJaAnnotationToOriginal(
          annotated,
          original,
          entry,
        )
        maxUpdatedOrigIdx = entry.origIdx
      }
    }
    appliedCount = processed.length

    if (maxUpdatedOrigIdx >= 0) {
      const frontier = Math.min(
        tokens.length,
        Math.max(lastYieldedFrontier, maxUpdatedOrigIdx + 1),
      )
      lastYieldedFrontier = frontier
      yield output.slice(0, frontier)
    }
  }

  if (lastYieldedFrontier < output.length) {
    yield output.slice()
  }
  return output
}

/**
 * Streaming punctuation restoration using AsyncGenerator for window-by-window
 * output.
 *
 * Supports both English (`en-punct-v1`) and Japanese (`ja-punct-v1`). For
 * partially punctuated English tracks, only unpunctuated runs (plus context)
 * are passed through `en-punct`. Yields progressively longer prefixes of the
 * full track so downstream `mergeRestorationUpdate` keeps index alignment
 * invariant at every step.
 */
export async function* restorePunctuation(
  tokens: TimedToken[],
  options?: PunctuationOptions,
  lang: string = 'en',
): AsyncGenerator<TimedToken[], TimedToken[]> {
  if (tokens.length === 0) {
    yield []
    return []
  }

  if (lang === 'ja') {
    return yield* restoreJapanesePunctuation(tokens, options)
  }

  const spans = findUnpunctuatedSpans(tokens)
  if (spans.length === 0) {
    const copy = tokens.slice()
    yield copy
    return copy
  }

  const model = await getEnPunctModel(options)
  const output = tokens.slice()
  let lastYieldedFrontier = 0

  for (const span of spans) {
    const ctxStart = Math.max(0, span.start - SPAN_CONTEXT_TOKENS)
    const ctxEnd = Math.min(tokens.length, span.end + SPAN_CONTEXT_TOKENS)
    const entries = buildModelInputs(tokens, ctxStart, ctxEnd)
    if (entries.length === 0) {
      continue
    }

    const modelInputs = entries.map((e) => e.token)
    let appliedCount = 0
    let nextSentenceStart = true

    for await (const processed of model.annotate(modelInputs)) {
      let maxUpdatedOrigIdx = -1
      for (let k = appliedCount; k < processed.length; k++) {
        const entry = entries[k]
        const annotated = processed[k]
        if (!entry || !annotated) continue
        if (entry.origIdx >= span.start && entry.origIdx < span.end) {
          const original = tokens[entry.origIdx]
          if (original) {
            output[entry.origIdx] = applyAnnotationToOriginal(
              annotated,
              original,
              entry,
              nextSentenceStart,
            )
            maxUpdatedOrigIdx = entry.origIdx
          }
        }
        nextSentenceStart =
          annotated.punctuation === '.' ||
          annotated.punctuation === '?' ||
          Boolean(entry.token.followedByStage)
      }
      appliedCount = processed.length

      if (maxUpdatedOrigIdx >= 0) {
        const frontier = Math.min(
          span.end,
          Math.max(lastYieldedFrontier, maxUpdatedOrigIdx + 1),
        )
        lastYieldedFrontier = frontier
        yield output.slice(0, frontier)
      }
    }
  }

  if (lastYieldedFrontier < output.length) {
    yield output.slice()
  }
  return output
}
