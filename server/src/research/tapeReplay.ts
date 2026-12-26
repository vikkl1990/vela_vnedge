/**
 * Replay one scanner's signals against the venue's published trade tape, through the exit engine that trades.
 *
 * What is real: the candles the scanner read (built from the prints), the order in which price reached a
 * stop and a target (one-second path, not an assumption about the inside of a candle), the exit rules
 * (`applyBar` and `applyScriptExit`, unchanged), and the fee rates.
 *
 * What is modelled, and how: there is no order book in the tape. A market order fills at the next print
 * on its own side after `latencyMs`; a post-only limit rests at the last passive touch and fills only if a
 * later order trades through it within `makerWaitMs`, otherwise the trade is missed.
 *
 * With `desk`, each entry is admitted and sized as the ETH Paper desk does it: the scanner must publish a
 * stop that the fill has not crossed, and `sizeContracts` sizes it from the desk's margin and leverage
 * bounds on a fixed wallet. Without it, size is a fixed risk per trade. Either way every signal is judged
 * alone: shared capital, margin lanes, loss limits and the one-entry-per-signal rule are not replayed.
 *
 * Research only. Nothing here reads the account, places an order or changes configuration.
 */
import type { PaperConfig, ExitMode } from '../config.ts';
import type { Bar } from '../data/candleStore.ts';
import type { ScanEvent } from '../scanners/extractor.ts';
import { atrSeries } from '../data/indicators.ts';
import {
  applyBar,
  applyScriptExit,
  openPosition,
  resolveLevels,
  roundTick,
  sizeContracts,
  type Position,
} from '../paper/logic.ts';
import { makerFill, pathBars, takerFill, type Tape } from './deltaTape.ts';

export type EntryStyle = 'taker' | 'maker';
export interface ReplayInput {
  tape: Tape;
  bars: Bar[];
  tfMs: number;
  events: ScanEvent[];
  cfg: PaperConfig;
  exitMode: ExitMode;
  scannerId: string;
  scannerName: string;
  symbol: string;
  tf: string;
  tickSize: number;
  contractValue: number;
  style: EntryStyle;
  /** USD lost if the stop is hit at its price, before fees. Used when `desk` is absent. */
  riskUsd: number;
  /** Size and admit as the ETH Paper desk does, on this wallet. Needs `cfg.ethScannerPaper`. */
  desk?: { equity: number; maxLeverage?: number; maintenanceMarginPct?: number };
  latencyMs: number;
  makerWaitMs: number;
  /** Signals on bars before this time only warm the scanner up. */
  from: number;
  /** Signals decided at or after this time are ignored (a held-out period starts here). */
  until?: number;
  /** Changes under test. Each one is a rule the desk does not apply today. */
  rules?: ReplayRules;
}
export interface ReplayRules {
  /** Take only this side. */
  side?: 'long' | 'short';
  /** Refuse a signal whose own candle already ran more than this many ATRs. */
  maxSignalBarAtr?: number;
  /** Refuse unless the last `erBars` candles moved this efficiently (Kaufman ratio, 0 to 1). */
  minEr?: number;
  erBars?: number;
  /** Take longs only above, shorts only below, an EMA of this many candles. */
  trendEma?: number;
  /** Widen the scanner's stop to at least this many ATRs from the fill. */
  minStopAtr?: number;
  /** Widen the stop to at least this many round-trip fees from the fill. */
  minStopCosts?: number;
  /** Refuse (rather than widen) a signal whose stop is closer than this many round-trip fees. */
  refuseStopUnderCosts?: number;
  /** One target at this multiple of the stop distance, replacing the scanner's targets. */
  targetR?: number;
}
export interface ReplayTrade {
  side: 'long' | 'short';
  signalAt: number;
  entryAt: number;
  exitAt: number;
  entryPrice: number;
  exitPrice: number | null;
  qty: number;
  risk: number;
  fees: number;
  net: number;
  r: number;
  reason: string;
}
export interface ReplayResult {
  style: EntryStyle;
  signals: number;
  trades: ReplayTrade[];
  /** Why a signal did not become a trade. */
  skipped: Record<string, number>;
  /** Positions still open where the tape ends: not counted as trades. */
  open: number;
}

