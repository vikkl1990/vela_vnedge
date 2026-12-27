// The research lab's tester (decision 383). Research only: it reads prices and writes files.
// It has no broker, settings, store or routing dependencies and cannot place or change an order.
//
// A rule turns one-minute bars into orders. The tester fills them on later one-minute bars, charges
// fees, and judges the rule on the training span. Only a rule that passes there is shown the holdout,
// once: the result is written to a registry and a changed rule cannot be judged on it again.

/** Round trip pieces in basis points, tax included: market orders and resting limits. */
export const TAKER_BPS = 5.9;
export const MAKER_BPS = 2.36;
/** Everything from here on is the holdout. Fixed, so it does not drift as new data arrives. */
export const HOLDOUT_START = Date.UTC(2026, 8, 10) / 1000;
export const MIN_TRADES = 100;
export const HOLDOUT_MIN_TRADES = 30;

/** Index one-minute bars `[t, o, h, l, c, v]` (seconds) by time. */
export function market(bars) {
  const at = new Map();
  for (let i = 0; i < bars.length; i++) at.set(bars[i][0], i);
  return { bars, at, first: bars[0]?.[0] ?? 0, last: bars.at(-1)?.[0] ?? 0 };
}

/**
 * Bars of `minutes` built from one-minute bars. A bar with a missing minute is dropped, unless `share`
 * allows it: the minute series has gaps, and a daily bar is rarely whole. A bar whose period runs past
 * `end` is still forming and is never returned, however many of its minutes are held.
 */
export function aggregate(bars, minutes, share = 1, end = Infinity) {
  const step = minutes * 60,
    out = [];
  let cur = null,
    n = 0;
  for (const [t, o, h, l, c, v] of bars) {
    const k = Math.floor(t / step) * step;
    if (cur && cur[0] === k) {
      cur[2] = Math.max(cur[2], h);
      cur[3] = Math.min(cur[3], l);
      cur[4] = c;
      cur[5] += v;
      n++;
    } else {
      if (cur && n >= minutes * share) out.push(cur);
      cur = [k, o, h, l, c, v];
      n = 1;
    }
  }
  if (cur && n >= minutes * share && cur[0] + step <= end) out.push(cur);
  return out;
}

/**
 * Fill one order on the one-minute bars after `order.at` (the first second it may act).
 *
 * order: { side, at, entry: 'market' | price, stop?, target?, holdMin, expireMin? }
 * A market order fills at the close of the minute that ends at `at`. A limit rests until touched,
 * is cancelled at `expireMin`, and is cancelled if the target is reached first. A bar that touches
 * both stop and target is the stop; a limit's own fill bar can only be judged for the stop.
 * Returns null when the order never fills or the data ends before it can be resolved.
 */
export function resolve(m, order) {
  const d = order.side === 'long' ? 1 : -1;
  const limit = order.entry !== 'market';
  const beyond = (px, level) => (d > 0 ? px >= level : px <= level);
  const through = (px, level) => (d > 0 ? px <= level : px >= level);
  let entryT = null,
    entryPx = null;
  const end = order.at + ((limit ? (order.expireMin ?? 0) : 0) + order.holdMin + 5) * 60;
  if (end > m.last) return null;
  if (!limit) {
    const i = m.at.get(order.at - 60);
    if (i === undefined) return null;
    entryT = order.at;
    entryPx = m.bars[i][4];
  }
  for (let t = order.at; t <= m.last; t += 60) {
    const i = m.at.get(t);
    if (i === undefined) continue;
    const [, , h, l, c] = m.bars[i];
    const fav = d > 0 ? h : l,
      adv = d > 0 ? l : h;
    if (entryT === null) {
      if (t - order.at > (order.expireMin ?? 0) * 60) return null;
      if (order.target !== undefined && beyond(fav, order.target)) return null;
      if (!through(adv, order.entry)) continue;
      entryT = t;
      entryPx = order.entry;
      if (order.stop !== undefined && through(adv, order.stop))
        return { ...fill(order, entryT, entryPx, limit), exitT: t + 60, exitPx: order.stop, reason: 'stop' };
      continue;
    }
    if (order.stop !== undefined && through(adv, order.stop))
      return { ...fill(order, entryT, entryPx, limit), exitT: t + 60, exitPx: order.stop, reason: 'stop' };
    if (order.target !== undefined && beyond(fav, order.target))
      return {
        ...fill(order, entryT, entryPx, limit),
        exitT: t + 60,
        exitPx: order.target,
        reason: 'target',
      };
    if (t + 60 - entryT >= order.holdMin * 60)
      return { ...fill(order, entryT, entryPx, limit), exitT: t + 60, exitPx: c, reason: 'time' };
  }
  return null;
}
/**
 * Where a live order stands on the bars held so far. Same rules as `resolve`, but it answers before
 * the outcome is known: 'waiting' (a limit not yet touched), 'open' (filled, still running), 'missed'
 * (lapsed, or the target came first) or 'done' with the trade.
 */
