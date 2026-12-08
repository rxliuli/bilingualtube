import { interceptFetch, interceptXHR, Vista } from '@rxliuli/vista'
import globalStyle from './global.css?inline'
import {
  store,
  type SubtitleEntry,
  type TranslationToken,
} from '../../lib/store'
import { eventMessager } from '@/lib/eventMessage'
import type { GetTimedtextResp } from '../../lib/subtitles/youtube-types'
import { observeElement } from '@/lib/observeElement'
import {
  getDefaultTargetLanguage,
  normalizeLanguageCode,
} from '@/lib/translate/lang'
import type { DisplayMode } from '@/lib/settings'
import {
  convertYoutubeManualSubtitles,
  convertYoutubeToStandardFormat,
  resolveSubtitleTrack,
  sentencesInSubtitles,
  splitBlockTokensToWords,
} from '@/lib/subtitles/subtitle-utils'
import {
  findMatchingSubtitle,
  getCuesToTranslate,
  shouldTriggerTranslation,
} from '@/lib/subtitles/cues-utils'
import {
  EN_PUNCT_MODEL_VERSION,
  JA_PUNCT_MODEL_VERSION,
} from '@/lib/subtitles/PunctuationRestorationModel'
import { extractSubtitleReportContext } from '@/lib/subtitles/errorReport'
import { restorePunctuation } from '@/lib/subtitles/restorePunctuationInSubtitles'
import { mergeRestorationUpdate } from '@/lib/subtitles/restorationMerge'
import { createTranslationGate, TranslateError } from '@/lib/translate/backoff'
import {
  createReconcilingRunner,
  withTimeout,
} from '@/lib/translate/scheduler'
import { mirrorNativeCaptionStyle } from './subtitleStyleMirror'
import {
  getActiveVideoId,
  getVideoIdFromUrl,
  isTimedtextForActiveVideo,
  shouldResetSubtitleForVideo,
  type ActiveVideoContext,
} from '@/lib/subtitles/video-id'
import {
  createTimedtextCoordinator,
  createTimedtextStash,
  fetchOriginalTimedtext,
  getTimedtextContentSignature,
  getTimedtextTrackKey,
  parseTimeParam,
  stripTlangParam,
} from '@/lib/subtitles/timedtext-loader'

// Header to identify internal extension requests
const INTERNAL_REQUEST_HEADER = 'X-BilingualTube-Internal'
const PROXY_READY_EVENT = 'bilingual-tube-proxy-ready'
const PROXY_RETRY_INTERVAL_MS = 400
const PROXY_MAX_ATTEMPTS = 10
const TRANSLATION_REQUEST_TIMEOUT_MS = 30_000

let subtitlesEnabled = false
let currentTargetLanguage: string | undefined
let currentEngine: string | undefined
let currentDisplayMode: DisplayMode = 'bilingual'
let settingsLoaded = false
let proxyReady = false

const timedtextCoordinator = createTimedtextCoordinator()
const timedtextStash = createTimedtextStash(4)

// Captured before Vista wraps `window.fetch` so internal re-fetches bypass our
// interceptor without sending custom headers to YouTube.
let nativeFetch: typeof fetch = window.fetch.bind(window)

type MoviePlayerElement = Element & {
  getVideoData?: () => { video_id?: string } | undefined
  getCurrentTime?: () => number
}

function getActivePlayerVideoId(): string | null {
  const moviePlayer = document.querySelector(
    '#movie_player',
  ) as MoviePlayerElement | null
  if (!moviePlayer) return null
  const rect = moviePlayer.getBoundingClientRect()
  if (rect.width === 0 || rect.height === 0) {
    return null
  }
  return moviePlayer.getVideoData?.()?.video_id || null
}

function getActivePlayerCurrentTime(expectedVideoId?: string): number | null {
  const moviePlayer = document.querySelector(
    '#movie_player',
  ) as MoviePlayerElement | null
  if (!moviePlayer || typeof moviePlayer.getCurrentTime !== 'function') {
    return null
  }
  if (expectedVideoId) {
    const playerVideoId = moviePlayer.getVideoData?.()?.video_id
    if (playerVideoId && playerVideoId !== expectedVideoId) {
      return null
    }
  }
  const time = moviePlayer.getCurrentTime()
  return typeof time === 'number' && Number.isFinite(time) && time >= 0
    ? time
    : null
}

function getActivePlaybackTime(expectedVideoId?: string): number {
  const playerTime = getActivePlayerCurrentTime(expectedVideoId)
  if (playerTime !== null && playerTime > 0) {
    return playerTime
  }
  if (store.currentTime > 0) {
    return store.currentTime
  }
  const urlTime = parseTimeParam(location.href)
  if (urlTime > 0) {
    return urlTime
  }
  return playerTime ?? 0
}

function getActiveVideoContext(): ActiveVideoContext {
  return {
    urlVideoId: getVideoIdFromUrl(location.href),
    playerVideoId: getActivePlayerVideoId(),
  }
}

function isCaptionsToggleEnabled(): boolean {
  const ccButton = document.querySelector('#movie_player .ytp-subtitles-button')
  if (!ccButton) return true
  return ccButton.getAttribute('aria-pressed') !== 'false'
}

