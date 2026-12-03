import { describe, expect, it } from 'vitest'
import type { PublicPath } from 'wxt/browser'
import { UnigramTokenizer } from './unigramTokenizer'
import { CENSOR_PIECE } from './wordPieceTokenizer'

const JA_VOCAB_PATH = '/ja-punct/vocab.tsv' satisfies PublicPath

// Exact golden vectors generated from `bilingualtube-punct/langs/ja/model/tokenizers.py`
// (`ModernBertUnigramTokenizer.from_tsv('public/ja-punct/vocab.tsv')`).
const PYTHON_GOLDEN_CASES: Array<{
  input: string
  ids: number[]
  tokens: string[]
}> = [
  { input: 'おはよう', ids: [4859], tokens: ['おはよう'] },
  {
    input: '今日はいい天気ですね',
    ids: [1153, 658, 3553, 650],
    tokens: ['今日は', 'いい', '天気', 'ですね'],
  },
  {
    input: '明日もやるの',
    ids: [14017, 1048, 277],
    tokens: ['明日も', 'やる', 'の'],
  },
  {
    input: '燃えてるんだ',
    ids: [4737, 656, 1060],
    tokens: ['燃え', 'てる', 'んだ'],
  },
  { input: 'こだわっ', ids: [14800, 447], tokens: ['こだわ', 'っ'] },
  {
    input: 'Hello world 2026',
    ids: [
      375, 306, 372, 372, 344, 234, 158, 137, 382, 344, 345, 372, 317, 234,
      158, 137, 270, 266, 270, 284,
    ],
    tokens: [
      'H',
      'e',
      'l',
      'l',
      'o',
      '<0xE2>',
      '<0x96>',
      '<0x81>',
      'w',
      'o',
      'r',
      'l',
      'd',
      '<0xE2>',
      '<0x96>',
      '<0x81>',
      '2',
      '0',
      '2',
      '6',
    ],
  },
  {
    input: 'AIと1.5倍のGPU',
    ids: [1090, 295, 268, 264, 278, 1819, 277, 13923, 398],
    tokens: ['AI', 'と', '1', '.', '5', '倍', 'の', 'GP', 'U'],
  },
  { input: CENSOR_PIECE, ids: [7], tokens: ['[CENSOR]'] },
  {
    input: '妲',
    ids: [237, 174, 186],
    tokens: ['<0xE5>', '<0xA6>', '<0xB2>'],
  },
  {
    input: '𠮷野家',
    ids: [248, 168, 182, 191, 1381, 961],
    tokens: ['<0xF0>', '<0xA0>', '<0xAE>', '<0xB7>', '野', '家'],
  },
  {
    input: '最高🔥です',
    ids: [1263, 248, 167, 156, 173, 628],
    tokens: ['最高', '<0xF0>', '<0x9F>', '<0x94>', '<0xA5>', 'です'],
  },
  {
    input: ' ',
    ids: [234, 158, 137],
    tokens: ['<0xE2>', '<0x96>', '<0x81>'],
  },
  {
    input: '　全角スペース',
    ids: [235, 136, 136, 1243, 2521, 4348],
    tokens: ['<0xE3>', '<0x80>', '<0x80>', '全', '角', 'スペース'],
  },
  {
    input: 'こんにちは 世界',
    ids: [972, 234, 158, 137, 753],
    tokens: ['こんにちは', '<0xE2>', '<0x96>', '<0x81>', '世界'],
  },
  {
    input: '褒めちぎられて伸びるタイプ',
    ids: [7352, 15710, 5416, 7564, 1533],
    tokens: ['褒め', 'ちぎ', 'られて', '伸びる', 'タイプ'],
  },
]

describe('UnigramTokenizer', () => {
  it('matches Python ModernBertUnigramTokenizer bit-for-bit on Japanese, Latin, [CENSOR], byte-fallback, and surrogate pairs', async () => {
    const tok = new UnigramTokenizer()
    await tok.load(JA_VOCAB_PATH)

    expect(tok.size).toBe(16000)
    expect(tok.unkId).toBe(0)
    expect(tok.bosId).toBe(1)
    expect(tok.eosId).toBe(2)
    expect(tok.padId).toBe(3)
    expect(tok.censorId).toBe(7)

    for (const tc of PYTHON_GOLDEN_CASES) {
      const ids = tok.encodeSeg(tc.input)
      expect(ids, `ids mismatch for ${JSON.stringify(tc.input)}`).toEqual(
        tc.ids,
      )
      expect(
        ids.map((id) => tok.idToToken(id)),
        `tokens mismatch for ${JSON.stringify(tc.input)}`,
      ).toEqual(tc.tokens)
    }
  })

  it('supports 2/3/4-column TSV formats with header detection and escaped pieces', () => {
    const tsv4 = [
      'new_id\torig_id\tpiece\tscore',
      '0\t0\t<unk>\t0.0',
      '1\t1\t<s>\t0.0',
      '2\t2\t</s>\t0.0',
      '3\t3\t<pad>\t0.0',
      '4\t-1\t[CENSOR]\t0.0',
      '5\t100\t今日\t-4.5',
      '6\t101\tは\t-2.0',
      '7\t102\ta\\\\b\t-5.0',
    ].join('\n')

    const tok = new UnigramTokenizer()
    tok.loadFromText(tsv4)
    expect(tok.size).toBe(8)
    expect(tok.censorId).toBe(4)
    expect(tok.encodeSeg('今日は')).toEqual([5, 6])
    expect(tok.encodeSeg('a\\b')).toEqual([7])
    expect(tok.encodeSeg('')).toEqual([0])
  })
})
