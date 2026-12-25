import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, scopeEthScannerPaper } from '../config.ts';
import type { ScanEvent } from '../scanners/extractor.ts';
import { tapeBars, tapeOf } from './deltaTape.ts';
import { replayOnTape, summarize, type ReplayInput } from './tapeReplay.ts';

const t0 = Date.parse('2026-12-01T00:00:00Z');
const row = (s: number, price: number, buy: boolean) => ({ at: t0 + s * 1000, price, size: 5, buy });
const cfg = {
  ...structuredClone(DEFAULT_CONFIG.paper),
  slippageBps: 0,
  quotedSlippageBps: 0,
  depthUsdPerBp: 0,
};
const entry = (side: 'long' | 'short', sl: number, tp: number[]): ScanEvent => ({
  kind: 'entry',
  side,
  sl,
  tp,
  label: 'test',
  message: '',
  source: 'alert',
  barTime: t0,
  barIndex: 0,
});
function run(rows: ReturnType<typeof row>[], events: ScanEvent[], over: Partial<ReplayInput> = {}) {
  const tape = tapeOf(rows);
  return replayOnTape({
    tape,
    bars: tapeBars(tape, 60_000),
    tfMs: 60_000,
    events,
    cfg,
    exitMode: 'both',
    scannerId: 's',
    scannerName: 'S',
    symbol: 'ETHUSD',
    tf: '1m',
    tickSize: 0.05,
    contractValue: 0.01,
    style: 'taker',
    riskUsd: 10,
    latencyMs: 1000,
    makerWaitMs: 30_000,
    from: t0,
    ...over,
  });
}
// One minute of quotes around 100.0 / 100.1, then the minute that decides the trade.
const quiet = [row(10, 100.0, false), row(20, 100.1, true), row(50, 100.0, false), row(55, 100.1, true)];

test('inside one candle, the tape decides whether the stop or the target came first', () => {
  const long = [entry('long', 99.6, [100.6])];
  // The decision candle closes at 60 s; the order is sent a second later and buys the next ask print.
  const after = [row(62, 100.1, true), row(63, 100.0, false)];
  const up = run(
    [...quiet, ...after, row(70, 100.7, true), row(71, 100.6, false), row(80, 99.5, false)],
    long,
  );
  const down = run(
    [...quiet, ...after, row(70, 99.5, false), row(80, 100.7, true), row(81, 100.6, false)],
    long,
  );
  // Both tapes give the same candle: high 100.7, low 99.5. Only the order differs.
  assert.equal(up.trades.length, 1);
  assert.equal(up.trades[0].entryPrice, 100.1);
  assert.equal(up.trades[0].entryAt, t0 + 62_000);
  assert.ok(up.trades[0].net > 0, 'target first is a winner');
  assert.equal(down.trades.length, 1);
  assert.equal(down.trades[0].reason, 'sl');
  assert.ok(down.trades[0].r < -1 && down.trades[0].r > -1.3, 'one R plus fees');
  // Size comes from the risk budget and the stop distance paid for, rounded down.
  assert.equal(up.trades[0].qty, Math.floor(10 / (0.5 * 0.01)));
  assert.ok(Math.abs(up.trades[0].risk - 10) < 0.01);
});

test('a resting limit pays the maker fee at a better price, or misses the trade', () => {
  const long = [entry('long', 99.6, [100.6])];
  const rally = [row(62, 100.1, true), row(70, 100.7, true), row(71, 100.6, false)];
  // Price leaves without trading through the 100.0 bid: the taker is in, the maker is not.
  assert.equal(run([...quiet, ...rally], long).trades.length, 1);
  const missed = run([...quiet, ...rally], long, { style: 'maker' });
  assert.deepEqual([missed.trades.length, missed.skipped['limit not filled']], [0, 1]);
  // A dip through the bid fills it at the limit, then the same rally.
  const dip = [
    ...quiet,
    row(62, 100.1, true),
    row(64, 99.95, false),
    row(70, 100.7, true),
    row(71, 100.6, false),
  ];
  const taker = run(dip, long).trades[0];
  const maker = run(dip, long, { style: 'maker' }).trades[0];
  assert.equal(maker.entryPrice, 100);
  assert.equal(maker.entryAt, t0 + 64_000);
  assert.ok(maker.fees / maker.qty < taker.fees / taker.qty, 'maker entry is charged less per contract');
  assert.ok(maker.net > 0 && taker.net > 0);
});

