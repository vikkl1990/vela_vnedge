import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { ReplaySealer } from './replaySeal.ts';
import type { ReplayEvent } from './replayArchive.ts';

test('worker sealing preserves exact NDJSON, metadata, hash and gzip bytes against the current encoder', async (t) => {
  const encoder = new ReplaySealer();
  t.after(() => encoder.close());
  const rows: ReplayEvent[] = Array.from({ length: 12000 }, (_, i) => ({
    version: 1,
    receivedAt: 1800000000000 + i,
    symbol: i % 2 ? 'INITUSD' : 'BTCUSD',
    kind: i % 1000 === 0 ? 'checkpoint' : 'update',
    source: 'maker-execution-depth',
    payload: { seq: i, b: [['99', '200']], a: [['100', '200']] },
  }));
  rows.push({
    version: 1,
    receivedAt: 1800000020000,
    symbol: '*',
    kind: 'gap',
    source: 'archive',
    payload: { reason: 'disconnect' },
  });
  const lines = rows.map((r) => JSON.stringify(r) + '\n');
  const current = Buffer.from(lines.join(''));
  let heartbeat = false;
  setImmediate(() => {
    heartbeat = true;
  });
  const result = await encoder.seal(lines);
  assert.equal(heartbeat, true, 'execution event loop remains available during sealing');
  assert.deepEqual(Buffer.from(result.data), gzipSync(current));
  assert.deepEqual(gunzipSync(result.data), current);
  assert.equal(result.sha256, createHash('sha256').update(result.data).digest('hex'));
  assert.equal(result.rawBytes, current.length);
  assert.equal(result.gaps, 1);
  assert.equal(result.checkpoints.BTCUSD, 12);
  assert.equal(result.from, 1800000000000);
  assert.equal(result.to, 1800000020000);
});

test('failed encoder rejects explicitly and a later worker can continue without claiming continuity', async (t) => {
  const encoder = new ReplaySealer();
  t.after(() => encoder.close());
  await assert.rejects(encoder.seal(['not JSON\n']));
  const good =
    JSON.stringify({
      version: 1,
      receivedAt: 1800000000000,
      symbol: '*',
      kind: 'gap',
      source: 'archive',
      payload: {},
    }) + '\n';
  assert.equal((await encoder.seal([good])).gaps, 1);
  const job = encoder.seal(Array(20000).fill(good));
  await (encoder as any).worker.terminate();
  await assert.rejects(job, /exited/);
  assert.equal((await encoder.seal([good])).gaps, 1);
});
