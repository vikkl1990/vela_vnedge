// The stateless part of entry admission, as ordered lists of named gates.
// Each gate answers from the signal, its context and a small view of the book; none reads or
// changes positions, prices or sizes. The engine and research tools run the same lists.
import { BASKET_SCANNER } from './basket.ts';
import type { ExecutionPlanSnapshot } from './executionPlans.ts';
import { sourceReader } from '../scanners/sourceReaders.ts';
import { SOL_MAKER_FILTER_OFF } from '../scanners/solMakerExperiment.ts';
import type { ScanEvent, Side } from '../scanners/extractor.ts';
import {
  ethScannerPaperFor,
  isEthScalpCell,
  paperOnlyCell,
  TF_SECONDS,
  type AppConfig,
  type PaperConfig,
} from '../config.ts';

/** What a gate may know about the book it is admitting into. */
export interface EntryGateEnv {
  /** 0 = account, 2 = research shadow. */
  book: number;
  /** The runtime configuration, not a cell's scoped copy. */
  config: AppConfig;
  /** An executor mirrors this book's orders to an exchange. */
  executionIntent: boolean;
  causalExits: boolean;
  fillMode: string;
  /** ETH Paper may hold a long and a short for one scanner and frame at once. */
  independentEthSides: boolean;
  /** Both the depth admission gate and the depth price source are wired. */
  depthPolicy: boolean;
  /** Stateful checks the engine owns; a gate only asks for their verdict. */
  alignmentBlock?: (cell: GateCell, side: Side, at: number) => string | null | undefined;
  exchangeBlock?: (symbol: string, at: number) => string | null | undefined;
}
export interface GateCell {
  scannerId: string;
  symbol: string;
  tf: string;
  at: number;
  executionPlan?: ExecutionPlanSnapshot;
  sizeScale?: number;
}
export interface EntryGateInput {
  ev: Pick<ScanEvent, 'side' | 'barTime'>;
  ctx: GateCell;
  /** The cell's scoped Paper configuration, where a gate needs it. */
  paper?: PaperConfig;
  /** A planned reclaim order re-entering admission: its signal age was judged when it was set up. */
  planned?: boolean;
}
export interface EntryGate {
  name: string;
  check(env: EntryGateEnv, input: EntryGateInput): string | null;
}

/** Seconds since the signal's bar closed; 0 when the bar or frame is unknown, so no age gate applies. */
export function signalAgeSec(ev: Pick<ScanEvent, 'barTime'>, tf: string, at: number): number {
  const tfSec = TF_SECONDS[tf] ?? 0;
  if (!ev.barTime || !tfSec) return 0;
  return (at - (ev.barTime + tfSec * 1000)) / 1000;
}

export function paperOnlyRefusal(env: EntryGateEnv, cell: { symbol: string; tf: string }): string | null {
  const cfg = env.config;
  if (cfg.runtimeProfile === 'eth-scalping' && (env.book !== 0 || !isEthScalpCell(cell)))
    return 'ETH scalping profile permits only ETH Paper entries';
  return paperOnlyCell(cfg, cell) && (env.book !== 0 || cfg.execution.mode !== 'paper' || env.executionIntent)
    ? 'cell reserved for paper execution'
    : null;
}

export function scannerPaperRefusal(
  env: EntryGateEnv,
  cell: { symbol: string; tf: string; executionPlan?: ExecutionPlanSnapshot },
  paper: PaperConfig,
): string | null {
  const live = ethScannerPaperFor(env.config, cell, env.book);
  if (!live && !paper.ethScannerPaper) return null;
  if (
    (live?.reversion30m4h === 'enforce' || paper.ethScannerPaper?.reversion30m4h === 'enforce') &&
    (live?.reversion30m4h !== paper.ethScannerPaper?.reversion30m4h ||
      env.config.runtimeProfile !== 'eth-scalping' ||
      paper.ethScannerPaper?.executionModel !== 'coordinated-depth-v1')
  )
    return 'ETH Paper reversion policy changed or unavailable';
  if (
    (live?.independentSides === true || paper.ethScannerPaper?.independentSides === true) &&
    (!env.independentEthSides ||
      paper.ethScannerPaper?.independentSides !== true ||
      paper.ethScannerPaper.executionModel !== 'coordinated-depth-v1')
  )
    return 'independent ETH Paper policy changed or unavailable';
  if (
    !live ||
    !paper.ethScannerPaper ||
    !env.causalExits ||
    env.fillMode !== 'simulated' ||
    env.executionIntent ||
    cell.executionPlan ||
    !env.depthPolicy
  )
    return 'scanner entry requires the active ETH Paper depth policy';
  return null;
}

/** Where a signal may trade at all: decided before anything is recorded for it. */
export const ORIGIN_GATES: EntryGate[] = [
  { name: 'paper-only-cell', check: (env, { ctx }) => paperOnlyRefusal(env, ctx) },
  {
    name: 'native-profile-shadow',
    check: (env, { ctx }) =>
      sourceReader(ctx.executionPlan?.sourceScannerId ?? ctx.scannerId) &&
      (!ctx.executionPlan ||
        env.book !== 2 ||
        env.config.execution.mode !== 'paper' ||
        env.executionIntent ||
        !env.causalExits)
        ? 'updated native profile requires tested causal shadow execution'
        : null,
  },
  {
    name: 'sol-variant-plan',
    check: (_env, { ctx }) =>
      ctx.scannerId === SOL_MAKER_FILTER_OFF && !ctx.executionPlan
        ? 'SOL trend-filter variant requires an isolated research plan'
        : null,
  },
  {
    name: 'basket-plan',
    check: (_env, { ctx }) =>
      ctx.scannerId === BASKET_SCANNER && !ctx.executionPlan?.basket
        ? 'basket scanner requires an isolated execution plan'
        : null,
  },
];

/** Checked first in admission, before a position, price or size is looked at. */
export const PRECHECK_GATES: EntryGate[] = [
  {
    name: 'timeframe-alignment',
    check: (env, { ev, ctx }) => env.alignmentBlock?.(ctx, ev.side!, ctx.at) || null,
  },
  {
    name: 'size-scale',
    check: (_env, { ctx }) =>
      ctx.sizeScale !== undefined &&
      !(Number.isFinite(ctx.sizeScale) && ctx.sizeScale > 0 && ctx.sizeScale <= 1)
        ? 'invalid entry size scale'
        : null,
  },
  { name: 'exchange-status', check: (env, { ctx }) => env.exchangeBlock?.(ctx.symbol, ctx.at) || null },
  {
    // A signal acted on long after its bar closed could not have been taken at these prices
    // (restarts and deep queues used to replay bar-old signals straight into the book).
    name: 'signal-age',
    check: (_env, { ev, ctx, paper, planned }) => {
      const maxAge = paper?.maxSignalAgeSec ?? 0;
      if (!(maxAge > 0) || planned) return null;
      const age = signalAgeSec(ev, ctx.tf, ctx.at);
      return age > maxAge ? `stale signal: bar closed ${age.toFixed(0)}s ago (max ${maxAge}s)` : null;
    },
  },
];

/** The first gate in `gates` that refuses, with its name; null when all pass. */
export function firstRefusal(
  gates: readonly EntryGate[],
  env: EntryGateEnv,
  input: EntryGateInput,
): { gate: string; reason: string } | null {
  for (const g of gates) {
    const reason = g.check(env, input);
    if (reason) return { gate: g.name, reason };
  }
  return null;
}
