import test from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG } from '../config.ts';
import { PaperEngine } from '../paper/engine.ts';
import { resolveTradePolicy } from '../paper/tradePolicy.ts';
import { reviewEntry, ENTRY_REVIEW_STAGE } from '../paper/entryRevalidation.ts';
import { tradeDiagnostics } from './tradeDiagnostics.ts';
const T = 1800000000000;
test('daily diagnosis pairs skipped winners and losers separately, keeps policies separate, and does not mutate trades', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const c = structuredClone(DEFAULT_CONFIG);
  Object.assign(c.paper, {
    feeRatePct: 0,
    makerFeeRatePct: 0,
    slippageBps: 0,
    latencyMs: 0,
    maxSignalAgeSec: 0,
    requireQuote: false,
    useSpread: false,
    minRiskFeeRatio: 0,
    liquidation: false,
    skipScriptStops: false,
    maxStopLossPct: 0,
    fillSource: 'candles',
  });
  const e = new PaperEngine(db, () => c);
  const ev = {
    kind: 'entry' as const,
    side: 'long' as const,
    sl: 95,
    tp: [120],
    label: 'entry',
    message: '',
    source: 'alert' as const,
    barTime: T - 60000,
    barIndex: 1,
  };
  const cell = { scannerId: 's', symbol: 'BTCUSD', tf: '1m' };
  const policy = resolveTradePolicy(c, cell, 'frozen-source');
  for (const [i, price] of [94, 110].entries()) {
    const at = T + i * 10000;
    const d = e.onEntry(ev, {
      ...cell,
      scannerName: 'S',
      market: { tickSize: 0.01, contractValue: 1 },
      at,
      refPrice: 100,
      signalId: null,
      exitMode: 'both',
      atr: 5,
      policy,
    });
    assert.equal(d.action, 'opened');
    const p = e.openPositions()[0];
    e.onTrade('BTCUSD', price, 1, at + 1000, at + 1000);
    e.onScriptExit('s', 'BTCUSD', '1m', 'close', price, at + 1000, 'both', 'long');
    if (i === 0) {
      const stored = db.get<any>('SELECT fills FROM positions WHERE id=?', p.id);
      const fills = JSON.parse(stored.fills);
      for (const f of fills.fills) if (f.reason === 'script_exit') f.reason = 'sl';
      db.run(
        "UPDATE positions SET exit_reason='sl',peak_r=0.29,peak_at=?,fills=? WHERE id=?",
        at,
        JSON.stringify(fills),
        p.id,
      );
      db.run(
        `INSERT INTO paper_exit_intents(position_id,book,symbol,side,reason,trigger_at,ready_at,reference,qty,market_qty,status,updated_at)
        VALUES(?,0,'BTCUSD','long','sl',?,?,94.5,?,?,'filled',?)`,
        p.id,
        at,
        at + 1000,
        p.qty,
        p.qty,
        at + 1000,
      );
    }
    const review = {
      ...reviewEntry({ side: 'long', tf: '1m', signalAt: at - 400000, at, bars: [] }),
      policyId: policy.id,
    };
    db.run(
      'UPDATE decision_trace SET snapshot=? WHERE position_id=? AND stage=?',
      JSON.stringify(review),
      p.id,
      ENTRY_REVIEW_STAGE,
    );
  }
  const before = JSON.stringify(db.all('SELECT * FROM positions'));
  const r = tradeDiagnostics(db, T, T + 60000);
  assert.equal(r.groups.length, 1);
  const g = r.groups[0];
  assert.equal(g.closed, 2);
  assert.equal(g.reviews, 2);
  assert.deepEqual(
    [g.waits[0].controls, g.waits[0].skipped, g.waits[0].losersAvoided, g.waits[0].winnersBlocked],
    [2, 2, 1, 1],
  );
  assert.equal(g.waits[0].discoveryDelta, -g.net);
  assert.equal(g.invalidation.controls, 0);
  assert.equal(g.stops, 1);
  assert.equal(g.stopBelowHalfR, 1);
  assert.equal(g.stopsNeverGreen, 0);
  assert.equal(g.stopExecutionMeasured, 1);
  assert.equal(g.stopExecutionCost, g.stopTriggerOvershoot + g.stopAfterTriggerCost);
  assert.ok(g.stopExecutionCost > 0);
  assert.equal(r.promotionEligible, false);
  assert.equal(JSON.stringify(db.all('SELECT * FROM positions')), before);
  db.run("UPDATE positions SET policy_id='different' WHERE id=(SELECT max(id) FROM positions)");
  assert.equal(tradeDiagnostics(db, T, T + 60000).groups.length, 2);
  assert.equal(tradeDiagnostics(db, T + 60000, T + 120000).groups.length, 0);
  assert.throws(() => tradeDiagnostics(db, T, T + 8 * 86400000));
  assert.throws(() => tradeDiagnostics(db, NaN, T));
});
