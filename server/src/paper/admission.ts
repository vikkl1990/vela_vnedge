// Admission checks that need no engine state: what an order is, the levels it would hold at an
// executable price, and whether its size fits the desk's margin bounds. The engine's three
// admission paths (entry, resting limit fill, queued market fill) share them.
import { nativeGeometryError } from '../scanners/plotLifecycle.ts';
import type { ScanEvent, Side } from '../scanners/extractor.ts';
import type { PaperConfig } from '../config.ts';
import { resolveLevels, roundTick, type LevelResult, type sizeContracts } from './logic.ts';
import type { EntryContext, PendingEntry } from './engine.ts';

type Size = ReturnType<typeof sizeContracts>;

/** What the shared admission helpers need to know about an order's cell, whether it comes from a signal or a pending entry. */
export type OrderCell = Pick<
  EntryContext,
  'scannerId' | 'symbol' | 'tf' | 'market' | 'policy' | 'executionPlan' | 'sizeScale'
> & { score?: number; atr?: number };

/** True when the resolved levels are exactly the published stop and targets, on the right side of the price. */
export function intactNativeLevels(
  side: Side,
  price: number,
  stop: number | undefined,
  targets: number[],
  tick: number,
  resolved: LevelResult,
  requireTargets = true,
): boolean {
  const dir = side === 'long' ? 1 : -1;
  return (
    stop !== undefined &&
    dir * (price - stop) > 0 &&
    resolved.sl === roundTick(stop, tick) &&
    (!requireTargets || targets.length > 0) &&
    targets.length === resolved.tp.length &&
    targets.every((target, i) => dir * (target - price) > 0 && roundTick(target, tick) === resolved.tp[i])
  );
}

export function entryOrder(ev: ScanEvent, ctx: EntryContext): OrderCell {
  return {
    scannerId: ctx.scannerId,
    symbol: ctx.symbol,
    tf: ctx.tf,
    market: ctx.market,
    policy: ctx.policy,
    executionPlan: ctx.executionPlan,
    sizeScale: ctx.sizeScale,
    score: ev.score ?? ctx.scoreOverride,
    atr: ctx.atr,
  };
}

export function pendingOrder(pe: PendingEntry): OrderCell {
  return {
    scannerId: pe.scannerId,
    symbol: pe.symbol,
    tf: pe.tf,
    market: pe.market,
    policy: pe.policy,
    executionPlan: pe.executionPlan,
    sizeScale: pe.sizeScale,
    score: pe.score,
  };
}

/**
 * The levels an order would hold at an executable price: the scanner's geometry must be valid
 * at that price, resolve to a stop and targets, stay valid after tick rounding, and, where the
 * desk trades the scanner's own levels, be unchanged from what the scanner published.
 */
export function executableLevels(
  o: OrderCell,
  side: Side,
  price: number,
  geometry: { sl?: number; tp: number[] },
  published: { sl?: number; tp: number[] },
  atr: number | undefined,
  cfg: PaperConfig,
  feeAware: boolean,
):
  | { ok: false; error: string; stage: 'native' | 'resolve' | 'rounded' | 'intact' }
  | { ok: true; levels: LevelResult; scannerLevels: boolean; requiresTargets: boolean } {
  const source = o.executionPlan?.sourceScannerId ?? o.scannerId;
  const nativeError = nativeGeometryError(source, side, price, geometry.sl, geometry.tp);
  if (nativeError) return { ok: false, error: nativeError, stage: 'native' };
  const levels = resolveLevels(
    atr === undefined ? { side, price, ...geometry } : { side, price, ...geometry, atr },
    cfg,
    o.market.tickSize,
  );
  if ('error' in levels) return { ok: false, error: levels.error, stage: 'resolve' };
  const roundedError = nativeGeometryError(source, side, price, levels.sl, levels.tp);
  if (roundedError) return { ok: false, error: roundedError, stage: 'rounded' };
  const scannerLevels = feeAware || !!cfg.ethScannerPaper;
  const requiresTargets = feeAware || o.policy?.exitMode === 'levels';
  if (
    scannerLevels &&
    !intactNativeLevels(side, price, published.sl, published.tp, o.market.tickSize, levels, requiresTargets)
  )
    return {
      ok: false,
      error: 'executable price crossed or changed the scanner stop or targets',
      stage: 'intact',
    };
  return { ok: true, levels, scannerLevels, requiresTargets };
}

/** Why a size does not fit the ETH desk's margin bounds, or null when it does (or the desk has none). */
export function scannerMarginRefusal(
  cfg: PaperConfig,
  size: Size,
  price: number,
  contractValue: number,
): string | null {
  const bounds = cfg.ethScannerPaper;
  if (!bounds) return null;
  const used = (size.qty * price * contractValue) / size.marginLeverage;
  if (bounds.wholeContractBounds) {
    if (used > bounds.maxMarginUsd + 1e-8)
      return `contract size exceeds the $${bounds.maxMarginUsd} scanner maximum`;
    if (used >= bounds.minMarginUsd - 1e-8) return null;
  } else if (size.qty >= Math.floor((bounds.minMarginUsd * size.marginLeverage) / (price * contractValue))) {
    return null;
  }
  return size.laneLimit ?? `risk or available margin cannot fund the $${bounds.minMarginUsd} scanner minimum`;
}

/** A queued order never fills more than it reserved when it was admitted. */
export function capReserved(pe: PendingEntry, size: Size) {
  if (!pe.reservation || size.qty <= pe.reservation.qty) return size;
  const ratio = pe.reservation.qty / size.qty;
  return {
    ...size,
    qty: pe.reservation.qty,
    riskAmount: size.riskAmount * ratio,
    leverage: size.leverage * ratio,
  };
}

/** The size, notional, margin and risk a queued order holds until it fills. */
export function reservation(size: Size, price: number, cv: number): NonNullable<PendingEntry['reservation']> {
  const notional = size.qty * price * cv;
  return {
    qty: size.qty,
    notional,
    margin: notional / (size.marginLeverage || size.leverage || 1),
    riskAmount: size.riskAmount,
  };
}
