// Research only. Booked positions keep the scanner side, size, stop and entry.
// The patterns are observable diagnostics. No tag controls an order.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { loadMarginWindow } from './eth-margin-study.mjs';
import { loadControls } from './eth-exit-controls.mjs';
import { startReplay, processEvent, finishReplay, compare } from './eth-momentum-study.mjs';
import { splitLegs } from '../server/src/paper/logic.ts';
import { csv } from './eth-combined-report.mjs';

const key = 'all';
const ms = (tf) => parseInt(tf, 10) * 60000;
const upper = { '1m': '5m', '3m': '15m', '5m': '15m', '15m': '30m' };
export function candleIndex(rows) {
  const index = new Map();
  for (const e of rows) {
    if (
      e.kind !== 'candle_closed' ||
      e.payload?.historical !== false ||
      e.source !== 'execution-candles' ||
      e.symbol !== 'ETHUSD'
    )
      continue;
    const { tf, bar: b } = e.payload;
    if (
      !b ||
      ![b.open, b.close, b.low, b.high].every((x) => Number.isFinite(x) && x > 0) ||
      b.high < Math.max(b.open, b.close) ||
      b.low > Math.min(b.open, b.close) ||
      !Number.isSafeInteger(e.receivedAt) ||
      b.time + ms(tf) > e.receivedAt
    )
      continue;
    const k = tf + '/' + b.time;
    if (!index.has(k) || index.get(k).received > e.receivedAt) index.set(k, { ...b, received: e.receivedAt });
  }
  return index;
}
export function windowAt(index, tf, time, at, n = 35) {
  if (!tf || time + ms(tf) > at) return;
  const bars = Array.from({ length: n }, (_, i) => index.get(tf + '/' + (time - (n - i - 1) * ms(tf))));
  if (bars.every((b) => b && b.received < at)) return bars;
}
function ema(bars) {
  let avg = bars.slice(0, 21).reduce((v, b) => v + b.close, 0) / 21;
  return bars.map((b, i) => (i < 21 ? avg : (avg += (b.close - avg) / 11)));
}
// Mirror the same rules for shorts by reflecting price, including wicks.
export function patterns(bars, side, px) {
  const d = side === 'long' ? 1 : -1;
  const b = bars.map((x) => ({
    high: d * (d === 1 ? x.high : x.low),
    low: d * (d === 1 ? x.low : x.high),
    open: d * x.open,
    close: d * x.close,
  }));
  const c = b.at(-1),
    p = b.at(-2),
    a = ema(b);
  const resistance = Math.max(...b.slice(-22, -2).map((x) => x.high));
  const support = Math.min(...b.slice(-21, -1).map((x) => x.low));
  const body = c.close - c.open;
  const confirmed =
    body > 0 &&
    (c.close > p.high ||
      c.open - c.low >= body ||
      (p.close < p.open && c.open <= p.close && c.close >= p.open));
  const tr = b.slice(1).map((x, i) => Math.max(x.high, b[i].close) - Math.min(x.low, b[i].close));
  const atr = tr
    .slice(14)
    .reduce((a, v) => a + (v - a) / 14, tr.slice(0, 14).reduce((v, x) => v + x, 0) / 14);
  const structural = d * (Math.min(c.low, p.low) - 0.4 * atr);
  const risk = d * (px - structural);
  const pivot = b
    .slice(1, -1)
    .filter((x, i) => x.high > b[i].high && x.high > b[i + 2].high && x.high > d * px);
  const room = pivot.length && risk > 0 ? (Math.min(...pivot.map((x) => x.high)) - d * px) / risk : null;
  return {
    confirmed,
    breakRetest:
      confirmed &&
      p.close > resistance &&
      p.open <= resistance &&
      c.low <= resistance &&
      c.close > resistance,
    sweepReclaim: confirmed && c.low < support && c.close > support,
    firstPullback:
      confirmed &&
      a.at(-1) > a.at(-6) &&
      b.slice(-6, -1).every((x, i) => x.low > a.at(-6 + i)) &&
      c.low <= a.at(-1) &&
      c.close > a.at(-1),
    atr14: atr,
    referenceStop: structural,
    roomR: room,
  };
}
export function splitRun(run, p) {
  const [one, two, runner] = splitLegs(p.qty, [0.4, 0.4, 0.2], 3);
  assert(one > 0 && two > 0 && runner > 0 && one + two + runner === p.qty);
  return { ...run, clip: one, remaining: [one, two], runner };
}
export function replay(items, events) {
  const active = new Map(),
    liquidity = new Map();
  let n = 0;
  for (const e of events) {
    while (n < items.length && items[n].p.entryAt <= e.at) {
      const item = items[n++],
        s = startReplay(item, 0);
      if (!s) continue;
      s.runs = s.runs.filter((r) => r.key === key).map((r) => splitRun(r, item.p));
      assert.equal(s.runs.length, 2);
      active.set(item.p.id, s);
    }
    if (active.size) processEvent(active, e, liquidity);
  }
  for (const s of active.values()) {
    if (events.at(-1).at < s.until) s.item.cell.excluded = 'Incomplete tape';
    finishReplay(s);
  }
  return items.map((i) => i.cell);
}
const rate = (xs) => (xs.length ? (100 * xs.filter((x) => x > 0).length) / xs.length : null);
const sum = (xs) => (xs.length ? xs.reduce((a, x) => a + x, 0) : null);
export function outcome(cells) {
  const m = compare(cells, key),
    pairs = cells.filter((c) => c.results?.[key]?.stress);
  const actual = pairs.map((x) => x.actual),
    values = pairs.map((x) => x.results[key].base.value),
    stress = pairs.map((x) => x.results[key].stress.value);
  const all = cells.map((x) => x.actual);
  return {
    closed: all.length,
    allWR: rate(all),
    allNet: sum(all),
    matched: m.controls,
    changed: m.changed,
    scannerWR: rate(actual),
    scannerNet: sum(actual),
    splitWR: rate(values),
    splitNet: sum(values),
    stressWR: rate(stress),
    stressNet: sum(stress),
    winnersCut: m.winnersCut,
    winnersLost: m.winnersLost,
    lossToWin: m.lossToWin,
    stopToWin: m.stopToWin,
  };
}
export async function study(dir, candles, out) {
  const ctx = await loadMarginWindow(dir, dir),
    items = loadControls(ctx.data);
  const cells = replay(items, ctx.events);
  const index = candleIndex(
    gunzipSync(readFileSync(candles))
      .toString()
      .trim()
      .split('\n')
      .map((x) => JSON.parse(x)),
  );
  const assigned = ctx.data.assigned.flatMap(([scanner, tf]) =>
    ['long', 'short'].map((side) => ({ scanner, tf, side })),
  );
  const match = (c, g) => c.scanner === g.scanner && c.tf === g.tf && c.side === g.side;
  const matrix = assigned.map((g) => ({ ...g, ...outcome(cells.filter((c) => match(c, g))) }));
  const entries = ctx.jobs.map(({ s, at, native, signalPrice }) => {
    const tf = s.tf,
      bars = windowAt(index, tf, s.bar_time, at),
      htf = upper[tf];
    const h = htf && windowAt(index, htf, Math.floor(at / ms(htf)) * ms(htf) - ms(htf), at);
    const tag = bars ? patterns(bars, s.side, signalPrice) : {};
    const cell = cells.find((c) => c.id === native?.id);
    return {
      scanner: s.scanner_id,
      tf,
      side: s.side,
      signal: s.id,
      at,
      bar: s.bar_time,
      action: s.action,
      position: native?.id,
      net: cell?.actual,
      covered: !!bars,
      htf,
      aligned: h ? (h.at(-1).close - ema(h).at(-1)) * (s.side === 'long' ? 1 : -1) > 0 : null,
      confirmed: tag.confirmed,
      breakRetest: tag.breakRetest,
      sweepReclaim: tag.sweepReclaim,
      firstPullback: tag.firstPullback,
      atr14: tag.atr14,
      scannerStop: s.sl,
      referenceStop: tag.referenceStop,
      roomR: tag.roomR,
    };
  });
  assert.equal(
    matrix.reduce((v, x) => v + x.closed, 0),
    cells.length,
  );
  const summarize = (rows) =>
    Object.assign(
      {},
      ...['covered', 'breakRetest', 'sweepReclaim', 'firstPullback'].map((k) => {
        const subset = rows.filter((x) => x[k]),
          pnl = subset.map((x) => x.net).filter(Number.isFinite);
        return {
          [k + 'Signals']: subset.length,
          [k + 'Closed']: pnl.length,
          [k + 'WR']: rate(pnl),
          [k + 'Net']: sum(pnl),
        };
      }),
    );
  csv(join(out, 'entry-context.csv'), entries);
  csv(
    join(out, 'entry-groups.csv'),
    assigned.map((g) => ({ ...g, ...summarize(entries.filter((e) => match(e, g))) })),
  );
  csv(join(out, 'playbook.csv'), matrix);
  csv(
    join(out, 'playbook-trades.csv'),
    cells.map((c) => ({
      id: c.id,
      scanner: c.scanner,
      tf: c.tf,
      side: c.side,
      reason: c.reason,
      net: c.actual,
      split: c.results?.all?.base.value,
      stress: c.results?.all?.stress.value,
      excluded: c.excluded,
      fees: c.results?.all?.base.fees,
      policy: c.policy,
    })),
  );
  console.log(
    outcome(cells),
    summarize(entries),
    matrix.filter((x) => x.scanner.includes('strat-trap') && x.tf === '1m'),
  );
}
if (import.meta.main) await study(...process.argv.slice(2));
