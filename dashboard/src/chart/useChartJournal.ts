import { useInfiniteQuery } from '@tanstack/react-query'
import { api } from '../api/client'
import type { JournalQuery } from '../api/journal'
import { REFRESH } from '../api/refreshPolicy'

/** Page each selected scanner independently so unrelated records cannot crowd out its fills. */
export function useChartJournal(query: JournalQuery, scannerIds: readonly string[], enabled: boolean) {
  return useInfiniteQuery({
    queryKey: ['journal', 'chart', query, scannerIds],
    initialPageParam: 0,
    queryFn: async ({ pageParam }) => {
      const pages = await Promise.all(
        scannerIds.map((scanner) => api.journal({ ...query, scanner, offset: pageParam })),
      )
      return {
        rows: pages.flatMap((page) => page.rows),
        total: pages.reduce((sum, page) => sum + page.total, 0),
        next: pages.some((page) => page.offset + page.rows.length < page.total)
          ? pageParam + (query.limit ?? 200)
          : undefined,
      }
    },
    getNextPageParam: (page) => page.next,
    enabled: enabled && scannerIds.length > 0,
    refetchInterval: REFRESH.normal,
    retry: 1,
  })
}
