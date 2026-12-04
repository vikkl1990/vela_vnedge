import { test } from 'node:test';
import assert from 'node:assert/strict';
import { restoreCooperatively } from './restorationStartup.ts';

test('restoration yields before each cell and preserves the supplied clock and order', async () => {
  const events: string[] = [];
  const store = {
    *startRestorationSteps(at: number) {
      assert.equal(at, 123);
      for (let i = 0; i < 3; i++) {
        yield;
        events.push(`cell${i}`);
      }
    },
  };
  assert.equal(
    await restoreCooperatively(
      store,
      123,
      () => true,
      async () => {
        events.push('turn');
      },
    ),
    true,
  );
  assert.deepEqual(events, ['turn', 'cell0', 'turn', 'cell1', 'turn', 'cell2']);
});

test('quiescence closes the generator before another cell can touch the database', async () => {
  let current = true;
  let closed = false;
  let cells = 0;
  const store = {
    *startRestorationSteps() {
      try {
        yield;
        cells++;
      } finally {
        closed = true;
      }
    },
  };
  assert.equal(
    await restoreCooperatively(
      store,
      123,
      () => current,
      async () => {
        current = false;
      },
    ),
    false,
  );
  assert.equal(cells, 0);
  assert.equal(closed, true);
});

test('cell errors propagate without retrying or skipping evidence', async () => {
  const error = new Error('evidence failure');
  const store = {
    *startRestorationSteps() {
      yield;
      throw error;
    },
  };
  await assert.rejects(restoreCooperatively(store), (e) => e === error);
});
