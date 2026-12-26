import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, validateConfig, type AppConfig } from '../config.ts';
import { holdLimit } from './holdLimit.ts';

const eth = (windowStopMinutes?: number) => ({
  ethScannerPaper: {
    minMarginUsd: 50,
    maxMarginUsd: 100,
    minLeverage: 5,
    maxLeverage: 20,
    windowStopMinutes,
  },
});

test('a position has no hold limit unless its plan or the ETH desk sets one', () => {
  assert.equal(holdLimit({ entryAt: 1000 }, {}), null);
  assert.equal(holdLimit({ entryAt: 1000 }, eth()), null, 'the window stop is off when absent');
});

test('the ETH window stop counts from the opening the offer window is measured from', () => {
  assert.deepEqual(holdLimit({ entryAt: 5000, openedAt: 1000 }, eth(25)), {
    ms: 25 * 60_000,
    from: 1000,
    reason: 'window_time',
  });
  assert.equal(holdLimit({ entryAt: 5000 }, eth(25))!.from, 5000);
});

test("an execution plan's own limit comes first and counts from the entry", () => {
  const plan = { maxHoldMinutes: 3 } as any;
  assert.deepEqual(holdLimit({ entryAt: 5000, openedAt: 1000, executionPlan: plan }, eth(25)), {
    ms: 180_000,
    from: 5000,
    reason: 'plan_time',
  });
});

test('the window stop must be a whole number of minutes within a day', () => {
  const base = structuredClone(DEFAULT_CONFIG) as AppConfig;
  const errors = (minutes: unknown) =>
    validateConfig({
      ...base,
      ethScannerPaper: { ...(eth().ethScannerPaper as any), windowStopMinutes: minutes },
    } as AppConfig).filter((e) => e.includes('windowStopMinutes'));
  assert.equal(errors(25).length, 0);
  for (const bad of [0, -5, 2.5, 1441, '25']) assert.equal(errors(bad).length, 1, String(bad));
});
