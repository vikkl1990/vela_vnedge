// Read side of the Paper journal: stored rows to positions, and positions to the views, trades and orders the API reports.
// Moved out of engine.ts unchanged; nothing here opens, fills or closes a position.
import type { PaperConfig } from '../config.ts';
import {
  closingFeeWaived,
  computeStats,
  giveBackPct,
  notionalOf,
  rMultiple,
  unrealized,
  type Fill,
  type Position,
  type TradeStats,
} from './logic.ts';

export function fin(v: number | null): number | null {
  return v === null || !Number.isFinite(v) ? (v === Infinity ? 999 : null) : v;
}
function mapFin<T extends Record<string, any>>(o: T): T {
  for (const k of Object.keys(o)) o[k].profitFactor = fin(o[k].profitFactor);
  return o;
}

export interface TradeFilter {
  scanner?: string;
  symbol?: string;
  reason?: string;
  tf?: string;
  side?: string;
  from?: number;
  to?: number;
  group?: string;
  sector?: string;
}

export function rowToPosition(r: any): Position {
  const extra = safe(r.fills, { fills: [], legs: [] });
  return {
    executionPlan: extra.executionPlan,
    basket: extra.basket,
    id: r.id,
    status: r.status,
    scannerId: r.scanner_id,
    scannerName: r.scanner_name,
    symbol: r.symbol,
    tf: r.tf,
    side: r.side,
    qty: r.qty,
    qtyOpen: r.qty_open,
    contractValue: r.contract_value,
    entryPrice: r.entry_price,
    entryAt: r.entry_at,
    openedAt: extra.openedAt ?? r.entry_at,
    sl: r.sl,
    slOriginal: r.sl_original,
    tp: safe(r.tp, []),
    tpHit: safe(r.tp_hit, []),
    legs: extra.legs ?? [],
    leverage: extra.leverage ?? 0,
    marginLeverage: extra.marginLeverage ?? extra.leverage ?? 0,
    maintenanceMarginPct: extra.maintenanceMarginPct ?? undefined,
    liqPrice: extra.liqPrice ?? null,
    features: extra.features,
    mlProb: extra.mlProb ?? null,
    lastPriceBar: extra.lastPriceBar,
    peakR: r.peak_r ?? extra.peakR ?? undefined,
    peakAt: r.peak_at ?? undefined,
    worstR: r.worst_r ?? undefined,
    worstAt: r.worst_at ?? undefined,
    trailOff: extra.trailOff,
    trailArmedAt: extra.trailArmedAt,
    trailPeakR: extra.trailPeakR,
    trailPeakAt: extra.trailPeakAt,
    breakEven: Boolean(r.break_even),
    realizedPnl: r.realized_pnl,
    fees: r.fees,
    riskAmount: r.risk_amount,
    levelsSource: r.levels_source ?? 'script',
    exitAt: r.exit_at,
    exitPrice: r.exit_price,
    exitReason: r.exit_reason,
    signalId: r.signal_id,
    fills: extra.fills ?? [],
    bt: Boolean(r.bt),
    configFp: r.config_fp ?? undefined,
  };
}
export function safe(s: string, d: any) {
  try {
    return JSON.parse(s);
  } catch {
    return d;
  }
}

/**
 * `mark` is the last traded price the engine values the position at; `exchangeMark` is Delta's own
 * mark price, the reference an exchange liquidates against. They are different numbers and the UI
 * must not present one as the other.
 */
