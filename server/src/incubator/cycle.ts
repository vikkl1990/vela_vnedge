import { scannerPairs } from '../scanners/allocation.ts';
import { shadowCapacity, selectAdmissions } from './capacity.ts';
import { rotateIdleCells } from './rotation.ts';
import { admissionEvidence } from './evidencePriority.ts';
import { admissionCostPct, type EntryExecution } from '../paper/costs.ts';
/**
 * One incubator cycle, and the owner's approve/reject actions. Shared by the daily job and the API.
 */
import { paperOnlyCell, type AppConfig, type IncubatorConfig, type ScannerConfig } from '../config.ts';
import type { ScanEvent } from '../scanners/extractor.ts';
import { IncubatorStore, type PairRow, type Stage } from './store.ts';
import {
  cohortStats,
  cohortVerdict,
  deliveryVerdict,
  demoteVerdict,
  gateVerdict,
  overlapPct,
  pairStats,
  screenScore,
  thinMarketRefusal,
  type CohortStats,
} from './gate.ts';

export interface ScreenResult {
  reason?: string;
  pass: boolean;
  at: number;
  trades: number;
  profitFactor: number;
  netPnl: number;
  netAtStress: number;
  windowsUp: number;
  winRatePct: number;
  avgR: number;
  bars: number;
  days: number;
  /** R per trade in the first and second half of the screen history (decision 55). */
  avgR1?: number;
  avgR2?: number;
  /** The holdout (decision 88): the last share of the history, judged only after the pass was decided on the rest. */
  holdoutTrades?: number;
  holdoutAvgR?: number;
  holdoutPf?: number;
  holdoutPass?: boolean;
  /** Entry signals per training bar (decision 88); holdout entries and bars are excluded. */
  entryDensity?: number;
  /** Decision 114: the same history under exit mode `script` — the strategy's own exits — beside the fleet's exits above. */
  scriptExit?: { trades: number; avgR: number; avgR1: number; avgR2: number; sumR: number };
  /** Decision 134: set on screens whose entries were filled at the signal bar's close; a strategy screen without it was flattered and must be re-run. */
  fill?: 'close';
  /**
   * Decision 201: what this screen measured — the patched source's hash, the reading contract's, the simulation version
   * and the trading policy's (entry model, exits, gates). A screen without it predates decision 201 and is shown as legacy.
   */
  provenance?: { source: string | null; reading: string; sim: number; policy: string };
}

// ---- decision 114: a strategy cohort judged on its own exits ----
export interface VariantResult {
  trades: number;
  avgR: number;
  positiveHalves: boolean;
  marketsBetter: number;
  marketsWorse: number;
  markets: number;
}
export interface StrategyComparison {
  preferred: 'script' | 'both';
  reason: string;
  script: VariantResult;
  both: VariantResult;
}

/**
 * Prefer the strategy's own exits only when they beat the fleet's on the cell yardstick used everywhere else:
 * higher R per trade, positive in both halves, and not worse on a majority of the markets screened.
 */
export function preferScript(script: VariantResult, both: VariantResult): StrategyComparison {
  const prefer =
    script.trades > 0 &&
    script.avgR > both.avgR &&
    script.positiveHalves &&
    script.marketsWorse <= script.marketsBetter;
  const reason = prefer
    ? `own exits ${fmtR(script.avgR)} over ${script.trades} trades (both halves positive, better on ${script.marketsBetter} of ${script.markets} markets) beat the fleet's ${fmtR(both.avgR)}: exit mode script`
    : `own exits ${fmtR(script.avgR)} do not beat the fleet's ${fmtR(both.avgR)} (${script.positiveHalves ? 'both halves positive' : 'a losing half'}, better on ${script.marketsBetter}, worse on ${script.marketsWorse} of ${script.markets} markets): keep exit mode both`;
  return { preferred: prefer ? 'script' : 'both', reason, script, both };
}
const fmtR = (r: number) => `${r >= 0 ? '+' : '−'}${Math.abs(r).toFixed(2)}R`;

/** The comparison for a cohort from its members' screens; null when no member was screened under both modes. */
export function cohortComparison(screens: Array<ScreenResult | null | undefined>): StrategyComparison | null {
  const pairs = screens.filter(
    (s): s is ScreenResult & { scriptExit: NonNullable<ScreenResult['scriptExit']> } =>
      !!s && !!s.scriptExit && s.trades > 0,
  );
  if (!pairs.length) return null;
  const agg = (
    pick: (s: (typeof pairs)[number]) => { trades: number; avgR: number; avgR1: number; avgR2: number },
  ) => {
    const t = pairs.reduce((a, s) => a + pick(s).trades, 0);
    const w = (f: (x: ReturnType<typeof pick>) => number) =>
      t ? pairs.reduce((a, s) => a + f(pick(s)) * pick(s).trades, 0) / t : 0;
    return { trades: t, avgR: w((x) => x.avgR), avgR1: w((x) => x.avgR1), avgR2: w((x) => x.avgR2) };
  };
  const sc = agg((s) => s.scriptExit),
    bo = agg((s) => ({ trades: s.trades, avgR: s.avgR, avgR1: s.avgR1 ?? 0, avgR2: s.avgR2 ?? 0 }));
  const better = pairs.filter((s) => s.scriptExit.avgR > s.avgR + 0.02).length,
    worse = pairs.filter((s) => s.scriptExit.avgR < s.avgR - 0.02).length;
  const v = (x: typeof sc, b: number, w: number): VariantResult => ({
    trades: x.trades,
    avgR: x.avgR,
    positiveHalves: x.avgR1 > 0 && x.avgR2 > 0,
    marketsBetter: b,
    marketsWorse: w,
    markets: pairs.length,
  });
  return preferScript(v(sc, better, worse), v(bo, worse, better));
}

export const MAX_ENTRY_DENSITY = 0.1;

export interface ScreenTrade {
  entryAt: number;
  pnl: number;
  rMultiple?: number;
}

/** Shared signal-screen entry point: retain times so holdout entries cannot affect training density. */
export function screenSignals(
  trades: ScreenTrade[],
  stressed: ScreenTrade[],
  bars: Array<{ time: number }>,
  inc: IncubatorConfig,
  events: readonly Pick<ScanEvent, 'kind' | 'barTime'>[],
  now = Date.now(),
): ScreenResult {
  return screenVerdict(
    trades,
    stressed,
    bars,
    inc,
    now,
    events.filter((e) => e.kind === 'entry').map((e) => e.barTime),
  );
}

/**
 * The screen's verdict on one cell (decision 88). The pass thresholds — trades, profit factor, windows up,
 * net at stress, both halves — are judged on the TRAINING part of the history (the first 1 − holdoutShare).
 * The holdout, never consulted for that judgement, must then be positive on its own: that is the only part
 * of the number that was not used to pick the cell.
 */
