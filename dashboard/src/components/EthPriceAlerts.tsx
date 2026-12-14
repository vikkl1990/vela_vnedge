import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { useSSEEvent } from '../sse/SSEProvider'
import { fmtRecordedPrice } from '../lib/format'
import { EmptyState, Pill, Section, Time } from './kit'

const KEY = 'vnedge.eth-price-alerts'
type Cross = 'above' | 'below'
type Alert = { id: string; price: number; cross: Cross; fired: { at: number; price: number } | null }

function savedAlerts(): Alert[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    if (!Array.isArray(value)) return []
    return value
      .filter(
        (a) =>
          a &&
          typeof a.id === 'string' &&
          Number.isFinite(a.price) &&
          a.price > 0 &&
          (a.cross === 'above' || a.cross === 'below') &&
          (a.fired === null || (Number.isFinite(a.fired?.at) && Number.isFinite(a.fired?.price))),
      )
      .slice(0, 20)
  } catch {
    return []
  }
}

type AlertControls = {
  alerts: Alert[]
  add: (price: number, cross: Cross) => void
  remove: (id: string) => void
  rearm: (id: string) => void
}
const AlertContext = createContext<AlertControls | null>(null)

export function EthPriceAlertProvider({ children }: { children: ReactNode }) {
  const [alerts, setAlerts] = useState(savedAlerts)
  const [notification, setNotification] = useState<Alert | null>(null)
  const last = useRef<{ price: number; at: number } | null>(null)
  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(alerts))
    } catch {
      /* Alerts remain available for this session. */
    }
  }, [alerts])
  useSSEEvent('tick', (tick) => {
    if (
      tick.symbol !== 'ETHUSD' ||
      !Number.isFinite(tick.price) ||
      tick.price <= 0 ||
      !Number.isFinite(tick.time)
    )
      return
    const now = Date.now()
    if (Math.abs(now - tick.time) > 60_000) return
    const previous = last.current
    if (previous && previous.at > tick.time) return
    last.current = { price: tick.price, at: tick.time }
    if (!previous || tick.time - previous.at > 60_000) return
    const crossed = alerts.filter(
      (a) =>
        !a.fired &&
        (a.cross === 'above'
          ? previous.price < a.price && tick.price >= a.price
          : previous.price > a.price && tick.price <= a.price),
    )
    if (!crossed.length) return
    const fired = { at: tick.time, price: tick.price }
    const ids = new Set(crossed.map((r) => r.id))
    setAlerts((current) => current.map((a) => (ids.has(a.id) && !a.fired ? { ...a, fired } : a)))
    setNotification({ ...crossed[0], fired })
  })
  return (
    <AlertContext.Provider
      value={{
        alerts,
        add: (price, cross) =>
          setAlerts((current) =>
            current.length >= 20
              ? current
              : [
                  ...current,
                  {
                    id: crypto.randomUUID(),
                    price,
                    cross,
                    fired: null,
                  },
                ],
          ),
        remove: (id) => setAlerts((current) => current.filter((a) => a.id !== id)),
        rearm: (id) => setAlerts((current) => current.map((a) => (a.id === id ? { ...a, fired: null } : a))),
      }}
    >
      {notification && (
        <div className="banner banner-warn eth-price-alert-banner" role="status">
          ETHUSD crossed {notification.cross} {fmtRecordedPrice(notification.price)}.
          <Link to="/eth-scalping/market#price-alerts">Price alerts</Link>
          <button type="button" className="btn btn-sm" onClick={() => setNotification(null)}>
            Dismiss
          </button>
        </div>
      )}
      {children}
    </AlertContext.Provider>
  )
}

export function EthPriceAlerts() {
  const controls = useContext(AlertContext)
  const [price, setPrice] = useState('')
  const [cross, setCross] = useState<Cross>('above')
  if (!controls) return null
  const threshold = Number(price)
  const full = controls.alerts.length >= 20
  return (
    <div id="price-alerts">
      <Section variant="panel" title="Price alerts" hint="ETHUSD · in this browser while the desk is open">
        <div className="stack">
          <form
            className="cluster"
            onSubmit={(e) => {
              e.preventDefault()
              if (Number.isFinite(threshold) && threshold > 0 && !full) {
                controls.add(threshold, cross)
                setPrice('')
              }
            }}
          >
            <label className="field-inline">
              <span className="chips-label">Crosses</span>
              <select className="select" value={cross} onChange={(e) => setCross(e.target.value as Cross)}>
                <option value="above">Above</option>
                <option value="below">Below</option>
              </select>
            </label>
            <label className="field-inline">
              <span className="chips-label">Price (USD)</span>
              <input
                className="input"
                type="number"
                step="any"
                min="0.000001"
                value={price}
                onChange={(e) => setPrice(e.target.value)}
                required
              />
            </label>
            <button
              className="btn btn-sm"
              type="submit"
              disabled={full || !Number.isFinite(threshold) || threshold <= 0}
            >
              Add alert
            </button>
          </form>
          {full && <span className="muted small">20 alerts saved. Remove an alert to add another.</span>}
          {controls.alerts.length ? (
            <ul className="eth-list">
              {controls.alerts.map((a) => (
                <li key={a.id}>
                  <div className="eth-list-main">
                    <b>
                      {a.cross === 'above' ? 'Above' : 'Below'} {fmtRecordedPrice(a.price)}
                    </b>
                    {a.fired ? (
                      <span className="muted small">
                        Crossed at {fmtRecordedPrice(a.fired.price)} · <Time t={a.fired.at} mode="datetime" />
                      </span>
                    ) : (
                      <Pill tone="neutral">Watching</Pill>
                    )}
                  </div>
                  <div className="cluster">
                    {a.fired && (
                      <button type="button" className="btn btn-sm" onClick={() => controls.rearm(a.id)}>
                        Rearm
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-label={`Remove alert at ${a.price}`}
                      onClick={() => controls.remove(a.id)}
                    >
                      Remove
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState title="No price alerts set." />
          )}
        </div>
      </Section>
    </div>
  )
}
