import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { api } from './client'
import { tfMs } from '../lib/timeframes'

export function useEthLiveBoard(tf: string, enabled: boolean) {
  const query = useQuery({
    enabled,
    queryKey: ['eth-paper', 'live', tf],
    queryFn: ({ signal }) => api.ethLiveBoard(tf, signal),
    // SSE drives normal refreshes. Also roll over at the server's next close and recover dropped hints.
    refetchInterval: ({ state }) =>
      state.data && !state.error
        ? Math.min(15000, Math.max(500, state.data.closeAt + tfMs(tf) - state.data.at + 50))
        : 5000,
    retry: false,
    staleTime: 0,
  })
  const data = query.data
  // Expire the snapshot even if the next request hangs. No per-second redraw of the table.
  const [expired, setExpired] = useState(() => Date.now() - 1)
  const validUntil = data ? query.dataUpdatedAt + Math.min(25_000, data.closeAt + tfMs(tf) - data.at) : 0
  useEffect(() => {
    if (!enabled || !validUntil) return
    const timer = window.setTimeout(() => setExpired(validUntil), Math.max(0, validUntil - Date.now()))
    return () => window.clearTimeout(timer)
  }, [enabled, validUntil])
  const current = enabled && query.isSuccess && data?.tf === tf && validUntil > expired ? data : undefined
  return { current, query }
}
