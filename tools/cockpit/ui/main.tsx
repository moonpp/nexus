/** Mount point for the Neural Workspace. */
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import { App } from './App.tsx'

const host = document.getElementById('root')
if (host === null) throw new Error('the page is missing its root element')

createRoot(host).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
