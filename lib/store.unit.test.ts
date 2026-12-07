import { beforeEach, describe, expect, it } from 'vitest'
import { store, type TranslationToken } from './store'

describe('SubtitleStore translation hydration', () => {
  beforeEach(() => {
    store.reset()
    store.clearTranslations()
  })

  it('applies translations to the live cue objects even after store.setSubtitle replaces the cue array', () => {
    const oldCue: TranslationToken = {
      start: 10,
      end: 15,
      text: 'Restored sentence.',
    }
    store.setSubtitle({
      videoId: 'vid1',
      lang: 'en',
      text: { events: [] },
      cues: [oldCue],
    })

    // Simulate streaming punctuation replacing `store.subtitle.cues` with brand
    // new cue object instances while a translation batch was still in flight.
    const newCue = { start: 10, end: 15, text: 'Restored sentence.' }
    store.setSubtitle({
      videoId: 'vid1',
      lang: 'en',
      text: { events: [] },
      cues: [newCue],
    })

    const updated = store.applyTranslations([
      { text: 'Restored sentence.', translated: '恢复后的句子。' },
    ])

    expect(updated).toBe(1)
    expect(store.subtitle?.cues[0]?.translated).toBe('恢复后的句子。')
    expect(oldCue.translated).toBeUndefined()
  })

  it('hydrates newly set subtitles from remembered translations and clears them on clearTranslations()', () => {
    store.setSubtitle({
      videoId: 'vid1',
      lang: 'en',
      text: { events: [] },
      cues: [{ start: 0, end: 5, text: 'Hello world.' }],
    })
    store.applyTranslations([{ text: 'Hello world.', translated: '你好世界。' }])

    // Subsequent cue array replacement automatically inherits the cached translation.
    store.setSubtitle({
      videoId: 'vid1',
      lang: 'en',
      text: { events: [] },
      cues: [{ start: 0, end: 5, text: 'Hello world.' }],
    })
    expect(store.subtitle?.cues[0]?.translated).toBe('你好世界。')

    store.clearTranslations()
    expect(store.subtitle?.cues[0]?.translated).toBeUndefined()
  })
})
