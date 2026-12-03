/**
 * Standalone SentencePiece Unigram Viterbi tokenizer matching
 * `sbintuitions/modernbert-ja-30m` and `bilingualtube-punct/langs/ja/model/tokenizers.py`.
 *
 * - Zero dictionary / MeCab / Sudachi / Juman++ dependency
 * - `normalizer = None`
 * - `pre_tokenizer = Metaspace(replacement='▁', prepend_scheme='never', split=False)`
 * - `byte_fallback = True` (`<0x00>..<0xFF>` via UTF-8 bytes)
 * - Unicode code-point indexing (`Array.from`) for 100% parity with Python on
 *   surrogate pairs (emoji, CJK Extension B kanji, etc.)
 * - Atomic `[CENSOR]` support
 */

import { CENSOR_PIECE } from './wordPieceTokenizer'

const METASPACE = '▁'

const SPECIAL_TOKENS = new Set([
  '<unk>',
  '<s>',
  '</s>',
  '<pad>',
  '<sep>',
  '<mask>',
  '<cls>',
  CENSOR_PIECE,
])

function unescapePiece(raw: string): string {
  if (!raw.includes('\\')) {
    return raw
  }
  return raw
    .replaceAll('\\t', '\t')
    .replaceAll('\\n', '\n')
    .replaceAll('\\r', '\r')
    .replaceAll('\\\\', '\\')
}

const utf8Encoder = new TextEncoder()

export interface EncodedWithSpans {
  ids: number[]
  /** Code-point `[start, end)` spans in the input string for each emitted token id. */
  spans: Array<[number, number]>
}

export class UnigramTokenizer {
  private reverseVocab: string[] = []
  private scores: number[] = []
  private vocab: Map<string, number> = new Map()
  private pieceTable: Map<string, [number, number]> = new Map()
  private byteIds: number[] = new Array(256).fill(0)
  private maxPieceLen = 1
  private unkPenalty = -10.0

  unkId = 0
  bosId = 1
  eosId = 2
  padId = 3
  clsId = 1
  sepId = 2
  censorId = 7

  async load(vocabPath: string): Promise<void> {
    const response = await fetch(vocabPath)
    if (!response.ok) {
      throw new Error(
        `Failed to load Unigram vocab from ${vocabPath}: ${response.status}`,
      )
    }
    const text = await response.text()
    this.loadFromText(text)
  }

  loadFromText(text: string): void {
    const lines = text.split(/\r?\n/)
    const pieces: string[] = []
    const scores: number[] = []

    let headerCols: string[] | null = null
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx]!
      if (!line) continue
      const parts = line.split('\t')
      if (
        idx === 0 &&
        ['new_id', 'piece', 'token', 'id'].includes(parts[0]!.toLowerCase()) &&
        parts.some((c) => ['piece', 'score', 'orig_id'].includes(c.toLowerCase()))
      ) {
        headerCols = parts.map((c) => c.toLowerCase())
        continue
      }

      let piece: string
      let score: number
      if (headerCols !== null && parts.length >= headerCols.length) {
        const pieceIdx = headerCols.indexOf('piece')
        const scoreIdx = headerCols.indexOf('score')
        piece = unescapePiece(pieceIdx >= 0 ? parts[pieceIdx]! : parts[0]!)
        score = scoreIdx >= 0 ? Number(parts[scoreIdx]) : -10.0
      } else if (parts.length >= 4) {
        // 4-column training TSV: new_id \t orig_id \t piece \t score
        piece = unescapePiece(parts[2]!)
        score = Number(parts[3])
      } else if (parts.length === 3) {
        // 3-column TSV: piece \t score \t orig_id
        piece = unescapePiece(parts[0]!)
        score = Number(parts[1])
      } else if (parts.length === 2) {
        // Runtime 2-column TSV: piece \t score
        piece = unescapePiece(parts[0]!)
        score = Number(parts[1])
      } else {
        piece = unescapePiece(parts[0]!)
        score = -10.0
      }

