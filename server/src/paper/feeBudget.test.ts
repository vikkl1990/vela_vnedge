import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../config.ts';
import { Db, type SignalRow } from '../db.ts';
import { feeBudget, recordFeeBudget } from './feeBudget.ts';
import { signalFees } from '../api/signalFees.ts';
const cfg = () => {
  const c = structuredClone(DEFAULT_CONFIG);
  Object.assign(c.paper, { feeRatePct: 0.05, makerFeeRatePct: 0.02, feeTaxPct: 18, minRiskFeeRatio: 6 });
  return c;
};
const near = (a: number | null, b: number) => assert.ok(a != null && Math.abs(a - b) < 1e-10, `${a} != ${b}`);
const signal = (id: number, at: number) =>
  ({ id, kind: 'entry', symbol: 'BTCUSD', scannerId: 's', tf: '15m', price: 100, sl: 99, at }) as SignalRow;
test('fee-in-R is the actual gate budget with entry role, GST, observed crossing and symbol ratio', () => {
  const c = cfg().paper;
  near(feeBudget(100, 99, c, 'BTCUSD', 0, {}, 1, 'test').feeR, 0.118);
  near(feeBudget(100, 99, c, 'BTCUSD', 0.1, {}, 1, 'test').feeR, 0.218);
  near(feeBudget(100, 99, c, 'BTCUSD', 0, { maker: true }, 1, 'test').feeR, 0.0826);
  c.minRiskFeeRatioBySymbol = { BTCUSD: 4 };
  near(feeBudget(100, 99, c, 'BTCUSD', 0, {}, 1, 'test').limitR, 0.25);
  assert.equal(feeBudget(100, 100, c, 'BTCUSD', 0, {}, 1, 'test').feeR, null);
});
test('latest recorded admission survives config and quote changes; absent history is explicitly unknown', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const c = cfg(),
    now = 1000000;
  const record = feeBudget(100, 99, c.paper, 'BTCUSD', 0.03, { maker: true }, now, 'depth-admission');
  recordFeeBudget(db, 0, { signalId: 1, scannerId: 's', symbol: 'BTCUSD', tf: '15m' }, record);
  c.paper.feeRatePct = 10;
  const result = signalFees(
    db,
    [signal(1, 1), signal(2, 1)],
    c,
    () => ({ bestBid: 99, bestAsk: 101, quoteAt: now }),
    now,
  );
  assert.deepEqual(result.get(1), record);
  assert.equal(result.get(2), null);
  const fresh = signalFees(
    db,
    [signal(3, now)],
    cfg(),
    () => ({ bestBid: 99.95, bestAsk: 100.05, quoteAt: now }),
    now,
  ).get(3)!;
  assert.equal(fresh.basis, 'current-taker-estimate');
  near(fresh.feeR, 0.218);
  const stale = signalFees(
    db,
    [signal(3, now)],
    cfg(),
    () => ({ bestBid: 99.95, bestAsk: 100.05, quoteAt: now - 5000 }),
    now,
  );
  assert.equal(stale.get(3), null);
});
test('missing diagnostics never alter admission; shadow snapshots cannot overwrite account costs', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const c = cfg(),
    budget = feeBudget(100, 99, c.paper, 'BTCUSD', 0, {}, 1, 'initial-admission');
  recordFeeBudget(db, 1, { signalId: 1, scannerId: 's', symbol: 'BTCUSD', tf: '15m' }, budget);
  assert.equal(signalFees(db, [signal(1, 1)], c, () => undefined, 1000000).get(1), null);
  assert.doesNotThrow(() =>
    recordFeeBudget(
      {
        run: () => {
          throw Error('disk full');
        },
      } as unknown as Db,
      0,
      { signalId: 1, scannerId: 's', symbol: 'BTCUSD', tf: '15m' },
      budget,
    ),
  );
});

test('current scenarios use the market fee schedule; corrupt observations remain unknown', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const now = 1000000,
    c = cfg();
  const q = () => ({ bestBid: 100, bestAsk: 100, quoteAt: now });
  const f = signalFees(db, [signal(1, now)], c, q, now, () => ({
    source: 'delta-product',
    symbol: 'BTCUSD',
    feeRatePct: 0.02,
    makerFeeRatePct: 0.02,
  })).get(1)!;
  near(f.feeR, 0.0472);
  db.run(
    "INSERT INTO decision_trace(at,book,signal_id,scanner_id,symbol,tf,stage,snapshot) VALUES(?,0,1,'s','BTCUSD','15m','fee-budget',?)",
    now,
    JSON.stringify({ feeR: 'bad' }),
  );
  assert.equal(signalFees(db, [signal(1, now)], c, q, now).get(1), null);
});

test('a depth-cost refusal records its sized crossing and maker role without changing the refusal', async (t) => {
  const { PaperEngine } = await import('./engine.ts');
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const c = cfg();
  Object.assign(c.paper, {
    liquidation: false,
    latencyMs: 0,
    skipScriptStops: false,
    useSpread: false,
    requireQuote: false,
    fillSource: 'candles',
    maxSignalAgeSec: 0,
    sizingMode: 'risk',
    minSizeShare: 0,
    limitEntry: { enabled: true, tfs: ['1h'], atr: 0, bars: 2, books: ['account'] },
  });
  const e = new PaperEngine(db, () => c),
    at = Date.now();
  e.entryDepthGate = () => ({ reject: 'risk market: fresh depth cost exceeds ceiling', crossingPct: 0.2 });
  const outcome = e.onEntry(
    {
      kind: 'entry',
      side: 'long',
      price: 100,
      sl: 99.5,
      tp: [110],
      label: 'owned',
      message: '',
      source: 'alert',
      barTime: at - 3600000,
      barIndex: 0,
    },
    {
      scannerId: 's',
      scannerName: 's',
      symbol: 'BTCUSD',
      tf: '1h',
      market: { contractValue: 1, tickSize: 0.01 },
      refPrice: 100,
      at,
      signalId: 42,
      exitMode: 'both',
      atr: 1,
    },
  );
  assert.match(outcome.reason!, /cost exceeds ceiling/);
  assert.equal(e.openPositions().length, 0);
  const row = db.get<{ snapshot: string }>(
    "SELECT snapshot FROM decision_trace WHERE signal_id=42 AND stage='fee-budget' ORDER BY id DESC LIMIT 1",
  )!;
  const f = JSON.parse(row.snapshot);
  assert.equal(f.phase, 'depth-cost-refusal');
  assert.equal(f.maker, true);
  near(f.feeR, 0.3652);
});

test('a signal page seeks its signal index rather than scanning the account trace history', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const read = db.all.bind(db);
  let captured = '';
  t.mock.method(db, 'all', (sql: string, ...args: any[]) => {
    captured = sql;
    return read(sql, ...args);
  });
  signalFees(db, [signal(1, 1), signal(2, 1)], cfg(), () => undefined, 1000000);
  const plan = read<{ detail: string }>('EXPLAIN QUERY PLAN ' + captured, 1, 2)
    .map((r) => r.detail)
    .join('\n');
  assert.match(plan, /SEARCH decision_trace USING INDEX idx_decision_trace_signal \(signal_id=\?\)/);
  assert.doesNotMatch(plan, /idx_decision_trace_book_id|SCAN decision_trace/);
});
