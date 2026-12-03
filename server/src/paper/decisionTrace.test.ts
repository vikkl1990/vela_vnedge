import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { PaperEngine } from './engine.ts';
function setup(t: any) {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const c = structuredClone(DEFAULT_CONFIG);
  Object.assign(c.paper, {
    slippageBps: 0,
    feeRatePct: 0,
    makerFeeRatePct: 0,
    liquidation: false,
    latencyMs: 0,
    maxStopLossPct: 0,
    maxSignalAgeSec: 0,
    useSpread: false,
    requireQuote: false,
    skipScriptStops: false,
    minRiskFeeRatio: 0,
    sizingMode: 'margin',
    marginPerTrade: 150,
  });
  const e = new PaperEngine(db, () => c);
  const event = (side: 'long' | 'short' = 'long') =>
    ({
      kind: 'entry',
      side,
      price: 100,
      sl: side === 'long' ? 95 : 105,
      tp: side === 'long' ? [110, 120, 130] : [90, 80, 70],
      label: 'e',
      message: '',
      source: 'alert',
      barTime: 0,
      barIndex: 0,
    }) as const;
  const ctx = {
    scannerId: 's',
    scannerName: 's',
    symbol: 'BTCUSD',
    tf: '1m',
    market: { tickSize: 0.01, contractValue: 1 },
    refPrice: 100,
    at: 1000,
    signalId: null,
    exitMode: 'both' as const,
    atr: 10,
  };
  return { db, c, e, event, ctx };
}

test('trace preserves rejected requests without invented fill economics', (t) => {
  const { db, e, event, ctx } = setup(t);
  e.entryDepthGate = () => ({ reject: 'depth unavailable' });
  const d = e.onEntry(event() as any, ctx);
  assert.equal(d.action, 'rejected');
  const rows = db.all<any>('SELECT * FROM decision_trace ORDER BY id');
  assert.deepEqual(
    rows.map((r) => r.stage),
    ['received', 'rejected'],
  );
  assert.equal(rows[1].reason, 'depth unavailable');
  assert.equal(JSON.parse(rows[1].snapshot).risk, undefined);
});
test('fill budget is immutable and records both directions with standard taxed exit fees', (t) => {
  for (const side of ['long', 'short'] as const) {
    const { db, c, e, event, ctx } = setup(t);
    c.paper.feeRatePct = 0.05;
    c.paper.feeTaxPct = 18;
    const p = e.onEntry(event(side) as any, ctx).position!;
    const row = db.get<any>("SELECT snapshot FROM decision_trace WHERE stage='filled'")!;
    const b = JSON.parse(row.snapshot);
    assert.ok(Math.abs(b.standardExitFeeAtEntry - p.qty * p.contractValue * p.entryPrice * 0.00059) < 1e-10);
    assert.equal(b.risk, p.riskAmount);
    assert.ok(b.targets[0].netBeforeFundingAndExitImpact > 0);
    c.paper.feeRatePct = 2;
    assert.equal(
      db.get<any>("SELECT snapshot FROM decision_trace WHERE stage='filled'")!.snapshot,
      row.snapshot,
    );
  }
});
test('restart preserves cancellation trace and does not invent a fill', (t) => {
  const { db, c, e, event, ctx } = setup(t);
  c.paper.fillSource = 'tape';
  assert.equal(e.onEntry(event() as any, ctx).action, 'pending');
  new PaperEngine(db, () => c);
  assert.equal(db.get<any>("SELECT count(*) n FROM decision_trace WHERE stage='cancelled'")!.n, 1);
  assert.equal(db.get<any>("SELECT count(*) n FROM decision_trace WHERE stage='filled'")!.n, 0);
});
test('transaction rollback removes fill audit with position and order', (t) => {
  const { db, e, event, ctx } = setup(t);
  db.db.exec(
    "CREATE TRIGGER fail_fill BEFORE INSERT ON decision_trace WHEN NEW.stage='filled' BEGIN SELECT RAISE(ABORT,'test failure'); END",
  );
  assert.throws(() => e.onEntry(event() as any, ctx), /test failure/);
  assert.equal(db.get<any>("SELECT count(*) n FROM positions WHERE status='open'")!.n, 0);
  assert.equal(db.get<any>('SELECT count(*) n FROM orders')!.n, 0);
  assert.equal(e.openPositions().length, 0);
});
test('deferred fill records final quantity and keeps shadow separate', (t) => {
  const { db, c, event, ctx } = setup(t);
  c.paper.fillSource = 'tape';
  const shadow = new PaperEngine(db, () => c, { book: 2 });
  assert.equal(shadow.onEntry(event() as any, ctx).action, 'pending');
  shadow.onTrade('BTCUSD', 100, 1, 2000, 2000);
  const p = shadow.openPositions()[0];
  assert.ok(p);
  const row = db.get<any>("SELECT * FROM decision_trace WHERE stage='filled'")!;
  assert.equal(row.book, 2);
  assert.equal(row.position_id, p.id);
  assert.equal(JSON.parse(row.snapshot).qty, p.qty);
  const review = db.get<any>("SELECT * FROM decision_trace WHERE stage='entry-revalidation-v1'")!;
  assert.equal(review.book, 2);
  assert.equal(review.position_id, p.id);
  assert.equal(JSON.parse(review.snapshot).waitMs, 1000);
  assert.equal(JSON.parse(review.snapshot).promotionEligible, false);
  assert.equal(db.get<any>('SELECT count(*) n FROM decision_trace WHERE book=0')!.n, 0);
});
