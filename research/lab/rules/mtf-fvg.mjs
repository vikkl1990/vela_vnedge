// Three timeframes: trend on the highest, a pullback into a fair-value gap on the middle one, and on
// the lowest a reclaim of an opposing gap (IFVG) with a retest entry.
//   scalp: 1h -> 15m -> 1m      day: 4h -> 1h -> 5m      swing: daily -> 4h -> 1h
// Long (short is the mirror):
//   1. the trend frame closes above its 20-bar average, and that average is rising;
//   2. price pulls back into a bullish gap of the middle frame that has not been closed through;
//   3. inside it, the entry frame closes back above a bearish gap of its own;
//   4. a resting limit at the top of that gap, stop one tick under the pullback low, target the
//      nearest swing high of the middle frame, taken only when that is at least twice the risk.
const TICK = 0.05;

function orders(ctx, { trend, zone, entry, holdMin }) {
  const out = [];
  const T = ctx.frame(trend),
    Z = ctx.frame(zone),
    E = ctx.frame(entry);
  const tStep = trend * 60,
    zStep = zone * 60,
    eStep = entry * 60;
  for (const side of ['long', 'short']) {
    const d = side === 'long' ? 1 : -1;
    const hi = (b) => (d > 0 ? b[2] : -b[3]),
      lo = (b) => (d > 0 ? b[3] : -b[2]),
      cl = (b) => b[4] * d;
    // 1. trend state, known when each trend bar closes
    const up = [];
    let ema = null;
    const emas = [];
    for (let i = 0; i < T.length; i++) {
      ema = ema === null ? cl(T[i]) : ema + (2 / 21) * (cl(T[i]) - ema);
      emas.push(ema);
      up.push(i >= 25 && cl(T[i]) > ema && ema > emas[i - 5]);
    }
    let ti = -1,
      zi = -1;
    let gaps = [], // middle-frame gaps in our direction: { bottom, top, born }
      swings = []; // middle-frame swing highs: [level, index]
    let live = null; // the pullback being worked: { gap, low, since, inner }
    for (let e = 2; e < E.length; e++) {
      const now = E[e][0] + eStep;
      while (ti + 1 < T.length && T[ti + 1][0] + tStep <= now) ti++;
      while (zi + 1 < Z.length && Z[zi + 1][0] + zStep <= now) {
        zi++;
        if (zi >= 2 && lo(Z[zi]) > hi(Z[zi - 2]))
          gaps.push({ bottom: hi(Z[zi - 2]), top: lo(Z[zi]), born: zi });
        gaps = gaps.filter((g) => cl(Z[zi]) >= g.bottom && zi - g.born <= 60);
        const p = zi - 2;
        if (p >= 2 && [p - 2, p - 1, p + 1, p + 2].every((q) => hi(Z[q]) < hi(Z[p])))
          swings.push([hi(Z[p]), p]);
        swings = swings.filter((s) => zi - s[1] <= 120);
      }
      if (ti < 0 || !up[ti]) {
        live = null;
        continue;
      }
      const bar = E[e];
      if (!live) {
        // 2. the first touch of the most recent open gap
        const g = gaps.findLast((x) => zi > x.born && lo(bar) <= x.top && cl(bar) >= x.bottom);
        if (!g) continue;
        gaps = gaps.filter((x) => x !== g);
        live = { gap: g, low: lo(bar), since: e, inner: null };
      }
      live.low = Math.min(live.low, lo(bar));
      if (cl(bar) < live.gap.bottom || e - live.since > 30) {
        live = null;
        continue;
      }
      // 3. an opposing gap on the entry frame, then a close back above it
      if (hi(bar) < lo(E[e - 2])) live.inner = lo(E[e - 2]);
      if (live.inner === null || cl(bar) <= live.inner) continue;
      const at = now,
        price = live.inner,
        stop = live.low - TICK,
        risk = price - stop;
      const target = swings
        .map((s) => s[0])
        .filter((level) => level >= price + 2 * risk)
        .sort((a, b) => a - b)[0];
      live = null;
      if (!(risk > 0) || target === undefined) continue;
      out.push({
        side,
        at,
        entry: price * d,
        stop: stop * d,
        target: target * d,
        expireMin: 20 * entry,
        holdMin,
      });
    }
  }
  return out;
}

const card = {
  source: 'Pasted model, 27 Dec 2026 ("4H uptrend, pullback into a 1H FVG, 5m IFVG reclaim + retest")',
  why: "Trading only pullbacks inside a larger trend puts the entry near the trend frame's support.",
  loser: 'Traders shorting the pullback against the larger trend.',
};
export default [
  { key: 'scalp', title: 'Scalp 1h → 15m → 1m', trend: 60, zone: 15, entry: 1, holdMin: 24 * 60 },
  { key: 'day', title: 'Day 4h → 1h → 5m', trend: 240, zone: 60, entry: 5, holdMin: 5 * 24 * 60 },
  { key: 'swing', title: 'Swing daily → 4h → 1h', trend: 1440, zone: 240, entry: 60, holdMin: 20 * 24 * 60 },
].map((s) => ({
  id: `mtf-fvg-${s.key}`,
  title: `Trend, gap pullback, reclaim and retest: ${s.title}`,
  ...card,
  // Only the day stack is recorded live (decision 387): the scalp stack lost in training and the swing one barely trades.
  live: s.key === 'day',
  run: (ctx) => orders(ctx, s),
}));