function syncSubtitleReadyAttribute() {
  const ready = Boolean(store.subtitle && store.subtitle.cues.length > 0)
  if (ready) {
    document.documentElement.setAttribute('data-bilingualtube-ready', 'true')
  } else {
    document.documentElement.removeAttribute('data-bilingualtube-ready')
  }
}

function setActiveSubtitle(entry: SubtitleEntry) {
  store.setSubtitle(entry)
  syncSubtitleReadyAttribute()
}

function resetSubtitleState(reason: string, videoIdToInvalidate?: string) {
  timedtextCoordinator.invalidateVideo(
    videoIdToInvalidate ?? store.subtitle?.videoId,
  )
  store.reset()
  translationGate.reset()
  translationRunner.invalidate()
  syncSubtitleReadyAttribute()
  console.log(reason)
}

/**
 * Send an idempotent startup message to the ISOLATED-world proxy script,
 * retrying if MAIN ran before ISOLATED finished attaching its listeners.
 * Once the proxy responds (or announces readiness), calls go through directly.
 */
async function sendProxyRequest<T>(send: () => Promise<T>): Promise<T> {
  if (proxyReady) {
    return send()
  }
  for (let attempt = 0; attempt < PROXY_MAX_ATTEMPTS; attempt++) {
    let settled = false
    const result = await new Promise<
      { ok: true; value: T } | { ok: false; retry: true }
    >((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        window.removeEventListener(PROXY_READY_EVENT, onReady)
      }
      const onReady = () => {
        if (settled) return
        settled = true
        cleanup()
        resolve({ ok: false, retry: true })
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        resolve({ ok: false, retry: true })
      }, PROXY_RETRY_INTERVAL_MS)

      window.addEventListener(PROXY_READY_EVENT, onReady, { once: true })
      send().then(
        (value) => {
          proxyReady = true
          if (settled) return
          settled = true
          cleanup()
          resolve({ ok: true, value })
        },
        (error) => {
          proxyReady = true
          if (settled) return
          settled = true
          cleanup()
          reject(error)
        },
      )
    })
    if (result.ok) {
      return result.value
    }
    if (proxyReady) {
      return send()
    }
  }
  return send()
}

export default defineContentScript({
  matches: ['https://www.youtube.com/*'],
  runAt: 'document_start',
  world: 'MAIN',

  async main() {
    console.log('[BilingualTube] Content Script Loaded.')
    window.addEventListener(PROXY_READY_EVENT, () => {
      proxyReady = true
    })
    setupSubtitleInterception()
    setupPageDataUpdatedListener()
    setupTranslationRecoveryListeners()
    eventMessager.onMessage('getSubtitleReportContext', () => {
      const currentTime = getActivePlaybackTime(store.subtitle?.videoId)
      return extractSubtitleReportContext(store.subtitle, currentTime)
    })
    // Inject UI container script and mount overlay (hidden until CC is enabled)
    let cleanupPlayer: (() => void) | null = null
    observeElement({
      selector: '#movie_player',
      onElement: (element) => {
        console.log('[BilingualTube] Movie player element observed')
        cleanupPlayer?.()
        const stopUI = setupSubtitleUI()
        const stopProgress = setupVideoProgressListener(
          element as MoviePlayerElement,
        )
        cleanupPlayer = () => {
          stopProgress()
          stopUI()
        }
        void refreshSubtitleSettings().catch((error) => {
          console.error('[BilingualTube] Failed to refresh settings:', error)
        })
        console.log('[BilingualTube] Content Script Initialized.')
      },
      root: document.documentElement,
    })
  },
})

async function parseTimedtextResponse(
  response: Response,
  url: string,
): Promise<GetTimedtextResp | null> {
  try {
    const bodyText = await response.text()
    if (!bodyText.trim()) {
      console.warn('[BilingualTube] Ignoring empty timedtext response:', url)
      return null
    }
    const resp = JSON.parse(bodyText) as GetTimedtextResp
    if (!resp?.events) {
      console.error('[BilingualTube] Subtitle response parse error: ', url)
      return null
    }
    return resp
  } catch (error) {
    console.error('[BilingualTube] Subtitle response parse error: ', url, error)
    return null
  }
}