export function screenVerdict(
  trades: ScreenTrade[],
  stressed: ScreenTrade[],
  bars: Array<{ time: number }>,
  inc: IncubatorConfig,
  now = Date.now(),
  entries?: number | readonly number[],
): ScreenResult {
  const t0 = bars[0].time,
    t1 = bars[bars.length - 1].time;
  const share = inc.screen.requireHoldout === false ? 0 : (inc.screen.holdoutShare ?? 0.3);
  const cut = share > 0 ? bars[Math.max(1, Math.floor(bars.length * (1 - share)))].time : t1 + 1;
  const train = trades.filter((t) => t.entryAt < cut),
    hold = trades.filter((t) => t.entryAt >= cut);
  const trainStressed = stressed.filter((t) => t.entryAt < cut);
  const stats = (ts: ScreenTrade[]) => {
    const gp = ts.filter((t) => t.pnl > 0).reduce((a, t) => a + t.pnl, 0),
      gl = -ts.filter((t) => t.pnl <= 0).reduce((a, t) => a + t.pnl, 0);
    return {
      gp,
      gl,
      pf: gl > 0 ? gp / gl : gp > 0 ? 99 : 0,
      avgR: ts.length ? ts.reduce((a, t) => a + (t.rMultiple ?? 0), 0) / ts.length : 0,
    };
  };
  const tr = stats(train);
  const span = (cut - t0) / 8;
  const w = new Array(8).fill(0);
  for (const t of train) w[Math.min(7, Math.max(0, Math.floor((t.entryAt - t0) / span)))] += t.pnl;
  const split = bars[Math.floor((bars.length * (1 - share)) / 2)].time;
  const h1 = train.filter((t) => t.entryAt < split),
    h2 = train.filter((t) => t.entryAt >= split);
  const r: ScreenResult = {
    pass: false,
    at: now,
    trades: train.length,
    profitFactor: tr.pf,
    netPnl: tr.gp - tr.gl,
    netAtStress: trainStressed.reduce((a, t) => a + t.pnl, 0),
    windowsUp: w.filter((x) => x > 0).length,
    winRatePct: train.length ? (train.filter((t) => t.pnl > 0).length / train.length) * 100 : 0,
    avgR: tr.avgR,
    bars: bars.length,
    days: (t1 - t0) / 86_400_000,
    avgR1: h1.length ? h1.reduce((a, t) => a + (t.rMultiple ?? 0), 0) / h1.length : 0,
    avgR2: h2.length ? h2.reduce((a, t) => a + (t.rMultiple ?? 0), 0) / h2.length : 0,
  };
  const halvesOk =
    inc.screen.requireBothHalves === false ||
    (h1.length > 0 && h2.length > 0 && r.avgR1! > 0 && r.avgR2! > 0);
  r.pass =
    r.trades >= inc.screen.minTrades &&
    r.profitFactor >= inc.screen.minProfitFactor &&
    r.windowsUp >= inc.screen.minWindowsUp &&
    r.netAtStress > 0 &&
    halvesOk;
  if (entries !== undefined && bars.length) {
    const trainBars = share > 0 ? Math.max(1, bars.filter((b) => b.time < cut).length) : bars.length;
    const entryCount = typeof entries === 'number' ? entries : entries.filter((t) => t < cut).length;
    r.entryDensity = entryCount / trainBars;
    if (r.entryDensity > MAX_ENTRY_DENSITY) r.pass = false;
  }
  if (share > 0) {
    const ho = stats(hold);
    r.holdoutTrades = hold.length;
    r.holdoutAvgR = ho.avgR;
    r.holdoutPf = ho.pf;
    r.holdoutPass = hold.length >= (inc.screen.minHoldoutTrades ?? 8) && ho.avgR > 0 && ho.pf >= 1;
    if (r.pass && !r.holdoutPass) r.pass = false;
  }
  return r;
}

type PairKey = { scannerId: string; symbol: string; tf: string };

/**
 * Decision 115: on a fast timeframe a market is only worth screening when its bars are big enough for the
 * fallback stop to clear the cost rule — otherwise every signal the cell ever produces is refused as "stop too
 * tight". The market gate reads ATR on 15m; ATR scales roughly with the square root of the bar, so 5m needs
 * √3 times the 15m reading. Returns the 15m ATR% the market needs, or null when nothing is known.
 */
export const TF_ATR_SCALE: Record<string, number> = {
  '1m': 3.9,
  '3m': 2.2,
  '5m': 1.73,
  '15m': 1,
  '30m': 0.71,
  '1h': 0.5,
  '2h': 0.35,
  '4h': 0.25,
};
export function atrNeededPct(
  bookCostPct: number | null | undefined,
  tf: string,
  paper: {
    minRiskFeeRatio?: number;
    fallbackAtrSl: number;
    feeRatePct: number;
    makerFeeRatePct?: number;
    feeTaxPct?: number;
  },
  execution: EntryExecution = {},
): number | null {
  const ratio = paper.minRiskFeeRatio ?? 0;
  if (!(ratio > 0) || !(paper.fallbackAtrSl > 0)) return null;
  const crossing = Math.max(0, (bookCostPct ?? admissionCostPct(paper)) - admissionCostPct(paper));
  const cost = admissionCostPct(paper, crossing, execution);
  return ((cost * ratio) / paper.fallbackAtrSl) * (TF_ATR_SCALE[tf] ?? 1);
}
export function tooQuietForTf(
  atrPct: number | null | undefined,
  bookCostPct: number | null | undefined,
  tf: string,
  paper: Parameters<typeof atrNeededPct>[2],
  execution: EntryExecution = {},
): string | null {
  const need = atrNeededPct(bookCostPct, tf, paper, execution);
  if (need === null || atrPct === null || atrPct === undefined) return null;
  return atrPct < need
    ? `too quiet for ${tf}: 15m ATR ${atrPct.toFixed(2)}% < ${need.toFixed(2)}% needed for a ${paper.fallbackAtrSl}×ATR stop to cover ${paper.minRiskFeeRatio}× the round trip`
    : null;
}
const DAY = 86400_000;

/** The gate for one timeframe: a 4h pair cannot produce in 45 days what a 15m pair produces in 8. */
export const gateFor = (inc: IncubatorConfig, tf: string) => ({
  ...inc.gate,
  maxDays: inc.gate.maxDaysByTf?.[tf] ?? inc.gate.maxDays,
  minTrades: inc.gate.minTradesByTf?.[tf] ?? inc.gate.minTrades,
  minDays: inc.gate.minDaysByTf?.[tf] ?? inc.gate.minDays,
});
/** How many markets one scanner is admitted on at this timeframe. */

/** The live fleet as the config describes it: enabled, not hidden, one row per scanner × market. */
/** The screen's timeframe for a given night (decision 106): the list rotates day by day, so with 7 slices and 3 timeframes every (slice, timeframe) comes round once in 21 nights. */
export function screenTf(inc: AppConfig['incubator'], now = Date.now()): string {
  const tfs = inc.tfs?.length ? inc.tfs : [inc.tf];
  return tfs[Math.floor(now / DAY) % tfs.length];
}

/** Live cells on this market and for this scanner, against the diversity caps (decision 106). */
export function diversityRefusal(cfg: AppConfig, scannerId: string, symbol: string): string | null {
  if (cfg.incubator.promote.countLimitsEnabled === false) return null;
  const inc = cfg.incubator;
  const live = livePairs(cfg);
  const perMarket = inc.promote.maxPerMarket ?? Infinity,
    perScanner = inc.promote.maxPerScanner ?? Infinity;
  const onMarket = live.filter((p) => p.symbol === symbol).length,
    forScanner = live.filter((p) => p.scannerId === scannerId).length;
  if (onMarket >= perMarket)
    return `${symbol} already has ${onMarket} live cell${onMarket === 1 ? '' : 's'} (cap ${perMarket}): the fleet spreads across markets`;
  if (forScanner >= perScanner)
    return `${scannerId} already has ${forScanner} live cells (cap ${perScanner}): the fleet spreads across scanners`;
  return null;
}

