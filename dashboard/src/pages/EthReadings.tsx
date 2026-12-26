import { useQuery } from '@tanstack/react-query'
import { api } from '../api/client'
import { Time } from '../components/kit'
import { readingRows } from '../lib/ethReadings'
import { useNow } from '../lib/useNow'

/**
 * ETHUSD readings from the engine's own Delta India data: the same candles,
 * book and funding the Paper desk trades on. Replaces the Binance terminal.
 */
export function EthReadings() {
  const query = useQuery({
    queryKey: ['eth-paper', 'readings'],
    queryFn: api.ethReadings,
    refetchInterval: 15_000,
    retry: false,
  })
  const now = useNow(15_000)
  const r = query.data
  return (
    <section className="eth-readings" aria-label="ETHUSD market readings">
      <header>
        <strong>Market readings</strong>
        <span>
          Delta India · the engine’s closed one-minute candles, order book and funding
          {r?.closedAt ? (
            <>
              {' '}
              · candles to <Time t={r.closedAt} />
            </>
          ) : query.isError ? (
            ' · unavailable'
          ) : r ? (
            ' · waiting for continuous candles'
          ) : (
            ' · loading'
          )}
        </span>
      </header>
      {r && (
        <dl>
          {readingRows(r, now).map(([name, value]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  )
}
