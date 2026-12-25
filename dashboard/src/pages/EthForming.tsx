import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api/client'
import type { Candle } from '../api/types'
import { CandleStream } from '../chart/candleStream'
import { Time } from '../components/kit'
import { currentPreview, type Observation, type Preview } from '../lib/ethForming'
import { ethLink } from '../lib/ethWorkspace'
import { fmtRecordedPrice } from '../lib/format'
import { tfMs } from '../lib/timeframes'
import { sseBus } from '../sse/bus'
import { willyContract } from '../../../shared/willyContracts'

/** One browser worker, latest quote only. Never queue a stream of stale ticks.
 * A scanner focus follows that script. Clearing focus cycles through live assignments. */
export function EthForming({ tf, ids, focus }: { tf: string; ids: string[]; focus?: string }) {
  const [enabled, toggle] = useState(true)
  const [results, setResults] = useState<Record<string, Preview>>({})
  const [state, setState] = useState('Waiting for a live ETH trade')
  const group = (focus ? ids.filter((id) => id === focus) : ids).sort().join(',')
  const [now, setNow] = useState(Date.now)
  const liveIds = useRef<string[]>([])
  useEffect(() => {
    liveIds.current = group ? group.split(',') : []
  }, [group])
  useEffect(() => {
    if (!enabled) return
    let index = 0,
      alive = true,
      inFlight: Observation | undefined,
      worker: Worker | undefined
    let bar: Candle | undefined,
      tickAt = 0,
      lastStart = 0
    const seen = new Map<string, number>()
    const step = tfMs(tf)
    let observed = 0
    const stream = new CandleStream(step, (b) => {
      bar = b
    })
    const offBar = sseBus.on('candle', (c) => {
      if (c.symbol === 'ETHUSD' && c.tf === tf && stream.candle(c.bar, c.closed)) {
        observed = c.closed ? 0 : Date.now()
      }
    })
    const offTick = sseBus.on('tick', (t) => {
      if (
        t.symbol !== 'ETHUSD' ||
        !(t.price > 0) ||
        !Number.isFinite(t.time) ||
        t.time <= tickAt ||
        Math.abs(Date.now() - t.time) > 10000
      )
        return
      stream.tick(t.price, t.time)
      tickAt = t.time
      if (bar && bar.time === Math.floor(t.time / step) * step) observed = t.time
    })
    let loading = false
    let seeded = 0
    function seed(at: number) {
      if (loading || at - seeded < 5000) return
      loading = true
      seeded = at
      void api
        .candles({ symbol: 'ETHUSD', tf, limit: 2 })
        .then((rows) => {
          const latest = rows.at(-1)
          if (alive && latest && (!bar || latest.time > bar.time))
            stream.candle(latest, latest.time + step <= Date.now())
        })
        .catch(() => {})
        .finally(() => {
          loading = false
        })
    }
    function stop() {
      worker?.terminate()
      worker = undefined
      inFlight = undefined
    }
    function run() {
      const at = Date.now()
      setNow(at)
      if (document.hidden) {
        stop()
        setResults({})
        tickAt = 0
        return
      }
      if (inFlight && at - lastStart > 10000) {
        stop()
        setState('Preview timed out · retrying')
      }
      if (!bar || bar.time !== Math.floor(at / step) * step) {
        seed(at)
        setState('Waiting for the forming candle')
        return
      }
      if (tickAt < bar.time || at - tickAt > 10000 || !observed || observed > at) {
        setState('Waiting for a live ETH trade')
        setResults((old) => (Object.keys(old).length ? {} : old))
        return
      }
      const selected = liveIds.current
      if (!selected.length) return
      if (inFlight || at - lastStart < (selected.length === 1 ? 1500 : 500)) return
      const scannerId = selected[index++ % selected.length]
      if ((seen.get(scannerId) ?? 0) >= observed) return
      seen.set(scannerId, observed)
      lastStart = at
      inFlight = { tf, scannerId, bar, at: observed }
      setState('Scanning ' + (willyContract(scannerId)?.name ?? scannerId))
      try {
        if (!worker) {
          worker = new Worker(new URL('../chart/ethForming.worker.ts', import.meta.url), { type: 'module' })
          worker.onerror = () => {
            stop()
            setState('Browser preview unavailable')
          }
          worker.onmessage = ({ data: p }: MessageEvent<Preview>) => {
            const pending = inFlight
            inFlight = undefined
            if (
              !alive ||
              !pending ||
              pending.scannerId !== p.scannerId ||
              pending.at !== p.at ||
              !currentPreview(p, tf, liveIds.current, Date.now()) ||
              document.hidden
            )
              return
            setResults((old) => ({ ...old, [p.scannerId]: p }))
            setState(p.error ?? 'No script alert')
          }
        }
        worker.postMessage(inFlight)
      } catch {
        stop()
        setState('Browser preview unavailable')
      }
    }
    const timer = setInterval(run, 500)
    seed(Date.now())
    document.addEventListener('visibilitychange', run)
    return () => {
      alive = false
      clearInterval(timer)
      offBar()
      offTick()
      stop()
      document.removeEventListener('visibilitychange', run)
    }
  }, [tf, enabled])
  const active = group ? group.split(',') : []
  const fresh = Object.values(results)
    .filter((p) => currentPreview(p, tf, active, now))
    .sort((a, b) => b.at - a.at)
  const valid = fresh.filter((p) => !p.error)
  const alerts = valid.filter((p) => p.message)
  const latest = valid[0]
  const visibleAlert = (p: Preview) => (
    <Link key={p.scannerId} to={ethLink('chart', tf, p.scannerId)}>
      <strong>{willyContract(p.scannerId)?.name ?? p.scannerId}</strong> · <Time t={p.at} /> ·{' '}
      {fmtRecordedPrice(p.price)} · {p.message}
      {p.scannerId === 'synapse-trail-pro-author-native' && ['1m', '3m', '5m'].includes(tf) && (
        <small> · {parseInt(tf) * 4}m UTC context · Paper waits for close</small>
      )}
    </Link>
  )
  return (
    <section className="eth-forming" aria-label="Provisional Willy alerts">
      <div className="eth-pulse-title">
        <b>If closed now · {tf}</b>
        <span>
          {!enabled ? (
            'Paused'
          ) : !active.length ? (
            focus ? (
              'No live assignment on this frame'
            ) : (
              'Awaiting confirmed scans'
            )
          ) : latest ? (
            <>
              Browser preview {valid.length}/{active.length} · at ${fmtRecordedPrice(latest.price)} ·{' '}
              <Time t={latest.at} />
            </>
          ) : (
            state
          )}
        </span>
        <button
          type="button"
          className="btn btn-xs"
          aria-pressed={enabled}
          onClick={() => {
            toggle(!enabled)
            setResults({})
          }}
        >
          {enabled ? 'Pause preview' : 'Resume preview'}
        </button>
      </div>
      {enabled && (
        <div className="eth-pulse-body">
          {alerts.slice(0, 2).map(visibleAlert)}
          {alerts.length > 2 && (
            <details>
              <summary>{alerts.length - 2} more provisional alerts</summary>
              {alerts.slice(2).map(visibleAlert)}
            </details>
          )}
          {fresh.length > valid.length && (
            <details>
              <summary>{fresh.length - valid.length} unavailable</summary>
              {fresh
                .filter((p) => p.error)
                .map((p) => (
                  <div key={p.scannerId}>
                    {willyContract(p.scannerId)?.name ?? p.scannerId} · {p.error}
                  </div>
                ))}
            </details>
          )}
          <span>
            {latest && !alerts.length ? 'No current alert · ' : ''}
            Re-run in this browser on the forming bar, one script at a time. It can change; Paper acts only on
            the engine's scan at the close.
          </span>
        </div>
      )}
    </section>
  )
}
