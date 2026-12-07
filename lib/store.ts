import type { TimedToken } from './subtitles/PunctuationRestorationModel'
import type { GetTimedtextResp } from './subtitles/youtube-types'

export interface TranslationToken extends TimedToken {
  translated?: string
}

export type SubtitleEntry = {
  videoId: string
  lang: string
  text: GetTimedtextResp
  cues: TranslationToken[]
  /** Latest word-level tokens (with predicted labels & timestamps) for error reporting. */
  tokens?: TimedToken[]
  /** Track processing mode (`en-punct` | `ja-punct` | `sentences` | `raw`). */
  mode?: string
  /** Model version tag when processed by `en-punct` or `ja-punct`. */
  modelVersion?: string
  /**
   * End timestamp (seconds) of the in-progress punctuation restoration prefix.
   * Non-null while streaming punctuation so lookahead translation can avoid
   * translating half-cut frontier cues until the next window completes them.
   */
  restorationFrontierTime?: number | null
}

type Listener = (currentTime: number) => void

const MAX_IN_MEMORY_TRANSLATIONS = 2000

class SubtitleStore {
  subtitle: SubtitleEntry | null = null
  currentTime: number = 0
  translationError: string | null = null

  /**
   * Text-keyed in-memory translation table so translations survive cue array
   * replacement during streaming punctuation restoration and back/forward SPA
   * navigation without mutating detached cue object references.
   */
  private translations: Map<string, string> = new Map()
  private listeners: Set<Listener> = new Set()

  private rememberTranslation(text: string, translated: string) {
    if (!text || !translated) return
    if (this.translations.has(text)) {
      this.translations.delete(text)
    }
    this.translations.set(text, translated)
    if (this.translations.size > MAX_IN_MEMORY_TRANSLATIONS) {
      const oldestKey = this.translations.keys().next().value
      if (oldestKey !== undefined) {
        this.translations.delete(oldestKey)
      }
    }
  }

  setSubtitle(subtitle: SubtitleEntry) {
    for (const cue of subtitle.cues) {
      if (cue.translated) {
        this.rememberTranslation(cue.text, cue.translated)
      } else {
        const cached = this.translations.get(cue.text)
        if (cached) {
          cue.translated = cached
        }
      }
    }
    this.subtitle = subtitle
  }

  /**
   * Persist translated texts into the in-memory table and hydrate any matching
   * cues in the *currently active* `store.subtitle.cues` array (never relying
   * on stale cue object references captured before streaming updates).
   */
  applyTranslations(
    entries: ReadonlyArray<{ text: string; translated?: string }>,
  ): number {
    const batch = new Map<string, string>()
    for (const { text, translated } of entries) {
      if (!text || !translated) continue
      this.rememberTranslation(text, translated)
      batch.set(text, translated)
    }
    if (!this.subtitle || batch.size === 0) {
      return 0
    }
    let updatedLiveCues = 0
    for (const cue of this.subtitle.cues) {
      const translated = batch.get(cue.text)
      if (translated && cue.translated !== translated) {
        cue.translated = translated
        updatedLiveCues++
      }
    }
    return updatedLiveCues
  }

  clearTranslations() {
    this.translations.clear()
    if (this.subtitle) {
      for (const cue of this.subtitle.cues) {
        delete cue.translated
      }
    }
  }

  setTranslationError(error: string | null) {
    if (this.translationError === error) return
    this.translationError = error
    this.listeners.forEach((listener) => listener(this.currentTime))
  }

  setCurrentTime(time: number) {
    this.currentTime = time
    // Notify all listeners
    this.listeners.forEach((listener) => listener(time))
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  abortController: AbortController = new AbortController()
  reset() {
    this.abortController.abort()
    this.subtitle = null
    this.currentTime = 0
    this.translationError = null
    this.abortController = new AbortController()
    this.listeners.forEach((listener) => listener(0))
  }
  getSignal() {
    return this.abortController.signal
  }
}

export const store = new SubtitleStore()