function setupSubtitleInterception() {
  // Capture native fetch before Vista wraps it so internal re-fetches of
  // non-`tlang` original tracks bypass our interceptor (preserving the
  // original `requestSeq` without sending custom headers to YouTube).
  nativeFetch = window.fetch.bind(window)
  const vista = new Vista([interceptFetch, interceptXHR])
  // Intercept YouTube subtitle data requests without blocking delivery to the player.
  vista
    .use(async (c, next) => {
      if (!c.req.url.startsWith('https://www.youtube.com/api/timedtext')) {
        await next()
        return
      }
      // Skip processing if it's an internal extension request
      if (c.req.headers.get(INTERNAL_REQUEST_HEADER)) {
        await next()
        return
      }

      const url = c.req.url
      const searchParams = new URL(url).searchParams
      const requestVideoId = searchParams.get('v')
      const rawLang = searchParams.get('lang')
      const tlang = searchParams.get('tlang')
      const kind = searchParams.get('kind')
      const originalUrl = stripTlangParam(url)

      // Only clear stale subtitles early when switching to a *different* active
      // video. Never wipe an already-loaded (or in-flight) subtitle for the
      // same video before `next()` succeeds — YouTube routinely fires a second
      // timedtext XHR and aborts it (`net::ERR_ABORTED`), which would otherwise
      // leave `store.subtitle` permanently null while native captions play.
      const initialContext = getActiveVideoContext()
      if (
        isTimedtextForActiveVideo(requestVideoId, initialContext) &&
        shouldResetSubtitleForVideo(store.subtitle?.videoId, requestVideoId)
      ) {
        resetSubtitleState(
          `[BilingualTube] Subtitle store reset for video ${requestVideoId}.`,
        )
      }

      const requestSeq = timedtextCoordinator.beginRequest()
      try {
        await next()
      } catch (error) {
        // YouTube's server-side `tlang` auto-translate endpoint occasionally
        // redirects to Google's `/sorry` page (failing CORS on XHR) while the
        // original untranslated track still loads normally.
        if (
          originalUrl &&
          tlang &&
          rawLang &&
          requestVideoId &&
          isTimedtextForActiveVideo(requestVideoId, getActiveVideoContext())
        ) {
          void refetchOriginalTimedtext({
            originalUrl,
            videoId: requestVideoId,
            rawLang,
            tlang,
            kind,
            requestSeq,
            fetchImpl: nativeFetch,
          }).catch((refetchError) => {
            console.error(
              '[BilingualTube] Unexpected error re-fetching original subtitles:',
              refetchError,
            )
          })
        }
        throw error
      }

      // Validate active video *after* `next()` so a timedtext request fired
      // milliseconds before SPA `history.pushState` still matches, while hover
      // previews (`#inline-preview-player`) for other videos remain ignored.
      // When a non-active video's timedtext arrives right before SPA URL
      // transition finishes, stash it in memory so `yt-navigate-finish` can
      // hydrate it immediately without waiting for another network fetch.
      const activeContext = getActiveVideoContext()
      if (!isTimedtextForActiveVideo(requestVideoId, activeContext)) {
        if (requestVideoId && rawLang) {
          if (originalUrl && tlang) {
            timedtextStash.set({
              type: 'tlang',
              originalUrl,
              videoId: requestVideoId,
              rawLang,
              tlang,
              kind,
            })
          } else if (!tlang && c.res.status === 200) {
            let stashClone: Response | null = null
            try {
              stashClone = c.res.clone()
            } catch {
              stashClone = null
            }
            if (stashClone) {
              const trackKey = getTimedtextTrackKey(url)
              timedtextStash.setPending(
                requestVideoId,
                parseTimedtextResponse(stashClone, url).then((resp) =>
                  resp
                    ? {
                        type: 'parsed' as const,
                        url,
                        videoId: requestVideoId,
                        rawLang,
                        kind,
                        trackKey,
                        resp,
                      }
                    : null,
                ),
              )
            }
          }
        }
        console.log(
          `[BilingualTube] Ignoring timedtext for non-active video (v=${requestVideoId ?? '-'}, active=${getActiveVideoId(activeContext) ?? '-'}).`,
        )
        return
      }

      if (!rawLang) {
        console.error(
          '[BilingualTube] Subtitle lang not found in request URL: ',
          url,
        )
        return
      }

      // `tlang` marks a YouTube auto-translated track (see resolveSubtitleTrack).
      // Handle before checking `c.res.status !== 200`: YouTube frequently
      // rate-limits server-side auto-translate requests with HTTP 429 while the
      // original untranslated track (without `tlang`) still succeeds with 200.
      if (originalUrl && tlang) {
        void refetchOriginalTimedtext({
          originalUrl,
          videoId: requestVideoId!,
          rawLang,
          tlang,
          kind,
          requestSeq,
          upstreamStatus: c.res.status,
          fetchImpl: nativeFetch,
        }).catch((error) => {
          console.error(
            '[BilingualTube] Unexpected error re-fetching original subtitles:',
            error,
          )
        })
        return
      }

      if (c.res.status !== 200) {
        console.error(
          '[BilingualTube] Subtitle fetch error: ',
          c.res.status,
          url,
        )
        return
      }

      // Clone synchronously before returning so Vista dispatches `load` to
      // YouTube immediately — never hold YouTube's timedtext XHR open while
      // ONNX punctuation restoration (6s+ on long videos, 30s+ in background
      // tabs) or translation API calls run.
      let clonedRes: Response
      try {
        clonedRes = c.res.clone()
      } catch (error) {
        console.error('[BilingualTube] Failed to clone timedtext response:', error)
        return
      }
      void processTimedtextResponse({
        url,
        videoId: requestVideoId!,
        rawLang,
        kind,
        trackKey: getTimedtextTrackKey(url),
        requestSeq,
        response: clonedRes,
      }).catch((error) => {
        console.error(
          '[BilingualTube] Unexpected error processing timedtext response:',
          error,
        )
      })
    })
    .intercept()
  return () => {
    vista.destroy()
  }
}

