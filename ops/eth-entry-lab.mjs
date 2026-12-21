// Bounded offline research. No worker, configuration, order or database writes.
import assert from 'node:assert/strict';
import { entryTrials, isEntryTrial } from '../server/src/research/ethEntryTrials.ts';
import { assessRetreat } from '../server/src/research/retreatEvidence.ts';
import { released } from '../server/src/research/ethAgentPolicy.ts';
import { scope, higher } from './eth-combined.mjs';
import { csv, matched, writeReview } from './eth-combined-report.mjs';
import { metrics } from './eth-exit-confirmation-report.mjs';

export const variants = Object.freeze({
  ...entryTrials,
  'earned-turn': 'Exit after +1R and failed TP1',
  'earned-flow': 'Exit after +1R and failed TP1 with adverse flow',
});
const names = Object.keys(variants);
const primary = 'arrival';
const focus = (c) => c.scanner === 'strat-trap-vwap-engine-author-native' && c.tf === '1m';
const subject = (c) => ({
  scanner: c.scanner,
  tf: c.tf,
  side: c.side,
  policy: c.policy,
  source: c.source,
  model: c.model,
});
const leg = (k) => (isEntryTrial(k) ? 'entry' : 'exit');
const available = (c, k) => !c.results[k].base.error && !c.results[k].stress.error;
const joint = (c) => names.every((k) => available(c, k));

// Use only observations already closed before the selection boundary. The
// menu is fixed, including diagnostic controls that cannot be nominated.
export function propose(training) {
  assert(new Set(training.map(scope)).size <= 1);
  const reasons = {};
  if (!training.length) return reasons;
  reasons.arrival = 'Measure the wait between order readiness and fill';
  if (training.some((x) => x.drift > 0)) reasons.improve = 'Adverse fill against the published signal';
  if (training.some((x) => x.reason === 'sl')) {
    reasons.pullback = 'Reduce distance to the existing protective stop';
    reasons.support = 'Check whether signed depth supports the entry';
  }
  if (training.some((x) => x.reason === 'sl' && x.exitAt - x.entryAt <= 60000))
    reasons.reclaim = 'An entry stopped out within a minute';
  if (training.some((x) => x.actual <= 0 && ['sl', 'trail', 'be'].includes(x.reason))) {
    reasons['earned-turn'] = 'Test giving back a profitable move at a protected stop';
    reasons['earned-flow'] = 'Require adverse order flow before taking profit';
  }
  return reasons;
}
export function plan(data, cut) {
  assert(Number.isSafeInteger(cut) && cut >= data.start && cut < data.cutoff);
  const sources = new Map(data.trade_policies.map((t) => [t.id, t.source_hash]));
  const signals = new Map(data.signals.map((s) => [s.id, s]));
  const training = data.positions
    .filter((p) => p.exit_at > 0 && p.exit_at < cut)
    .map((p) => {
      const s = signals.get(p.signal_id);
      assert(s.at <= p.entry_at && s.position_id === p.id && p.entry_at < p.exit_at);
      return {
        id: p.id,
        scanner: p.scanner_id,
        side: p.side,
        tf: p.tf,
        policy: p.policy_id,
        source: sources.get(p.policy_id),
        model: 'coordinated-depth-v1',
        entryAt: p.entry_at,
        exitAt: p.exit_at,
        reason: p.exit_reason,
        actual: p.realized_pnl - p.fees,
        drift: (p.side === 'long' ? 1 : -1) * (p.entry_price - s.price),
      };
    });
  return {
    cut,
    variants,
    groups: Object.fromEntries(
      [...Map.groupBy(training, scope)].map(([id, group]) => [
        id,
        { train: group.map((c) => c.id), proposals: propose(group) },
      ]),
    ),
  };
}

