// Offline only. Feed a read-only, single-transaction export of ETH Paper
// positions and their linked signals. No new or replacement fills are inferred.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { ethSetupOrigin } from '../server/src/paper/ethEntryIdentity.ts';
import { ETH_STRAT } from '../server/src/scanners/ethStrat.ts';

export const rules = [
  'baseline',
  'fresh',
  'reclaim',
  'flip',
  'strat-confirm',
  'strat-aligned',
  'strat-reclaim-or-aligned',
];

function context(s) {
  const plain = { origin: s.bar_time, family: 'other', confirmed: false, aligned: false };
  if (s.scanner_id !== ETH_STRAT) return plain;
  const unknown = { ...plain, family: 'unknown', origin: null };
  try {
    const m = JSON.parse(s.message);
    const long = s.side === 'long';
    if (m.ind !== 'STRAT' || m.v !== '1.9.0' || m.sym !== 'ETHUSD' || String(m.tf) !== '1') return unknown;
    const setup = ethSetupOrigin(s.scanner_id, { side: s.side, message: s.message, barTime: s.bar_time });
    if (setup === undefined)
      return m.action === (long ? 'trap_long' : 'trap_short') ? { ...plain, family: 'trap' } : unknown;
    const aligned = typeof m.ftc === 'string' && (long ? /^15\+30\+1H[+-]/ : /^15-30-1H[+-]/).test(m.ftc);
    return { origin: setup, family: 'trigger', confirmed: m.fallback === false, aligned };
  } catch {
    return unknown;
  }
}

export function receipts({ positions, signals, cutoff }) {
  assert(Number.isSafeInteger(cutoff));
  const byId = new Map(signals.map((s) => [s.id, s]));
  assert.equal(byId.size, signals.length);
  const seen = new Set();
  const rows = positions.map((p) => {
    assert(!seen.has(p.id));
    seen.add(p.id);
    const s = byId.get(p.signal_id);
    assert(
      p.bt === 0 &&
        p.symbol === 'ETHUSD' &&
        p.tf === '1m' &&
        p.scanner_id &&
        p.policy_id &&
        ['long', 'short'].includes(p.side) &&
        ['open', 'closed'].includes(p.status),
    );
    assert(
      s?.position_id === p.id &&
        s.kind === 'entry' &&
        s.action === 'opened' &&
        s.symbol === p.symbol &&
        s.scanner_id === p.scanner_id &&
        s.side === p.side &&
        s.tf === p.tf,
    );
    assert(
      Number.isSafeInteger(s.at) &&
        Number.isSafeInteger(s.bar_time) &&
        s.bar_time % 60000 === 0 &&
        s.bar_time + 60000 <= s.at &&
        s.at <= p.entry_at &&
        p.entry_at <= cutoff &&
        Number.isFinite(s.price) &&
        s.price > 0,
    );
    const fills = JSON.parse(p.fills).fills;
    const [first, ...rest] = fills;
    assert(
      first?.reason === 'entry' &&
        first.price === p.entry_price &&
        first.price > 0 &&
        first.qty === p.qty &&
        p.qty > 0 &&
        first.at === p.entry_at,
    );
    const closed = p.status === 'closed';
    assert(
      closed
        ? p.qty_open === 0 && p.exit_at >= p.entry_at && p.exit_at <= cutoff
        : p.qty_open > 0 && p.exit_at == null,
    );
    const exits = rest.filter((f) => f.reason !== 'funding');
    assert(exits.every((f) => f.reason !== 'entry' && f.qty > 0 && f.price > 0));
    assert.equal(exits.reduce((n, f) => n + f.qty, 0) + p.qty_open, p.qty);
    if (closed) assert(exits.at(-1)?.at === p.exit_at && exits.at(-1)?.reason === p.exit_reason);
    assert(
      fills.every(
        (f) =>
          Number.isFinite(f.pnl) &&
          Number.isFinite(f.fee) &&
          f.fee >= 0 &&
          Number.isSafeInteger(f.at) &&
          f.at >= p.entry_at &&
          f.at <= (p.exit_at ?? cutoff),
      ),
    );
    const fees = fills.reduce((n, f) => n + f.fee, 0);
    const gross = fills.reduce((n, f) => n + f.pnl, 0);
    assert(Math.abs(fees - p.fees) < 1e-7 && Math.abs(gross - p.realized_pnl) < 1e-7);
    return {
      id: p.id,
      scanner: p.scanner_id,
      tf: p.tf,
      policy: p.policy_id,
      side: p.side,
      signal: s.id,
      at: s.at,
      price: s.price,
      entry: p.entry_price,
      exit: p.exit_at,
      reason: p.exit_reason,
      fees,
      net: closed ? gross - fees : null,
      ...context(s),
    };
  });
  return rows.sort((a, b) => a.at - b.at || a.signal - b.signal);
}

