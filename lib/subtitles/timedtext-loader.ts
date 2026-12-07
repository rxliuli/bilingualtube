import type { GetTimedtextResp } from './youtube-types'

export type TimedtextCommitDecision = 'commit' | 'duplicate' | 'stale'

interface ActiveTrackState {
  videoId: string
  trackKey: string
  contentSignature: string
  ownerSeq: number
  status: 'loading' | 'ready' | 'failed'
}

export interface TimedtextCommitParams {
  seq: number
  videoId: string
  trackKey: string
  contentSignature: string
  hasLoadedSubtitles: boolean
}

export interface TimedtextCoordinator {
  /** Allocate a monotonic sequence number when a timedtext request starts. */
  beginRequest(): number
  /**
   * Return true if `seq` has already been superseded by a newer committed
   * response or video invalidation for `videoId`.
   */
  isStale(videoId: string, seq: number): boolean
  /**
   * Invalidate pending requests for a specific video (e.g. when navigating away
   * from that video) and clear the active track state.
   */
  invalidateVideo(videoId?: string): void
  /**
   * Decide whether a completed timedtext response should replace the current
   * subtitle store, refresh the existing duplicate track without restarting
   * punctuation restoration, or be dropped as stale.
   */
  commitResponse(params: TimedtextCommitParams): TimedtextCommitDecision
  /** Mark the active track as fully processed (e.g. punctuation completed). */
  markReady(seq: number): void
  /**
   * Mark the active track as failed so a later retry (e.g. user toggling CC
   * off/on) will re-run processing instead of being deduplicated.
   */
  markFailed(seq: number): void
}

/**
 * Parse YouTube's `t` URL query parameter into seconds.
 * Supports `1152s`, `1152`, and HMS forms like `19m12s` or `1h2m3s`.
 */
export function parseTimeParam(url: string): number {
  try {
    const raw = new URL(url).searchParams.get('t')?.trim()
    if (!raw) return 0
    if (/^\d+$/.test(raw)) {
      return Number.parseInt(raw, 10)
    }
    if (/^\d+s$/i.test(raw)) {
      return Number.parseInt(raw.slice(0, -1), 10)
    }
    const hms = raw.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i)
    if (hms && (hms[1] || hms[2] || hms[3])) {
      const hours = hms[1] ? Number.parseInt(hms[1], 10) : 0
      const minutes = hms[2] ? Number.parseInt(hms[2], 10) : 0
      const seconds = hms[3] ? Number.parseInt(hms[3], 10) : 0
      return hours * 3600 + minutes * 60 + seconds
    }
    return 0
  } catch {
    return 0
  }
}

/**
 * Build a stable track identifier from a `/api/timedtext` URL.
 * Ignores volatile auth/session params (`pot`, `ei`, `signature`, `expire`) so
 * duplicate YouTube fetches for the exact same caption track match.
 */
export function getTimedtextTrackKey(url: string): string {
  try {
    const params = new URL(url).searchParams
    return [
      params.get('v') ?? '',
      params.get('lang') ?? '',
      params.get('kind') ?? '',
      params.get('name') ?? '',
      params.get('tlang') ?? '',
    ].join('\0')
  } catch {
    return url
  }
}

/**
 * Strip the `tlang` query parameter from a YouTube `/api/timedtext` URL so the
 * extension can fetch the original untranslated caption track directly.
 * Returns `null` when `tlang` is absent or empty.
 */
export function stripTlangParam(url: string): string | null {
  try {
    const parsed = new URL(url)
    if (!parsed.searchParams.get('tlang')) {
      return null
    }
    parsed.searchParams.delete('tlang')
    return parsed.toString()
  } catch {
    return null
  }
}

/**
 * Compute a lightweight fingerprint of a parsed timedtext payload to confirm
 * whether a duplicate request returned identical caption events.
 */
export function getTimedtextContentSignature(resp: GetTimedtextResp): string {
  const events = resp.events ?? []
  if (events.length === 0) return '0'
  const first = events[0]
  const last = events[events.length - 1]
  const firstText = first?.segs?.map((s) => s.utf8).join('') ?? ''
  const lastText = last?.segs?.map((s) => s.utf8).join('') ?? ''
  return [
    events.length,
    first?.tStartMs ?? 0,
    last?.tStartMs ?? 0,
    last?.dDurationMs ?? 0,
    firstText.slice(0, 64),
    lastText.slice(0, 64),
  ].join('\0')
}

/**
 * Coordinates concurrent, duplicated, aborted, and reordered `/api/timedtext`
 * responses without wiping valid subtitles before a replacement succeeds.
 */
