import ReactDOM from 'react-dom/client'
import { getUILanguage } from '@/lib/translate/lang'
import { App } from './App'
import '../options/style.css'

document.documentElement.lang = getUILanguage().replaceAll('_', '-')

const root = document.getElementById('root')

if (root) {
  ReactDOM.createRoot(root).render(<App />)
}
