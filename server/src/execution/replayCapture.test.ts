import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../db.ts';
import { DepthRecorder, crc32 } from './depthRecorder.ts';
import { ReplayArchive, readReplay, type ReplayEvent } from '../research/replayArchive.ts';
import { wireExecutionReplay } from './replayCapture.ts';
import { FocusedReplay } from '../research/focusedReplay.ts';
const T = 1800000000000;
test('actual execution depth is replayable across major, alt and meme markets with epochs and candle revisions', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vnedge-execution-replay-'));
  const db = new Db(':memory:');
  const archive = new ReplayArchive({ dir, minFreeBytes: 0 });
  const symbols = ['BTCUSD', 'INITUSD', 'MUSD'];
  archive.setSymbols(symbols);
  const feed = new EventEmitter(),
    candles = new EventEmitter();
  const depth = new DepthRecorder(db, symbols, () => {}, false);
  const replay: Pick<FocusedReplay, 'record' | 'captures' | 'captureVersion'> = {
    captureVersion: 0,
    captures: (symbol) => symbols.includes(symbol),
    record: (...args) => archive.record(...args),
  };
  const stop = wireExecutionReplay({ feed, candles, depth, replay });
  t.after(async () => {
    stop();
    await archive.close();
    db.db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  feed.emit('status', { connected: true });
  for (const sy of symbols)
    depth.onDepth(
      {
        sy,
        action: 'snapshot',
        seq: 1,
        ts: T * 1000,
        a: [['101', '3']],
        b: [['99', '2']],
        cs: crc32('101:3|99:2'),
      },
      T,
    );
  const before = new Map(symbols.map((s) => [s, depth.bookAt(s, T)]));
  replay.captureVersion++;
  depth.onDepth(
    { sy: 'MUSD', action: 'update', seq: 2, ts: (T + 1) * 1000, a: [], b: [], cs: crc32('101:3|99:2') },
    T + 1,
  );
  candles.emit('observation', {
    symbol: 'INITUSD',
    tf: '1m',
    receivedAt: T,
    accepted: false,
    reason: 'out-of-order candle update',
    candle: { updatedMs: T - 1000 },
  });
  candles.emit('revision', {
    symbol: 'INITUSD',
    receivedAt: T + 1,
    historical: true,
    announced: { close: 1 },
    bar: { close: 1.1 },
  });
  feed.emit('status', { connected: false });
  depth.disconnect(T + 2);
  feed.emit('status', { connected: true });
  depth.onDepth(
    {
      sy: 'BTCUSD',
      action: 'snapshot',
      seq: 7,
      ts: (T + 3) * 1000,
      a: [['101', '3']],
      b: [['99', '2']],
      cs: crc32('101:3|99:2'),
    },
    T + 3,
  );
  await archive.close();
  const events: ReplayEvent[] = [];
  for await (const event of readReplay(dir)) events.push(event);
  const restored = new DepthRecorder(db, symbols, () => {}, false);
  for (const event of events.filter((r) => r.source === 'maker-execution-depth' && r.receivedAt === T))
    if (['snapshot', 'checkpoint', 'update'].includes(event.kind))
      restored.onDepth(event.payload, event.receivedAt);
  for (const symbol of symbols) {
    assert.deepEqual(restored.bookAt(symbol, T), before.get(symbol));
    assert.ok(events.some((e) => e.symbol === symbol && e.kind === 'gap'));
    assert.equal(
      (events.find((e) => e.symbol === symbol && e.kind === 'snapshot')!.payload as any).executionEpoch,
      1,
    );
  }
  assert.equal(
    (events.filter((e) => e.symbol === 'BTCUSD' && e.kind === 'snapshot').at(-1)!.payload as any)
      .executionEpoch,
    2,
  );
  assert.equal(
    events.filter((e) => e.symbol === 'MUSD' && e.kind === 'checkpoint').length,
    2,
    'changed selection checkpoints the next update without waiting a minute',
  );
  assert.ok(events.some((e) => e.kind === 'candle_observation' && (e.payload as any).accepted === false));
  assert.equal((events.find((e) => e.kind === 'candle_revision')!.payload as any).announced.close, 1);
  stop();
  assert.equal(feed.listenerCount('status'), 0);
  assert.equal(candles.listenerCount('observation'), 0);
});
test('ETH profile captures cold-start execution data in both archives independently of research', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eth-execution-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const db = new Db(':memory:');
  t.after(() => db.db.close());
  const archive = new FocusedReplay({ dir, now: () => T, minFreeBytes: 0 }, true);
  const feed = new EventEmitter(),
    candles = new EventEmitter(),
    depth = new DepthRecorder(db, ['ETHUSD'], () => {}, false);
  const stop = wireExecutionReplay({ feed, candles, depth, replay: archive });
  archive.setStudySymbols(['SOLUSD']);
  archive.setSymbols([]);
  feed.emit('status', { connected: true });
  const sy = 'ETHUSD';
  depth.onDepth(
    {
      sy,
      action: 'snapshot',
      seq: 42,
      ts: T * 1000,
      a: [['101', '3']],
      b: [['99', '2']],
      cs: crc32('101:3|99:2'),
    },
    T,
  );
  archive.record(sy, 'trade', { qty: 1, price: 101 }, T + 1, 'execution-feed');
  archive.record('SOLUSD', 'trade', {}, T + 1, 'execution-feed');
  candles.emit('closed', { symbol: sy, tf: '1m', receivedAt: T + 2 });
  feed.emit('status', { connected: false });
  depth.disconnect(T + 3);
  feed.emit('status', { connected: true });
  depth.onDepth(
    {
      sy,
      action: 'snapshot',
      seq: 63,
      ts: (T + 4) * 1000,
      a: [['101', '3']],
      b: [['99', '2']],
      cs: crc32('101:3|99:2'),
    },
    T + 4,
  );
  stop();
  await archive.close();
  for (const folder of [dir, path.join(dir, 'entry-invalidation-v1')]) {
    const records: ReplayEvent[] = [];
    for await (const e of readReplay(folder)) records.push(e);
    assert.ok(!records.some((e) => e.symbol === 'SOLUSD'));
    assert.deepEqual(
      records.filter((e) => e.kind === 'snapshot').map((e) => (e.payload as any).executionEpoch),
      [1, 2],
    );
    for (const k of ['trade', 'candle_closed'])
      assert.ok(
        records.some((e) => e.kind === k && e.symbol === sy),
        k,
      );
    assert.ok(records.some((e) => e.kind === 'gap'));
  }
});
