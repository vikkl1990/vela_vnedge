import type { Db } from '../db.ts';
import type { PendingEntry } from './engine.ts';
import { feeFor, notionalOf, type Position } from './logic.ts';
import type { SetupExitEvent } from './setupLifecycle.ts';
import { TF_SECONDS } from '../config.ts';

/** One-direction policy only. The regular entry coordinator orders ready candidates. Only a successful
 * reservation or open fill owns direction. No votes, signals or closing intents
 * release it. Reversals may replace their own position only. */
export function opposingEthOrder(
  open: Iterable<Position>,
  pending: Iterable<PendingEntry>,
  side: Position['side'],
  replacing?: number,
): string | undefined {
  for (const p of open)
    if (p.symbol === 'ETHUSD' && p.id !== replacing && p.side !== side && p.qtyOpen > 0)
      return `ETH portfolio conflict with open ${p.side} #${p.id} (${p.scannerId} ${p.tf})`;
  for (const p of pending)
    if (p.symbol === 'ETHUSD' && p.side !== side && p.reservation)
      return `ETH portfolio conflict with reserved ${p.side} #${p.id} (${p.scannerId} ${p.tf})`;
}

/** Derived from the durable book, including during rollback and restart. Fees
 * are a cash reservation, never a profitability gate or a ledger charge. */
export function ethWallet(
  open: Iterable<Position>,
  pending: Iterable<PendingEntry>,
  wallet: number,
  equity: number,
  replacing?: number,
) {
  let openMargin = 0,
    pendingMargin = 0,
    pendingFees = 0,
    openNotional = 0,
    pendingNotional = 0;
  let long = 0,
    short = 0;
  const held = new Map<number, { margin: number; notional: number }>();
  for (const p of open) {
    if (p.id === replacing) continue;
    const notional = notionalOf(p);
    const margin = notional / (p.marginLeverage || p.leverage);
    openMargin += margin;
    openNotional += notional;
    held.set(p.id, { margin, notional });
    if (p.side === 'long') long += notional;
    else short += notional;
  }
  for (const pe of pending) {
    const r = pe.reservation;
    if (!r) continue;
    // A queued replacement cannot fill concurrently with its parent. Reserve
    // the larger of the two while retaining the full incumbent until settlement.
    const parent = pe.replacingId === undefined ? undefined : held.get(pe.replacingId);
    if (parent) held.delete(pe.replacingId!);
    pendingMargin += Math.max(0, r.margin - (parent?.margin ?? 0));
    pendingNotional += Math.max(0, r.notional - (parent?.notional ?? 0));
    if (pe.policy) pendingFees += feeFor(r.notional, 1, 1, pe.policy.paper);
  }
  const available = Math.max(0, Math.min(wallet, equity) - openMargin - pendingMargin - pendingFees);
  return {
    wallet,
    openMargin,
    pendingMargin,
    pendingFees,
    available,
    long,
    short,
    gross: openNotional,
    net: long - short,
    committedNotional: openNotional + pendingNotional,
  };
}

/** Decision 365: an optional equal share of the wallet per scalping frame. The share is derived
 * from the same durable book as the wallet, so it survives rollback and restart, and it only ever
 * narrows what the whole wallet would allow. A frame over its share admits nothing until it drains. */
export function ethFrameLane(
  open: Iterable<Position>,
  pending: Iterable<PendingEntry>,
  wallet: number,
  equity: number,
  tf: string,
  frames: number,
  replacing?: number,
) {
  const cap = Math.max(0, Math.min(wallet, equity)) / frames;
  const lane = ethWallet(
    [...open].filter((p) => p.symbol === 'ETHUSD' && p.tf === tf),
    [...pending].filter((p) => p.symbol === 'ETHUSD' && p.tf === tf),
    cap,
    cap,
    replacing,
  );
  return {
    cap,
    committed: lane.openMargin + lane.pendingMargin + lane.pendingFees,
    available: lane.available,
  };
}

// This exact author revision sets posDir to zero and emits TP3 HIT, while
// publishing only SL at text entry. Other adapters' numbered
// milestones have no such guarantee. A new source requires a fresh review.
export function isEthTerminalTp3(
  db: Db,
  p: Position,
  at: number,
  target: number | null | undefined,
  event?: SetupExitEvent,
) {
  if (
    p.id !== target ||
    p.symbol !== 'ETHUSD' ||
    p.scannerId !== 'stealthtrail-supertrend-ml-pro' ||
    p.policy?.sourceHash !== '49238c844a5e' ||
    !p.policy.paper.ethScannerPaper ||
    p.policy.scannerId !== p.scannerId ||
    p.policy.tf !== p.tf ||
    p.policy.symbol !== p.symbol ||
    !p.signalId ||
    !event ||
    event.source !== 'alert' ||
    !Number.isSafeInteger(event.barTime) ||
    !/^(?:🎯 )?TP3(?: HIT)?$/i.test(event.label.trim())
  )
    return false;
  const interval = TF_SECONDS[p.tf] * 1000;
  const close = event.barTime + interval;
  if (!(interval > 0 && event.barTime % interval === 0 && close > p.entryAt && close <= at)) return false;
  // The text alert has no side. Resolve it from the latest actual scanner
  // setup as of the exit bar. Never attach an old alert to a replacement.
  const entry = db.get<{ id: number; position_id: number; side: string; bar_time: number }>(
    `SELECT id,position_id,side,bar_time FROM signals
       WHERE scanner_id=? AND symbol=? AND tf=? AND kind='entry' AND bar_time<=?
       ORDER BY bar_time DESC,id DESC LIMIT 1`,
    p.scannerId,
    p.symbol,
    p.tf,
    event.barTime,
  );
  return (
    entry?.id === p.signalId &&
    entry.position_id === p.id &&
    entry.side === p.side &&
    entry.bar_time < event.barTime
  );
}

// Cash headroom for the first opposite signal. Re-evaluate against the
// current gross book at both order admission and fill. A held position's
// margin is never released before its receipt. No synthetic reservation.
export function oppositeTicketRefusal(
  cfg: import('../config.ts').PaperConfig,
  side: Position['side'],
  committed: Set<Position['side']>,
  available: number,
  order: { qty: number; price: number; contractValue: number; leverage: number },
  oppositePrice: number,
): string | null {
  const b = cfg.ethScannerPaper;
  if (
    !b?.reserveOpposite ||
    !b.independentSides ||
    b.executionModel !== 'coordinated-depth-v1' ||
    !committed.has(side) ||
    committed.size !== 1
  )
    return null;
  const { qty, price, contractValue: cv, leverage } = order;
  if (
    ![available, qty, price, cv, leverage, oppositePrice, b.minLeverage, b.minMarginUsd].every(
      (n) => Number.isFinite(n) && n > 0,
    )
  )
    return 'margin reserve requires a fresh opposite quote';
  const units = Math.ceil((b.minMarginUsd * b.minLeverage) / (oppositePrice * cv) - 1e-9);
  const retained = (units * oppositePrice * cv) / b.minLeverage + feeFor(oppositePrice, units, cv, cfg);
  const charge = (qty * price * cv) / leverage + feeFor(price, qty, cv, cfg);
  if (!Number.isSafeInteger(units) || units < 1 || !Number.isFinite(retained + charge))
    return 'invalid margin reserve';
  return available + 1e-8 < charge + retained
    ? 'margin reserved for first ' + (side === 'short' ? 'long' : 'short') + ' ETH order'
    : null;
}
