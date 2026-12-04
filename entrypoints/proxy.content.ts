import { setUiLanguage, t } from '@/lib/i18n'
import { eventMessager } from '@/lib/eventMessage'
import { messager } from '@/lib/message'

export default defineContentScript({
  matches: ['https://www.youtube.com/*'],
  runAt: 'document_start',
  async main() {
    eventMessager.onMessage('translate', (ev) =>
      messager.sendMessage('translate', ev.data),
    )
    eventMessager.onMessage('getSettings', () =>
      messager.sendMessage('getSettings'),
    )
    eventMessager.onMessage('getUiStrings', async () => {
      const settings = await messager.sendMessage('getSettings')
      setUiLanguage(settings.uiLanguage)
      return {
        subtitleLoaded: t('content.subtitleLoaded'),
      }
    })
    browser.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'sync' || !('settings' in changes)) return
      eventMessager.sendMessage('settingsChanged').catch(() => {})
    })
    eventMessager.onMessage('getPunctuationOptions', () => ({
      wasmUrl: browser.runtime.getURL(
        '/onnxruntime-web/ort-wasm-simd-threaded.wasm',
      ),
      enPunctModelPath: browser.runtime.getURL('/en-punct/model.int8.onnx'),
      enPunctVocabPath: browser.runtime.getURL('/en-punct/vocab.txt'),
      jaPunctModelPath: browser.runtime.getURL('/ja-punct/model.int8.onnx'),
      jaPunctVocabPath: browser.runtime.getURL('/ja-punct/vocab.tsv'),
    }))
    // Bridge active-tab requests from the extension popup to MAIN-world store
    // without requiring extra manifest permissions. Uses sendResponse + return true
    // for Chrome MV3 compatibility without webextension-polyfill.
    browser.runtime.onMessage.addListener(
      (message: unknown, _sender, sendResponse) => {
        if (
          typeof message === 'object' &&
          message !== null &&
          (message as { type?: string }).type ===
            'bilingualtube:getSubtitleReportContext'
        ) {
          void (async () => {
            try {
              const ctx = await eventMessager.sendMessage(
                'getSubtitleReportContext',
              )
              sendResponse(ctx ?? null)
            } catch {
              sendResponse(null)
            }
          })()
          return true
        }
        return undefined
      },
    )
    // Notify the MAIN-world content script that isolated-world message handlers
    // are mounted (handles cases where MAIN executes before ISOLATED at document_start).
    window.dispatchEvent(new CustomEvent('bilingual-tube-proxy-ready'))
  },
})
