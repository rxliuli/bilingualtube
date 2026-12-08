import http from 'node:http'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  chromium,
  type BrowserContext,
  type Page,
  type Route,
  type Worker,
} from 'playwright'
import type { GetTimedtextResp } from '@/lib/subtitles/youtube-types'

export interface HeldTranslationRequest {
  id: number
  texts: string[]
  resolve: (customTranslations?: string[]) => void
  fail: (status?: number, body?: string) => void
}

export interface RecordedTranslationRequest {
  id: number
  texts: string[]
  timestamp: number
}

export interface MockTranslateServer {
  baseUrl: string
  allRequests: RecordedTranslationRequest[]
  pendingRequests: HeldTranslationRequest[]
  reset: () => void
  holdAll: () => void
  autoRespond: () => void
  failNext: (count: number, status?: number, body?: string) => void
  waitForRequest: (
    predicate?: (req: RecordedTranslationRequest) => boolean,
    timeoutMs?: number,
  ) => Promise<RecordedTranslationRequest>
  waitForPendingRequest: (
    predicate?: (req: HeldTranslationRequest) => boolean,
    timeoutMs?: number,
  ) => Promise<HeldTranslationRequest>
  close: () => Promise<void>
}

function parseNumberedTexts(userContent: string): string[] {
  const texts: string[] = []
  for (const line of userContent.split('\n')) {
    const match = line.match(/^\[(\d+)\]\s*(.*)$/)
    if (match) {
      const idx = Number.parseInt(match[1]!, 10) - 1
      texts[idx] = match[2] ?? ''
    }
  }
  return texts
}

