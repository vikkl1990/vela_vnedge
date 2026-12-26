import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { SessionRoot } from './SessionRoot'
import { shouldReloadForChunk } from './lib/connection'

// Preserve the cascade: tokens, shared controls, page refinements, then data-view overrides.
import './styles/fonts.css'
import './styles/tokens.css'
import './styles/base.css'
import './styles/shell.css'
import './styles/components.css'
import './styles/kit.css'
import './styles/polish.css'
import './styles/pages.css'
import './terminal.css'
import './styles/data-views.css'

// A page chunk from before the current deploy no longer exists. Reload once to pick up the new build.
window.addEventListener('vite:preloadError', (event) => {
  if (!shouldReloadForChunk(window.sessionStorage, Date.now())) return
  event.preventDefault()
  window.location.reload()
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SessionRoot />
  </StrictMode>,
)