export function positionView(
  p: Position,
  mark?: number,
  exchangeMark?: number | null,
  cfg?: PaperConfig,
  now = Date.now(),
) {
  const m = mark ?? p.entryPrice;
  const offer = cfg?.scalperOffer;
  const openedAt = p.openedAt ?? p.entryAt;
  // Eligibility is advisory until each closing fill. Use the same frozen policy as fillExit.
  const scalperUntil =
    p.symbol === 'ETHUSD' && cfg?.ethScannerPaper && offer && closingFeeWaived(p, openedAt, 'manual', cfg)
      ? openedAt + (offer.majors.includes(p.symbol) ? offer.majorsMinutes : offer.othersMinutes) * 60_000
      : null;
  return {
    ...(scalperUntil !== null ? { scalperUntil } : {}),
    policyId: p.policy?.id ?? null,
    strategyId: p.policy?.strategyId ?? null,
    policyAdoptedAt: p.policy?.adoptedAt ?? null,
    basket: p.basket,
    id: p.id,
    scannerId: p.scannerId,
    scannerName: p.scannerName,
    symbol: p.symbol,
    tf: p.tf,
    side: p.side,
    qty: p.qty,
    qtyOpen: p.qtyOpen,
    contractValue: p.contractValue,
    entryPrice: p.entryPrice,
    entryAt: p.entryAt,
    sl: p.sl,
    slOriginal: p.slOriginal,
    tp: p.tp,
    tpHit: p.tpHit,
    breakEven: p.breakEven,
    markPrice: m,
    // contracts allocated to each target: a zero leg can never fill, so the UI must not imply it will
    legs: p.legs,
    peakR: p.peakR ?? null,
    unrealizedPnl: unrealized(p, m),
    realizedPnl: p.realizedPnl,
    fees: p.fees,
    riskAmount: p.riskAmount,
    rMultiple: p.riskAmount ? (p.realizedPnl - p.fees + unrealized(p, m)) / p.riskAmount : null,
    levelsSource: p.levelsSource,
    leverage: p.leverage,
    marginLeverage: p.marginLeverage,
    maintenanceMarginPct: p.maintenanceMarginPct ?? null,
    liqPrice: p.liqPrice,
    signalId: p.signalId,
    status: p.status,
    notional: p.qtyOpen * p.contractValue * m,
    notionalEntry: p.qty * p.contractValue * p.entryPrice,
    mlProb: p.mlProb ?? null,
    margin: (p.marginLeverage ?? p.leverage) > 0 ? notionalOf(p) / (p.marginLeverage ?? p.leverage) : null,
    exchangeMark: exchangeMark ?? null,
    protection: cfg
      ? {
          floorAtR: cfg.floorAtR ?? 0,
          floorKeepR: cfg.floorKeepR ?? 0,
          trailAfterR: cfg.trailAfterR ?? 0,
          trailAtrMult: cfg.trailAtrMult ?? 0,
          trailDistanceR: cfg.trailDistanceR || 1,
          keepPct:
            100 -
            giveBackPct(
              (p.trailArmedAt !== undefined ? p.trailPeakR : p.peakR) ?? 0,
              cfg,
              Math.max(0, now - ((p.trailArmedAt !== undefined ? p.trailPeakAt : p.peakAt) ?? now)) / 60_000,
            ),
          trailGiveBackPct: cfg.trailGiveBackPct ?? 0,
          trailSteps: cfg.trailSteps ?? [],
          trailStall: cfg.trailStall ?? null,
          peakR: (p.trailArmedAt !== undefined ? p.trailPeakR : p.peakR) ?? 0,
        }
      : null,
    funding: p.fills.filter((f) => f.reason === 'funding').reduce((n, f) => n + f.pnl, 0),
    grossTradingPnl:
      p.realizedPnl - p.fills.filter((f) => f.reason === 'funding').reduce((n, f) => n + f.pnl, 0),
  };
}

export function tradeOf(p: Position) {
  const net = p.realizedPnl - p.fees;
  return {
    funding: p.fills.filter((f) => f.reason === 'funding').reduce((n, f) => n + f.pnl, 0),
    grossTradingPnl:
      p.realizedPnl - p.fills.filter((f) => f.reason === 'funding').reduce((n, f) => n + f.pnl, 0),
    basket: p.basket,
    id: p.id,
    positionId: p.id,
    scannerId: p.scannerId,
    scannerName: p.scannerName,
    symbol: p.symbol,
    tf: p.tf,
    side: p.side,
    qty: p.qty,
    entryPrice: p.entryPrice,
    exitPrice: p.exitPrice,
    entryAt: p.entryAt,
    exitAt: p.exitAt,
    pnl: net,
    pnlPct: p.entryPrice ? (net / (p.entryPrice * p.qty * p.contractValue)) * 100 : 0,
    fees: p.fees,
    rMultiple: rMultiple(p),
    exitReason: p.exitReason,
    levelsSource: p.levelsSource,
    leverage: p.leverage,
    mlProb: p.mlProb ?? null,
    features: p.features,
    sl: p.slOriginal,
    tp: p.tp,
    tpHit: p.tpHit,
    fills: p.fills,
    signalId: p.signalId,
    peakR: p.peakR ?? null,
    worstR: p.worstR ?? null,
    peakAt: p.peakAt ?? null,
    riskAmount: p.riskAmount,
    configFp: p.configFp ?? null,
  };
}