export async function createMockTranslateServer(): Promise<MockTranslateServer> {
  let nextId = 1
  let mode: 'auto' | 'hold' = 'auto'
  let failQueue: Array<{ status: number; body: string }> = []
  const allRequests: RecordedTranslationRequest[] = []
  const pendingRequests: HeldTranslationRequest[] = []
  const requestWaiters: Array<{
    predicate: (req: RecordedTranslationRequest) => boolean
    resolve: (req: RecordedTranslationRequest) => void
  }> = []
  const pendingWaiters: Array<{
    predicate: (req: HeldTranslationRequest) => boolean
    resolve: (req: HeldTranslationRequest) => void
  }> = []

  const sendTranslations = (
    res: http.ServerResponse,
    texts: string[],
    customTranslations?: string[],
  ) => {
    if (res.writableEnded || res.destroyed) return
    const translated =
      customTranslations ?? texts.map((t) => `ZH:${t.replace(/\r?\n/g, ' ')}`)
    const content = translated.map((t, i) => `[${i + 1}] ${t}`).join('\n')
    const payload = JSON.stringify({
      choices: [{ message: { content } }],
    })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(payload)
  }

  const sendError = (
    res: http.ServerResponse,
    status: number,
    body: string,
  ) => {
    if (res.writableEnded || res.destroyed) return
    res.writeHead(status, { 'Content-Type': 'text/plain' })
    res.end(body)
  }

  const server = http.createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
      })
      res.end()
      return
    }
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404)
      res.end('Not found')
      return
    }

    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        const parsed = JSON.parse(raw) as {
          messages?: Array<{ role: string; content: string }>
        }
        const userMessage =
          parsed.messages?.find((m) => m.role === 'user')?.content ?? ''
        const texts = parseNumberedTexts(userMessage)
        const recorded: RecordedTranslationRequest = {
          id: nextId++,
          texts,
          timestamp: Date.now(),
        }
        allRequests.push(recorded)
        for (let i = requestWaiters.length - 1; i >= 0; i--) {
          if (requestWaiters[i]!.predicate(recorded)) {
            const waiter = requestWaiters.splice(i, 1)[0]!
            waiter.resolve(recorded)
          }
        }

        if (failQueue.length > 0) {
          const failure = failQueue.shift()!
          sendError(res, failure.status, failure.body)
          return
        }

        if (mode === 'auto') {
          sendTranslations(res, texts)
          return
        }

        let settled = false
        const held: HeldTranslationRequest = {
          id: recorded.id,
          texts,
          resolve(customTranslations?: string[]) {
            if (settled) return
            settled = true
            const idx = pendingRequests.indexOf(held)
            if (idx !== -1) pendingRequests.splice(idx, 1)
            sendTranslations(res, texts, customTranslations)
          },
          fail(status = 500, body = 'Mock upstream error') {
            if (settled) return
            settled = true
            const idx = pendingRequests.indexOf(held)
            if (idx !== -1) pendingRequests.splice(idx, 1)
            sendError(res, status, body)
          },
        }
        pendingRequests.push(held)
        for (let i = pendingWaiters.length - 1; i >= 0; i--) {
          if (pendingWaiters[i]!.predicate(held)) {
            const waiter = pendingWaiters.splice(i, 1)[0]!
            waiter.resolve(held)
          }
        }
      } catch (error) {
        sendError(
          res,
          400,
          error instanceof Error ? error.message : String(error),
        )
      }
    })
  })

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind mock translation server')
  }
  const baseUrl = `http://127.0.0.1:${address.port}`

  return {
    baseUrl,
    allRequests,
    pendingRequests,
    reset() {
      mode = 'auto'
      failQueue = []
      while (pendingRequests.length > 0) {
        pendingRequests[0]!.fail(500, 'Reset')
      }
      allRequests.length = 0
    },
    holdAll() {
      mode = 'hold'
    },
    autoRespond() {
      mode = 'auto'
    },
    failNext(count: number, status = 500, body = 'Mock upstream error') {
      for (let i = 0; i < count; i++) {
        failQueue.push({ status, body })
      }
    },
    waitForRequest(predicate = () => true, timeoutMs = 15_000) {
      const existing = allRequests.find(predicate)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = requestWaiters.indexOf(entry)
          if (idx !== -1) requestWaiters.splice(idx, 1)
          reject(new Error(`Timed out waiting for translation request (${timeoutMs}ms)`))
        }, timeoutMs)
        const entry = {
          predicate,
          resolve: (req: RecordedTranslationRequest) => {
            clearTimeout(timer)
            resolve(req)
          },
        }
        requestWaiters.push(entry)
      })
    },
    waitForPendingRequest(predicate = () => true, timeoutMs = 15_000) {
      const existing = pendingRequests.find(predicate)
      if (existing) return Promise.resolve(existing)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = pendingWaiters.indexOf(entry)
          if (idx !== -1) pendingWaiters.splice(idx, 1)
          reject(
            new Error(`Timed out waiting for pending translation request (${timeoutMs}ms)`),
          )
        }, timeoutMs)
        const entry = {
          predicate,
          resolve: (req: HeldTranslationRequest) => {
            clearTimeout(timer)
            resolve(req)
          },
        }
        pendingWaiters.push(entry)
      })
    },
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function buildMockYouTubeWatchHtml(initialVideoId: string, initialTime: number): string {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>YouTube E2E Mock</title>
  <style>
    html, body { margin: 0; padding: 0; background: #000; color: #fff; }
    #movie_player {
      position: relative;
      width: 1280px;
      height: 720px;
      background: #111;
      overflow: hidden;
    }
    .html5-video-container, video.html5-main-video {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
    }
    #ytp-caption-window-container {
      position: absolute;
      bottom: 60px;
      left: 0;
      right: 0;
      text-align: center;
      display: block;
    }
    .ytp-caption-segment {
      display: inline-block;
      background: rgba(8, 8, 8, 0.75);
      color: rgb(255, 255, 255);
      font-size: 32px;
      font-family: Roboto, Arial, sans-serif;
    }
    .ytp-subtitles-button {
      position: absolute;
      bottom: 12px;
      right: 12px;
    }
  </style>
