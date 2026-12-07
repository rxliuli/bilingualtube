import fs from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { GetTimedtextResp } from '@/lib/subtitles/youtube-types'
import {
  createExtensionHarness,
  makeManualCaptions,
  type ExtensionHarness,
} from './harness'

async function loadAsrFixture(): Promise<GetTimedtextResp> {
  const filePath = path.resolve(
    process.cwd(),
    'lib/subtitles/assets/timedtext-mlp-s4-e14.json',
  )
  return JSON.parse(await fs.readFile(filePath, 'utf8')) as GetTimedtextResp
}

describe('BilingualTube subtitle & translation lifecycle E2E', () => {
  let harness: ExtensionHarness
  let longEnAsrFixture: GetTimedtextResp

  beforeAll(async () => {
    longEnAsrFixture = await loadAsrFixture()
    harness = await createExtensionHarness()
  })

  beforeEach(async () => {
    await harness.resetState()
  })

  afterAll(async () => {
    await harness?.close()
  })

  it('baseline: loads manual subtitles and renders bilingual overlay', async () => {
    harness.registerTimedtextFixture(
      'baselineVid',
      makeManualCaptions([
        { start: 0, end: 5, text: 'Hello from BilingualTube.' },
        { start: 5, end: 10, text: 'Second subtitle line.' },
      ]),
    )

    const watch = await harness.openWatchPage('baselineVid', 2)
    await watch.triggerTimedtext({ videoId: 'baselineVid', lang: 'en' })

    const state = await watch.waitForOverlay(
      (s) =>
        s.original === 'Hello from BilingualTube.' &&
        s.translated === 'ZH:Hello from BilingualTube.',
      'baseline bilingual cue rendered',
    )
    expect(state.translatedDisplay).toBe('block')
    expect(state.translatedIsError).toBe(false)
  })

  // Direct reproduction of the Bqli_zdxri8 live bug:
  // Video is PAUSED mid-video while multi-window English ASR punctuation runs.
  // An earlier translation batch (e.g. raw cues or an early frontier window) is
  // still in flight when ONNX punctuation finishes and replaces `store.subtitle.cues`
  // with new cue objects. Previously, `skipWhileRunning` dropped all subsequent
  // triggers and the in-flight translation wrote onto detached old cue objects,
  // leaving the paused video permanently showing English with NO translation.
  it('reconciles translated subtitle after slow in-flight translation completes during paused ASR punctuation streaming', async () => {
    const videoId = 'asrPausedRace'
    const pausedAtSec = 593 // Mid-video (well past window 1)
    harness.registerTimedtextFixture(videoId, longEnAsrFixture)
    harness.translateServer.holdAll()

    const watch = await harness.openWatchPage(videoId, pausedAtSec)
    await watch.triggerTimedtext({
      videoId,
      lang: 'en',
      kind: 'asr',
    })

    // First translation request starts while raw/early cues are active.
    const firstReq = await harness.translateServer.waitForPendingRequest(
      undefined,
      15_000,
    )

    // Hold that translation until the ENTIRE ONNX punctuation restoration finishes
    // (replacing `store.subtitle.cues` across multiple windows while paused).
    await watch.waitForLog('[BilingualTube] Auto-generated subtitles processed.', 30_000)

    // Now allow all future translations to respond immediately, and release the
    // held in-flight request — video remains PAUSED (no onVideoProgress emitted).
    harness.translateServer.autoRespond()
    firstReq.resolve()

    const state = await watch.waitForOverlay(
      (s) =>
        s.original.length > 0 &&
        s.translated === `ZH:${s.original}` &&
        s.translatedDisplay === 'block',
      'restored English cue and matching Chinese translation while paused',
      15_000,
    )
    expect(state.translatedIsError).toBe(false)
    expect(state.original).toMatch(/[.,?!]$/)
  })

  // Regression: `skipWhileRunning(..., () => translationVersion)` did not key by
  // videoId/epoch. If a translation request for Video A hung indefinitely (e.g.
  // stalled upstream/SW), switching to Video B left `running.has(0)` stuck forever,
  // permanently disabling translations for the rest of the tab's lifetime until reload.
  it('does not deadlock Video B translations when Video A has a hung translation request', async () => {
    harness.registerTimedtextFixture(
      'hungVideoA',
      makeManualCaptions([
        { start: 0, end: 10, text: 'Video A line that hangs.' },
      ]),
    )
    harness.registerTimedtextFixture(
      'freshVideoB',
      makeManualCaptions([
        { start: 0, end: 10, text: 'Video B must translate immediately.' },
      ]),
    )

    harness.translateServer.holdAll()
    const watch = await harness.openWatchPage('hungVideoA', 2)
    await watch.triggerTimedtext({ videoId: 'hungVideoA', lang: 'en' })

    // Confirm Video A's translation request is stuck in-flight (never resolved).
    await harness.translateServer.waitForPendingRequest(
      (r) => r.texts.includes('Video A line that hangs.'),
      10_000,
    )

    // Switch to Video B while Video A's HTTP request is still hanging.
    harness.translateServer.autoRespond()
    await watch.spaNavigate('freshVideoB', { startTime: 2 })
    await watch.triggerTimedtext({ videoId: 'freshVideoB', lang: 'en' })

    const state = await watch.waitForOverlay(
      (s) =>
        s.original === 'Video B must translate immediately.' &&
        s.translated === 'ZH:Video B must translate immediately.',
      'Video B bilingual subtitles despite hung Video A translation',
      10_000,
    )
    expect(state.translatedDisplay).toBe('block')
  })

  // Regression: `global.css` hid `#ytp-caption-window-container` unconditionally
  // whenever `data-bilingualtube-enabled="true"`, causing a total blank screen
  // whenever `/api/timedtext` stalled, failed, or hadn't loaded yet.
  it('keeps native YouTube captions visible while timedtext is stalled or failed, and hides them only once subtitles are ready', async () => {
    let releaseTimedtext!: () => void
    const timedtextGate = new Promise<void>((r) => {
      releaseTimedtext = r
    })
    let failNextTimedtext = false

    harness.setTimedtextHandler(async (route, url) => {
      const vid = url.searchParams.get('v')
      if (vid === 'stalledVid') {
        await timedtextGate
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            makeManualCaptions([
              { start: 0, end: 10, text: 'Arrived after stall.' },
            ]),
          ),
        })
        return
      }
      if (failNextTimedtext) {
        await route.fulfill({ status: 500, body: 'Timedtext error' })
        return
      }
      await route.fulfill({ status: 404, body: 'Not found' })
    })

    const watch = await harness.openWatchPage('stalledVid', 2)
    await watch.startTimedtext({ videoId: 'stalledVid', lang: 'en' })

    // While timedtext is stalled (simulating the 30s HTTP/3 hang), native captions
    // must NOT be hidden.
    const whileStalled = await watch.getOverlayState()
    expect(whileStalled.dataEnabled).toBe('true')
    expect(whileStalled.nativeCaptionDisplay).not.toBe('none')

    // Once timedtext arrives and BilingualTube has subtitles, native captions hide
    // and the bilingual overlay takes over.
    releaseTimedtext()
    const onceReady = await watch.waitForOverlay(
      (s) =>
        s.original === 'Arrived after stall.' &&
        s.translated === 'ZH:Arrived after stall.' &&
        s.nativeCaptionDisplay === 'none',
      'bilingual takeover hides native captions once ready',
    )
    expect(onceReady.dataReady).toBe('true')

    // Navigating to a new video whose timedtext fails must restore native captions
    // instead of leaving the player blank.
    failNextTimedtext = true
    await watch.spaNavigate('failedVid', { startTime: 2 })
    await watch.triggerTimedtext({ videoId: 'failedVid', lang: 'en' })

    const afterFailure = await watch.waitForOverlay(
      (s) => s.nativeCaptionDisplay !== 'none' && s.original === '',
      'fallback to native captions when next video timedtext fails',
    )
    expect(afterFailure.dataReady).not.toBe('true')
  })

  // Regression: During YouTube SPA transitions, `/api/timedtext?v=videoB` can
  // complete milliseconds BEFORE `history.pushState` / `yt-navigate-finish`
  // updates the URL from `?v=videoA` to `?v=videoB`. Previously it was dropped
  // permanently as "non-active video", leaving Video B blank forever.
  it('recovers subtitles when Video B timedtext arrives just before SPA URL/navigation finishes', async () => {
    harness.registerTimedtextFixture(
      'navVideoA',
      makeManualCaptions([
        { start: 0, end: 10, text: 'Staying on Video A.' },
      ]),
    )
    harness.registerTimedtextFixture(
      'navVideoB',
      makeManualCaptions([
        { start: 0, end: 10, text: 'Pre-fetched Video B line.' },
      ]),
    )

    const watch = await harness.openWatchPage('navVideoA', 2)
    await watch.triggerTimedtext({ videoId: 'navVideoA', lang: 'en' })
    await watch.waitForOverlay(
      (s) => s.translated === 'ZH:Staying on Video A.',
      'Video A loaded',
    )

    // Video B's timedtext completes BEFORE `history.pushState` updates the URL.
    await watch.triggerTimedtext({ videoId: 'navVideoB', lang: 'en' })

    // While still on Video A, Video A's subtitles must remain untouched.
    const stillA = await watch.getOverlayState()
    expect(stillA.original).toBe('Staying on Video A.')

    // Now SPA navigation completes to Video B WITHOUT re-fetching timedtext.
    await watch.spaNavigate('navVideoB', { startTime: 2 })

    const stateB = await watch.waitForOverlay(
      (s) =>
        s.original === 'Pre-fetched Video B line.' &&
        s.translated === 'ZH:Pre-fetched Video B line.',
      'Video B hydrated from stashed pre-navigation timedtext',
      10_000,
    )
    expect(stateB.translatedDisplay).toBe('block')
  })

  // Regression: `visibilitychange` previously only called `translationGate.allowReprobe()`,
  // which returned `false` for everything except HTTP 402 balance halts. Returning
  // to a paused tab after a transient error never re-triggered translation.
  it('retries translation on visibilitychange while paused after a transient error cooldown expires', async () => {
    harness.registerTimedtextFixture(
      'visRetryVid',
      makeManualCaptions([
        { start: 0, end: 10, text: 'Recover on tab focus.' },
      ]),
    )
    // First translation fails with HTTP 500 (transient, 5s base backoff).
    harness.translateServer.failNext(1, 500, 'Temporary server error')

    const watch = await harness.openWatchPage('visRetryVid', 2)
    await watch.triggerTimedtext({ videoId: 'visRetryVid', lang: 'en' })

    // Confirm error state is shown on the paused video.
    await watch.waitForOverlay(
      (s) => s.original === 'Recover on tab focus.' && s.translatedIsError,
      'transient translation error displayed',
    )

    // Wait for the 5s transient backoff window to expire, then trigger
    // `visibilitychange` (headless Chromium keeps `visibilityState === 'visible'`
    // across tabs on bringToFront, so dispatch the event directly while paused).
    await new Promise((r) => setTimeout(r, 5_300))
    await watch.dispatchVisibilityReturn()

    const recovered = await watch.waitForOverlay(
      (s) =>
        s.original === 'Recover on tab focus.' &&
        s.translated === 'ZH:Recover on tab focus.' &&
        !s.translatedIsError,
      'translation recovered on tab visibilitychange while paused',
      10_000,
    )
    expect(recovered.translatedDisplay).toBe('block')
  })

  // Regression: Navigating A -> B -> back to A when YouTube reuses its internal
  // caption cache without re-fetching `/api/timedtext` for A.
  it('hydrates subtitles immediately on SPA back navigation when YouTube skips re-fetching timedtext', async () => {
    harness.registerTimedtextFixture(
      'backVidA',
      makeManualCaptions([
        { start: 0, end: 10, text: 'Video A remembered line.' },
      ]),
    )
    harness.registerTimedtextFixture(
      'backVidB',
      makeManualCaptions([
        { start: 0, end: 10, text: 'Video B temporary line.' },
      ]),
    )

    const watch = await harness.openWatchPage('backVidA', 2)
    await watch.triggerTimedtext({ videoId: 'backVidA', lang: 'en' })
    await watch.waitForOverlay(
      (s) => s.translated === 'ZH:Video A remembered line.',
      'Video A initial render',
    )

    await watch.spaNavigate('backVidB', { startTime: 2 })
    await watch.triggerTimedtext({ videoId: 'backVidB', lang: 'en' })
    await watch.waitForOverlay(
      (s) => s.translated === 'ZH:Video B temporary line.',
      'Video B render',
    )

    // Navigate back to Video A without firing `/api/timedtext` again.
    await watch.spaNavigate('backVidA', { startTime: 2 })
    const backState = await watch.waitForOverlay(
      (s) =>
        s.original === 'Video A remembered line.' &&
        s.translated === 'ZH:Video A remembered line.',
      'Video A restored from stash on back navigation',
    )
    expect(backState.dataReady).toBe('true')
  })

  // Regression: Seeking while paused (`<video>` `seeked` event, no `onVideoProgress`)
  // should immediately update the displayed subtitle and translate the new region.
  it('updates and translates subtitles when seeking while paused', async () => {
    const cues = Array.from({ length: 15 }, (_, i) => ({
      start: i * 5,
      end: (i + 1) * 5,
      text: `Cue number ${i + 1}.`,
    }))
    harness.registerTimedtextFixture('seekPausedVid', makeManualCaptions(cues))

    const watch = await harness.openWatchPage('seekPausedVid', 2)
    await watch.triggerTimedtext({ videoId: 'seekPausedVid', lang: 'en' })
    await watch.waitForOverlay(
      (s) => s.translated === 'ZH:Cue number 1.',
      'initial cue translated',
    )

    // Seek far past the first 10-cue batch (cue 13 is at 60..65s) while paused.
    await watch.seekWhilePaused(62)
    const seekedState = await watch.waitForOverlay(
      (s) =>
        s.original === 'Cue number 13.' &&
        s.translated === 'ZH:Cue number 13.',
      'cue 13 translated after paused seek',
    )
    expect(seekedState.translatedDisplay).toBe('block')
  })
})
