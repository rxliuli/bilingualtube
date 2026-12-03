import { defineCustomEventMessaging } from '@webext-core/messaging/page'
import type { Settings } from './settings'
import type { SubtitleReportContext } from './subtitles/errorReport'

export const eventMessager = defineCustomEventMessaging<{
  translate(texts: string[]): Promise<string[]>
  getSettings(): Promise<Settings>
  settingsChanged(): void
  getPunctuationOptions(): {
    wasmUrl: string
    enPunctModelPath: string
    enPunctVocabPath: string
    jaPunctModelPath: string
    jaPunctVocabPath: string
  }
  getSubtitleReportContext(): SubtitleReportContext | null
}>({
  namespace: 'bilingual-tube-event-message',
})