export function track(m, order) {
  const d = order.side === 'long' ? 1 : -1;
  const limit = order.entry !== 'market';
  const beyond = (px, level) => (d > 0 ? px >= level : px <= level);
  const through = (px, level) => (d > 0 ? px <= level : px >= level);
  let entryT = null,
    entryPx = null;
  if (!limit) {
    const i = m.at.get(order.at - 60);
    if (i === undefined) return { status: 'waiting' };
    entryT = order.at;
    entryPx = m.bars[i][4];
  }
  const done = (t, exitPx, reason) => ({
    status: 'done',
    trade: { ...fill(order, entryT, entryPx, limit), exitT: t + 60, exitPx, reason },
  });
  for (let t = order.at; t <= m.last; t += 60) {
    const i = m.at.get(t);
    if (i === undefined) continue;
    const [, , h, l, c] = m.bars[i];
    const fav = d > 0 ? h : l,
      adv = d > 0 ? l : h;
    if (entryT === null) {
      if (t - order.at > (order.expireMin ?? 0) * 60)
        return { status: 'missed', reason: 'not filled in time' };
      if (order.target !== undefined && beyond(fav, order.target))
        return { status: 'missed', reason: 'reached the target without a fill' };
      if (!through(adv, order.entry)) continue;
      entryT = t;
      entryPx = order.entry;
      if (order.stop !== undefined && through(adv, order.stop)) return done(t, order.stop, 'stop');
      continue;
    }
    if (order.stop !== undefined && through(adv, order.stop)) return done(t, order.stop, 'stop');
    if (order.target !== undefined && beyond(fav, order.target)) return done(t, order.target, 'target');
    if (t + 60 - entryT >= order.holdMin * 60) return done(t, c, 'time');
  }
  if (entryT === null)
    return m.last + 60 - order.at > (order.expireMin ?? 0) * 60
      ? { status: 'missed', reason: 'not filled in time' }
      : { status: 'waiting' };
  return { status: 'open', entryT, entryPx };
}
const fill = (order, entryT, entryPx, maker) => ({ side: order.side, entryT, entryPx, entryMaker: maker });

