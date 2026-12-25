import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../db.ts';
import { DEFAULT_CONFIG, ETH_SCANNER_PAPER_FRAMES, TF_SECONDS } from '../config.ts';
import { ExecutionTiming } from '../execution/executionTiming.ts';
import { ethFrameTiming } from './ethFrameTiming.ts';

test('ETH timing counts overlapping live workers once per frame and rejects mismatched records', (t) => {
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const timing = new ExecutionTiming(db);
  const close = 1800000;
  const now = close + 10000;
  const cfg = structuredClone(DEFAULT_CONFIG);
  const scanner = 'strat-trap-vwap-engine-author-native';
  const other = 'reaction-level-matrix-author-native';
  cfg.scanners = {};
  const add = (tf: string, from: number, to: number, id = scanner) => {
    const start = close + from;
    const end = close + to;
    cfg.scanners[id] ??= { enabled: true, pairs: [], symbols: null, timeframes: null, exitMode: 'both' };
    cfg.scanners[id].pairs!.push({ symbol: 'ETHUSD', tf });
    db.run(
      "INSERT INTO scanner_runs(scanner_id,symbol,tf,at,ms,bar_time,funnel) VALUES(?,'ETHUSD',?,?,?,?,?)",
      id,
      tf,
      close,
      to - from,
      close - TF_SECONDS[tf] * 1000,
      JSON.stringify({ ethClose: { source: 'live', at: close, completedAt: end + 1 } }),
    );
    timing.recordScan({
      scannerId: id,
      symbol: 'ETHUSD',
      tf,
      barClosedAt: close,
      requestedAt: close,
      queuedAt: close + 2,
      startedAt: start,
      completedAt: end,
      elapsedMs: to,
      workerMs: to - from,
      queueMs: from - 2,
      ok: true,
    });
  };
  ETH_SCANNER_PAPER_FRAMES.forEach((tf, i) => add(tf, 100 + i * 10, 200));
  add('1m', 140, 160, other);
  timing.flush(now);
  const read = () => ethFrameTiming(db, cfg, now);
  assert.deepEqual(read().overlap, { closeAt: close, due: 5, peak: 5 });
  assert.deepEqual(read().frames[0], {
    tf: '1m',
    closeAt: close,
    assigned: 2,
    timed: 2,
    firstStartMs: 100,
    maxQueueMs: 138,
  });
  db.run("UPDATE scanner_runs SET funnel=json_set(funnel,'$.ethClose.source','recovered') WHERE tf='3m'");
  db.run("UPDATE scanner_runs SET funnel='broken' WHERE tf='15m'");
  db.run("UPDATE scanner_runs SET bar_time=bar_time-60000 WHERE tf='5m'");
  db.run("UPDATE scanner_runs SET funnel=json_set(funnel,'$.ethClose.at',at+1) WHERE tf='30m'");
  assert.deepEqual(
    read().frames.map((f) => f.timed),
    [2, 0, 0, 0, 0, 0, 0],
  );
  assert.equal(read().overlap?.peak, 1);
  const rolled = ethFrameTiming(db, cfg, close + 60000);
  assert.equal(rolled.frames[0].firstStartMs, null);
  assert.equal(rolled.frames[0].maxQueueMs, null);
  assert.equal(rolled.overlap?.peak, 0);
  // Three sequential intervals span both frames but never overlap.
  add('3m', 160, 180, other);
  db.run("UPDATE scanner_runs SET error='failed' WHERE tf='1m' AND scanner_id=?", scanner);
  timing.flush(now);
  assert.equal(read().overlap?.peak, 1);
});