/** Order side of a fill: entries trade with the position, exits against it; a funding charge is `pay` or `receive`. */
export function fillSide(p: Position, f: Fill): 'buy' | 'sell' | 'pay' | 'receive' {
  if (f.reason === 'funding') return f.pnl < 0 ? 'pay' : 'receive';
  return f.reason === 'entry' ? (p.side === 'long' ? 'buy' : 'sell') : p.side === 'long' ? 'sell' : 'buy';
}

export function orderOf(p: Position, f: Fill) {
  return {
    ...(f.planEventId ? { planEventId: f.planEventId } : {}),
    at: f.at,
    positionId: p.id,
    scannerId: p.scannerId,
    symbol: p.symbol,
    side: fillSide(p, f),
    qty: f.qty,
    price: f.price,
    fee: f.fee,
    reason: f.reason,
    pnl: f.pnl,
  };
}

/** Closed positions grouped by scanner id, in journal order. */
export function groupByScanner(closed: Position[]): Map<string, Position[]> {
  const m = new Map<string, Position[]>();
  for (const p of closed) {
    const l = m.get(p.scannerId);
    if (l) l.push(p);
    else m.set(p.scannerId, [p]);
  }
  return m;
}

/**
 * One book's totals and groupings. closed = the journal (what the Trades page sums); open = every
 * open position's banked legs, fees and mark. equity = initial + closedPnl + openPnl, so no figure
 * on the Overview can disagree with another.
 */
export function bookStats(
  closed: Position[],
  open: Position[],
  markOf: (p: Position) => number,
  initial: number,
) {
  const byScanner: Record<string, TradeStats & { open: number; unrealized: number }> = {};
  const bySymbol: Record<string, { trades: number; pnl: number }> = {};
  const grouped = new Map<string, { closed: Position[]; open: number; unrealized: number }>();
  const group = (id: string) => {
    let row = grouped.get(id);
    if (!row) {
      row = { closed: [], open: 0, unrealized: 0 };
      grouped.set(id, row);
    }
    return row;
  };
  for (const p of closed) group(p.scannerId).closed.push(p);
  for (const p of open) {
    const row = group(p.scannerId);
    row.open++;
    row.unrealized += unrealized(p, markOf(p));
  }
  for (const [id, row] of grouped) {
    const s = computeStats(row.closed, initial) as any;
    s.open = row.open;
    s.unrealized = row.unrealized;
    byScanner[id] = s;
  }
  for (const p of closed) {
    const b = bySymbol[p.symbol] ?? (bySymbol[p.symbol] = { trades: 0, pnl: 0 });
    b.trades++;
    b.pnl += p.realizedPnl - p.fees;
  }
  return {
    totals: computeStats(closed, initial),
    byScanner: mapFin(byScanner),
    bySymbol,
    closedPnl: closed.reduce((a, p) => a + p.realizedPnl - p.fees, 0),
    openPnl: open.reduce((a, p) => a + p.realizedPnl - p.fees + unrealized(p, markOf(p)), 0),
    openFees: open.reduce((a, p) => a + p.fees, 0),
  };
}

/** One scanner's closed-trade statistics with its open count and return on the book's starting equity. */
export function scannerStatsOf(closed: Position[], open: number, initial: number) {
  const s: any = computeStats(closed, initial);
  s.profitFactor = fin(s.profitFactor);
  s.open = open;
  s.pnlPct = initial ? (s.pnl / initial) * 100 : 0;
  return s;
}

/** A scanner's equity curve derived from its closed trades, net of fees. */
export function scannerEquityCurve(closed: Position[], now: number, limit: number) {
  let eq = 0;
  const out = [{ at: closed[0]?.entryAt ?? now, equity: 0, realized: 0, unrealized: 0 }];
  for (const p of closed) {
    eq += p.realizedPnl - p.fees;
    out.push({ at: p.exitAt!, equity: eq, realized: eq, unrealized: 0 });
  }
  return out.slice(-limit);
}