function performance(cells, k) {
  const m = metrics(cells, k);
  const pairs = matched(cells, k).map((x) => ({
    id: x.id,
    entryAt: x.entryAt,
    exitAt: x.exitAt,
    risk: x.risk,
    actual: x.actual,
    candidate: x.base.value,
    stress: x.stress.value,
    sl: x.reason === 'sl',
    triggered: !!(x.base.changed && x.stress.changed),
  }));
  // Tape reconstruction cannot certify prospective continuity. The generic
  // trigger count is never interpreted as a stop avoided.
  const evidence = assessRetreat(pairs, cells.length, false);
  const blocks = Map.groupBy(pairs, (p) => Math.floor(p.entryAt / 300000));
  const robust = (field) => {
    const deltas = [...blocks.values()].map((g) => g.reduce((a, p) => a + p[field] - p.actual, 0));
    return deltas.reduce((a, v) => a + v, 0) - Math.max(0, ...deltas);
  };
  const score = Math.min(robust('candidate'), robust('stress'));
  const fit =
    blocks.size >= 5 &&
    evidence.entryDays >= 2 &&
    evidence.coverage >= 0.9 &&
    score > 1e-8 &&
    m.testWins > m.originalWins &&
    m.stressWins > m.originalWins &&
    m.testNet > 0 &&
    m.stressNet > 0 &&
    !m.winnersCut &&
    !m.stressCut;
  return {
    m,
    score,
    fit,
    days: evidence.entryDays,
    triggers: evidence.triggers,
    blockers: evidence.blockers,
  };
}

// Each leg competes only within a pinned policy. A tied score follows
// the predefined rule order. A late winner cannot select itself.
export function select(group, frozen) {
  assert(group.length && new Set(group.map(scope)).size === 1);
  const { cut } = frozen;
  const entry = frozen.groups[scope(group[0])] ?? { train: [], proposals: {} };
  const train = group.filter((c) => c.exitAt < cut);
  assert.deepEqual(
    train.map((x) => x.id).sort((a, b) => a - b),
    [...entry.train].sort((a, b) => a - b),
  );
  const choices = ['entry', 'exit'].map((which) => {
    let pick = 'scanner',
      best = 0;
    const rules = names
      .filter((k) => leg(k) === which)
      .map((k) => {
        const why = entry.proposals[k],
          training = performance(train, k);
        if (why && training.fit && training.score > best) {
          best = training.score;
          pick = k;
        }
        return { k, why: why ?? null, training };
      });
    return { which, rules, pick };
  });
  return choices;
}

export function assess(group, frozen) {
  const choices = select(group, frozen),
    first = subject(group[0]);
  // A pre-cut scanner decision that filled across the cut is embargoed too.
  const later = group.filter((c) => c.decision >= frozen.cut && c.entryAt >= frozen.cut);
  const embargo = group.length - later.length - group.filter((c) => c.exitAt < frozen.cut).length;
  return choices.flatMap(({ which, rules, pick }) =>
    rules.map(({ k, why, training }) => {
      const holdout = performance(later, k),
        m = holdout.m;
      const blockers = [...holdout.blockers];
      if (!why) blockers.push('Diagnostic only');
      if (k !== pick) blockers.push('Not selected before evaluation');
      if (m.testWins <= m.originalWins || m.stressWins <= m.originalWins)
        blockers.push('No robust win rate gain');
      if (m.testStops >= m.originalStops || m.stressStops >= m.originalStops)
        blockers.push('No observed stop reduction in both scenarios');
      if (m.bigCut || m.stressBigCut) blockers.push('Cuts a winner of at least 1R');
      if (!holdout.fit) blockers.push('Insufficient independent profitable clusters');
      if (first.scanner.includes('machine-learning-rsi')) blockers.push('Quarantined');
      if (!released(first, which)) blockers.push('No reviewed agent release');
      return {
        ...first,
        variant: k,
        leg: which,
        why,
        training,
        embargo,
        pick,
        holdout,
        blockers,
        decision: blockers.length ? 'hold' : 'submit-for-review',
      };
    }),
  );
}