      pieces.push(piece)
      scores.push(Number.isFinite(score) ? score : -10.0)
    }

    this.reverseVocab = pieces
    this.scores = scores
    this.vocab.clear()
    for (let i = 0; i < pieces.length; i++) {
      this.vocab.set(pieces[i]!, i)
    }

    this.unkId = this.vocab.get('<unk>') ?? 0
    this.bosId = this.vocab.get('<s>') ?? 1
    this.eosId = this.vocab.get('</s>') ?? 2
    this.padId = this.vocab.get('<pad>') ?? 3
    this.clsId = this.bosId
    this.sepId = this.eosId
    this.censorId = this.vocab.get(CENSOR_PIECE) ?? this.unkId

    this.byteIds = new Array(256)
    for (let b = 0; b < 256; b++) {
      const hex = b.toString(16).toUpperCase().padStart(2, '0')
      this.byteIds[b] = this.vocab.get(`<0x${hex}>`) ?? this.unkId
    }

    this.pieceTable.clear()
    let maxLen = 1
    let minScore = 0.0
    for (let tid = 0; tid < pieces.length; tid++) {
      const piece = pieces[tid]!
      const score = scores[tid]!
      if (!piece || SPECIAL_TOKENS.has(piece)) continue
      if (piece.length === 6 && piece.startsWith('<0x') && piece.endsWith('>')) {
        continue
      }
      if (piece.startsWith('<|') && piece.endsWith('|>')) {
        continue
      }
      this.pieceTable.set(piece, [tid, score])
      const cpLen = Array.from(piece).length
      if (cpLen > maxLen) maxLen = cpLen
      if (score < minScore) minScore = score
    }
    this.maxPieceLen = maxLen
    this.unkPenalty = minScore - 10.0
  }

  get size(): number {
    return this.reverseVocab.length
  }

  idToToken(id: number): string {
    return this.reverseVocab[id] ?? '<unk>'
  }

  private encodeByteFallback(ch: string): number[] {
    const raw = utf8Encoder.encode(ch)
    const ids: number[] = new Array(raw.length)
    for (let i = 0; i < raw.length; i++) {
      const bid = this.byteIds[raw[i]!]!
      if (bid === this.unkId) {
        return [this.unkId]
      }
      ids[i] = bid
    }
    return ids.length > 0 ? ids : [this.unkId]
  }

  /**
   * Run exact SentencePiece Unigram Viterbi over Unicode code points (no BOS/EOS).
   */
  encodeTextWithSpans(text: string): EncodedWithSpans {
    if (!text) {
      return { ids: [], spans: [] }
    }
    if (text === CENSOR_PIECE) {
      return { ids: [this.censorId], spans: [[0, Array.from(text).length]] }
    }

    // Metaspace(replacement='▁', prepend_scheme='never', split=False)
    const norm = text.replaceAll(' ', METASPACE)
    const chars = Array.from(norm)
    const n = chars.length
    if (n === 0) {
      return { ids: [], spans: [] }
    }

    const negInf = -1e30
    const dp = new Float64Array(n + 1).fill(negInf)
    const backPos = new Int32Array(n + 1)
    const backTid = new Int32Array(n + 1).fill(-1)
    dp[0] = 0.0

    const table = this.pieceTable
    const maxL = this.maxPieceLen
    const unkPen = this.unkPenalty

    for (let i = 0; i < n; i++) {
      const cur = dp[i]!
      if (cur <= negInf * 0.5) continue
      const lim = i + maxL < n ? i + maxL : n
      let foundSingle = false
      let sub = ''
      for (let j = i + 1; j <= lim; j++) {
        sub += chars[j - 1]!
        const hit = table.get(sub)
        if (hit !== undefined) {
          const cand = cur + hit[1]
          if (cand > dp[j]!) {
            dp[j] = cand
            backPos[j] = i
            backTid[j] = hit[0]
          }
          if (j === i + 1) {
            foundSingle = true
          }
        }
      }
      if (!foundSingle) {
        const cand = cur + unkPen
        if (cand > dp[i + 1]!) {
          dp[i + 1] = cand
          backPos[i + 1] = i
          backTid[i + 1] = -1
        }
      }
    }

    const revItems: Array<[number, number, number]> = []
    let pos = n
    while (pos > 0) {
      const prev = backPos[pos]!
      revItems.push([prev, pos, backTid[pos]!])
      pos = prev
    }
    revItems.reverse()

    const ids: number[] = []
    const spans: Array<[number, number]> = []
    for (const [cStart, cEnd, tid] of revItems) {
      if (tid >= 0) {
        ids.push(tid)
        spans.push([cStart, cEnd])
      } else {
        const ch = chars.slice(cStart, cEnd).join('')
        const bIds = this.encodeByteFallback(ch)
        for (const bid of bIds) {
          ids.push(bid)
          spans.push([cStart, cEnd])
        }
      }
    }

    return { ids, spans }
  }

  encodeSeg(seg: string): number[] {
    if (seg === CENSOR_PIECE) {
      return [this.censorId]
    }
    const { ids } = this.encodeTextWithSpans(seg)
    return ids.length > 0 ? ids : [this.unkId]
  }
}