</head>
<body>
  <div id="movie_player">
    <div class="html5-video-container">
      <video class="video-stream html5-main-video"></video>
    </div>
    <div id="ytp-caption-window-container">
      <span class="ytp-caption-segment">Native YouTube caption</span>
    </div>
    <button class="ytp-subtitles-button" aria-pressed="true">CC</button>
  </div>
  <script>
    (() => {
      const player = document.getElementById('movie_player');
      const ccBtn = player.querySelector('.ytp-subtitles-button');
      let currentVideoId = ${JSON.stringify(initialVideoId)};
      let currentTime = ${JSON.stringify(initialTime)};
      const progressListeners = new Set();

      player.getVideoData = () => ({ video_id: currentVideoId });
      player.getCurrentTime = () => currentTime;
      // Match real YouTube: #movie_player.addEventListener is a custom player
      // API bus that only handles YouTube player events, not native DOM events.
      player.addEventListener = (type, listener) => {
        if (type === 'onVideoProgress') {
          progressListeners.add(listener);
        }
      };
      player.removeEventListener = (type, listener) => {
        if (type === 'onVideoProgress') {
          progressListeners.delete(listener);
        }
      };

      const activeXhrs = new Map();
      let nextXhrId = 1;

      window.__ytMock = {
        getState() {
          return {
            videoId: currentVideoId,
            currentTime,
            href: location.href,
            progressListenerCount: progressListeners.size,
          };
        },
        setVideo(videoId, time = 0) {
          currentVideoId = videoId;
          currentTime = time;
        },
        setCurrentTime(time) {
          currentTime = time;
        },
        seekWhilePaused(time) {
          currentTime = time;
          const video = player.querySelector('video');
          if (video) {
            video.dispatchEvent(new Event('seeked'));
          }
        },
        emitProgress(time) {
          currentTime = time;
          for (const cb of Array.from(progressListeners)) {
            cb(currentTime);
          }
        },
        setCaptionsEnabled(enabled) {
          ccBtn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
        },
        startTimedtext(url) {
          const id = nextXhrId++;
          const xhr = new XMLHttpRequest();
          activeXhrs.set(id, xhr);
          xhr.open('GET', url, true);
          xhr.addEventListener('loadend', () => {
            activeXhrs.delete(id);
          });
          xhr.send();
          return id;
        },
        abortTimedtext(id) {
          const xhr = activeXhrs.get(id);
          if (xhr) {
            xhr.abort();
            activeXhrs.delete(id);
          }
        },
        fetchTimedtext(url) {
          return new Promise((resolve) => {
            const xhr = new XMLHttpRequest();
            xhr.open('GET', url, true);
            xhr.onload = () => resolve({ ok: true, status: xhr.status });
            xhr.onerror = () => resolve({ ok: false, status: xhr.status, error: true });
            xhr.onabort = () => resolve({ ok: false, status: xhr.status, aborted: true });
            xhr.send();
          });
        },
        spaNavigate(nextVideoId, options = {}) {
          const startTime = options.startTime ?? 0;
          const updateUrl = options.updateUrl ?? true;
          const updatePlayer = options.updatePlayer ?? true;
          const dispatchEvents = options.dispatchEvents ?? true;
          if (updatePlayer) {
            currentVideoId = nextVideoId;
            currentTime = startTime;
          }
          if (updateUrl) {
            const nextUrl = '/watch?v=' + encodeURIComponent(nextVideoId) + (startTime > 0 ? '&t=' + Math.floor(startTime) + 's' : '');
            history.pushState({}, '', nextUrl);
          }
          if (dispatchEvents) {
            document.dispatchEvent(new CustomEvent('yt-navigate-finish'));
            document.dispatchEvent(new CustomEvent('yt-page-data-updated'));
          }
        },
      };
    })();
  </script>
