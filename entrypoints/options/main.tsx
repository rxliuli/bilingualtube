import ReactDOM from 'react-dom/client'
import { startUiLanguage } from '@/hooks/use-ui-language'
import { App } from './App'
import './style.css'

// Render after the stored uiLanguage is applied so the options page never
// flashes the browser locale before switching.
void startUiLanguage()
  .catch(console.error)
  .then(() => {
    const root = ReactDOM.createRoot(document.getElementById('root')!)
    root.render(<App container={document.body} />)
  })
