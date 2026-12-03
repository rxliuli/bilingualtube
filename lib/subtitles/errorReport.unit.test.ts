import { describe, expect, it } from 'vitest'
import {
  buildGitHubIssueUrl,
  buildSubtitleErrorReport,
  extractSubtitleReportContext,
  formatTimestamp,
  serializeReportJsonl,
} from './errorReport'
import type { SubtitleEntry } from '../store'

describe('subtitle error reporting', () => {
  const sampleSubtitle: SubtitleEntry = {
    videoId: 'F1c_bLRo7KI',
    lang: 'en',
    mode: 'en-punct',
    modelVersion: 'en-punct-v1',
    text: { events: [] },
    cues: [
      { start: 894.8, end: 897.3, text: 'And what was your divinity there, big guy?' },
      { start: 897.3, end: 900.5, text: "I'm gonna guess a b at the lowest." },
      { start: 900.5, end: 906.6, text: 'And now by my arithmetic that makes you royally [\u00a0__\u00a0] free.' },
      { start: 907.6, end: 909.6, text: "Yeah, that's not going to work." },
    ],
    tokens: [
      { start: 894.8, end: 895.0, text: 'And', rawText: 'and', predictedLabel: 0 },
      { start: 895.0, end: 895.2, text: 'what', rawText: 'what', predictedLabel: 0 },
      { start: 895.2, end: 895.4, text: 'was', rawText: 'was', predictedLabel: 0 },
      { start: 895.4, end: 895.6, text: 'your', rawText: 'your', predictedLabel: 0 },
      { start: 895.6, end: 896.0, text: 'divinity', rawText: 'divinity', predictedLabel: 0 },
      { start: 896.0, end: 896.3, text: 'there,', rawText: 'there', predictedLabel: 1 },
      { start: 896.3, end: 896.6, text: 'big', rawText: 'big', predictedLabel: 0 },
      { start: 896.6, end: 897.3, text: 'guy?', rawText: 'guy', predictedLabel: 3 },
      { start: 897.3, end: 897.4, text: "I'm", rawText: "i'm", predictedLabel: 0 },
      { start: 897.4, end: 897.7, text: 'gonna', rawText: 'gonna', predictedLabel: 0 },
      { start: 897.7, end: 898.2, text: 'guess', rawText: 'guess', predictedLabel: 0 },
      { start: 898.2, end: 898.9, text: 'a', rawText: 'a', predictedLabel: 0 },
      { start: 898.9, end: 899.1, text: 'b', rawText: 'b', predictedLabel: 0 },
      { start: 899.1, end: 899.3, text: 'at', rawText: 'at', predictedLabel: 0 },
      { start: 899.3, end: 899.4, text: 'the', rawText: 'the', predictedLabel: 0 },
      { start: 899.4, end: 900.5, text: 'lowest.', rawText: 'lowest', predictedLabel: 2 },
      { start: 900.5, end: 900.7, text: 'And', rawText: 'and', predictedLabel: 0 },
      { start: 900.7, end: 900.9, text: 'now', rawText: 'now', predictedLabel: 0 },
      { start: 900.9, end: 901.0, text: 'by', rawText: 'by', predictedLabel: 0 },
      { start: 901.0, end: 901.2, text: 'my', rawText: 'my', predictedLabel: 0 },
      { start: 901.2, end: 901.9, text: 'arithmetic', rawText: 'arithmetic', predictedLabel: 0 },
      { start: 901.9, end: 902.1, text: 'that', rawText: 'that', predictedLabel: 0 },
      { start: 902.1, end: 902.4, text: 'makes', rawText: 'makes', predictedLabel: 0 },
      { start: 902.4, end: 903.3, text: 'you', rawText: 'you', predictedLabel: 0 },
      { start: 903.3, end: 903.9, text: 'royally', rawText: 'royally', predictedLabel: 0 },
      { start: 903.9, end: 906.6, text: '[\u00a0__\u00a0]', rawText: '[\u00a0__\u00a0]', predictedLabel: 0, isCensor: true },
      { start: 906.6, end: 907.6, text: 'free.', rawText: 'free', predictedLabel: 2 },
      { start: 907.6, end: 908.1, text: 'Yeah,', rawText: 'yeah', predictedLabel: 1 },
      { start: 908.1, end: 908.4, text: "that's", rawText: "that's", predictedLabel: 0 },
      { start: 908.4, end: 908.6, text: 'not', rawText: 'not', predictedLabel: 0 },
      { start: 908.6, end: 908.8, text: 'going', rawText: 'going', predictedLabel: 0 },
      { start: 908.8, end: 909.0, text: 'to', rawText: 'to', predictedLabel: 0 },
      { start: 909.0, end: 909.6, text: 'work.', rawText: 'work', predictedLabel: 2 },
    ],
  }

  it('extracts surrounding context preserving [ __ ] profanity tokens and exact timestamps', () => {
    const ctx = extractSubtitleReportContext(sampleSubtitle, 903.5, 1)
    expect(ctx).not.toBeNull()
    expect(ctx!.videoId).toBe('F1c_bLRo7KI')
    expect(ctx!.modelVersion).toBe('en-punct-v1')
    expect(ctx!.cues).toHaveLength(3)
    const censorIdx = ctx!.tokens.findIndex((t) => t.text === '[\u00a0__\u00a0]')
    expect(censorIdx).toBeGreaterThan(0)
    expect(ctx!.tokens[censorIdx]!.t).toBe(903.9)
    expect(ctx!.predictedLabels[censorIdx]).toBe(0)
  })

  it('aligns user punctuation and linebreak edits to correctedLabels cleanly', () => {
    const ctx = extractSubtitleReportContext(sampleSubtitle, 903.5, 1)!
    const edited = [
      "I'm gonna guess a b at the lowest.",
      'And now by my arithmetic, that makes you royally [\u00a0__\u00a0].',
      'Free.',
      "Yeah, that's not going to work.",
    ].join('\n')

    const res = buildSubtitleErrorReport(ctx, edited, 'Split before free')
    expect(res.aligned).toBe(true)
    expect(res.textEdited).toBe(true)
    // arithmetic -> COMMA (1), [ __ ] -> PERIOD (2)
    expect(res.changedCount).toBe(2)
    const arithIdx = ctx.tokens.findIndex((t) => t.text === 'arithmetic')
    const censorIdx = ctx.tokens.findIndex((t) => t.text === '[\u00a0__\u00a0]')
    expect(res.report.correctedLabels?.[arithIdx]).toBe(1)
    expect(res.report.correctedLabels?.[censorIdx]).toBe(2)

    const jsonl = serializeReportJsonl(res.report)
    const parsed = JSON.parse(jsonl)
    expect(parsed.schemaVersion).toBe(1)
    expect(parsed.tokens.length).toBe(parsed.correctedLabels.length)

    const issueUrl = buildGitHubIssueUrl(res.report)
    expect(issueUrl).toContain('github.com/rxliuli/bilingualtube/issues/new')
    expect(issueUrl).toContain('F1c_bLRo7KI')
    expect(issueUrl).toContain('14%3A57')
    const body = new URL(issueUrl).searchParams.get('body')
    expect(body).toContain('### Corrected')
  })

  it('does not include the first token of the following cue when cues are flush (end === next.start)', () => {
    const flushSubtitle: SubtitleEntry = {
      videoId: 'B6oUohZnKIc',
      lang: 'en',
      mode: 'en-punct',
      modelVersion: 'en-punct-v1',
      text: { events: [] },
      cues: [
        { start: 10.0, end: 12.0, text: 'First sentence here.' },
        { start: 12.0, end: 14.0, text: 'Second sentence here.' },
        { start: 14.0, end: 16.0, text: 'Third sentence here.' },
      ],
      tokens: [
        { start: 10.0, end: 10.5, text: 'First', rawText: 'first', predictedLabel: 0 },
        { start: 10.5, end: 11.2, text: 'sentence', rawText: 'sentence', predictedLabel: 0 },
        { start: 11.2, end: 12.0, text: 'here.', rawText: 'here', predictedLabel: 2 },
        { start: 12.0, end: 12.6, text: 'Second', rawText: 'second', predictedLabel: 0 },
        { start: 12.6, end: 13.3, text: 'sentence', rawText: 'sentence', predictedLabel: 0 },
        { start: 13.3, end: 14.0, text: 'here.', rawText: 'here', predictedLabel: 2 },
        { start: 14.0, end: 14.6, text: 'Third', rawText: 'third', predictedLabel: 0 },
        { start: 14.6, end: 15.3, text: 'sentence', rawText: 'sentence', predictedLabel: 0 },
        { start: 15.3, end: 16.0, text: 'here.', rawText: 'here', predictedLabel: 2 },
      ],
    }
    const ctx = extractSubtitleReportContext(flushSubtitle, 10.5, 0)!
    expect(ctx.cues).toEqual(['First sentence here.'])
    expect(ctx.tokens.map((t) => t.text)).toEqual(['first', 'sentence', 'here'])
    const res = buildSubtitleErrorReport(ctx, 'First sentence here?')
    expect(res.aligned).toBe(true)
    expect(res.changedCount).toBe(1)
    expect(res.report.correctedLabels).toEqual([0, 0, 3])
  })

  it('allows description-only reports and free-form text edits without blocking submission', () => {
    const ctx = extractSubtitleReportContext(sampleSubtitle, 903.5, 1)!

    // Description-only (text untouched)
    const noteOnly = buildSubtitleErrorReport(
      ctx,
      ctx.cues.join('\n'),
      'Speaker switches right before free',
    )
    expect(noteOnly.aligned).toBe(true)
    expect(noteOnly.textEdited).toBe(false)
    expect(noteOnly.changedCount).toBe(0)
    expect(noteOnly.report.correctedLabels).toBeUndefined()
    expect(noteOnly.report.afterText).toBeUndefined()
    expect(noteOnly.report.note).toBe('Speaker switches right before free')
    const noteUrl = buildGitHubIssueUrl(noteOnly.report)
    const noteBody = new URL(noteUrl).searchParams.get('body')
    expect(noteBody).toContain('### Description')
    expect(noteBody).toContain('### Subtitles')

    // Free-form edit (e.g. words changed or broken bracket) still succeeds cleanly
    const freeForm = buildSubtitleErrorReport(
      ctx,
      'Missing almost all words.',
      'Rewrote freely',
    )
    expect(freeForm.aligned).toBe(false)
    expect(freeForm.textEdited).toBe(true)
    expect(freeForm.changedCount).toBe(0)
    expect(freeForm.report.correctedLabels).toBeUndefined()
    expect(freeForm.report.afterText).toBe('Missing almost all words.')
    const freeUrl = buildGitHubIssueUrl(freeForm.report)
    const freeBody = new URL(freeUrl).searchParams.get('body')
    expect(freeBody).toContain('### Suggested')
    expect(freeBody).toContain('### Context Data')
  })

  it('handles multi-word inline stage tags like [clears throat] and broken brackets gracefully', () => {
    const stageTagSubtitle: SubtitleEntry = {
      videoId: 'M3awI8i3h5I',
      lang: 'en',
      mode: 'sentences',
      text: { events: [] },
      cues: [
        { start: 1764.0, end: 1765.0, text: '>> Friends?' },
        { start: 1765.0, end: 1768.0, text: 'Actually, I So, what can I do you for?' },
        {
          start: 1768.0,
          end: 1773.0,
          text: '>> Well, [clears throat] I am in fact here to supervise preparations for the Summer Sun Celebration.',
        },
        { start: 1773.0, end: 1775.0, text: "And you're in charge of the food?" },
      ],
      tokens: [
        { start: 1764.0, end: 1765.0, text: '>> Friends?' },
        { start: 1765.0, end: 1766.0, text: 'Actually, I' },
        { start: 1766.0, end: 1768.0, text: 'So, what can I do you for?' },
        { start: 1768.0, end: 1768.5, text: '>> Well,' },
        { start: 1768.5, end: 1769.2, text: '[clears throat]' },
        {
          start: 1769.2,
          end: 1773.0,
          text: 'I am in fact here to supervise preparations for the Summer Sun Celebration.',
        },
        { start: 1773.0, end: 1775.0, text: "And you're in charge of the food?" },
      ],
    }

    const ctx = extractSubtitleReportContext(stageTagSubtitle, 1767.0, 2)!
    expect(ctx.modelVersion).toBe('sentences')
    expect(ctx.tokens).toHaveLength(31)

    // Pressing Enter after `I` stays aligned and produces correctedLabels
    const splitEdited = ctx.cues
      .join('\n')
      .replace('Actually, I So,', 'Actually, I\nSo,')
    const splitRes = buildSubtitleErrorReport(ctx, splitEdited)
    expect(splitRes.aligned).toBe(true)
    expect(splitRes.changedCount).toBe(1)
    expect(splitRes.report.correctedLabels?.[2]).toBe(2)

    // Accidentally deleting `]` from `[clears throat]` falls back cleanly without blocking
    const brokenBracket = ctx.cues
      .join('\n')
      .replace('[clears throat]', '[clears throat')
    const brokenRes = buildSubtitleErrorReport(ctx, brokenBracket, 'Split after I')
    expect(brokenRes.aligned).toBe(false)
    expect(brokenRes.report.afterText).toContain('[clears throat')
    expect(brokenRes.report.correctedLabels).toBeUndefined()
  })

  it('captures mid-line punctuation on [ __ ] censor tokens and standalone dash/symbol tokens cleanly', () => {
    const sub: SubtitleEntry = {
      videoId: 'APXxrWED67c',
      lang: 'en',
      mode: 'en-punct',
      modelVersion: 'en-punct-v1',
      text: { events: [] },
      cues: [
        { start: 10.0, end: 13.0, text: 'Wait — oh [\u00a0__\u00a0] really' },
        { start: 13.0, end: 15.0, text: 'Yes indeed.' },
      ],
      tokens: [
        { start: 10.0, end: 10.5, text: 'Wait', rawText: 'wait', predictedLabel: 0 },
        { start: 10.5, end: 10.7, text: '—', rawText: '—', predictedLabel: 0 },
        { start: 10.7, end: 11.2, text: 'oh', rawText: 'oh', predictedLabel: 0 },
        { start: 11.2, end: 12.0, text: '[\u00a0__\u00a0]', rawText: '[\u00a0__\u00a0]', predictedLabel: 0, isCensor: true },
        { start: 12.0, end: 13.0, text: 'really', rawText: 'really', predictedLabel: 0 },
        { start: 13.0, end: 13.8, text: 'Yes', rawText: 'yes', predictedLabel: 0 },
        { start: 13.8, end: 15.0, text: 'indeed.', rawText: 'indeed', predictedLabel: 2 },
      ],
    }

    const ctx = extractSubtitleReportContext(sub, 11.0, 1)!
    // Adding `?` right after `[ __ ]` in mid-line must be captured as label=3
    const qEdited = 'Wait — oh [\u00a0__\u00a0]? really\nYes indeed.'
    const qRes = buildSubtitleErrorReport(ctx, qEdited)
    expect(qRes.aligned).toBe(true)
    expect(qRes.changedCount).toBe(1)
    expect(qRes.report.correctedLabels?.[2]).toBe(3)

    // Merging the two cues by removing the newline must register as a boundary change
    const merged = buildSubtitleErrorReport(ctx, 'Wait — oh [\u00a0__\u00a0] really Yes indeed.')
    expect(merged.aligned).toBe(true)
    expect(merged.changedCount).toBe(1)
    expect(merged.report.correctedLabels).toEqual([0, 0, 0, 0, 0, 2])
  })

  it('supports ja-punct-v1 modelVersion fallback and Japanese ideographic comma (、) labels', () => {
    const jaSub: SubtitleEntry = {
      videoId: 'Meohr67yfNk',
      lang: 'ja',
      mode: 'ja-punct',
      text: { events: [] },
      cues: [
        { start: 159.7, end: 161.6, text: 'そう、 明日もやるの？' },
        { start: 161.6, end: 164.5, text: '＞＞ え、 やりたい。' },
      ],
      tokens: [
        { start: 159.7, end: 160.1, text: 'そう、', rawText: 'そう', predictedLabel: 1 },
        { start: 160.1, end: 161.6, text: '明日もやるの？', rawText: '明日もやるの', predictedLabel: 3 },
        { start: 161.6, end: 162.1, text: '＞＞ え、', rawText: '＞＞ え', predictedLabel: 1 },
        { start: 162.1, end: 164.5, text: 'やりたい。', rawText: 'やりたい', predictedLabel: 2 },
      ],
    }
    const ctx = extractSubtitleReportContext(jaSub, 160.5, 1)!
    expect(ctx.modelVersion).toBe('ja-punct-v1')
    expect(ctx.predictedLabels).toEqual([1, 3, 1, 2])

    // Changing `そう、` -> `そう。` and `やりたい。` -> `やりたい？` maps to PERIOD(2) and QUESTION(3)
    const edited = 'そう。 明日もやるの？\n＞＞ え、 やりたい？'
    const res = buildSubtitleErrorReport(ctx, edited)
    expect(res.aligned).toBe(true)
    expect(res.changedCount).toBe(2)
    expect(res.report.correctedLabels).toEqual([2, 3, 1, 3])
  })

  it('formats timestamps cleanly', () => {
    expect(formatTimestamp(65)).toBe('01:05')
    expect(formatTimestamp(3661)).toBe('1:01:01')
  })
})