async function refetchOriginalTimedtext(params: {
  originalUrl: string
  videoId: string
  rawLang: string
  tlang: string
  kind: string | null
  requestSeq: number
  upstreamStatus?: number
  fetchImpl: typeof fetch
}) {
  const {
    originalUrl,
    videoId,
    rawLang,
    tlang,
    kind,
    requestSeq,
    upstreamStatus,
    fetchImpl,
  } = params

  if (
    !isTimedtextForActiveVideo(videoId, getActiveVideoContext()) ||
    timedtextCoordinator.isStale(videoId, requestSeq)
  ) {
    return
  }

  console.log(
    `[BilingualTube] Auto-translated track detected (lang=${rawLang}, tlang=${tlang}, status=${upstreamStatus ?? 'error'}), re-fetching original subtitles.`,
  )

  const result = await fetchOriginalTimedtext({
    originalUrl,
    videoId,
    requestSeq,
    coordinator: timedtextCoordinator,
    isActiveVideo: (id) => isTimedtextForActiveVideo(id, getActiveVideoContext()),
    fetchImpl,
  })

  if (result.status === 'skipped') {
    return
  }
  if (result.status === 'network-error') {
    console.error(
      '[BilingualTube] Failed to re-fetch original subtitles:',
      result.error,
    )
    return
  }
  if (result.status === 'http-error') {
    console.error(
      '[BilingualTube] Original subtitle re-fetch error: ',
      result.httpStatus,
      originalUrl,
    )
    return
  }

  await processTimedtextResponse({
    url: originalUrl,
    videoId,
    rawLang,
    kind,
    trackKey: getTimedtextTrackKey(originalUrl),
    requestSeq,
    response: result.response,
  })
}

async function processTimedtextResponse(params: {
  url: string
  videoId: string
  rawLang: string
  kind: string | null
  trackKey: string
  requestSeq: number
  response: Response
}) {
  const { url, videoId, rawLang, kind, trackKey, requestSeq, response } = params
  const resp = await parseTimedtextResponse(response, url)
  if (!resp) {
    return
  }

  // Remember parsed timedtext for fast recovery on Back/Forward SPA navigation.
  timedtextStash.set({
    type: 'parsed',
    url,
    videoId,
    rawLang,
    kind,
    trackKey,
    resp,
  })

  if (!isTimedtextForActiveVideo(videoId, getActiveVideoContext())) {
    return
  }

  await commitParsedTimedtext({
    videoId,
    rawLang,
    kind,
    trackKey,
    requestSeq,
    resp,
  })
}