test('signals are not trades when a side is already open, levels are invalid, or the tape has ended', () => {
  const two = [entry('long', 99.6, [100.6]), { ...entry('long', 99.6, [100.6]), barTime: t0 + 60_000 }];
  const tape = [
    ...quiet,
    row(62, 100.1, true),
    row(63, 100.0, false),
    row(110, 100.2, true),
    row(125, 100.2, true),
    row(126, 100.1, false),
  ];
  const held = run(tape, two);
  assert.equal(held.signals, 2);
  assert.equal(held.skipped['already in a long position'], 1);
  // Still open where the tape ends: reported, never booked as a result.
  assert.deepEqual([held.trades.length, held.open], [0, 1]);
  // Long and short books are independent.
  const both = run(tape, [entry('long', 99.6, [100.6]), entry('short', 100.6, [99.6])]);
  assert.equal(both.open, 2);
  // Warm-up signals before `from` are ignored.
  assert.equal(run(tape, two, { from: t0 + 10 * 60_000 }).signals, 0);
  assert.deepEqual(summarize([]), {
    trades: 0,
    wins: 0,
    winRatePct: null,
    net: 0,
    fees: 0,
    gross: 0,
    sumR: 0,
    avgR: null,
    profitFactor: null,
  });
});

test('desk sizing takes only entries whose scanner published a stop, inside the desk margin bounds', () => {
  const app = structuredClone(DEFAULT_CONFIG);
  app.execution.mode = 'paper';
  app.ethScannerPaper = { minMarginUsd: 50, maxMarginUsd: 100, minLeverage: 5, maxLeverage: 50 } as any;
  app.incubator.paperOnlyCells = [{ symbol: 'ETHUSD', tf: '1m' }];
  const desk = scopeEthScannerPaper(cfg, app, { symbol: 'ETHUSD', tf: '1m' }, 0);
  assert.ok(desk.ethScannerPaper, 'the cell is an ETH Paper cell');
  const tape = [...quiet, row(62, 100.1, true), row(63, 100.0, false), row(70, 99.5, false)];
  const sized = run(tape, [entry('long', 99.6, [100.6])], { cfg: desk, desk: { equity: 540 } });
  assert.equal(sized.trades.length, 1);
  const [t] = sized.trades;
  // $50 to $100 of margin at 5x to 50x, in whole contracts of 0.01 at a 100.1 fill.
  const notional = t.qty * t.entryPrice * 0.01;
  assert.ok(notional >= 50 * 5 - 1.01 && notional <= 100 * 50, `notional ${notional}`);
  assert.equal(t.reason, 'sl');
  assert.ok(Math.abs(t.risk - 0.5 * 0.01 * t.qty) < 1e-9);
  const none = run(tape, [{ ...entry('long', 99.6, [100.6]), sl: undefined }], {
    cfg: desk,
    desk: { equity: 540 },
  });
  assert.deepEqual([none.trades.length, none.skipped['scanner published no stop']], [0, 1]);
  // A stop the fill has already crossed is not replaced by another one.
  const crossed = run(tape, [entry('long', 100.3, [100.6])], { cfg: desk, desk: { equity: 540 } });
  assert.equal(crossed.trades.length, 0);
});

test('rules under test refuse, widen and retarget without ever tightening the scanner stop', () => {
  // Round-trip fee at the default rates, as a price distance at 100.1.
  const cost = ((2 * cfg.feeRatePct * (1 + (cfg.feeTaxPct ?? 0) / 100)) / 100) * 100.1;
  const long = [entry('long', 99.6, [100.6])];
  const tape = [
    ...quiet,
    row(62, 100.1, true),
    row(63, 100.0, false),
    row(70, 99.5, false),
    row(80, 98.0, false),
  ];
  const stopCosts = 0.5 / cost;
  // The 0.5 stop is `stopCosts` fees wide: refused just above that, taken just below.
  const refused = run(tape, long, { rules: { refuseStopUnderCosts: stopCosts + 0.5 } });
  assert.deepEqual([refused.trades.length, refused.skipped['rule: stop too close for the fees']], [0, 1]);
  assert.equal(run(tape, long, { rules: { refuseStopUnderCosts: stopCosts - 0.5 } }).trades.length, 1);
  // Widened to twice its distance, the stop at 99.6 no longer ends the trade at 99.5.
  const wide = run(tape, long, { rules: { minStopCosts: stopCosts * 2 } }).trades[0];
  const narrow = run(tape, long).trades[0];
  assert.ok(narrow.exitAt < wide.exitAt, 'the wider stop survives the first dip');
  assert.ok(Math.abs(wide.risk / wide.qty / 0.01 - 1) < 0.06, 'about twice the 0.5 distance');
  // A floor below the scanner's own distance changes nothing.
  assert.equal(run(tape, long, { rules: { minStopCosts: 0.1 } }).trades[0].exitAt, narrow.exitAt);
  // One target at 1R replaces the scanner's 100.6 with 100.6 here; at 0.5R it is hit by the 100.4 print.
  const up = [
    ...quiet,
    row(62, 100.1, true),
    row(63, 100.0, false),
    row(70, 100.4, true),
    row(71, 100.35, false),
    row(80, 99.5, false),
  ];
  assert.equal(run(up, long).trades[0].reason, 'sl');
  assert.ok(run(up, long, { rules: { targetR: 0.5 } }).trades[0].net > 0);
  assert.equal(run(tape, long, { rules: { side: 'short' } }).skipped['rule: other side'], 1);
  // Signals decided in the held-out period are not taken.
  assert.equal(run(tape, long, { until: t0 + 60_000 }).signals, 0);
});
