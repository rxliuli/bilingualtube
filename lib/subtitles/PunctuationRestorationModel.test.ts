import { describe, expect, it } from 'vitest'
import type { PublicPath } from 'wxt/browser'
import {
  computeWordPauseBuckets,
  formatEnglishWordCase,
  isCensorToken,
  PAUSE_MASK,
  PAUSE_SILENCE,
  PAUSE_STAGE_BOUNDARY,
  PunctuationRestorationModel,
  type PauseInputToken,
  type TimedToken,
} from './PunctuationRestorationModel'
import { CENSOR_PIECE, WordPieceTokenizer } from './wordPieceTokenizer'
import { segmentEnglishWithDP } from './dpSegmenter'
import { restorePunctuation } from './restorePunctuationInSubtitles'
import {
  convertYoutubeToStandardFormat,
  isStageTagToken,
} from './subtitle-utils'
import type { GetTimedtextResp } from './youtube-types'

const VOCAB_PATH = '/en-punct/vocab.txt' satisfies PublicPath
const MODEL_PATH = '/en-punct/model.int8.onnx' satisfies PublicPath

async function loadTestModel() {
  const tokenizer = new WordPieceTokenizer()
  await tokenizer.load(VOCAB_PATH)
  const model = new PunctuationRestorationModel(tokenizer)
  await model.load(MODEL_PATH)
  return { tokenizer, model }
}