export function replayOnTape(inp: ReplayInput): ReplayResult {
  const { tape, bars, tfMs, cfg, style } = inp;
  const end = tape.n ? tape.at[tape.n - 1] : 0;
  const atr = atrSeries(bars, 14);
  const rules = inp.rules ?? {};
  // Round-trip commission as a fraction of price: what a market entry and a market exit cost together.
  const costFrac = (2 * cfg.feeRatePct * (1 + (cfg.feeTaxPct ?? 0) / 100)) / 100;
  const erBars = rules.erBars ?? 20;
  const er = (i: number) => {
    if (i < erBars) return 0;
    let path = 0;
    for (let k = i - erBars + 1; k <= i; k++) path += Math.abs(bars[k].close - bars[k - 1].close);
    return path > 0 ? Math.abs(bars[i].close - bars[i - erBars].close) / path : 0;
  };
  let ema: number[] | undefined;
  if (rules.trendEma) {
    const k = 2 / (rules.trendEma + 1);
    ema = [];
    for (let i = 0; i < bars.length; i++)
      ema.push(i ? bars[i].close * k + ema[i - 1] * (1 - k) : bars[i].close);
  }
  const indexOf = new Map(bars.map((b, i) => [b.time, i]));
  const skipped: Record<string, number> = {};
  const skip = (why: string) => {
    skipped[why] = (skipped[why] ?? 0) + 1;
  };
  const trades: ReplayTrade[] = [];
  // The desk runs long and short books independently: one open position per side.
  const book: Partial<
    Record<'long' | 'short', { pos: Position; signalAt: number; seen: number; atr: number }>
  > = {};
  let id = 0,
    signals = 0;
  const close = (side: 'long' | 'short') => {
    const held = book[side]!;
    const p = held.pos;
    const net = p.realizedPnl - p.fees;
    trades.push({
      side,
      signalAt: held.signalAt,
      entryAt: p.entryAt,
      exitAt: p.exitAt ?? p.entryAt,
      entryPrice: p.entryPrice,
      exitPrice: p.exitPrice ?? null,
      qty: p.qty,
      risk: p.riskAmount,
      fees: p.fees,
      net,
      r: p.riskAmount > 0 ? net / p.riskAmount : 0,
      reason: p.exitReason ?? 'closed',
    });
    delete book[side];
  };
  /** Walk every open position along the tape up to `to`, second by second. */
  const advance = (to: number) => {
    for (const side of ['long', 'short'] as const) {
      const held = book[side];
      if (!held || held.seen >= to) continue;
      for (const b of pathBars(tape, held.seen, to)) {
        applyBar(held.pos, b, cfg, held.atr);
        if (held.pos.status === 'closed') break;
      }
      held.seen = to;
      if (held.pos.status === 'closed') close(side);
    }
  };
  const ordered = [...inp.events].sort(
    (a, b) => a.barTime - b.barTime || Number(b.kind === 'exit') - Number(a.kind === 'exit'),
  );
  for (const ev of ordered) {
    const decided = ev.barTime + tfMs; // the scanner speaks when its candle has closed
    if (
      decided < inp.from ||
      decided > end ||
      (inp.until !== undefined && ev.kind === 'entry' && decided >= inp.until)
    )
      continue;
    const i = indexOf.get(ev.barTime);
    if (i === undefined) continue;
    advance(decided);
    if (ev.kind === 'exit') {
      for (const side of ['long', 'short'] as const) {
        const held = book[side];
        if (!held || (ev.side && ev.side !== side) || inp.exitMode === 'levels') continue;
        const out = takerFill(tape, decided + inp.latencyMs, side === 'long' ? 'sell' : 'buy', 60_000);
        if (!out) continue;
        advance(out.at);
        if (!book[side]) continue; // its own stop or target got there first
        applyScriptExit(held.pos, ev.exitType ?? 'close', undefined, out.at, cfg, inp.exitMode, out.price, {
          marketPrice: out.price,
          quoted: true,
        });
        if (held.pos.status === 'closed') close(side);
      }
      continue;
    }
    if (ev.kind !== 'entry' || !ev.side) continue;
    signals++;
    if (rules.side && ev.side !== rules.side) {
      skip('rule: other side');
      continue;
    }
    if (
      rules.maxSignalBarAtr &&
      atr[i] > 0 &&
      (bars[i].high - bars[i].low) / atr[i] > rules.maxSignalBarAtr
    ) {
      skip('rule: signal candle already ran');
      continue;
    }
    if (rules.minEr && er(i) < rules.minEr) {
      skip('rule: no clean trend');
      continue;
    }
    if (
      ema &&
      i >= rules.trendEma! &&
      (ev.side === 'long' ? bars[i].close < ema[i] : bars[i].close > ema[i])
    ) {
      skip('rule: against the trend');
      continue;
    }
    if (book[ev.side]) {
      skip('already in a ' + ev.side + ' position');
      continue;
    }
    const order = ev.side === 'long' ? 'buy' : 'sell';
    const sent = decided + inp.latencyMs;
    let fill: { at: number; price: number } | null;
    if (style === 'maker') {
      const rest = makerFill(tape, sent, order, inp.makerWaitMs, inp.tickSize);
      if (!rest) {
        skip('no quote to rest at');
        continue;
      }
      if (!rest.fill) {
        skip('limit not filled');
        continue;
      }
      fill = rest.fill;
    } else {
      fill = takerFill(tape, sent, order, 60_000);
      if (!fill) {
        skip('no print to trade against');
        continue;
      }
    }
    const desk = inp.desk && cfg.ethScannerPaper ? inp.desk : undefined;
    if (desk && ev.sl === undefined) {
      skip('scanner published no stop');
      continue;
    }
    const dir = ev.side === 'long' ? 1 : -1;
    const own = ev.sl !== undefined ? dir * (fill.price - ev.sl) : NaN;
    if (rules.refuseStopUnderCosts && !(own >= rules.refuseStopUnderCosts * costFrac * fill.price)) {
      skip('rule: stop too close for the fees');
      continue;
    }
    // A rule may widen the stop; it never moves it closer than the scanner asked.
    const floor = Math.max(
      rules.minStopAtr && atr[i] > 0 ? rules.minStopAtr * atr[i] : 0,
      rules.minStopCosts ? rules.minStopCosts * costFrac * fill.price : 0,
    );
    const widened = floor > 0 && !(own >= floor);
    const stop = widened ? roundTick(fill.price - dir * floor, inp.tickSize) : ev.sl;
    const targets =
      rules.targetR && stop !== undefined
        ? [roundTick(fill.price + dir * rules.targetR * Math.abs(fill.price - stop), inp.tickSize)]
        : ev.tp;
    // Levels are the scanner's own where it gave them, measured from the price actually paid.
    const lv = resolveLevels(
      { side: ev.side, price: fill.price, sl: stop, tp: targets, atr: atr[i] },
      cfg,
      inp.tickSize,
    );
    if ('error' in lv) {
      skip(lv.error);
      continue;
    }
    if (desk && !widened && lv.sl !== roundTick(ev.sl!, inp.tickSize)) {
      skip('fill crossed the scanner stop');
      continue;
    }
    let qty: number, risk: number, marginLeverage: number | undefined;
    if (desk) {
      const size = sizeContracts(fill.price, lv.sl, {
        equity: desk.equity,
        availableMargin: desk.equity,
        contractValue: inp.contractValue,
        tickSize: inp.tickSize,
        cfg,
        maxLeverage: desk.maxLeverage,
        maintenanceMarginPct: desk.maintenanceMarginPct,
        entryExecution: { maker: style === 'maker', quoted: true },
      });
      const bounds = cfg.ethScannerPaper!;
      const margin = (size.qty * fill.price * inp.contractValue) / (size.marginLeverage || 1);
      if (size.qty < 1 || margin < bounds.minMarginUsd - 1e-8 || margin > bounds.maxMarginUsd + 1e-8) {
        skip(size.qty < 1 ? (size.reason ?? 'not sized') : 'outside the desk margin bounds');
        continue;
      }
      qty = size.qty;
      marginLeverage = size.marginLeverage;
      risk = Math.abs(fill.price - lv.sl) * inp.contractValue * qty;
    } else {
      const perContract = Math.abs(fill.price - lv.sl) * inp.contractValue;
      qty = Math.floor(inp.riskUsd / perContract);
      if (!(qty >= 1)) {
        skip('stop too wide for the risk budget');
        continue;
      }
      risk = perContract * qty;
    }
    advance(fill.at); // the other side's position lives through the wait as well
    const pos = openPosition({
      id: ++id,
      scannerId: inp.scannerId,
      scannerName: inp.scannerName,
      symbol: inp.symbol,
      tf: inp.tf,
      side: ev.side,
      qty,
      contractValue: inp.contractValue,
      entryPrice: fill.price,
      at: fill.at,
      sl: lv.sl,
      tp: lv.tp,
      riskAmount: risk,
      marginLeverage,
      maintenanceMarginPct: desk?.maintenanceMarginPct,
      levelsSource: lv.source,
      signalId: null,
      cfg,
      bt: true,
      maker: style === 'maker',
      quoted: true,
    });
    book[ev.side] = { pos, signalAt: decided, seen: fill.at, atr: atr[i] };
  }
  advance(end + 1);
  return { style, signals, trades, skipped, open: Object.keys(book).length };
}

export function summarize(trades: ReplayTrade[]) {
  const n = trades.length;
  const wins = trades.filter((t) => t.net > 0).length;
  const sum = (f: (t: ReplayTrade) => number) => trades.reduce((a, t) => a + f(t), 0);
  const gains = sum((t) => Math.max(t.net, 0)),
    losses = sum((t) => Math.max(-t.net, 0));
  return {
    trades: n,
    wins,
    winRatePct: n ? (100 * wins) / n : null,
    net: sum((t) => t.net),
    fees: sum((t) => t.fees),
    gross: sum((t) => t.net + t.fees),
    sumR: sum((t) => t.r),
    avgR: n ? sum((t) => t.r) / n : null,
    profitFactor: losses > 0 ? gains / losses : null,
  };
}
