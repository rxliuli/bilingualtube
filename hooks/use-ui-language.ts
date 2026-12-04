import { useSyncExternalStore } from 'react'
import {
  applyDocumentLanguage,
  getUiLanguage,
  isUiLanguageSetting,
  setUiLanguage,
  subscribeUiLanguage,
} from '@/lib/i18n'
import { getMergedSettings, type Settings } from '@/lib/settings'

/**
 * Applies the stored `uiLanguage` setting before the first render (preventing
 * a flash of the browser locale) and keeps every open extension page in sync
 * whenever `uiLanguage` changes in `browser.storage.sync`.
 */
export async function startUiLanguage() {
  const apply = (value: unknown) => {
    setUiLanguage(isUiLanguageSetting(value) ? value : 'auto')
    applyDocumentLanguage()
  }

  browser.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'sync' || !('settings' in changes)) return
    const nextSettings = changes.settings.newValue as Settings | undefined
    apply(nextSettings?.uiLanguage)
  })

  const settings = await getMergedSettings()
  apply(settings.uiLanguage)
}

/** Re-renders the calling component subtree whenever the active UI language changes. */
export function useUiLanguage() {
  return useSyncExternalStore(subscribeUiLanguage, getUiLanguage)
}
