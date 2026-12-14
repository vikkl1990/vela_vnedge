import type { Db } from '../db.ts';
import type { TradeDiagnostics } from '../../../shared/tradeDiagnostics.ts';
import { fundingOf } from './performance.ts';
import { ENTRY_REVIEW_STAGE, ENTRY_WAIT_SECONDS } from '../paper/entryRevalidation.ts';

/** Bounded read-only journal diagnosis. Filter counterfactuals are discovery, never qualification evidence. */
export function tradeDiagnostics(
  db: Db,
  from: number,
  to: number,
  book: 0 | 2 = 0,
  scope?: { symbol: string; frames: readonly string[]; scanner?: string },
): TradeDiagnostics {
  if (
    ![from, to].every(Number.isSafeInteger) ||
    to <= from ||
    to - from > 7 * 86400000 ||
    ![0, 2].includes(book)
  )
    throw new Error('Diagnostics requires a valid interval of at most seven days and book 0 or 2');
  const where = scope
    ? `AND p.symbol=? AND p.tf IN (${scope.frames.map(() => '?').join(',')}) ${scope.scanner ? 'AND p.scanner_id=?' : ''}`
    : '';
  const scopeArgs = scope ? [scope.symbol, ...scope.frames, ...(scope.scanner ? [scope.scanner] : [])] : [];
  const rows = db.all<any>(
    `SELECT p.*, e.source entry_source,e.signal_delay_ms,
    ${scope ? "EXISTS(SELECT 1 FROM execution_accounting a WHERE a.position_id=p.id AND a.state!='complete')" : '0'} accounting_pending,
    (SELECT snapshot FROM decision_trace d WHERE d.position_id=p.id AND d.book=p.bt AND d.stage=? ORDER BY d.id LIMIT 1) review,
    (SELECT reference FROM paper_exit_intents i WHERE i.position_id=p.id AND i.book=p.bt AND i.reason='sl' AND i.status='filled' ORDER BY i.id DESC LIMIT 1) stop_reference,
    (SELECT count(*) FROM paper_exit_intents i WHERE i.position_id=p.id AND i.book=p.bt AND i.reason='sl' AND i.status='filled') stop_intents
    FROM positions p LEFT JOIN entry_execution e ON e.position_id=p.id
    WHERE p.bt=? AND p.status='closed' AND p.exit_at>=? AND p.exit_at<? ${where} ORDER BY p.exit_at,p.id LIMIT 5001`,
    ENTRY_REVIEW_STAGE,
    book,
    from,
    to,
    ...scopeArgs,
  );
  const groups = new Map<string, TradeDiagnostics['groups'][number]>();
  const counter = () => ({ controls: 0, skipped: 0, losersAvoided: 0, winnersBlocked: 0, discoveryDelta: 0 });
  const parse = (s: string) => {
    try {
      return JSON.parse(s);
    } catch {
      return null;
    }
  };
  let netTotal = 0,
    commission = 0,
    gross = 0,
    funding = 0,
    wins = 0,
    losses = 0,
    stops = 0;
  let unknownNet = false,
    unknownFunding = false,
    unknownFees = false;
  for (const p of rows.slice(0, 5000)) {
    if (p.accounting_pending) {
      unknownNet = unknownFunding = unknownFees = true;
      continue;
    }
    const key = JSON.stringify([p.scanner_id, p.symbol, p.tf, p.policy_id]);
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        scanner: p.scanner_name || p.scanner_id,
        symbol: p.symbol,
        tf: p.tf,
        policyId: p.policy_id,
        closed: 0,
        net: 0,
        stops: 0,
        stopBelowHalfR: 0,
        stopsNeverGreen: 0,
        stopExecutionCost: 0,
        stopExecutionMeasured: 0,
        stopTriggerOvershoot: 0,
        stopAfterTriggerCost: 0,
        entriesOverFiveMinutes: 0,
        modeledMakerEntries: 0,
        reviews: 0,
        waits: ENTRY_WAIT_SECONDS.map((seconds) => ({ seconds, ...counter() })),
        invalidation: counter(),
      };
      groups.set(key, g);
    }
    const net = p.realized_pnl - p.fees;
    const funded = fundingOf(p.fills);
    if (funded === null) unknownFunding = true;
    else {
      funding += funded;
      gross += p.realized_pnl - funded;
    }
    if (!Number.isFinite(p.fees)) unknownFees = true;
    else commission += p.fees;
    if (!Number.isFinite(p.realized_pnl) || !Number.isFinite(p.fees)) {
      unknownNet = true;
      continue;
    }
    netTotal += net;
    wins += net > 0 ? 1 : 0;
    losses += net < 0 ? 1 : 0;
    g.closed++;
    g.net += net;
    const parsed = parse(p.fills);
    const fills: any[] = Array.isArray(parsed?.fills) ? parsed.fills : [];
    if (p.signal_delay_ms > 300000) g.entriesOverFiveMinutes++;
    if (String(p.entry_source).startsWith('limit-')) g.modeledMakerEntries++;
    if (p.exit_reason === 'sl') {
      g.stops++;
      stops++;
      if (p.peak_at !== null && typeof p.peak_r === 'number' && p.peak_r < 0.5) g.stopBelowHalfR++;
      if (p.peak_at !== null && typeof p.peak_r === 'number' && p.peak_r <= 0) g.stopsNeverGreen++;
      // Mixed partial exits cannot be attributed to one stop threshold.
      const exits = fills.filter((f: any) => f.reason !== 'entry' && f.qty > 0);
      const qty = exits.reduce((n: number, f: any) => n + f.qty, 0);
      if (
        exits.length &&
        exits.every((f: any) => f.reason === 'sl' && Number.isFinite(f.price)) &&
        Math.abs(qty - p.qty) < 1e-8 &&
        typeof p.sl === 'number' &&
        p.stop_reference !== null &&
        p.stop_intents === 1
      ) {
        const value = exits.reduce((n: number, f: any) => n + f.price * f.qty, 0);
        g.stopExecutionCost += (p.side === 'long' ? 1 : -1) * (p.sl * qty - value) * p.contract_value;
        g.stopTriggerOvershoot +=
          (p.side === 'long' ? 1 : -1) * (p.sl - p.stop_reference) * qty * p.contract_value;
        g.stopAfterTriggerCost +=
          (p.side === 'long' ? 1 : -1) * (p.stop_reference * qty - value) * p.contract_value;
        g.stopExecutionMeasured++;
      }
    }
    if (!p.review) continue;
    const r = parse(p.review);
    // Restored/unknown settings, partial entries and mismatched timestamps stay out of paired discovery.
    if (
      !r ||
      r.version !== 1 ||
      r.promotionEligible !== false ||
      !p.policy_id ||
      p.policy_adopted_at !== null ||
      r.policyId !== p.policy_id ||
      r.evaluatedAt !== p.entry_at ||
      r.signalAt > p.entry_at ||
      fills.filter((f: any) => f.reason === 'entry').length !== 1
    )
      continue;
    g.reviews++;
    const tally = (c: ReturnType<typeof counter>, status: string) => {
      if (status !== 'keep' && status !== 'skip') return;
      c.controls++;
      if (status === 'skip') {
        c.skipped++;
        c.discoveryDelta -= net;
        if (net < 0) c.losersAvoided++;
        if (net > 0) c.winnersBlocked++;
      }
    };
    for (const w of g.waits) {
      const recorded = r.waits?.find((x: any) => x.seconds === w.seconds);
      const expected =
        r.waitMs === null || r.waitMs !== r.evaluatedAt - r.signalAt
          ? 'unknown'
          : r.waitMs > w.seconds * 1000
            ? 'skip'
            : 'keep';
      if (recorded?.status === expected) tally(w, expected);
    }
    tally(g.invalidation, r.signalExtreme?.status);
  }
  return {
    from,
    to,
    book,
    truncated: rows.length > 5000,
    promotionEligible: false,
    summary: {
      gross: unknownNet || unknownFunding ? null : gross,
      commission: unknownFees ? null : commission,
      funding: unknownFunding ? null : funding,
      net: unknownNet ? null : netTotal,
      wins,
      losses,
      stops,
      closes: Math.min(rows.length, 5000),
    },
    groups: [...groups.values()].sort((a, b) => a.net - b.net || a.key.localeCompare(b.key)),
  };
}