export function createTimedtextCoordinator(): TimedtextCoordinator {
  let nextSeq = 0
  const minValidSeqByVideo = new Map<string, number>()
  let activeTrack: ActiveTrackState | null = null

  return {
    beginRequest() {
      return ++nextSeq
    },

    isStale(videoId: string, seq: number) {
      const minValidSeq = minValidSeqByVideo.get(videoId) ?? 0
      return seq <= minValidSeq
    },

    invalidateVideo(videoId?: string) {
      if (videoId) {
        minValidSeqByVideo.set(videoId, nextSeq)
      }
      if (!videoId || activeTrack?.videoId === videoId) {
        activeTrack = null
      }
    },

    commitResponse({
      seq,
      videoId,
      trackKey,
      contentSignature,
      hasLoadedSubtitles,
    }) {
      const minValidSeq = minValidSeqByVideo.get(videoId) ?? 0
      if (seq <= minValidSeq) {
        return 'stale'
      }
      minValidSeqByVideo.set(videoId, seq)

      if (
        hasLoadedSubtitles &&
        activeTrack !== null &&
        activeTrack.videoId === videoId &&
        activeTrack.trackKey === trackKey &&
        activeTrack.contentSignature === contentSignature &&
        activeTrack.status !== 'failed'
      ) {
        return 'duplicate'
      }

      activeTrack = {
        videoId,
        trackKey,
        contentSignature,
        ownerSeq: seq,
        status: 'loading',
      }
      return 'commit'
    },

    markReady(seq: number) {
      if (activeTrack && activeTrack.ownerSeq === seq) {
        activeTrack.status = 'ready'
      }
    },

    markFailed(seq: number) {
      if (activeTrack && activeTrack.ownerSeq === seq) {
        activeTrack.status = 'failed'
      }
    },
  }
}

export type OriginalTimedtextFetchResult =
  | { status: 'ok'; response: Response }
  | { status: 'skipped'; reason: 'inactive' | 'stale' }
  | { status: 'http-error'; httpStatus: number }
  | { status: 'network-error'; error: unknown }

export interface FetchOriginalTimedtextParams {
  originalUrl: string
  videoId: string
  requestSeq: number
  coordinator: TimedtextCoordinator
  isActiveVideo: (videoId: string) => boolean
  fetchImpl: typeof fetch
}

/**
 * Fetch the original (non-`tlang`) caption track for an intercepted
 * auto-translated timedtext request while preserving its original `requestSeq`
 * and staleness/active-video guards.
 */
export async function fetchOriginalTimedtext(
  params: FetchOriginalTimedtextParams,
): Promise<OriginalTimedtextFetchResult> {
  const {
    originalUrl,
    videoId,
    requestSeq,
    coordinator,
    isActiveVideo,
    fetchImpl,
  } = params

  if (!isActiveVideo(videoId)) {
    return { status: 'skipped', reason: 'inactive' }
  }
  if (coordinator.isStale(videoId, requestSeq)) {
    return { status: 'skipped', reason: 'stale' }
  }

  let response: Response
  try {
    response = await fetchImpl(originalUrl)
  } catch (error) {
    return { status: 'network-error', error }
  }

  if (!isActiveVideo(videoId)) {
    return { status: 'skipped', reason: 'inactive' }
  }
  if (coordinator.isStale(videoId, requestSeq)) {
    return { status: 'skipped', reason: 'stale' }
  }
  if (response.status !== 200) {
    return { status: 'http-error', httpStatus: response.status }
  }

  return { status: 'ok', response }
}

export type StashedTimedtext =
  | {
      type: 'parsed'
      url: string
      videoId: string
      rawLang: string
      kind: string | null
      trackKey: string
      resp: GetTimedtextResp
    }
  | {
      type: 'tlang'
      originalUrl: string
      videoId: string
      rawLang: string
      tlang: string
      kind: string | null
    }

export interface TimedtextStash {
  /** Store an already-parsed (or tlang-refetch) entry for `videoId`. */
  set(entry: StashedTimedtext): void
  /**
   * Synchronously register an in-flight parse promise for `videoId` so an SPA
   * navigation completing milliseconds later can await it without racing.
   */
  setPending(videoId: string, promise: Promise<StashedTimedtext | null>): void
  /**
   * Resolve the most recently stashed entry for `videoId`, awaiting an
   * in-flight parse if needed.
   */
  get(videoId: string): Promise<StashedTimedtext | null>
  /** Check whether a stash entry (resolved or pending) exists for `videoId`. */
  has(videoId: string): boolean
}

/**
 * Tiny bounded LRU stash for recent `/api/timedtext` payloads keyed by videoId.
 * Recovers subtitles when YouTube delivers `/api/timedtext` milliseconds before
 * `history.pushState` / `yt-navigate-finish` or skips re-fetching on Back/Forward.
 */
export function createTimedtextStash(maxEntries = 4): TimedtextStash {
  const entries = new Map<string, Promise<StashedTimedtext | null>>()

  const touch = (videoId: string, promise: Promise<StashedTimedtext | null>) => {
    if (entries.has(videoId)) {
      entries.delete(videoId)
    }
    entries.set(videoId, promise)
    if (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value
      if (oldestKey !== undefined) {
        entries.delete(oldestKey)
      }
    }
  }

  return {
    set(entry) {
      touch(entry.videoId, Promise.resolve(entry))
    },

    setPending(videoId, promise) {
      const guarded = promise.catch(() => null)
      touch(videoId, guarded)
      void guarded.then((resolved) => {
        if (resolved === null && entries.get(videoId) === guarded) {
          entries.delete(videoId)
        }
      })
    },

    async get(videoId) {
      const entryPromise = entries.get(videoId)
      if (!entryPromise) return null
      return entryPromise
    },

    has(videoId) {
      return entries.has(videoId)
    },
  }
}
