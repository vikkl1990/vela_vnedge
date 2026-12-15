import { useQuery } from '@tanstack/react-query'
import { api } from './client'

export function useEthCandles(tf: string) {
  return useQuery({
    queryKey: ['eth-scalping', 'candles', tf],
    queryFn: ({ signal }) => api.candles({ symbol: 'ETHUSD', tf, limit: 80 }, signal),
    staleTime: 10000,
    refetchInterval: 15000,
  })
}
