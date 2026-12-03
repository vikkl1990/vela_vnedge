import type { Db } from '../db.ts';
import { fillExit } from '../paper/logic.ts';
import { priceExit } from '../paper/exitExecution.ts';
import { tradePolicyIdFor, stablePolicy } from '../paper/tradePolicy.ts';
import { reconciledHypotheticalNet } from './advisoryAccounting.ts';

export const RETREAT_REVIEW = Object.freeze({
  minControls: 50,
  minTriggers: 20,
  minCoverage: 0.9,
  minDays: 14,
});
const near = (a: number, b: number) =>
  Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-8 * Math.max(1, Math.abs(a), Math.abs(b));
export interface RetreatPair {
  id: number;
  entryAt: number;
  exitAt: number;
  actual: number;
  candidate: number;
  stress: number;
  risk: number;
  triggered: boolean;
  sl: boolean;
}

/** Conservative additional research screen. Has no config/engine/executor capability.
 * It never replaces the existing evidence gate or asserts that a shadow purse is paper equity. */
export function assessRetreat(
  pairs: RetreatPair[],
  totalClosed: number,
  continuityCertified: boolean,
  truncated = false,
) {
  const invalid =
    pairs.some(
      (x) =>
        ![x.id, x.entryAt, x.exitAt, x.actual, x.candidate, x.stress, x.risk].every(Number.isFinite) ||
        x.risk <= 0 ||
        x.exitAt <= x.entryAt,
    ) ||
    new Set(pairs.map((x) => x.id)).size !== pairs.length ||
    !Number.isSafeInteger(totalClosed) ||
    totalClosed < pairs.length;
  const ordered = [...pairs].sort((a, b) => a.entryAt - b.entryAt || a.id - b.id);
  const metrics = (xs: RetreatPair[]) => ({
    controls: xs.length,
    triggers: xs.filter((x) => x.triggered).length,
    actualR: xs.reduce((a, x) => a + x.actual / x.risk, 0),
    candidateR: xs.reduce((a, x) => a + x.candidate / x.risk, 0),
    deltaR: xs.reduce((a, x) => a + (x.candidate - x.actual) / x.risk, 0),
    stressDeltaR: xs.reduce((a, x) => a + (x.stress - x.actual) / x.risk, 0),
    stopsBefore: xs.filter((x) => x.sl).length,
    stopsAfter: xs.filter((x) => x.sl && !x.triggered).length,
    winnersCut: xs.filter((x) => x.actual > 0 && x.candidate < x.actual - 1e-8).length,
    winnersLost: xs.filter((x) => x.actual > 0 && x.candidate <= 0).length,
    stressWinnersCut: xs.filter((x) => x.actual > 0 && x.stress < x.actual - 1e-8).length,
    actualNet: xs.reduce((a, x) => a + x.actual, 0),
    candidateNet: xs.reduce((a, x) => a + x.candidate, 0),
    stressNet: xs.reduce((a, x) => a + x.stress, 0),
  });
  const m = metrics(ordered),
    days = new Map<number, number>();
  for (const x of ordered) {
    const day = Math.floor(x.entryAt / 86400000);
    days.set(day, (days.get(day) ?? 0) + (x.stress - x.actual) / x.risk);
  }
  const dayKeys = [...days.keys()].sort((a, b) => a - b),
    split = dayKeys[Math.floor(dayKeys.length / 2)];
  const first = metrics(ordered.filter((x) => Math.floor(x.entryAt / 86400000) < split)),
    later = metrics(ordered.filter((x) => Math.floor(x.entryAt / 86400000) >= split));
  // Delete-one-day robustness catches correlated same-candle fleets and one exceptional rescue.
  const worstLeaveDayOut = m.stressDeltaR - Math.max(0, ...days.values());
  const coverage = totalClosed ? ordered.length / totalClosed : 0,
    blockers: string[] = [];
  if (invalid) blockers.push('Malformed, duplicate or inconsistent control records');
  if (!continuityCertified)
    blockers.push('Historical depth continuity or fill-consumption proof unavailable');
  if (truncated) blockers.push('Report truncated; complete cohort required');
  if (m.controls < RETREAT_REVIEW.minControls)
    blockers.push(`Need ${RETREAT_REVIEW.minControls} matched controls`);
  if (m.triggers < RETREAT_REVIEW.minTriggers)
    blockers.push(`Need ${RETREAT_REVIEW.minTriggers} paired triggers`);
  if (coverage < RETREAT_REVIEW.minCoverage) blockers.push('Need 90% verified coverage');
  if (dayKeys.length < RETREAT_REVIEW.minDays) blockers.push('Need 14 independent entry days');
  if (m.deltaR <= 0 || m.stressDeltaR <= 0) blockers.push('Net improvement must survive execution stress');
  if (first.triggers < 5 || later.triggers < 5 || first.stressDeltaR <= 0 || later.stressDeltaR <= 0)
    blockers.push('Both time periods need positive stressed improvement and five triggers');
  if (worstLeaveDayOut <= 0) blockers.push('Improvement depends on one entry day');
  if (m.candidateNet <= 0 || m.stressNet <= 0) blockers.push('Candidate remains net unprofitable');
  if (m.stopsAfter >= m.stopsBefore) blockers.push('No reduction in full stop losses');
  if (m.winnersCut || m.stressWinnersCut) blockers.push('Candidate cuts eventual winners');
  return {
    ...m,
    coverage,
    totalClosed,
    entryDays: dayKeys.length,
    first,
    later,
    worstLeaveDayOut,
    blockers,
    paperAction: 'keep-current' as const,
    reviewReady: blockers.length === 0,
  };
}