/** What the trade made in basis points of its entry price, before and after fees times `feeMult`. */
export function result(trade, feeMult = 1) {
  // A rule that is not a single order on Delta (two venues, or funding in the result) reports its own
  // figures: what it made before costs and what those costs are.
  if (trade.grossBps !== undefined)
    return { gross: trade.grossBps, net: trade.grossBps - (trade.feeBps ?? 0) * feeMult };
  const d = trade.side === 'long' ? 1 : -1;
  const gross = ((trade.exitPx - trade.entryPx) / trade.entryPx) * d * 1e4;
  // A target is a resting limit; a stop and a timed exit cross the spread.
  const fees =
    (trade.entryMaker ? MAKER_BPS : TAKER_BPS) + (trade.reason === 'target' ? MAKER_BPS : TAKER_BPS);
  return { gross, net: gross - fees * feeMult };
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

/** Figures for a set of resolved trades. Day sums, not single trades, carry the significance. */
export function measure(trades) {
  const rows = [...trades].sort((a, b) => a.entryT - b.entryT);
  const net = rows.map((t) => result(t).net),
    twice = rows.map((t) => result(t, 2).net),
    gross = rows.map((t) => result(t).gross);
  const half = rows.length >> 1;
  const days = new Map();
  rows.forEach((t, i) => {
    const k = Math.floor(t.entryT / 86400);
    days.set(k, (days.get(k) ?? 0) + net[i]);
  });
  const sums = [...days.values()],
    total = sums.reduce((a, b) => a + b, 0),
    best = [...sums]
      .sort((a, b) => b - a)
      .slice(0, 5)
      .reduce((a, b) => a + b, 0);
  const dm = mean(sums),
    sd = Math.sqrt(sums.reduce((a, b) => a + (b - dm) ** 2, 0) / Math.max(1, sums.length - 1));
  const won = net.filter((x) => x > 0),
    lost = net.filter((x) => x <= 0);
  return {
    trades: rows.length,
    days: sums.length,
    grossBps: mean(gross),
    netBps: mean(net),
    doubleFeeBps: mean(twice),
    firstHalfBps: mean(net.slice(0, half)),
    secondHalfBps: mean(net.slice(half)),
    winRate: rows.length ? won.length / rows.length : 0,
    profitFactor: lost.length ? won.reduce((a, b) => a + b, 0) / -lost.reduce((a, b) => a + b, 0) : 0,
    totalBps: total,
    withoutBestDaysBps: total - best,
    dayT: sd > 0 ? dm / (sd / Math.sqrt(sums.length)) : 0,
  };
}

/** Why a rule does not pass on these figures; an empty list is a pass. Every reason is kept. */
export function failures(s, minTrades = MIN_TRADES) {
  const why = [];
  if (s.trades < minTrades) why.push(`only ${s.trades} trades (needs ${minTrades})`);
  if (!(s.netBps > 0)) why.push(`loses after fees (${s.netBps.toFixed(1)} bps a trade)`);
  if (!(s.doubleFeeBps > 0)) why.push(`loses at double fees (${s.doubleFeeBps.toFixed(1)} bps)`);
  if (!(s.firstHalfBps > 0 && s.secondHalfBps > 0))
    why.push(
      `not positive in both halves (${s.firstHalfBps.toFixed(1)} / ${s.secondHalfBps.toFixed(1)} bps)`,
    );
  if (!(s.withoutBestDaysBps > 0)) why.push('negative without its five best days');
  return why;
}

/**
 * Judge one rule. `registry` maps a rule id to its one holdout judgement: { hash, at, pass, stats }.
 * The holdout is computed only when the training span passes and the rule has no judgement yet; the
 * caller stores `burn` when it is returned. A rule whose code changed after its judgement is not
 * judged again: its trades since the judgement are reported as forward results instead.
 */
export function judge(rule, hash, trades, registry, now) {
  const train = trades.filter((t) => t.entryT < HOLDOUT_START);
  const stats = measure(train),
    why = failures(stats);
  const prior = registry[rule.id];
  const out = {
    id: rule.id,
    title: rule.title,
    train: stats,
    why,
    status: why.length ? 'dead' : 'passed training',
  };
  if (why.length) return out;
  if (prior) {
    const forward = measure(trades.filter((t) => t.entryT >= prior.at));
    out.holdout = prior.stats;
    out.forward = forward;
    out.status =
      prior.hash !== hash
        ? 'changed after its holdout judgement'
        : prior.pass
          ? 'winner'
          : 'failed the holdout';
    return out;
  }
  const held = measure(trades.filter((t) => t.entryT >= HOLDOUT_START));
  // The holdout is under a third of the data: it needs fewer trades, and is too short to halve.
  const heldWhy = failures(held, HOLDOUT_MIN_TRADES).filter(
    (r) => !r.startsWith('not positive in both halves'),
  );
  out.holdout = held;
  out.holdoutWhy = heldWhy;
  out.status = heldWhy.length ? 'failed the holdout' : 'winner';
  out.burn = { hash, at: now, pass: !heldWhy.length, stats: held };
  return out;
}
