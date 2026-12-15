import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Db } from '../db.ts';
import { DepthRecorder } from '../execution/depthRecorder.ts';
import { readReplay, type ReplayEvent } from '../research/replayArchive.ts';
import { captureTape } from './ethTapeBridge.ts';

test('read-only tape bridge preserves raw rows and gaps separately, exits on owner change', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'eth-bridge-'));
  const db = new Db(join(root, 'tape.db')),
    dir = join(root, 'capture');
  t.after(() => {
    db.db.close();
    rmSync(root, { recursive: true, force: true });
  });
  new DepthRecorder(db, []);
  const now = Date.now();
  for (const [id, kind, seq, symbol] of [
    [1, 'snapshot', 10, 'ETHUSD'],
    [2, 'update', 11, 'BTCUSD'],
    [3, 'update', 13, 'ETHUSD'],
    [5, 'trade', 0, 'ETHUSD'],
    [6, 'gap', 0, '*'],
  ] as const)
    db.run(
      'INSERT INTO depth_tape VALUES(?,?,?,?,?,?)',
      id,
      now + id,
      symbol,
      kind,
      JSON.stringify({ seq }),
      10,
    );
  const before = db.all('SELECT * FROM depth_tape');
  let polls = 0;
  const r = await captureTape(
    db.file,
    dir,
    () => polls++ < 2,
    1,
    async () => 30 * 1024 ** 3,
  );
  assert.equal(r.cursor, 6);
  const events: ReplayEvent[] = [];
  for await (const row of readReplay(dir)) events.push(row);
  const tape = events.filter((r) => r.source === 'diagnostic-depth-tape');
  const captured = tape.filter((r) => (r.payload as any).rowId);
  assert.deepEqual(
    captured.map((r) => (r.payload as any).rowId),
    [1, 3, 5, 6],
  );
  assert.equal(captured[1].receivedAt, now + 3);
  assert.equal((captured[1].payload as any).raw, '{"seq":13}');
  assert.equal(tape.filter((e) => e.kind === 'gap').length, 4);
  assert.deepEqual(db.all('SELECT * FROM depth_tape'), before);
  await assert.rejects(
    captureTape(
      db.file,
      join(root, 'full'),
      () => true,
      1,
      async () => 1024,
    ),
    /reserve/,
  );
});