/** Recompute, never trust the candidate's stored net or fees. Missing old consumption metadata is discovery only. */
export function verifiedRetreatFill(e: any, row: any, c: any): number | null {
  try {
    if (
      !e ||
      e.status !== 'filled' ||
      e.promotion_eligible !== 0 ||
      e.book !== row.bt ||
      e.scope !== (row.bt === 0 ? 'paper' : 'shadow') ||
      e.symbol !== c.symbol ||
      e.position_id !== row.position_id ||
      e.entry_at !== row.entry_at ||
      e.market_filled !== e.market_qty ||
      e.market_qty !== c.marketQty
    )
      return null;
    const x = JSON.parse(e.payload),
      entries = x.position.fills.filter((f: any) => f.reason === 'entry');
    if (
      entries.length !== 1 ||
      x.originalQty !== c.qty ||
      x.position.entryAt !== c.entryAt ||
      !near(entries[0].price, c.entryPrice) ||
      entries[0].qty !== c.qty ||
      e.ready_at !== e.trigger_at + x.config.latencyMs + (x.execution?.extraLatencyMs ?? 0)
    )
      return null;
    const policy = JSON.parse(row.policy_snapshot),
      actualEntries = JSON.parse(row.actual_fills).fills.filter((f: any) => f.reason === 'entry');
    const stressed = e.rule !== row.rule;
    const stressRule =
      row.rule === 'early-net-profit-retreat-v1'
        ? 'early-net-profit-retreat-stress-v1'
        : row.rule + ':stress';
    if (
      (stressed && e.rule !== stressRule) ||
      e.trigger_at !== c.lastAt ||
      e.trigger_at < c.entryAt ||
      stablePolicy(x.config) !== stablePolicy(policy.paper) ||
      x.execution?.extraLatencyMs !== (stressed ? 3000 : 0) ||
      x.execution?.slippageBps !== (stressed ? 5 : 0) ||
      x.position.id !== row.position_id ||
      x.position.side !== row.side ||
      x.position.contractValue !== row.contract_value ||
      actualEntries.length !== 1 ||
      !near(actualEntries[0].fee, entries[0].fee) ||
      actualEntries[0].at !== entries[0].at
    )
      return null;
    const q = structuredClone(x.position);
    Object.assign(q, {
      status: 'open',
      qtyOpen: x.originalQty,
      fills: structuredClone(entries),
      realizedPnl: 0,
      fees: entries[0].fee,
    });
    let filled = 0,
      last = e.ready_at;
    for (const r of x.reports) {
      if (
        r.at < last ||
        r.at < e.ready_at ||
        r.depth.receivedAt < e.ready_at ||
        !Number.isSafeInteger(r.consumedQty) ||
        r.consumedQty < 0
      )
        return null;
      const quote = priceExit(r.depth, q.side, e.market_qty - filled, r.at, 1000, r.consumedQty);
      const price =
        quote.price === null
          ? null
          : quote.price * (1 + ((q.side === 'long' ? -1 : 1) * (x.execution?.slippageBps ?? 0)) / 10000);
      if (quote.error || quote.qty !== r.marketQty || price === null || !near(price, r.price)) return null;
      const done = filled + r.marketQty === e.market_qty,
        quantity = done
          ? q.qtyOpen
          : Math.floor((x.originalQty * (filled + r.marketQty)) / e.market_qty) - (x.originalQty - q.qtyOpen);
      if (quantity <= 0 || quantity !== r.qty) return null;
      const f = fillExit(q, r.price, r.qty, 'advisory-exit', r.at, x.config, 'depth');
      if (
        !near(f.fee, r.cashFee) ||
        !near(f.feeGross ?? f.fee, r.grossFee) ||
        !near(f.feeDiscount ?? 0, r.discount)
      )
        return null;
      filled += r.marketQty;
      last = r.at;
    }
    const actualFills = JSON.parse(row.actual_fills).fills,
      net = reconciledHypotheticalNet({ ...x, position: q }, actualFills, c.qty);
    return filled === e.market_qty &&
      q.qtyOpen === 0 &&
      near(net, e.net) &&
      near(e.actual_net, row.actual_net) &&
      near(e.delta, net - row.actual_net)
      ? net
      : null;
  } catch {
    return null;
  }
}

