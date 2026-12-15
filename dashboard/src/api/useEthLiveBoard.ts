import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { api } from './client'
import { liveSnapshot } from '../lib/ethWorkspace'
import { tfMs } from '../lib/timeframes'

export function useEthLiveBoard(tf: string, enabled: boolean) {
  const query = useQuery({
    enabled,
    queryKey: ['eth-paper', 'live', tf],
    queryFn: async ({ signal }) => {
      const startedAt = Date.now()
      return liveSnapshot(await api.ethLiveBoard(tf, signal), tf, tfMs(tf), startedAt)
    },
    // SSE drives normal refreshes. Also roll over at the server's next close and recover dropped hints.
    refetchInterval: ({ state }) =>
      state.data && !state.error
        ? Math.min(15000, Math.max(500, state.data.validUntil - Date.now() + 50))
        : 5000,
    retry: false,
    staleTime: 1000,
  })
  const data = query.data
  // Expire the snapshot even if the next request hangs. No per-second redraw of the table.
  const [expired, setExpired] = useState(() => Date.now() - 1)
  const validUntil = data?.validUntil ?? 0
  useEffect(() => {
    if (!enabled || !validUntil) return
    const timer = window.setTimeout(() => setExpired(validUntil), Math.max(0, validUntil - Date.now()))
    return () => window.clearTimeout(timer)
  }, [enabled, validUntil])
  const current = enabled && query.isSuccess && data?.tf === tf && validUntil > expired ? data : undefined
  return { current, query }
}
