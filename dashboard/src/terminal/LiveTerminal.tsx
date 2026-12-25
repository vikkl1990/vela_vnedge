import { useEffect, useState } from 'react'
import { ethLink, focusId } from '../lib/ethWorkspace'
import { ETH_SCALPING_FRAMES } from '../lib/timeframes'
import { Link, useSearchParams } from 'react-router-dom'
import {
  markets,
  label,
  symbol,
  decimal,
  clock,
  size,
  metrics,
  ranks,
  rankValue,
  frames,
  type Rank,
  type Market,
  type Level,
  type Frame,
  type Book,
} from './market'
import { useTerminal } from './useTerminal'
import TerminalChart from './TerminalChart'
import { useAlerts, rules } from './useAlerts'
import './terminal.css'

const widgets = {
  spot: 'ETH spot',
  btc: 'BTC context',
  extra: 'Second frame',
  books: 'Order books',
  tape: 'Trade tape',
  bands: 'Bollinger 20 · 2σ',
  levels: 'Range & daily levels',
  scale: '±3% ruler',
  volume: 'Volume',
  density: 'Density lines',
  compare: 'BTC comparison',
}
const defaults = {
  spot: true,
  btc: true,
  extra: true,
  books: true,
  tape: true,
  bands: true,
  levels: true,
  scale: false,
  volume: true,
  density: true,
  compare: false,
}
const settingsKey = 'vnedge.terminal.settings.v1'
function settings() {
  const out = { ...defaults }
  try {
    const raw = JSON.parse(localStorage.getItem(settingsKey) ?? '{}')
    for (const k of Object.keys(defaults) as (keyof typeof defaults)[])
      if (typeof raw?.[k] === 'boolean') out[k] = raw[k]
  } catch {
    /* defaults */
  }
  return out
}
const panels = { control: 'Coin control', screener: 'Screener', densities: 'Densities', alerts: 'Alerts' }
function depthRows(book: Book | undefined, min: number, distance: number) {
  return book
    ? [...book.asks, ...book.bids]
        .filter((x) => x.value >= min && x.distance <= distance)
        .sort((a, b) => b.value - a.value)
    : []
}
function Ladder({
  m,
  book,
  threshold,
  pick,
}: {
  m: Market
  book?: Book
  threshold: number
  pick: (price: number) => void
}) {
  const levels = (list: Level[]) =>
    list.map((x) => (
      <button
        key={x.price}
        className={
          'tm-order ' + (x.side === 'ask' ? 'loss' : 'gain') + (x.value >= threshold ? ' tm-wall' : '')
        }
        onClick={() => pick(x.price)}
        title="Set price alert"
      >
        <span>{size(x.value)}</span>
        <span>{decimal(x.price)}</span>
        <span>{x.distance.toFixed(3)}</span>
      </button>
    ))
  return (
    <div className="tm-ladder">
      <b>{label[m]}</b>
      <div className="tm-order">
        <span>USDT</span>
        <span>Price</span>
        <span>Δ %</span>
      </div>
      {book ? (
        <>
          {levels(book.asks.slice(0, 15).reverse())}
          <div className="tm-mid">
            {decimal(book.mid)} ·{' '}
            {(((book.asks[0].price - book.bids[0].price) / book.mid) * 10000).toFixed(2)} bp
          </div>
          {levels(book.bids.slice(0, 15))}
        </>
      ) : (
        <div className="tm-empty">Awaiting fresh depth</div>
      )}
    </div>
  )
}
const rankKeys = Object.keys(ranks) as Rank[]
function stat(k: Rank, n: number | null) {
  return n == null
    ? '—'
    : k === 'volume' || k === 'trades'
      ? size(n)
      : n.toFixed(k === 'wall' ? 3 : 2) + (k === 'corr' ? '' : '%')
}
export default function LiveTerminal() {
  const data = useTerminal()
  const [params, update] = useSearchParams()
  const tab = params.get('panel')
  const panel = tab && Object.hasOwn(panels, tab) ? tab : 'control'
  const go = (p: string) => {
    setPin(null)
    const next = new URLSearchParams(params)
    next.set('panel', p)
    update(next)
  }
  const [show, setShow] = useState(settings)
  const [setup, toggle] = useState(false)
  // `tf` belongs to the workspace shell. The extra ETH chart keeps its own frame so picking 1h here
  // cannot move the desk, or hand the shell a frame Paper does not trade.
  const tf = frames.find((f) => f === params.get('tf')) ?? '15m'
  const ethFrame = frames.find((f) => f === params.get('chartTf')) ?? tf
  const setEthFrame = (frame: Frame) => {
    const next = new URLSearchParams(params)
    next.set('chartTf', frame)
    update(next, { replace: true })
  }
  const focus = focusId(params)
  const deltaTf = ETH_SCALPING_FRAMES.includes(tf) ? tf : '15m'
  const [btcFrame, setBtcFrame] = useState<Frame>('5m')
  const [spotFrame, setSpotFrame] = useState<Frame>('1m')
  const [screenTf, setScreenTf] = useState<Frame>('5m')
  const [rank, setRank] = useState<Rank>('r15')
  const [secondary, setSecondary] = useState<Rank | 'none'>('none')
  const [minHour, setMinHour] = useState(0),
    [minDay, setMinDay] = useState(0)
  const [venue, setVenue] = useState<Market | 'all'>('all')
  const [min, setMin] = useState(50000)
  const [distance, setDistance] = useState(1)
  const [near, setNear] = useState(false)
  const [side, setSide] = useState('both')
  const [target, setTarget] = useState<Market>('eth'),
    [input, setInput] = useState(''),
    [above, setAbove] = useState(true)
  const [pin, setPin] = useState<Market[] | null>(null)
  const now = data.now
  const fresh = (m: Market) => !!data[m].last && now - data[m].last < 10000
  const rows = markets.map((m) => {
    const inst = data[m],
      bars = inst.bars['1m'] ?? [],
      px = bars.at(-1)?.close
    const walls = depthRows(inst.wide, min, distance)
    const stats = metrics(
      bars,
      inst.bars['5m'] ?? [],
      data.btc.bars['5m'] ?? [],
      inst.day,
      walls.length ? Math.min(...walls.map((w) => w.distance)) : undefined,
    )
    return { m, price: fresh(m) && px ? px : null, samples: inst.samples, stats, walls }
  })
  const { cfg, set, toast, notify } = useAlerts(now, rows)
  const list = rows
    .flatMap((r) => (venue === 'all' || r.m === venue ? r.walls.map((w) => ({ ...w, m: r.m })) : []))
    .filter((r) => side === 'both' || r.side === side)
    .sort((a, b) => (near ? a.distance - b.distance : b.value - a.value))
  const screen = rows.filter(
    (r) =>
      (venue === 'all' || r.m === venue) &&
      (r.stats.hour ?? 0) >= minHour &&
      (data[r.m].day?.volume ?? 0) >= minDay,
  )
  const ranked = (k: Rank) =>
    [...screen].sort(
      (a, b) => Number(!!b.price) - Number(!!a.price) || rankValue(k, b.stats[k]) - rankValue(k, a.stats[k]),
    )
  const ordered = ranked(rank)
  if (secondary !== 'none' && ordered.length > 1)
    ordered.splice(1, ordered.length - 1, ...ranked(secondary).filter((r) => r !== ordered[0]))
  if (pin) ordered.sort((a, b) => pin.indexOf(a.m) - pin.indexOf(b.m))
  useEffect(() => {
    try {
      localStorage.setItem(settingsKey, JSON.stringify(show))
    } catch {
      /* session only */
    }
  }, [show])
  function pick(m: Market, price: number) {
    setTarget(m)
    setInput(price.toFixed(2))
    setAbove(price >= (data[m].bars['1m']?.at(-1)?.close ?? 0))
    go('alerts')
  }
  function chart(m: Market, t: Frame, change?: (v: Frame) => void) {
    return (
      <TerminalChart
        m={m}
        options={show}
        tf={t}
        setFrame={change}
        inst={data[m]}
        btc={data.btc}
        now={now}
        alerts={cfg.prices.filter((a) => !a.fired && a.m === m).map((a) => a.price)}
        walls={rows.find((r) => r.m === m)!.walls}
        alertAt={(v) => pick(m, v)}
      />
    )
  }
  const filter = (
    <label>
      Market
      <select value={venue} onChange={(e) => setVenue(e.target.value as Market | 'all')}>
        <option value="all">All markets</option>
        {markets.map((m) => (
          <option key={m} value={m}>
            {label[m]}
          </option>
        ))}
      </select>
    </label>
  )
  const alertsOn = cfg.enabled && (cfg.leaders.length > 0 || cfg.prices.some((p) => !p.fired))
  const rankOptions = rankKeys.map((k) => (
    <option key={k} value={k}>
      {ranks[k]}
    </option>
  ))
  return (
    <section className="tm" aria-label="Live market terminal">
      <div className="tm-nav">
        <div className="tm-tools">
          {Object.entries(panels).map(([key, name]) => (
            <button key={key} aria-pressed={panel === key} onClick={() => go(key)}>
              {name}
              {key === 'alerts' && alertsOn ? ' •' : ''}
            </button>
          ))}
        </div>
        <div className="tm-tools">
          <span className="tm-tag">Binance · display only</span>
          <button onClick={() => toggle(!setup)} aria-expanded={setup}>
            Widgets
          </button>
          <select
            aria-label="Terminal presets"
            value=""
            onChange={(e) =>
              setShow(
                e.target.value === 'flow'
                  ? { ...defaults, btc: false, spot: false, extra: false }
                  : e.target.value === 'charts'
                    ? { ...defaults, books: false, tape: false }
                    : defaults,
              )
            }
          >
            <option disabled value="">
              Presets
            </option>
            <option value="full">Full desk</option>
            <option value="charts">Charts</option>
            <option value="flow">Order flow</option>
          </select>
        </div>
      </div>
      {setup && (
        <div className="tm-card tm-tools">
          {(Object.keys(widgets) as (keyof typeof widgets)[]).map((k) => (
            <label key={k}>
              <input type="checkbox" checked={show[k]} onChange={() => setShow({ ...show, [k]: !show[k] })} />
              {widgets[k]}
            </label>
          ))}
        </div>
      )}
      {toast && (
        <div role="status" className="tm-card tm-tools tm-warn">
          <button
            onClick={() => {
              go('control')
              notify(null)
            }}
          >
            {toast.text} · View chart
          </button>
          <button onClick={() => notify(null)}>Dismiss</button>
        </div>
      )}
      {panel === 'control' && (
        <>
          <div
            className={
              'tm-layout' +
              (!show.books ? ' tm-no-books' : '') +
              (!show.spot && !show.btc ? ' tm-no-side' : '')
            }
          >
            {(show.spot || show.btc) && (
              <div className="tm-side">
                {show.spot && chart('spot', spotFrame, setSpotFrame)}
                {show.btc && (
                  <>
                    {chart('btc', '1m')}
                    {chart('btc', btcFrame, setBtcFrame)}
                  </>
                )}
              </div>
            )}
            <div className="tm-center">
              {chart('eth', '1m')}
              {show.tape && (
                <section className="tm-card">
                  <div className="tm-line">
                    <b>ETH futures · trade tape</b>
                    <span>USDT / trades</span>
                    <span className={data.start ? 'gain' : 'tm-warn'}>
                      {!data.start
                        ? 'Waiting for prints'
                        : now - data.start < 300000
                          ? 'Collecting · ' + Math.floor((now - data.start) / 1000) + 's'
                          : 'Live'}
                    </span>
                  </div>
                  <div className="tm-tape">
                    {data.tape.map((t) => {
                      const warm = !!data.start && now - data.start < t.seconds * 1000
                      return (
                        <div
                          key={t.seconds}
                          title={warm ? 'Window is still filling' : 'Aggressor sell and buy totals'}
                        >
                          <b>
                            {t.seconds >= 60 ? t.seconds / 60 + 'm' : t.seconds + 's'}
                            {warm ? '*' : ''}
                          </b>
                          <span className="loss">{data.start ? size(t.sell) : '—'}</span>
                          <small>{data.start ? t.sells : '—'}</small>
                          <span className="gain">{data.start ? size(t.buy) : '—'}</span>
                          <small>{data.start ? t.buys : '—'}</small>
                        </div>
                      )
                    })}
                  </div>
                  <div className="tm-meta">
                    <span>
                      <span className="loss">Sell</span> / <span className="gain">Buy</span> by aggressor · *
                      Partial window
                    </span>
                    <button onClick={() => go('alerts')}>Price alerts</button>
                  </div>
                </section>
              )}
              {show.extra && chart('eth', ethFrame, setEthFrame)}
            </div>
            {show.books && (
              <div className="tm-card tm-books">
                <div className="tm-line">
                  <b>ETH order books</b>
                  <button onClick={() => go('densities')}>Densities</button>
                </div>
                <div className="tm-pair">
                  {(['spot', 'eth'] as const).map((m) => (
                    <Ladder key={m} m={m} book={data[m].depth} threshold={min} pick={(p) => pick(m, p)} />
                  ))}
                </div>
              </div>
            )}
          </div>
          <div className="tm-meta">
            Times in IST · Shift or middle-drag to measure · Right-click to expand · Select a book level to
            set an alert. {show.compare ? 'BTC overlay uses the same starting price on ETH 1m and 5m.' : ''}
          </div>
        </>
      )}
      {panel === 'screener' && (
        <>
          <div className="tm-card tm-tools">
            {filter}
            <label>
              Rank by
              <select value={rank} onChange={(e) => setRank(e.target.value as Rank)}>
                {rankOptions}
              </select>
            </label>
            <label>
              Remaining rows
              <select value={secondary} onChange={(e) => setSecondary(e.target.value as Rank | 'none')}>
                <option value="none">Same ranking</option>
                {rankOptions}
              </select>
            </label>
            <label>
              Chart interval
              <select value={screenTf} onChange={(e) => setScreenTf(e.target.value as Frame)}>
                {frames.map((f) => (
                  <option key={f}>{f}</option>
                ))}
              </select>
            </label>
            <label>
              Min USDT · 1h
              <input
                type="number"
                min="0"
                value={minHour}
                onChange={(e) => setMinHour(Math.max(0, +e.target.value))}
              />
            </label>
            <label>
              Min USDT · 24h
              <input
                type="number"
                min="0"
                value={minDay}
                onChange={(e) => setMinDay(Math.max(0, +e.target.value))}
              />
            </label>
          </div>
          <div
            className="tm-screen"
            onPointerEnter={(e) => {
              if (e.pointerType === 'mouse') setPin(ordered.map((r) => r.m))
            }}
            onPointerLeave={() => setPin(null)}
          >
            {ordered.map(({ m, stats, price }) => (
              <div className="tm-card" key={m}>
                {chart(m, screenTf)}
                <div className="tm-stats">
                  {rankKeys.map((k) => (
                    <div key={k} className={rank === k ? 'tm-focus' : ''}>
                      <span>{ranks[k]}</span>
                      <b>{price === null ? '—' : stat(k, stats[k])}</b>
                    </div>
                  ))}
                  {m !== 'spot' && (
                    <>
                      <div>
                        <span>Funding</span>
                        <b>{data[m].funding == null ? '—' : data[m].funding.toFixed(5) + '%'}</b>
                      </div>
                      <div>
                        <span>Open interest</span>
                        <b>{data[m].interest ? size(data[m].interest) : '—'}</b>
                      </div>
                    </>
                  )}
                </div>
              </div>
            ))}
            {!ordered.length && <div className="tm-empty">No market matches these filters.</div>}
          </div>
          <div className="tm-meta">
            Current minute included · Growth compares 15 minutes with three hours earlier · BTC correlation
            uses 20 five-minute returns · NATR uses 30 one-minute or 14 five-minute bars. Hover to hold the
            order.
          </div>
        </>
      )}
      {panel === 'densities' && (
        <>
          <div className="tm-card tm-tools">
            {filter}
            <label>
              Side
              <select value={side} onChange={(e) => setSide(e.target.value)}>
                <option value="both">Both</option>
                <option value="bid">Bids</option>
                <option value="ask">Asks</option>
              </select>
            </label>
            <label>
              Minimum USDT
              <input
                type="number"
                step="1000"
                min="0"
                value={min}
                onChange={(e) => setMin(Math.max(0, +e.target.value))}
              />
            </label>
            <label>
              Within
              <select value={distance} onChange={(e) => setDistance(+e.target.value)}>
                {[0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30].map((n) => (
                  <option value={n} key={n}>
                    {n}%
                  </option>
                ))}
              </select>
            </label>
            <label>
              Sort
              <select value={near ? 'near' : 'size'} onChange={(e) => setNear(e.target.value === 'near')}>
                <option value="size">Largest first</option>
                <option value="near">Nearest first</option>
              </select>
            </label>
          </div>
          <div className="tm-meta">
            Up to 500 levels per side · refresh every 5s · showing {Math.min(list.length, 60)} of{' '}
            {list.length} visible matches. The largest five per market appear on charts within the price
            scale.
          </div>
          <div className="tm-tools">
            {markets.map((m) => (
              <span key={m}>
                {label[m]} ·{' '}
                {data[m].wide
                  ? Math.max(0, Math.floor((now - data[m].wide.at) / 1000)) + 's ago'
                  : 'waiting for depth'}
              </span>
            ))}
          </div>
          <div className="tm-card">
            {list.slice(0, 60).map((w) => (
              <div key={w.m + w.price} className="tm-density">
                <b>{label[w.m]}</b>
                <span className={w.side === 'ask' ? 'loss' : 'gain'}>
                  {w.side} · {decimal(w.price)}
                </span>
                <span>{size(w.value)} USDT</span>
                <span>{w.distance.toFixed(3)}%</span>
                <button onClick={() => pick(w.m, w.price)}>+ Alert</button>
              </div>
            ))}
            {!list.length && <div className="tm-empty">No matching levels in the available depth.</div>}
          </div>
        </>
      )}
      {panel === 'alerts' && (
        <>
          <div className="tm-card tm-tools">
            <b>Terminal alerts</b>
            <button aria-pressed={cfg.enabled} onClick={() => set({ ...cfg, enabled: !cfg.enabled })}>
              {cfg.enabled ? 'Alerts on' : 'Alerts off'}
            </button>
            {'speechSynthesis' in window && (
              <label>
                <input
                  type="checkbox"
                  checked={cfg.voice}
                  onChange={(e) => set({ ...cfg, voice: e.target.checked })}
                />
                Voice
              </label>
            )}
            <span>In this browser while Live terminal is open · Binance prices only</span>
          </div>
          <div className="tm-card">
            <form
              className="tm-tools"
              onSubmit={(e) => {
                e.preventDefault()
                if (!(Number(input) > 0 && Number.isFinite(+input)) || cfg.prices.length >= 30) return
                set({
                  ...cfg,
                  prices: [{ m: target, price: +input, above, id: crypto.randomUUID() }, ...cfg.prices],
                })
                setInput('')
              }}
            >
              <label>
                Market
                <select value={target} onChange={(e) => setTarget(e.target.value as Market)}>
                  {markets.map((m) => (
                    <option value={m} key={m}>
                      {label[m]}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Crosses
                <select
                  value={above ? 'above' : 'below'}
                  onChange={(e) => setAbove(e.target.value === 'above')}
                >
                  <option value="above">Above</option>
                  <option value="below">Below</option>
                </select>
              </label>
              <label>
                Price (USDT)
                <input
                  type="number"
                  min=".01"
                  step=".01"
                  required
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                />
              </label>
              <button disabled={cfg.prices.length >= 30}>Add alert</button>
            </form>
            {cfg.prices.map((a) => (
              <div className="tm-line" key={a.id}>
                <strong>
                  {symbol(a.m)} · {label[a.m]} {a.above ? 'above' : 'below'} {decimal(a.price)}
                </strong>
                {a.fired ? (
                  <button
                    onClick={() =>
                      set({
                        ...cfg,
                        prices: cfg.prices.map((p) => (a.id === p.id ? { ...p, fired: undefined } : p)),
                      })
                    }
                  >
                    Rearm
                  </button>
                ) : (
                  <span>{cfg.enabled ? 'Watching' : 'Paused'}</span>
                )}
                <button onClick={() => set({ ...cfg, prices: cfg.prices.filter((p) => p.id !== a.id) })}>
                  Remove
                </button>
              </div>
            ))}
            {cfg.prices.length >= 30 && <p>Remove an alert to add another.</p>}
          </div>
          <section className="tm-card">
            <h3>Market leaders</h3>
            <div className="tm-tools">
              {rules.map((k) => (
                <label key={k}>
                  <input
                    type="checkbox"
                    checked={cfg.leaders.includes(k)}
                    onChange={() =>
                      set({
                        ...cfg,
                        leaders: cfg.leaders.includes(k)
                          ? cfg.leaders.filter((r) => r !== k)
                          : [...cfg.leaders, k],
                      })
                    }
                  />
                  {ranks[k]}
                </label>
              ))}
            </div>
            <p>
              New leaders across all three markets. Daily alerts trigger within 0.15% of the 24h high or low.
              Each rule can fire once a minute.
            </p>
          </section>
          <section className="tm-card">
            <div className="tm-line">
              <b>Recent alerts</b>
              <button onClick={() => set({ ...cfg, history: [] })}>Clear history</button>
            </div>
            {!cfg.history.length && <p>No alerts yet.</p>}
            {cfg.history.map((r, i) => (
              <div className="tm-line" key={i}>
                <span>
                  {clock(r.at, true)} · {clock(r.at)} IST
                </span>
                <button onClick={() => go('control')}>{r.text}</button>
              </div>
            ))}
          </section>
        </>
      )}
      <div className="tm-meta">
        <span>Reference markets only · ETHUSD Paper orders use Delta India</span>
        <Link to={ethLink('market', deltaTf, focus)}>Delta scanner &amp; alerts · {deltaTf}</Link>
        <Link to={ethLink('chart', deltaTf, focus)}>Vela · ETHUSD · {deltaTf}</Link>
      </div>
    </section>
  )
}
