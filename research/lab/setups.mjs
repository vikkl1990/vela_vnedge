// The live setup ledger (decision 387). Record-only: it writes a file of setups the rules produced
// after go-live and what became of each. It has no broker, settings, store or routing dependency.
import { result, track } from './engine.mjs';

const round = (x, d = 2) => Number(x.toFixed(d));
const idOf = (rule, o) => `${rule.id}:${o.side}:${o.at}:${round(o.entry, 2)}`;

/**
 * Bring the ledger up to `now`.
 *  - A setup is added once, the first time its rule produces it at or after go-live, and is never
 *    edited afterwards: its levels are the ones seen then, whatever a later run would compute.
 *  - Each unfinished setup is tracked on the bars held: waiting, open, missed, or done.
 * Returns a new ledger; the input is not changed.
 */
export function updateLedger(ledger, liveRules, ctx, m, now) {
  const goLive = ledger?.goLive ?? now;
  const setups = (ledger?.setups ?? []).map((s) => ({ ...s }));
  const known = new Set(setups.map((s) => s.id));
  for (const rule of liveRules) {
    for (const o of rule.run(ctx)) {
      if (o.entry === 'market' || o.at < goLive || o.at > now) continue;
      const id = idOf(rule, o);
      if (known.has(id)) continue;
      known.add(id);
      setups.push({
        id,
        rule: rule.id,
        title: rule.title,
        side: o.side,
        at: o.at,
        seenAt: now,
        entry: round(o.entry, 2),
        stop: round(o.stop, 2),
        target: round(o.target, 2),
        expireMin: o.expireMin,
        holdMin: o.holdMin,
        riskBps: round((Math.abs(o.entry - o.stop) / o.entry) * 1e4, 1),
        status: 'waiting',
      });
    }
  }
  for (const s of setups) {
    if (s.status === 'missed' || s.status === 'won' || s.status === 'lost' || s.status === 'timed') continue;
    const order = {
      side: s.side,
      at: s.at,
      entry: s.entry,
      stop: s.stop,
      target: s.target,
      expireMin: s.expireMin,
      holdMin: s.holdMin,
    };
    const t = track(m, order);
    if (t.status === 'waiting') s.status = 'waiting';
    else if (t.status === 'missed') Object.assign(s, { status: 'missed', reason: t.reason });
    else if (t.status === 'open') Object.assign(s, { status: 'open', entryT: t.entryT });
    else {
      const tr = t.trade,
        d = s.side === 'long' ? 1 : -1;
      Object.assign(s, {
        status: tr.reason === 'target' ? 'won' : tr.reason === 'stop' ? 'lost' : 'timed',
        entryT: tr.entryT,
        exitT: tr.exitT,
        exitPx: tr.exitPx,
        r: round(((tr.exitPx - s.entry) * d) / Math.abs(s.entry - s.stop), 2),
        netBps: round(result(tr).net, 1),
      });
    }
  }
  setups.sort((a, b) => a.at - b.at);
  return { goLive, updatedAt: now, lastBar: m.last, setups };
}

/** Totals since go-live: what was seen, what filled, and what the finished trades made. */
export function ledgerSummary(ledger) {
  const all = ledger?.setups ?? [];
  const finished = all.filter((s) => s.status === 'won' || s.status === 'lost' || s.status === 'timed');
  const sum = (k) => finished.reduce((a, s) => a + (s[k] ?? 0), 0);
  return {
    seen: all.length,
    waiting: all.filter((s) => s.status === 'waiting').length,
    open: all.filter((s) => s.status === 'open').length,
    missed: all.filter((s) => s.status === 'missed').length,
    finished: finished.length,
    won: finished.filter((s) => s.status === 'won').length,
    lost: finished.filter((s) => s.status === 'lost').length,
    totalR: round(sum('r'), 2),
    netBps: finished.length ? round(sum('netBps') / finished.length, 1) : 0,
  };
}
