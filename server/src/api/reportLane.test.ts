import test from 'node:test';
import assert from 'node:assert/strict';
import { ReportLane } from './reportLane.ts';
test('report calculations yield an event-loop turn between jobs and preserve order', async () => {
  const lane = new ReportLane(),
    calls: string[] = [];
  const first = lane.run(() => {
    calls.push('first');
    setImmediate(() => calls.push('socket turn'));
    return 1;
  });
  const second = lane.run(() => {
    calls.push('second');
    return 2;
  });
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
  assert.deepEqual(calls, ['first', 'socket turn', 'second']);
  lane.close();
});
test('the reporting queue rejects overload and shutdown without running refused work', async () => {
  const lane = new ReportLane(1);
  let calls = 0;
  const first = lane.run(() => ++calls);
  await assert.rejects(
    lane.run(() => ++calls),
    /capacity/,
  );
  assert.equal(await first, 1);
  lane.close();
  await assert.rejects(
    lane.run(() => ++calls),
    /capacity/,
  );
  assert.equal(calls, 1);
});