function explain(c, p, signal, v, data) {
  const dir = c.side === 'long' ? 1 : -1;
  const run = data.runs.find(
    (x) => x.scanner_id === c.scanner && x.tf === c.tf && x.bar_closed_at === c.closeAt,
  );
  const intent = data.paper_exit_intents.find(
    (x) => x.position_id === p.id && x.reason === p.exit_reason && x.status === 'filled',
  );
  const amendments = data.paper_stop_amendments
    .filter((x) => x.position_id === p.id && x.active_at <= (intent?.trigger_at ?? c.exitAt))
    .sort((a, b) => a.active_at - b.active_at);
  const stop = amendments.at(-1)?.stop ?? p.sl_original;
  const info = JSON.parse(p.fills);
  const setup = JSON.parse(signal.setup ?? 'null');
  const fills = info.fills.filter((x) => x.reason !== 'funding' && x.reason !== 'entry');
  const first = JSON.parse(p.tp)[0],
    entryFee = info.fills[0].fee;
  const firstGross = first == null ? null : dir * (first - p.entry_price) * p.qty * p.contract_value;
  const best = c.path.bestNet;
  const inScope = joint(c);
  const errors = [
    ...new Set(
      names.flatMap((k) =>
        Object.values(c.results[k])
          .map((r) => r.error)
          .filter(Boolean),
      ),
    ),
  ];
  return {
    id: c.id,
    scanner: p.scanner_name,
    tf: c.tf,
    side: c.side,
    matched: inScope,
    excluded: errors.join(' / '),
    outcome: c.reason,
    gross: p.realized_pnl,
    fees: c.fees,
    net: c.actual,
    flippedByFees: p.realized_pnl > 0 && c.actual <= 0,
    waived: fills.reduce((a, f) => a + (f.feeDiscount ?? 0), 0),
    risk: c.risk,
    priorFrame: c.context?.frame,
    priorTrend: c.context?.direction,
    trigger: setup?.event,
    pattern: setup?.pattern,
    origin: setup?.origin,
    fallback: setup?.fallback,
    signal: signal.price,
    reference: v.reference,
    fill: p.entry_price,
    exit: p.exit_price,
    adverseVsSignal: dir * (p.entry_price - signal.price),
    adverseVsDecision: dir * (p.entry_price - v.reference),
    firstTarget: first,
    firstTargetGross: firstGross,
    entryFee,
    firstBelowEntryFee: firstGross == null ? null : firstGross < entryFee,
    triggerPrice: intent?.reference,
    stopQty: fills.filter((f) => f.reason === 'sl').reduce((n, f) => n + f.qty, 0),
    adverseAfterTrigger: intent ? dir * (intent.reference - p.exit_price) : null,
    initialStop: p.sl_original,
    stopAtTrigger: stop,
    moved: Math.abs(stop - p.sl_original) > 1e-8,
    adverseVsStop: c.reason === 'sl' ? dir * (stop - p.exit_price) : null,
    qty: p.qty,
    leverage: info.marginLeverage,
    margin: (p.qty * p.contract_value * p.entry_price) / info.marginLeverage,
    closeAt: c.closeAt,
    queueMs: run?.queue_ms,
    signalAt: signal.at,
    decisionAt: v.at,
    entryAt: c.entryAt,
    exitAt: c.exitAt,
    signalToFillMs: c.entryAt - signal.at,
    waitAfterReadyMs: c.entryAt - c.ready,
    triggerToExitMs: intent ? c.exitAt - intent.trigger_at : null,
    heldMs: c.exitAt - c.entryAt,
    observations: c.path.books,
    bestNet: best,
    bestNetR: best == null ? null : best / c.risk,
    bestAt: c.path.bestAt,
    beyondFirst: c.path.beyondFirst,
    firstFill: inScope ? (c.results.arrival.base.early?.px ?? p.entry_price) : null,
    firstNet: inScope ? c.results.arrival.base.value : null,
    exitTestNet: inScope ? c.results['earned-turn'].base.value : null,
    scannerId: c.scanner,
    policy: c.policy,
    source: c.source,
  };
}

