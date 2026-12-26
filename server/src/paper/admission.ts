// Admission checks that need no engine state: what an order is, the levels it would hold at an
// executable price, and whether its size fits the desk's margin bounds. The engine's three
// admission paths (entry, resting limit fill, queued market fill) share them.
import { nativeGeometryError } from '../scanners/plotLifecycle.ts';
import type { ScanEvent, Side } from '../scanners/extractor.ts';
import type { PaperConfig } from '../config.ts';
import { resolveLevels, roundTick, type LevelResult, type sizeContracts } from './logic.ts';
import type { EntryContext, PaperEngine, PendingEntry } from './engine.ts';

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

/**
 * What the checks below may read from the engine: the risk manager, the funding rule, and the
 * engine's own sizing, opposite-side headroom, depth and wait decisions. Nothing here changes a
 * position; a research tool can supply its own view.
 */
export interface AdmissionEnv {
  readonly risk: PaperEngine['risk'];
  readonly fundingEntryBlock: PaperEngine['fundingEntryBlock'];
  size: PaperEngine['size'];
  oppositeHeadroom: PaperEngine['oppositeHeadroom'];
  depthRefusal: PaperEngine['depthRefusal'];
  waitForEntryDepth: PaperEngine['waitForEntryDepth'];
}

/** The portfolio risk gate for an order at this price; undefined when no risk manager is attached. */
export function orderRisk(
  env: AdmissionEnv,
  o: OrderCell,
  side: Side,
  price: number,
  sl: number,
  at: number,
  cfg: PaperConfig,
  replacing: number | undefined,
) {
  return env.risk?.gate({
    scannerId: o.scannerId,
    symbol: o.symbol,
    tf: o.tf,
    side,
    price,
    sl,
    atr: o.atr,
    at,
    ...(cfg.ethScannerPaper?.skipAtrAndChop ? { skipAtrAndChop: true } : {}),
    replacing,
  });
}

/** Size an order for its cell at this price and stop. */
export function orderSize(
  env: AdmissionEnv,
  o: OrderCell,
  price: number,
  sl: number,
  at: number,
  leverageMult: number,
  replacing: number | undefined,
  quote: { maker?: boolean; quoted?: boolean },
) {
  return env.size(
    price,
    sl,
    o.market,
    o.score,
    leverageMult,
    replacing,
    {
      scannerId: o.scannerId,
      symbol: o.symbol,
      tf: o.tf,
      at,
      policy: o.policy,
      executionPlan: o.executionPlan,
    },
    quote,
    o.sizeScale,
  );
}

/** The funding rule, then the portfolio exposure cap, for a sized order. Null when both allow it. */
export function orderFundingExposure(
  env: AdmissionEnv,
  o: OrderCell,
  side: Side,
  price: number,
  at: number,
  size: { qty: number; riskAmount: number },
  replacing: number | undefined,
): string | null {
  const notional = size.qty * o.market.contractValue * price;
  const fundingBlock = env.fundingEntryBlock?.(o.symbol, side, o.tf, notional, size.riskAmount, at);
  if (fundingBlock) return fundingBlock;
  const x = env.risk?.exposureCheck({ symbol: o.symbol, side, tf: o.tf, notional, replacing });
  return x ? `risk ${x}` : null;
}

/**
 * Whether a sized order can be funded and filled now: a fresh depth price where the desk requires
 * one, margin and opposite-side headroom, the depth it would consume, then funding and exposure.
 * `mayWait` marks a block that fresh depth could lift, which a queued order may wait out.
 */
export function orderCapacity(
  env: AdmissionEnv,
  o: OrderCell,
  cfg: PaperConfig,
  side: Side,
  price: number,
  sl: number,
  at: number,
  size: Size,
  opts: {
    needsDepthPrice: boolean;
    margin: boolean;
    resting: boolean;
    depthCell: Parameters<AdmissionEnv['depthRefusal']>[8];
    evidence: Parameters<AdmissionEnv['depthRefusal']>[9];
    replacing: number | undefined;
  },
): { reason: string; mayWait: boolean } | null {
  if (opts.needsDepthPrice) return { reason: 'fresh execution depth unavailable', mayWait: true };
  if (opts.margin) {
    const marginBlock = scannerMarginRefusal(cfg, size, price, o.market.contractValue);
    if (marginBlock) return { reason: marginBlock, mayWait: false };
    const reserveBlock = env.oppositeHeadroom(cfg, side, size, price, o.market.contractValue, at);
    if (reserveBlock) return { reason: reserveBlock, mayWait: false };
  }
  const depthBlock = env.depthRefusal(
    o.symbol,
    size.qty,
    o.market.contractValue,
    price,
    sl,
    cfg,
    at,
    opts.resting,
    opts.depthCell,
    opts.evidence,
  );
  if (depthBlock) return { reason: depthBlock, mayWait: true };
  const exposureBlock = orderFundingExposure(env, o, side, price, at, size, opts.replacing);
  return exposureBlock ? { reason: exposureBlock, mayWait: false } : null;
}

/** A queued order blocked only by depth stays queued while it may; anything else cancels it. */
export function waitOrCancel(
  env: AdmissionEnv,
  pe: PendingEntry,
  block: { reason: string; mayWait: boolean },
  at: number,
  cancel: (reason: string) => null,
): null {
  return block.mayWait && env.waitForEntryDepth(pe, block.reason, at) ? null : cancel(block.reason);
}
