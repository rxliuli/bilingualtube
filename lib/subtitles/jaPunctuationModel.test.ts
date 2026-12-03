import { describe, expect, it } from 'vitest'
import type { PublicPath } from 'wxt/browser'
import {
  computeJaPauseBuckets,
  estimateJaSpokenDuration,
  estimateJaTrailingPause,
  JA_PUNCT_MODEL_VERSION,
  JaPunctuationModel,
} from './jaPunctuationModel'
import type { PauseInputToken, TimedToken } from './PunctuationRestorationModel'
import { segmentRestoredTrack } from './dpSegmenter'
import { segmentJapaneseWithDP } from './dpSegmenterJa'
import { restorePunctuation } from './restorePunctuationInSubtitles'
import { UnigramTokenizer } from './unigramTokenizer'

const JA_VOCAB_PATH = '/ja-punct/vocab.tsv' satisfies PublicPath
const JA_MODEL_PATH = '/ja-punct/model.int8.onnx' satisfies PublicPath

async function loadTestJaModel() {
  const tokenizer = new UnigramTokenizer()
  await tokenizer.load(JA_VOCAB_PATH)
  const model = new JaPunctuationModel(tokenizer)
  await model.load(JA_MODEL_PATH)
  return { tokenizer, model }
}

describe('JaPunctuationModel & Japanese 1D DP', () => {
  it('matches Python script-aware Japanese spoken duration, trailing pause, and pause buckets 1:1', () => {
    const segs = ['今日', 'は', 'こだわっ', 'て', '[CENSOR]', '明日', 'も', 'やる', 'の']
    const starts = [0.0, 0.4, 0.8, 1.8, 2.1, 3.6, 4.0, 4.2, 4.5]
    const stages = [false, false, false, false, false, false, false, true, false]
    const censors = [false, false, false, false, true, false, false, false, false]

    const expectedDurations = [0.36, 0.11, 0.44, 0.11, 0.45, 0.36, 0.11, 0.22, 0.11]
    const expectedPauses = [0.04, 0.29, 0.0, 0.19, 1.05, 0.04, 0.09, 0.08, 0.0]
    const expectedBuckets = [1, 3, 1, 2, 5, 1, 1, 7, 7]

    const tokens: PauseInputToken[] = segs.map((text, i) => ({
      start: starts[i]!,
      end: starts[i + 1] ?? starts[i]! + 0.5,
      text,
      followedByStage: stages[i]!,
      isCensor: censors[i]!,
    }))

    for (let i = 0; i < segs.length; i++) {
      expect(estimateJaSpokenDuration(segs[i]!, censors[i]!)).toBeCloseTo(
        expectedDurations[i]!,
        5,
      )
      expect(
        estimateJaTrailingPause(
          starts[i]!,
          i + 1 < segs.length ? starts[i + 1]! : undefined,
          segs[i]!,
          censors[i]!,
        ),
      ).toBeCloseTo(expectedPauses[i]!, 5)
    }
    expect(computeJaPauseBuckets(tokens)).toEqual(expectedBuckets)
    expect(JA_PUNCT_MODEL_VERSION).toBe('ja-punct-v1')
  })

  it('restores punctuation and segments real bare Japanese excerpts with 1D DP (zero NaNs)', async () => {
    // Real Noel Meohr67yfNk @ 159.7s pattern: `そう明日もやるのえやりたいえもうやりたい`
    const noelTokens: TimedToken[] = [
      { start: 159.7, end: 160.1, text: 'そう' },
      { start: 160.1, end: 160.6, text: '明日' },
      { start: 160.6, end: 160.8, text: 'も' },
      { start: 160.8, end: 161.2, text: 'やる' },
      { start: 161.2, end: 161.6, text: 'の' },
      { start: 161.6, end: 162.1, text: 'え' },
      { start: 162.1, end: 162.8, text: 'やり' },
      { start: 162.8, end: 164.5, text: 'たい' },
      { start: 164.5, end: 164.9, text: 'え' },
      { start: 164.9, end: 165.3, text: 'もう' },
      { start: 165.3, end: 165.6, text: 'やり' },
      { start: 165.6, end: 166.0, text: 'たい' },
    ]

    let restored: TimedToken[] = []
    for await (const update of restorePunctuation(noelTokens, undefined, 'ja')) {
      restored = update
    }
    expect(restored).toHaveLength(noelTokens.length)
    for (const tok of restored) {
      expect(tok.punctProbs).toBeDefined()
      const sum = tok.punctProbs!.reduce((a, b) => a + b, 0)
      expect(Number.isFinite(sum)).toBe(true)
      expect(sum).toBeCloseTo(1.0, 4)
      for (const p of tok.punctProbs!) {
        expect(Number.isFinite(p)).toBe(true)
      }
    }

    const cues = segmentRestoredTrack(restored, 'ja')
    // Exact 1:1 parity with Python ONNXRuntime + langs/ja/eval/dp_decoder_ja.py
    expect(restored.map((t) => t.predictedLabel)).toEqual([
      1, 0, 0, 0, 1, 1, 0, 2, 1, 0, 0, 2,
    ])
    expect(restored[0]!.punctProbs![1]).toBeCloseTo(0.85876, 2)
    expect(restored[7]!.punctProbs![2]).toBeCloseTo(0.97811, 2)
    expect(cues.map((c) => c.text)).toEqual([
      'そう、明日もやるの、え、やりたい。',
      'え、もうやりたい。',
    ])
    // Must never split `やり | たい` mid-verb
    expect(cues.some((c) => c.text.endsWith('やり'))).toBe(false)
    expect(cues.some((c) => c.text.startsWith('たい'))).toBe(false)

    // Question restoration & segmentation parity with Python ONNXRuntime + DP
    const questionTokens: TimedToken[] = [
      { start: 0.0, end: 0.35, text: '今日' },
      { start: 0.35, end: 0.5, text: 'は' },
      { start: 0.5, end: 0.8, text: '何' },
      { start: 0.8, end: 0.95, text: 'を' },
      { start: 0.95, end: 1.25, text: '食べ' },
      { start: 1.25, end: 1.55, text: 'ます' },
      { start: 1.55, end: 1.75, text: 'か' },
      { start: 2.5, end: 2.85, text: 'カレー' },
      { start: 2.85, end: 3.0, text: 'を' },
      { start: 3.0, end: 3.3, text: '食べ' },
      { start: 3.3, end: 3.6, text: 'ます' },
    ]
    let restoredQ: TimedToken[] = []
    for await (const update of restorePunctuation(questionTokens, undefined, 'ja')) {
      restoredQ = update
    }
    expect(restoredQ.map((t) => t.predictedLabel)).toEqual([
      0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 2,
    ])
    expect(restoredQ[6]!.punctProbs![3]).toBeGreaterThan(0.95)
    expect(segmentRestoredTrack(restoredQ, 'ja').map((c) => c.text)).toEqual([
      '今日は何を食べますか？',
      'カレーを食べます。',
    ])
  })

  it('isolates stage tags ([音楽]/[泣き声]), preserves [ __ ] censor tokens and ASCII decimals (1.5)', async () => {
    const tokens: TimedToken[] = [
      { start: 0.0, end: 0.5, text: '[音楽]' },
      { start: 0.5, end: 0.9, text: 'これ' },
      { start: 0.9, end: 1.1, text: 'は' },
      { start: 1.1, end: 1.6, text: '1.5' },
      { start: 1.6, end: 1.9, text: '倍' },
      { start: 1.9, end: 2.3, text: 'です' },
      { start: 2.3, end: 2.8, text: '[泣き声]' },
      { start: 2.8, end: 3.2, text: '本当に' },
      { start: 3.2, end: 3.8, text: '[\u00a0__\u00a0]' },
      { start: 3.8, end: 4.3, text: 'です' },
      { start: 4.3, end: 4.6, text: 'ね' },
    ]

    let restored: TimedToken[] = []
    for await (const update of restorePunctuation(tokens, undefined, 'ja')) {
      restored = update
    }
    const cues = segmentJapaneseWithDP(restored)
    expect(cues[0]!.text).toBe('[音楽]')
    expect(cues.some((c) => c.text === '[泣き声]')).toBe(true)
    expect(cues.some((c) => c.text.includes('1.5倍'))).toBe(true)
    expect(cues.some((c) => c.text.includes('[\u00a0__\u00a0]'))).toBe(true)
  })

  it('never drops or duplicates Japanese tokens across shrunk sliding windows', async () => {
    const { model } = await loadTestJaModel()
    model.setWindowConfig(28, 10)
    const segs = Array.from(
      { length: 72 },
      (_, i) =>
        ['今日', 'は', 'いい', '天気', 'です', 'ね', '明日', 'も', '晴れる', 'かな', 'たぶん', '大丈夫'][
          i % 12
        ]!,
    )
    const tokens: PauseInputToken[] = segs.map((text, idx) => ({
      text,
      start: idx * 0.35,
      end: idx * 0.35 + 0.35,
    }))
    let out: TimedToken[] = []
    for await (const processed of model.annotate(tokens)) {
      out = processed
    }
    expect(out).toHaveLength(tokens.length)
    expect(out.map((t) => t.text)).toEqual(segs)
    expect(out.map((t) => t.start)).toEqual(tokens.map((t) => t.start))
  })

  it('bridges stray pure-punctuation tokens inside restored JA tracks without shattering DP runs', async () => {
    const tokens: TimedToken[] = [
      { start: 0.0, end: 0.2, text: '・' },
      { start: 0.2, end: 0.5, text: '今日' },
      { start: 0.5, end: 0.7, text: 'は' },
      { start: 0.7, end: 0.85, text: '…' },
      { start: 0.85, end: 1.1, text: 'いい' },
      { start: 1.1, end: 1.45, text: '天気' },
      { start: 1.45, end: 1.8, text: 'です' },
    ]
    let restored: TimedToken[] = []
    for await (const update of restorePunctuation(tokens, undefined, 'ja')) {
      restored = update
    }
    // Stray pure-punct segs have no punctProbs because buildJaModelInputs skips them
    expect(restored[0]!.punctProbs).toBeUndefined()
    expect(restored[3]!.punctProbs).toBeUndefined()

    const viaTrack = segmentRestoredTrack(restored, 'ja')
    const viaDirectDp = segmentJapaneseWithDP(restored)
    expect(viaTrack).toEqual(viaDirectDp)
    expect(viaTrack.map((c) => c.text)).toEqual(['今日は、いい天気です。'])

    // Streaming-frontier guard: a trailing `…` followed by still-unrestored tail
    // tokens must stay with the tail rather than pulling untouched tokens into DP
    const partial = restored.slice(0, 4).concat(tokens.slice(4))
    const partialCues = segmentRestoredTrack(partial, 'ja')
    expect(partialCues.length).toBeGreaterThanOrEqual(2)
    expect(partialCues.map((c) => c.text).join('')).toContain('いい天気です')
  })

  it('leaves already-punctuated Japanese tracks untouched without invoking WASM', async () => {
    const punctuated: TimedToken[] = [
      { start: 0, end: 0.5, text: 'おはよう' },
      { start: 0.5, end: 0.6, text: '。' },
      { start: 1.0, end: 1.6, text: '今日は' },
      { start: 1.6, end: 2.2, text: '晴れです' },
      { start: 2.2, end: 2.3, text: '。' },
    ]
    let out: TimedToken[] = []
    for await (const update of restorePunctuation(punctuated, undefined, 'ja')) {
      out = update
    }
    expect(out).toEqual(punctuated)
    expect(out.every((t) => t.punctProbs === undefined)).toBe(true)
  })
})
