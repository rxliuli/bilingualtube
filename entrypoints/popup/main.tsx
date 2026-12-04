import ReactDOM from 'react-dom/client'
import { startUiLanguage } from '@/hooks/use-ui-language'
import { App } from './App'
import '../options/style.css'

// Render after the stored uiLanguage is applied so the popup never flashes
// the browser locale before switching.
void startUiLanguage()
  .catch(console.error)
  .then(() => {
    const root = document.getElementById('root')
    if (root) {
      ReactDOM.createRoot(root).render(<App />)
    }
  })
