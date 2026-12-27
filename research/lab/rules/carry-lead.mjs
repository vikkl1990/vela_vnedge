// Two ideas that are not a prediction from Delta's own bars: being paid funding, and following a
// larger exchange. Both need data beyond the price series; without it they return nothing.

/** One leg, around the settlement only: on the paid side from 30 minutes before to 30 minutes after. */
function fundingOneLeg(ctx) {
  const out = [];
  for (const [t, pct] of ctx.funding) {
    if (pct === 0) continue;
    const a = ctx.price(t - 1800),
      b = ctx.price(t + 1800);
    if (!a || !b) continue;
    const side = pct > 0 ? 'short' : 'long';
    const move = (b / a - 1) * 1e4 * (side === 'long' ? 1 : -1);
    // Funding is in percent per interval: 0.01 is one basis point of the position.
    out.push({ side, entryT: t - 1800, grossBps: move + Math.abs(pct) * 100, feeBps: 11.8 });
  }
  return out;
}

/**
 * Two legs and no price exposure: short the venue paying more and long the other while the average
 * difference of the last nine settlements is above half a basis point; flat when it is gone. One
 * record per settlement held: the difference collected less the move in the price gap between the
 * venues. Opening or closing the pair costs 7 bps (market orders on both).
 */
function fundingTwoVenues(ctx) {
  const out = [],
    recent = [];
  let pos = 0,
    lastGap = null;
  for (const [t, pct] of ctx.funding) {
    const other = ctx.refFunding.get(t),
      d = ctx.price(t),
      r = ctx.ref.get(t - 60);
    if (other === undefined || !d || !r) continue;
    const diff = (pct - other) * 100,
      gap = (d / r - 1) * 1e4;
    let cost = 0;
    const gross = pos !== 0 ? pos * diff - pos * (gap - lastGap) : null;
    lastGap = gap;
    recent.push(diff);
    if (recent.length > 9) recent.shift();
    const avg = recent.reduce((a, b) => a + b, 0) / recent.length;
    let want = pos;
    if (recent.length === 9) {
      if (pos === 0) want = avg > 0.5 ? 1 : avg < -0.5 ? -1 : 0;
      else if ((pos === 1 && avg < 0) || (pos === -1 && avg > 0)) want = 0;
    }
    if (want !== pos) cost = 7;
    if (gross !== null || cost) out.push({ side: 'short', entryT: t, grossBps: gross ?? 0, feeBps: cost });
    pos = want;
  }
  return out;
}

/** Binance has moved more than Delta in the minute just closed: go with the difference for one minute. */
function exchangeLead(ctx, late) {
  const out = [],
    m1 = ctx.m1;
  for (let i = 1; i < m1.length; i++) {
    const t = m1[i][0];
    if (m1[i - 1][0] !== t - 60) continue;
    const a = ctx.ref.get(t),
      b = ctx.ref.get(t - 60);
    if (!a || !b) continue;
    const gap = (a / b - m1[i][4] / m1[i - 1][4]) * 1e4;
    if (Math.abs(gap) < 2) continue;
    out.push({ side: gap > 0 ? 'long' : 'short', at: t + 60 + (late ? 60 : 0), entry: 'market', holdMin: 1 });
  }
  return out;
}

export default [
  {
    id: 'funding-one-leg',
    title: 'Be on the paid side of funding, 30 min around the settlement',
    source: 'Delta funding history for ETHUSD (0.01% per 8 h is the usual figure)',
    why: 'The side that is paid collects the rate for being in the position at the settlement.',
    loser: 'Whoever holds the paying side through the settlement.',
    run: fundingOneLeg,
  },
  {
    id: 'funding-two-venues',
    title: 'Funding difference, Delta against Binance, no price exposure',
    source: 'Cash-and-carry between two perpetuals; Delta paid 3.0% a year more than Binance in 2026',
    why: 'Two venues price the same contract differently; holding both sides keeps the difference.',
    loser: 'Leveraged longs on the venue with the higher rate.',
    run: fundingTwoVenues,
  },
  {
    id: 'exchange-lead-1m',
    title: 'Follow Binance when Delta lags by 2 bps in a minute',
    source: 'Lead-lag between a large and a small venue for the same asset',
    why: 'Price is discovered on the larger venue; the smaller one catches up.',
    loser: 'Resting orders on Delta that have not been repriced.',
    run: (ctx) => exchangeLead(ctx, false),
  },
  {
    id: 'exchange-lead-1m-late',
    title: 'The same, entered one minute later',
    source: 'A check on the rule above: is the catch-up still there once the stale last price is gone?',
    why: 'If the lead is real and slow, some of it survives a minute.',
    loser: 'Resting orders on Delta that have not been repriced.',
    run: (ctx) => exchangeLead(ctx, true),
  },
];
