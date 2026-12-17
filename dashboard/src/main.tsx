import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { SessionRoot } from './SessionRoot'

// Preserve the cascade: tokens, shared controls, page refinements, then data-view overrides.
import './styles/tokens.css'
import './styles/base.css'
import './styles/shell.css'
import './styles/components.css'
import './styles/kit.css'
import './styles/polish.css'
import './styles/pages.css'
import './terminal.css'
import './styles/data-views.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <SessionRoot />
  </StrictMode>,
)
