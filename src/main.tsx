import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClientProvider } from '@tanstack/react-query'
import App from './App'
import './styles/index.css'
import { dropLegacyCaches } from './lib/legacyCaches'
import { initSwUpdate } from './lib/swUpdate'
import { createQueryClient } from './lib/queryClient'

// Register the service worker; a new version waits for Aaron to tap the update banner
initSwUpdate()

dropLegacyCaches()

const queryClient = createQueryClient()

// ✅ React 18 concurrent features entry point
const root = createRoot(document.getElementById('root')!)

root.render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>
)
