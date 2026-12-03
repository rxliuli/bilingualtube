/**
 * Standalone BERT/ELECTRA WordPiece tokenizer with atomic `[CENSOR]` support.
 *
 * Implements the exact same normalization, basic punctuation split, and greedy
 * longest-match subword algorithm as `en-punct/model/tokenizer.py`.
 */

export const PAD_TOKEN = '[PAD]'
export const UNK_TOKEN = '[UNK]'
export const CLS_TOKEN = '[CLS]'
export const SEP_TOKEN = '[SEP]'
export const CENSOR_PIECE = '[CENSOR]'

const COMBINING_MARK_RE = /\p{Mn}/gu
const UNICODE_PUNCT_RE = /\p{P}/u

function isPunctuation(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0
  if (
    (cp >= 33 && cp <= 47) ||
    (cp >= 58 && cp <= 64) ||
    (cp >= 91 && cp <= 96) ||
    (cp >= 123 && cp <= 126)
  ) {
    return true
  }
  return UNICODE_PUNCT_RE.test(ch)
}

function stripAccents(text: string): string {
  return text.normalize('NFD').replace(COMBINING_MARK_RE, '')
}

/**
 * Split one whitespace word into BERT basic tokens (lowercased, accent-stripped,
 * split on punctuation), keeping `[CENSOR]` atomic.
 */
export function basicTokenizeWord(word: string): string[] {
  if (word === CENSOR_PIECE) {
    return [CENSOR_PIECE]
  }
  const cleaned = stripAccents(word.toLowerCase())
  const out: string[] = []
  let buf = ''
  for (const ch of cleaned) {
    if (/\s/.test(ch)) {
      if (buf) {
        out.push(buf)
        buf = ''
      }
    } else if (isPunctuation(ch)) {
      if (buf) {
        out.push(buf)
        buf = ''
      }
      out.push(ch)
    } else {
      buf += ch
    }
  }
  if (buf) {
    out.push(buf)
  }
  return out
}

export class WordPieceTokenizer {
  private vocab: Map<string, number> = new Map()
  private reverseVocab: string[] = []
  private maxInputCharsPerWord = 100

  padId = 0
  unkId = 1
  clsId = 2
  sepId = 3
  censorId = 4

  async load(vocabPath: string): Promise<void> {
    const response = await fetch(vocabPath)
    if (!response.ok) {
      throw new Error(`Failed to load vocab from ${vocabPath}: ${response.status}`)
    }
    const text = await response.text()
    this.loadFromText(text)
  }

  loadFromText(text: string): void {
    this.vocab.clear()
    const lines = text.split(/\r?\n/).filter((line) => line !== '')
    this.reverseVocab = lines
    for (let i = 0; i < lines.length; i++) {
      this.vocab.set(lines[i]!, i)
    }
    this.padId = this.vocab.get(PAD_TOKEN) ?? 0
    this.unkId = this.vocab.get(UNK_TOKEN) ?? 1
    this.clsId = this.vocab.get(CLS_TOKEN) ?? 2
    this.sepId = this.vocab.get(SEP_TOKEN) ?? 3
    this.censorId = this.vocab.get(CENSOR_PIECE) ?? 4
  }

  get size(): number {
    return this.reverseVocab.length
  }

  private wordpieceToken(token: string): number[] {
    if (token === CENSOR_PIECE) {
      return [this.censorId]
    }
    const exact = this.vocab.get(token)
    if (exact !== undefined) {
      return [exact]
    }
    if (token.length > this.maxInputCharsPerWord) {
      return [this.unkId]
    }

    const subIds: number[] = []
    let start = 0
    const n = token.length
    while (start < n) {
      let end = n
      let curId: number | undefined
      while (start < end) {
        let substr = token.slice(start, end)
        if (start > 0) {
          substr = '##' + substr
        }
        const tid = this.vocab.get(substr)
        if (tid !== undefined) {
          curId = tid
          break
        }
        end--
      }
      if (curId === undefined) {
        return [this.unkId]
      }
      subIds.push(curId)
      start = end
    }
    return subIds
  }

  encodeWord(word: string): number[] {
    if (word === CENSOR_PIECE) {
      return [this.censorId]
    }
    const pieces = basicTokenizeWord(word)
    if (pieces.length === 0) {
      return [this.unkId]
    }
    const ids: number[] = []
    for (const p of pieces) {
      const subIds = this.wordpieceToken(p)
      for (const id of subIds) {
        ids.push(id)
      }
    }
    return ids.length > 0 ? ids : [this.unkId]
  }

  idToToken(id: number): string {
    return this.reverseVocab[id] ?? UNK_TOKEN
  }
}
