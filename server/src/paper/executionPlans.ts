import { entryContractError } from '../scanners/entryContracts.ts';
import { sourceReader, PRECISION_NATIVE, FISHER_UPDATED, NEO_NATIVE } from '../scanners/sourceReaders.ts';
import { lifecycleIdentity } from './lifecycleIdentity.ts';
import { SETUP_LIFECYCLE } from './setupLifecycle.ts';
import { upstreamLifecycle } from '../scanners/upstreamLifecycle.ts';
import {
  SOL_MAKER_FILTER_OFF,
  SOL_MAKER_FILTER_SOURCE,
  SOL_FILTER_PLAN_PREFIX,
  solFilterPlan,
} from '../scanners/solMakerExperiment.ts';
import { isTwoBarCell, TWO_BAR_EXIT } from './failedTradeExit.ts';
import { MARKITTICK_NATIVE } from '../scanners/markitTick.ts';
import { plotLifecycle, TREND_CONTINUATION } from '../scanners/plotLifecycle.ts';
import { nativeReentry } from '../scanners/nativeLifecycle.ts';
import { BASKET_SCANNER, BASKET_ACCOUNTING_VERSION } from './basket.ts';
/** Versioned, explicit research plans. One source event feeds every plan in a cell. */
import { withProductFees, type ProductFees } from './productFees.ts';
import { createHash } from 'node:crypto';
import type { AppConfig, PaperConfig, ExitMode, ScannerConfig } from '../config.ts';
import { readerContractError, labelStyleContractError, INTEGRITY_READERS } from '../scanners/readerFixes.ts';
import { willyNativeReady } from '../scanners/willyContracts.ts';
import { CAUSAL_CANDLE_VERSION } from './exitExecution.ts';
import { scannerEntryConfig } from './entryProtection.ts';
import { protectEntry } from './entryProtection.ts';
import type { Bar } from '../data/candleStore.ts';
import type { ScanEvent } from '../scanners/extractor.ts';
import { exitConfigFor } from './logic.ts';
import { scannerExitPolicy, entryPolicy, ownExitsOverride } from './policy.ts';
import { adaptPlan } from './planStudy.ts';

// Bounded research capacity: the 169 plans held before decision 362 plus its 24 ETHUSD
// scalping-frame author plans. This does not change account positions, allocation or risk limits.
export const MAX_RESEARCH_PLANS = 193;
/** Explicit TP experiment; original stop and sizing stay fixed. Trail changes are opt-in and labeled. */
export interface TakeProfitPlan {
  mode: 'native' | 'r';
  rr?: [number, number, number];
  split: [number, number, number];
  trailAfterR?: number;
}
/** Complete proportional-trail experiment; never inherits earlier floors or stall tightening. */
export interface ProfitCapturePlan {
  afterR: number;
  giveBackPct: number;
  floorAtR: number;
  floorKeepR: number;
}
export interface PlanComparison {
  group: string;
  role: 'control' | 'candidate';
  kind?: 'exit-policy' | 'two-bar' | 'profit-floor' | 'maker-fill' | 'setup-lifecycle' | 'source-update';
}
/** Interpretation only: changing Pine inputs or trading rules requires a different experiment. */
export type ReadingOverride = { version: number } & Pick<
  Partial<ScannerConfig>,
  'reader' | 'sources' | 'labels' | 'sides' | 'labelStyles' | 'invert' | 'edge' | 'signalContract'