export function livePairs(cfg: AppConfig): PairKey[] {
  return Object.entries(cfg.scanners)
    .filter(([, v]) => v.enabled && !v.hidden)
    .flatMap(([id, v]) => scannerPairs(v, cfg.timeframes).map((p) => ({ scannerId: id, ...p })));
}

/** Make the incubator's `live` rows match the config: the config is the record of what trades. */
export function syncLive(
  store: IncubatorStore,
  cfg: AppConfig,
  now = Date.now(),
): { added: number; removed: number } {
  const want = new Map(livePairs(cfg).map((p) => [`${p.scannerId}|${p.symbol}|${p.tf}`, p]));
  let added = 0,
    removed = 0;
  for (const p of want.values()) {
    const cur = store.find(p.scannerId, p.symbol, p.tf);
    if (!cur || (cur.stage !== 'live' && cur.stage !== 'demote_proposed')) {
      store.move(p, 'live', 'config', null, 'in the live fleet', now);
      added++;
    }
  }
  for (const r of store.list(['live', 'demote_proposed'])) {
    if (!want.has(`${r.scannerId}|${r.symbol}|${r.tf}`)) {
      store.move(r, 'retired', 'config', null, 'removed from the live fleet', now);
      removed++;
    }
  }
  return { added, removed };
}

/** Record one screen result. Only passing results create candidates; the table stays small. */
export function recordScreen(
  store: IncubatorStore,
  p: PairKey,
  res: ScreenResult,
  inc: IncubatorConfig,
  now = Date.now(),
): 'new' | 'updated' | 'cooldown' | 'skipped' {
  const cur = store.find(p.scannerId, p.symbol, p.tf);
  if (!cur) {
    if (!res.pass) return 'skipped';
    const row = store.move(p, 'candidate', 'screen', res, null, now);
    store.setScreen(row.id, res, now);
    return 'new';
  }
  if (cur.stage === 'retired') {
    if (now - cur.since < inc.cooldownDays * DAY) return 'cooldown';
    if (!res.pass) return 'skipped';
    const row = store.move(p, 'candidate', 'screen', res, 'back after cooldown', now);
    store.setScreen(row.id, res, now);
    return 'new';
  }
  store.setScreen(cur.id, res, now);
  return 'updated';
}

export interface CycleReport {
  proposed: string[];
  retired: string[];
  brewing: number;
  demoteProposed: string[];
  admitted: string[];
  free: number;
}
const name = (r: PairKey) => `${r.scannerId} ${r.symbol} ${r.tf}`;

/** Judge every shadow and live pair, then fill free shadow slots with the best recent candidates. */
/** Why the account could not trade this market today, or null when the gate allows it or has not judged it. */
function marketRefusal(
  markets: Map<string, { allowed: boolean; reasons: string[]; turnoverUsd?: number | null; stale?: boolean }>,
  symbol: string,
  minTurnoverUsd?: number,
): string | null {
  const m = markets.get(symbol);
  // decision 109: a market the gate has verdicts for but none on this symbol is outside its universe — below the turnover floor or unlisted — and is out, not unknown
  if (!m) return markets.size ? `the market gate does not judge ${symbol} today: outside its universe` : null;
  if (m.stale) return `the market gate's verdict on ${symbol} is stale (no refresh for over three hours)`;
  if (!m.allowed) return `the market gate refuses ${symbol} today: ${m.reasons.join('; ') || 'not allowed'}`;
  // decision 177: a fleet slot is not spent on a market where the fills will not exist
  const thin = thinMarketRefusal(minTurnoverUsd, m.turnoverUsd ?? null);
  return thin ? `${symbol} is ${thin}` : null;
}

/** Current allocation health, shared by the judge and demotion approval. Mutates only the supplied clock map. */
function liveAssessment(
  store: IncubatorStore,
  cfg: AppConfig,
  r: PairRow,
  now: number,
  out: Record<string, number>,
) {
  const inc = cfg.incubator,
    markets = store.marketsToday(now),
    outDays = inc.demote.marketOutDays ?? 0;
  const trades = store.trades(r.scannerId, r.symbol, r.tf, 0).filter((t) => t.entryAt >= r.since);
  const d = demoteVerdict(trades, inc.demote);
  // decision 106: a live cell that has not traded for `silentDays` holds a fleet slot and does nothing
  // decision 179: the cap follows the timeframe, as the shadow stale cap does (decision 108)
  const silentDays = inc.demote.silentDaysByTf?.[r.tf] ?? inc.demote.silentDays ?? 0;
  const lastEntry = store.lastAccountEntryAt(r.scannerId, r.symbol, r.tf, r.since);
  const lastAt = Math.max(r.since, lastEntry ?? 0);
  const holding = store.accountHolds(r.scannerId, r.symbol, r.tf);
  const silent = !holding && silentDays > 0 && now - lastAt > silentDays * DAY;
  const key = `${r.scannerId}|${r.symbol}|${r.tf}`;
  // Existing allocations are judged on execution eligibility, not the stricter promotion turnover floor.
  // Unknown data blocks entries at the risk gate but is not evidence of persistently poor execution.
  const market = markets.get(r.symbol);
  const knownRefusal =
    market && !market.stale && !market.allowed && market.reasons.some((x) => !x.startsWith('unavailable:'));
  const why = knownRefusal ? marketRefusal(markets, r.symbol) : null;
  if (why) out[key] ??= now;
  else delete out[key];
  const outFor = why ? (now - out[key]) / DAY : 0;
  const marketOut = outDays > 0 && why !== null && outFor >= outDays;
  // decision 112: a cell whose stops cannot cover the cost rule on its market will never trade; it gives its slot back
  // decision 171: judged on the pair's own live period, and only once that period is a full window long. Counting
  // the 14 days before promotion read the shadow mirror's refusals (decision 116) and demoted a pair within hours.
  const csN = inc.demote.costStarvedRefusals ?? 0,
    csDays = inc.demote.costStarvedDays ?? 14;
  const liveLongEnough = now - r.since >= csDays * DAY;
  const funnel =
    csN > 0 && liveLongEnough
      ? store.signalFunnel(r.scannerId, r.symbol, r.tf, Math.max(r.since, now - csDays * DAY))
      : null;
  const costStarved =
    funnel !== null &&
    funnel.cost >= csN &&
    funnel.opened === 0 &&
    (lastEntry === null || lastEntry < Math.max(r.since, now - csDays * DAY)) &&
    !holding;
  const reason = marketOut
    ? `market out: ${why} — ${Math.round(outFor)} days in a row (cap ${outDays})`
    : costStarved
      ? `cost-starved: ${funnel!.cost} of ${funnel!.entries} signals refused by the cost rule and none opened in ${csDays} days`
      : silent
        ? `silent: no account trade in ${Math.round((now - lastAt) / DAY)} days (cap ${silentDays})`
        : d.stats.trades < inc.demote.minTrades
          ? `${d.reason}; collecting evidence (need ${inc.demote.minTrades} closes for performance demotion)`
          : d.reason;
  const demote = d.demote || silent || marketOut || costStarved;
  return {
    at: now,
    stats: d.stats,
    reason,
    reasons: [reason],
    decision: demote ? 'demote' : 'keep',
    marketOutDays: why ? outFor : 0,
  };
}

/** `needsRescreen`: scanners whose screens from before decision 134 cannot be trusted (strategy scripts); their candidates wait for a fresh screen. */
export interface EvaluateOptions {
  needsRescreen?: (scannerId: string) => boolean;
  /** Decision 195: why a scanner cannot run (not in the library, source unavailable, incompatible); null when it can. */
  unavailable?: (scannerId: string) => string | null;
}
/** Decision 200: a failed re-screen retires a shadow pair only once its own record has this many trades and is not positive. */
export const RESCREEN_RETIRE_MIN_TRADES = 3;

