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
    browser.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'sync' || !('settings' in changes)) return
      eventMessager.sendMessage('settingsChanged').catch(() => {})
    })
    eventMessager.onMessage('getPunctuationOptions', () => ({
      wasmUrl: browser.runtime.getURL(
        '/onnxruntime-web/ort-wasm-simd-threaded.wasm',
      ),
      sherpaModelPath: browser.runtime.getURL(
        '/sherpa-onnx-online-punct-en-2024-08-06/model.int8.onnx',
      ),
      sherpaVocabPath: browser.runtime.getURL(
        '/sherpa-onnx-online-punct-en-2024-08-06/bpe.vocab',
      ),
      cjkPunctModelPath: browser.runtime.getURL(
        '/cjk-punct-ja/model.int8.onnx',
      ),
      cjkPunctVocabPath: browser.runtime.getURL('/cjk-punct-ja/vocab.json'),
    }))
    // Notify the MAIN-world content script that isolated-world message handlers
    // are mounted (handles cases where MAIN executes before ISOLATED at document_start).
    window.dispatchEvent(new CustomEvent('bilingual-tube-proxy-ready'))
  },
})
