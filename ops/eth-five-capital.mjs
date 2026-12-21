// Incremental collateral only. Never turn an unfunded request into a trade or P&L.
// A release expires on the first native reduction, even if some surplus would remain.
import assert from 'node:assert/strict';
import { near } from './eth-exit-controls.mjs';
import { matched } from './eth-combined-report.mjs';

export function allocate(pool, requests) {
  // Across simultaneous requests, favour the less exposed direction and then
  // the less crowded frame. Use one pool, never net opposing positions.
  const picks = [],
    allocated = { long: 0, short: 0 },
    seen = new Set();
  const debt = (r) => r.exposure + allocated[r.side];
  const ordered = [...requests];
  while (ordered.length) {
    ordered.sort((a, b) => debt(a) - debt(b) || a.frame - b.frame || a.id - b.id);
    const r = ordered.shift();
    const slot = [r.scanner, r.tf, r.side].join('/');
    assert(
      ['long', 'short'].includes(r.side) && r.margin >= 50 && r.margin <= 100 && r.lev >= 5 && r.lev <= 50,
    );
    if (seen.has(slot) || r.margin > pool + 1e-8) continue;
    seen.add(slot);
    picks.push(r);
    allocated[r.side] += r.margin;
    pool -= r.margin;
  }
  return picks;
}

export function capitalRejection(action) {
  return (
    typeof action === 'string' &&
    /^rejected:(?:margin\b|risk or available margin cannot fund the \$[\d.]+ scanner minimum$)/.test(action)
  );
}

export function request(s, d, held) {
  if (
    !d ||
    d.signal_id !== s.id ||
    !(d.at >= s.at && d.at - s.at <= 1000) ||
    !['long', 'short'].includes(s.side) ||
    s.symbol !== 'ETHUSD' ||
    s.scanner_id.includes('machine-learning-rsi') ||
    !capitalRejection(s.action) ||
    !(d.ask > d.bid && d.bid > 0 && d.stop > 0) ||
    ![d.exchange_at, d.quote_at].every((t) => Number.isSafeInteger(t) && t <= d.at && d.at - t <= 1000)
  )
    return;
  const side = s.side,
    dir = side === 'long' ? 1 : -1;
  const price = dir > 0 ? d.ask : d.bid;
  if (dir * (price - d.stop) <= 0 || !(d.tick > 0)) return;
  const same = held.filter((p) => p.side === side);
  if (same.some((p) => p.tf === s.tf && p.scanner_id === s.scanner_id)) return;
  // ETH replay cohort uses 0.01 ETH contracts and 5x. Size a reservation
  // at its own quote, never a future fill. No calls into the order path.
  const lev = 5,
    unit = (price * 0.01) / lev,
    qty = Math.ceil(50 / unit - 1e-9),
    margin = unit * qty;
  if (!Number.isSafeInteger(qty) || qty < 1 || margin < 50 || margin > 100) return;
  return {
    at: d.at,
    id: s.id,
    scanner: s.scanner_id,
    tf: s.tf,
    side,
    lev,
    qty,
    margin,
    exposure: same.reduce((n, p) => n + (p.left * p.price * p.contract_value) / p.lev, 0),
    frame: same.filter((p) => p.tf === s.tf).length,
  };
}

export function released(c, r) {
  assert(r.terminal <= c.exitAt && r.terminal === r.exits.at(-1)?.at && !r.retreat);
  const first = r.exits[0]?.at;
  const legs = [...r.takes, ...(r.runnerTake ? [r.runnerTake] : [])];
  assert(first && legs.every((x) => x.at < first && x.at > c.entryAt && x.qty > 0));
  const size = legs.reduce((a, x) => a + x.qty, 0);
  assert(size < c.qty);
  const dollars = (r.early?.margin ?? c.margin) / c.qty;
  return legs.map((x) => ({ at: x.at, expires: first, id: c.id, side: c.side, amount: x.qty * dollars }));
}

export function capacity(data, cells, key, clock) {
  const releases = matched(cells, key)
    .flatMap((c) => released(c, c[clock]))
    .sort((a, b) => a.at - b.at);
  const quotes = new Map(data.decisions.map((d) => [d.signal_id, d]));
  const orders = data.inventory;
  assert(orders.every((o) => near(o.contract_value, 0.01) && o.lev === 5));
  const held = new Map(),
    picks = [];
  let index = 0,
    ri = 0,
    credits = [];
  const requests = data.signals
    .filter((s) => quotes.has(s.id))
    .sort((a, b) => quotes.get(a.id).at - quotes.get(b.id).at || a.id - b.id);
  for (const [at, signals] of Map.groupBy(requests, (s) => quotes.get(s.id).at)) {
    while (orders[index]?.at < at) {
      const o = orders[index++];
      if (o.reason === 'entry') held.set(o.id, { ...o, left: o.qty });
      else {
        const lot = held.get(o.id);
        assert(lot && lot.left >= o.qty);
        lot.left -= o.qty;
        if (!lot.left) held.delete(o.id);
      }
    }
    while (releases[ri]?.at < at) {
      const x = releases[ri++];
      credits.push({ ...x, left: x.amount });
    }
    credits = credits.filter((x) => x.expires > at && x.left > 1e-8);
    if (!credits.length) continue;
    const needs = signals.map((s) => request(s, quotes.get(s.id), [...held.values()])).filter(Boolean);
    const batch = allocate(
      credits.reduce((v, x) => v + x.left, 0),
      needs,
    );
    for (const r of batch) {
      let todo = r.margin;
      const sources = [];
      for (const x of credits) {
        if (x.left <= 0) continue;
        const n = Math.min(x.left, todo);
        x.left -= n;
        todo -= n;
        sources.push(x.id);
        if (todo <= 1e-8) break;
      }
      assert(todo <= 1e-8);
      picks.push({ key, clock, ...r, sources: [...new Set(sources)].join(' '), type: 'Gross capacity only' });
    }
  }
  return {
    picks,
    releases,
    marginMinutes: releases.reduce((n, x) => n + (x.amount * (x.expires - x.at)) / 60000, 0),
  };
}
