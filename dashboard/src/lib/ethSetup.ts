import type { EthLiveCell } from '../api/ethPaper'
export const stratId = 'strat-trap-vwap-engine-author-native'

export function currentSetup(cell: EthLiveCell | undefined, closeAt: number, span: number) {
  if (
    cell?.scannerId !== stratId ||
    cell.source !== 'live' ||
    !cell.completedAt ||
    cell.completedAt < closeAt
  )
    return
  for (const row of cell.contexts ?? []) {
    if (
      row.kind !== 'info' ||
      row.scannerId !== stratId ||
      row.symbol !== 'ETHUSD' ||
      row.barTime !== closeAt - span ||
      row.at < closeAt ||
      row.at > cell.completedAt
    )
      continue
    try {
      const a = JSON.parse(row.message)
      if (
        a?.ind !== 'STRAT' ||
        a.v !== '1.9.0' ||
        a.sym !== 'ETHUSD' ||
        String(a.tf) !== row.tf.slice(0, -1) ||
        !/^(setup|watch)_(bull|bear)$/.test(a.action) ||
        !Number.isSafeInteger(a.setupTime) ||
        a.setupTime % span !== 0 ||
        a.setupTime > row.barTime ||
        a.action.startsWith('setup') !== (a.setupTime === row.barTime) ||
        !Number.isInteger(a.expiryBars) ||
        a.expiryBars < 1 ||
        a.expiryBars > 20 ||
        ![a.trig, a.stop].every((v) => Number.isFinite(v) && v > 0)
      )
        continue
      const long = a.action.endsWith('bull')
      const expires = a.setupTime + (a.expiryBars + 1) * span
      if (expires <= closeAt || (long ? a.trig <= a.stop : a.trig >= a.stop)) continue
      return {
        id: row.id,
        long,
        pattern: String(a.pattern ?? 'STRAT').slice(0, 42),
        trigger: Number(a.trig),
        stop: Number(a.stop),
        expires,
        closeAt,
        span,
      }
    } catch {
      /* No valid setup */
    }
  }
}

export type Setup = NonNullable<ReturnType<typeof currentSetup>>
export type SetupTick = { time: number; price: number; crossed: boolean }
export function updateSetup(
  setup: Setup,
  prior: SetupTick | undefined,
  price: number,
  time: number,
  now: number,
  high = price,
  low = price,
) {
  if (
    !Number.isFinite(time) ||
    time <= (prior?.time ?? 0) ||
    time < setup.closeAt ||
    time >= setup.closeAt + setup.span ||
    Math.abs(now - time) > 10000 ||
    ![price, high, low].every((x) => Number.isFinite(x) && x > 0) ||
    high < price ||
    low > price
  )
    return prior
  return {
    price,
    time,
    crossed: !!prior?.crossed || (setup.long ? high > setup.trigger : low < setup.trigger),
  }
}

export function setupProgress(setup: Setup, tick: SetupTick | undefined, now: number) {
  if (now >= setup.closeAt + setup.span || now >= setup.expires) return 'Waiting for closed candle'
  if (!tick || now < tick.time || now - tick.time > 10000) return 'Waiting for fresh ETH price'
  if (setup.long ? tick.price < setup.stop : tick.price > setup.stop)
    return 'Beyond invalidation · awaiting close'
  if (tick.crossed) return 'Crossed · awaiting close'
  return '$' + Math.abs(tick.price - setup.trigger).toFixed(2) + ' to trigger'
}
