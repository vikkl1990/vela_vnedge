import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CandleStore } from '../../data/candleStore.ts';
import { CandleArchive } from './runtime.ts';
import { CandleArchiveStore } from './store.ts';
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
test('archive worker flushes on shutdown, detaches and reopens durable bars without a trading DB', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'archive-runtime-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'candles.db');
  const candles = Object.assign(new EventEmitter(), { tracked: () => [{ symbol: 'BTCUSD' }] });
  const archive = new CandleArchive();
  archive.start(file, candles as unknown as CandleStore, () => true);
  t.after(() => archive.stop());
  for (let i = 0; i < 100 && archive.status.state === 'starting'; i++) await delay(10);
  assert.equal(archive.status.state, 'running');
  const now = Math.floor(Date.now() / 300000) * 300000;
  candles.emit('closed', {
    symbol: 'BTCUSD',
    tf: '5m',
    bar: { time: now - 300000, open: 100, high: 102, low: 99, close: 101, volume: 10 },
  });
  await archive.stop();
  assert.equal(candles.listenerCount('closed'), 0);
  const store = new CandleArchiveStore(file, true);
  try {
    assert.equal(store.read('BTCUSD', '5m', now - 300000, now).length, 1);
  } finally {
    store.close();
  }
});
test('archive file failure is isolated from the execution process', async () => {
  const candles = Object.assign(new EventEmitter(), { tracked: () => [] });
  const archive = new CandleArchive();
  archive.start('/dev/null/invalid.db', candles as unknown as CandleStore, () => true);
  for (let i = 0; i < 100 && archive.status.state !== 'unavailable'; i++) await delay(10);
  assert.equal(archive.status.state, 'unavailable');
  await archive.stop();
  assert.equal(candles.listenerCount('closed'), 0);
});
