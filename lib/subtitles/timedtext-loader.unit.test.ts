import { describe, expect, it, vi } from 'vitest'
import {
  createTimedtextCoordinator,
  createTimedtextStash,
  fetchOriginalTimedtext,
  getTimedtextContentSignature,
  getTimedtextTrackKey,
  parseTimeParam,
  stripTlangParam,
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

describe('stripTlangParam', () => {
  it('removes tlang while preserving auth and track params', () => {
    const withTlang =
      'https://www.youtube.com/api/timedtext?v=XUqDddNo_FM&lang=en-US&potc=1&pot=TOKEN%3D%3D&fmt=json3&tlang=ja&c=WEB'
    const stripped = stripTlangParam(withTlang)
    expect(stripped).not.toBeNull()
    const parsed = new URL(stripped!)
    expect(parsed.searchParams.get('tlang')).toBeNull()
    expect(parsed.searchParams.get('v')).toBe('XUqDddNo_FM')
    expect(parsed.searchParams.get('lang')).toBe('en-US')
    expect(parsed.searchParams.get('pot')).toBe('TOKEN==')
    expect(parsed.searchParams.get('fmt')).toBe('json3')
  })

  it('returns null when tlang is absent, empty, or url is invalid', () => {
    expect(
      stripTlangParam(
        'https://www.youtube.com/api/timedtext?v=XUqDddNo_FM&lang=en-US&fmt=json3',
      ),
    ).toBeNull()
    expect(
      stripTlangParam(
        'https://www.youtube.com/api/timedtext?v=XUqDddNo_FM&lang=en-US&tlang=',
      ),
    ).toBeNull()
    expect(stripTlangParam('not a url')).toBeNull()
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

  it('reports staleness per video without affecting other videos', () => {
    const coord = createTimedtextCoordinator()
    const seqA1 = coord.beginRequest()
    const seqB1 = coord.beginRequest()
    const seqA2 = coord.beginRequest()

    expect(coord.isStale('videoA', seqA1)).toBe(false)
    expect(coord.isStale('videoB', seqB1)).toBe(false)

    coord.commitResponse({
      seq: seqA2,
      videoId: 'videoA',
      trackKey: trackEnAsr,
      contentSignature: sigA,
      hasLoadedSubtitles: false,
    })

    expect(coord.isStale('videoA', seqA1)).toBe(true)
    expect(coord.isStale('videoA', seqA2)).toBe(true)
    expect(coord.isStale('videoB', seqB1)).toBe(false)
  })
})

describe('fetchOriginalTimedtext', () => {
  const originalUrl =
    'https://www.youtube.com/api/timedtext?v=XUqDddNo_FM&lang=en-US&fmt=json3'
  const trackEnUs = getTimedtextTrackKey(originalUrl)
  const trackZhCn = getTimedtextTrackKey(
    'https://www.youtube.com/api/timedtext?v=XUqDddNo_FM&lang=zh-CN&fmt=json3',
  )
  const sigEn = getTimedtextContentSignature(sampleResp('english cue'))
  const sigZh = getTimedtextContentSignature(sampleResp('chinese cue'))

  it('fetches the original track and preserves requestSeq for commit after an upstream tlang 429', async () => {
    const coord = createTimedtextCoordinator()
    const seqTlang = coord.beginRequest()
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify(sampleResp('english cue')), { status: 200 }),
    )

    const result = await fetchOriginalTimedtext({
      originalUrl,
      videoId: 'XUqDddNo_FM',
      requestSeq: seqTlang,
      coordinator: coord,
      isActiveVideo: (id) => id === 'XUqDddNo_FM',
      fetchImpl,
    })

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl).toHaveBeenCalledWith(originalUrl)
    expect(result.status).toBe('ok')
    expect(
      coord.commitResponse({
        seq: seqTlang,
        videoId: 'XUqDddNo_FM',
        trackKey: trackEnUs,
        contentSignature: sigEn,
        hasLoadedSubtitles: false,
      }),
    ).toBe('commit')
  })

  it('skips fetching without network call when a newer manual track switch already committed', async () => {
    const coord = createTimedtextCoordinator()
    const seqOldTlang = coord.beginRequest()
    const seqNewZh = coord.beginRequest()

    coord.commitResponse({
      seq: seqNewZh,
      videoId: 'XUqDddNo_FM',
      trackKey: trackZhCn,
      contentSignature: sigZh,
      hasLoadedSubtitles: false,
    })

    const fetchImpl = vi.fn<typeof fetch>()
    const result = await fetchOriginalTimedtext({
      originalUrl,
      videoId: 'XUqDddNo_FM',
      requestSeq: seqOldTlang,
      coordinator: coord,
      isActiveVideo: (id) => id === 'XUqDddNo_FM',
      fetchImpl,
    })

    expect(result).toEqual({ status: 'skipped', reason: 'stale' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('drops the re-fetched response if a newer track committed while the fetch was in flight', async () => {
    const coord = createTimedtextCoordinator()
    const seqOldTlang = coord.beginRequest()
    const seqNewZh = coord.beginRequest()

    const fetchImpl = vi.fn<typeof fetch>(async () => {
      // Newer track commits before the tlang fallback fetch settles.
      coord.commitResponse({
        seq: seqNewZh,
        videoId: 'XUqDddNo_FM',
        trackKey: trackZhCn,
        contentSignature: sigZh,
        hasLoadedSubtitles: false,
      })
      return new Response(JSON.stringify(sampleResp('english cue')), { status: 200 })
    })

    const result = await fetchOriginalTimedtext({
      originalUrl,
      videoId: 'XUqDddNo_FM',
      requestSeq: seqOldTlang,
      coordinator: coord,
      isActiveVideo: (id) => id === 'XUqDddNo_FM',
      fetchImpl,
    })

    expect(result).toEqual({ status: 'skipped', reason: 'stale' })
  })

  it('skips when video becomes inactive before or during the re-fetch', async () => {
    const coord = createTimedtextCoordinator()
    const seq1 = coord.beginRequest()
    const fetchImpl = vi.fn<typeof fetch>()

    expect(
      await fetchOriginalTimedtext({
        originalUrl,
        videoId: 'XUqDddNo_FM',
        requestSeq: seq1,
        coordinator: coord,
        isActiveVideo: () => false,
        fetchImpl,
      }),
    ).toEqual({ status: 'skipped', reason: 'inactive' })
    expect(fetchImpl).not.toHaveBeenCalled()

    let active = true
    const seq2 = coord.beginRequest()
    const fetchImplDuringNav = vi.fn<typeof fetch>(async () => {
      active = false
      return new Response(JSON.stringify(sampleResp('english cue')), { status: 200 })
    })
    expect(
      await fetchOriginalTimedtext({
        originalUrl,
        videoId: 'XUqDddNo_FM',
        requestSeq: seq2,
        coordinator: coord,
        isActiveVideo: () => active,
        fetchImpl: fetchImplDuringNav,
      }),
    ).toEqual({ status: 'skipped', reason: 'inactive' })
  })

  it('reports http-error and network-error cleanly without throwing', async () => {
    const coord = createTimedtextCoordinator()

    const httpResult = await fetchOriginalTimedtext({
      originalUrl,
      videoId: 'XUqDddNo_FM',
      requestSeq: coord.beginRequest(),
      coordinator: coord,
      isActiveVideo: () => true,
      fetchImpl: async () => new Response('rate limited', { status: 429 }),
    })
    expect(httpResult).toEqual({ status: 'http-error', httpStatus: 429 })

    const err = new TypeError('Failed to fetch')
    const networkResult = await fetchOriginalTimedtext({
      originalUrl,
      videoId: 'XUqDddNo_FM',
      requestSeq: coord.beginRequest(),
      coordinator: coord,
      isActiveVideo: () => true,
      fetchImpl: async () => {
        throw err
      },
    })
    expect(networkResult).toEqual({ status: 'network-error', error: err })
  })
})

describe('createTimedtextStash', () => {
  it('awaits synchronously registered pending parses without racing navigation', async () => {
    const stash = createTimedtextStash(3)
    let resolveParse!: (val: ReturnType<typeof sampleResp>) => void
    const pendingResp = new Promise<ReturnType<typeof sampleResp>>((r) => {
      resolveParse = r
    })

    stash.setPending(
      'vidB',
      pendingResp.then((resp) => ({
        type: 'parsed' as const,
        url: 'https://www.youtube.com/api/timedtext?v=vidB&lang=en',
        videoId: 'vidB',
        rawLang: 'en',
        kind: null,
        trackKey: 'vidB\0en\0\0\0',
        resp,
      })),
    )

    expect(stash.has('vidB')).toBe(true)
    const getPromise = stash.get('vidB')
    resolveParse(sampleResp('pre-fetched B'))

    const result = await getPromise
    expect(result?.type).toBe('parsed')
    if (result?.type === 'parsed') {
      expect(result.videoId).toBe('vidB')
      expect(result.resp.events[0]?.segs?.[0]?.utf8).toBe('pre-fetched B')
    }
  })

  it('evicts oldest entries beyond maxEntries and drops failed pending parses', async () => {
    const stash = createTimedtextStash(2)
    stash.set({
      type: 'tlang',
      originalUrl: 'https://www.youtube.com/api/timedtext?v=v1&lang=en',
      videoId: 'v1',
      rawLang: 'en',
      tlang: 'zh-Hans',
      kind: 'asr',
    })
    stash.set({
      type: 'tlang',
      originalUrl: 'https://www.youtube.com/api/timedtext?v=v2&lang=en',
      videoId: 'v2',
      rawLang: 'en',
      tlang: 'zh-Hans',
      kind: 'asr',
    })
    stash.set({
      type: 'tlang',
      originalUrl: 'https://www.youtube.com/api/timedtext?v=v3&lang=en',
      videoId: 'v3',
      rawLang: 'en',
      tlang: 'zh-Hans',
      kind: 'asr',
    })

    expect(await stash.get('v1')).toBeNull()
    expect((await stash.get('v2'))?.videoId).toBe('v2')
    expect((await stash.get('v3'))?.videoId).toBe('v3')

    stash.setPending('broken', Promise.reject(new Error('parse failed')))
    expect(await stash.get('broken')).toBeNull()
    expect(stash.has('broken')).toBe(false)
  })
})