// The only prior outcome used is the last accepted position if it had
// already closed before this signal. A flip can enter immediately.
export function decisions(rows, rule) {
  assert(rules.includes(rule));
  const last = new Map();
  return rows.flatMap((r) => {
    if (rule.startsWith('strat-') && r.scanner !== ETH_STRAT) return [];
    const key = JSON.stringify([r.scanner, r.tf, r.policy]);
    const prior = last.get(key);
    const retry =
      !!prior && prior.side === r.side && prior.exit !== null && prior.exit < r.at && prior.net < 0;
    let accept = true;
    if (retry && rule !== 'baseline') {
      const fresh = r.origin !== null && r.origin >= prior.exit;
      const reclaim = r.side === 'long' ? r.price > prior.entry : r.price < prior.entry;
      const confirm = r.family === 'trigger' && r.confirmed;
      switch (rule) {
        case 'fresh':
          accept = fresh;
          break;
        case 'reclaim':
          accept = fresh && reclaim;
          break;
        case 'flip':
          accept = false;
          break;
        case 'strat-confirm':
          accept = fresh && confirm;
          break;
        case 'strat-aligned':
          accept = fresh && confirm && r.aligned;
          break;
        case 'strat-reclaim-or-aligned':
          accept = fresh && (reclaim || (confirm && r.aligned));
          break;
      }
    }
    if (accept) last.set(key, r);
    return [{ ...r, rule, prior: prior?.id ?? null, retry, accept }];
  });
}

export function summarize(rows) {
  const closed = rows.filter((r) => r.exit !== null).sort((a, b) => a.exit - b.exit || a.id - b.id);
  const kept = closed.filter((r) => r.accept),
    skipped = closed.filter((r) => !r.accept);
  const sum = (rs, k = 'net') => rs.reduce((n, r) => n + r[k], 0);
  const sl = (rs) => rs.filter((r) => r.reason === 'sl').length;
  function dd(rs) {
    let high = 0,
      bal = 0,
      drawdown = 0;
    for (const r of rs) {
      bal += r.net;
      high = Math.max(high, bal);
      drawdown = Math.max(drawdown, high - bal);
    }
    return drawdown;
  }
  return {
    closed: closed.length,
    open: rows.length - closed.length,
    openSkipped: rows.filter((r) => !r.accept && r.exit === null).length,
    retries: closed.filter((r) => r.retry).length,
    kept: kept.length,
    skipped: skipped.length,
    baselineNet: sum(closed),
    keptNet: sum(kept),
    netDifference: sum(kept) - sum(closed),
    baselineFees: sum(closed, 'fees'),
    keptFees: sum(kept, 'fees'),
    baselineSL: sl(closed),
    keptSL: sl(kept),
    slSkipped: sl(skipped),
    losingSL: sl(skipped.filter((r) => r.net < 0)),
    winnersMissed: skipped.filter((r) => r.net > 0).length,
    missedNet: sum(skipped.filter((r) => r.net > 0)),
    lossRemoved: -sum(skipped.filter((r) => r.net < 0)),
    baselineDrawdown: dd(closed),
    keptDrawdown: dd(kept),
  };
}

if (import.meta.main) {
  const snapshot = JSON.parse(gunzipSync(readFileSync(process.argv[2])).toString());
  const data = receipts(snapshot);
  const runs = rules.map((rule) => ({ rule, rows: decisions(data, rule) }));
  const groups = [];
  const start = Date.parse('2026-12-17T00:00:00+05:30'),
    noon = start + 43200000,
    split = 1797530420453;
  for (const { rule, rows } of runs) {
    for (const [period, from, to] of [
      ['all', 0, Infinity],
      ['pre17', 0, start],
      ['17am', start, noon],
      ['17pm', noon, split],
      ['late', split, Infinity],
      ['17', start, start + 86400000],
    ]) {
      const rs = rows.filter((r) => r.at >= from && r.at < to);
      const group = (scanner, policy, list, family = 'all') => {
        if (list.length) groups.push({ period, rule, scanner, tf: '1m', policy, family, ...summarize(list) });
      };
      group('all', 'all', rs);
      for (const scanner of new Set(rs.map((r) => r.scanner))) {
        const matching = rs.filter((r) => r.scanner === scanner);
        group(scanner, 'all', matching);
        for (const policy of new Set(matching.map((r) => r.policy))) {
          const list = matching.filter((r) => r.policy === policy);
          group(scanner, policy, list);
          if (scanner === ETH_STRAT)
            for (const family of ['trap', 'trigger', 'unknown'])
              group(
                scanner,
                policy,
                list.filter((r) => r.family === family),
                family,
              );
        }
      }
    }
  }
  console.log(JSON.stringify({ cutoff: snapshot.cutoff, split, promotionEligible: false, groups, runs }));
}
