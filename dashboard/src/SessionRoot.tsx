import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useSyncExternalStore, useState } from 'react'
import App from './App'
import { DensityProvider } from './lib/density'
import { ThemeProvider } from './lib/theme'
import { ToastProvider } from './lib/toast'
import { currentSession, observeSession } from './api/session'
import { ApiError } from './api/client'
import { ErrorBoundary } from './components/ErrorBoundary'

const makeClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: {
        // SSE pushes fresh data into the cache; queries only refetch on explicit
        // (debounced) invalidation or when older than this on mount.
        staleTime: 30_000,
        refetchOnWindowFocus: false,
        refetchOnReconnect: true,
        retry: (count, error) => count < 1 && !(error instanceof ApiError && error.status === 401),
        retryDelay: (n) => Math.min(8000, 1000 * 2 ** n),
      },
    },
  })

export function SessionRoot() {
  const session = useSyncExternalStore(observeSession, currentSession)
  return <SessionView key={session.generation} />
}
function SessionView() {
  const [queryClient] = useState(makeClient)
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <DensityProvider>
          <ToastProvider>
            {/* Last resort: an error outside every page boundary still shows a message, not a blank tab. */}
            <ErrorBoundary>
              <App />
            </ErrorBoundary>
          </ToastProvider>
        </DensityProvider>
      </ThemeProvider>
    </QueryClientProvider>
  )
}
