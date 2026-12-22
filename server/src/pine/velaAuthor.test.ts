import { test } from 'node:test';
import assert from 'node:assert/strict';
import { velaChartSource } from '../../../shared/velaAuthor.ts';

test('chart guards preserve user HTF, strictness and the completed-bar expressions', () => {
  const guard =
    'if htfOnInput and timeframe.in_seconds(htfInput) < timeframe.in_seconds(timeframe.period)\n    runtime.error("Higher Timeframe must be greater than or equal to chart timeframe")';
  const fib =
    'bool htfValid = htfOn and timeframe.in_seconds(htf) > timeframe.in_seconds(timeframe.period)\nbool dayValid = timeframe.isintraday\n[trend[1], time_close[1]]';
  for (const minutes of [1, 3, 5, 15, 30]) {
    assert.equal(
      velaChartSource('ict-structure-engine', guard, minutes + 'm'),
      guard.replace('timeframe.in_seconds(timeframe.period)', String(minutes * 60)),
    );
    assert.equal(
      velaChartSource('fibonacci-structure-engine-review-d7i2kmxr', fib, minutes + 'm'),
      fib
        .replace('timeframe.in_seconds(timeframe.period)', String(minutes * 60))
        .replace('timeframe.isintraday', 'true'),
    );
  }
  assert.equal(velaChartSource('ict-structure-engine', guard, 'bogus'), guard);
  assert.equal(velaChartSource('fibonacci-structure-engine', fib, '1m'), fib);
});
