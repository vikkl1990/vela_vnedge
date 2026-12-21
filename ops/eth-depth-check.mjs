// Audit a read-only export from the ETH diagnostic ring. This is a subscription
// and retention check only. These rows never become historical fill evidence.
import assert from 'node:assert/strict';
import { Db } from '../server/src/db.ts';
import { DepthRecorder } from '../server/src/execution/depthRecorder.ts';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

export function checkRetention(rows) {
  const db = new Db(':memory:');
  try {
    const recorder = () =>
      new DepthRecorder(db, ['ETHUSD'], () => assert.fail('Sequence or checksum error'), false);
    const reference = recorder();
    let copy,
      previous,
      first,
      updates = 0,
      following = 0;
    const points = [];
    for (const r of rows) {
      assert(
        r.symbol === 'ETHUSD' &&
          r.received_at > 0 &&
          Number.isSafeInteger(r.received_at) &&
          (!previous || (r.id > previous.id && r.received_at >= previous.received_at)),
      );
      const m = JSON.parse(r.payload),
        at = r.received_at;
      assert(
        (r.kind === 'snapshot' || r.kind === 'update') && r.kind === m.action && m.sy === 'ETHUSD',
        'Gap or invalid payload',
      );
      if (m.diagnosticCheckpoint === true) {
        assert(previous?.kind === 'update' && previous.received_at === at && r.kind === 'snapshot');
        const update = JSON.parse(previous.payload);
        for (const k of ['seq', 'cs', 'ts']) assert.equal(m[k], update[k]);
        if (copy) assert(following > 0);
        copy = recorder();
        following = 0;
        copy.onDepth(m, at);
        const book = reference.bookAt('ETHUSD', at, 1000);
        assert(book && book.seq === m.seq && book.receivedAt === at);
        assert.deepEqual(copy.bookAt('ETHUSD', at, 1000), book, 'Restarted book must match every level');
        points.push({ at, seq: m.seq, levels: book.asks.length + book.bids.length });
      } else {
        if (r.kind === 'snapshot') {
          assert(!first, 'Unexpected exchange resubscription');
          first = at;
        } else updates++;
        reference.onDepth(m, at);
        if (copy) {
          copy.onDepth(m, at);
          // The raw deltas on both paths are validated on every update. Compare
          // the complete detached books after the next delta and at the end.
          following++;
          if (following === 1) {
            const b = reference.bookAt('ETHUSD', at, 1000);
            assert(b && b.seq === points.at(-1).seq + 1);
            assert.deepEqual(copy.bookAt('ETHUSD', at, 1000), b);
          }
        }
      }
      previous = r;
    }
    assert(first && copy && following > 0, 'No complete checkpoint and next update');
    const last = reference.bookAt('ETHUSD', previous.received_at, 1000);
    assert(last && last.receivedAt === previous.received_at);
    assert.deepEqual(copy.bookAt('ETHUSD', previous.received_at, 1000), last);
    return { first, updates, points, following, last: previous.received_at, lastSeq: last.seq };
  } finally {
    db.db.close();
  }
}
if (import.meta.main) {
  const rows = JSON.parse(gunzipSync(readFileSync(process.argv[2])));
  console.log(JSON.stringify(checkRetention(rows), null, 2));
}
