import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { onlineManager } from '@tanstack/react-query'
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client'
import App from './App'
import './styles/index.css'
import { dropLegacyCaches } from './lib/legacyCaches'
import { initSwUpdate } from './lib/swUpdate'
import { createQueryClient } from './lib/queryClient'
import { offlinePersistOptions } from './lib/offlineCache'

// Register the service worker; a new version waits for Aaron to tap the update banner
initSwUpdate()

dropLegacyCaches()

const queryClient = createQueryClient()
// react-query assumes it is online until the browser fires 'offline'; a cold start with no signal never does.
onlineManager.setOnline(navigator.onLine)
const persistOptions = offlinePersistOptions(queryClient)

// ✅ React 18 concurrent features entry point
const root = createRoot(document.getElementById('root')!)

root.render(
  <StrictMode>
    <PersistQueryClientProvider client={queryClient} persistOptions={persistOptions}>
      <App />
    </PersistQueryClientProvider>
  </StrictMode>
)
