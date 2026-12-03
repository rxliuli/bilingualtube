import { describe, expect, it } from 'vitest'
import type { PublicPath } from 'wxt/browser'
import {
  isCensorToken,
  PunctuationRestorationModel,
  type PauseInputToken,
  type TimedToken,
} from './PunctuationRestorationModel'
import { CENSOR_PIECE, WordPieceTokenizer } from './wordPieceTokenizer'
import { segmentEnglishWithDP } from './dpSegmenter'
import { isStageTagToken } from './subtitle-utils'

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
})
