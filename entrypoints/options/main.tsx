import ReactDOM from 'react-dom/client'
import { getUILanguage } from '@/lib/translate/lang'
import { App } from './App'
import './style.css'

document.documentElement.lang = getUILanguage().replaceAll('_', '-')

const root = ReactDOM.createRoot(document.getElementById('root')!)
root.render(<App container={document.body} />)