async function commitParsedTimedtext(params: {
  videoId: string
  rawLang: string
  kind: string | null
  trackKey: string
  requestSeq: number
  resp: GetTimedtextResp
}) {
  const { videoId, rawLang, kind, trackKey, requestSeq, resp } = params

  if (!isTimedtextForActiveVideo(videoId, getActiveVideoContext())) {
    return
  }

  const contentSignature = getTimedtextContentSignature(resp)
  const hasLoadedSubtitles = Boolean(
    store.subtitle &&
      store.subtitle.videoId === videoId &&
      store.subtitle.cues.length > 0,
  )
  const decision = timedtextCoordinator.commitResponse({
    seq: requestSeq,
    videoId,
    trackKey,
    contentSignature,
    hasLoadedSubtitles,
  })

  if (decision === 'stale') {
    console.log(
      `[BilingualTube] Ignoring stale timedtext response for video ${videoId}.`,
    )
    return
  }

  if (decision === 'duplicate') {
    console.log(
      `[BilingualTube] Duplicate timedtext response for video ${videoId}, keeping active subtitles.`,
    )
    translationGate.reset()
    store.setTranslationError(null)
    const playbackTime = getActivePlaybackTime(videoId)
    store.setCurrentTime(playbackTime)
    void triggerTranslation(playbackTime)
    return
  }

  // Replace any previous subtitle/stream now that we have a valid response.
  store.reset()
  translationGate.reset()
  translationRunner.invalidate()
  syncSubtitleReadyAttribute()
  const signal = store.getSignal()
  console.log(`[BilingualTube] Subtitle store reset for video ${videoId}.`)

  let data = convertYoutubeToStandardFormat(resp)
  const { lang, mode } = resolveSubtitleTrack({
    rawLang,
    tlang: null,
    kind,
    data,
  })
  console.log(
    `[BilingualTube] Subtitle track: lang=${rawLang} (normalized=${lang}) kind=${kind} tlang=- mode=${mode}`,
  )

  if (mode === 'en-punct' || mode === 'ja-punct') {
    const modelVersion =
      mode === 'ja-punct' ? JA_PUNCT_MODEL_VERSION : EN_PUNCT_MODEL_VERSION
    try {
      console.log(
        `[BilingualTube] Auto-generated subtitles detected, using ${mode}`,
      )
      // en-punct maps predictions 1:1 to whitespace-delimited English words;
      // expand newer block-level EN ASR segs into word-level tokens so indices
      // stay aligned. Do NOT split JA tokens on whitespace.
      if (mode === 'en-punct') {
        data = splitBlockTokensToWords(data)
      }
      // Show raw cues immediately while the model loads (hardMaxLength
      // caps unpunctuated runs); the stream below progressively replaces
      // them with punctuation-restored text.
      setActiveSubtitle({
        videoId,
        lang,
        text: resp,
        cues: sentencesInSubtitles(data, lang),
        tokens: data,
        mode,
        modelVersion,
        restorationFrontierTime: null,
      })
      const initialTime = getActivePlaybackTime(videoId)
      store.setCurrentTime(initialTime)
      void triggerTranslation(initialTime)

      const options = await sendProxyRequest(() =>
        eventMessager.sendMessage('getPunctuationOptions'),
      )
      if (
        signal.aborted ||
        !isTimedtextForActiveVideo(videoId, getActiveVideoContext())
      ) {
        console.log('[BilingualTube] Punctuation restoration aborted.')
        return
      }
      // Use streaming, update subtitles after each window is processed
      for await (const processed of restorePunctuation(data, options, lang)) {
        if (
          signal.aborted ||
          !isTimedtextForActiveVideo(videoId, getActiveVideoContext())
        ) {
          console.log('[BilingualTube] Punctuation restoration aborted.')
          return
        }
        const mergedCues = mergeRestorationUpdate(
          processed,
          data,
          store.subtitle?.cues || [],
          lang,
        )
        const combinedTokens =
          processed.length < data.length
            ? processed.concat(data.slice(processed.length))
            : processed
        const restorationFrontierTime =
          processed.length < data.length
            ? (processed[processed.length - 1]?.end ?? null)
            : null

        setActiveSubtitle({
          videoId,
          lang,
          text: resp,
          cues: mergedCues,
          tokens: combinedTokens,
          mode,
          modelVersion,
          restorationFrontierTime,
        })

        // Cheap when nothing changed: only visible untranslated cues are
        // fetched, so this re-translates the cue at the playhead only if
        // restoration just rewrote it.
        const playbackTime = getActivePlaybackTime(videoId)
        store.setCurrentTime(playbackTime)
        void triggerTranslation(playbackTime)
      }
      if (store.subtitle && store.subtitle.videoId === videoId) {
        store.subtitle.restorationFrontierTime = null
      }
      timedtextCoordinator.markReady(requestSeq)
      // Reconcile once restoration settles so paused videos and cues previously
      // deferred at a window seam always receive their final translations.
      const finalPlaybackTime = getActivePlaybackTime(videoId)
      store.setCurrentTime(finalPlaybackTime)
      void triggerTranslation(finalPlaybackTime)
      console.log('[BilingualTube] Auto-generated subtitles processed.')
    } catch (error) {
      if (
        signal.aborted ||
        !isTimedtextForActiveVideo(videoId, getActiveVideoContext())
      ) {
        console.log('[BilingualTube] Punctuation restoration aborted.')
        return
      }
      timedtextCoordinator.markFailed(requestSeq)
      console.error('[BilingualTube] Punctuation restoration failed:', error)
      // Use original data on failure
      const fallbackCues = sentencesInSubtitles(data, lang)
      setActiveSubtitle({
        videoId,
        lang,
        text: resp,
        cues: fallbackCues,
        tokens: data,
        mode,
        restorationFrontierTime: null,
      })
      const playbackTime = getActivePlaybackTime(videoId)
      store.setCurrentTime(playbackTime)
      void triggerTranslation(playbackTime)
    }
  } else if (mode === 'sentences') {
    // Already-clean text with word-level segments: better auto-generated
    // ASR, or a YouTube auto-translated track. Group into sentences; never
    // run the source-language punctuation models.
    console.log('[BilingualTube] Clean subtitles, grouping into sentences.')
    const rawTokens = data
    data = sentencesInSubtitles(data, lang)
    setActiveSubtitle({
      videoId,
      lang,
      text: resp,
      cues: data,
      tokens: rawTokens,
      mode,
      restorationFrontierTime: null,
    })
    timedtextCoordinator.markReady(requestSeq)
    const playbackTime = getActivePlaybackTime(videoId)
    store.setCurrentTime(playbackTime)
    await triggerTranslation(playbackTime)
  } else {
    // Manual captions: events are line-level cues (possibly containing styled
    // multi-seg runs or simultaneous same-timestamp lines).
    const manualCues = convertYoutubeManualSubtitles(resp)
    setActiveSubtitle({
      videoId,
      lang,
      text: resp,
      cues: manualCues,
      tokens: manualCues,
      mode,
      restorationFrontierTime: null,
    })
    timedtextCoordinator.markReady(requestSeq)
    const playbackTime = getActivePlaybackTime(videoId)
    store.setCurrentTime(playbackTime)
    await triggerTranslation(playbackTime)
  }
  console.log('[BilingualTube] response: ', store.subtitle)
}

async function hydrateFromTimedtextStash(videoId: string) {
  const stashed = await timedtextStash.get(videoId)
  if (!stashed) return
  if (
    !isTimedtextForActiveVideo(videoId, getActiveVideoContext()) ||
    store.subtitle?.videoId === videoId ||
    !isCaptionsToggleEnabled()
  ) {
    return
  }

  console.log(
    `[BilingualTube] Hydrating subtitles for video ${videoId} from stashed timedtext.`,
  )
  const requestSeq = timedtextCoordinator.beginRequest()
  if (stashed.type === 'tlang') {
    await refetchOriginalTimedtext({
      originalUrl: stashed.originalUrl,
      videoId: stashed.videoId,
      rawLang: stashed.rawLang,
      tlang: stashed.tlang,
      kind: stashed.kind,
      requestSeq,
      fetchImpl: nativeFetch,
    })
    return
  }
  await commitParsedTimedtext({
    videoId: stashed.videoId,
    rawLang: stashed.rawLang,
    kind: stashed.kind,
    trackKey: stashed.trackKey,
    requestSeq,
    resp: stashed.resp,
  })
}