export function retreatEvidence(
  db: Db,
  now = Date.now(),
  filter: { book?: 0 | 2; tf?: string; search?: string; page?: number; pageSize?: number } = {},
) {
  const limit = 1000,
    pageSize = Math.max(1, Math.min(25, Math.floor(filter.pageSize ?? 10))),
    page = Math.max(1, Math.floor(filter.page ?? 1));
  const groupKey =
    "json_array(c.rule,coalesce(json_extract(c.payload,'$.book'),p.bt),json_extract(c.payload,'$.scanner'),json_extract(c.payload,'$.symbol'),json_extract(c.payload,'$.tf'),json_extract(c.payload,'$.policyId'),json_extract(c.payload,'$.sourceHash'))";
  const clauses = [
      "(c.rule='early-net-profit-retreat-v1' OR c.rule LIKE 'scanner-profit-%')",
      'c.entry_at>=?',
    ],
    args: any[] = [now - 90 * 86400000];
  if (filter.book !== undefined) {
    clauses.push('p.bt=?');
    args.push(filter.book);
  }
  if (filter.tf) {
    clauses.push("json_extract(c.payload,'$.tf')=?");
    args.push(filter.tf);
  }
  if (filter.search) {
    clauses.push(
      "instr(lower(json_extract(c.payload,'$.scanner')||' '||json_extract(c.payload,'$.symbol')),lower(?))>0",
    );
    args.push(filter.search.slice(0, 100));
  }
  const grouped = `SELECT ${groupKey} key,count(*) enrolled,sum(p.status='closed') closed,max(c.entry_at) newest FROM advisory_intrabar_cohort c LEFT JOIN positions p ON p.id=c.position_id AND p.entry_at=c.entry_at WHERE ${clauses.join(' AND ')} GROUP BY key`;
  const totalGroups = db.get<{ n: number }>(`SELECT count(*) n FROM (${grouped})`, ...args)?.n ?? 0;
  const selected = db.all<{ key: string; enrolled: number; closed: number }>(
    `${grouped} ORDER BY newest DESC,key LIMIT ? OFFSET ?`,
    ...args,
    pageSize,
    (page - 1) * pageSize,
  );
  const fullCounts = new Map(selected.map((g) => [g.key, g])),
    rows: any[] = [],
    truncatedKeys = new Set<string>();
  if (selected.length) {
    const part = db.all<any>(
      `WITH chosen AS (
       SELECT c.*,row_number() OVER (PARTITION BY ${groupKey} ORDER BY c.entry_at DESC,c.position_id DESC) ordinal
       FROM advisory_intrabar_cohort c LEFT JOIN positions p ON p.id=c.position_id AND p.entry_at=c.entry_at
       WHERE c.entry_at>=? AND ${groupKey} IN (${selected.map(() => '?').join(',')})
      ) SELECT c.ordinal,c.rule,c.position_id,c.entry_at,c.status,c.payload,
    p.bt,p.evidence_scope,p.scanner_id actual_scanner,p.symbol actual_symbol,p.tf actual_tf,p.side,p.contract_value,p.status actual_status,p.exit_at,p.exit_reason,p.realized_pnl-p.fees actual_net,p.fills actual_fills,
    p.policy_id,p.policy_adopted_at,p.qty,p.entry_price,p.sl_original,p.risk_amount,
    t.snapshot policy_snapshot,t.source_hash,
    EXISTS(SELECT 1 FROM evidence_flags f WHERE f.position_id=p.id AND f.entry_at=p.entry_at AND f.status='quarantined') quarantined,
    EXISTS(SELECT 1 FROM execution_accounting a WHERE a.position_id=p.id AND a.state!='complete') accounting_pending,
    EXISTS(SELECT 1 FROM scanner_source_versions s WHERE s.hash=t.source_hash) source_known,
    a.id base_id,s.id stress_id
    FROM chosen c LEFT JOIN positions p ON p.id=c.position_id AND p.entry_at=c.entry_at
    LEFT JOIN trade_policies t ON t.id=p.policy_id
    LEFT JOIN advisory_exits a ON a.position_id=c.position_id AND a.entry_at=c.entry_at AND a.rule=c.rule
    LEFT JOIN advisory_exits s ON s.position_id=c.position_id AND s.entry_at=c.entry_at AND s.rule=CASE WHEN c.rule='early-net-profit-retreat-v1' THEN 'early-net-profit-retreat-stress-v1' ELSE c.rule||':stress' END
    WHERE c.ordinal<=?
    ORDER BY c.entry_at DESC,c.position_id DESC`,
      now - 90 * 86400000,
      ...selected.map((g) => g.key),
      limit + 1,
    );
    for (const row of part) {
      const c = JSON.parse(row.payload),
        key = JSON.stringify([
          row.rule,
          c.book ?? row.bt,
          c.scanner,
          c.symbol,
          c.tf,
          c.policyId,
          c.sourceHash,
        ]);
      if (row.ordinal > limit) truncatedKeys.add(key);
      else rows.push(row);
    }
  }
  const groups = new Map<string, any>(),
    receiptCache = new Map<number, any>();
  const receipt = (id: number) => {
    if (!receiptCache.has(id)) receiptCache.set(id, db.get('SELECT * FROM advisory_exits WHERE id=?', id));
    return receiptCache.get(id);
  };
  for (const row of rows) {
    let c: any;
    try {
      c = JSON.parse(row.payload);
    } catch {
      continue;
    }
    // Rule + policy + source are explicit; never pool different readers, versions or books.
    const key = JSON.stringify([
      row.rule,
      c.book ?? row.bt,
      c.scanner,
      c.symbol,
      c.tf,
      c.policyId,
      c.sourceHash,
    ]);
    const g = groups.get(key) ?? {
      key,
      rule: row.rule,
      book: c.book ?? row.bt,
      scanner: c.scanner,
      symbol: c.symbol,
      tf: c.tf,
      policyId: c.policyId,
      sourceHash: c.sourceHash,
      enrolled: fullCounts.get(key)?.enrolled ?? 0,
      closed: fullCounts.get(key)?.closed ?? 0,
      certified: [],
      discovery: [],
      gaps: {} as Record<string, number>,
    };
    groups.set(key, g);
    if (row.actual_status !== 'closed') continue;
    const actual = row.actual_net,
      base = row.base_id ? receipt(row.base_id) : null,
      stress = row.stress_id ? receipt(row.stress_id) : null;
    let validPolicy = false;
    try {
      const p = JSON.parse(row.policy_snapshot);
      validPolicy =
        tradePolicyIdFor(p) === row.policy_id &&
        p.id === c.policyId &&
        p.scannerId === c.scanner &&
        p.symbol === c.symbol &&
        p.tf === c.tf &&
        p.sourceHash === c.sourceHash &&
        row.source_hash === c.sourceHash &&
        row.source_known === 1;
    } catch {
      /*fail closed*/
    }
    const identity =
      validPolicy &&
      c.id === row.position_id &&
      c.entryAt === row.entry_at &&
      row.actual_scanner === c.scanner &&
      row.actual_symbol === c.symbol &&
      row.actual_tf === c.tf &&
      row.bt === c.book &&
      (row.bt === 0 ? row.evidence_scope === 'account' : row.bt === 2 && row.evidence_scope === 'shadow') &&
      row.policy_adopted_at === null &&
      !row.quarantined &&
      !row.accounting_pending &&
      row.qty === c.qty &&
      row.entry_price === c.entryPrice &&
      row.sl_original === c.stop &&
      row.risk_amount === c.risk &&
      c.risk > 0 &&
      c.marketQty > 0 &&
      Number.isFinite(actual) &&
      Number.isSafeInteger(row.exit_at) &&
      row.exit_at > row.entry_at;
    const unchanged = row.status === 'unchanged',
      triggered = row.status === 'triggered';
    const pair = (candidate: number, stressed: number): RetreatPair => ({
      id: row.position_id,
      entryAt: row.entry_at,
      exitAt: row.exit_at,
      actual,
      candidate,
      stress: stressed,
      risk: c.risk,
      triggered,
      sl: row.exit_reason === 'sl',
    });
    if (
      identity &&
      (unchanged ||
        (triggered &&
          base?.status === 'filled' &&
          stress?.status === 'filled' &&
          near(base.actual_net, actual) &&
          near(stress.actual_net, actual) &&
          Number.isFinite(base.net) &&
          Number.isFinite(stress.net)))
    )
      g.discovery.push(pair(unchanged ? actual : base.net, unchanged ? actual : stress.net));
    let reason: string | null = null;
    if (!identity) reason = 'Control identity, source, scope or accounting not verified';
    else if (!unchanged && !triggered) reason = c.reason ?? 'Incomplete observations';
    else if (
      c.continuityVersion !== 1 ||
      c.maxDepthGapMs > 3000 ||
      !Number.isFinite(c.maxDepthGapMs) ||
      !Number.isFinite(c.lastExecutableAt) ||
      c.lastExecutableAt <= 0
    )
      reason = 'Historical depth continuity proof unavailable';
    else if (unchanged && c.lastExecutableAt < row.exit_at - 3000)
      reason = 'Executable depth missing before close';
    else if (triggered) {
      const a = verifiedRetreatFill(base, row, c),
        b = verifiedRetreatFill(stress, row, c);
      if (a === null || b === null) reason = 'Paired causal fill/fee/consumption proof unavailable';
      else g.certified.push(pair(a, b));
    } else g.certified.push(pair(actual, actual));
    if (reason) g.gaps[reason] = (g.gaps[reason] ?? 0) + 1;
  }
  return {
    at: now,
    mode: 'advisory-only' as const,
    promotionEligible: false as const,
    activation: 'No automatic paper or live changes' as const,
    truncated: truncatedKeys.size > 0,
    totalGroups,
    page,
    pageSize,
    criteria: RETREAT_REVIEW,
    groups: [...groups.values()].map(({ certified, discovery, ...g }) => ({
      ...g,
      assessment: assessRetreat(certified, g.closed, true, truncatedKeys.has(g.key)),
      discovery: assessRetreat(discovery, g.closed, false, truncatedKeys.has(g.key)),
    })),
    note: 'Versions, source, frozen policy, market, book and timeframe remain separate. Old outcomes are discovery only without continuous-depth and paired execution proofs. Maker-model entries, missed observations and restarts are never reconstructed. Existing evidence/risk gates are unchanged; this report cannot alter execution.',
  };
}