export function report(data, replay, frozen, proof, dir) {
  const { start, cutoff, cells, schedule, unfinished } = replay;
  assert(proof.verified && proof.positions === cells.length && !replay.promotionEligible);
  const byId = new Map(data.positions.map((p) => [p.id, p]));
  const policies = new Map(data.trade_policies.map((p) => [p.id, p.source_hash]));
  const trades = cells.map((c) => {
    const p = byId.get(c.id),
      s = data.signals.find((x) => x.id === p.signal_id),
      v = data.decisions.find((x) => x.signal_id === s.id);
    const source = policies.get(c.policy);
    assert(
      c.verified &&
        c.entryAt >= start &&
        c.exitAt < cutoff &&
        source === c.source &&
        !!source &&
        v.at >= s.at &&
        v.at <= c.ready &&
        c.entryAt >= c.ready &&
        c.risk > 0 &&
        c.model === 'coordinated-depth-v1',
    );
    c.decision = v.at;
    return explain(c, p, s, v, data);
  });
  const common = [],
    grouped = [],
    dashboard = [],
    scannerRows = [],
    decisions = [],
    side = [],
    scenarios = [];
  const groups = [
    ['All', cells],
    ['STRAT Trap 1m', cells.filter(focus)],
    ...Object.keys(higher).map((tf) => [tf, cells.filter((c) => c.tf === tf)]),
  ];
  for (const row of schedule) {
    const here = cells.filter((c) => c.scanner === row.scanner && c.tf === row.tf);
    const open = unfinished.filter((x) => x.scanner_id === row.scanner && x.tf === row.tf).length;
    const tests = Object.fromEntries(names.map((k) => [k, metrics(here, k)]));
    dashboard.push({ ...row, open, tests });
    scannerRows.push({ ...row, open, ...tests[primary] });
    groups.push([row.scanner + ' / ' + row.tf, here]);
  }
  assert.equal(
    scannerRows.reduce((n, r) => n + r.closed, 0),
    cells.length,
  );
  for (const [group, all] of groups) {
    const paired = all.filter(joint);
    for (const key of names) {
      common.push({ group, ...metrics(paired, key) });
      grouped.push({ group, ...metrics(all, key) });
    }
  }
  for (const group of Map.groupBy(cells, scope).values()) {
    decisions.push(...assess(group, frozen));
    for (const key of names) side.push({ ...subject(group[0]), ...metrics(group, key) });
  }
  for (const c of cells)
    for (const key of names) {
      const { base, stress } = c.results[key];
      scenarios.push({
        id: c.id,
        ...subject(c),
        variant: key,
        actual: c.actual,
        reason: c.reason,
        matched: available(c, key),
        baseError: base.error,
        stressError: stress.error,
        changed: base.changed,
        price: base.early?.px ?? base.retreat?.price,
        at: base.early?.at ?? base.retreat?.at,
        net: base.value,
        fees: base.fees,
        stressNet: stress.value,
        stressFees: stress.fees,
        stressPrice: stress.early?.px ?? stress.retreat?.price,
        stressAt: stress.early?.at ?? stress.retreat?.at,
      });
    }
  assert.equal(
    proof.winnersCut,
    side.reduce((n, m) => n + m.winnersCut + m.stressCut, 0) +
      scenarios
        .filter((x) => !x.matched && x.actual > 0)
        .reduce((n, x) => n + Number(x.net < x.actual - 1e-8) + Number(x.stressNet < x.actual - 1e-8), 0),
  );
  const ledger = decisions.map(({ training, holdout, blockers, ...r }) => ({
    ...r,
    train: training.m.closed,
    trainMatched: training.m.matched,
    trainDays: training.days,
    robustDelta: training.score,
    later: holdout.m.closed,
    laterMatched: holdout.m.matched,
    laterDays: holdout.days,
    pairedChanges: holdout.triggers,
    originalWR: holdout.m.originalWR,
    testWR: holdout.m.testWR,
    stressWR: holdout.m.stressWR,
    originalNet: holdout.m.originalNet,
    testNet: holdout.m.testNet,
    stressNet: holdout.m.stressNet,
    blockers: blockers.join(' / '),
  }));
  for (const [file, list] of Object.entries({
    'scanner-timeframes': scannerRows,
    common,
    comparisons: grouped,
    'side-policy': side,
    trials: ledger,
    trades,
    scenarios,
    stops: trades.filter((t) => t.matched && t.outcome === 'sl'),
  }))
    csv(dir + '/' + file + '.csv', list);
  writeReview(dir, {
    start,
    cutoff,
    rows: dashboard,
    stopped: trades
      .filter((t) => t.matched && t.outcome === 'sl')
      .map((t) => ({
        id: t.id,
        scanner: t.scannerId,
        tf: t.tf,
        side: t.side,
        pattern: t.pattern,
        held: t.heldMs,
        fill: t.fill,
        stop: t.stopAtTrigger,
        exit: t.exit,
        best: t.bestNetR,
        gross: t.gross,
        fees: t.fees,
        net: t.net,
        feeFlip: t.flippedByFees,
        thin: t.firstBelowEntryFee,
      })),
    primary,
    variants,
    approach:
      'Entry tests use the original order size and protective levels during the wait for a scanner fill. The scanner fill stands when no earlier book qualifies. Exit tests use the original entry. Stress adds 3 seconds and 5 basis points to the alternative. No signal is suppressed.',
  });
  return {
    decisions,
    closed: cells.length,
    paired: cells.filter(joint).length,
    stops: trades.filter((t) => t.matched && t.outcome === 'sl').length,
    selected: decisions.filter((t) => t.pick === t.variant).length,
    reviews: decisions.filter((t) => t.decision !== 'hold').length,
  };
}
