// ETH Paper research. Decisions see only the original funded inventory at their own clock.
// No order routing, scanner suppression, replacement positions or hindsight-based sizing.
import assert from 'node:assert/strict';
import { ETH_STRAT } from '../server/src/scanners/ethStrat.ts';
import { ethSetupOrigin } from '../server/src/paper/ethEntryIdentity.ts';
import { splitLegs } from '../server/src/paper/logic.ts';
import { near } from './eth-exit-controls.mjs';

export const fiveRules = Object.freeze([
  'direction',
  'protect25',
  'protect50',
  'clips',
  'capital',
  'strat1',
  'five25',
  'five50',
]);
const isStrat = (c) => c.scanner === ETH_STRAT && c.tf === '1m';
const margin = (p) => (p.left * p.price * p.contract_value) / p.lev;

// Process partials as they settle, never at the trigger or bar clock. The same
// accepted control stream is used for each comparison, including carried positions.
export function inventoryAt(orders, at, cell) {
  const lots = new Map();
  let clock = 0;
  for (const o of orders) {
    if (o.at >= at) break;
    assert(Number.isSafeInteger(o.at) && o.at >= clock && Number.isSafeInteger(o.qty) && o.qty > 0);
    clock = o.at;
    if (o.reason === 'entry') {
      assert(
        !lots.has(o.id) &&
          o.lev > 0 &&
          o.price > 0 &&
          o.contract_value > 0 &&
          ['long', 'short'].includes(o.side),
      );
      lots.set(o.id, { ...o, left: o.qty });
    } else {
      const p = lots.get(o.id);
      assert(p && p.left >= o.qty && o.side === p.side && o.scanner_id === p.scanner_id && o.tf === p.tf);
      p.left -= o.qty;
      if (!p.left) p.settled = o.at;
    }
  }
  const prior = [...lots.values()].filter(
    (p) => p.scanner_id === cell.scanner && p.tf === cell.tf && p.policy_id === cell.policy,
  );
  const previous = prior.findLast((p) => p.side === cell.side);
  const opposite = prior.findLast((p) => p.side !== cell.side);
  const held = [...lots.values()].filter((p) => p.left);
  const same = held.filter((p) => p.side === cell.side);
  const sum = (xs) => xs.reduce((v, p) => v + margin(p), 0);
  return {
    same: sum(same),
    opposite: sum(held) - sum(same),
    frame: same.filter((p) => p.tf === cell.tf).length,
    scanner: same.filter((p) => p.scanner_id === cell.scanner).length,
    lastClose: previous?.settled ?? null,
    lastOpposite: opposite?.at ?? null,
  };
}