/** Synchronous CLI/tests and cooperative runtime execute the same evidence rules. */
export function evaluate(
  store: IncubatorStore,
  cfg: AppConfig,
  now = Date.now(),
  opts: EvaluateOptions = {},
): CycleReport {
  const work = evaluateSteps(store, cfg, now, opts);
  let step = work.next();
  while (!step.done) step = work.next();
  return step.value;
}
/** Yield between cells so a full review cannot freeze quotes, exits and replay clocks.
 * A config change aborts before the next step; promotion is still rechecked separately. */
export async function evaluateCooperative(
  store: IncubatorStore,
  cfg: AppConfig,
  now = Date.now(),
  opts: EvaluateOptions = {},
  isCurrent = () => true,
): Promise<CycleReport> {
  const work = evaluateSteps(store, cfg, now, opts);
  let deadline = performance.now() + 10;
  for (;;) {
    if (!isCurrent()) throw Error('Evidence review configuration changed; retry with current policy');
    const step = work.next();
    if (step.done) return step.value;
    if (performance.now() >= deadline) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      deadline = performance.now() + 10;
    }
  }
}

function* evaluateSteps(
  store: IncubatorStore,
  cfg: AppConfig,
  now = Date.now(),
  opts: EvaluateOptions = {},
): Generator<void, CycleReport> {
  const inc = cfg.incubator;
  const trials = promotionTrials(store, inc);
  const rep: CycleReport = {
    proposed: [],
    retired: [],
    brewing: 0,
    demoteProposed: [],
    admitted: [],
    free: 0,
  };
  // decision 195: a shadow, proposed or tracked pair whose scanner cannot run never trades; it held its slot while its
  // stage said otherwise. It is retired with the library's reason, and returns through the screen if the script does.
  {
    for (const r of store.list(['shadow', 'proposed', 'tracked'])) {
      yield;
      if (store.get(r.id)?.stage !== r.stage) continue;
      const library = opts.unavailable?.(r.scannerId);
      const quarantine = store.quarantineReason(r.scannerId);
      const why0 = library ?? (quarantine ? `quarantined: ${quarantine}` : null);
      // A quarantine pauses a watch subscription; it owns no formal slot.
      // Open account/shadow orders retain their allocation and exit handling.
      if (!why0 || (r.stage === 'tracked' && !library) || store.rotationHolds(r)) continue;
      const why = `scanner unavailable: ${why0}`;
      store.move(r, 'retired', 'library', { reasons: [why] }, why, now);
      rep.retired.push(name(r));
    }
  }
  yield* store.startRestorationSteps(now);
  let active = store.list(['shadow', 'proposed']).filter((r) => !paperOnlyCell(cfg, r));
  // decision 104: a pair on a market the account's gate refuses today is never proposed; one already proposed goes back to brewing
  const markets = store.marketsToday(now);
  for (const r of active) {
    yield;
    if (store.get(r.id)?.stage !== r.stage) continue;
    const why = marketRefusal(markets, r.symbol, inc.gate.minTurnoverUsd);
    if (why && r.stage === 'proposed') {
      store.move(r, 'shadow', 'gate', { reasons: [why] }, why, now, { keepSince: true });
      rep.brewing++;
    }
  }

  active = store.list(['shadow', 'proposed']).filter((r) => !paperOnlyCell(cfg, r)); // stage changes above must reach the judge
  if (inc.gate.pool === 'cohort') yield* judgeCohorts(store, cfg, active, rep, now, trials);
  else
    for (const r of active) {
      yield;
      if (store.get(r.id)?.stage === r.stage) judgePair(store, cfg, r, rep, now, trials);
    }

  // Pending proposals remain allocated and must be rejudged alongside live cells.
  const out = store.marketOut(),
    liveKeys = new Set<string>();
  for (const r of store.list(['live', 'demote_proposed'])) {
    yield;
    if (store.get(r.id)?.stage !== r.stage) continue;
    liveKeys.add(`${r.scannerId}|${r.symbol}|${r.tf}`);
    const assessment = liveAssessment(store, cfg, r, now, out);
    store.setGate(r.id, assessment, now);
    if (assessment.decision === 'demote' && r.stage === 'live') {
      store.move(r, 'demote_proposed', 'gate', assessment, assessment.reason, now, { keepSince: true });
      rep.demoteProposed.push(name(r));
    } else if (assessment.decision === 'keep' && r.stage === 'demote_proposed') {
      store.move(
        r,
        'live',
        'gate',
        assessment,
        'demotion withdrawn: current checks no longer call for removal',
        now,
        { keepSince: true },
      );
    }
  }
  for (const k of Object.keys(out)) if (!liveKeys.has(k)) delete out[k];
  store.setMarketOut(out);
  // decision 106: a shadow pair with no shadow trade for `gate.staleDays` proves nothing and gives its slot back
  // decision 108: the cap follows the timeframe — 21 days is three weeks of 15m bars and five 4h trades at best
  for (const r of store.list(['shadow'])) {
    yield;
    if (store.get(r.id)?.stage !== r.stage) continue;
    if (store.rotationHolds(r)) continue;
    const staleDays = inc.gate.staleDaysByTf?.[r.tf] ?? inc.gate.staleDays ?? 0;
    if (!(staleDays > 0)) continue;
    const forward = store.shadowEvaluation(r, now),
      since = forward.since;
    // Activity and performance are different questions. A recent executed trade under
    // the previous policy is activity, but must never determine the current policy's PnL.
    const t = forward.restoration
      ? forward.trades
      : store.trades(r.scannerId, r.symbol, r.tf, 2).filter((t) => t.entryAt >= since && t.exitAt < now);
    // decision 184: a pair back from the account is given the stale cap from its demotion, not from an admission it has
    // been live since (the shadow runner does not trade a live cell, so its last shadow trade predates the whole stint)
    const lastAt = Math.max(since, store.lastDemotion(r.id)?.at ?? 0, ...t.map((x) => x.entryAt));
    if (now - lastAt > staleDays * DAY) {
      const why = `stale: no shadow trade in ${Math.round((now - lastAt) / DAY)} days (cap ${staleDays})`;
      store.move(r, 'retired', 'gate', { reasons: [why] }, why, now);
      rep.retired.push(name(r));
    }
  }

  // decision 186: a shadow pair re-screened after its admission whose screen no longer passes was admitted on evidence
  // that did not hold; it gives its slot back. Decision 200: only when its own forward record agrees — at least
  // RESCREEN_RETIRE_MIN_TRADES shadow trades since admission and a total of zero R or less. A re-test of pairs chosen for
  // looking best fails most of them by selection alone (519 of 617 on 25 October); 35 of those failures were up 83.8R in
  // the shadow book. A failing pair with too little record yet keeps collecting it; the stale cap retires the silent ones.
  for (const r of store.list(['shadow'])) {
    yield;
    if (store.get(r.id)?.stage !== r.stage) continue;
    if (store.rotationHolds(r)) continue;
    const sc = r.screen as any;
    const { trades: fwd, since } = store.shadowEvaluation(r, now);
    if (!sc || sc.pass !== false || !(typeof sc.at === 'number' && sc.at > since)) continue;
    const fwdR = fwd.reduce((a, t) => a + t.r, 0);
    if (fwd.length < RESCREEN_RETIRE_MIN_TRADES || fwdR > 0) continue;
    const why = `screen no longer passes (re-screened ${new Date(sc.at).toISOString().slice(0, 10)}: ${sc.reason ?? `PF ${Number(sc.profitFactor ?? 0).toFixed(2)}, ${sc.trades ?? 0} trades`}) and the shadow record agrees (${fwd.length} trades, ${fwdR >= 0 ? '+' : ''}${fwdR.toFixed(2)}R)`;
    store.move(r, 'retired', 'screen', { screen: sc, reasons: [why] }, why, now);
    rep.retired.push(name(r));
  }

  admit(store, cfg, rep, now, opts);
  return rep;
}

