import { afterEach, describe, expect, it } from 'vitest'
import globalStyle from '../entrypoints/content/global.css?inline'

describe('bilingual subtitle overlay CSS', () => {
  afterEach(() => {
    document.head.querySelectorAll('style[data-test-overlay]').forEach((el) => {
      el.remove()
    })
    document.body.innerHTML = ''
    document.documentElement.removeAttribute('data-bilingualtube-enabled')
    document.documentElement.removeAttribute('data-bilingualtube-ready')
  })

  it('keeps native YouTube captions visible until data-bilingualtube-ready="true" is set', () => {
    document.documentElement.setAttribute('data-bilingualtube-enabled', 'true')

    const style = document.createElement('style')
    style.setAttribute('data-test-overlay', 'true')
    style.textContent = globalStyle
    document.head.appendChild(style)

    const moviePlayer = document.createElement('div')
    moviePlayer.id = 'movie_player'
    const nativeCaptions = document.createElement('div')
    nativeCaptions.id = 'ytp-caption-window-container'
    nativeCaptions.textContent = 'Native caption'
    moviePlayer.appendChild(nativeCaptions)
    document.body.appendChild(moviePlayer)

    expect(getComputedStyle(nativeCaptions).display).not.toBe('none')

    document.documentElement.setAttribute('data-bilingualtube-ready', 'true')
    expect(getComputedStyle(nativeCaptions).display).toBe('none')

    document.documentElement.removeAttribute('data-bilingualtube-ready')
    expect(getComputedStyle(nativeCaptions).display).not.toBe('none')
  })

  it('passes pointer hit-testing through to the video element across both text and empty margins', () => {
    document.documentElement.setAttribute('data-bilingualtube-enabled', 'true')

    const style = document.createElement('style')
    style.setAttribute('data-test-overlay', 'true')
    style.textContent = globalStyle
    document.head.appendChild(style)

    const moviePlayer = document.createElement('div')
    moviePlayer.id = 'movie_player'
    moviePlayer.style.position = 'fixed'
    moviePlayer.style.inset = '0'
    moviePlayer.style.width = '100vw'
    moviePlayer.style.height = '100vh'

    const videoContainer = document.createElement('div')
    videoContainer.className = 'html5-video-container'
    videoContainer.style.position = 'relative'
    videoContainer.style.zIndex = '10'
    videoContainer.style.width = '100%'
    videoContainer.style.height = '100%'

    const video = document.createElement('video')
    video.className = 'video-stream html5-main-video'
    video.style.position = 'absolute'
    video.style.inset = '0'
    video.style.width = '100%'
    video.style.height = '100%'
    videoContainer.appendChild(video)

    const ccButton = document.createElement('button')
    ccButton.className = 'ytp-subtitles-button'
    ccButton.setAttribute('aria-pressed', 'true')

    const overlay = document.createElement('div')
    overlay.id = 'bilingual-tube-subtitle-overlay'
    overlay.className = 'notranslate'
    overlay.style.fontSize = '18px'

    const originalDiv = document.createElement('div')
    originalDiv.className = 'subtitle-original'
    originalDiv.textContent = 'Short cue'

    const translatedDiv = document.createElement('div')
    translatedDiv.className = 'subtitle-translated'
    translatedDiv.textContent = '简短字幕'

    overlay.append(originalDiv, translatedDiv)
    moviePlayer.append(videoContainer, ccButton, overlay)
    document.body.appendChild(moviePlayer)

    expect(getComputedStyle(overlay).display).toBe('flex')
    expect(getComputedStyle(overlay).pointerEvents).toBe('none')
    expect(getComputedStyle(originalDiv).pointerEvents).toBe('none')
    expect(getComputedStyle(translatedDiv).pointerEvents).toBe('none')
    expect(getComputedStyle(overlay).userSelect).toBe('none')

    const overlayRect = overlay.getBoundingClientRect()
    const origRect = originalDiv.getBoundingClientRect()
    const transRect = translatedDiv.getBoundingClientRect()

    // Ensure the container actually spans wider than the short caption lines
    expect(overlayRect.width).toBeGreaterThan(origRect.width + 40)

    // Left transparent margin inside the 65%-wide overlay container
    expect(
      document.elementFromPoint(
        overlayRect.left + 8,
        overlayRect.top + overlayRect.height / 2,
      ),
    ).toBe(video)

    // Right transparent margin inside the overlay container
    expect(
      document.elementFromPoint(
        overlayRect.right - 8,
        overlayRect.top + overlayRect.height / 2,
      ),
    ).toBe(video)

    // Directly over the original and translated subtitle text
    expect(
      document.elementFromPoint(
        origRect.left + origRect.width / 2,
        origRect.top + origRect.height / 2,
      ),
    ).toBe(video)
    expect(
      document.elementFromPoint(
        transRect.left + transRect.width / 2,
        transRect.top + transRect.height / 2,
      ),
    ).toBe(video)
  })
})
