// A bar pokes through a confirmed swing level. "Reversal" fades it when the bar closes back inside;
// "continuation" goes with it when the bar closes beyond. Market entry at the close, held 60 minutes.
function orders(bars, minutes, mode, piv = 10) {
  const out = [],
    step = minutes * 60;
  let highs = [],
    lows = [];
  for (let i = 0; i < bars.length; i++) {
    const p = i - piv,
      [t, , h, l, c] = bars[i];
    if (p >= piv) {
      let hi = true,
        lo = true;
      for (let q = p - piv; q <= p + piv; q++) {
        if (q === p) continue;
        if (bars[q][2] >= bars[p][2]) hi = false;
        if (bars[q][3] <= bars[p][3]) lo = false;
      }
      if (hi) highs.push([bars[p][2], p]);
      if (lo) lows.push([bars[p][3], p]);
    }
    highs = highs.filter((x) => i - x[1] <= 200);
    lows = lows.filter((x) => i - x[1] <= 200);
    const up = highs.filter((x) => h > x[0]),
      down = lows.filter((x) => l < x[0]);
    const at = t + step;
    if (up.length) {
      const level = Math.min(...up.map((x) => x[0]));
      if (mode === 'reversal' ? c < level : c > level)
        out.push({ side: mode === 'reversal' ? 'short' : 'long', at, entry: 'market', holdMin: 60 });
    }
    if (down.length) {
      const level = Math.max(...down.map((x) => x[0]));
      if (mode === 'reversal' ? c > level : c < level)
        out.push({ side: mode === 'reversal' ? 'long' : 'short', at, entry: 'market', holdMin: 60 });
    }
    highs = highs.filter((x) => h <= x[0]);
    lows = lows.filter((x) => l >= x[0]);
  }
  return out;
}

export default [
  {
    id: 'sweep-reversal-15m',
    title: 'Fade a swept swing level, 15m, hold 60 min',
    source: 'Scorecard pattern of 27 Dec 2026 (false breakout, swing failure, equal highs and lows)',
    why: 'A poke through a level that closes back inside has run the stops and has no follow-through.',
    loser: 'Breakout traders who entered on the poke.',
    run: (ctx) => orders(ctx.frame(15), 15, 'reversal'),
  },
  {
    id: 'sweep-continuation-15m',
    title: 'Go with a break of a swing level, 15m, hold 60 min',
    source: 'The mirror of the reversal test, which was negative before fees',
    why: 'A close beyond an old level starts a move as stops and breakout orders add to it.',
    loser: 'Traders fading the break.',
    run: (ctx) => orders(ctx.frame(15), 15, 'continuation'),
  },
];