function setupSubtitleUI() {
  // Hide default subtitle display UI once BilingualTube subtitles are ready
  const style = document.createElement('style')
  style.textContent = globalStyle
  document.head.appendChild(style)
  // Inject subtitle overlay UI component
  const subtitleOverlay = createSubtitleOverlay()
  const stopStyleMirror = mirrorNativeCaptionStyle(subtitleOverlay.element)
  let disposed = false
  let hasRenderedCue = false
  let showingPlaceholder = false
  if (!isLive()) {
    void sendProxyRequest(() => eventMessager.sendMessage('getUiStrings'))
      .then(({ subtitleLoaded }) => {
        if (
          !disposed &&
          !hasRenderedCue &&
          !store.subtitle &&
          !document.querySelector('#movie_player .ytp-caption-segment')
        ) {
          showingPlaceholder = true
          subtitleOverlay.update(subtitleLoaded)
        }
      })
      .catch(() => {})
  }
  let currentCue: TranslationToken | null = null
  let currentError: string | null = null
  let currentDisplayKey = ''
  let renderVersion = 0
  const clean = store.subscribe(async (currentTime) => {
    const signal = store.getSignal()
    const cue = findMatchingSubtitle(store.subtitle?.cues || [], currentTime)
    const translationText = cue?.translated
    const errorText = translationText ? null : store.translationError
    const displayKey = `${currentDisplayMode}:${currentTargetLanguage ?? ''}`

    // Check if there are changes (always clear placeholder on empty reset)
    if (
      !showingPlaceholder &&
      cue?.text === currentCue?.text &&
      translationText === currentCue?.translated &&
      errorText === currentError &&
      displayKey === currentDisplayKey
    ) {
      return
    }

    const seq = ++renderVersion

    if (cue) {
      hasRenderedCue = true
      showingPlaceholder = false
      if (!settingsLoaded) {
        await refreshSubtitleSettings().catch(() => {})
        if (signal.aborted || seq !== renderVersion) {
          return
        }
      }
      // Simplified/Traditional Chinese conversion is implicitly translation-only:
      // same content, different characters, so bilingual display is meaningless.
      const isChineseConversion = isChineseVariantConversion()
      const displayMode = currentDisplayMode
      if (
        translationText &&
        (displayMode === 'translation-only' || isChineseConversion)
      ) {
        // Translation-only: hide the original line. Falls through to bilingual
        // when no translation exists yet (e.g. still translating, or same lang).
        subtitleOverlay.update(translationText)
      } else if (translationText) {
        // Normal case: show original and translation
        subtitleOverlay.update(cue.text, translationText)
      } else if (errorText) {
        // Show actionable translation error beneath the original caption so
        // the user knows why translations stopped (e.g. 402 low balance).
        subtitleOverlay.update(cue.text, errorText, { isError: true })
      } else {
        subtitleOverlay.update(cue.text)
      }
    } else {
      showingPlaceholder = false
      subtitleOverlay.update('')
    }
    currentCue = cue ? JSON.parse(JSON.stringify(cue)) : null
    currentError = errorText
    currentDisplayKey = `${currentDisplayMode}:${currentTargetLanguage ?? ''}`
  })
  return () => {
    disposed = true
    document.head.removeChild(style)
    stopStyleMirror()
    subtitleOverlay.destroy()
    clean()
  }
}

function createSubtitleOverlay() {
  const moviePlayer = document.querySelector('#movie_player')
  if (!moviePlayer) {
    throw new Error('Movie player not found')
  }
  let container = document.querySelector<HTMLDivElement>(
    '#bilingual-tube-subtitle-overlay',
  )
  if (!container) {
    container = document.createElement('div')
    container.id = 'bilingual-tube-subtitle-overlay'
    container.setAttribute('translate', 'no')
    container.classList.add('notranslate')

    // Pre-create two divs
    const originalDiv = document.createElement('div')
    originalDiv.className = 'subtitle-original'

    const translatedDiv = document.createElement('div')
    translatedDiv.className = 'subtitle-translated'

    container.appendChild(originalDiv)
    container.appendChild(translatedDiv)

    moviePlayer.appendChild(container)
  }

  const originalDiv = container.querySelector(
    '#bilingual-tube-subtitle-overlay .subtitle-original',
  ) as HTMLDivElement
  const translatedDiv = container.querySelector(
    '#bilingual-tube-subtitle-overlay .subtitle-translated',
  ) as HTMLDivElement

  return {
    element: container,
    update(
      original: string,
      translated?: string,
      options?: { isError?: boolean },
    ) {
      originalDiv.textContent = original
      translatedDiv.classList.toggle('subtitle-error', Boolean(options?.isError))
      if (translated) {
        translatedDiv.textContent = translated
        translatedDiv.style.display = 'block'
      } else {
        translatedDiv.textContent = ''
        translatedDiv.style.display = 'none'
      }
    },
    destroy() {
      container?.remove()
    },
  }
}

function isLive() {
  return document.querySelector('#movie_player .ytp-live') !== null
}