>;
export interface ExecutionPlan {
  /** Explicit author exits cancel setups and remain independent of replacement admission. */
  setupLifecycle?: typeof SETUP_LIFECYCLE;
  /** Shadow-only quantity-bounded maker replay; never infer entries from candles. */
  makerFill?: 'tick-depth-v1' | 'tick-depth-v2';
  profitFloor?: { afterR: number; keepR: number };
  failedTradeExit?: typeof TWO_BAR_EXIT;
  basket?: 'rsi-volume-ladder-v1';
  /** Same native initial stop/entry; replace author TP with account R ladder, trail and floor. */
  exitPolicy?: 'account-ladder' | 'own-exits';
  id: string;
  revision: number;
  enabled: boolean;
  scannerId: string;
  symbol: string;
  tf: string;
  variant: 'current' | 'native' | 'atr';
  /** Independent, fixed starting purse for comparable $150-sized experiments. */
  referenceEquity: number;
  /** Maximum observation window; never an assumed fee-offer eligibility window. */
  maxHoldMinutes?: number;
  takeProfit?: TakeProfitPlan;
  label?: string;
  trailing?: ProfitCapturePlan;
  /** Research sizing may tighten the account ceiling, never relax it. */
  maxStopLossPct?: number;
  comparison?: PlanComparison;
  readingOverride?: ReadingOverride;
}
export interface ExecutionPlanSnapshot {
  setupLifecycle?: ExecutionPlan['setupLifecycle'];
  makerFill?: ExecutionPlan['makerFill'];
  profitFloor?: { afterR: number; keepR: number };
  failedTradeExit?: typeof TWO_BAR_EXIT;
  basket?: ExecutionPlan['basket'];
  exitPolicy?: ExecutionPlan['exitPolicy'];
  /** Absent on legacy basket cohorts; never reinterpret their recorded R. */
  basketAccountingVersion?: 2;
  id: string;
  revision: number;
  signature: string;
  sourceScannerId: string;
  variant: ExecutionPlan['variant'];
  symbol: string;
  tf: string;
  sourceHash: string | null;
  reading: AppConfig['scanners'][string] | null;
  paper: PaperConfig;
  exitMode: ExitMode;
  requireAtrStop: boolean;
  referenceEquity: number;
  maxHoldMinutes?: number;
  takeProfit?: TakeProfitPlan;
  label?: string;
  comparison?: PlanComparison;
  readingOverride?: ReadingOverride;
  /** Absent on historical cohorts: their execution rules remain frozen. */
  executionVersion?: number;
  partialExitVersion?: 1;
  /** Causal close-then-open reversal; scoped to newly validated author profiles. */
  reversalEntryVersion?: 1;
  /** A native full-close instruction may precede a fresh same-side entry on one bar. */
  nativeReentryVersion?: 1;
}
export function takeProfitLabel(
  p: Pick<ExecutionPlanSnapshot, 'paper' | 'takeProfit' | 'basket'> &
    Partial<Pick<ExecutionPlanSnapshot, 'sourceScannerId' | 'exitPolicy' | 'failedTradeExit'>>,
): string {
  if (p.sourceScannerId === PRECISION_NATIVE)
    return 'Author 1/2/3R targets · full TP3 · confirmed step-stop amendments · no partials';
  if (p.sourceScannerId === NEO_NATIVE) return 'Native ATR stop and one target · no synthetic target ladder';
  if (p.sourceScannerId === TREND_CONTINUATION) return 'Native 2×ATR stop · one 2R target · no trailing stop';
  if (plotLifecycle(p.sourceScannerId) && p.exitPolicy !== 'account-ladder')
    return p.sourceScannerId?.startsWith('machine-learning')
      ? 'Native Supertrend stop and flip exit · no fixed TP'
      : 'Native stop and TP1/TP2 milestones · closes at TP3';
  if (p.basket)
    return 'Basket: up to 3 entries · $150 total margin · 4% shared target · 3% below lowest fill stop';
  const c = p.paper,
    ladder = c.fallbackRR.join('/'),
    allocation = c.tpSplit.map((x) => `${Math.round(x * 100)}%`).join('/');
  const trail =
    c.trailAfterR > 0
      ? `trail from ${c.trailAfterR}R · ${c.trailAtrMult > 0 ? `${c.trailAtrMult} ATR distance` : c.trailGiveBackPct > 0 ? `${c.trailGiveBackPct}% peak giveback` : `${c.trailDistanceR || 1}R distance`}`
      : 'trail off';
  const floor = c.floorAtR > 0 ? ` · floor ${c.floorKeepR}R from ${c.floorAtR}R` : '';
  return `${c.scriptTargets === 'ignore' ? 'R ladder' : c.scriptTargets === 'widen' ? 'Native widened' : 'Native; fallback'} ${ladder}R · ${allocation} · ${trail}${floor}${c.trailSteps?.length ? ' · stepped tightening' : ''}${c.trailStall?.minutes ? ` · tightens after ${c.trailStall.minutes}m without a new peak` : ''}${p.failedTradeExit ? ' · two-bar loss exit at ≤−0.5R if peak <+0.2R (shadow only)' : ''}`;
}
const stable = (v: unknown) =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b)))
      : x,
  );
export const planScannerId = (p: Pick<ExecutionPlanSnapshot, 'id' | 'revision' | 'signature'>) =>
  `plan:${p.id}:v${p.revision}:${p.signature}`;
