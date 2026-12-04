import { defineConfig, type UserManifest } from 'wxt'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  modules: ['@wxt-dev/module-react', '@extport/wxt', '@wxt-dev/i18n/module'],
  extport: {
    extension: 'ext_W3MLtNrma9OXTJg1JN3K',
    safari: {
      appCategory: 'public.app-category.productivity',
      bundleIdentifier: 'com.rxliuli.bilingualtube',
      developmentTeam: 'N2X78TUUFG',
      projectType: 'macos',
    },
    // Daily anonymous usage ping + the Firefox data-collection declaration,
    // injected by @extport/wxt — see PRIVACY.md "Anonymous Usage Statistics".
    analytics: true,
  },
  vite: () => ({
    plugins: [
      tailwindcss(),
      {
        name: 'skip-wasm-inline',
        transform(code: string, id: string) {
          if (
            !/[\\/]onnxruntime-web[\\/]/.test(id) ||
            !code.includes('ort-wasm-simd-threaded.wasm')
          ) {
            return
          }
          const transformed = code.replace(
            /new URL\("ort-wasm-simd-threaded\.wasm",\s*import\.meta\.url\)/g,
            '({href:""})',
          )
          if (transformed === code) return
          return { code: transformed, map: { mappings: '' } }
        },
      },
    ] as any,
    resolve: {
      alias: {
        '@': __dirname,
      },
    },
    // build: {
    //   minify: false,
    //   sourcemap: true,
    // },
  }),
  manifestVersion: 3,
  manifest: (env) => {
    const manifest: UserManifest = {
      name: 'BilingualTube',
      description: '__MSG_extDescription__',
      default_locale: 'en',
      permissions: ['storage'],
      host_permissions: ['<all_urls>'],
      author: {
        email: 'rxliuli@gmail.com',
      },
      action: {},
      homepage_url: 'https://rxliuli.com/project/bilingualtube/',
      web_accessible_resources: [
        {
          resources: [
            '/onnxruntime-web/ort-wasm-simd-threaded.wasm',
            '/en-punct/vocab.txt',
            '/en-punct/model.int8.onnx',
            '/ja-punct/vocab.tsv',
            '/ja-punct/model.int8.onnx',
          ],
          matches: ['https://www.youtube.com/*'],
        },
      ],
    }
    if (env.browser === 'firefox') {
      manifest.browser_specific_settings = {
        gecko: {
          id: 'bilingualtube@rxliuli.com',
          data_collection_permissions: {
            required: ['none'],
          },
        },
      }
      // https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/author
      // @ts-expect-error
      manifest.author = 'rxliuli'
    }
    return manifest
  },
  webExt: {
    disabled: true,
  },
})