function author(signal, message) {
  if (!message) return null;
  const m = JSON.parse(message),
    long = signal.side === 'long';
  if (m.ind !== 'STRAT' || m.sym !== 'ETHUSD' || m.v !== '1.9.0' || String(m.tf) !== '1') return null;
  const origin = ethSetupOrigin(ETH_STRAT, { message, side: signal.side, barTime: signal.bar_time });
  if (origin !== undefined) return { kind: 'trigger', origin, confirmed: m.fallback === false };
  if (m.action === (long ? 'trap_long' : 'trap_short'))
    return { kind: 'trap', origin: null, confirmed: false };
  return null;
}
export function attachPlans(data, queue) {
  assert(Array.isArray(data.inventory) && Array.isArray(data.strat));
  const entries = new Map(),
    ids = new Set();
  let last = 0;
  for (const x of data.inventory) {
    assert(!ids.has(x.order_id) && Number.isSafeInteger(x.at) && x.at >= last && x.at < data.cutoff);
    last = x.at;
    ids.add(x.order_id);
    if (x.reason === 'entry') {
      assert(!entries.has(x.id));
      entries.set(x.id, x);
    }
  }
  const expected = new Set([...data.positions, ...data.unfinished].map((x) => x.id));
  assert.deepEqual(
    new Set([...entries.values()].filter((x) => x.at >= data.start).map((x) => x.id)),
    expected,
  );
  const strat = new Map(data.strat.map((x) => [x.id, x.message]));
  assert(strat.size === data.strat.length);
  const signals = new Map(data.signals.map((x) => [x.id, x]));
  for (const s of queue) {
    const { cell: c, p, cfg } = s.item,
      sig = signals.get(s.pending.signal_id),
      e = entries.get(c.id);
    assert(
      e &&
        sig &&
        sig.position_id === c.id &&
        e.at === p.entryAt &&
        e.order_id === p.fills[0].orderId &&
        e.side === c.side &&
        e.tf === c.tf &&
        e.scanner_id === c.scanner &&
        e.policy_id === c.policy &&
        near(p.contractValue, e.contract_value) &&
        near(p.entryPrice, e.price) &&
        p.qty === e.qty &&
        p.marginLeverage === e.lev &&
        !c.scanner.includes('machine-learning-rsi'),
    );
    const bounds = cfg.ethScannerPaper;
    const used = margin({ ...e, left: e.qty });
    assert(
      bounds.independentSides &&
        used >= bounds.minMarginUsd - 1e-8 &&
        used <= bounds.maxMarginUsd + 1e-8 &&
        e.lev >= bounds.minLeverage &&
        e.lev <= bounds.maxLeverage,
    );
    const inv = inventoryAt(data.inventory, sig.at, c);
    const setup = isStrat(c) ? author(sig, strat.get(sig.id)) : null;
    const retry = !!setup && inv.lastClose != null;
    const reverse = !!setup && inv.lastOpposite != null && inv.lastOpposite > (inv.lastClose ?? 0);
    const fresh = !!setup?.confirmed && setup.origin >= Math.max(inv.lastClose ?? 0, inv.lastOpposite ?? 0);
    c.decision = { ...inv, setup: setup?.kind ?? null, retry, reverse, fresh };
    c.margin = used;
    c.qty = p.qty;
    c.signalId = sig.id;
  }
}

// Allocate a larger early exit to concentrated exposure. Both sides continue
// to compete for the shared wallet. No fixed long/short partitions.
export function planFor(c, key) {
  assert(fiveRules.includes(key));
  const d = c.decision,
    combined = key.startsWith('five'),
    direction = c.context.direction;
  const directional = combined || key === 'direction';
  const concentrated =
    (combined || key === 'capital') &&
    (d.frame >= 2 || d.scanner > 0 || (d.same >= 150 && d.same > 2 * d.opposite));
  const reentry = (combined || key === 'strat1') && isStrat(c) && (d.retry || d.reverse);
  const guarded = reentry && !d.fresh;
  const probe = guarded
    ? 'reclaim'
    : reentry
      ? 'support'
      : directional
        ? { aligned: 'arrival', opposed: 'pullback', neutral: 'improve', unknown: undefined }[direction]
        : undefined;
  const partial = c.partialEligible && (combined || key === 'clips' || concentrated || guarded);
  const first = concentrated ? 0.5 : guarded ? 0.375 : 0.25;
  const legs = partial ? splitLegs(c.qty, [first, 0.25, 0.75 - first], 3) : null;
  const arm = combined || key.startsWith('protect') ? (key.endsWith('50') ? 0.5 : 0.25) : null;
  return {
    probe,
    legs,
    arm,
    concentrated,
    reentry,
    guarded,
    retain: guarded || concentrated ? 0.7 : direction === 'aligned' ? 0.45 : 0.55,
  };
}

// Use two adverse, distinct executable observations after the peak. A gap,
// a bounce or a changed position cannot confirm an earlier observation.
// Protect only a fraction of remaining units and leave the rest to the scanner.
export function protect(state, plan, { exchange, netR, qty, stop }) {
  if (
    !plan.arm ||
    !Number.isSafeInteger(exchange) ||
    !Number.isFinite(netR) ||
    qty < 2 ||
    exchange <= (state.exchange ?? 0)
  )
    return false;
  if (state.qty !== qty || state.stop !== stop || exchange - state.exchange > 3000) {
    state.peak = 0;
    state.down = 0;
    state.prior = undefined;
  }
  state.down = netR < state.prior ? state.down + 1 : 0;
  state.peak = Math.max(state.peak, netR);
  Object.assign(state, { qty, stop, prior: netR, exchange });
  return state.peak >= plan.arm && netR > 0 && netR <= state.peak * plan.retain && state.down >= 2;
}