export function planSnapshot(
  cfg: AppConfig,
  p: ExecutionPlan,
  sourceHash: string | null = null,
  fees?: ProductFees,
): ExecutionPlanSnapshot {
  const original = cfg.scanners[p.scannerId];
  if (sourceReader(p.scannerId) && !sourceHash)
    throw Error('Updated native plan requires its pinned source identity');
  const override = { ...p.readingOverride };
  delete override.version;
  const sc = p.readingOverride ? { ...original, ...override } : original;
  const exitMode =
    upstreamLifecycle(p.scannerId) && p.exitPolicy === 'account-ladder'
      ? 'levels'
      : p.exitPolicy === 'own-exits'
        ? 'script'
        : p.variant === 'current'
          ? (sc?.exitMode ?? 'both')
          : 'levels';
  const base =
    p.exitPolicy === 'own-exits'
      ? ownExitsOverride(cfg.paper)
      : p.exitPolicy === 'account-ladder'
        ? undefined
        : p.variant === 'current'
          ? scannerExitPolicy(cfg, p.scannerId)
          : sc?.exit;
  const entry = entryPolicy(cfg, p.tf, 'account', { scannerId: p.scannerId });
  const paper = structuredClone(
    withProductFees(
      scannerEntryConfig(exitConfigFor(cfg.paper, p.symbol, base, p.tf), original, p.tf),
      fees,
      p.symbol,
    ),
  );
  // The control tests the configured account R ladder rather than silently retaining
  // the source's one target. Native SL and every entry/risk setting stay identical.
  if (p.exitPolicy === 'account-ladder') paper.scriptTargets = 'ignore';
  // Own exits: the script's stop and targets are honoured as written, never replaced by the ladder.
  if (p.exitPolicy === 'own-exits') paper.scriptTargets = 'use';
  // Resolved settings must not be layered a second time in the backtester.
  delete paper.exitBySymbol;
  delete paper.exitByTf;
  Object.assign(paper, {
    initialEquity: p.referenceEquity,
    sizingMode: 'margin',
    maxOpenPositions: 100_000,
    // Prospective plan evidence always pays full fees. Account offer settings remain separate.
    scalperOffer: paper.scalperOffer ? { ...paper.scalperOffer, enabled: false } : undefined,
    skipScriptStops:
      p.exitPolicy !== 'own-exits' &&
      p.variant === 'current' &&
      Boolean(cfg.paper.skipScriptStops) &&
      sc?.entryProtection !== 'native',
    limitEntry: entry
      ? { enabled: true, tfs: [p.tf], books: ['shadow'], atr: entry.pullbackAtr, bars: entry.pullbackBars }
      : undefined,
  });
  if (p.takeProfit)
    Object.assign(paper, {
      scriptTargets: p.takeProfit.mode === 'native' ? 'use' : 'ignore',
      tpSplit: [...p.takeProfit.split],
      ...(p.takeProfit.rr ? { fallbackRR: [...p.takeProfit.rr] } : {}),
      ...(p.takeProfit.trailAfterR !== undefined ? { trailAfterR: p.takeProfit.trailAfterR } : {}),
    });
  if (p.trailing)
    Object.assign(paper, {
      trailAfterR: p.trailing.afterR,
      trailGiveBackPct: p.trailing.giveBackPct,
      floorAtR: p.trailing.floorAtR,
      floorKeepR: p.trailing.floorKeepR,
      trailAtrMult: 0,
      trailDistanceR: 0,
      trailSteps: [],
      trailStall: undefined,
    });
  if (p.profitFloor)
    Object.assign(paper, { floorAtR: p.profitFloor.afterR, floorKeepR: p.profitFloor.keepR });
  if (p.maxStopLossPct !== undefined)
    paper.maxStopLossPct =
      paper.maxStopLossPct > 0 ? Math.min(paper.maxStopLossPct, p.maxStopLossPct) : p.maxStopLossPct;
  if (sourceReader(p.scannerId))
    Object.assign(paper, { tpSplit: [0, 0, 1], fallbackRR: [0, 0, 0], scriptTargets: 'use' });
  const result = {
    ...lifecycleIdentity(paper),
    ...(p.profitFloor ? { profitFloor: structuredClone(p.profitFloor) } : {}),
    ...(p.failedTradeExit ? { failedTradeExit: p.failedTradeExit } : {}),
    ...(p.exitPolicy ? { exitPolicy: p.exitPolicy } : {}),
    ...(p.basket ? { basket: p.basket, basketAccountingVersion: BASKET_ACCOUNTING_VERSION as 2 } : {}),
    id: p.id,
    revision: p.revision,
    executionVersion: CAUSAL_CANDLE_VERSION,
    sourceHash,
    reading: sc ? structuredClone(sc) : null,
    sourceScannerId: p.scannerId,
    variant: p.variant,
    symbol: p.symbol,
    tf: p.tf,
    paper,
    exitMode,
    requireAtrStop: Boolean(paper.skipScriptStops),
    referenceEquity: p.referenceEquity,
    maxHoldMinutes: p.maxHoldMinutes,
    ...(p.takeProfit ? { takeProfit: structuredClone(p.takeProfit) } : {}),
    ...(p.label ? { label: p.label } : {}),
    ...(p.comparison ? { comparison: structuredClone(p.comparison) } : {}),
  };
  if (
    p.basket &&
    (paper.sizingMode !== 'margin' ||
      paper.marginPerTrade !== 150 ||
      !(paper.maxStopLossPct! > 0) ||
      Object.keys(sc?.inputs ?? {}).length)
  )
    throw Error('basket requires $150 margin, a stop cap and reviewed default inputs');
  const native = nativeReentry(p.scannerId, sc?.reader);
  if (p.setupLifecycle && (!sourceHash || exitMode === 'levels'))
    throw Error('setup lifecycle requires pinned source and explicit script exits');
  const versioned = {
    ...result,
    ...(p.makerFill ? { makerFill: p.makerFill } : {}),
    ...(sc?.reader === 3 || p.basket || sourceReader(p.scannerId) || plotLifecycle(p.scannerId)
      ? { partialExitVersion: 1 as const }
      : {}),
    ...(p.setupLifecycle ? { setupLifecycle: p.setupLifecycle } : {}),
    ...(native ? { reversalEntryVersion: 1 as const, nativeReentryVersion: 1 as const } : {}),
    ...(p.readingOverride ? { readingOverride: structuredClone(p.readingOverride) } : {}),
  };
  // Presentation/grouping edits must not reset evidence for an identical policy.
  // A reading experiment chooses its own cell and enabled state. Account allocation edits
  // must not split its evidence or make a held position look like a different policy.
  // Keep full metadata in the snapshot; exclude only these non-behavioural fields from its
  // identity. Legacy exit experiments keep their historical signature convention.
  const readingIdentity =
    p.readingOverride && sc
      ? Object.fromEntries(
          Object.entries(sc).filter(
            ([k]) => !['enabled', 'hidden', 'symbols', 'timeframes', 'pairs'].includes(k),
          ),
        )
      : sc;
  const identity = { ...versioned, ...(p.readingOverride ? { reading: readingIdentity } : {}) };
  delete identity.label;
  delete identity.comparison;
  const signature = createHash('sha256')
    .update(stable({ result: identity, sourceHash, reading: readingIdentity, regime: cfg.risk.regime }))
    .digest('hex')
    .slice(0, 12);
  return { ...versioned, signature };
}
export function planEvents(events: ScanEvent[], bars: Bar[], p: ExecutionPlanSnapshot): ScanEvent[] {
  // Own exits are the author's stop and targets as written: the scanner's ATR entry protection would strip them, and a
  // partial strategy exit cannot be replicated, so it is dropped rather than closing the whole position early.
  if (p.exitPolicy === 'own-exits' || p.setupLifecycle)
    return events.filter((ev) => !(ev.kind === 'exit' && ev.partial));
  return p.variant === 'current'
    ? events.map((ev) => protectEntry(ev, p.reading?.entryProtection))
    : adaptPlan(events, bars, p.variant);
}
export function planBacktest(p: ExecutionPlanSnapshot) {
  if (p.setupLifecycle)
    throw Error(
      'setup lifecycle requires causal event/tick/depth replay; candle-only backtest is unsupported',
    );
  if (p.makerFill)
    throw Error('maker fill study requires recorded ticks and depth; candles cannot qualify it');
  if (p.failedTradeExit)
    throw Error('two-bar exit requires causal tick/depth replay; candle-only backtest is unsupported');
  if (p.sourceScannerId === PRECISION_NATIVE)
    throw Error('Precision native lifecycle requires causal shadow replay');
  if (p.basket)
    throw Error(
      'basket execution requires stateful shadow replay; single-position candle backtest is unsupported',
    );
  const le = p.paper.limitEntry;
  return {
    cfg: p.paper,
    exitMode: p.exitMode,
    scannerExitResolved: true as const,
    requireAtrStop: p.requireAtrStop,
    ...(p.reading?.reader === 3 || plotLifecycle(p.sourceScannerId)
      ? { scriptStopAmendments: 'after-close-v1' as const }
      : {}),
    executionPlan: p,
    entry: le?.enabled
      ? { pullbackAtr: le.atr, pullbackBars: le.bars, limitWhenFlatOnly: true as const }
      : undefined,
  };
}
export function validateExecutionPlans(
  plans: ExecutionPlan[] | undefined,
  tfs: Record<string, number>,
  cfg?: AppConfig,
): string[] {
  if (plans === undefined) return [];
  if (!Array.isArray(plans)) return ['executionPlans must be an array'];
  const errors: string[] = [],
    ids = new Set<string>();
  if (plans.length > MAX_RESEARCH_PLANS)
    errors.push(`executionPlans supports at most ${MAX_RESEARCH_PLANS} research plans`);
  for (const p of plans) {
    if (!p || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(p.id ?? '') || ids.has(p.id))
      errors.push('executionPlans requires unique safe ids');
    if (!p) continue;
    ids.add(p.id);
    if (sourceReader(p.scannerId) && cfg) {
      const sc = cfg.scanners[p.scannerId];
      if (
        !sc ||
        sc.enabled ||
        p.readingOverride?.reader !== 2 ||
        p.variant !== 'current' ||
        p.basket ||
        p.takeProfit ||
        p.trailing ||
        p.failedTradeExit ||
        p.profitFloor ||
        p.maxHoldMinutes !== undefined ||
        (p.scannerId === PRECISION_NATIVE &&
          (p.exitPolicy !== 'own-exits' || p.setupLifecycle !== SETUP_LIFECYCLE))
      )
        errors.push(`executionPlans.${p.id}: updated native reader requires its tested shadow lifecycle`);
    }
    if (
      p.setupLifecycle !== undefined &&
      (p.setupLifecycle !== SETUP_LIFECYCLE ||
        p.variant !== 'current' ||
        p.basket ||
        p.makerFill ||
        p.takeProfit ||
        p.trailing ||
        p.profitFloor ||
        p.failedTradeExit ||
        p.maxHoldMinutes !== undefined ||
        !p.readingOverride ||
        ![2, 3].includes(p.readingOverride.reader ?? 0) ||
        p.readingOverride.invert ||
        (cfg && cfg.scanners[p.scannerId]?.exitMode === 'levels' && p.exitPolicy !== 'own-exits'))
    )
      errors.push(
        `executionPlans.${p.id}: setup lifecycle requires a versioned current reading with explicit exits and unchanged entry/exit settings`,
      );
    // V1 is a frozen SOL study. V2 can compare any configured resting maker
    // setup, using the research depth feed; it never enables account copying.
    const makerSource =
      p.makerFill === 'tick-depth-v1'
        ? (p.scannerId === SOL_MAKER_FILTER_SOURCE || solFilterPlan(p)) &&
          p.symbol === 'SOLUSD' &&
          p.tf === '15m'
        : p.makerFill === 'tick-depth-v2' &&
          !!cfg?.scanners[p.scannerId] &&
          !!entryPolicy(cfg, p.tf, 'account', { scannerId: p.scannerId });
    if (
      p.makerFill !== undefined &&
      (!makerSource ||
        p.variant !== 'current' ||
        p.basket ||
        p.readingOverride ||
        p.takeProfit ||
        p.trailing ||
        p.exitPolicy ||
        (p.comparison && p.comparison.kind !== 'maker-fill') ||
        p.failedTradeExit ||
        p.profitFloor ||
        p.maxHoldMinutes !== undefined)
    )
      errors.push(
        `executionPlans.${p.id}: tick-depth maker requires a configured resting maker setup and unchanged exits`,
      );
    if (p.scannerId === SOL_MAKER_FILTER_OFF && !solFilterPlan(p))
      errors.push(`executionPlans.${p.id}: filter-off scanner requires its versioned SOL study`);
    if (
      typeof p.id === 'string' &&
      p.id.startsWith(SOL_FILTER_PLAN_PREFIX) &&
      (!solFilterPlan(p) ||
        p.variant !== 'current' ||
        p.referenceEquity !== 1000 ||
        p.basket ||
        p.readingOverride ||
        p.takeProfit ||
        p.trailing ||
        p.exitPolicy ||
        p.comparison ||
        p.failedTradeExit ||
        p.profitFloor ||
        p.maxHoldMinutes !== undefined ||
        p.maxStopLossPct !== undefined ||
        (p.id.endsWith('-tick') ? p.makerFill !== 'tick-depth-v1' : p.makerFill !== undefined))
    )
      errors.push(`executionPlans.${p.id}: filter study must retain current entry, exits and risk`);
    // Validate effective basket prerequisites at save time, using the same policy
    // resolver as execution (including symbol/scanner overrides and the plan cap).
    if (p.basket && cfg) {
      try {
        planSnapshot(cfg, p);
      } catch (error) {
        errors.push(
          `executionPlans.${p.id}: ${error instanceof Error ? error.message : 'invalid effective basket policy'}`,
        );
      }
    }
    if (p.exitPolicy === 'own-exits') {
      // Shadow research only: the author's own entry with the author's own exit. No ladder, trail, floor or early cut, so a
      // plan that also asks for one is a different experiment. The stop ceiling may tighten but never relaxes (checked below).
      if (
        p.variant !== 'current' ||
        p.takeProfit ||
        p.trailing ||
        p.basket ||
        p.maxHoldMinutes !== undefined ||
        p.readingOverride?.invert ||
        p.comparison?.kind === 'exit-policy'
      )
        errors.push(
          `executionPlans.${p.id}: own exits require the current reading with no target, trail, basket, hold limit or inversion`,
        );
    } else if (
      p.exitPolicy !== undefined &&
      (p.exitPolicy !== 'account-ladder' ||
        p.comparison?.kind !== 'exit-policy' ||
        p.comparison.role !== 'control')
    )
      errors.push(`executionPlans.${p.id}: account ladder requires an explicit exit-policy control`);
    if (p.comparison?.kind === 'exit-policy') {
      const sc = cfg?.scanners[p.scannerId];
      if (
        (!MARKITTICK_NATIVE[p.scannerId] && !upstreamLifecycle(p.scannerId)) ||
        p.variant !== 'current' ||
        !p.readingOverride ||
        p.takeProfit ||
        p.trailing ||
        p.basket ||
        p.maxHoldMinutes !== undefined ||
        p.readingOverride.invert ||
        p.readingOverride.reader !== 2 ||
        Object.keys(p.readingOverride).some((k) => !['version', 'reader'].includes(k)) ||
        (cfg &&
          (sc?.reader !== 2 ||
            sc?.entryProtection !== 'native' ||
            sc?.exitMode !== (upstreamLifecycle(p.scannerId) ? 'both' : 'levels')))
      )
        errors.push(
          `executionPlans.${p.id}: exit comparison requires a validated native bracket or upstream lifecycle and unmodified entry policy`,
        );
    }
    if (
      p.basket !== undefined &&
      (p.basket !== 'rsi-volume-ladder-v1' ||
        p.scannerId !== BASKET_SCANNER ||
        p.variant !== 'current' ||
        !p.readingOverride ||
        p.takeProfit ||
        p.trailing ||
        p.comparison)
    )
      errors.push(
        `executionPlans.${p.id}: basket requires its versioned source and unmodified native bracket`,
      );
    if (
      plotLifecycle(p.scannerId) &&
      (p.variant !== 'current' ||
        !p.readingOverride ||
        p.trailing ||
        p.takeProfit ||
        p.basket ||
        p.readingOverride.invert ||
        (p.readingOverride.reader !== undefined && p.readingOverride.reader !== 2))
    )
      errors.push(
        `executionPlans.${p.id}: native plot lifecycle requires its versioned current reading and native exit policy`,
      );
    if (p.scannerId === BASKET_SCANNER && !p.basket)
      errors.push(`executionPlans.${p.id}: basket source requires its execution adapter`);
    if (p.readingOverride !== undefined) {
      const r = p.readingOverride;
      if (
        !r ||
        !Number.isInteger(r.version) ||
        r.version < 1 ||
        Object.keys(r).some(
          (k) =>
            ![
              'version',
              'reader',
              'sources',
              'labels',
              'sides',
              'labelStyles',
              'invert',
              'edge',
              'signalContract',
            ].includes(k),
        ) ||
        p.variant !== 'current'
      )
        errors.push(`executionPlans.${p.id}: invalid reading version or override`);
      if (r?.reader === 3 && !willyNativeReady(p.scannerId))
        errors.push(
          `executionPlans.${p.id}: reader 3 requires a validated Willy adapter or non-trading role`,
        );
      if (r?.reader === 3 && r.invert)
        errors.push(`executionPlans.${p.id}: native reader cannot invert its contract`);
      const contractError = entryContractError(p.scannerId, { ...cfg?.scanners[p.scannerId], ...r });
      if (contractError) errors.push(`executionPlans.${p.id}: ${contractError}`);
      if (
        r?.signalContract &&
        (!p.comparison ||
          p.setupLifecycle ||
          p.exitPolicy ||
          p.makerFill ||
          p.trailing ||
          p.takeProfit ||
          p.profitFloor ||
          p.failedTradeExit ||
          p.maxHoldMinutes !== undefined)
      )
        errors.push(
          `executionPlans.${p.id}: signal contract comparison must retain current exits and execution`,
        );
      const readerError = readerContractError(p.scannerId, r?.reader, r?.sides);
      if (readerError) errors.push(`executionPlans.${p.id}: ${readerError}`);
      const styleError = labelStyleContractError(r?.reader, r?.labelStyles);
      if (styleError) errors.push(`executionPlans.${p.id}: ${styleError}`);
      if (r?.reader !== undefined && ![1, 2, 3, 4].includes(r.reader))
        errors.push(`executionPlans.${p.id}: invalid reader`);
      if (r?.reader === 4 && !INTEGRITY_READERS.has(p.scannerId))
        errors.push(`executionPlans.${p.id}: reader 4 requires a reviewed entry-integrity adapter`);
      if (
        r?.sources !== undefined &&
        (!Array.isArray(r.sources) ||
          r.sources.some((v) => !['alert', 'alertcondition', 'shape', 'derived', 'label'].includes(v)))
      )
        errors.push(`executionPlans.${p.id}: invalid reading sources`);
      if (
        r?.labels !== undefined &&
        (!Array.isArray(r.labels) || r.labels.some((v) => typeof v !== 'string' || !v.trim()))
      )
        errors.push(`executionPlans.${p.id}: invalid reading labels`);
      if (
        r?.sides !== undefined &&
        (!r.sides ||
          Array.isArray(r.sides) ||
          typeof r.sides !== 'object' ||
          Object.values(r.sides).some((v) => !['long', 'short', 'none'].includes(v)))
      )
        errors.push(`executionPlans.${p.id}: invalid reading sides`);
      if (
        ['invert', 'edge'].some(
          (k) => r?.[k as 'invert' | 'edge'] !== undefined && typeof r[k as 'invert' | 'edge'] !== 'boolean',
        )
      )
        errors.push(`executionPlans.${p.id}: invalid reading flags`);
    }
    if (
      typeof p.enabled !== 'boolean' ||
      !Number.isInteger(p.revision) ||
      p.revision < 1 ||
      typeof p.scannerId !== 'string' ||
      !p.scannerId ||
      p.scannerId.startsWith('plan:') ||
      typeof p.symbol !== 'string' ||
      !p.symbol ||
      !(p.tf in tfs) ||
      !['current', 'native', 'atr'].includes(p.variant)
    )
      errors.push(`executionPlans.${p.id}: invalid cell, version or variant`);
    if (!Number.isFinite(p.referenceEquity) || p.referenceEquity <= 0)
      errors.push(`executionPlans.${p.id}: positive referenceEquity required`);
    if (p.maxHoldMinutes !== undefined && (!Number.isFinite(p.maxHoldMinutes) || p.maxHoldMinutes <= 0))
      errors.push(`executionPlans.${p.id}: maxHoldMinutes must be positive`);
    if (p.label !== undefined && (typeof p.label !== 'string' || !p.label.trim() || p.label.length > 120))
      errors.push(`executionPlans.${p.id}: label must be 1..120 characters`);
    if (
      p.maxStopLossPct !== undefined &&
      (!Number.isFinite(p.maxStopLossPct) || p.maxStopLossPct <= 0 || p.maxStopLossPct > 3)
    )
      errors.push(`executionPlans.${p.id}: research stop-risk ceiling must be >0 and <=3%`);
    if (p.trailing !== undefined) {
      const t = p.trailing;
      if (
        !t ||
        ![t.afterR, t.giveBackPct, t.floorAtR, t.floorKeepR].every(Number.isFinite) ||
        t.afterR <= 0 ||
        t.afterR > 10 ||
        t.giveBackPct <= 0 ||
        t.giveBackPct >= 100 ||
        t.floorAtR < 0 ||
        t.floorAtR > 10 ||
        t.floorKeepR < 0 ||
        (t.floorAtR === 0 ? t.floorKeepR !== 0 : t.floorKeepR >= t.floorAtR)
      )
        errors.push(`executionPlans.${p.id}: invalid profit-capture trail or floor`);
      if (p.takeProfit?.trailAfterR !== undefined)
        errors.push(`executionPlans.${p.id}: specify trail activation in only one place`);
    }
    if (
      p.comparison !== undefined &&
      (!p.comparison ||
        !/^[a-z0-9][a-z0-9-]{0,79}$/.test(p.comparison.group ?? '') ||
        !['control', 'candidate'].includes(p.comparison.role) ||
        (p.comparison.kind !== undefined &&
          ![
            'exit-policy',
            'two-bar',
            'profit-floor',
            'maker-fill',
            'setup-lifecycle',
            'source-update',
          ].includes(p.comparison.kind)))
    )
      errors.push(`executionPlans.${p.id}: invalid comparison group or role`);
    if (
      p.comparison?.kind === 'maker-fill' &&
      (p.variant !== 'current' ||
        p.readingOverride ||
        p.trailing ||
        p.takeProfit ||
        p.failedTradeExit ||
        p.profitFloor ||
        p.basket ||
        p.maxHoldMinutes !== undefined ||
        p.exitPolicy !== undefined)
    )
      errors.push(`executionPlans.${p.id}: maker study requires unchanged entries, exits and reading`);
    if (
      p.failedTradeExit !== undefined &&
      (p.failedTradeExit !== TWO_BAR_EXIT ||
        p.comparison?.kind !== 'two-bar' ||
        p.comparison.role !== 'candidate')
    )
      errors.push(`executionPlans.${p.id}: two-bar exit requires its explicit shadow candidate`);
    if (
      p.comparison?.kind === 'two-bar' &&
      (!isTwoBarCell(p.scannerId, p.symbol, p.tf) ||
        p.variant !== 'current' ||
        p.readingOverride ||
        p.trailing ||
        p.takeProfit ||
        p.profitFloor ||
        p.basket ||
        p.maxHoldMinutes !== undefined ||
        p.exitPolicy !== undefined)
    )
      errors.push(
        `executionPlans.${p.id}: two-bar study requires the reviewed Trend Impulse cell and unchanged entry/exit policy`,
      );
    if (p.profitFloor !== undefined) {
      const f = p.profitFloor;
      if (
        !f ||
        ![f.afterR, f.keepR].every(Number.isFinite) ||
        f.afterR <= 0 ||
        f.afterR > 10 ||
        f.keepR < 0 ||
        f.keepR >= f.afterR ||
        p.comparison?.kind !== 'profit-floor' ||
        p.comparison.role !== 'candidate'
      )
        errors.push(`executionPlans.${p.id}: profit floor requires a valid explicit shadow candidate`);
    }
    if (
      p.comparison?.kind === 'profit-floor' &&
      (p.variant !== 'current' ||
        p.readingOverride ||
        p.trailing ||
        p.takeProfit ||
        p.failedTradeExit ||
        p.basket ||
        p.maxHoldMinutes !== undefined ||
        p.exitPolicy !== undefined)
    )
      errors.push(`executionPlans.${p.id}: floor-only study requires unchanged entry and other exits`);
    if (p.takeProfit !== undefined) {
      const tp = p.takeProfit;
      if (!tp || !['native', 'r'].includes(tp.mode) || p.variant === 'current')
        errors.push(`executionPlans.${p.id}: target experiments require a native/ATR level-exit plan`);
      if (
        !Array.isArray(tp?.split) ||
        tp.split.length !== 3 ||
        !tp.split.every((n) => Number.isFinite(n) && n >= 0 && n <= 1) ||
        Math.abs(tp.split.reduce((a, b) => a + b, 0) - 1) > 1e-6
      )
        errors.push(`executionPlans.${p.id}: TP split must be three fractions summing to one`);
      if (
        tp?.mode === 'r' &&
        (!Array.isArray(tp.rr) ||
          tp.rr.length !== 3 ||
          !tp.rr.every((n, i, a) => Number.isFinite(n) && n > 0 && (i === 0 || n > a[i - 1])))
      )
        errors.push(`executionPlans.${p.id}: TP R ladder must be three increasing positive values`);
      if (tp?.mode === 'native' && tp.rr !== undefined)
        errors.push(`executionPlans.${p.id}: native targets cannot specify an R ladder`);
      if (
        tp?.trailAfterR !== undefined &&
        (!Number.isFinite(tp.trailAfterR) || tp.trailAfterR < 0 || tp.trailAfterR > 10)
      )
        errors.push(`executionPlans.${p.id}: TP trail activation must be 0..10R`);
    }
  }
  const filterPlans = plans.filter(
    (p) => typeof p?.id === 'string' && p.id.startsWith(SOL_FILTER_PLAN_PREFIX),
  );
  if (filterPlans.length) {
    if (
      filterPlans.length !== 4 ||
      filterPlans.some((p) => !solFilterPlan(p)) ||
      new Set(filterPlans.map((p) => p.enabled)).size !== 1
    )
      errors.push('SOL filter study requires all four arms with the same enabled state');
    if (cfg) {
      const on = cfg.scanners[SOL_MAKER_FILTER_SOURCE],
        off = cfg.scanners[SOL_MAKER_FILTER_OFF];
      const normalized = (s: ScannerConfig | undefined) => {
        if (!s) return null;
        const { enabled: _e, hidden: _h, symbols: _s, timeframes: _t, pairs: _p, ...c } = structuredClone(s);
        if (c.inputs) {
          delete c.inputs.TrendFilter;
          if (!Object.keys(c.inputs).length) delete c.inputs;
        }
        return c;
      };
      if (
        !on ||
        !off ||
        off.enabled ||
        off.inputs?.TrendFilter !== false ||
        on.inputs?.TrendFilter === false ||
        on.inputs?.['Filter by Trend'] !== undefined ||
        stable(normalized(on)) !== stable(normalized(off))
      )
        errors.push(
          'SOL filter study scanners must differ only in TrendFilter, with research scanner disabled',
        );
    }
  }
  for (const group of new Set(plans.filter((p) => p?.comparison).map((p) => p.comparison!.group))) {
    const pair = plans.filter((p) => p?.comparison?.group === group);
    if (pair.some((p) => p.comparison?.kind === 'setup-lifecycle')) {
      const control = pair.find((p) => p.comparison?.role === 'control'),
        candidate = pair.find((p) => p.comparison?.role === 'candidate');
      const identity = (p: ExecutionPlan) =>
        Object.fromEntries(
          Object.entries(p).filter(([k]) => !['id', 'label', 'comparison', 'setupLifecycle'].includes(k)),
        );
      if (
        pair.length !== 2 ||
        !control ||
        !candidate ||
        pair.some((p) => p.comparison?.kind !== 'setup-lifecycle') ||
        control.setupLifecycle !== undefined ||
        candidate.setupLifecycle !== SETUP_LIFECYCLE ||
        stable(identity(control)) !== stable(identity(candidate))
      )
        errors.push(
          `executionPlans comparison ${group}: lifecycle arms must differ only in confirmed-exit handling`,
        );
    }
    if (pair.some((p) => p.comparison?.kind === 'maker-fill')) {
      const control = pair.find((p) => p.comparison?.role === 'control'),
        candidate = pair.find((p) => p.comparison?.role === 'candidate');
      const identity = (p: ExecutionPlan) =>
        Object.fromEntries(
          Object.entries(p).filter(([k]) => !['id', 'label', 'comparison', 'makerFill'].includes(k)),
        );
      if (
        pair.length !== 2 ||
        !control ||
        !candidate ||
        pair.some((p) => p.comparison?.kind !== 'maker-fill') ||
        control.makerFill !== undefined ||
        candidate.makerFill !== 'tick-depth-v2' ||
        stable(identity(control)) !== stable(identity(candidate))
      )
        errors.push(`executionPlans comparison ${group}: maker arms must differ only in their fill model`);
    }
    if (pair.some((p) => p.comparison?.kind === 'exit-policy')) {
      const control = pair.find((p) => p.comparison?.role === 'control'),
        candidate = pair.find((p) => p.comparison?.role === 'candidate');
      const identity = (p: ExecutionPlan) =>
        Object.fromEntries(
          Object.entries(p).filter(([k]) => !['id', 'label', 'comparison', 'exitPolicy'].includes(k)),
        );
      if (
        pair.length !== 2 ||
        !control ||
        !candidate ||
        pair.some((p) => p.comparison?.kind !== 'exit-policy') ||
        control.exitPolicy !== 'account-ladder' ||
        candidate.exitPolicy !== undefined ||
        stable(identity(control)) !== stable(identity(candidate))
      )
        errors.push(
          `executionPlans comparison ${group}: exit policies must share exactly the same source, reading, entry and risk settings`,
        );
    }
    if (pair.some((p) => p.comparison?.kind === 'two-bar')) {
      const control = pair.find((p) => p.comparison?.role === 'control'),
        candidate = pair.find((p) => p.comparison?.role === 'candidate');
      const identity = (p: ExecutionPlan) =>
        Object.fromEntries(
          Object.entries(p).filter(([k]) => !['id', 'label', 'comparison', 'failedTradeExit'].includes(k)),
        );
      if (
        pair.length !== 2 ||
        !control ||
        !candidate ||
        pair.some((p) => p.comparison?.kind !== 'two-bar') ||
        control.failedTradeExit !== undefined ||
        candidate.failedTradeExit !== TWO_BAR_EXIT ||
        stable(identity(control)) !== stable(identity(candidate))
      )
        errors.push(
          `executionPlans comparison ${group}: two-bar arms must differ only in the failed-trade exit`,
        );
    }
    if (pair.some((p) => p.comparison?.kind === 'profit-floor')) {
      const control = pair.find((p) => p.comparison?.role === 'control'),
        candidate = pair.find((p) => p.comparison?.role === 'candidate');
      const identity = (p: ExecutionPlan) =>
        Object.fromEntries(
          Object.entries(p).filter(([k]) => !['id', 'label', 'comparison', 'profitFloor'].includes(k)),
        );
      if (
        pair.length !== 2 ||
        !control ||
        !candidate ||
        pair.some((p) => p.comparison?.kind !== 'profit-floor') ||
        control.profitFloor !== undefined ||
        !candidate.profitFloor ||
        stable(identity(control)) !== stable(identity(candidate))
      )
        errors.push(`executionPlans comparison ${group}: floor arms must differ only in the profit floor`);
    }
    if (pair.some((p) => p.comparison?.kind === 'source-update')) {
      const a = pair.find((p) => p.comparison?.role === 'control'),
        b = pair.find((p) => p.comparison?.role === 'candidate');
      const normalized = (p: ExecutionPlan | undefined) =>
        p
          ? Object.fromEntries(
              Object.entries(p).filter(([k]) => !['id', 'label', 'scannerId', 'comparison'].includes(k)),
            )
          : null;
      if (
        pair.length !== 2 ||
        a?.scannerId !== 'fisher-transform-of-williams-r-divergence' ||
        b?.scannerId !== FISHER_UPDATED ||
        pair.some((p) => p.comparison?.kind !== 'source-update') ||
        stable(normalized(a)) !== stable(normalized(b))
      )
        errors.push(
          `executionPlans comparison ${group}: Fisher source arms must retain identical policy and reading`,
        );
    }
    if (pair.some((p) => p.readingOverride?.signalContract)) {
      const a = pair.find((p) => p.comparison?.role === 'control'),
        b = pair.find((p) => p.comparison?.role === 'candidate');
      const identity = (p: ExecutionPlan | undefined) =>
        p
          ? Object.fromEntries(
              Object.entries(p).filter(
                ([k]) => !['id', 'label', 'readingOverride', 'comparison'].includes(k),
              ),
            )
          : null;
      if (
        pair.length !== 2 ||
        !a ||
        !b ||
        a.readingOverride?.signalContract ||
        !b.readingOverride?.signalContract ||
        stable(identity(a)) !== stable(identity(b))
      )
        errors.push(`executionPlans comparison ${group}: contract arms must differ only in reading`);
    }
    const comparable = (p: ExecutionPlan) => [
      p.comparison?.kind === 'source-update' ? 'fisher-source' : p.scannerId,
      p.symbol,
      p.tf,
      p.variant,
      p.referenceEquity,
      p.maxStopLossPct,
      p.maxHoldMinutes,
      p.enabled,
      p.takeProfit,
    ];
    if (
      pair.length !== 2 ||
      new Set(pair.map((p) => p.comparison!.role)).size !== 2 ||
      stable(comparable(pair[0])) !== stable(comparable(pair[1]))
    )
      errors.push(
        `executionPlans comparison ${group}: control and candidate must share source, entry/target policy, sizing and enabled state`,
      );
  }
  return errors;
}