/**
 * Check if source and target languages are the same (no translation needed)
 * Uses BCP 47 standard for language code comparison
 */
function isSameLanguage(): boolean {
  const sourceLang = store.subtitle?.lang
  if (!sourceLang) return false

  const targetLang = currentTargetLanguage ?? getDefaultTargetLanguage()

  // Normalize to BCP 47 standard format before comparison
  const normalizedSource = normalizeLanguageCode(sourceLang)
  const normalizedTarget = normalizeLanguageCode(targetLang)

  return normalizedSource === normalizedTarget
}

/**
 * Check if it's a conversion between simplified and traditional Chinese
 * Simplified/Traditional Chinese needs translation, but should not display bilingual subtitles (same content, different characters)
 */
function isChineseVariantConversion(): boolean {
  const sourceLang = store.subtitle?.lang
  if (!sourceLang) return false

  const targetLang = currentTargetLanguage ?? getDefaultTargetLanguage()

  const normalizedSource = normalizeLanguageCode(sourceLang)
  const normalizedTarget = normalizeLanguageCode(targetLang)

  // Check if it's a conversion between simplified and traditional Chinese
  const chineseVariants = ['zh-Hans', 'zh-Hant']
  return (
    chineseVariants.includes(normalizedSource) &&
    chineseVariants.includes(normalizedTarget) &&
    normalizedSource !== normalizedTarget
  )
}

// Gates automatic retries so `onVideoProgress` (~4x/sec) doesn't hammer the
// backend when credits run out (402), auth fails (401), or rate limits trip (429).
const translationGate = createTranslationGate({ balanceMode: 'halt' })

// Epoch-aware reconciling runner:
// - Coalesces overlapping triggers while a batch is in flight and runs a
//   follow-up pass once it settles (never dropping updates on paused videos).
// - Invalidates on video switch / settings change so a hung translation from an
//   earlier video can never deadlock subsequent videos.
// - Applies returned translations into `store` by cue text rather than mutating
//   detached cue object references captured before streaming punctuation updates.
const translationRunner = createReconcilingRunner<number>({
  async run(currentTime, ctx) {
    if (!subtitlesEnabled || !translationGate.canAttempt()) {
      return false
    }

    const signal = store.getSignal()
    const isOutdated = () =>
      ctx.isStale() || signal.aborted || !subtitlesEnabled

    try {
      const subtitle = store.subtitle
      const cues = subtitle?.cues ?? []
      const cueOptions = {
        restorationFrontierTime: subtitle?.restorationFrontierTime,
      }
      if (!shouldTriggerTranslation(cues, currentTime, cueOptions)) {
        return false
      }

      if (isSameLanguage()) {
        return false
      }

      const cuesToTranslate = getCuesToTranslate(cues, currentTime, cueOptions)
      if (cuesToTranslate.length === 0) {
        return false
      }

      const texts = cuesToTranslate.map((cue) => cue.text)
      console.log(`[BilingualTube] Translating ${texts.length} cues`)

      const response = await withTimeout(
        eventMessager.sendMessage('translate', texts),
        TRANSLATION_REQUEST_TIMEOUT_MS,
        () =>
          new TranslateError(
            'transient',
            'Translation request timed out — retrying shortly',
          ),
      )
      if (isOutdated()) {
        return false
      }
      if (!response.ok) {
        throw new TranslateError(
          response.kind,
          response.message,
          response.retryAfterMs,
        )
      }
      const translations = response.texts

      translationGate.recordSuccess()
      store.setTranslationError(null)
      store.applyTranslations(
        texts.map((text, index) => ({
          text,
          translated: translations[index],
        })),
      )
      const liveTime = getActivePlaybackTime(store.subtitle?.videoId)
      store.setCurrentTime(liveTime)

      console.log(`[BilingualTube] Translated ${texts.length} cues`)

      // Reconcile immediately if streaming punctuation replaced cues while this
      // request was in flight, leaving new untranslated texts at the playhead.
      const liveSubtitle = store.subtitle
      if (!liveSubtitle) {
        return false
      }
      const liveCueOptions = {
        restorationFrontierTime: liveSubtitle.restorationFrontierTime,
      }
      if (!shouldTriggerTranslation(liveSubtitle.cues, liveTime, liveCueOptions)) {
        return false
      }
      const remaining = getCuesToTranslate(
        liveSubtitle.cues,
        liveTime,
        liveCueOptions,
      )
      const attemptedTexts = new Set(texts)
      return remaining.some((cue) => !attemptedTexts.has(cue.text))
    } catch (error) {
      if (isOutdated()) {
        return false
      }

      const { halted, delayMs, message } = translationGate.recordFailure(error)
      store.setTranslationError(message)

      if (halted) {
        console.error(
          `[BilingualTube] Translation paused (${message}). Switch engine, reconnect, or top up to resume.`,
        )
      } else {
        console.error(
          `[BilingualTube] Translation failed (${message}); retrying after ${Math.round(delayMs / 1000)}s.`,
        )
      }
      return false
    }
  },
})

function triggerTranslation(currentTime: number): Promise<void> {
  return translationRunner.schedule(currentTime)
}