/**
 * Decision 171: a demoted pair is proposed again only on evidence gathered since the demotion that answers the reason it
 * was demoted for. The shadow record alone cannot see that reason: a pair demoted as cost-starved or silent was
 * re-proposed and re-promoted at the next hunt, thirteen times in two days for one pair.
 *  - cost-starved or silent: the account must have opened one of the pair's mirrored signals since (decision 116), or,
 *    for cost-starved, the cost rule must now pass at least half of a window's worth of them;
 *  - a record below the floor, or the operator's own demotion: the shadow record since the demotion must pass the gate
 *    by itself;
 *  - market out: nothing beyond the market gate, which already holds a proposal while the market is refused.
 */
function demotionAnswered(store: IncubatorStore, cfg: AppConfig, r: PairRow, now: number): string | null {
  const d = store.lastDemotion(r.id);
  if (!d) return null;
  const inc = cfg.incubator;
  const reason = d.reason ?? '';
  if (reason.startsWith('market out')) return null;
  if ((reason.startsWith('cost-starved') || reason.startsWith('silent')) && inc.mirror?.enabled) {
    const f = store.signalFunnel(r.scannerId, r.symbol, r.tf, d.at);
    if (f.opened > 0) return null;
    const csN = inc.demote.costStarvedRefusals ?? 5;
    if (reason.startsWith('cost-starved') && f.entries >= csN && f.cost * 2 <= f.entries) return null;
    return `${reason.split(':')[0]} when demoted; since then ${f.entries} signal(s), ${f.cost} refused by the cost rule, none opened`;
  }
  const stats = pairStats(store.trades(r.scannerId, r.symbol, r.tf, 2), d.at, now);
  const v = gateVerdict(stats, gateFor(inc, r.tf), 0);
  return v.decision === 'propose'
    ? null
    : `demoted on its live record; since then ${stats.trades} shadow trade(s) in ${Math.round(stats.days)} day(s): ${v.reasons[0] ?? 'not yet a passing record'}`;
}

/**
 * Decision 184: a pair back from the account keeps its evidence window (decision 132) but not the time it spent live
 * against it: the `maxDays` horizon moves out by the live stint, so the pair is not retired as "not proven" the hunt
 * after its demotion. `minDays` is untouched — an answered demotion (decision 171) returns as soon as it is answered.
 */
function returningGate(
  store: IncubatorStore,
  g: ReturnType<typeof gateFor>,
  rows: PairRow[],
): ReturnType<typeof gateFor> {
  let extra = 0;
  for (const r of rows) {
    const d = store.lastDemotion(r.id);
    if (d && d.at > r.since) extra = Math.max(extra, (d.at - r.since) / DAY);
  }
  return extra > 0 ? { ...g, maxDays: g.maxDays + extra } : g;
}

/** One market judged on its own: the original gate, kept for `gate.pool: 'pair'`. */
function judgePair(
  store: IncubatorStore,
  cfg: AppConfig,
  r: PairRow,
  rep: CycleReport,
  now: number,
  trials: number,
): void {
  const forward = store.shadowEvaluation(r, now),
    restoration = forward.restoration;
  const trades = store.qualifiedTrades(r.scannerId, r.symbol, r.tf, 2, now);
  const stats =
    restoration && !restoration.passed && restoration.stats
      ? restoration.stats
      : pairStats(trades, forward.since, now);
  const dv = deliveryVerdict(r.screen, pairStats(forward.trades, forward.since, now));
  if (dv.retire && r.stage === 'shadow' && !store.rotationHolds(r)) {
    store.move(r, 'retired', 'gate', { stats, reasons: [dv.reason] }, dv.reason!, now);
    rep.retired.push(name(r));
    return;
  }
  const overlap = overlapPct(
    trades.filter((t) => t.entryAt >= forward.since),
    store.liveTradesOn(r.symbol, r.scannerId),
  );
  let v = gateVerdict(stats, returningGate(store, gateFor(cfg.incubator, r.tf), [r]), overlap, trials);
  if (restoration && !restoration.passed)
    v = {
      decision: restoration.gateDecision === 'retire' ? 'retire' : 'brewing',
      reasons: restoration.reasons,
    };
  if (
    !restoration &&
    v.decision === 'retire' &&
    store.policyFor &&
    stats.trades < store.trades(r.scannerId, r.symbol, r.tf, 2).filter((t) => t.entryAt >= r.since).length
  )
    v = { ...v, decision: 'brewing', reasons: ['collecting compatible policy evidence'] };
  if (v.decision === 'retire' && store.rotationHolds(r))
    v = {
      ...v,
      decision: 'brewing',
      reasons: ['retirement deferred: account or shadow position or order still active', ...v.reasons],
    };
  store.setGate(r.id, { at: now, stats, overlapPct: overlap, ...v }, now);
  if (
    v.decision === 'propose' &&
    r.stage === 'shadow' &&
    marketRefusal(store.marketsToday(now), r.symbol, cfg.incubator.gate.minTurnoverUsd)
  ) {
    store.setGate(
      r.id,
      {
        at: now,
        stats,
        overlapPct: overlap,
        ...v,
        decision: 'brewing',
        reasons: [marketRefusal(store.marketsToday(now), r.symbol, cfg.incubator.gate.minTurnoverUsd)!],
      },
      now,
    );
    rep.brewing++;
  } else if (v.decision === 'propose' && r.stage === 'shadow' && demotionAnswered(store, cfg, r, now)) {
    store.setGate(
      r.id,
      {
        at: now,
        stats,
        overlapPct: overlap,
        ...v,
        decision: 'brewing',
        reasons: [demotionAnswered(store, cfg, r, now)!],
      },
      now,
    );
    rep.brewing++;
  } else if (v.decision === 'propose' && r.stage === 'shadow') {
    store.move(
      r,
      'proposed',
      'gate',
      { stats, overlap, reasons: v.reasons },
      'passed the promotion gate',
      now,
      { keepSince: true },
    );
    rep.proposed.push(name(r));
  } else if (v.decision === 'brewing' && r.stage === 'proposed') {
    store.move(r, 'shadow', 'gate', { stats, reasons: v.reasons }, 'no longer passes the gate', now, {
      keepSince: true,
    });
    rep.brewing++;
  } else if (v.decision === 'retire' && !store.rotationHolds(r)) {
    store.move(r, 'retired', 'gate', { stats, reasons: v.reasons }, v.reasons[0], now);
    rep.retired.push(name(r));
  } else if (v.decision === 'brewing') rep.brewing++;
}

/**
 * One scanner on one timeframe judged across all of its shadow markets at once.
 *
 * The cohort passes or fails together, because what is being judged is the scanner. Only the best of
 * its markets are proposed for the fleet — at most `promote.maxPerWeek`, since nothing more than that
 * can be approved in a week anyway — and the rest keep trading in the shadow book as evidence.
 */
