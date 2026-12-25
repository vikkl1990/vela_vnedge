import { useEffect, useRef, useState } from 'react'
import { decimal, label, markets, ranks, type Market, type Rank } from './market'
export const rules = ['r5', 'hi', 'lo', 'gTrades', 'gVolume'] as const
type Rule = (typeof rules)[number]
type PriceAlert = { m: Market; price: number; above: boolean; id: string; fired?: number }
type Notice = { m: Market; text: string; at: number }
type Config = { enabled: boolean; voice: boolean; prices: PriceAlert[]; leaders: Rule[]; history: Notice[] }
const key = 'vnedge.binance.alerts.v1'
function saved(): Config {
  const blank: Config = { enabled: true, voice: false, prices: [], leaders: [], history: [] }
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (!v || !Array.isArray(v.prices) || !Array.isArray(v.history) || !Array.isArray(v.leaders)) return blank
    return {
      enabled: v.enabled !== false,
      voice: v.voice === true,
      prices: v.prices
        .filter(
          (p: PriceAlert) =>
            p &&
            markets.includes(p.m) &&
            Number.isFinite(p.price) &&
            p.price > 0 &&
            typeof p.above === 'boolean' &&
            typeof p.id === 'string',
        )
        .slice(0, 30),
      history: v.history
        .filter(
          (n: Notice) => n && markets.includes(n.m) && typeof n.text === 'string' && Number.isFinite(n.at),
        )
        .slice(0, 40),
      leaders: rules.filter((k) => v.leaders.includes(k)),
    }
  } catch {
    return blank
  }
}
export function useAlerts(
  now: number,
  rows: { m: Market; price: number | null; samples: number[]; stats: Record<Rank, number | null> }[],
) {
  const [cfg, set] = useState(saved)
  const [toast, notify] = useState<Notice | null>(null)
  const before = useRef<{
    time: number
    prices: Partial<Record<Market, number>>
    leaders: Partial<Record<Rule, Market>>
  }>({ time: 0, prices: {}, leaders: {} })
  const lastAlert = useRef<Partial<Record<Rule, number>>>({})
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(cfg))
    } catch {
      /* session only */
    }
  }, [cfg])
  useEffect(() => {
    if (!now || before.current.time === now) return
    const prev = before.current
    const fresh = now - prev.time <= 5000 && now >= prev.time
    // Keep each market's last price through a gap, so a level crossed while the feed was away still fires.
    const current: typeof prev = { time: now, prices: { ...prev.prices }, leaders: {} }
    const ids = new Set<string>(),
      events: Notice[] = []
    for (const { m, price, samples } of rows) {
      if (price === null) continue
      const ticks = samples.length ? samples : [price]
      current.prices[m] = ticks.at(-1)
      const last = prev.prices[m]
      if (!last || !cfg.enabled) continue
      for (const a of cfg.prices) {
        if (a.fired || a.m !== m) continue
        if (
          ticks.some((v, i) => {
            const from = i ? ticks[i - 1] : last
            return a.above ? from < a.price && v >= a.price : from > a.price && v <= a.price
          })
        ) {
          ids.add(a.id)
          events.push({
            m,
            at: now,
            text: label[m] + (a.above ? ' rose above ' : ' fell below ') + decimal(a.price),
          })
        }
      }
    }
    for (const k of rules) {
      const ascending = k === 'hi' || k === 'lo'
      const ranked = rows
        .filter((r) => r.price != null && r.stats[k] != null)
        .sort((a, b) => (ascending ? 1 : -1) * (a.stats[k]! - b.stats[k]!))
      if (ranked.length !== rows.length || ranked[0].stats[k] === ranked[1].stats[k]) continue
      const best = ranked[0],
        value = best.stats[k]!
      if (ascending && value > 0.15) continue
      if (!ascending && value <= 0) continue
      current.leaders[k] = best.m
      if (
        !fresh ||
        !cfg.enabled ||
        !cfg.leaders.includes(k) ||
        prev.leaders[k] === best.m ||
        (!prev.leaders[k] && !ascending) ||
        now - (lastAlert.current[k] ?? 0) < 60000
      )
        continue
      lastAlert.current[k] = now
      events.push({
        m: best.m,
        at: now,
        text: label[best.m] + ' · ' + ranks[k] + ' ' + value.toFixed(2) + '%',
      })
    }
    before.current = current
    if (!events.length) return
    queueMicrotask(() => {
      notify(events[0])
      set((v) => ({
        ...v,
        prices: v.prices.map((p) => (ids.has(p.id) ? { ...p, fired: now } : p)),
        history: [...events, ...v.history].slice(0, 40),
      }))
      if (cfg.voice && 'speechSynthesis' in window)
        window.speechSynthesis.speak(new SpeechSynthesisUtterance(events[0].text))
    })
  }, [now, rows, cfg])
  return { cfg, set, toast, notify }
}