async function refreshSubtitleSettings() {
  const settings = await sendProxyRequest(() =>
    eventMessager.sendMessage('getSettings'),
  )
  const nextEnabled = settings.enabled ?? true
  const nextTargetLanguage = settings.to ?? getDefaultTargetLanguage()
  const nextEngine = settings.engine
  const nextDisplayMode: DisplayMode = settings.displayMode ?? 'bilingual'

  const languageChanged =
    currentTargetLanguage !== undefined &&
    currentTargetLanguage !== nextTargetLanguage
  const engineChanged =
    currentEngine !== undefined && currentEngine !== nextEngine

  if (subtitlesEnabled !== nextEnabled || languageChanged || engineChanged) {
    translationRunner.invalidate()
  }

  subtitlesEnabled = nextEnabled
  currentTargetLanguage = nextTargetLanguage
  currentEngine = nextEngine
  currentDisplayMode = nextDisplayMode
  settingsLoaded = true

  if (languageChanged || engineChanged) {
    store.clearTranslations()
  }

  document.documentElement.setAttribute(
    'data-bilingualtube-enabled',
    String(subtitlesEnabled),
  )

  translationGate.reset()
  store.setTranslationError(null)
  const playbackTime = getActivePlaybackTime(store.subtitle?.videoId)
  store.setCurrentTime(playbackTime)

  if (subtitlesEnabled && store.subtitle) {
    void triggerTranslation(playbackTime)
  }
}

function setupTranslationRecoveryListeners() {
  eventMessager.onMessage('settingsChanged', () => {
    void refreshSubtitleSettings().catch((error) => {
      console.error('[BilingualTube] Failed to refresh settings:', error)
    })
  })

  document.addEventListener('visibilitychange', () => {
    if (
      !subtitlesEnabled ||
      document.visibilityState !== 'visible' ||
      !store.subtitle
    ) {
      return
    }

    // Allow 402 balance re-probe after cooldown, and reconcile any untranslated
    // cue or expired transient/rate-limit backoff when returning to a paused tab.
    translationGate.allowReprobe()
    const playbackTime = getActivePlaybackTime(store.subtitle.videoId)
    store.setCurrentTime(playbackTime)
    void triggerTranslation(playbackTime)
  })
}

function setupVideoProgressListener(moviePlayer: MoviePlayerElement) {
  let attached = false
  let disposed = false
  let retryTimer: ReturnType<typeof setTimeout> | null = null

  const onProgress = (ev: unknown) => {
    const currentTime = ev as number
    store.setCurrentTime(currentTime)
    // Trigger translation
    void triggerTranslation(currentTime)
  }

  const onMediaSync = () => {
    if (!store.subtitle) return
    const playbackTime = getActivePlaybackTime(store.subtitle.videoId)
    store.setCurrentTime(playbackTime)
    void triggerTranslation(playbackTime)
  }

  // YouTube overwrites `#movie_player.addEventListener` with its own player API
  // event bus (for `onVideoProgress`, etc.), so attach native DOM capture
  // listeners directly via `EventTarget.prototype` to catch `<video>` events
  // immediately even if the `<video>` node is replaced.
  EventTarget.prototype.addEventListener.call(
    moviePlayer,
    'seeked',
    onMediaSync,
    true,
  )
  EventTarget.prototype.addEventListener.call(
    moviePlayer,
    'play',
    onMediaSync,
    true,
  )

  const tryAttach = () => {
    if (disposed || attached) return
    if (typeof moviePlayer.getCurrentTime !== 'function') {
      retryTimer = setTimeout(tryAttach, 100)
      return
    }
    attached = true
    moviePlayer.addEventListener('onVideoProgress', onProgress as EventListener)
  }

  tryAttach()

  return () => {
    disposed = true
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
    }
    EventTarget.prototype.removeEventListener.call(
      moviePlayer,
      'seeked',
      onMediaSync,
      true,
    )
    EventTarget.prototype.removeEventListener.call(
      moviePlayer,
      'play',
      onMediaSync,
      true,
    )
    if (attached) {
      moviePlayer.removeEventListener(
        'onVideoProgress',
        onProgress as EventListener,
      )
    }
  }
}

function setupPageDataUpdatedListener() {
  const onPageDataUpdated = () => {
    const activeVideoId = getActiveVideoId(getActiveVideoContext())
    const previousVideoId = store.subtitle?.videoId
    if (shouldResetSubtitleForVideo(previousVideoId, activeVideoId)) {
      resetSubtitleState(
        `[BilingualTube] Navigated to different video, subtitle store reset (active=${activeVideoId ?? '-'}).`,
        previousVideoId,
      )
    }
    if (
      activeVideoId &&
      store.subtitle?.videoId !== activeVideoId &&
      isCaptionsToggleEnabled() &&
      timedtextStash.has(activeVideoId)
    ) {
      void hydrateFromTimedtextStash(activeVideoId).catch((error) => {
        console.error(
          '[BilingualTube] Unexpected error hydrating stashed timedtext:',
          error,
        )
      })
    }
  }
  document.addEventListener('yt-navigate-finish', onPageDataUpdated)
  document.addEventListener('yt-page-data-updated', onPageDataUpdated)
  return () => {
    document.removeEventListener('yt-navigate-finish', onPageDataUpdated)
    document.removeEventListener('yt-page-data-updated', onPageDataUpdated)
  }
}