function* judgeCohorts(
  store: IncubatorStore,
  cfg: AppConfig,
  active: PairRow[],
  rep: CycleReport,
  now: number,
  trials: number,
): Generator<void> {
  const inc = cfg.incubator;
  const groups = new Map<string, PairRow[]>();
  for (const r of active) {
    yield;
    if (store.get(r.id)?.stage !== r.stage) continue;
    const restoration = store.restoration(r, now);
    if (restoration && !restoration.passed) {
      judgePair(store, cfg, r, rep, now, trials);
      continue;
    }
    const k = `${r.scannerId}|${r.tf}`;
    const g = groups.get(k);
    g ? g.push(r) : groups.set(k, [r]);
  }

  for (const groupRows of groups.values()) {
    yield;
    const rowsAll = groupRows.filter((r) => store.get(r.id)?.stage === r.stage);
    // promise versus delivery per market first (decision 90): a member retired by its own record leaves the cohort
    const rows = rowsAll.filter((r) => {
      if (r.stage !== 'shadow') return true;
      const forward = store.shadowEvaluation(r, now);
      const dv = deliveryVerdict(r.screen, pairStats(forward.trades, forward.since, now));
      if (!dv.retire || store.rotationHolds(r)) return true;
      store.move(r, 'retired', 'gate', { reasons: [dv.reason] }, dv.reason!, now);
      rep.retired.push(name(r));
      return false;
    });
    if (!rows.length) continue;
    const members = rows.map((r) => ({
      row: r,
      symbol: r.symbol,
      since: store.evaluationSince(r, now),
      trades: store.qualifiedTrades(r.scannerId, r.symbol, r.tf, 2, now),
    }));
    const stats = cohortStats(members, now, inc.gate.minMarketTrades);
    let hit = 0,
      n = 0;
    for (const m of members) {
      const t = m.trades.filter((x) => x.entryAt >= m.since);
      n += t.length;
      hit += (overlapPct(t, store.liveTradesOn(m.symbol, m.row.scannerId)) / 100) * t.length;
    }
    const overlap = n ? (hit / n) * 100 : 0;
    let v = cohortVerdict(stats, returningGate(store, gateFor(inc, rows[0].tf), rows), overlap, trials);
    if (
      v.decision === 'retire' &&
      store.policyFor &&
      members.some((m) => m.trades.length < store.trades(m.row.scannerId, m.symbol, m.row.tf, 2).length)
    )
      v = { ...v, decision: 'brewing', reasons: ['collecting compatible policy evidence'] };
    const cohort = `${rows[0].scannerId} ${rows[0].tf} across ${rows.length} market${rows.length === 1 ? '' : 's'}`;
    // decision 114: a strategy cohort carries the verdict on its own exits, advisory, beside the gate's
    const strategyComparison = cohortComparison(rows.map((r) => r.screen));
    for (const m of members)
      store.setGate(
        m.row.id,
        {
          at: now,
          cohort,
          stats,
          overlapPct: overlap,
          market: stats.perMarket.find((p) => p.symbol === m.symbol) ?? null,
          ...v,
          ...(strategyComparison ? { strategyComparison } : {}),
        },
        now,
      );

    if (v.decision === 'retire') {
      for (const m of members) {
        if (store.rotationHolds(m.row)) {
          store.setGate(
            m.row.id,
            {
              at: now,
              cohort,
              stats,
              overlapPct: overlap,
              ...v,
              decision: 'brewing',
              reasons: [
                'retirement deferred: account or shadow position or order still active',
                ...v.reasons,
              ],
            },
            now,
          );
          continue;
        }
        store.move(
          m.row,
          'retired',
          'gate',
          { cohort, stats, reasons: v.reasons },
          `${cohort}: ${v.reasons[0]}`,
          now,
        );
        rep.retired.push(name(m.row));
      }
      continue;
    }
    // only markets the account can trade today are picked for the fleet (decision 104); the rest keep brewing as evidence
    const markets = store.marketsToday(now);
    const pick =
      v.decision === 'propose'
        ? new Set(
            stats.perMarket
              .filter(
                (p) =>
                  p.trades >= inc.gate.minMarketTrades &&
                  p.avgR > 0 &&
                  !marketRefusal(markets, p.symbol, inc.gate.minTurnoverUsd) &&
                  !diversityRefusal(cfg, rows[0].scannerId, p.symbol),
              )
              .slice(0, inc.promote.countLimitsEnabled === false ? undefined : inc.promote.maxPerWeek)
              .map((p) => p.symbol),
          )
        : new Set<string>();
    for (const m of members) {
      const wanted = pick.has(m.symbol);
      const cooling = v.decision === 'propose' && wanted ? demotionAnswered(store, cfg, m.row, now) : null;
      if (cooling) {
        pick.delete(m.symbol);
        store.setGate(
          m.row.id,
          { at: now, cohort, stats, overlapPct: overlap, ...v, decision: 'brewing', reasons: [cooling] },
          now,
        );
        rep.brewing++;
        continue;
      }
      const why = v.decision === 'propose' && !wanted ? marketRefusal(markets, m.symbol) : null;
      if (why)
        store.setGate(
          m.row.id,
          { at: now, cohort, stats, overlapPct: overlap, ...v, decision: 'brewing', reasons: [why] },
          now,
        );
      if (wanted && m.row.stage === 'shadow') {
        store.move(
          m.row,
          'proposed',
          'gate',
          { cohort, stats, reasons: v.reasons },
          `${cohort} passed the gate`,
          now,
          { keepSince: true },
        );
        rep.proposed.push(name(m.row));
      } else if (!wanted && m.row.stage === 'proposed') {
        store.move(
          m.row,
          'shadow',
          'gate',
          { cohort, stats, reasons: v.reasons },
          'no longer proposed',
          now,
          { keepSince: true },
        );
        rep.brewing++;
      } else if (!wanted) rep.brewing++;
    }
  }
}

/**
 * Fill the free shadow slots. Under cohort gating a scanner is admitted on several markets at once,
 * because one market alone cannot produce a judgeable sample inside `gate.maxDays`; cohorts already
 * running are topped up first, and a new cohort is only started when enough of its markets passed
 * the screen to fill `admit.minCohortMarkets` slots.
 */
function admit(
  store: IncubatorStore,
  cfg: AppConfig,
  rep: CycleReport,
  now: number,
  opts: EvaluateOptions = {},
): void {
  const inc = cfg.incubator;
  const active = store.list(['shadow', 'proposed']);
  const markets = store.marketsToday(now);
  // Shadow observation uses the screen universe's floor. Promotion keeps the higher account floor.
  const maxAge = (inc.admit.candidateMaxAgeDays ?? 30) * DAY;
  const rotation = store.rotationState();
  const unavailable = (id: string) => opts.unavailable?.(id) ?? store.quarantineReason(id);
  const fresh = store
    .list(['candidate'])
    .filter(
      (r) =>
        !paperOnlyCell(cfg, r) &&
        r.screen?.pass &&
        !r.screen.expiredAt &&
        !unavailable(r.scannerId) &&
        (rotation.paused[r.id]?.until ?? 0) <= now &&
        now - (r.screen?.at ?? 0) <= maxAge &&
        !marketRefusal(markets, r.symbol, inc.minTurnoverUsd) &&
        !(opts.needsRescreen?.(r.scannerId) && r.screen?.fill !== 'close'),
    );
  const plan = selectAdmissions(active, fresh, inc);
  for (const r of plan.selected) {
    store.move(
      r,
      'shadow',
      'screen',
      { screen: r.screen, score: screenScore(r.screen), admissionEvidence: admissionEvidence(r, inc) },
      'admitted to the shadow book',
      now,
    );
    rep.admitted.push(name(r));
  }
  const selected = new Set(plan.selected.map((r) => r.id));
  const replacements = rotateIdleCells(
    store,
    cfg,
    fresh.filter((r) => !selected.has(r.id)),
    now,
    unavailable,
  );
  rep.admitted.push(...replacements.map(name));
  rep.free = shadowCapacity(store.list(['shadow', 'proposed']), inc).free;
}