</body>
</html>`
}

export interface OverlayState {
  dataEnabled: string | null
  dataReady: string | null
  original: string
  translated: string
  translatedDisplay: string
  translatedIsError: boolean
  overlayDisplay: string
  nativeCaptionDisplay: string
}

export interface WatchPageHandle {
  page: Page
  logs: string[]
  waitForLog: (substring: string, timeoutMs?: number) => Promise<string>
  getOverlayState: () => Promise<OverlayState>
  waitForOverlay: (
    predicate: (state: OverlayState) => boolean,
    description: string,
    timeoutMs?: number,
  ) => Promise<OverlayState>
  triggerTimedtext: (params: {
    videoId: string
    lang?: string
    kind?: string
    tlang?: string
  }) => Promise<{ ok: boolean; status: number }>
  startTimedtext: (params: {
    videoId: string
    lang?: string
    kind?: string
    tlang?: string
  }) => Promise<number>
  spaNavigate: (
    nextVideoId: string,
    options?: {
      startTime?: number
      updateUrl?: boolean
      updatePlayer?: boolean
      dispatchEvents?: boolean
    },
  ) => Promise<void>
  setCurrentTime: (time: number) => Promise<void>
  seekWhilePaused: (time: number) => Promise<void>
  emitProgress: (time: number) => Promise<void>
  dispatchVisibilityReturn: () => Promise<void>
}

export type TimedtextRouteHandler = (
  route: Route,
  url: URL,
) => Promise<void> | void

export interface ExtensionHarness {
  context: BrowserContext
  serviceWorker: Worker
  translateServer: MockTranslateServer
  setTimedtextHandler: (handler: TimedtextRouteHandler) => void
  registerTimedtextFixture: (videoId: string, payload: GetTimedtextResp) => void
  resetState: () => Promise<void>
  openWatchPage: (videoId: string, startTime?: number) => Promise<WatchPageHandle>
  close: () => Promise<void>
}

export function buildTimedtextUrl(params: {
  videoId: string
  lang?: string
  kind?: string
  tlang?: string
}): string {
  const url = new URL('https://www.youtube.com/api/timedtext')
  url.searchParams.set('v', params.videoId)
  url.searchParams.set('lang', params.lang ?? 'en')
  if (params.kind) {
    url.searchParams.set('kind', params.kind)
  }
  if (params.tlang) {
    url.searchParams.set('tlang', params.tlang)
  }
  url.searchParams.set('fmt', 'json3')
  return url.toString()
}

export function makeManualCaptions(
  lines: Array<{ start: number; end: number; text: string }>,
): GetTimedtextResp {
  return {
    events: lines.map((line) => ({
      tStartMs: Math.round(line.start * 1000),
      dDurationMs: Math.round((line.end - line.start) * 1000),
      segs: [{ utf8: line.text }],
    })),
  }
}

export async function createExtensionHarness(): Promise<ExtensionHarness> {
  const extensionPath = path.resolve(process.cwd(), '.output/chrome-mv3')
  try {
    await fs.access(path.join(extensionPath, 'manifest.json'))
  } catch {
    throw new Error(
      `Built extension not found at ${extensionPath}. Run "pnpm build" before E2E tests.`,
    )
  }

  const translateServer = await createMockTranslateServer()
  const userDataDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'bilingualtube-e2e-'),
  )

  const context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: !process.env.HEADED,
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
      '--no-sandbox',
    ],
  })

  let serviceWorker = context.serviceWorkers()[0]
  if (!serviceWorker) {
    serviceWorker = await context.waitForEvent('serviceworker', {
      timeout: 15_000,
    })
  }

  let settingsRunId = 0
  const applySettings = async () => {
    settingsRunId++
    await serviceWorker!.evaluate(
      async ({ baseUrl, model }) => {
        await (globalThis as any).chrome.storage.sync.set({
          settings: {
            enabled: true,
            to: 'zh-Hans',
            engine: 'openai',
            displayMode: 'bilingual',
            'openai.apiKey': 'e2e-test-key',
            'openai.baseUrl': baseUrl,
            'openai.model': model,
          },
        })
      },
      { baseUrl: translateServer.baseUrl, model: `mock-model-${settingsRunId}` },
    )
  }

  const clearIndexedDb = async () => {
    await serviceWorker!.evaluate(async () => {
      await new Promise<void>((resolve) => {
        const req = indexedDB.open('bilingual-tube', 1)
        req.onupgradeneeded = () => {
          const db = req.result
          if (!db.objectStoreNames.contains('translations')) {
            const store = db.createObjectStore('translations', { keyPath: 'key' })
            store.createIndex('ts', 'ts')
          }
        }
        req.onsuccess = () => {
          const db = req.result
          if (!db.objectStoreNames.contains('translations')) {
            db.close()
            resolve()
            return
          }
          const tx = db.transaction('translations', 'readwrite')
          tx.objectStore('translations').clear()
          tx.oncomplete = () => {
            db.close()
            resolve()
          }
          tx.onerror = () => {
            db.close()
            resolve()
          }
        }
        req.onerror = () => resolve()
      })
    })
  }

  await applySettings()

  const fixtures = new Map<string, GetTimedtextResp>()
  let customTimedtextHandler: TimedtextRouteHandler | null = null

  await context.route('https://www.youtube.com/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname === '/watch') {
      const videoId = url.searchParams.get('v') ?? 'defaultVideo'
      const rawT = url.searchParams.get('t') ?? '0'
      const initialTime = Number.parseInt(rawT.replace(/s$/i, ''), 10) || 0
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: buildMockYouTubeWatchHtml(videoId, initialTime),
      })
      return
    }
    if (url.pathname === '/api/timedtext') {
      if (customTimedtextHandler) {
        await customTimedtextHandler(route, url)
        return
      }
      const videoId = url.searchParams.get('v') ?? ''
      const payload = fixtures.get(videoId)
      if (!payload) {
        await route.fulfill({ status: 404, body: 'Fixture not registered' })
        return
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify(payload),
      })
      return
    }
    await route.fulfill({ status: 204, body: '' })
  })

  return {
    context,
    serviceWorker,
    translateServer,
    setTimedtextHandler(handler) {
      customTimedtextHandler = handler
    },
    registerTimedtextFixture(videoId, payload) {
      fixtures.set(videoId, payload)
    },
    async resetState() {
      customTimedtextHandler = null
      fixtures.clear()
      translateServer.reset()
      await clearIndexedDb()
      await applySettings()
      for (const page of context.pages()) {
        if (!page.isClosed()) {
          await page.close().catch(() => {})
        }
      }
    },
    async openWatchPage(videoId: string, startTime = 0): Promise<WatchPageHandle> {
      const page = await context.newPage()
      const logs: string[] = []
      const logWaiters: Array<{
        substring: string
        resolve: (line: string) => void
      }> = []

      page.on('console', (msg) => {
        const text = msg.text()
        logs.push(text)
        for (let i = logWaiters.length - 1; i >= 0; i--) {
          if (text.includes(logWaiters[i]!.substring)) {
            const waiter = logWaiters.splice(i, 1)[0]!
            waiter.resolve(text)
          }
        }
      })

      const url = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}${
        startTime > 0 ? `&t=${Math.floor(startTime)}s` : ''
      }`
      await page.goto(url, { waitUntil: 'domcontentloaded' })
      await page.waitForFunction(
        () =>
          document.documentElement.getAttribute('data-bilingualtube-enabled') ===
            'true' &&
          document.querySelector('#bilingual-tube-subtitle-overlay') !== null &&
          ((window as any).__ytMock?.getState?.().progressListenerCount ?? 0) >
            0,
        { timeout: 15_000 },
      )

      const getOverlayState = async (): Promise<OverlayState> => {
        return page.evaluate(() => {
          const overlay = document.querySelector('#bilingual-tube-subtitle-overlay')
          const orig = overlay?.querySelector('.subtitle-original')
          const trans = overlay?.querySelector('.subtitle-translated')
          const nativeCap = document.querySelector('#ytp-caption-window-container')
          return {
            dataEnabled: document.documentElement.getAttribute(
              'data-bilingualtube-enabled',
            ),
            dataReady: document.documentElement.getAttribute(
              'data-bilingualtube-ready',
            ),
            original: orig?.textContent ?? '',
            translated: trans?.textContent ?? '',
            translatedDisplay: trans ? getComputedStyle(trans).display : 'none',
            translatedIsError:
              trans?.classList.contains('subtitle-error') ?? false,
            overlayDisplay: overlay ? getComputedStyle(overlay).display : 'none',
            nativeCaptionDisplay: nativeCap
              ? getComputedStyle(nativeCap).display
              : 'none',
          }
        })
      }

      const waitForOverlay = async (
        predicate: (state: OverlayState) => boolean,
        description: string,
        timeoutMs = 15_000,
      ): Promise<OverlayState> => {
        const deadline = Date.now() + timeoutMs
        let lastState = await getOverlayState()
        while (Date.now() < deadline) {
          if (predicate(lastState)) {
            return lastState
          }
          await new Promise((r) => setTimeout(r, 80))
          lastState = await getOverlayState()
        }
        throw new Error(
          `Timed out waiting for overlay (${description}). Last state: ${JSON.stringify(lastState)}\nRecent logs:\n${logs.slice(-20).join('\n')}`,
        )
      }

      return {
        page,
        logs,
        waitForLog(substring: string, timeoutMs = 20_000) {
          const existing = logs.find((l) => l.includes(substring))
          if (existing) return Promise.resolve(existing)
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              const idx = logWaiters.indexOf(entry)
              if (idx !== -1) logWaiters.splice(idx, 1)
              reject(
                new Error(
                  `Timed out waiting for console log "${substring}" (${timeoutMs}ms).\nRecent logs:\n${logs.slice(-20).join('\n')}`,
                ),
              )
            }, timeoutMs)
            const entry = {
              substring,
              resolve: (line: string) => {
                clearTimeout(timer)
                resolve(line)
              },
            }
            logWaiters.push(entry)
          })
        },
        getOverlayState,
        waitForOverlay,
        async triggerTimedtext(params) {
          const reqUrl = buildTimedtextUrl(params)
          return page.evaluate(
            (u) => (window as any).__ytMock.fetchTimedtext(u),
            reqUrl,
          )
        },
        async startTimedtext(params) {
          const reqUrl = buildTimedtextUrl(params)
          return page.evaluate(
            (u) => (window as any).__ytMock.startTimedtext(u),
            reqUrl,
          )
        },
        async spaNavigate(nextVideoId, options) {
          await page.evaluate(
            ({ id, opts }) => (window as any).__ytMock.spaNavigate(id, opts),
            { id: nextVideoId, opts: options ?? {} },
          )
        },
        async setCurrentTime(time) {
          await page.evaluate(
            (t) => (window as any).__ytMock.setCurrentTime(t),
            time,
          )
        },
        async seekWhilePaused(time) {
          await page.evaluate(
            (t) => (window as any).__ytMock.seekWhilePaused(t),
            time,
          )
        },
        async emitProgress(time) {
          await page.evaluate(
            (t) => (window as any).__ytMock.emitProgress(t),
            time,
          )
        },
        async dispatchVisibilityReturn() {
          await page.evaluate(() => {
            document.dispatchEvent(new Event('visibilitychange'))
          })
        },
      }
    },
    async close() {
      await context.close().catch(() => {})
      await translateServer.close().catch(() => {})
      await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {})
    },
  }
}
