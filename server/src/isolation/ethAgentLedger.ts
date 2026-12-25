import type { AgentDecision, AgentFill } from '../../../shared/ethAgents.ts';
import type { Db } from '../db.ts';
import { ETH_SCANNER_PAPER_FRAMES, TF_SECONDS } from '../config.ts';
import { ScriptHealth } from '../scanners/health.ts';
import { quietReason } from '../api/ethHeartbeat.ts';

export type Assignment = { scanner: string; tf: string };
export type Scan = Assignment & { live: boolean; at: number; note: string; entries: number; exits: number };
export const cellKey = (s: Assignment) => s.scanner + '/' + s.tf;

function scans(db: Db, cells: Assignment[], now: number): Scan[] {
  return cells.map((cell) => {
    const { scanner, tf } = cell;
    const ms = TF_SECONDS[tf] * 1000;
    const close = Math.floor(now / ms) * ms;
    const row = db.get<{ at: number; bar: number; error: string | null; funnel: string }>(
      "SELECT at,bar_time bar,error,funnel FROM scanner_runs WHERE scanner_id=? AND tf=? AND symbol='ETHUSD'",
      scanner,
      tf,
    );
    const idle = { ...cell, live: false, at: close, entries: 0, exits: 0, note: 'Awaiting live close' };
    if (!row || row.bar !== close - ms || row.at < close || row.at > now) return idle;
    if (row.error) return { ...idle, note: 'Scanner failed' };
    try {
      const funnel = JSON.parse(row.funnel);
      const stamp = funnel?.ethClose;
      if (
        stamp?.source !== 'live' ||
        stamp.at !== row.at ||
        !Number.isSafeInteger(stamp.completedAt) ||
        stamp.completedAt < row.at ||
        stamp.completedAt > now
      )
        return idle;
      return {
        ...cell,
        live: true,
        at: stamp.completedAt,
        entries: funnel.events?.entries ?? 0,
        exits: funnel.events?.exits ?? 0,
        note: quietReason(funnel) ?? 'No entry reported',
      };
    } catch {
      return idle;
    }
  });
}

type Link = Assignment &
  Pick<AgentDecision, 'id' | 'at' | 'price' | 'stop' | 'side' | 'action' | 'position' | 'open'> & {
    status: string | null;
    entryAt: number;
    entryPrice: number;
    qty: number;
    realized: number;
    fees: number;
    exiting: number;
    metadata: string | null;
  };
type Receipt = Omit<AgentFill, 'waived'> & {
  position: number;
  side: string;
  quote: number | null;
  evidence: string | null;
};

// Never associate a fill by timestamp or price proximity. A position, matched
// entry evidence and order must agree before reporting any position outcome.
function reconcile(s: Link, orders: Receipt[]): AgentDecision {
  const { id, at, scanner, tf, price, stop, side, action, position, open } = s;
  const d: AgentDecision = {
    id,
    at,
    scanner,
    tf,
    price,
    stop,
    side,
    action,
    position,
    open,
    stage: 'unverified',
    fills: [],
    net: null,
  };
  if (position === null) {
    if (/^(ignored|rejected|blocked|gated)/i.test(action)) d.stage = 'blocked';
    else if (/^pending/i.test(action)) d.stage = 'pending';
    return d;
  }
  if (s.status === 'cancelled' || s.status === 'pending') {
    if (!orders.length) d.stage = s.status;
    return d;
  }
  const first = orders[0];
  if (
    !first ||
    first.reason !== 'entry' ||
    !first.evidence ||
    first.at !== s.entryAt ||
    first.at < at ||
    first.price !== s.entryPrice ||
    first.qty !== s.qty
  )
    return d;
  const waived = new Map<number, boolean>();
  try {
    const meta = JSON.parse(s.metadata ?? 'null');
    const fills = Array.isArray(meta) ? meta : meta?.fills;
    if (Array.isArray(fills))
      for (const f of fills) if (typeof f?.feeWaived === 'boolean') waived.set(f.orderId, f.feeWaived);
  } catch {
    /* Fee promotions require a recorded value. */
  }
  let remaining = s.qty;
  for (const o of orders) {
    const entry = o === first;
    if (
      !(o.qty > 0 && o.price > 0 && Number.isFinite(o.price) && Number.isFinite(o.qty)) ||
      (o.reason === 'entry') !== entry ||
      o.side !== ((side === 'long') === entry ? 'buy' : 'sell')
    )
      return d;
    if (!entry) {
      if (
        !['depth', 'tape-limit-model'].includes(o.source) ||
        !o.quote ||
        o.quote > o.at ||
        o.quote < s.entryAt ||
        o.qty > remaining
      )
        return d;
      remaining -= o.qty;
    }
    d.fills.push({
      id: o.id,
      at: o.at,
      price: o.price,
      qty: o.qty,
      reason: o.reason,
      source: entry ? first.evidence : o.source,
      fee: o.fee,
      waived: waived.get(o.id) ?? null,
    });
  }
  if (remaining !== open) return d;
  if (s.status === 'open' && remaining > 0) d.stage = s.exiting ? 'exiting' : 'open';
  if (s.status === 'closed' && remaining === 0) {
    d.stage = 'closed';
    if (d.fills.every((o) => o.fee !== null) && Number.isFinite(s.realized) && Number.isFinite(s.fees))
      d.net = s.realized - s.fees;
  }
  return d;
}