/**
 * Decision 157: admission on its own, outside the evidence review;
 * this only fills free shadow slots with candidates whose blocker has cleared (the market gate allows the market again,
 * a re-screen landed, a slot was freed). Returns the pairs admitted.
 */
export function admitOnly(
  store: IncubatorStore,
  cfg: AppConfig,
  now = Date.now(),
  opts: EvaluateOptions = {},
): string[] {
  if (!cfg.incubator?.enabled) return [];
  const rep: CycleReport = {
    proposed: [],
    retired: [],
    brewing: 0,
    demoteProposed: [],
    admitted: [],
    free: 0,
  };
  admit(store, cfg, rep, now, opts);
  return rep.admitted;
}

export type CandidateBlocker =
  | 'cooldown'
  | 'unavailable'
  | 'expired'
  | 'stale'
  | 'outside'
  | 'refused'
  | 'rescreen'
  | 'capped'
  | 'noSlot'
  | 'cohort'
  | 'admissible';
/**
 * Decision 157: why each candidate that passed its screen is not in the shadow book, by the rules `admit` applies and in
 * its order: a screen expired by an engine change, a screen past its age, the market gate (outside its universe, or
 * refusing the market today), a strategy screened before decision 134, then room — its scanner's cap on that timeframe
 * or the book's. What is left would be admitted by the next admission.
 */
export function candidateBlockers(
  store: IncubatorStore,
  cfg: AppConfig,
  now = Date.now(),
  opts: EvaluateOptions = {},
): { passed: number; free: number; counts: Record<CandidateBlocker, number> } {
  const inc = cfg.incubator;
  const counts: Record<CandidateBlocker, number> = {
    cooldown: 0,
    unavailable: 0,
    expired: 0,
    stale: 0,
    outside: 0,
    refused: 0,
    rescreen: 0,
    capped: 0,
    noSlot: 0,
    cohort: 0,
    admissible: 0,
  };
  const active = store.list(['shadow', 'proposed']);
  // decision 186: the reservations as `admit` counts them — an active pair fills the first reservation it matches while
  // that has room, and only the rest consume the book's own slots
  const capacity = shadowCapacity(active, inc);
  const free = capacity.free;
  const markets = store.marketsToday(now);
  const maxAge = (inc.admit.candidateMaxAgeDays ?? 30) * DAY;
  const passed = store.list(['candidate']).filter((r) => r.screen?.pass);
  const fresh: PairRow[] = [];
  const rotation = store.rotationState();
  for (const r of passed) {
    const why = marketRefusal(markets, r.symbol, inc.minTurnoverUsd);
    if ((rotation.paused[r.id]?.until ?? 0) > now) counts.cooldown++;
    else if (opts.unavailable?.(r.scannerId) || store.quarantineReason(r.scannerId)) counts.unavailable++;
    else if (r.screen?.expiredAt) counts.expired++;
    else if (now - (r.screen?.at ?? 0) > maxAge) counts.stale++;
    else if (why) markets.get(r.symbol) ? counts.refused++ : counts.outside++;
    else if (opts.needsRescreen?.(r.scannerId) && r.screen?.fill !== 'close') counts.rescreen++;
    else fresh.push(r);
  }
  const plan = selectAdmissions(active, fresh, inc);
  counts.admissible = plan.selected.length;
  for (const why of plan.blockers.values()) counts[why]++;
  return { passed: passed.length, free, counts };
}

export class IncubatorError extends Error {
  status = 409;
}

/** One stable, lightweight count per decision; disabled checks do not query the catalogue. */
function promotionTrials(store: IncubatorStore, inc: IncubatorConfig): number {
  if (!inc.gate.multipleTesting?.enabled) return 1;
  const counts = store.counts();
  return Math.max(1, (counts.candidate ?? 0) + (counts.shadow ?? 0) + (counts.proposed ?? 0));
}

/** Recheck a proposal using today's eligible evidence, not the gate snapshot saved days ago. */
function promotionRefusal(store: IncubatorStore, cfg: AppConfig, r: PairRow, now: number): string | null {
  if (paperOnlyCell(cfg, r)) return 'cell reserved for explicit paper allocation';
  const quarantine = store.quarantineReason(r.scannerId);
  if (quarantine) return `scanner quarantined: ${quarantine}`;
  const inc = cfg.incubator;
  const markets = store.marketsToday(
    now,
    Math.max(1, cfg.risk.marketGate?.refreshMinutes ?? 60) * 3 * 60_000,
  );
  if (cfg.risk.marketGate?.enabled && !markets.size) return 'market eligibility has not been judged';
  const market = marketRefusal(markets, r.symbol, inc.gate.minTurnoverUsd);
  if (market) return market;
  const restoration = store.restorationRefusal(r, now);
  if (restoration) return restoration;
  const cooling = demotionAnswered(store, cfg, r, now);
  if (cooling) return cooling;
  // Approval is a new decision, so recheck against the current candidate count.
  const trials = promotionTrials(store, inc);
  if (inc.gate.pool !== 'cohort') {
    const trades = store.qualifiedTrades(r.scannerId, r.symbol, r.tf, 2);
    const stats = pairStats(trades, r.since, now);
    const overlap = overlapPct(
      trades.filter((t) => t.entryAt >= r.since),
      store.liveTradesOn(r.symbol, r.scannerId),
    );
    const v = gateVerdict(stats, returningGate(store, gateFor(inc, r.tf), [r]), overlap, trials);
    return v.decision === 'propose' ? null : v.reasons.join('; ');
  }
  // Match cohort evaluation: failed-delivery shadow members no longer support the group.
  const rows = store
    .list(['shadow', 'proposed'])
    .filter((p) => p.scannerId === r.scannerId && p.tf === r.tf)
    .filter(
      (p) =>
        p.stage !== 'shadow' ||
        !deliveryVerdict(p.screen, pairStats(store.trades(p.scannerId, p.symbol, p.tf, 2), p.since, now))
          .retire,
    );
  const members = rows.map((p) => ({
    symbol: p.symbol,
    since: p.since,
    trades: store.qualifiedTrades(p.scannerId, p.symbol, p.tf, 2),
  }));
  const stats = cohortStats(members, now, inc.gate.minMarketTrades);
  let n = 0,
    hit = 0;
  for (const m of members) {
    const t = m.trades.filter((x) => x.entryAt >= m.since);
    n += t.length;
    hit += (overlapPct(t, store.liveTradesOn(m.symbol, r.scannerId)) / 100) * t.length;
  }
  const v = cohortVerdict(
    stats,
    returningGate(store, gateFor(inc, r.tf), rows),
    n ? (hit / n) * 100 : 0,
    trials,
  );
  if (v.decision !== 'propose') return v.reasons.join('; ');
  const own = stats.perMarket.find((p) => p.symbol === r.symbol);
  return own && own.trades >= inc.gate.minMarketTrades && own.avgR > 0
    ? null
    : 'this market no longer has the required positive trade sample';
}