describe('WordPieceTokenizer & EnPunctModel', () => {
  it('matches Python WordPieceTokenizer output identically on tricky English words and [CENSOR]', async () => {
    const tokenizer = new WordPieceTokenizer()
    await tokenizer.load(VOCAB_PATH)
    expect(tokenizer.size).toBe(16000)
    expect(tokenizer.padId).toBe(0)
    expect(tokenizer.unkId).toBe(1)
    expect(tokenizer.clsId).toBe(2)
    expect(tokenizer.sepId).toBe(3)
    expect(tokenizer.censorId).toBe(4)

    expect(tokenizer.encodeWord(CENSOR_PIECE)).toEqual([4])
    expect(
      tokenizer.encodeWord("don't").map((id) => tokenizer.idToToken(id)),
    ).toEqual(['don', "'", 't'])
    expect(
      tokenizer.encodeWord("it'll").map((id) => tokenizer.idToToken(id)),
    ).toEqual(['it', "'", 'll'])
    expect(
      tokenizer.encodeWord("battle's").map((id) => tokenizer.idToToken(id)),
    ).toEqual(['battle', "'", 's'])
    expect(
      tokenizer.encodeWord('1%').map((id) => tokenizer.idToToken(id)),
    ).toEqual(['1', '%'])
    expect(
      tokenizer.encodeWord('Equestria').map((id) => tokenizer.idToToken(id)),
    ).toEqual(['e', '##quest', '##ria'])
    expect(
      tokenizer.encodeWord('Shirou').map((id) => tokenizer.idToToken(id)),
    ).toEqual(['shi', '##rou'])
    expect(
      tokenizer.encodeWord('café').map((id) => tokenizer.idToToken(id)),
    ).toEqual(['cafe'])
    expect(tokenizer.encodeWord('friendship').length).toBeLessThanOrEqual(3)
    expect(tokenizer.encodeWord('princess').length).toBeLessThanOrEqual(3)
  })

  it('treats YouTube profanity placeholders ([ __ ]) as speech censor tokens rather than stage tags', () => {
    expect(isCensorToken('[\u00a0__\u00a0]')).toBe(true)
    expect(isCensorToken('[ __ ]')).toBe(true)
    expect(isCensorToken('>> [\u00a0__\u00a0]')).toBe(true)
    expect(isCensorToken('＞＞ [\u00a0__\u00a0]')).toBe(true)
    expect(isCensorToken('[ __ ]。')).toBe(true)
    expect(isCensorToken('[\u00a0__\u00a0]、')).toBe(true)
    expect(isCensorToken('[ __ ]？')).toBe(true)
    expect(isCensorToken('[ __ ]！')).toBe(true)
    expect(isCensorToken('[Music]')).toBe(false)
    expect(isCensorToken('[泣き声]')).toBe(false)
    expect(isStageTagToken('[\u00a0__\u00a0]')).toBe(false)
    expect(isStageTagToken('[ __ ]')).toBe(false)
    expect(isStageTagToken('[ __ ]。')).toBe(false)
    expect(isStageTagToken('[Music]')).toBe(true)
    expect(isStageTagToken('[Applause]')).toBe(true)
    expect(isStageTagToken('[泣き声]')).toBe(true)
    expect(isStageTagToken('[叫び声]')).toBe(true)
    expect(isStageTagToken('[歌声]')).toBe(true)
    expect(isStageTagToken('＞＞ [音楽]')).toBe(true)
  })

  it('should restore punctuation accurately across sliding windows', async () => {
    const { model } = await loadTestModel()
    const words = `
      hey there how are you doing today i'm fine thanks
      this is a long text that will be split into multiple windows
      we are testing the sliding window approach for punctuation restoration
      the model can handle 256 tokens at a time
      so we need to split the input into smaller chunks
      each chunk will be processed separately
      and the results will be merged together
      the time stamps will be preserved throughout the process
      this is very important for subtitle generation
      or any other application that requires time alignment
      we can also simulate streaming recognition
      where new words arrive one by one in real time
      just like how speech recognition works
      the system will buffer the incoming words
      and process them in batches
      this makes the whole system very efficient
      and suitable for real time applications
      now lets see how well this works
    `
      .trim()
      .split(/\s+/)
    const tokens: PauseInputToken[] = words.map((word, index) => ({
      text: word,
      start: index * 0.25,
      end: index * 0.25 + 0.25,
    }))
    let r
    for await (const processed of model.annotate(tokens)) {
      r = processed
    }
    const rendered = model.renderAnnotatedTokens(r!)
    expect(rendered).include('.').include('?')
    expect(rendered).toMatch(/Hey there[.,!] How are you doing today\?/i)
  })

  it('handles profanity [ __ ] placeholders and pause boundaries cleanly with 1D DP', async () => {
    const { model } = await loadTestModel()
    // Real UBW Ep9 pattern: "Holy [ __ ]. I almost died."
    const holyTokens: PauseInputToken[] = [
      { start: 1028.6, end: 1029.2, text: 'holy' },
      { start: 1029.28, end: 1031.0, text: '[\u00a0__\u00a0]', isCensor: true },
      { start: 1031.0, end: 1031.3, text: 'i' },
      { start: 1031.3, end: 1031.7, text: 'almost' },
      { start: 1031.7, end: 1032.9, text: 'died' },
    ]
    let annotated = [] as TimedToken[]
    for await (const res of model.annotate(holyTokens)) {
      annotated = res
    }
    const cues = segmentEnglishWithDP(annotated)
    expect(cues.map((c) => c.text)).toEqual([
      'Holy [\u00a0__\u00a0].',
      'I almost died.',
    ])

    // Real MLP S1E1 pattern: "but you simply must stop reading those dusty old books"
    const dustyWords = [
      { start: 361.44, end: 361.68, text: 'but' },
      { start: 361.68, end: 361.92, text: 'you' },
      { start: 361.92, end: 362.48, text: 'simply' },
      { start: 362.48, end: 362.72, text: 'must' },
      { start: 362.72, end: 363.04, text: 'stop' },
      { start: 363.04, end: 363.36, text: 'reading' },
      { start: 363.36, end: 363.68, text: 'those' },
      { start: 363.68, end: 364.16, text: 'dusty' },
      { start: 364.16, end: 364.48, text: 'old' },
      { start: 364.48, end: 368.56, text: 'books' },
    ]
    for await (const res of model.annotate(dustyWords)) {
      annotated = res
    }
    const dustyCues = segmentEnglishWithDP(annotated)
    expect(dustyCues).toHaveLength(1)
    expect(dustyCues[0]!.text).toBe(
      'But you simply must stop reading those dusty old books.',
    )
  })

  it('never drops or duplicates tokens when windows shrink below overlap size', async () => {
    const { model } = await loadTestModel()
    model.setWindowConfig(28, 10)
    const words = Array.from(
      { length: 80 },
      (_, i) =>
        [
          'princess',
          'twilight',
          'sparkle',
          'alicorn',
          'amulet',
          'friendship',
          'magical',
          'wonderful',
        ][i % 8]!,
    )
    const tokens: PauseInputToken[] = words.map((word, index) => ({
      text: word,
      start: index * 0.4,
      end: index * 0.4 + 0.4,
    }))
    let r: TimedToken[] = []
    for await (const processed of model.annotate(tokens)) {
      r = processed
    }
    expect(r.length).toBe(tokens.length)
    expect(r.map((t) => t.text)).toEqual(words)
    expect(r.map((t) => t.start)).toEqual(tokens.map((t) => t.start))
  })

  it('keeps predictions aligned after multi-word tokens in the same window', async () => {
    const { model } = await loadTestModel()
    const tokens: PauseInputToken[] = [
      { start: 0, end: 0.3, text: 'hey' },
      { start: 0.3, end: 0.6, text: 'there' },
      { start: 0.6, end: 0.9, text: 'how' },
      { start: 0.9, end: 1.1, text: 'are' },
      { start: 1.1, end: 1.3, text: 'you' },
      { start: 1.3, end: 1.6, text: 'doing' },
      { start: 1.6, end: 2.6, text: 'today' },
      { start: 2.6, end: 2.9, text: 'where' },
      { start: 2.9, end: 3.1, text: 'are' },
      { start: 3.1, end: 3.3, text: 'you' },
      { start: 3.3, end: 3.8, text: 'going to' },
      { start: 3.8, end: 4.1, text: 'go' },
      { start: 4.1, end: 5.0, text: 'next' },
    ]
    let r
    for await (const processed of model.annotate(tokens)) {
      r = processed
    }
    expect(r!.length).toBe(tokens.length)
    expect(r![5]!.punctuation).toBe('')
    expect(r![6]!.punctuation).toBe('?')
    expect(r![11]!.punctuation).toBe('')
    expect(r![12]!.punctuation).toBe('?')
  })

  it('should not duplicate tail tokens across sliding windows', async () => {
    const { model } = await loadTestModel()
    const words = Array.from(
      { length: 600 },
      (_, i) => ['the', 'quick', 'brown', 'fox', 'jumps', 'over'][i % 6]!,
    )
    const tokens: PauseInputToken[] = words.map((word, index) => ({
      text: word,
      start: index * 0.3,
      end: index * 0.3 + 0.3,
    }))
    let r
    for await (const processed of model.annotate(tokens)) {
      r = processed
    }
    expect(r!.length).toBe(tokens.length)
    expect(r!.map((t) => t.text)).toEqual(words)
  })

  it('formats English sentence-start case without corrupting ordinals, units, accented starts, or camelCase brands', () => {
    expect(formatEnglishWordCase('73rd', true, false)).toBe('73rd')
    expect(formatEnglishWordCase('2nd', true, false)).toBe('2nd')
    expect(formatEnglishWordCase('24-hour', true, false)).toBe('24-hour')
    expect(formatEnglishWordCase('30s', true, false)).toBe('30s')
    expect(formatEnglishWordCase('3pm', true, false)).toBe('3pm')
    expect(formatEnglishWordCase('éclair', true, false)).toBe('Éclair')
    expect(formatEnglishWordCase('über', true, false)).toBe('Über')
    expect(formatEnglishWordCase('"hello', true, false)).toBe('"Hello')
    expect(formatEnglishWordCase('iPhone', true, false)).toBe('iPhone')
    expect(formatEnglishWordCase("i'ma", false, false)).toBe("I'ma")
    expect(formatEnglishWordCase("i'mma", false, false)).toBe("I'mma")
    expect(formatEnglishWordCase('"i', false, false)).toBe('"I')
    expect(formatEnglishWordCase('i"', false, false)).toBe('I"')
    expect(formatEnglishWordCase('[\u00a0__\u00a0]', true, true)).toBe(
      '[\u00a0__\u00a0]',
    )
  })

  it('masks fake long pauses before suspected YouTube hangover tokens in computeWordPauseBuckets', () => {
    const tokens: PauseInputToken[] = [
      { start: 10.0, end: 10.2, text: 'my' },
      { start: 14.2, end: 15.2, text: 'son', hangoverLen: 1 },
      { start: 15.2, end: 15.6, text: 'ryder' },
      { start: 16.0, end: 16.3, text: 'fell', hangoverLen: 1 }, // gap < 0.95s -> not masked
      { start: 16.5, end: 16.8, text: 'first', followedByStage: true },
      { start: 22.0, end: 23.0, text: 'next', hangoverLen: 1 },
    ]
    const buckets = computeWordPauseBuckets(tokens)
    expect(buckets[0]).toBe(PAUSE_MASK) // estPause=4.1s >= 0.95s with next.hangoverLen=1
    expect(buckets[1]).not.toBe(PAUSE_MASK)
    expect(buckets[2]).not.toBe(PAUSE_MASK) // estPause < 0.95s
    expect(buckets[4]).toBe(PAUSE_STAGE_BOUNDARY) // followedByStage takes priority

    // Without hangoverLen, a 4.1s gap still produces PAUSE_SILENCE
    const noHangover: PauseInputToken[] = [
      { start: 10.0, end: 10.2, text: 'my' },
      { start: 14.2, end: 15.2, text: 'son' },
    ]
    expect(computeWordPauseBuckets(noHangover)[0]).toBe(PAUSE_SILENCE)
  })

  it('re-anchors Had58sqZzKk@1420s 1000ms tail-word drift ("You are my son.") with comfortable display duration', async () => {
    const resp: GetTimedtextResp = {
      events: [
        {
          tStartMs: 1417559,
          dDurationMs: 5360,
          wWinId: 1,
          segs: [
            { utf8: 'love', acAsrConf: 0 },
            { utf8: ' wait', tOffsetMs: 600, acAsrConf: 0 },
            { utf8: ' what', tOffsetMs: 1000, acAsrConf: 0 },
            { utf8: ' with', tOffsetMs: 1441, acAsrConf: 0 },
            { utf8: ' tiger', tOffsetMs: 1681, acAsrConf: 0 },
            { utf8: ' mom', tOffsetMs: 2041, acAsrConf: 0 },
            { utf8: ' you', tOffsetMs: 2521, acAsrConf: 0 },
            { utf8: ' are', tOffsetMs: 2681, acAsrConf: 0 },
            { utf8: ' my', tOffsetMs: 3000, acAsrConf: 0 },
          ],
        },
        {
          tStartMs: 1424760,
          dDurationMs: 6720,
          wWinId: 1,
          segs: [
            { utf8: 'son', acAsrConf: 0 },
            { utf8: ' Ryder', tOffsetMs: 1000, acAsrConf: 0 },
            { utf8: ' fell', tOffsetMs: 1560, acAsrConf: 0 },
            { utf8: ' first', tOffsetMs: 2000, acAsrConf: 0 },
            { utf8: ' and', tOffsetMs: 2960, acAsrConf: 0 },
            { utf8: ' you', tOffsetMs: 3240, acAsrConf: 0 },
            { utf8: ' never', tOffsetMs: 3560, acAsrConf: 0 },
          ],
        },
        {
          tStartMs: 1428640,
          dDurationMs: 5080,
          wWinId: 1,
          segs: [
            { utf8: 'learned', acAsrConf: 0 },
            { utf8: ' her', tOffsetMs: 399, acAsrConf: 0 },
            { utf8: ' name', tOffsetMs: 680, acAsrConf: 0 },
          ],
        },
      ],
    }

    const tokens = convertYoutubeToStandardFormat(resp)
    const sonTok = tokens.find((t) => t.text === 'son')
    expect(sonTok?.hangoverLen).toBe(1)

    let restored = tokens
    for await (const processed of restorePunctuation(tokens)) {
      restored = processed
    }
    const cues = segmentEnglishWithDP(restored)
    const sonCue = cues.find((c) => c.text.includes('You are my son'))
    expect(sonCue).toBeDefined()
    expect(sonCue!.text).toBe('You are my son.')
    // Must not split off orphan "son." or stretch across the 4s silence,
    // and must keep a comfortable display duration (~1.2s, not crushed to 0.2s)
    expect(cues.some((c) => c.text.toLowerCase() === 'son.')).toBe(false)
    expect(sonCue!.start).toBeCloseTo(1420.08, 2)
    expect(sonCue!.end - sonCue!.start).toBeGreaterThanOrEqual(0.8)
    expect(sonCue!.end).toBeLessThan(1422.5)

    const ryderCue = cues.find((c) => c.text.includes('Ryder fell first'))
    expect(ryderCue).toBeDefined()
    expect(ryderCue!.start).toBeCloseTo(1425.76, 2)
  })

  it("strips wrapping quotes before ONNX inference while preserving display text on Had58sqZzKk \"us'\"", async () => {
    const resp: GetTimedtextResp = {
      events: [
        {
          tStartMs: 1790159,
          dDurationMs: 6081,
          wWinId: 1,
          segs: [
            { utf8: 'why', acAsrConf: 0 },
            { utf8: ' you', tOffsetMs: 1000, acAsrConf: 0 },
            { utf8: ' know', tOffsetMs: 1120, acAsrConf: 0 },
            { utf8: ' what', tOffsetMs: 1281, acAsrConf: 0 },
            { utf8: ' I', tOffsetMs: 1400, acAsrConf: 0 },
            { utf8: ' love', tOffsetMs: 1520, acAsrConf: 0 },
            { utf8: ' about', tOffsetMs: 1841, acAsrConf: 0 },
          ],
        },
        {
          tStartMs: 1793399,
          dDurationMs: 5481,
          wWinId: 1,
          segs: [
            { utf8: "us'", acAsrConf: 0 },
            { utf8: ' we', tOffsetMs: 1000, acAsrConf: 0 },
            { utf8: ' always', tOffsetMs: 1201, acAsrConf: 0 },
            { utf8: ' know', tOffsetMs: 1601, acAsrConf: 0 },
            { utf8: ' exactly', tOffsetMs: 2041, acAsrConf: 0 },
            { utf8: ' what', tOffsetMs: 2561, acAsrConf: 0 },
            { utf8: ' the', tOffsetMs: 2721, acAsrConf: 0 },
          ],
        },
        {
          tStartMs: 1796240,
          dDurationMs: 7240,
          wWinId: 1,
          segs: [
            { utf8: 'other', acAsrConf: 0 },
            { utf8: ' wants', tOffsetMs: 319, acAsrConf: 0 },
          ],
        },
      ],
    }

    const tokens = convertYoutubeToStandardFormat(resp)
    let restored = tokens
    for await (const processed of restorePunctuation(tokens)) {
      restored = processed
    }
    const usTok = restored.find((t) => t.rawText === "us'")
    expect(usTok).toBeDefined()
    // Without quote-stripping, ONNX read logits on `'` and predicted NONE=0.95;
    // stripping wrapping `'` restores strong terminal/question prediction.
    const pTerm = (usTok!.punctProbs?.[2] ?? 0) + (usTok!.punctProbs?.[3] ?? 0)
    expect(pTerm).toBeGreaterThan(0.7)

    const cues = segmentEnglishWithDP(restored)
    expect(cues.some((c) => c.text.includes("about us'?"))).toBe(true)
    expect(cues.some((c) => c.text.includes('We always know'))).toBe(true)
  })

  it('gates DP hardSilenceSec on pNone < 0.85 and splits valid sentence-final SOFT_NO_SPLIT_END_WORDS (F5c)', () => {
    // 1. P0-b: Non-hangover 3.5s dramatic mid-phrase pause with pNone >= 0.85
    // (including 0.85 <= pNone < 0.90, which must NOT fall through into
    // pauseBonusMediumSec) stays 1 intact cue.
    const dramaticHold: TimedToken[] = [
      { start: 0.0, end: 0.2, text: 'you', punctProbs: [0.99, 0.004, 0.004, 0.002] },
      { start: 0.2, end: 0.5, text: "can't", punctProbs: [0.99, 0.004, 0.004, 0.002] },
      { start: 0.5, end: 0.7, text: 'go', punctProbs: [0.99, 0.004, 0.004, 0.002] },
      { start: 0.7, end: 1.0, text: 'trace', punctProbs: [0.87, 0.05, 0.06, 0.02] },
      { start: 4.5, end: 5.0, text: 'on', punctProbs: [0.02, 0.02, 0.94, 0.02] },
    ]
    const holdCues = segmentEnglishWithDP(dramaticHold)
    expect(holdCues.map((c) => c.text)).toEqual(["You can't go trace on."])

    // 2. P1-a: Sentence ending on soft word ("with", pTerm=0.78) must NOT be merged into next sentence
    const softEnd: TimedToken[] = [
      { start: 0.0, end: 0.3, text: "it's", punctProbs: [0.99, 0.004, 0.004, 0.002] },
      { start: 0.3, end: 0.5, text: 'a', punctProbs: [0.99, 0.004, 0.004, 0.002] },
      { start: 0.5, end: 0.9, text: 'skill', punctProbs: [0.98, 0.01, 0.006, 0.004] },
      { start: 0.9, end: 1.2, text: "you're", punctProbs: [0.99, 0.004, 0.004, 0.002] },
      { start: 1.2, end: 1.6, text: 'born', punctProbs: [0.99, 0.004, 0.004, 0.002] },
      { start: 1.6, end: 2.0, text: 'with', punctProbs: [0.16, 0.06, 0.76, 0.02] },
      { start: 2.0, end: 2.4, text: 'curses', punctProbs: [0.99, 0.004, 0.004, 0.002] },
      { start: 2.4, end: 2.6, text: 'are', punctProbs: [0.99, 0.004, 0.004, 0.002] },
      { start: 2.6, end: 3.1, text: 'fake', punctProbs: [0.99, 0.004, 0.004, 0.002] },
      { start: 3.1, end: 3.6, text: 'magic', punctProbs: [0.02, 0.02, 0.94, 0.02] },
    ]
    const softCues = segmentEnglishWithDP(softEnd)
    expect(softCues.map((c) => c.text)).toEqual([
      "It's a skill you're born with.",
      'Curses are fake magic.',
    ])
  })
})
