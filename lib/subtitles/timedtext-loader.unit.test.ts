import { describe, expect, it } from 'vitest'
import {
  createTimedtextCoordinator,
  getTimedtextContentSignature,
  getTimedtextTrackKey,
  parseTimeParam,
} from './timedtext-loader'
import type { GetTimedtextResp } from './youtube-types'

function sampleResp(text = 'hello world'): GetTimedtextResp {
  return {
    events: [
      { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: text }] },
      { tStartMs: 2000, dDurationMs: 2000, segs: [{ utf8: 'second line' }] },
    ],
  }
}

describe('parseTimeParam', () => {
  it('parses integer seconds with or without trailing s', () => {
    expect(
      parseTimeParam('https://www.youtube.com/watch?v=tucTnEn7tHc&t=1152s'),
    ).toBe(1152)
    expect(
      parseTimeParam('https://www.youtube.com/watch?v=tucTnEn7tHc&t=1152'),
    ).toBe(1152)
  })

  it('parses HMS duration formats', () => {
    expect(
      parseTimeParam('https://www.youtube.com/watch?v=abc&t=19m12s'),
    ).toBe(1152)
    expect(
      parseTimeParam('https://www.youtube.com/watch?v=abc&t=1h2m3s'),
    ).toBe(3723)
  })

  it('returns 0 when missing or malformed', () => {
    expect(parseTimeParam('https://www.youtube.com/watch?v=abc')).toBe(0)
    expect(parseTimeParam('https://www.youtube.com/watch?v=abc&t=invalid')).toBe(
      0,
    )
    expect(parseTimeParam('not a url')).toBe(0)
  })
})

describe('getTimedtextTrackKey', () => {
  it('ignores volatile session params like pot, ei, and signature', () => {
    const a =
      'https://www.youtube.com/api/timedtext?v=tucTnEn7tHc&ei=aaa&kind=asr&lang=en&pot=TOKEN_1&signature=SIG_1'
    const b =
      'https://www.youtube.com/api/timedtext?v=tucTnEn7tHc&ei=bbb&kind=asr&lang=en&pot=TOKEN_2&signature=SIG_2'
    expect(getTimedtextTrackKey(a)).toBe(getTimedtextTrackKey(b))
  })

  it('distinguishes different languages, kinds, names, and tlang', () => {
    const asrEn =
      'https://www.youtube.com/api/timedtext?v=tucTnEn7tHc&kind=asr&lang=en'
    const manualEn =
      'https://www.youtube.com/api/timedtext?v=tucTnEn7tHc&lang=en'
    const manualEnUk =
      'https://www.youtube.com/api/timedtext?v=tucTnEn7tHc&lang=en&name=UK'
    const manualJa =
      'https://www.youtube.com/api/timedtext?v=tucTnEn7tHc&lang=ja'
    const translated =
      'https://www.youtube.com/api/timedtext?v=tucTnEn7tHc&kind=asr&lang=en&tlang=zh-Hans'

    expect(
      new Set([
        getTimedtextTrackKey(asrEn),
        getTimedtextTrackKey(manualEn),
        getTimedtextTrackKey(manualEnUk),
        getTimedtextTrackKey(manualJa),
        getTimedtextTrackKey(translated),
      ]).size,
    ).toBe(5)
  })
})

describe('getTimedtextContentSignature', () => {
  it('produces identical signatures for identical payloads and differs when content changes', () => {
    expect(getTimedtextContentSignature(sampleResp('hello'))).toBe(
      getTimedtextContentSignature(sampleResp('hello')),
    )
    expect(getTimedtextContentSignature(sampleResp('hello'))).not.toBe(
      getTimedtextContentSignature(sampleResp('different')),
    )
    expect(getTimedtextContentSignature({ events: [] })).toBe('0')
  })
})

