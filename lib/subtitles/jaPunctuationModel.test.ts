import { describe, expect, it } from 'vitest'
import type { PublicPath } from 'wxt/browser'
import {
  computeJaPauseBuckets,
  estimateJaSpokenDuration,
  estimateJaTrailingPause,
  JA_PUNCT_MODEL_VERSION,
  JaPunctuationModel,
} from './jaPunctuationModel'
import {
  PAUSE_MASK,
  type PauseInputToken,
  type TimedToken,
} from './PunctuationRestorationModel'
import { segmentRestoredTrack } from './dpSegmenter'
import { segmentJapaneseWithDP } from './dpSegmenterJa'
import { restorePunctuation } from './restorePunctuationInSubtitles'
import { convertYoutubeToStandardFormat } from './subtitle-utils'
import { UnigramTokenizer } from './unigramTokenizer'
import type { GetTimedtextResp } from './youtube-types'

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

  it('fixes Meohr67yfNk@62.9-77s real json3 1000ms hangover ("祝福の斧が燃えてるんだよ。") without orphan よ。', async () => {
    const resp: GetTimedtextResp = {
      events: [
        {
          tStartMs: 62880,
          dDurationMs: 4721,
          segs: [
            { utf8: '燃え' },
            { utf8: 'てる', tOffsetMs: 401 },
            { utf8: 'ん', tOffsetMs: 840 },
            { utf8: 'だ', tOffsetMs: 961 },
          ],
        },
        {
          tStartMs: 65160,
          dDurationMs: 8881,
          segs: [{ utf8: 'よ' }, { utf8: '祝福', tOffsetMs: 1000 }],
        },
        {
          tStartMs: 67600,
          dDurationMs: 6440,
          segs: [
            { utf8: 'の' },
            { utf8: '斧', tOffsetMs: 1000 },
            { utf8: 'が', tOffsetMs: 1760 },
            { utf8: '燃え', tOffsetMs: 2760 },
            { utf8: 'てる', tOffsetMs: 3199 },
            { utf8: 'ん', tOffsetMs: 3800 },
            { utf8: 'だ', tOffsetMs: 4159 },
          ],
        },
        {
          tStartMs: 75920,
          dDurationMs: 5559,
          segs: [
            { utf8: 'よ' },
            { utf8: 'いや', tOffsetMs: 1000 },
            { utf8: 'マジ', tOffsetMs: 1640 },
            { utf8: 'で', tOffsetMs: 1960 },
            { utf8: '早く', tOffsetMs: 2120 },
            { utf8: 'し', tOffsetMs: 2600 },
            { utf8: 'たい', tOffsetMs: 2680 },
          ],
        },
      ],
    }

    const tokens = convertYoutubeToStandardFormat(resp)
    const driftedYo = tokens.find((t) => t.text === 'よ' && t.start > 75)
    expect(driftedYo?.hangoverLen).toBe(1)

    // Pre-ONNX P0-a: fake 4.05s silence before drifted `よ` must be masked (PAUSE_MASK=0)
    const buckets = computeJaPauseBuckets(tokens)
    const daBeforeYoIdx = tokens.findIndex((t) => t.text === 'だ' && t.start > 70)
    expect(buckets[daBeforeYoIdx]).toBe(PAUSE_MASK)

    let restored: TimedToken[] = []
    for await (const update of restorePunctuation(tokens, undefined, 'ja')) {
      restored = update
    }
    const cues = segmentRestoredTrack(restored, 'ja')
    const texts = cues.map((c) => c.text)
    expect(texts).toContain('祝福の斧が燃えてるんだよ。')
    expect(texts.some((t) => t === 'よ。' || t === 'よ')).toBe(false)

    // UX refinement: re-anchored cue keeps comfortable ~450ms hold after `よ` (~72.4s),
    // neither stretching to the drifted 76.9s nor prematurely crushing below 72.3s.
    const axeCue = cues.find((c) => c.text === '祝福の斧が燃えてるんだよ。')!
    expect(axeCue.start).toBeCloseTo(66.16, 1)
    expect(axeCue.end).toBeGreaterThan(72.3)
    expect(axeCue.end).toBeLessThan(73.0)
  })

  it('prevents Layer B fake period on Meohr67yfNk@843s real json3 ("焦んなよ。")', async () => {
    const resp: GetTimedtextResp = {
      events: [
        {
          tStartMs: 842680,
          dDurationMs: 3760,
          segs: [
            { utf8: 'くう' },
            { utf8: '焦ん', tOffsetMs: 1000 },
            { utf8: 'な', tOffsetMs: 1519 },
          ],
        },
        {
          tStartMs: 850199,
          dDurationMs: 8440,
          segs: [
            { utf8: 'よ' },
            { utf8: '行く', tOffsetMs: 1000 },
            { utf8: 'よ', tOffsetMs: 1361 },
          ],
        },
      ],
    }

    const tokens = convertYoutubeToStandardFormat(resp)
    expect(tokens.find((t) => t.text === 'よ' && t.start > 850)?.hangoverLen).toBe(1)

    let restored: TimedToken[] = []
    for await (const update of restorePunctuation(tokens, undefined, 'ja')) {
      restored = update
    }
    const cues = segmentRestoredTrack(restored, 'ja')
    const texts = cues.map((c) => c.text)
    expect(texts.some((t) => t.includes('焦んなよ'))).toBe(true)
    expect(texts.some((t) => t.includes('焦んな。'))).toBe(false)
    expect(texts.some((t) => t === 'よ。')).toBe(false)
  })

  it('keeps Meohr67yfNk@159.7s raw json3 "やりたい" intact across raw 1.64s 1000ms-drift gap', async () => {
    const resp: GetTimedtextResp = {
      events: [
        {
          tStartMs: 159720,
          dDurationMs: 8239,
          segs: [
            { utf8: 'そう' },
            { utf8: '明日', tOffsetMs: 1000 },
            { utf8: 'も', tOffsetMs: 1320 },
            { utf8: 'やる', tOffsetMs: 1400 },
            { utf8: 'の', tOffsetMs: 1599 },
            { utf8: 'え', tOffsetMs: 1879 },
            { utf8: 'やり', tOffsetMs: 2159 },
          ],
        },
        {
          tStartMs: 163520,
          dDurationMs: 8080,
          segs: [
            { utf8: 'たい' },
            { utf8: 'え', tOffsetMs: 1000 },
            { utf8: 'もう', tOffsetMs: 1881 },
            { utf8: 'やり', tOffsetMs: 2000 },
            { utf8: 'たい', tOffsetMs: 2201 },
          ],
        },
      ],
    }

    const tokens = convertYoutubeToStandardFormat(resp)
    expect(tokens.find((t) => t.text === 'たい' && t.start === 163.52)?.hangoverLen).toBe(1)

    let restored: TimedToken[] = []
    for await (const update of restorePunctuation(tokens, undefined, 'ja')) {
      restored = update
    }
    const cues = segmentRestoredTrack(restored, 'ja')
    expect(cues.some((c) => c.text.includes('やりたい'))).toBe(true)
    expect(cues.some((c) => c.text.endsWith('やり'))).toBe(false)
    expect(cues.some((c) => c.text.startsWith('たい'))).toBe(false)
  })

  it('re-anchors 2-seg hangover ("んです。") on VFU8TIxBjFs@2330s real json3', async () => {
    const resp: GetTimedtextResp = {
      events: [
        {
          tStartMs: 2329240,
          dDurationMs: 9440,
          segs: [
            { utf8: 'ね' },
            { utf8: 'ま', tOffsetMs: 1000 },
            { utf8: 'ゲーム', tOffsetMs: 1079 },
            { utf8: 'システム', tOffsetMs: 1359 },
            { utf8: 'を', tOffsetMs: 1839 },
            { utf8: '毎回', tOffsetMs: 2040 },
            { utf8: '毎回', tOffsetMs: 2720 },
            { utf8: '作ん', tOffsetMs: 3040 },
            { utf8: 'ない', tOffsetMs: 3359 },
            { utf8: 'と', tOffsetMs: 3520 },
          ],
        },
        {
          tStartMs: 2332880,
          dDurationMs: 5800,
          segs: [
            { utf8: 'いけ' },
            { utf8: 'ない', tOffsetMs: 160 },
            { utf8: 'から', tOffsetMs: 479 },
            { utf8: 'もう', tOffsetMs: 1479 },
            { utf8: '疲れ', tOffsetMs: 2120 },
            { utf8: 'た', tOffsetMs: 2439 },
            { utf8: 'みたい', tOffsetMs: 2560 },
            { utf8: 'な', tOffsetMs: 2800 },
          ],
        },
        {
          tStartMs: 2342200,
          dDurationMs: 6040,
          segs: [
            { utf8: 'ん' },
            { utf8: 'です', tOffsetMs: 320 },
            { utf8: 'ゲーム', tOffsetMs: 1320 },
            { utf8: 'システム', tOffsetMs: 1639 },
            { utf8: 'ばっかり', tOffsetMs: 2040 },
          ],
        },
      ],
    }

    const tokens = convertYoutubeToStandardFormat(resp)
    expect(tokens.find((t) => t.text === 'ん' && t.start === 2342.2)?.hangoverLen).toBe(2)

    let restored: TimedToken[] = []
    for await (const update of restorePunctuation(tokens, undefined, 'ja')) {
      restored = update
    }
    const cues = segmentRestoredTrack(restored, 'ja')
    expect(cues.some((c) => c.text.includes('疲れたみたいなんです'))).toBe(true)
    expect(cues.some((c) => c.text === 'んです。' || c.text === 'です。')).toBe(false)
  })

  it('enforces P0-b pNone<0.85 silence gate and re-anchors sokuon ("言ってなかったっけ？") in DP', () => {
    // 1. P0-b: Non-hangover 2.5s silence with pNone=0.96 stays merged; low pNone still splits.
    const gatedTokens: TimedToken[] = [
      { start: 0.0, end: 0.4, text: '今日', punctProbs: [0.99, 0.01, 0, 0] },
      { start: 0.4, end: 0.6, text: 'は', punctProbs: [0.96, 0.03, 0.01, 0] },
      { start: 3.1, end: 3.6, text: '晴れ', punctProbs: [0.99, 0.01, 0, 0] },
      { start: 3.6, end: 4.0, text: 'です', punctProbs: [0.05, 0.05, 0.88, 0.02] },
      { start: 6.5, end: 7.0, text: '明日', punctProbs: [0.99, 0.01, 0, 0] },
      { start: 7.0, end: 7.2, text: 'も', punctProbs: [0.99, 0.01, 0, 0] },
      { start: 7.2, end: 7.6, text: '晴れ', punctProbs: [0.99, 0.01, 0, 0] },
      { start: 7.6, end: 8.0, text: 'です', punctProbs: [0.04, 0.04, 0.9, 0.02] },
    ]
    const gatedCues = segmentJapaneseWithDP(gatedTokens)
    expect(gatedCues.map((c) => c.text)).toEqual([
      '今日は晴れです。',
      '明日も晴れです。',
    ])

    // 2. Sokuon `っ` before 9.6s 1000ms-hangover `け？` must re-anchor instead of splitting after `っ`
    const sokuonTokens: TimedToken[] = [
      { start: 4539.8, end: 4541.72, text: '言って', punctProbs: [0.99, 0.01, 0, 0] },
      { start: 4541.72, end: 4542.2, text: 'なかったっ', punctProbs: [0.993, 0.005, 0.001, 0.001] },
      {
        start: 4551.8,
        end: 4552.8,
        text: 'け',
        hangoverLen: 1,
        punctProbs: [0.02, 0.01, 0.07, 0.9],
      },
      { start: 4552.8, end: 4553.4, text: 'そう', punctProbs: [0.05, 0.05, 0.88, 0.02] },
    ]
    const sokuonCues = segmentJapaneseWithDP(sokuonTokens)
    expect(sokuonCues[0]!.text).toBe('言ってなかったっけ？')
    expect(sokuonCues[0]!.end).toBeLessThan(4544.0)
  })
})
