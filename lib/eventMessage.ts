import { defineCustomEventMessaging } from '@webext-core/messaging/page'
import type { TranslateResponse } from './message'
import type { Settings } from './settings'
import type { SubtitleReportContext } from './subtitles/errorReport'

export interface ContentUIStrings {
  subtitleLoaded: string
}

export const eventMessager = defineCustomEventMessaging<{
  translate(texts: string[]): Promise<TranslateResponse>
  getSettings(): Promise<Settings>
  getUiStrings(): ContentUIStrings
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
