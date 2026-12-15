import { useQuery } from '@tanstack/react-query'
import { api } from './client'

export function useEthJournal(tf: string, status: 'closed' | 'open' | 'pending', scanner?: string) {
  return useQuery({
    queryKey: ['eth-scalping', 'journal', tf, status, scanner],
    queryFn: () =>
      api.journal({
        symbol: 'ETHUSD',
        tf,
        book: 'paper',
        status,
        scanner,
        scope: 'all',
        history: 'current',
        dateBy: 'exit',
        ...(status === 'closed' ? { from: Date.now() - 86_400_000 } : {}),
        sort: 'newest',
        limit: 12,
      }),
    refetchInterval: 30_000,
  })
}
