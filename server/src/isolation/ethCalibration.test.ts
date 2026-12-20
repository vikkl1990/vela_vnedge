import { test } from 'node:test';
import assert from 'node:assert/strict';
import { snapshot, calibrationRoutes } from './ethCalibration.ts';
const base = {
  promotionEligible: false,
  through: 100,
  cut: 50,
  cells: [
    {
      scanner: 'precision-sniper',
      tf: '1m',
      policy: 'a'.repeat(64),
      train: 8,
      days: 3,
      count: 2,
      stops: 1,
      actual: -0.52,
      entry: 'native',
      exit: 'native',
      details: 'private',
      entries: [{ key: 'locked', skipped: 0, available: 2, winnersMissed: 0, delta: 0 }],
      exits: [
        {
          key: 'locked',
          paired: 2,
          changed: 0,
          errors: 0,
          slAvoided: 0,
          winnersCut: 0,
          delta: 0,
          stressDelta: 0,
        },
      ],
    },
  ],
};
test('aggregate-only report rejects miscounts and invalid windows, never publishes private details', () => {
  assert(!JSON.stringify(snapshot(base)).includes('private'));
  assert.throws(() => snapshot({ ...base, promotionEligible: true }));
  assert.throws(() => snapshot({ ...base, through: 50 }));
  assert.throws(() => snapshot({ ...base, cells: [...base.cells, ...base.cells] }));
  assert.throws(() => snapshot({ ...base, cells: [{ ...base.cells[0], count: 3 }] }));
});
test('no calibration route on execution or other profiles', () => {
  for (const [readOnly, ethScalpingOnly] of [
    [false, true],
    [true, false],
  ]) {
    calibrationRoutes(() => assert.fail('Unexpected route'), { db: { readOnly }, ethScalpingOnly } as never);
  }
});
