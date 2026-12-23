import { useQuery } from '@tanstack/react-query'
import { api } from './client'

// A slow response consumes the remaining snapshot lifetime. Each desk expires independently.
export function useDeskSnapshot(desk: 'eth' | 'solana', now: number) {
  const q = useQuery({
    queryKey: ['paper-desks', desk],
    queryFn: async ({ signal }) => {
      const start = Date.now()
      const d = desk === 'eth' ? await api.deskEth(signal) : await api.deskSolana(signal)
      if (
        d.desk !== desk ||
        !Number.isSafeInteger(d.servedAt) ||
        !Number.isSafeInteger(d.at) ||
        d.servedAt < d.at ||
        (d.desk === 'eth'
          ? d.mode !== 'paper'
          : !((d.mode === 'paper' && d.paper) || (d.mode === 'research' && !d.paper))) ||
        !Array.isArray(d.rows)
      )
        throw Error('Desk unavailable')
      return { d, expires: start + (desk === 'eth' ? 7000 : 45000) - (d.servedAt - d.at) }
    },
    retry: false,
    refetchInterval: desk === 'eth' ? 3000 : 6000,
  })
  const view = q.isSuccess && Math.max(now, q.dataUpdatedAt) < q.data.expires ? q.data.d : null
  return { view, isError: q.isError, isPending: q.isPending }
}
export function useMemeSnapshot(clock: number) {
  const q = useQuery({
    queryKey: ['meme-paper'],
    queryFn: async ({ signal }) => {
      const start = Date.now()
      const d = await api.deskMeme(signal)
      if (
        d.desk !== 'meme' ||
        d.mode !== 'paper' ||
        !Number.isSafeInteger(d.at) ||
        !d.servedAt ||
        d.servedAt < d.at ||
        !Array.isArray(d.rows)
      )
        throw Error('Meme Paper unavailable')
      return { d, start }
    },
    refetchInterval: 3000,
    retry: 1,
  })
  const now = q.data
    ? q.data.d.servedAt! + Math.max(0, Math.max(clock, q.dataUpdatedAt) - q.data.start)
    : clock
  return {
    now,
    isLoading: q.isLoading,
    refetch: q.refetch,
    data: q.isSuccess && now - q.data.d.at <= 12000 ? q.data.d : null,
  }
}