export function readAgentLedger(db: Db, cells: Assignment[], now: number) {
  const allowed = new Set(cells.filter((s) => !ScriptHealth.operatorHeld(s.scanner)).map(cellKey));
  // Bounded PK tails plus active positions. Include old positions that just
  // exited, even when their originating signal is outside the recent window.
  const links = db
    .all<Link>(
      `
    WITH ids AS (
      SELECT id FROM signals WHERE id>(SELECT max(id)-1200 FROM signals) AND at>=?
      UNION SELECT signal_id FROM positions WHERE status IN ('open','pending') AND bt=0 AND symbol='ETHUSD'
      UNION SELECT p.signal_id FROM orders o JOIN positions p ON p.id=o.position_id AND p.bt=o.bt
        WHERE o.id>(SELECT max(id)-80 FROM orders) AND o.bt=0 AND o.symbol='ETHUSD' AND o.at>=? AND o.at<=?
      -- A busy 1m lane must not push a slower frame's latest fill out of the order tail above.
      UNION SELECT p.signal_id FROM positions p WHERE p.bt=0 AND p.id IN (
        SELECT (SELECT o.position_id FROM orders o JOIN positions q ON q.id=o.position_id AND q.bt=o.bt
          WHERE o.bt=0 AND o.symbol='ETHUSD' AND o.reason<>'funding' AND o.at>=? AND o.at<=? AND q.tf=f.tf
          ORDER BY o.at DESC,o.id DESC LIMIT 1)
        FROM (SELECT column1 tf FROM (VALUES ${ETH_SCANNER_PAPER_FRAMES.map((tf) => `('${tf}')`).join(',')})) f)
    )
    SELECT s.id,s.at,s.scanner_id scanner,s.tf,s.side,s.price,s.sl stop,substr(s.action,1,300) action,
      p.id position,p.status,p.qty,p.qty_open open,p.entry_at entryAt,p.entry_price entryPrice,
      p.realized_pnl realized,p.fees,substr(p.fills,1,24000) metadata,
      EXISTS(SELECT 1 FROM paper_exit_intents i WHERE i.book=0 AND i.position_id=p.id AND i.status IN ('waiting','partial')) exiting
    FROM ids JOIN signals s ON s.id=ids.id
    LEFT JOIN positions p ON p.id=s.position_id AND p.signal_id=s.id AND p.bt=0 AND p.symbol=s.symbol
      AND p.scanner_id=s.scanner_id AND p.tf=s.tf AND p.side=s.side
    WHERE s.symbol='ETHUSD' AND s.kind='entry' AND s.side IN ('long','short') AND s.at<=?
    ORDER BY s.at DESC,s.id DESC`,
      now - 86400000,
      now - 86400000,
      now,
      now - 86400000,
      now,
      now,
    )
    .filter((s) => allowed.has(cellKey(s)));
  const positions = links.flatMap((s) => (s.position !== null ? [s.position] : []));
  const orders = new Map<number, Receipt[]>();
  if (positions.length) {
    const rows = db.all<Receipt>(
      `
      SELECT o.id,o.position_id position,o.at,o.reason,o.qty,o.price,o.side,o.price_source source,o.quote_at quote,
        CASE WHEN NOT EXISTS (SELECT 1 FROM execution_accounting a WHERE a.source_order_id=o.id AND a.state!='complete') THEN o.fee END fee,
        e.source evidence
      FROM orders o JOIN positions p ON p.id=o.position_id AND p.scanner_id=o.scanner_id AND p.symbol=o.symbol AND p.bt=o.bt
      LEFT JOIN entry_fill_evidence e ON e.position_id=p.id AND e.order_id=o.id AND e.book=o.bt
        AND e.at=o.at AND e.price=o.price AND e.qty=o.qty
      WHERE o.position_id IN (${positions.map(() => '?').join(',')}) AND o.symbol='ETHUSD' AND o.bt=0
        AND o.reason<>'funding' AND o.at<=? ORDER BY o.at,o.id`,
      ...positions,
      now,
    );
    for (const row of rows) {
      const bucket = orders.get(row.position) ?? [];
      bucket.push(row);
      orders.set(row.position, bucket);
    }
  }
  const decisions = links.map((s) => reconcile(s, orders.get(s.position ?? -1) ?? []));
  // Later confirmations cannot influence or retrospectively support an earlier entry.
  const five = decisions.filter((d) => d.tf === '5m');
  for (const d of decisions)
    if (d.tf === '1m') {
      const earlier = five.find((f) => f.scanner === d.scanner && f.at < d.at && f.at >= d.at - 300000);
      if (earlier) d.context = { id: earlier.id, at: earlier.at, side: earlier.side };
    }
  return {
    decisions,
    scans: scans(
      db,
      cells.filter((c) => allowed.has(cellKey(c))),
      now,
    ),
  };
}
