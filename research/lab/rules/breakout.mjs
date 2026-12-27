// A close above the highest high of the last 20 bars (below the lowest low for shorts), on 4-hour bars.
// Stop two average true ranges away, target four, held at most ten days.
function orders(bars, minutes, n = 20) {
  const out = [],
    step = minutes * 60;
  let atr = null;
  for (let i = 1; i < bars.length; i++) {
    const [t, , h, l, c] = bars[i],
      pc = bars[i - 1][4];
    const tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    atr = atr === null ? tr : (atr * (n - 1) + tr) / n;
    if (i <= n) continue;
    let hi = -Infinity,
      lo = Infinity;
    for (let q = i - n; q < i; q++) {
      hi = Math.max(hi, bars[q][2]);
      lo = Math.min(lo, bars[q][3]);
    }
    const side = c > hi && pc <= hi ? 'long' : c < lo && pc >= lo ? 'short' : null;
    if (!side) continue;
    const d = side === 'long' ? 1 : -1;
    out.push({
      side,
      at: t + step,
      entry: 'market',
      stop: c - d * 2 * atr,
      target: c + d * 4 * atr,
      holdMin: 10 * 24 * 60,
    });
  }
  return out;
}

export default [
  {
    id: 'breakout-4h',
    title: '20-bar breakout on 4h, stop 2 ATR, target 4 ATR',
    source: 'Donchian channel breakout (the turtle rules); the Trend Paper desk trades the daily form',
    why: 'Large moves start with a new high; a wide stop keeps fees small against the move.',
    loser: 'Traders selling a new high as "too far".',
    run: (ctx) => orders(ctx.frame(240), 240),
  },
];
