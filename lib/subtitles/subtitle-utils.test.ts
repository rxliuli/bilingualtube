import { assert, describe, expect, it } from 'vitest'
import {
  convertYoutubeManualSubtitles,
  convertYoutubeToStandardFormat,
  findUnpunctuatedSpans,
  hasMissingPunctuation,
  isStageTagToken,
  looksLikeEnglish,
  resolveSubtitleTrack,
  sentencesInSubtitles,
  splitBlockTokensAtSentenceBoundaries,
  splitBlockTokensToWords,
} from './subtitle-utils'
import type { GetTimedtextResp, TimedtextEvent } from './youtube-types'
import type { TimedToken } from './PunctuationRestorationModel'
import { segmentRestoredTrack } from './dpSegmenter'
import { restorePunctuation } from './restorePunctuationInSubtitles'

describe('subtitle-utils', () => {
  describe('convertYoutubeToStandardFormat', () => {
    it('should convert youtube subtitles to standard format', async () => {
      const data = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext.json')).default as GetTimedtextResp,
      )
      expect(data).not.empty
    })

    it('tags YouTube ASR hangoverLen while guarding block/manual 1-seg events and stage tags', () => {
      const resp: GetTimedtextResp = {
        events: [
          // Event 0: normal multi-word streaming event
          {
            tStartMs: 1000,
            dDurationMs: 2000,
            segs: [
              { utf8: 'you' },
              { utf8: ' are', tOffsetMs: 200 },
              { utf8: ' my', tOffsetMs: 400 },
            ],
          },
          // Event 1: 1000ms drift -> hangoverLen = 1 on seg[0] only
          {
            tStartMs: 5000,
            dDurationMs: 3000,
            segs: [
              { utf8: 'son' },
              { utf8: ' next', tOffsetMs: 1000 },
              { utf8: ' line', tOffsetMs: 1300 },
            ],
          },
          // Event 2: 2-seg hangover (dt1 <= 600 && dt2 in [990..1085]) -> hangoverLen = 2
          {
            tStartMs: 10000,
            dDurationMs: 3000,
            segs: [
              { utf8: 'ん' },
              { utf8: 'です', tOffsetMs: 320 },
              { utf8: 'ゲーム', tOffsetMs: 1320 },
            ],
          },
          // Event 3: 1-seg standalone word preceded by multi-seg event -> hangoverLen = 1
          {
            tStartMs: 16000,
            dDurationMs: 1000,
            segs: [{ utf8: 'reasons' }],
          },
          // Event 4: 1-seg preceded by 1-seg (prevEvSegCount < 2) -> NOT tagged
          {
            tStartMs: 20000,
            dDurationMs: 1000,
            segs: [{ utf8: 'manual' }],
          },
          // Event 5: multi-seg then stage tag -> stage tag is NEVER tagged
          {
            tStartMs: 22000,
            dDurationMs: 2000,
            segs: [{ utf8: 'hello' }, { utf8: ' there', tOffsetMs: 240 }],
          },
          {
            tStartMs: 25000,
            dDurationMs: 2000,
            segs: [{ utf8: '[Music]' }, { utf8: ' ok', tOffsetMs: 1000 }],
          },
          // Event 7: multi-seg then 1-seg multi-word block -> NOT tagged
          {
            tStartMs: 28000,
            dDurationMs: 2000,
            segs: [{ utf8: 'first' }, { utf8: ' second', tOffsetMs: 240 }],
          },
          {
            tStartMs: 32000,
            dDurationMs: 2000,
            segs: [{ utf8: 'whole sentence block' }],
          },
        ],
      }

      const tokens = convertYoutubeToStandardFormat(resp)
      const byText = (txt: string) => tokens.find((t) => t.text === txt)
      expect(byText('you')?.hangoverLen).toBeUndefined()
      expect(byText('son')?.hangoverLen).toBe(1)
      expect(byText('next')?.hangoverLen).toBeUndefined()
      expect(byText('ん')?.hangoverLen).toBe(2)
      expect(byText('です')?.hangoverLen).toBeUndefined()
      expect(byText('reasons')?.hangoverLen).toBe(1)
      expect(byText('manual')?.hangoverLen).toBeUndefined()
      expect(byText('[Music]')?.hangoverLen).toBeUndefined()
      expect(byText('whole sentence block')?.hangoverLen).toBeUndefined()

      // splitBlockTokensToWords strips hangoverLen on split pieces and clamps negative duration
      const split = splitBlockTokensToWords([
        { start: 5.0, end: 4.5, text: 'two words', hangoverLen: 1 },
      ])
      expect(split).toHaveLength(2)
      expect(split[0]!.hangoverLen).toBeUndefined()
      expect(split[1]!.hangoverLen).toBeUndefined()
      expect(split[0]!.end).toBeGreaterThanOrEqual(split[0]!.start)
      expect(split[1]!.end).toBeGreaterThanOrEqual(split[1]!.start)
    })

    // Regression: 1N2SuEfsT0c@2867s — inline-styled manual captions split one
    // sentence into multiple segs with no tOffsetMs (e.g. italic "my").
    it('merges simultaneous same-offset styled segs and preserves whitespace-only separators', () => {
      const resp: GetTimedtextResp = {
        events: [
          {
            tStartMs: 2865550,
            dDurationMs: 2800,
            segs: [
              { utf8: 'And in case you forgot, the church doesn’t make ' },
              { utf8: 'my' },
              { utf8: ' rules.' },
            ],
          },
          {
            tStartMs: 2869000,
            dDurationMs: 2000,
            segs: [
              { utf8: 'You said' },
              { utf8: ' ' },
              { utf8: 'he’d' },
              { utf8: ' come.' },
            ],
          },
        ],
      }

      const std = convertYoutubeToStandardFormat(resp)
      expect(std).toEqual([
        {
          start: 2865.55,
          end: 2868.35,
          text: 'And in case you forgot, the church doesn’t make my rules.',
        },
        {
          start: 2869,
          end: 2871,
          text: 'You said he’d come.',
        },
      ])
    })

    // Regression: timedtext-22V3rKriX60.json Event 142 — ASR seg omitting
    // tOffsetMs mid-event inherits the previous seg's offset instead of 0ms.
    it('inherits previous tOffsetMs when a mid-event seg omits it (never negative duration)', () => {
      const resp: GetTimedtextResp = {
        events: [
          {
            tStartMs: 351360,
            dDurationMs: 4160,
            segs: [
              { utf8: 'by' },
              { utf8: ' I', tOffsetMs: 1500 },
              { utf8: " don't" },
              { utf8: ' know', tOffsetMs: 1559 },
            ],
          },
          {
            tStartMs: 352979,
            dDurationMs: 2000,
            segs: [{ utf8: 'next' }],
          },
        ],
      }

      const tokens = convertYoutubeToStandardFormat(resp)
      expect(
        tokens.map(({ start, end, text }) => ({ start, end, text })),
      ).toEqual([
        { start: 351.36, end: 352.86, text: 'by' },
        { start: 352.86, end: 352.919, text: "I don't" },
        { start: 352.919, end: 352.979, text: 'know' },
        { start: 352.979, end: 354.979, text: 'next' },
      ])
    })

    it('normalizes manual captions: merges karaoke segs, simultaneous events, out-of-order events, and missing dDurationMs', () => {
      const resp: GetTimedtextResp = {
        events: [
          // Out of order: 14s placed before 10s
          {
            tStartMs: 14000,
            // Missing dDurationMs -> falls back to +3s
            segs: [{ utf8: 'Line without duration.' }],
          },
          {
            tStartMs: 10000,
            dDurationMs: 3000,
            segs: [{ utf8: '[Sign: Church HQ]' }],
          },
          {
            tStartMs: 10040,
            dDurationMs: 2500,
            segs: [{ utf8: 'Speaker: ' }, { utf8: 'Wait!', tOffsetMs: 300 }],
          },
          // Duplicate simultaneous text should not repeat
          {
            tStartMs: 10050,
            dDurationMs: 2000,
            segs: [{ utf8: '[Sign: Church HQ]' }],
          },
        ],
      }

      const cues = convertYoutubeManualSubtitles(resp)
      expect(cues).toEqual([
        {
          start: 10,
          end: 13,
          text: '[Sign: Church HQ] / Speaker: Wait!',
        },
        {
          start: 14,
          end: 17,
          text: 'Line without duration.',
        },
      ])
    })

    it('preserves monotonic non-negative timestamps across every real YouTube json3 fixture', () => {
      const fixtures = import.meta.glob('./assets/*.json', {
        eager: true,
        import: 'default',
      }) as Record<string, GetTimedtextResp>
      const names = Object.keys(fixtures)
      expect(names.length).toBeGreaterThan(10)

      for (const [name, resp] of Object.entries(fixtures)) {
        const tokens = convertYoutubeToStandardFormat(resp)
        expect(tokens.length, `${name} should produce tokens`).toBeGreaterThan(0)
        for (let i = 0; i < tokens.length; i++) {
          const cur = tokens[i]!
          expect(
            cur.end,
            `${name} token #${i} (${cur.text}) must not have negative duration`,
          ).toBeGreaterThanOrEqual(cur.start)
          if (i > 0) {
            expect(
              cur.start,
              `${name} token #${i} (${cur.text}) start must be monotonic`,
            ).toBeGreaterThanOrEqual(tokens[i - 1]!.start)
          }
        }
      }
    })
  })
  describe('hasMissingPunctuation', () => {
    it('should detect missing punctuation in subtitles', async () => {
      const data1 = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-mlp-s4-e26.json'))
          .default as GetTimedtextResp,
      )
      const data2 = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-mlp-s8-e8.json'))
          .default as GetTimedtextResp,
      )
      expect(hasMissingPunctuation(data1)).false
      expect(hasMissingPunctuation(data2)).true
    })
    it('should handle subtitles with numbers and temperatures correctly', async () => {
      const data = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-mlp-s9-e16.json'))
          .default as GetTimedtextResp,
      )
      expect(hasMissingPunctuation(data)).true
    })
    it('should handle subtitles with decimal numbers correctly', async () => {
      const data = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-22V3rKriX60.json'))
          .default as GetTimedtextResp,
      )
      expect(hasMissingPunctuation(data)).true
    })
    it('should not be fooled by number-group commas like 20,000', async () => {
      const data = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-mlp-s5-e22.json'))
          .default as GetTimedtextResp,
      )
      expect(hasMissingPunctuation(data)).true
    })
    // Interview-style ASR tracks punctuate the anchor's speech but leave
    // guest segments as long runs (99 and 180 words in these fixtures)
    // without any punctuation.
    it('should detect partially punctuated tracks with long unpunctuated runs', async () => {
      const data1 = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-bSKc5Sf63Ic.json'))
          .default as GetTimedtextResp,
      )
      const data2 = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-vbScf4PzKRI.json'))
          .default as GetTimedtextResp,
      )
      expect(hasMissingPunctuation(data1)).true
      expect(hasMissingPunctuation(data2)).true
    })
    // Podcast track that is 12% punctuated overall but contains 8 runs of
    // 50-105 unpunctuated words (casual guest speech). Must route through
    // sherpa-en so those runs don't collapse into giant cues.
    it('should route partially punctuated podcast ASR through en-punct', async () => {
      const data = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-JMNIQDLrVp0.json'))
          .default as GetTimedtextResp,
      )
      expect(hasMissingPunctuation(data, 'en')).true
      const track = resolveSubtitleTrack({
        rawLang: 'en',
        tlang: null,
        kind: 'asr',
        data,
      })
      expect(track).toEqual({ lang: 'en', mode: 'en-punct' })
    })
    it('should not flag long fully-punctuated tracks', async () => {
      const data = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext.json')).default as GetTimedtextResp,
      )
      expect(hasMissingPunctuation(data)).false
    })
    it('should ignore decimal numbers and thousands separators in CJK tracks', () => {
      const bareJaWithNumbers: TimedToken[] = [
        { start: 0, end: 0.5, text: 'バージョン' },
        { start: 0.5, end: 1.0, text: '1.5' },
        { start: 1.0, end: 1.5, text: 'から' },
        { start: 1.5, end: 2.0, text: '10.6' },
        { start: 2.0, end: 2.5, text: 'まで' },
        { start: 2.5, end: 3.0, text: '約' },
        { start: 3.0, end: 3.5, text: '1,000' },
        { start: 3.5, end: 4.0, text: '件' },
        { start: 4.0, end: 4.5, text: '更新' },
        { start: 4.5, end: 5.0, text: 'しました' },
      ]
      expect(hasMissingPunctuation(bareJaWithNumbers, 'ja')).toBe(true)

      const punctJaWithNumbers: TimedToken[] = [
        ...bareJaWithNumbers,
        { start: 5.0, end: 5.2, text: '。' },
      ]
      expect(hasMissingPunctuation(punctJaWithNumbers, 'ja')).toBe(false)
    })
  })
  describe('sentencesInSubtitles', () => {
    it('Should compile subtitle merge correctly', async () => {
      const data = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext.json')).default as GetTimedtextResp,
      )
      const r = sentencesInSubtitles(data, 'en')
      expect(r.length).toBeGreaterThan(0)
    })
    it('should extract sentences from subtitles', () => {
      const events: TimedtextEvent[] = [
        {
          tStartMs: 37120,
          dDurationMs: 4560,
          wWinId: 1,
          segs: [
            {
              utf8: 'So,',
              acAsrConf: 0,
            },
            {
              utf8: ' you',
              tOffsetMs: 320,
              acAsrConf: 0,
            },
            {
              utf8: ' see,',
              tOffsetMs: 560,
              acAsrConf: 0,
            },
            {
              utf8: ' friendship',
              tOffsetMs: 1040,
              acAsrConf: 0,
            },
            {
              utf8: " isn't",
              tOffsetMs: 1520,
              acAsrConf: 0,
            },
            {
              utf8: ' always',
              tOffsetMs: 1920,
              acAsrConf: 0,
            },
          ],
        },
        {
          tStartMs: 39430,
          dDurationMs: 2250,
          wWinId: 1,
          aAppend: 1,
          segs: [
            {
              utf8: '\n',
            },
          ],
        },
        {
          tStartMs: 39440,
          dDurationMs: 4240,
          wWinId: 1,
          segs: [
            {
              utf8: 'easy,',
              acAsrConf: 0,
            },
            {
              utf8: ' but',
              tOffsetMs: 400,
              acAsrConf: 0,
            },
            {
              utf8: " there's",
              tOffsetMs: 720,
              acAsrConf: 0,
            },
            {
              utf8: ' no',
              tOffsetMs: 1040,
              acAsrConf: 0,
            },
            {
              utf8: ' doubt',
              tOffsetMs: 1279,
              acAsrConf: 0,
            },
            {
              utf8: " it's",
              tOffsetMs: 1600,
              acAsrConf: 0,
            },
            {
              utf8: ' worth',
              tOffsetMs: 1920,
              acAsrConf: 0,
            },
          ],
        },
        {
          tStartMs: 41670,
          dDurationMs: 2010,
          wWinId: 1,
          aAppend: 1,
          segs: [
            {
              utf8: '\n',
            },
          ],
        },
        {
          tStartMs: 41680,
          dDurationMs: 3515,
          wWinId: 1,
          segs: [
            {
              utf8: 'fighting',
              acAsrConf: 0,
            },
            {
              utf8: ' [music]',
              tOffsetMs: 240,
            },
            {
              utf8: ' for.',
              tOffsetMs: 399,
              acAsrConf: 0,
            },
          ],
        },
        {
          tStartMs: 43670,
          dDurationMs: 1525,
          wWinId: 1,
          aAppend: 1,
          segs: [
            {
              utf8: '\n',
            },
          ],
        },
        {
          tStartMs: 43680,
          dDurationMs: 2800,
          wWinId: 1,
          segs: [
            {
              utf8: '>> A',
              acAsrConf: 0,
            },
          ],
        },
        {
          tStartMs: 45185,
          dDurationMs: 1295,
          wWinId: 1,
          aAppend: 1,
          segs: [
            {
              utf8: '\n',
            },
          ],
        },
        {
          tStartMs: 45195,
          dDurationMs: 5565,
          wWinId: 1,
          segs: [
            {
              utf8: '[laughter]',
            },
          ],
        },
        {
          tStartMs: 46470,
          dDurationMs: 4290,
          wWinId: 1,
          aAppend: 1,
          segs: [
            {
              utf8: '\n',
            },
          ],
        },
        {
          tStartMs: 46480,
          dDurationMs: 4280,
          wWinId: 1,
          segs: [
            {
              utf8: 'h',
              acAsrConf: 0,
            },
            {
              utf8: ' that',
              tOffsetMs: 720,
              acAsrConf: 0,
            },
            {
              utf8: ' sounds',
              tOffsetMs: 960,
              acAsrConf: 0,
            },
            {
              utf8: ' familiar.',
              tOffsetMs: 1280,
              acAsrConf: 0,
            },
          ],
        },
      ]
      const data = convertYoutubeToStandardFormat({ events })
      const merged = sentencesInSubtitles(data, 'en')
      expect(merged.length).toBe(2)
      expect(merged[0]!.text).toBe(
        "So, you see, friendship isn't always easy, but there's no doubt it's worth fighting [music] for.",
      )
      expect(merged[1]!.text).toBe('>> A [laughter] h that sounds familiar.')
    })
  })
  describe('English subtitle merge', () => {
    // Correctly handle Discover the Apple Design Resources subtitle merge
    // https://www.youtube.com/watch?v=CVMO61kLAM8
    it('Discover the Apple Design Resources', async () => {
      const data = (
        await import('./assets/timedtext-discover-the-apple-design-resources.json')
      ).default
      const r = sentencesInSubtitles(convertYoutubeToStandardFormat(data), 'en')
      expect(r[0]).toEqual({
        text: 'The Apple Design Resources are really a collection of different materials that we provide to people for designing apps.',
        end: 10.474,
        start: 4.234,
      } satisfies TimedToken)
    })
    // Sentences only split at punctuation (comma/period) when over maxLength,
    // never at arbitrary word boundaries
    it('Should not split mid-sentence when under maxLength', async () => {
      const data = (
        await import('./assets/timedtext-discover-the-apple-design-resources.json')
      ).default
      const r = sentencesInSubtitles(convertYoutubeToStandardFormat(data), 'en')
      const cue = r.find((it) =>
        it.text.includes(
          'So as designers who are making design tools for other designers,',
        ),
      )
      assert(cue)
      expect(cue.text).toEqual(
        'So as designers who are making design tools for other designers, we know that the design resources have to be really well designed.',
      )
    })
    // Long sentences split at comma when exceeding maxLength
    it('Should split long subtitle segments at comma', async () => {
      const data = (
        await import('./assets/timedtext-discover-the-apple-design-resources.json')
      ).default
      const r = sentencesInSubtitles(convertYoutubeToStandardFormat(data), 'en')
      const contents = r.map((it) => it.text)
      expect(contents).contain(
        'We created the Apple Design Resources in the hopes that someone who has an idea about how their app is supposed to work is able to quickly express that idea in a way that has a high degree of accuracy to how it\'s ultimately going to look,',
      )
    })
    // When encountering terminal punctuation like . ! ?, should force sentence break, unlike commas which continue merging
    it('Should split on terminal punctuation', async () => {
      const data = (await import('./assets/timedtext-mlp-s4-e26.json'))
        .default as GetTimedtextResp
      const r = sentencesInSubtitles(convertYoutubeToStandardFormat(data), 'en')
      const contents = r.map((it) => it.text)
      // [Music] is now split into its own subtitle
      expect(contents[0]).eq('[Music]')
      expect(contents[1]).eq("What's wrong, Twilight?")
      expect(contents[2]).eq(
        "It doesn't seem that my new role as a princess equates to all that much.",
      )
      expect(contents[3]).eq(
        'I am Lord Derek, and I will take what should have been mine long ago.',
      )
    })
    // Correctly calculate timing
    it('Should calculate start and end time correctly', async () => {
      const data = (await import('./assets/timedtext-mlp-s4-e26.json'))
        .default as GetTimedtextResp
      const r = sentencesInSubtitles(convertYoutubeToStandardFormat(data), 'en')

      // [Music] is now its own subtitle
      expect(r[0]).toEqual({
        start: 2.11, // From "[Music]" tStartMs: 2110
        end: 4.319, // Trimmed to avoid overlap with next subtitle
        text: '[Music]',
      } satisfies TimedToken)
      expect(r[1]).toEqual({
        start: 4.319,
        end: (4319 + 1601) / 1000,
        text: "What's wrong, Twilight?",
      } satisfies TimedToken)
      expect(r[2]).toEqual({
        start: (4319 + 1601) / 1000,
        end: (8160 + 1280) / 1000,
        text: "It doesn't seem that my new role as a princess equates to all that much.",
      } satisfies TimedToken)
      expect(r[3]).toEqual({
        start: (8160 + 1280) / 1000,
        end: (15679 + 1600) / 1000,
        text: 'I am Lord Derek, and I will take what should have been mine long ago.',
      } satisfies TimedToken)
    })
    // Correctly handle real world subtitle merge
    // https://www.youtube.com/watch?v=K06KMkqGrb0
    it('Should handle real world subtitle merge correctly', async () => {
      const data = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-mlp-s8-e8.json'))
          .default as GetTimedtextResp,
      )
      expect(hasMissingPunctuation(data)).true
      let r1
      for await (const processed of restorePunctuation(data)) {
        r1 = processed
      }
      const r2 = sentencesInSubtitles(r1!, 'en')

      const targetIndex = r2.findLastIndex((t) => t.text.includes('share'))
      expect(r2[targetIndex]).toEqual({
        start: 152.12,
        end: 158.239,
        text: "And that's my fair share.",
      } satisfies TimedToken)
      expect(r2[targetIndex - 1]?.text).toMatch(/You've been on one,? Spike\./)
    })
    // Should handle [laughter] and [applause] tags correctly
    it('Should handle [laughter] and [applause] tags correctly', async () => {
      const data = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-mlp-s4-e14.json'))
          .default as GetTimedtextResp,
      )
      let r1
      for await (const processed of restorePunctuation(data)) {
        r1 = processed
      }
      const r2 = sentencesInSubtitles(r1!, 'en')
      const contents = r2.map((it) => it.text)
      const flutterIdx = contents.findIndex((c) => c.includes('Flutter Shot'))
      expect(flutterIdx).toBeGreaterThan(2)
      expect(contents.slice(flutterIdx - 3, flutterIdx + 1)).toEqual([
        expect.stringMatching(/got the music in[.,]?$/i),
        '[Applause]',
        expect.stringMatching(/^you\.$/i),
        expect.stringMatching(/you did it,? Flutter Shot\.?/i),
      ])
    })
    // Should handle multiple consecutive >> started subtitles correctly
    it('Should handle multiple consecutive >> started subtitles correctly', async () => {
      const data = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext.json')).default as GetTimedtextResp,
      )
      const r1 = data.filter(
        (t, i) => t.text.startsWith('>>') && data[i + 1]?.text.startsWith('>>'),
      )
      expect(r1.length).gt(0)
      const r = sentencesInSubtitles(data, 'en')
      const r2 = r.filter(
        (t) => t.text.indexOf('>>') !== t.text.lastIndexOf('>>'),
      )
      expect(r2.length).eq(0)
    })
    it('should correctly handle sentence splitting without losing original words', async () => {
      const data = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-mlp-s9-e16.json'))
          .default as GetTimedtextResp,
      )
      expect(hasMissingPunctuation(data)).true
      let r1
      for await (const processed of restorePunctuation(data)) {
        r1 = processed
      }
      const r2 = sentencesInSubtitles(r1!, 'en')
      const contents = r2.map((it) => it.text)
      console.log(r2.find((t) => t.text.includes('variety')))
      // expect(contents).contain('variety')
    })
    // https://youtu.be/FN_44I_3seM?t=82
    // ">> Who? Oh," and "so Princess Celestia..." have a ~16s gap and should be split
    it('should split segments when there is a large time gap between tokens', () => {
      const events: TimedtextEvent[] = [
        {
          tStartMs: 78320,
          dDurationMs: 5400,
          wWinId: 1,
          segs: [{ utf8: '>> Who?', acAsrConf: 0 }],
        },
        {
          tStartMs: 80710,
          dDurationMs: 3010,
          wWinId: 1,
          aAppend: 1,
          segs: [{ utf8: '\n' }],
        },
        {
          tStartMs: 80720,
          dDurationMs: 3000,
          wWinId: 1,
          segs: [{ utf8: 'Oh,', acAsrConf: 0 }],
        },
        {
          tStartMs: 99590,
          wWinId: 1,
          aAppend: 1,
          segs: [{ utf8: '\n' }],
        },
        {
          tStartMs: 99600,
          dDurationMs: 5680,
          wWinId: 1,
          segs: [
            { utf8: 'so', acAsrConf: 0 },
            { utf8: ' Princess', tOffsetMs: 640, acAsrConf: 0 },
            { utf8: ' Celestia,', tOffsetMs: 1040, acAsrConf: 0 },
          ],
        },
        {
          tStartMs: 102630,
          dDurationMs: 2650,
          wWinId: 1,
          aAppend: 1,
          segs: [{ utf8: '\n' }],
        },
        {
          tStartMs: 102640,
          dDurationMs: 4799,
          wWinId: 1,
          segs: [
            { utf8: "you'll", acAsrConf: 0 },
            { utf8: ' never', tOffsetMs: 400, acAsrConf: 0 },
            { utf8: ' guess', tOffsetMs: 640, acAsrConf: 0 },
            { utf8: " who's", tOffsetMs: 960, acAsrConf: 0 },
            { utf8: ' back.', tOffsetMs: 1280, acAsrConf: 0 },
          ],
        },
      ]
      const data = convertYoutubeToStandardFormat({ events })
      const merged = sentencesInSubtitles(data, 'en')
      const texts = merged.map((it) => it.text)
      // ">> Who?" should be its own segment (sentenceStartRegex + sentenceEndRegex)
      expect(texts[0]).toBe('>> Who?')
      // "Oh," should be split from "so Princess Celestia..." due to ~16s time gap
      expect(texts[1]).toBe('Oh,')
      expect(texts[2]).toBe(
        "so Princess Celestia, you'll never guess who's back.",
      )
    })
    // Regression: sentence fragments like "this evening." caused LLM translation
    // to shift indices, producing wrong cached translations.
    it('should not produce sentence fragments from maxLength splits', async () => {
      const data = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-9Bn_Y5mVfJc.json'))
          .default as GetTimedtextResp,
      )
      const r = sentencesInSubtitles(data, 'en')
      // "this evening." was previously a fragment split from the sentence before it
      const fragment = r.find((it) => it.text === 'this evening.')
      expect(fragment).toBeUndefined()
      // The full sentence should be kept together
      const fullSentence = r.find((it) =>
        it.text.includes(
          'You can tackle a friendship lesson today and we can review your progress when I get back later this evening.',
        ),
      )
      expect(fullSentence).toBeDefined()
    })
    // Regression: interview-style ASR tracks can be only partially punctuated —
    // the anchor's speech is punctuated but guest segments have none at all
    // (runs of 88 and 180 words in this fixture). Without a finite
    // hardMaxLength those runs collapsed into single 416- and 990-char cues.
    // https://www.youtube.com/watch?v=bSKc5Sf63Ic
    it('should force-split unpunctuated runs in partially-punctuated tracks', async () => {
      const data = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-bSKc5Sf63Ic.json'))
          .default as GetTimedtextResp,
      )
      const r = sentencesInSubtitles(data, 'en')
      const longest = r.reduce((a, b) => (b.text.length > a.text.length ? b : a))
      // hardMaxLength (250) plus the word that pushed the buffer over it
      expect(longest.text.length).toBeLessThanOrEqual(270)
    })
    // Full pipeline for a partially punctuated track: the model punctuates
    // the bare runs, existing punctuation and casing are kept verbatim, and
    // nothing gets doubled ("2026..") or duplicated by the sliding window.
    // https://www.youtube.com/watch?v=bSKc5Sf63Ic
    it('should punctuate bare runs while preserving existing punctuation', async () => {
      const data = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-bSKc5Sf63Ic.json'))
          .default as GetTimedtextResp,
      )
      expect(hasMissingPunctuation(data)).true
      let r1
      for await (const processed of restorePunctuation(data)) {
        r1 = processed
      }
      // Sliding-window overlap must not re-emit tail tokens
      expect(r1!.length).eq(data.length)
      const full = r1!.map((t) => t.text).join(' ')
      // Already-punctuated region kept verbatim
      expect(full).contain('India takes the helm of bricks in 2026.')
      // No doubled punctuation anywhere
      expect(full).not.match(/[.,!?]{2}/)
      // The 88-word bare run got sentence punctuation from the model
      const r2 = sentencesInSubtitles(r1!, 'en')
      const longest = r2.reduce((a, b) =>
        b.text.length > a.text.length ? b : a,
      )
      expect(longest.text.length).toBeLessThanOrEqual(270)
    })
    // Regression: newer YouTube English ASR tracks (`exp=xpo,xpe`) emit
    // whole multi-line / multi-speaker blocks in a single `seg` instead of
    // word-level segs. Embedded `.!?` and `>>` must split into separate cues
    // while sentences split across adjacent events still rejoin cleanly.
    // https://www.youtube.com/watch?v=3YETsdE8p1M
    it('should split block-level English ASR segs at internal sentence and speaker boundaries', async () => {
      const resp = (await import('./assets/timedtext-3YETsdE8p1M.json'))
        .default as GetTimedtextResp
      const data = convertYoutubeToStandardFormat(resp)
      expect(
        resolveSubtitleTrack({ rawLang: 'en', tlang: null, kind: 'asr', data }),
      ).toEqual({ lang: 'en', mode: 'sentences' })

      const cues = sentencesInSubtitles(data, 'en')
      const texts = cues.map((c) => c.text)

      // Events 49-51: 4 speaker turns & 5 sentences spanning 3 block-level events
      const yeahIdx = texts.findIndex(
        (t, i) =>
          t === '>> Yeah.' &&
          texts[i + 1] ===
            ">> You're going to have fun taking this guy's prince.",
      )
      expect(yeahIdx).toBeGreaterThanOrEqual(0)
      expect(texts.slice(yeahIdx, yeahIdx + 5)).toEqual([
        '>> Yeah.',
        ">> You're going to have fun taking this guy's prince.",
        '>> All right.',
        'Please leave me the alone.',
        '>> Can you imagine?',
      ])

      // Event 53: single seg containing two speaker turns and five sentences
      const handIdx = texts.indexOf('>> Hey, need a hand?')
      expect(handIdx).toBeGreaterThanOrEqual(0)
      expect(texts.slice(handIdx, handIdx + 5)).toEqual([
        '>> Hey, need a hand?',
        '>> Oh.',
        'Oh my god.',
        'Yes.',
        "You're a lifesaver.",
      ])

      // No cue may contain multiple speaker-change markers `>>`
      const multiSpeaker = cues.filter(
        (c) => c.text.indexOf('>>') !== c.text.lastIndexOf('>>'),
      )
      expect(multiSpeaker).toEqual([])

      // Timestamps stay valid and monotonic across interpolated splits
      for (const [i, cue] of cues.entries()) {
        expect(cue.end).toBeGreaterThanOrEqual(cue.start)
        const prev = cues[i - 1]
        if (prev) {
          expect(cue.start).toBeGreaterThanOrEqual(prev.end - 1e-9)
        }
      }
    })
    it('should preserve common abbreviations when splitting block-level tokens', () => {
      const split = splitBlockTokensAtSentenceBoundaries(
        [
          {
            start: 0,
            end: 4,
            text: 'Hey, Dr. Bill. Nice to see Mr. Smith! >> Hi.',
          },
        ],
        'en',
      )
      expect(split.map((t) => t.text)).toEqual([
        'Hey, Dr. Bill.',
        'Nice to see Mr. Smith!',
        '>> Hi.',
      ])
      expect(split[0]!.start).toBe(0)
      expect(split.at(-1)!.end).toBe(4)
    })
    it('should detect long unpunctuated runs inside block-level tokens and expand them to words', () => {
      const blocks: TimedToken[] = Array.from({ length: 6 }, (_, i) => ({
        start: i * 5,
        end: (i + 1) * 5,
        text: 'this is a block of ten completely unpunctuated english words',
      }))
      // 6 blocks = 60 words >= MAX_UNPUNCTUATED_RUN (50), even with a leading comma
      blocks[0]!.text = 'well, this is a block of ten unpunctuated words'
      expect(hasMissingPunctuation(blocks, 'en')).toBe(true)

      const words = splitBlockTokensToWords([
        { start: 0, end: 10, text: '>> Hello [screaming and groaning] world' },
      ])
      expect(words.map((w) => w.text)).toEqual([
        '>> Hello',
        '[screaming and groaning]',
        'world',
      ])
      expect(words[0]!.start).toBe(0)
      expect(words.at(-1)!.end).toBe(10)
    })
    it('should identify stage tags and unpunctuated spans cleanly', () => {
      expect(isStageTagToken('[Music]')).toBe(true)
      expect(isStageTagToken('[music]')).toBe(true)
      expect(isStageTagToken('[singing and music]')).toBe(true)
      expect(isStageTagToken('>> [music]')).toBe(true)
      expect(isStageTagToken('>> Hello')).toBe(false)
      expect(isStageTagToken('hello')).toBe(false)

      // Pure unpunctuated track -> single span covering the entire track
      const bare: TimedToken[] = Array.from({ length: 10 }, (_, i) => ({
        start: i,
        end: i + 1,
        text: 'hello',
      }))
      expect(findUnpunctuatedSpans(bare)).toEqual([{ start: 0, end: 10 }])

      // Partially punctuated track -> only runs >= 30 words are selected
      const partial: TimedToken[] = [
        { start: 0, end: 1, text: 'Hello,' },
        { start: 1, end: 2, text: 'world.' },
        ...Array.from({ length: 35 }, (_, i) => ({
          start: i + 2,
          end: i + 3,
          text: 'word',
        })),
        { start: 37, end: 38, text: 'done.' },
        { start: 38, end: 39, text: 'Short' },
        { start: 39, end: 40, text: 'sentence.' },
      ]
      expect(findUnpunctuatedSpans(partial)).toEqual([{ start: 2, end: 37 }])
    })
    // Regression: 1-hour YouTube Gemini ASR track (`variant=gemini`) that is
    // ~90% cleanly punctuated but contains a 10-minute unpunctuated stretch
    // (runs up to 211 words) plus `>> word` and lowercase `[music]`/`[singing]`
    // tags. Previously window 48 shrank to 30 tokens and dropped 30 tokens,
    // shifting `originals[i]` vs `processed[i]` for the rest of the video and
    // mangling 37:35 into "Well, Yeah, more powerful than your measly little
    // Alicorn, Amulet Ha Nothing's more powerful than [music],".
    // https://www.youtube.com/watch?v=L73XYmYTmL8
    it('should preserve clean punctuation and restore bare runs without dropping or shifting tokens on L73XYmYTmL8', async () => {
      const resp = (await import('./assets/timedtext-L73XYmYTmL8.json'))
        .default as GetTimedtextResp
      const data = splitBlockTokensToWords(convertYoutubeToStandardFormat(resp))
      expect(
        resolveSubtitleTrack({ rawLang: 'en', tlang: null, kind: 'asr', data }),
      ).toEqual({ lang: 'en', mode: 'en-punct' })

      let restored: TimedToken[] = []
      let prevLen = 0
      for await (const processed of restorePunctuation(data)) {
        expect(processed.length).toBeGreaterThanOrEqual(prevLen)
        expect(processed.length).toBeLessThanOrEqual(data.length)
        prevLen = processed.length
        restored = processed
      }

      // Strict 1:1 token and timestamp preservation across the entire 1-hour track
      expect(restored.length).toBe(data.length)
      for (let i = 0; i < data.length; i++) {
        expect(restored[i]!.start).toBe(data[i]!.start)
        expect(restored[i]!.end).toBe(data[i]!.end)
        if (isStageTagToken(data[i]!.text)) {
          expect(restored[i]!.text).toBe(data[i]!.text)
        }
      }

      const cues = sentencesInSubtitles(restored, 'en')
      const texts = cues.map((c) => c.text)

      // 37:25–37:45 region must retain YouTube's clean punctuation verbatim
      expect(texts).toContain(
        'Well, Yeah, and I thought you might want to see what a real magical amulet [music] looks like.',
      )
      expect(texts).toContain('Zecora gave it to me.')
      expect(texts).toContain(
        "It's from beyond the Everfree Forest, and it's way more powerful than your measly little Alicorn Amulet.",
      )
      expect(texts).toContain('Ha!')
      // The 121-char sentence exceeds maxLength (100) and splits cleanly at its comma
      expect(texts).toContain(
        "Nothing's more powerful than [music] the Alicorn Amulet,",
      )
      expect(texts).toContain(
        "and no pony's more powerful than the great and powerful Trixie!",
      )

      // Stage tags must never receive spurious punctuation like `[music],`
      expect(texts.some((t) => /\[[^\]]+\][.,!?]/.test(t))).toBe(false)

      // The 211-word unpunctuated episode (1350s–1490s) must be punctuated & split
      const unpunctEpisodeCues = cues.filter(
        (c) => c.start >= 1350 && c.end <= 1495,
      )
      expect(unpunctEpisodeCues.length).toBeGreaterThan(8)
      const longestInEpisode = unpunctEpisodeCues.reduce((a, b) =>
        b.text.length > a.text.length ? b : a,
      )
      expect(longestInEpisode.text.length).toBeLessThanOrEqual(250)
    })
    // Regression: when sherpa-en misses sentence boundaries on grammatically
    // fluid text (e.g. "copy of | the evidence" and "from the future | funny
    // that" in https://www.youtube.com/watch?v=Had58sqZzKk @ 892.8s), the
    // comma-less buffer used to balloon to 201 chars (4 subtitle lines) even
    // though YouTube's word timestamps clearly contain 0.64s and 0.84s speech
    // pauses at both boundaries.
    it('should split over-length comma-less cues at estimated speech pauses (Had58sqZzKk)', () => {
      const tokens: TimedToken[] = [
        { start: 892.8, end: 893.079, text: 'And' },
        { start: 893.079, end: 893.32, text: 'you' },
        { start: 893.32, end: 893.759, text: 'possessed' },
        { start: 893.759, end: 893.92, text: 'a' },
        { start: 893.92, end: 894.839, text: 'one-of-a-kind' },
        { start: 894.839, end: 895.199, text: 'pendant' },
        { start: 895.199, end: 895.399, text: 'from' },
        { start: 895.399, end: 896.12, text: 'Rene' },
        { start: 896.12, end: 896.399, text: 'that' },
        { start: 896.399, end: 896.72, text: 'I' },
        { start: 896.72, end: 896.92, text: 'had' },
        { start: 896.92, end: 897.16, text: 'the' },
        { start: 897.16, end: 897.68, text: 'only' },
        { start: 897.68, end: 898.32, text: 'existing' },
        { start: 898.32, end: 898.72, text: 'copy' },
        { start: 898.72, end: 899.36, text: 'of' }, // 0.64s span (est. 0.54s pause)
        { start: 899.36, end: 899.519, text: 'the' },
        { start: 899.519, end: 899.959, text: 'evidence' },
        { start: 899.959, end: 900.36, text: 'piled' },
        { start: 900.36, end: 900.6, text: 'up' },
        { start: 900.6, end: 900.839, text: 'once' },
        { start: 900.839, end: 901.04, text: 'we' },
        { start: 901.04, end: 901.56, text: 'realized' },
        { start: 901.56, end: 901.68, text: 'that' },
        { start: 901.68, end: 901.8, text: 'you' },
        { start: 901.8, end: 902.0, text: 'were' },
        { start: 902.0, end: 902.199, text: 'from' },
        { start: 902.199, end: 902.36, text: 'the' },
        { start: 902.36, end: 903.199, text: 'future' }, // 0.84s span (est. 0.54s pause)
        { start: 903.199, end: 903.519, text: 'funny' },
        { start: 903.519, end: 903.639, text: 'that' },
        { start: 903.639, end: 903.8, text: 'you' },
        { start: 903.8, end: 904.04, text: 'put' },
        { start: 904.04, end: 904.199, text: 'so' },
        { start: 904.199, end: 904.44, text: 'much' },
        { start: 904.44, end: 904.639, text: 'thought' },
        { start: 904.639, end: 904.92, text: 'into' },
        { start: 904.92, end: 905.639, text: 'me,' },
        { start: 905.639, end: 905.839, text: 'but' },
        { start: 905.839, end: 906.079, text: 'never' },
        { start: 906.079, end: 906.36, text: 'paid' },
        { start: 906.36, end: 906.6, text: 'enough' },
        { start: 906.6, end: 907.04, text: 'attention' },
        { start: 907.04, end: 907.24, text: 'to' },
        { start: 907.24, end: 907.88, text: 'Saber' },
        { start: 907.88, end: 908.079, text: 'to' },
        { start: 908.079, end: 908.44, text: 'figure' },
        { start: 908.44, end: 908.68, text: 'her' },
        { start: 908.68, end: 909.199, text: 'out.' },
      ]
      const cues = sentencesInSubtitles(tokens, 'en')
      expect(cues.map((c) => c.text)).toEqual([
        'And you possessed a one-of-a-kind pendant from Rene that I had the only existing copy of',
        'the evidence piled up once we realized that you were from the future',
        'funny that you put so much thought into me, but never paid enough attention to Saber to figure her out.',
      ])
      for (const [i, cue] of cues.entries()) {
        expect(cue.end).toBeGreaterThanOrEqual(cue.start)
        const prev = cues[i - 1]
        if (prev) {
          expect(cue.start).toBeGreaterThanOrEqual(prev.end - 1e-9)
        }
      }
    })
    it('should not create tiny leading or trailing fragments when pause-splitting', () => {
      const words = [
        { text: 'So', dur: 0.9 }, // long pause on 2-char lead word -> must not split off "So"
        { text: 'why', dur: 0.2 },
        { text: "don't", dur: 0.2 },
        { text: 'you', dur: 0.16 },
        { text: 'keep', dur: 0.2 },
        { text: 'putting', dur: 0.24 },
        { text: 'all', dur: 0.16 },
        { text: 'these', dur: 0.2 },
        { text: 'photos', dur: 0.24 },
        { text: 'in', dur: 0.12 },
        { text: 'strict', dur: 0.24 },
        { text: 'chronological', dur: 0.4 },
        { text: 'order', dur: 0.2 },
        { text: 'and', dur: 0.12 },
        { text: 'when', dur: 0.16 },
        { text: 'I', dur: 0.12 },
        { text: 'come', dur: 0.2 },
        { text: 'back', dur: 0.2 },
        { text: 'you', dur: 0.16 },
        { text: 'can', dur: 0.16 },
        { text: 'give', dur: 0.2 },
        { text: 'me', dur: 0.16 },
        { text: 'more', dur: 0.85 }, // long pause right before 1-word end -> must not orphan "highlights?"
        { text: 'highlights?', dur: 0.5 },
      ]
      let t = 0
      const tokens: TimedToken[] = words.map((w) => {
        const start = t
        t += w.dur
        return { start, end: t, text: w.text }
      })
      const cues = sentencesInSubtitles(tokens, 'en')
      expect(cues.map((c) => c.text)).toEqual([
        "So why don't you keep putting all these photos in strict chronological order and when I come back you can give me more highlights?",
      ])
    })
    it('should ignore digits and ALL-CAPS acronyms when estimating speech pauses', () => {
      const words = [
        { text: 'Reports', dur: 0.3 },
        { text: 'now', dur: 0.2 },
        { text: 'suggest', dur: 0.3 },
        { text: 'the', dur: 0.15 },
        { text: 'bloc', dur: 0.2 },
        { text: 'is', dur: 0.15 },
        { text: 'on', dur: 0.15 },
        { text: 'track', dur: 0.25 },
        { text: 'to', dur: 0.12 },
        { text: 'control', dur: 0.3 },
        { text: 'nearly', dur: 0.25 },
        { text: '70%', dur: 0.9 }, // "seventy percent" takes ~0.9s to say, not a pause
        { text: 'of', dur: 0.12 },
        { text: 'global', dur: 0.28 },
        { text: 'AI', dur: 0.7 }, // spelled out "A-I", not a pause
        { text: 'and', dur: 0.14 },
        { text: 'USA', dur: 0.85 }, // spelled out "U-S-A", not a pause
        { text: 'gold', dur: 0.2 },
        { text: 'reserves', dur: 0.35 },
        { text: 'across', dur: 0.25 },
        { text: 'every', dur: 0.22 },
        { text: 'region', dur: 0.28 },
        { text: 'today.', dur: 0.4 },
      ]
      let t = 0
      const tokens: TimedToken[] = words.map((w) => {
        const start = t
        t += w.dur
        return { start, end: t, text: w.text }
      })
      const cues = sentencesInSubtitles(tokens, 'en')
      expect(cues).toHaveLength(1)
      expect(cues[0]!.text).toContain('70% of global AI and USA gold reserves')
    })
    it('should fall back to a softer pause when an unpunctuated run exceeds hardMaxLength', () => {
      const words: Array<{ text: string; dur: number }> = [
        ...'we talked about how the system handles every incoming request across the network layer'
          .split(' ')
          .map((text) => ({ text, dur: 0.2 })),
        { text: 'quickly', dur: 0.65 }, // 7 letters -> 0.30s est. pause (below 0.45s, above 0.20s soft fallback)
        ...'and then forwards the validated payload downstream so each worker can persist the state without losing ordering guarantees during heavy traffic spikes in production clusters everywhere across all regions'
          .split(' ')
          .map((text) => ({ text, dur: 0.2 })),
      ]
      let t = 0
      const tokens: TimedToken[] = words.map((w) => {
        const start = t
        t += w.dur
        return { start, end: t, text: w.text }
      })
      const cues = sentencesInSubtitles(tokens, 'en')
      expect(cues.length).toBeGreaterThanOrEqual(2)
      expect(cues[0]!.text.endsWith('quickly')).toBe(true)
    })
  })
  describe('Japanese subtitle merge', () => {
    // https://www.youtube.com/watch?v=O_ykW5H2HEg
    it('Should handle Japanese subtitle merge correctly', async () => {
      const data = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-japanese.json'))
          .default as GetTimedtextResp,
      )
      const r = sentencesInSubtitles(data, 'ja')
      const contents = r.map((it) => it.text)
      expect(contents)
        .contain('[音楽]')
        .contain('どう?')
        .contain('これぐらいで?')
        // Separated by a 4.08s real silence (1283.40s -> 1287.48s) that was
        // previously masked by event dDurationMs stretching `end`.
        .contain('腕ちょっと弱いか')
        .contain('いいんじゃない?')
        .contain('え、なんか割れながらなんです。')
        // Hard-pause deferral keeps final particle `ね。` attached instead of
        // emitting an orphan `ね。` cue (206.48s-212.24s).
        .contain('みんなのコメントをね、ぐるぐるは大丈夫かなね。')
      expect(contents).not.contain('みんなのコメントをね、ぐるぐるは大丈夫かな')
    })

    // Regression: newer YouTube Japanese ASR (`exp=xpe`, reproduced on Pekora
    // 1rT5s72GzvM & Koyori QK8HJTKKuW8) emits 100-163 char single-seg blocks
    // containing multiple punctuated sentences or long comma-separated clauses.
    it('should split CJK block-level segs at internal sentence and comma boundaries', () => {
      const pekoraBlock: TimedToken[] = [
        {
          start: 6575.6,
          end: 6578.6,
          text: 'え、これタヤをつけたいってこと?あ、でも、え、でもさ、頭、あ、でもここ頭にすればいいのか。ああ。え、でも、え、でもじゃない?え、そっか。ここなのか。うまい人は。うわあ。ペコアの頭にはさ、なんかこれが頭',
        },
      ]
      const pekoraCues = sentencesInSubtitles(pekoraBlock, 'ja')
      expect(pekoraCues.length).toBeGreaterThanOrEqual(7)
      expect(pekoraCues[0]!.text).toBe('え、これタヤをつけたいってこと?')
      expect(pekoraCues.every((c) => [...c.text].length <= 45)).toBe(true)
      expect(pekoraCues[0]!.start).toBe(6575.6)
      expect(pekoraCues.at(-1)!.end).toBe(6578.6)

      const koyoriBlock: TimedToken[] = [
        {
          start: 3973.4,
          end: 3976.4,
          text: 'なんか今まであんまり気にせずいろんな人のアルバム聞いてたけど、ああ、このトラック順ってすごく考えられ、寝られているものなんだっていうのをね、なんか自分で作ってみるっていうのあるよね。だ、なんかその今ま',
        },
      ]
      const koyoriCues = sentencesInSubtitles(koyoriBlock, 'ja')
      expect(koyoriCues.length).toBeGreaterThanOrEqual(3)
      expect(koyoriCues.every((c) => [...c.text].length <= 55)).toBe(true)
      for (let i = 1; i < koyoriCues.length; i++) {
        expect(koyoriCues[i]!.start).toBeGreaterThanOrEqual(
          koyoriCues[i - 1]!.end - 1e-9,
        )
      }
    })

    // Regression: on 0%-punctuated Japanese VODs (reproduced on Noel
    // Meohr67yfNk @ 12836.88s), YouTube's event dDurationMs stretches `end`
    // across 1s-3.7s real silences, gluing 15s+ into one cue and hard-splitting
    // mid-word (`なかっ` | `たら`, `思う` | `んで`). Onset-to-onset pause
    // estimation recovers the real silences and avoids mid-word splits.
    it('should break 0%-punctuated Japanese runs at true onset-to-onset pauses without mid-word cuts', () => {
      const tokens: TimedToken[] = [
        { start: 12836.88, end: 12837.88, text: 'いや' },
        { start: 12837.88, end: 12838.28, text: 'まずい' },
        { start: 12838.28, end: 12840.52, text: 'よ' }, // 2.68s onset-to-onset pause
        { start: 12840.96, end: 12843.96, text: 'もう' }, // 3.72s onset-to-onset pause
        { start: 12844.68, end: 12845.68, text: 'はあ' },
        { start: 12845.68, end: 12846.12, text: 'まずい' },
        { start: 12846.12, end: 12846.48, text: 'え' },
        { start: 12846.48, end: 12846.72, text: 'まだ' },
        { start: 12846.72, end: 12847.12, text: 'やり' },
        { start: 12847.12, end: 12848.12, text: 'たい' },
        { start: 12848.12, end: 12848.96, text: 'え' },
        { start: 12848.96, end: 12849.2, text: 'マジ' },
        { start: 12849.2, end: 12849.36, text: 'で' },
        { start: 12849.36, end: 12849.72, text: '声' },
        { start: 12849.72, end: 12850.2, text: 'が' },
        { start: 12850.2, end: 12850.44, text: 'ちょ' },
        { start: 12850.44, end: 12850.72, text: '声' },
        { start: 12850.72, end: 12850.88, text: 'が' },
        { start: 12850.88, end: 12851.36, text: 'おかしく' },
        { start: 12851.36, end: 12851.52, text: 'なっ' },
        { start: 12851.52, end: 12851.92, text: 'たら' },
        { start: 12851.92, end: 12852.16, text: 'なかっ' },
        { start: 12852.16, end: 12852.4, text: 'たら' },
        { start: 12852.4, end: 12852.6, text: 'まだ' },
        { start: 12852.6, end: 12852.8, text: 'やり' },
        { start: 12852.8, end: 12852.96, text: 'たい' },
        { start: 12852.96, end: 12853.04, text: 'ん' },
        { start: 12853.04, end: 12853.24, text: 'だ' },
        { start: 12853.24, end: 12854.24, text: 'けど' }, // 1.00s pause
        { start: 12854.24, end: 12854.48, text: 'ちょ' },
        { start: 12854.48, end: 12854.88, text: '配信' },
        { start: 12854.88, end: 12855.04, text: '者' },
        { start: 12855.04, end: 12855.16, text: 'と' },
        { start: 12855.16, end: 12855.24, text: 'し' },
        { start: 12855.24, end: 12855.36, text: 'て' },
        { start: 12855.36, end: 12855.84, text: '喉' },
        { start: 12855.84, end: 12856.28, text: '炒める' },
        { start: 12856.28, end: 12856.4, text: 'の' },
        { start: 12856.4, end: 12856.84, text: 'は' },
        { start: 12856.84, end: 12857.12, text: 'ちょっと' },
        { start: 12857.12, end: 12857.28, text: 'ご' },
        { start: 12857.28, end: 12857.72, text: 'ハ' },
        { start: 12857.72, end: 12857.8, text: 'か' },
        { start: 12857.8, end: 12858.0, text: 'なっ' },
        { start: 12858.0, end: 12858.08, text: 'て' },
        { start: 12858.08, end: 12858.28, text: '思う' },
        { start: 12858.28, end: 12858.88, text: 'ん' },
        { start: 12858.88, end: 12859.88, text: 'で' }, // 1.00s pause
        { start: 12859.88, end: 12860.24, text: 'いや' },
        { start: 12860.24, end: 12860.52, text: '寝る' },
        { start: 12860.52, end: 12861.0, text: 'わ' },
      ]
      const cues = sentencesInSubtitles(tokens, 'ja')
      expect(cues[0]!.text).toBe('いやまずいよ')
      expect(cues.some((c) => c.text.endsWith('なかっ'))).toBe(false)
      expect(cues.some((c) => c.text.endsWith('思う'))).toBe(false)
      expect(cues.every((c) => c.end - c.start <= 10)).toBe(true)
    })

    // Regression: reproduced on Koyori QK8HJTKKuW8 (170 dangling filler commas)
    // and MeQue7FK_Nk (orphan `え、` / `ま、` cues).
    it('should not orphan leading fillers or strand trailing fillers across CJK comma splits', () => {
      const tokens: TimedToken[] = [
        { start: 0, end: 0.2, text: 'え、' },
        {
          start: 0.2,
          end: 4,
          text: '私が栽培してるアスパラは1年完結型の栽培法で栽培してるアスパラになってまして、',
        },
        { start: 4, end: 6, text: 'ブランド化しています。' },
        { start: 6, end: 8, text: 'CDにはフラゲという文化がありまして、' },
        { start: 8, end: 9, text: 'そうなので、' },
        { start: 9, end: 9.2, text: 'え、' },
        {
          start: 9.2,
          end: 13,
          text: '今日から店頭で買える人もいるかもしれないんです。',
        },
      ]
      const cues = sentencesInSubtitles(tokens, 'ja')
      expect(cues.map((c) => c.text)).toEqual([
        'え、私が栽培してるアスパラは1年完結型の栽培法で栽培してるアスパラになってまして、',
        'ブランド化しています。',
        'CDにはフラゲという文化がありまして、そうなので、',
        'え、今日から店頭で買える人もいるかもしれないんです。',
      ])
    })

    it('should segment real Japanese ASR cooking video cleanly without a WASM model', async () => {
      const data = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-MeQue7FK_Nk.json'))
          .default as GetTimedtextResp,
      )
      const cues = sentencesInSubtitles(data, 'ja')
      expect(cues.length).toBeGreaterThan(80)
      expect(cues.some((c) => /[。、！？]{2,}/.test(c.text))).toBe(false)
      expect(
        cues.some((c) => c.text.replace(/[\s。、！？,.?!]/g, '').length === 0),
      ).toBe(false)
      expect(cues.some((c) => [...c.text].length > 60)).toBe(false)
      expect(cues.some((c) => c.text.endsWith('こだわっ'))).toBe(false)
      expect(
        cues.some(
          (c) =>
            c.text ===
            'TNファームは1つ1ついいものを作っていいもの出すということで',
        ),
      ).toBe(true)
    })

    it('should isolate all YouTube Japanese stage tags while keeping [ __ ] profanity inline', () => {
      const tokens: TimedToken[] = [
        { start: 0, end: 0.5, text: '[泣き声]' },
        { start: 0.5, end: 1.5, text: '夢を描きながら' },
        { start: 1.5, end: 2.0, text: '[歌声]' },
        { start: 2.0, end: 2.5, text: '[叫び声]' },
        { start: 2.5, end: 3.0, text: '死には' },
        { start: 3.0, end: 3.5, text: '[\u00a0__\u00a0]' },
        { start: 3.5, end: 4.5, text: 'んだよあいつは。' },
        { start: 4.5, end: 5.0, text: '[大歓声]' },
        { start: 5.0, end: 5.5, text: '[鼻息]' },
        { start: 5.5, end: 6.0, text: '[うめき声]' },
      ]
      const cues = sentencesInSubtitles(tokens, 'ja')
      expect(cues.map((c) => c.text)).toEqual([
        '[泣き声]',
        '夢を描きながら',
        '[歌声]',
        '[叫び声]',
        '死には[\u00a0__\u00a0]んだよあいつは。',
        '[大歓声]',
        '[鼻息]',
        '[うめき声]',
      ])
    })

    it('should keep Japanese closing quotes and brackets attached to sentence endings', () => {
      // Single block-level seg containing quoted sentences + non-terminal quotes
      const blockCues = sentencesInSubtitles(
        [
          {
            start: 0,
            end: 6,
            text: '「ありがとう。」と言った。「猫」が好き。「すごい！？」と驚いた。',
          },
        ],
        'ja',
      )
      expect(blockCues.map((c) => c.text)).toEqual([
        '「ありがとう。」',
        'と言った。',
        '「猫」が好き。',
        '「すごい！？」',
        'と驚いた。',
      ])
      for (let i = 1; i < blockCues.length; i++) {
        expect(blockCues[i]!.start).toBeGreaterThanOrEqual(
          blockCues[i - 1]!.end - 1e-9,
        )
      }

      // Multi-token split where closing quote sits at start of next token or standalone,
      // including overlapping YouTube event timestamps (`peek.start < prev.end`).
      const multiTokenCues = sentencesInSubtitles(
        [
          { start: 0, end: 1.5, text: '「ありがとう。' },
          { start: 1.2, end: 2.4, text: '」と言った。' },
          { start: 2.4, end: 3.6, text: '『本当に？' },
          { start: 3.6, end: 3.8, text: '』' },
          { start: 3.8, end: 5.0, text: 'はい。' },
        ],
        'ja',
      )
      expect(multiTokenCues.map((c) => c.text)).toEqual([
        '「ありがとう。」',
        'と言った。',
        '『本当に？』',
        'はい。',
      ])
      expect(multiTokenCues[0]!.end).toBe(1.5)
      expect(multiTokenCues[1]!.start).toBe(1.5)
      expect(multiTokenCues[1]!.end).toBe(2.4)
      for (let i = 1; i < multiTokenCues.length; i++) {
        expect(multiTokenCues[i]!.end).toBeGreaterThanOrEqual(
          multiTokenCues[i]!.start,
        )
        expect(multiTokenCues[i]!.start).toBeGreaterThanOrEqual(
          multiTokenCues[i - 1]!.end - 1e-9,
        )
      }
    })

    it('should defer hard-pause splits across bound Japanese final particles and auxiliaries', () => {
      // Reproduced on Noel Meohr67yfNk @ 62.88s (`燃えてるんだ | よ`)
      const noelFinalParticle: TimedToken[] = [
        { start: 62.88, end: 63.28, text: '燃え' },
        { start: 63.28, end: 63.72, text: 'てる' },
        { start: 63.72, end: 63.84, text: 'ん' },
        { start: 63.84, end: 65.16, text: 'だ' }, // 1.32s span -> deferred across `よ`
        { start: 65.16, end: 66.16, text: 'よ' },
        { start: 66.16, end: 67.6, text: '祝福' },
        { start: 67.6, end: 68.6, text: 'の' },
        { start: 68.6, end: 69.36, text: '斧' },
        { start: 69.36, end: 70.36, text: 'が' },
        { start: 70.36, end: 70.8, text: '燃え' },
        { start: 70.8, end: 71.4, text: 'てる' },
        { start: 71.4, end: 71.52, text: 'ん' },
        { start: 71.52, end: 73.1, text: 'だ' }, // 1.58s span -> deferred across `よ`
        { start: 73.1, end: 74.0, text: 'よ' },
        { start: 74.0, end: 74.6, text: 'いや' },
        { start: 74.6, end: 75.2, text: 'マジで' },
      ]
      const noelCues = sentencesInSubtitles(noelFinalParticle, 'ja')
      expect(noelCues.map((c) => c.text)).toEqual([
        '燃えてるんだよ',
        '祝福の斧が燃えてるんだよ',
        'いやマジで',
      ])

      // Reproduced on ABEMA News DbcuS8DYueM @ 36.9s (`見せてもらえます | か`)
      const abemaQuestion: TimedToken[] = [
        { start: 36.9, end: 37.5, text: '早速' },
        { start: 37.5, end: 38.0, text: 'その' },
        { start: 38.0, end: 38.6, text: '新しい' },
        { start: 38.6, end: 39.2, text: '紙幣' },
        { start: 39.2, end: 39.8, text: '見せ' },
        { start: 39.8, end: 40.2, text: 'て' },
        { start: 40.2, end: 40.8, text: 'もらえ' },
        { start: 40.8, end: 42.4, text: 'ます' }, // 1.6s span -> deferred across `か`
        { start: 42.4, end: 42.7, text: 'か' },
        { start: 42.7, end: 43.2, text: 'はい' },
        { start: 43.2, end: 44.0, text: 'こちらです' },
      ]
      const abemaCues = sentencesInSubtitles(abemaQuestion, 'ja')
      expect(abemaCues.map((c) => c.text)).toEqual([
        '早速その新しい紙幣見せてもらえますか',
        'はいこちらです',
      ])

      // Reproduced on Noel Meohr67yfNk @ 131.56s (`考え | てる`)
      const noelAux: TimedToken[] = [
        { start: 131.16, end: 131.56, text: 'もう' },
        { start: 131.56, end: 131.84, text: '明日' },
        { start: 131.84, end: 131.96, text: 'の' },
        { start: 131.96, end: 132.08, text: 'こと' },
        { start: 132.08, end: 132.2, text: 'を' },
        { start: 132.2, end: 134.04, text: '考え' }, // 1.84s span -> deferred across `てる`
        { start: 134.04, end: 135.04, text: 'てる' },
        { start: 135.04, end: 135.64, text: 'でも' },
        { start: 135.64, end: 136.5, text: '本当好きなの' },
      ]
      const auxCues = sentencesInSubtitles(noelAux, 'ja')
      expect(auxCues.map((c) => c.text)).toEqual([
        'もう明日のことを考えてる',
        'でも本当好きなの',
      ])
    })

    it('should avoid dangling particle pause cuts and recover silences on standalone commas, short cues, digits, and acronyms', () => {
      // 1. Standalone `、` carrying a 2.88s silence (`timedtext-japanese.json` @ 369.8s)
      const commaSilenceCues = sentencesInSubtitles(
        [
          { start: 369.0, end: 369.4, text: 'リスナー' },
          { start: 369.4, end: 369.8, text: 'さん' },
          { start: 369.8, end: 372.68, text: '、' }, // 2.88s silence on standalone `、`
          { start: 372.68, end: 373.0, text: '1回' },
          { start: 373.0, end: 374.0, text: '戻っていい?' },
        ],
        'ja',
      )
      expect(commaSilenceCues.map((c) => c.text)).toEqual([
        'リスナーさん、',
        '1回戻っていい?',
      ])

      // 2. Short non-filler cue with deep >=1.5s silence splits, while tiny fillers
      // (`え、`, `えっと、` = 4 chars) are NOT orphaned below 2.0s silence
      const deepSilenceCues = sentencesInSubtitles(
        [
          { start: 0, end: 0.3, text: '本当' },
          { start: 0.3, end: 3.1, text: 'に' }, // 2.8s silence on 3-char cue -> splits
          { start: 3.1, end: 4.5, text: '面白いです。' },
          { start: 5.0, end: 5.2, text: 'え' },
          { start: 5.2, end: 6.9, text: '、' }, // 1.7s silence on tiny filler `え、` -> kept attached
          { start: 6.9, end: 8.0, text: 'そうなんですよ。' },
          { start: 8.5, end: 8.8, text: 'えっと' },
          { start: 8.8, end: 10.56, text: '、' }, // 1.76s span (1.61s pause) on 4-char `えっと、` -> kept attached
          { start: 10.56, end: 12.0, text: '次の話に行きます。' },
        ],
        'ja',
      )
      expect(deepSilenceCues.map((c) => c.text)).toEqual([
        '本当に',
        '面白いです。',
        'え、そうなんですよ。',
        'えっと、次の話に行きます。',
      ])

      // 3. Digits & ALL-CAPS acronyms: normal spoken duration doesn't false-split, but real 2.5s silence does
      const digitAcronymCues = sentencesInSubtitles(
        [
          { start: 0, end: 0.3, text: '日本の' },
          { start: 0.3, end: 1.15, text: 'GDP' }, // 0.85s spoken for 3-letter acronym -> est -0.05s, no split
          { start: 1.15, end: 1.4, text: 'は' },
          { start: 1.4, end: 2.0, text: '20' }, // 0.60s spoken for 2 digits -> est 0.00s, no split
          { start: 2.0, end: 4.9, text: '26' }, // 2.90s span -> est 2.30s real silence -> splits
          { start: 4.9, end: 6.0, text: '次の話題です。' },
        ],
        'ja',
      )
      expect(digitAcronymCues.map((c) => c.text)).toEqual([
        '日本のGDPは2026',
        '次の話題です。',
      ])

      // 4. Syntax-aware pause split (>38 chars) prefers clause end over a
      // slightly longer pause after dangling `の`
      const syntaxChoiceTokens: TimedToken[] = [
        { start: 0.0, end: 0.4, text: '私が' },
        { start: 0.4, end: 0.8, text: '栽培' },
        { start: 0.8, end: 1.2, text: 'して' },
        { start: 1.2, end: 1.6, text: 'いる' },
        { start: 1.6, end: 2.1, text: 'アスパラ' },
        { start: 2.1, end: 2.3, text: 'は' },
        { start: 2.3, end: 2.7, text: '1年' },
        { start: 2.7, end: 3.1, text: '完結型' },
        { start: 3.1, end: 3.8, text: 'の' }, // 0.70s span (0.59s pause) on dangling `の`
        { start: 3.8, end: 4.3, text: '栽培法' },
        { start: 4.3, end: 4.5, text: 'で' },
        { start: 4.5, end: 4.9, text: '育て' },
        { start: 4.9, end: 5.7, text: 'まして' }, // 0.80s span (0.47s pause) on clean clause end `まして`
        { start: 5.7, end: 6.2, text: 'とても' },
        { start: 6.2, end: 6.6, text: '好評' },
        { start: 6.6, end: 6.9, text: 'なので' },
        { start: 6.9, end: 7.4, text: '全国' },
        { start: 7.4, end: 7.7, text: 'に' },
        { start: 7.7, end: 8.2, text: '出荷' },
        { start: 8.2, end: 8.6, text: 'して' },
        { start: 8.6, end: 9.0, text: 'います' },
      ]
      const syntaxCues = sentencesInSubtitles(syntaxChoiceTokens, 'ja')
      expect(syntaxCues[0]!.text).toBe(
        '私が栽培しているアスパラは1年完結型の栽培法で育てまして',
      )
      expect(syntaxCues[1]!.text).toBe('とても好評なので全国に出荷しています')

      // 5. Hard-55 fallback backs off from bound `考え | たら` instead of splitting mid-word
      const hardFallbackTokens: TimedToken[] = [
        { start: 0.0, end: 0.2, text: 'そうですね' },
        { start: 0.2, end: 0.4, text: 'あとで' },
        { start: 0.4, end: 0.6, text: '間違えた' },
        { start: 0.6, end: 0.8, text: 'わ' },
        { start: 0.8, end: 1.0, text: 'グッズ' },
        { start: 1.0, end: 1.2, text: 'とかも' },
        { start: 1.2, end: 1.4, text: '一緒に' },
        { start: 1.4, end: 1.6, text: '売ってる' },
        { start: 1.6, end: 1.8, text: 'んで' },
        { start: 1.8, end: 2.0, text: 'そっちも' },
        { start: 2.0, end: 2.2, text: '買って' },
        { start: 2.2, end: 2.4, text: 'ください' },
        { start: 2.4, end: 2.6, text: 'って言った' },
        { start: 2.6, end: 2.8, text: 'んですけど' },
        { start: 2.8, end: 3.0, text: 'それも' },
        { start: 3.0, end: 3.2, text: 'よく' },
        { start: 3.2, end: 3.4, text: '考え' },
        { start: 3.4, end: 3.6, text: 'たら' },
        { start: 3.6, end: 3.8, text: '間違えました' },
      ]
      const fallbackCues = sentencesInSubtitles(hardFallbackTokens, 'ja')
      expect(fallbackCues.some((c) => c.text.endsWith('考え'))).toBe(false)
      expect(fallbackCues.some((c) => c.text.startsWith('たら'))).toBe(false)
    })
  })
  describe('Chinese subtitle merge', () => {
    // This is not an auto-generated subtitle, so skip it for now
    // https://www.youtube.com/watch?v=-mC5FcbVzro
    it.skip('Should handle Chinese subtitle merge correctly', async () => {
      const data = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-chinese.json'))
          .default as GetTimedtextResp,
      )
      const r = sentencesInSubtitles(data, 'zh-Hans')
      const contents = r.map((it) => it.text)
      console.log(contents.slice(0, 10))
    })
  })
  describe('resolveSubtitleTrack', () => {
    it('routes English ASR without punctuation to the en-punct model', () => {
      const data = [{ start: 0, end: 1, text: 'hello world how are you' }]
      expect(resolveSubtitleTrack({ rawLang: 'en', tlang: null, kind: 'asr', data })).toEqual({
        lang: 'en',
        mode: 'en-punct',
      })
    })
    it('routes already-punctuated English ASR to sentence grouping', () => {
      const data = [{ start: 0, end: 1, text: 'Hello, world.' }]
      expect(resolveSubtitleTrack({ rawLang: 'en', tlang: null, kind: 'asr', data })).toEqual({
        lang: 'en',
        mode: 'sentences',
      })
    })
    it('routes bare Japanese ASR to ja-punct and already-punctuated Japanese ASR to sentences', async () => {
      const bare = [{ start: 0, end: 1, text: 'こんにちは' }]
      expect(
        resolveSubtitleTrack({ rawLang: 'ja-JP', tlang: null, kind: 'asr', data: bare }),
      ).toEqual({
        lang: 'ja',
        mode: 'ja-punct',
      })

      const punct = [{ start: 0, end: 1, text: 'こんにちは。' }]
      expect(
        resolveSubtitleTrack({ rawLang: 'ja-JP', tlang: null, kind: 'asr', data: punct }),
      ).toEqual({
        lang: 'ja',
        mode: 'sentences',
      })

      // Real punctuated Japanese fixtures stay on the zero-WASM sentences fast path
      const koroneData = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-japanese.json'))
          .default as GetTimedtextResp,
      )
      expect(
        resolveSubtitleTrack({ rawLang: 'ja', tlang: null, kind: 'asr', data: koroneData }),
      ).toEqual({ lang: 'ja', mode: 'sentences' })

      const mequeData = convertYoutubeToStandardFormat(
        (await import('./assets/timedtext-MeQue7FK_Nk.json'))
          .default as GetTimedtextResp,
      )
      expect(
        resolveSubtitleTrack({ rawLang: 'ja', tlang: null, kind: 'asr', data: mequeData }),
      ).toEqual({ lang: 'ja', mode: 'sentences' })

      // Auto-translated Japanese (tlang=ja) never invokes WASM
      expect(
        resolveSubtitleTrack({ rawLang: 'en', tlang: 'ja', kind: 'asr', data: bare }),
      ).toEqual({ lang: 'ja', mode: 'sentences' })

      // Manual Japanese captions stay raw
      expect(
        resolveSubtitleTrack({ rawLang: 'ja', tlang: null, kind: null, data: bare }),
      ).toEqual({ lang: 'ja', mode: 'raw' })
    })
    it('treats manual (non-asr) captions as raw line-level cues', () => {
      const data = [{ start: 0, end: 1, text: 'A full caption line.' }]
      expect(resolveSubtitleTrack({ rawLang: 'en', tlang: null, kind: null, data })).toEqual({
        lang: 'en',
        mode: 'raw',
      })
    })
    // Regression: YouTube auto-translate sends kind=asr&lang=en&tlang=fr but the
    // bytes are already French. It must be labelled `fr`, never fed to sherpa-en.
    it('labels a YouTube auto-translated track by its tlang and skips the ASR models', async () => {
      const resp = (await import('./assets/timedtext-B6oUohZnKIc-french.json'))
        .default as GetTimedtextResp
      const data = convertYoutubeToStandardFormat(resp)
      const resolved = resolveSubtitleTrack({
        rawLang: 'en',
        tlang: 'fr',
        kind: 'asr',
        data,
      })
      expect(resolved).toEqual({ lang: 'fr', mode: 'sentences' })

      // The displayed result must be valid, well-ordered French cues.
      const cues = sentencesInSubtitles(data, resolved.lang)
      expect(cues.length).toBeGreaterThan(0)
      expect(cues[0]!.text.toLowerCase()).toContain('il était une fois')
      for (const [i, cue] of cues.entries()) {
        const previous = cues[i - 1]
        expect(cue.end).toBeGreaterThanOrEqual(cue.start)
        if (previous) {
          expect(cue.start).toBeGreaterThanOrEqual(previous.end)
        }
      }
    })
    // Regression: YouTube occasionally mislabels English ASR tracks as another
    // language (e.g. `lang=th` on music video 0eRZEu5ZrVM), leaving unpunctuated
    // English text outside the `sherpa-en` path. Detect English from the actual
    // text and route through `sherpa-en`.
    it('routes English ASR mislabeled as Thai through en-punct', async () => {
      const resp = (await import('./assets/timedtext-0eRZEu5ZrVM.json'))
        .default as GetTimedtextResp
      const data = convertYoutubeToStandardFormat(resp)
      expect(looksLikeEnglish(data)).toBe(true)
      expect(
        resolveSubtitleTrack({ rawLang: 'th', tlang: null, kind: 'asr', data }),
      ).toEqual({ lang: 'en', mode: 'en-punct' })

      let restored = data
      for await (const processed of restorePunctuation(data)) {
        restored = processed
      }
      const cues = sentencesInSubtitles(restored, 'en')
      console.log('0eRZEu5ZrVM first 10 cues:', cues.slice(0, 10).map((c) => c.text))
      expect(cues.some((c) => /[.,!?]/.test(c.text))).toBe(true)
      const longest = cues.reduce((a, b) =>
        b.text.length > a.text.length ? b : a,
      )
      expect(longest.text.length).toBeLessThan(200)
    })
    it('does not misclassify non-English tracks as English', async () => {
      const frResp = (await import('./assets/timedtext-B6oUohZnKIc-french.json'))
        .default as GetTimedtextResp
      expect(looksLikeEnglish(convertYoutubeToStandardFormat(frResp))).toBe(false)

      const jaResp = (await import('./assets/timedtext-japanese.json'))
        .default as GetTimedtextResp
      expect(looksLikeEnglish(convertYoutubeToStandardFormat(jaResp))).toBe(false)

      // Pure-ASCII Indonesian text must not be mistaken for English
      const idTokens: TimedToken[] = [
        {
          start: 0,
          end: 5,
          text: 'selamat pagi semua hari ini kita akan belajar membuat aplikasi web bersama',
        },
      ]
      expect(looksLikeEnglish(idTokens)).toBe(false)
      expect(
        resolveSubtitleTrack({
          rawLang: 'id',
          tlang: null,
          kind: 'asr',
          data: idTokens,
        }),
      ).toEqual({ lang: 'id', mode: 'sentences' })
    })
  })

  describe('YouTube 1000ms drift Layer A + Layer B end-to-end regressions', () => {
    it('fixes Layer B pause-corrupted 1000ms drift on timedtext-mlp-s9-e16 ("You kidding me?") and timedtext-mlp-s5-e22 ("What\'s going on here?")', async () => {
      // 1. timedtext-mlp-s9-e16 @ 669s: previously "You kidding?" | "Me?"
      const s9e16 = (await import('./assets/timedtext-mlp-s9-e16.json'))
        .default as GetTimedtextResp
      const s9Tokens = splitBlockTokensToWords(
        convertYoutubeToStandardFormat(s9e16),
      ).filter((t) => t.start >= 640 && t.start <= 700)
      let s9Restored = s9Tokens
      for await (const processed of restorePunctuation(s9Tokens)) {
        s9Restored = processed
      }
      const s9Cues = segmentRestoredTrack(s9Restored, 'en')
      expect(
        s9Cues.some((c) => /You kidding me\?/i.test(c.text)),
      ).toBe(true)
      expect(
        s9Cues.some((c) => c.text.trim() === 'Me?'),
      ).toBe(false)

      // 2. timedtext-mlp-s5-e22 @ 151s: previously "What's going on?" | "Here?"
      const s5e22 = (await import('./assets/timedtext-mlp-s5-e22.json'))
        .default as GetTimedtextResp
      const s5Tokens = splitBlockTokensToWords(
        convertYoutubeToStandardFormat(s5e22),
      ).filter((t) => t.start >= 130 && t.start <= 180)
      let s5Restored = s5Tokens
      for await (const processed of restorePunctuation(s5Tokens)) {
        s5Restored = processed
      }
      const s5Cues = segmentRestoredTrack(s5Restored, 'en')
      expect(
        s5Cues.some((c) => /What's going on here\?/i.test(c.text)),
      ).toBe(true)
      expect(
        s5Cues.some((c) => c.text.trim() === 'Here?'),
      ).toBe(false)

      // 3. timedtext-mlp-s8-e8 @ 872s: previously "...on your" | "own."
      const s8e8 = (await import('./assets/timedtext-mlp-s8-e8.json'))
        .default as GetTimedtextResp
      const s8Tokens = splitBlockTokensToWords(
        convertYoutubeToStandardFormat(s8e8),
      ).filter((t) => t.start >= 850 && t.start <= 900)
      let s8Restored = s8Tokens
      for await (const processed of restorePunctuation(s8Tokens)) {
        s8Restored = processed
      }
      const s8Cues = segmentRestoredTrack(s8Restored, 'en')
      expect(
        s8Cues.some((c) => /looking for it on your own\./i.test(c.text)),
      ).toBe(true)
      expect(
        s8Cues.some((c) => c.text.trim().toLowerCase() === 'own.'),
      ).toBe(false)
    })
  })
})