/** Remove exactly one tuple; materialize legacy cross-products so other frames survive. */
function removePair(
  sc: ScannerConfig | undefined,
  r: { scannerId: string; symbol: string; tf: string },
  setScanner: (id: string, patch: Partial<ScannerConfig>) => void,
  fallbackTimeframes: string[],
) {
  const rest = scannerPairs(sc, fallbackTimeframes).filter((p) => !(p.symbol === r.symbol && p.tf === r.tf));
  setScanner(r.scannerId, { pairs: rest, ...(!rest.length ? { enabled: false } : {}) });
}

/**
 * Approve a proposal. Promotion puts the market into the scanner's live symbol list; approving a
 * demotion takes it out and sends the pair back to prove itself in the shadow book.
 */
export function approve(
  store: IncubatorStore,
  cfg: AppConfig,
  id: number,
  actor: string,
  setScanner: (id: string, patch: Partial<ScannerConfig>) => void,
  now = Date.now(),
): PairRow {
  const r = store.get(id);
  if (!r) throw Object.assign(new IncubatorError('unknown incubator pair'), { status: 404 });
  const inc = cfg.incubator;
  const sc = cfg.scanners[r.scannerId];
  if (r.stage === 'proposed') {
    const week = store.promotionsSince(now - 7 * DAY);
    if (inc.promote.countLimitsEnabled !== false && week >= inc.promote.maxPerWeek)
      throw new IncubatorError(
        `weekly promotion limit reached (${week}/${inc.promote.maxPerWeek}); try again later or raise incubator.promote.maxPerWeek`,
      );
    const fleet = livePairs(cfg).length;
    if (inc.promote.countLimitsEnabled !== false && fleet >= inc.promote.maxFleet)
      throw new IncubatorError(
        `the live fleet is full (${fleet}/${inc.promote.maxFleet} pairs); demote one first or raise incubator.promote.maxFleet`,
      );
    const crowded = diversityRefusal(cfg, r.scannerId, r.symbol);
    if (crowded) throw new IncubatorError(crowded);
    const refusal = promotionRefusal(store, cfg, r, now);
    if (refusal) throw new IncubatorError(`proposal no longer qualifies: ${refusal}`);
    const stats = pairStats(store.qualifiedTrades(r.scannerId, r.symbol, r.tf, 2, now), r.since, now);
    // Converting a running legacy symbol list to explicit pairs must retain its current allocation.
    const existing = sc?.enabled && !sc.hidden ? scannerPairs(sc, cfg.timeframes) : [];
    setScanner(r.scannerId, {
      enabled: true,
      hidden: false,
      pairs: [
        ...existing.filter((p) => !(p.symbol === r.symbol && p.tf === r.tf)),
        { symbol: r.symbol, tf: r.tf },
      ],
    });
    return store.move(
      r,
      'live',
      actor,
      { shadow: stats, gate: r.gate, policy: store.policyEvidence(r, now) },
      'promoted from the shadow book',
      now,
    );
  }
  if (r.stage === 'demote_proposed') {
    const assessment = liveAssessment(store, cfg, r, now, { ...store.marketOut() });
    if (assessment.decision !== 'demote')
      throw new IncubatorError('demotion no longer qualifies: re-judge the pair before deciding');
    removePair(sc, r, setScanner, cfg.timeframes);
    return store.move(
      r,
      'shadow',
      actor,
      { live: assessment.stats, reason: assessment.reason },
      'demoted: back to the shadow book',
      now,
      { since: store.admittedAt(r.id) ?? undefined },
    );
  }
  throw new IncubatorError(`nothing to approve: the pair is ${r.stage}`);
}

/**
 * The operator's own demotion: a live pair goes back to the shadow book without waiting for the gate
 * to propose it. The market leaves the scanner's live list (the scanner is disabled when it was its
 * last), open positions keep running their exits, and the pair keeps being measured in shadow.
 */
export function demote(
  store: IncubatorStore,
  cfg: AppConfig,
  id: number,
  actor: string,
  setScanner: (id: string, patch: Partial<ScannerConfig>) => void,
  note: string | null = null,
  now = Date.now(),
): PairRow {
  const r = store.get(id);
  if (!r) throw Object.assign(new IncubatorError('unknown incubator pair'), { status: 404 });
  if (r.stage !== 'live' && r.stage !== 'demote_proposed')
    throw new IncubatorError(`nothing to demote: the pair is ${r.stage}`);
  const sc = cfg.scanners[r.scannerId];
  removePair(sc, r, setScanner, cfg.timeframes);
  // decision 132: a cell that comes back from the account keeps the shadow evidence it earned before promotion
  // decision 132: a cell that comes back from the account keeps the shadow evidence it earned before promotion; the
  // demotion's own reason rides in the event (decision 184), so it is never read off an older, rejected proposal
  return store.move(
    r,
    'shadow',
    actor,
    { live: r.gate?.stats ?? null, reason: note ?? 'demoted by the operator' },
    note ?? 'demoted by the operator: back to the shadow book',
    now,
    { since: store.admittedAt(r.id) ?? undefined },
  );
}

/** Reject a proposal: a promotion is retired (cooldown applies); a demotion is dismissed and the pair stays live. */
/**
 * The hunter's last step: every pair the gate proposed is promoted without a click, in gate order,
 * until the weekly or fleet limit says stop. Everything the gate did not propose stays where it is.
 */
export function autoPromote(
  store: IncubatorStore,
  cfg: AppConfig,
  setScanner: (id: string, patch: Partial<ScannerConfig>) => void,
  now = Date.now(),
): { promoted: string[]; blocked: string[] } {
  const promoted: string[] = [],
    blocked: string[] = [];
  if (!cfg.incubator.enabled || !cfg.incubator.promote.auto || cfg.execution.mode !== 'paper')
    return { promoted, blocked };
  // ConfigStore replaces its snapshot on every write. Accumulate successful patches
  // here so later approvals see prior allocations and enforce cumulative capacity.
  const current = structuredClone(cfg);
  for (const r of store.list(['proposed'])) {
    try {
      approve(
        store,
        current,
        r.id,
        'auto',
        (id, patch) => {
          setScanner(id, patch);
          current.scanners[id] = {
            ...(current.scanners[id] ?? {
              enabled: false,
              symbols: null,
              timeframes: null,
              exitMode: 'both',
            }),
            ...patch,
          };
        },
        now,
      );
      promoted.push(name(r));
    } catch (e: any) {
      blocked.push(`${name(r)}: ${e?.message ?? e}`);
    }
  }
  return { promoted, blocked };
}

export function reject(
  store: IncubatorStore,
  id: number,
  actor: string,
  note: string | null = null,
  now = Date.now(),
): PairRow {
  const r = store.get(id);
  if (!r) throw Object.assign(new IncubatorError('unknown incubator pair'), { status: 404 });
  if (r.stage === 'proposed')
    return store.move(r, 'retired', actor, { gate: r.gate }, note ?? 'promotion rejected', now);
  if (r.stage === 'demote_proposed')
    return store.move(r, 'live', actor, { gate: r.gate }, note ?? 'kept live', now, { keepSince: true });
  throw new IncubatorError(`nothing to reject: the pair is ${r.stage}`);
}

export const ACTIVE_STAGES: Stage[] = ['shadow', 'proposed'];