describe('createTimedtextCoordinator', () => {
  const trackEnAsr = getTimedtextTrackKey(
    'https://www.youtube.com/api/timedtext?v=tucTnEn7tHc&kind=asr&lang=en',
  )
  const trackJa = getTimedtextTrackKey(
    'https://www.youtube.com/api/timedtext?v=tucTnEn7tHc&lang=ja',
  )
  const sigA = getTimedtextContentSignature(sampleResp('video A'))
  const sigB = getTimedtextContentSignature(sampleResp('video B'))

  it('commits the first valid timedtext response', () => {
    const coord = createTimedtextCoordinator()
    const seq1 = coord.beginRequest()
    expect(
      coord.commitResponse({
        seq: seq1,
        videoId: 'tucTnEn7tHc',
        trackKey: trackEnAsr,
        contentSignature: sigA,
        hasLoadedSubtitles: false,
      }),
    ).toBe('commit')
  })

  it('does not lose active subtitles when a second request starts and is aborted', () => {
    const coord = createTimedtextCoordinator()
    const seq1 = coord.beginRequest()
    expect(
      coord.commitResponse({
        seq: seq1,
        videoId: 'tucTnEn7tHc',
        trackKey: trackEnAsr,
        contentSignature: sigA,
        hasLoadedSubtitles: false,
      }),
    ).toBe('commit')

    // YouTube starts a second timedtext XHR and then aborts it (never commits).
    coord.beginRequest()
    coord.markReady(seq1)

    // A later identical duplicate still sees the ready track instead of losing state.
    const seq3 = coord.beginRequest()
    expect(
      coord.commitResponse({
        seq: seq3,
        videoId: 'tucTnEn7tHc',
        trackKey: trackEnAsr,
        contentSignature: sigA,
        hasLoadedSubtitles: true,
      }),
    ).toBe('duplicate')
  })

  it('deduplicates YouTube back-to-back identical timedtext fetches while punctuation is still streaming', () => {
    const coord = createTimedtextCoordinator()
    const seq1 = coord.beginRequest()
    const seq2 = coord.beginRequest()

    expect(
      coord.commitResponse({
        seq: seq1,
        videoId: 'tucTnEn7tHc',
        trackKey: trackEnAsr,
        contentSignature: sigA,
        hasLoadedSubtitles: false,
      }),
    ).toBe('commit')

    // seq2 returns the same caption track 65ms later while seq1 is still loading.
    expect(
      coord.commitResponse({
        seq: seq2,
        videoId: 'tucTnEn7tHc',
        trackKey: trackEnAsr,
        contentSignature: sigA,
        hasLoadedSubtitles: true,
      }),
    ).toBe('duplicate')

    // seq1 remains the active owner and can still mark the track failed so a later retry commits.
    coord.markFailed(seq1)
    const seq3 = coord.beginRequest()
    expect(
      coord.commitResponse({
        seq: seq3,
        videoId: 'tucTnEn7tHc',
        trackKey: trackEnAsr,
        contentSignature: sigA,
        hasLoadedSubtitles: true,
      }),
    ).toBe('commit')
  })

  it('reloads instead of deduplicating if store subtitles were cleared', () => {
    const coord = createTimedtextCoordinator()
    const seq1 = coord.beginRequest()
    coord.commitResponse({
      seq: seq1,
      videoId: 'tucTnEn7tHc',
      trackKey: trackEnAsr,
      contentSignature: sigA,
      hasLoadedSubtitles: false,
    })
    coord.markReady(seq1)

    const seq2 = coord.beginRequest()
    expect(
      coord.commitResponse({
        seq: seq2,
        videoId: 'tucTnEn7tHc',
        trackKey: trackEnAsr,
        contentSignature: sigA,
        hasLoadedSubtitles: false,
      }),
    ).toBe('commit')
  })

  it('commits when switching caption tracks on the same video and drops older out-of-order responses', () => {
    const coord = createTimedtextCoordinator()
    const seqEn = coord.beginRequest()
    const seqJa = coord.beginRequest()

    // Newer Japanese track finishes first.
    expect(
      coord.commitResponse({
        seq: seqJa,
        videoId: 'tucTnEn7tHc',
        trackKey: trackJa,
        contentSignature: sigB,
        hasLoadedSubtitles: false,
      }),
    ).toBe('commit')

    // Older English track finishes second and must be ignored.
    expect(
      coord.commitResponse({
        seq: seqEn,
        videoId: 'tucTnEn7tHc',
        trackKey: trackEnAsr,
        contentSignature: sigA,
        hasLoadedSubtitles: true,
      }),
    ).toBe('stale')
  })

  it('invalidating the previous video on SPA navigation does not reject an already in-flight request for the new video', () => {
    const coord = createTimedtextCoordinator()
    const seqOld = coord.beginRequest()
    coord.commitResponse({
      seq: seqOld,
      videoId: 'oldVideo',
      trackKey: getTimedtextTrackKey(
        'https://www.youtube.com/api/timedtext?v=oldVideo&lang=en',
      ),
      contentSignature: sigA,
      hasLoadedSubtitles: false,
    })

    // New video's timedtext fires milliseconds before yt-navigate-finish resets oldVideo.
    const seqNew = coord.beginRequest()
    coord.invalidateVideo('oldVideo')

    expect(
      coord.commitResponse({
        seq: seqNew,
        videoId: 'newVideo',
        trackKey: getTimedtextTrackKey(
          'https://www.youtube.com/api/timedtext?v=newVideo&lang=en',
        ),
        contentSignature: sigB,
        hasLoadedSubtitles: false,
      }),
    ).toBe('commit')
  })

  it('rejects stale pre-navigation responses on fast A -> B -> A navigation', () => {
    const coord = createTimedtextCoordinator()
    const seqFirstA = coord.beginRequest()

    // Navigate away from A before seqFirstA finishes.
    coord.invalidateVideo('videoA')

    // Navigate back to A and start a fresh request.
    const seqSecondA = coord.beginRequest()

    expect(
      coord.commitResponse({
        seq: seqFirstA,
        videoId: 'videoA',
        trackKey: trackEnAsr,
        contentSignature: sigA,
        hasLoadedSubtitles: false,
      }),
    ).toBe('stale')

    expect(
      coord.commitResponse({
        seq: seqSecondA,
        videoId: 'videoA',
        trackKey: trackEnAsr,
        contentSignature: sigA,
        hasLoadedSubtitles: false,
      }),
    ).toBe('commit')
  })
})
