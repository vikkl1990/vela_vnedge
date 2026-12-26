import { useQuery } from '@tanstack/react-query'
import { api } from '../api/client'
import type { BookDesk, BookDeskState } from '../../../shared/platformBook'

export const deskName: Record<BookDesk, string> = {
  eth: 'ETH',
  meme: 'Meme',
  solana: 'Solana',
  trend: 'Trend',
}

export function useBook(q: { from: string; to: string; desk?: string; strategy?: string; limit?: number }) {
  return useQuery({
    queryKey: ['platform-book', q],
    queryFn: ({ signal }) => api.platformBook(q, signal),
    refetchInterval: 15_000,
    retry: 1,
  })
}

/** USDC is counted as one US dollar in every combined figure on these pages. */
export function combined(desks: BookDeskState[]) {
  const ok = desks.filter((d) => d.ok)
  const sum = (k: 'closed' | 'wins' | 'net' | 'fees' | 'pending') => ok.reduce((n, d) => n + d[k], 0)
  const closed = sum('closed')
  return {
    net: sum('net'),
    closed,
    wins: sum('wins'),
    fees: sum('fees'),
    pending: sum('pending'),
    winRate: closed ? (100 * sum('wins')) / closed : null,
    missing: desks.filter((d) => !d.ok).map((d) => deskName[d.desk]),
  }
}
